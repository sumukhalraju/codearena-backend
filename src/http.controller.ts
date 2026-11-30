import {
  CanActivate,
  Catch,
  type ExceptionFilter,
  type ExecutionContext,
  HttpException,
  Injectable,
  type ArgumentsHost,
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Req,
  Res,
  UseGuards,
  HttpCode,
} from "@nestjs/common";
import type { Response } from "express";
import { randomUUID } from "node:crypto";
import { ZodError } from "zod";
import { ApiError } from "./api-error";
import { ArenaService } from "./arena.service";
import { AuthService, type AuthUser } from "./auth.service";
import { toPublicUser } from "./auth.service";
import { CatalogService } from "./catalog.service";
import { ConfigService } from "./config.service";
import { RULES } from "./domain/rules";
import { log } from "./log";
import { ProblemsService, type Draft } from "./problems.service";
import { PrismaService } from "./prisma.service";
import { RealtimeService } from "./realtime.service";
import { RedisService } from "./redis.service";

export type AuthedRequest = {
  header(name: string): string | undefined;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
  params: Record<string, string>;
  query: Record<string, string | undefined>;
  ip?: string;
  user?: AuthUser;
  requestId?: string;
};

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}

  canActivate(context: ExecutionContext): boolean {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const header = req.header("authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
    req.user = this.auth.verifyAccess(token);
    return true;
  }
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const res = http.getResponse<Response>();
    const req = http.getRequest<AuthedRequest>();
    const requestId = req.requestId ?? randomUUID();
    let status = 500;
    let code = "INTERNAL";
    let message = "The server could not do that.";
    let details: Record<string, unknown> = {};
    if (exception instanceof ApiError) {
      status = exception.status;
      code = exception.code;
      message = exception.message;
      details = exception.details;
    } else if (exception instanceof ZodError) {
      status = 422;
      code = "VALIDATION";
      message = "Check the form.";
      details = { issues: exception.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message })) };
    } else if (exception instanceof HttpException) {
      status = exception.getStatus();
      message = exception.message;
    } else {
      log("error", "unhandled", { err: exception instanceof Error ? exception.stack ?? exception.message : "error", requestId });
    }
    if (typeof details.retryAfter === "number") res.setHeader("Retry-After", String(details.retryAfter));
    res.setHeader("X-Request-Id", requestId);
    res.status(status).json({ error: { code, message, details, requestId } });
  }
}

function cookie(config: ConfigService, token: string, clear = false): string {
  const parts = [
    `ca_refresh=${clear ? "" : token}`,
    "HttpOnly",
    "Path=/api/v1/auth",
    `Max-Age=${clear ? 0 : RULES.auth.refreshTtlSec}`,
    `SameSite=${config.values.COOKIE_SAMESITE === "none" ? "None" : "Lax"}`,
  ];
  if (config.values.cookieSecure || config.values.COOKIE_SAMESITE === "none") parts.push("Secure");
  return parts.join("; ");
}

function readCookie(req: AuthedRequest, name: string): string | null {
  const raw = req.headers.cookie;
  const header = Array.isArray(raw) ? raw.join(";") : raw ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function clientIp(req: AuthedRequest): string {
  const forwarded = req.headers["x-forwarded-for"];
  const value = Array.isArray(forwarded) ? forwarded[0] : forwarded;
  return (value?.split(",")[0] ?? req.ip ?? "").trim();
}

function assertOrigin(req: AuthedRequest, config: ConfigService): void {
  const origin = req.header("origin");
  if (origin && !config.values.origins.includes(origin)) throw new ApiError(403, "AUTH_INVALID", "Origin is not allowed.");
}

@Controller()
export class HttpController {
  constructor(
    private readonly auth: AuthService,
    private readonly arena: ArenaService,
    private readonly problems: ProblemsService,
    private readonly catalog: CatalogService,
    private readonly realtime: RealtimeService,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  @Get("health/live")
  live() {
    return { ok: true };
  }

  @Get("health/ready")
  async ready() {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      const pong = await this.redis.client.ping();
      if (pong !== "PONG") throw new Error("redis");
      return { ok: true };
    } catch {
      throw new ApiError(503, "NOT_READY", "Dependencies are not ready.");
    }
  }

  @Post("api/v1/auth/signup")
  async signup(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: { email?: string; username?: string; displayName?: string; password?: string }) {
    const issued = await this.auth.signup({
      email: String(body.email ?? ""),
      username: String(body.username ?? ""),
      displayName: String(body.displayName ?? ""),
      password: String(body.password ?? ""),
    }, clientIp(req));
    res.status(201);
    res.append("Set-Cookie", cookie(this.config, issued.refreshRaw));
    return issued.session;
  }

  @Post("api/v1/auth/login")
  async login(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: { email?: string; password?: string }) {
    const issued = await this.auth.login(String(body.email ?? ""), String(body.password ?? ""), clientIp(req));
    res.append("Set-Cookie", cookie(this.config, issued.refreshRaw));
    return issued.session;
  }

  @Post("api/v1/auth/refresh")
  async refresh(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    assertOrigin(req, this.config);
    const issued = await this.auth.refresh(readCookie(req, "ca_refresh"), clientIp(req), req.header("user-agent") ?? null);
    res.append("Set-Cookie", cookie(this.config, issued.refreshRaw));
    return issued.session;
  }

  @Post("api/v1/auth/logout")
  @HttpCode(204)
  async logout(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    assertOrigin(req, this.config);
    await this.auth.logout(readCookie(req, "ca_refresh"));
    res.append("Set-Cookie", cookie(this.config, "", true));
  }

  @Post("api/v1/auth/logout-all")
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async logoutAll(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    await this.auth.logoutAll(req.user!.id);
    res.append("Set-Cookie", cookie(this.config, "", true));
  }

  @Post("api/v1/auth/forgot-password")
  @HttpCode(202)
  async forgot(@Body() body: { email?: string }) {
    await this.auth.forgotPassword(String(body.email ?? ""));
    return { ok: true as const };
  }

  @Post("api/v1/auth/reset-password")
  @HttpCode(204)
  async reset(@Body() body: { token?: string; password?: string }) {
    await this.auth.resetPassword(String(body.token ?? ""), String(body.password ?? ""));
  }

  @Post("api/v1/auth/verify-email")
  @HttpCode(204)
  async verify(@Body() body: { token?: string }) {
    await this.auth.verifyEmail(String(body.token ?? ""));
  }

  @Get("api/v1/auth/me")
  @UseGuards(AuthGuard)
  me(@Req() req: AuthedRequest) {
    return this.auth.me(req.user!.id);
  }

  @Patch("api/v1/me")
  @UseGuards(AuthGuard)
  updateMe(@Req() req: AuthedRequest, @Body() body: { displayName?: string }) {
    return this.auth.updateMe(req.user!.id, String(body.displayName ?? ""));
  }

  @Get("api/v1/players/:username")
  @UseGuards(AuthGuard)
  profile(@Req() req: AuthedRequest) {
    return this.catalog.profile(req.params.username ?? "");
  }

  @Get("api/v1/me/history")
  @UseGuards(AuthGuard)
  history(@Req() req: AuthedRequest) {
    return this.catalog.history(req.user!.id, req.query.cursor ?? null, Number(req.query.limit ?? 20));
  }

  @Get("api/v1/leaderboard")
  @UseGuards(AuthGuard)
  leaderboard(@Req() req: AuthedRequest) {
    return this.catalog.leaderboard(Number(req.query.limit ?? 100));
  }

  @Get("api/v1/problems")
  @UseGuards(AuthGuard)
  listProblems(@Req() req: AuthedRequest) {
    return this.problems.listPublished({
      language: req.query.language,
      difficulty: req.query.difficulty,
      roundType: req.query.roundType,
    });
  }

  @Get("api/v1/problems/:id")
  @UseGuards(AuthGuard)
  problem(@Req() req: AuthedRequest) {
    return this.problems.getForSetter(req.params.id ?? "", req.user!.role);
  }

  @Post("api/v1/queue")
  @HttpCode(202)
  @UseGuards(AuthGuard)
  joinQueue(@Req() req: AuthedRequest, @Body() body: { language?: string; difficulty?: string }) {
    return this.arena.joinQueue(req.user!.id, String(body.language ?? ""), String(body.difficulty ?? ""));
  }

  @Delete("api/v1/queue")
  @HttpCode(204)
  @UseGuards(AuthGuard)
  leaveQueue(@Req() req: AuthedRequest) {
    return this.arena.leaveQueue(req.user!.id);
  }

  @Get("api/v1/queue")
  @UseGuards(AuthGuard)
  async getQueue(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    const state = await this.arena.queueState(req.user!.id);
    if (!state) {
      res.status(204);
      return;
    }
    return state;
  }

  @Post("api/v1/lobbies")
  @UseGuards(AuthGuard)
  async createLobby(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: { language?: string; difficulty?: string }) {
    const created = await this.arena.createLobby(req.user!.id, String(body.language ?? ""), String(body.difficulty ?? ""));
    res.status(created.created ? 201 : 200);
    return created.lobby;
  }

  @Get("api/v1/lobbies/:code")
  @UseGuards(AuthGuard)
  getLobby(@Req() req: AuthedRequest) {
    return this.arena.lobbyView(req.params.code ?? "", req.user!.id);
  }

  @Post("api/v1/lobbies/:code/join")
  @UseGuards(AuthGuard)
  joinLobby(@Req() req: AuthedRequest) {
    return this.arena.joinLobby(req.user!.id, req.params.code ?? "");
  }

  @Post("api/v1/lobbies/:code/leave")
  @HttpCode(204)
  @UseGuards(AuthGuard)
  leaveLobby(@Req() req: AuthedRequest) {
    return this.arena.leaveLobby(req.user!.id, req.params.code ?? "");
  }

  @Get("api/v1/matches/:id")
  @UseGuards(AuthGuard)
  match(@Req() req: AuthedRequest) {
    return this.arena.project(req.params.id ?? "", req.user!.id);
  }

  @Post("api/v1/matches/:id/submissions")
  @UseGuards(AuthGuard)
  async submit(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: { roundIndex?: number; kind?: "graded" | "sample"; language?: string; source?: string; optionId?: string }) {
    const result = await this.arena.submit(req.user!.id, req.params.id ?? "", req.header("idempotency-key") ?? "", {
      roundIndex: Number(body.roundIndex),
      kind: body.kind === "sample" ? "sample" : "graded",
      language: body.language,
      source: body.source,
      optionId: body.optionId,
    });
    res.status(result.httpStatus);
    return result.body;
  }

  @Get("api/v1/matches/:id/submissions/:submissionId")
  @UseGuards(AuthGuard)
  submission(@Req() req: AuthedRequest) {
    return this.arena.submissionDetail(req.user!.id, req.params.id ?? "", req.params.submissionId ?? "");
  }

  @Get("api/v1/matches/:id/result")
  @UseGuards(AuthGuard)
  result(@Req() req: AuthedRequest) {
    return this.arena.result(req.params.id ?? "", req.user!.id);
  }

  @Post("api/v1/matches/:id/rematch")
  @UseGuards(AuthGuard)
  async rematch(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    res.status(201);
    return this.arena.rematch(req.user!.id, req.params.id ?? "");
  }

  @Post("api/v1/realtime/ticket")
  @UseGuards(AuthGuard)
  async ticket(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response) {
    res.status(201);
    return this.realtime.issueTicket(req.user!.id);
  }

  @Post("api/v1/setter/problems")
  @UseGuards(AuthGuard)
  async createProblem(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response, @Body() body: Draft) {
    res.status(201);
    return this.problems.create(req.user!.id, req.user!.role, body);
  }

  @Patch("api/v1/setter/problems/:id")
  @UseGuards(AuthGuard)
  updateProblem(@Req() req: AuthedRequest, @Body() body: Draft) {
    return this.problems.update(req.params.id ?? "", req.user!.role, body);
  }

  @Post("api/v1/setter/problems/:id/reference-run")
  @HttpCode(202)
  @UseGuards(AuthGuard)
  reference(@Req() req: AuthedRequest, @Body() body: { source?: string }) {
    return this.problems.queueReference(req.params.id ?? "", req.user!.role, req.user!.id, String(body.source ?? ""));
  }

  @Get("api/v1/setter/reference-runs/:runId")
  @UseGuards(AuthGuard)
  referenceStatus(@Req() req: AuthedRequest) {
    return this.problems.getReference(req.params.runId ?? "", req.user!.role);
  }

  @Post("api/v1/setter/problems/:id/publish")
  @UseGuards(AuthGuard)
  publish(@Req() req: AuthedRequest) {
    return this.problems.publish(req.params.id ?? "", req.user!.role);
  }

  @Post("api/v1/setter/problems/:id/unpublish")
  @UseGuards(AuthGuard)
  unpublish(@Req() req: AuthedRequest) {
    return this.problems.unpublish(req.params.id ?? "", req.user!.role);
  }

  @Post("api/v1/setter/problem-packs")
  @UseGuards(AuthGuard)
  importPack(@Req() req: AuthedRequest, @Body() body: { packVersion?: number; problems?: Draft[] }) {
    return this.problems.importPack(req.user!.id, req.user!.role, { packVersion: Number(body.packVersion ?? 0), problems: body.problems ?? [] });
  }

  @Patch("api/v1/admin/users/:id")
  @UseGuards(AuthGuard)
  async setRole(@Req() req: AuthedRequest, @Body() body: { role?: string }) {
    const user = await this.problems.setRole(req.user!.role, req.params.id ?? "", String(body.role ?? ""));
    return toPublicUser(user);
  }
}
