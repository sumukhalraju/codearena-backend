import { Injectable } from "@nestjs/common";
import { hash, verify } from "@node-rs/argon2";
import { Prisma, type User } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import jwt from "jsonwebtoken";
import nodemailer from "nodemailer";
import { ApiError } from "./api-error";
import { ConfigService } from "./config.service";
import { RULES } from "./domain/rules";
import { log } from "./log";
import { PrismaService } from "./prisma.service";
import { rateLimit } from "./rate";
import { RedisService } from "./redis.service";
import { hashToken } from "./realtime.service";

const ARGON = { memoryCost: 19456, timeCost: 2, parallelism: 1 };

export type PublicUser = {
  id: string;
  username: string;
  displayName: string;
  role: string;
  rating: number;
  ratedMatches: number;
  wins: number;
  losses: number;
  draws: number;
};

export type SessionBody = { accessToken: string; expiresIn: number; user: PublicUser };
export type AuthUser = { id: string; username: string; role: string };
export type IssuedSession = { session: SessionBody; refreshRaw: string };

export function toPublicUser(user: User): PublicUser {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    rating: user.rating,
    ratedMatches: user.ratedMatches,
    wins: user.wins,
    losses: user.losses,
    draws: user.draws,
  };
}

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService,
  ) {}

  async signup(input: { email: string; username: string; displayName: string; password: string }, ip: string): Promise<IssuedSession> {
    await rateLimit(this.redis.client, `rl:signup:${ip}`, RULES.rateLimits.signupPerIpPerHour, 3600);
    const email = input.email.trim().toLowerCase();
    const username = input.username.trim().toLowerCase();
    if (!/^[a-z0-9_]{3,20}$/.test(username)) {
      throw new ApiError(422, "VALIDATION", "Username must be 3–20 characters: a–z, 0–9, underscore.");
    }
    if (input.password.length < RULES.auth.passwordMinLength || input.password.length > 200) {
      throw new ApiError(422, "AUTH_WEAK_PASSWORD", "Use at least 10 characters.");
    }
    if (input.displayName.trim().length < 1 || input.displayName.trim().length > 40) {
      throw new ApiError(422, "VALIDATION", "Display name must be 1–40 characters.");
    }
    const passwordHash = await hash(input.password, ARGON);
    try {
      const user = await this.prisma.user.create({
        data: {
          email,
          username,
          displayName: input.displayName.trim(),
          passwordHash,
          emailVerifiedAt: this.config.values.requireEmailVerification ? null : new Date(),
        },
      });
      if (this.config.values.requireEmailVerification) await this.issueEmailVerification(user);
      return this.startSession(user, null, ip);
    } catch (error) {
      this.rethrowUnique(error);
      throw error;
    }
  }

  async login(emailRaw: string, password: string, ip: string): Promise<IssuedSession> {
    const started = Date.now();
    const email = emailRaw.trim().toLowerCase();
    try {
      await rateLimit(this.redis.client, `rl:login:ip:${ip}`, RULES.rateLimits.loginPerIpPer15Min, 900);
      await rateLimit(this.redis.client, `rl:login:acct:${email}`, RULES.rateLimits.loginPerAccountPer15Min, 900);
      const user = await this.prisma.user.findUnique({ where: { email } });
      const ok = user ? await verify(user.passwordHash, password) : await verify(DUMMY_HASH, password).catch(() => false);
      if (!user || !ok) throw new ApiError(401, "AUTH_INVALID", "Email or password is incorrect.");
      if (this.config.values.requireEmailVerification && !user.emailVerifiedAt) {
        throw new ApiError(403, "AUTH_UNVERIFIED", "Verify your email before signing in.");
      }
      return await this.startSession(user, null, ip);
    } finally {
      const wait = 200 - (Date.now() - started);
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  async refresh(rawToken: string | null, ip: string, userAgent: string | null): Promise<IssuedSession> {
    if (!rawToken) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
    const tokenHash = hashToken(rawToken);
    const row = await this.prisma.refreshToken.findUnique({ where: { tokenHash }, include: { user: true } });
    if (!row) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
    if (row.revokedAt) {
      await this.prisma.refreshToken.updateMany({
        where: { familyId: row.familyId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      throw new ApiError(401, "AUTH_REFRESH_REUSE", "That session was already used. Sign in again.");
    }
    if (row.expiresAt.getTime() < Date.now()) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
    return this.startSession(row.user, row, ip, userAgent);
  }

  async logout(rawToken: string | null): Promise<void> {
    if (!rawToken) return;
    const tokenHash = hashToken(rawToken);
    await this.prisma.refreshToken.updateMany({
      where: { tokenHash, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async logoutAll(userId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async forgotPassword(emailRaw: string): Promise<void> {
    const email = emailRaw.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({ where: { email } });
    if (!user) return;
    const token = randomBytes(32).toString("hex");
    await this.prisma.passwordResetToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + RULES.auth.resetTtlSec * 1000),
      },
    });
    const link = `${this.config.values.origins[0] ?? "http://localhost:3000"}/reset-password?token=${token}`;
    await this.sendMail(user.email, "Reset your CodeArena password", `Open this link within one hour:\n${link}\n`);
  }

  async resetPassword(token: string, password: string): Promise<void> {
    if (password.length < RULES.auth.passwordMinLength || password.length > 200) {
      throw new ApiError(400, "AUTH_WEAK_PASSWORD", "Password must be 10–200 characters.");
    }
    const row = await this.prisma.passwordResetToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
      throw new ApiError(400, "AUTH_INVALID", "That reset link is not valid.");
    }
    const passwordHash = await hash(password, ARGON);
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.passwordResetToken.updateMany({
        where: { id: row.id, usedAt: null, expiresAt: { gt: new Date() } },
        data: { usedAt: new Date() },
      });
      if (claimed.count !== 1) throw new ApiError(400, "AUTH_INVALID", "That reset link is not valid.");
      await tx.user.update({ where: { id: row.userId }, data: { passwordHash } });
      await tx.refreshToken.updateMany({ where: { userId: row.userId, revokedAt: null }, data: { revokedAt: new Date() } });
    });
  }

  async verifyEmail(token: string): Promise<void> {
    const row = await this.prisma.emailVerificationToken.findUnique({ where: { tokenHash: hashToken(token) } });
    if (!row || row.usedAt || row.expiresAt.getTime() < Date.now()) {
      throw new ApiError(400, "AUTH_INVALID", "That verification link is not valid.");
    }
    await this.prisma.$transaction(async (tx) => {
      const now = new Date();
      const claimed = await tx.emailVerificationToken.updateMany({
        where: { id: row.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (claimed.count !== 1) throw new ApiError(400, "AUTH_INVALID", "That verification link is not valid.");
      await tx.user.update({ where: { id: row.userId }, data: { emailVerifiedAt: now } });
    });
  }

  async me(userId: string): Promise<PublicUser> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
    return toPublicUser(user);
  }

  async updateMe(userId: string, displayName: string): Promise<PublicUser> {
    const name = displayName.trim();
    if (name.length < 1 || name.length > 40) throw new ApiError(422, "VALIDATION", "Display name must be 1–40 characters.");
    const user = await this.prisma.user.update({ where: { id: userId }, data: { displayName: name } });
    return toPublicUser(user);
  }

  verifyAccess(token: string): AuthUser {
    const secrets = [this.config.values.JWT_ACCESS_SECRET, this.config.values.JWT_ACCESS_SECRET_PREVIOUS].filter(Boolean);
    for (const secret of secrets) {
      try {
        const payload = jwt.verify(token, secret, { algorithms: ["HS256"] }) as { sub?: string; username?: string; role?: string };
        if (!payload.sub || !payload.username || !payload.role) break;
        return { id: payload.sub, username: payload.username, role: payload.role };
      } catch {
        continue;
      }
    }
    throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
  }

  async bootstrapAdmin(): Promise<void> {
    const { BOOTSTRAP_ADMIN_EMAIL, BOOTSTRAP_ADMIN_USERNAME, BOOTSTRAP_ADMIN_PASSWORD } = this.config.values;
    if (!BOOTSTRAP_ADMIN_EMAIL || !BOOTSTRAP_ADMIN_USERNAME || !BOOTSTRAP_ADMIN_PASSWORD) return;
    const count = await this.prisma.user.count();
    if (count > 0) return;
    const passwordHash = await hash(BOOTSTRAP_ADMIN_PASSWORD, ARGON);
    await this.prisma.user.create({
      data: {
        email: BOOTSTRAP_ADMIN_EMAIL.trim().toLowerCase(),
        username: BOOTSTRAP_ADMIN_USERNAME.trim().toLowerCase(),
        displayName: "Admin",
        passwordHash,
        role: "admin",
        emailVerifiedAt: new Date(),
      },
    });
    log("info", "bootstrap admin created", { username: BOOTSTRAP_ADMIN_USERNAME });
  }

  private async startSession(user: User, previous: { id: string; familyId: string } | null, ip: string, userAgent: string | null = null): Promise<IssuedSession> {
    const refreshRaw = randomBytes(32).toString("hex");
    const familyId = previous?.familyId ?? randomUUID();
    const ipValue = /^(\d{1,3}\.){3}\d{1,3}$/.test(ip) || ip.includes(":") ? ip : null;
    await this.prisma.$transaction(async (tx) => {
      if (previous) {
        const rotated = await tx.refreshToken.updateMany({
          where: { id: previous.id, revokedAt: null, expiresAt: { gt: new Date() } },
          data: { revokedAt: new Date() },
        });
        if (rotated.count !== 1) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
      }
      const replacement = await tx.refreshToken.create({
        data: {
          userId: user.id,
          tokenHash: hashToken(refreshRaw),
          familyId,
          expiresAt: new Date(Date.now() + RULES.auth.refreshTtlSec * 1000),
          userAgent,
          ip: ipValue,
        },
      });
      if (previous) {
        await tx.refreshToken.update({ where: { id: previous.id }, data: { replacedBy: replacement.id } });
      }
    });
    const accessToken = jwt.sign(
      { sub: user.id, username: user.username, role: user.role },
      this.config.values.JWT_ACCESS_SECRET,
      { algorithm: "HS256", expiresIn: RULES.auth.accessTtlSec },
    );
    return {
      refreshRaw,
      session: { accessToken, expiresIn: RULES.auth.accessTtlSec, user: toPublicUser(user) },
    };
  }

  private async issueEmailVerification(user: User): Promise<void> {
    const token = randomBytes(32).toString("hex");
    await this.prisma.emailVerificationToken.create({
      data: {
        userId: user.id,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const link = `${this.config.values.origins[0] ?? "http://localhost:3000"}/login?verify=${token}`;
    await this.sendMail(user.email, "Verify your CodeArena email", `Open this link:\n${link}\n`);
  }

  private async sendMail(to: string, subject: string, text: string): Promise<void> {
    if (this.config.values.MAIL_MODE !== "smtp" || !this.config.values.SMTP_HOST) {
      log("info", "mail", { to, subject, text });
      return;
    }
    const transport = nodemailer.createTransport({
      host: this.config.values.SMTP_HOST,
      port: this.config.values.SMTP_PORT,
      auth: this.config.values.SMTP_USER
        ? { user: this.config.values.SMTP_USER, pass: this.config.values.SMTP_PASSWORD }
        : undefined,
    });
    await transport.sendMail({ from: this.config.values.SMTP_FROM, to, subject, text });
  }

  private rethrowUnique(error: unknown): void {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
      const target = JSON.stringify(error.meta?.target ?? "");
      if (target.includes("email")) throw new ApiError(409, "AUTH_EMAIL_TAKEN", "That email is already registered.");
      if (target.includes("username")) throw new ApiError(409, "AUTH_USERNAME_TAKEN", "That username is taken.");
    }
  }
}

const DUMMY_HASH = createHash("sha256").update("codearena-dummy").digest("hex");
