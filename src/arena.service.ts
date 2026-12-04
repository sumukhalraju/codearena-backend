import { Injectable } from "@nestjs/common";
import { Prisma, type Prisma as PrismaTypes } from "@prisma/client";
import { createHash, randomBytes } from "node:crypto";
import { ApiError } from "./api-error";
import { JobsService } from "./jobs.service";
import { JudgeService, type JudgeCase } from "./judge.service";
import { PrismaService } from "./prisma.service";
import { RealtimeService, type ClientEvent } from "./realtime.service";
import { RedisService } from "./redis.service";
import { rateLimit } from "./rate";
import { log } from "./log";
import {
  ROUND_BY_INDEX,
  RULES,
  applyElo,
  choiceRoundScore,
  codeRoundScore,
  difficultyBlocked,
  eloDelta,
  eloK,
  isDifficulty,
  isLanguage,
  type Difficulty,
  type Language,
} from "./domain/rules";

type Tx = PrismaTypes.TransactionClient;

type Snap = {
  problemId: string;
  slug: string;
  roundType: string;
  language: string;
  title: string;
  promptMd: string;
  starterCode: string | null;
  explanationMd: string;
  options: Array<{ id: string; text: string }> | null;
  correctOptionId: string | null;
  timeLimitMs: number;
  memoryLimitKb: number;
  samples: Array<{ ordinal: number; input: string; expectedOutput: string }>;
  hidden: Array<{ ordinal: number; input: string; expectedOutput: string }>;
};

type ProblemWithTests = PrismaTypes.ProblemGetPayload<{ include: { tests: true } }>;

type SubmitBody = {
  roundIndex: number;
  kind: "graded" | "sample";
  language?: string;
  source?: string;
  optionId?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

@Injectable()
export class ArenaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly jobs: JobsService,
    private readonly realtime: RealtimeService,
    private readonly judge: JudgeService,
  ) {}

  async onClient(event: ClientEvent): Promise<void> {
    try {
      if (event.type === "socket.closed") {
        await this.noteDisconnect(event.userId);
        return;
      }
      if (event.type === "match.join") {
        const matchId = String(event.payload.matchId ?? "");
        await this.noteReconnect(event.userId);
        const snap = await this.project(matchId, event.userId);
        await this.realtime.publish(event.userId, "match.snapshot", snap);
        return;
      }
      if (event.type === "queue.watch") {
        await this.publishPosition(event.userId);
        return;
      }
      if (event.type === "lobby.join") {
        const code = String(event.payload.code ?? "").toUpperCase();
        const lobby = await this.lobbyView(code, event.userId);
        await this.realtime.publish(event.userId, "lobby.state", lobby);
      }
    } catch (error) {
      const known = error instanceof ApiError ? error : new ApiError(400, "VALIDATION", "Could not do that.");
      await this.realtime.publish(event.userId, "error", { code: known.code, message: known.message });
    }
  }

  async handleJob(name: string, data: Record<string, unknown>): Promise<void> {
    if (name === "countdown-end") await this.openRound(String(data.matchId), 1);
    else if (name === "round-close") await this.closeRound(String(data.matchId), Number(data.roundIndex));
    else if (name === "intermission-end") await this.openRound(String(data.matchId), Number(data.roundIndex) + 1);
    else if (name === "disconnect-forfeit") await this.forfeitIfAbsent(String(data.userId));
    else if (name === "lobby-expire") await this.expireLobby(String(data.lobbyId));
    else if (name === "judge") await this.judgeSubmission(String(data.submissionId));
  }

  async joinQueue(userId: string, language: string, difficulty: string) {
    if (!isLanguage(language) || !isDifficulty(difficulty)) throw new ApiError(422, "VALIDATION", "Language or difficulty is not valid.");
    await rateLimit(this.redis.client, `rl:queue:${userId}`, RULES.rateLimits.queueJoinsPerUserPerMin, 60);
    const user = await this.requireUser(userId);
    if (difficultyBlocked(user.rating, difficulty)) {
      throw new ApiError(403, "QUEUE_BLOCKED_DIFFICULTY", `Your rating can no longer play rated ${difficulty}. Choose a harder queue, or use a lobby.`);
    }
    await this.assertFree(userId);
    const existing = await this.redis.client.hgetall(metaKey(userId));
    if (existing.language) throw new ApiError(409, "QUEUE_ALREADY", "You are already in a queue.");
    const enqueuedAt = new Date().toISOString();
    await this.redis.client.multi()
      .zadd(queueKey(language, difficulty), user.rating, userId)
      .hset(metaKey(userId), { language, difficulty, enqueuedAt, rating: String(user.rating) })
      .expire(metaKey(userId), 1800)
      .exec();
    return { language, difficulty, enqueuedAt, rating: user.rating };
  }

  async leaveQueue(userId: string): Promise<void> {
    const meta = await this.redis.client.hgetall(metaKey(userId));
    if (meta.language && meta.difficulty) await this.redis.client.zrem(queueKey(meta.language, meta.difficulty), userId);
    await this.redis.client.del(metaKey(userId));
  }

  async queueState(userId: string) {
    const meta = await this.redis.client.hgetall(metaKey(userId));
    if (!meta.language || !meta.difficulty || !meta.enqueuedAt) return null;
    return { language: meta.language, difficulty: meta.difficulty, enqueuedAt: meta.enqueuedAt, rating: Number(meta.rating ?? 1200) };
  }

  async tickMatcher(): Promise<void> {
    const lock = await this.redis.client.set("matcher:lock", "1", "EX", 2, "NX");
    if (lock !== "OK") return;
    for (const language of RULES.languages) {
      for (const difficulty of ["easy", "medium", "hard"] as const) {
        if (!isLanguage(language.id)) continue;
        await this.matchBucket(language.id, difficulty);
      }
    }
  }

  async createLobby(userId: string, language: string, difficulty: string) {
    if (!isLanguage(language) || !isDifficulty(difficulty)) throw new ApiError(422, "VALIDATION", "Language or difficulty is not valid.");
    const hosted = await this.prisma.lobby.findFirst({
      where: { hostUserId: userId, status: "open" },
      include: lobbyInclude,
    });
    if (hosted) return { created: false, lobby: await this.shapeLobby(hosted) };
    await this.assertFree(userId);
    const user = await this.requireUser(userId);
    const expiresAt = new Date(Date.now() + RULES.lobby.ttlMs);
    let lobby = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        lobby = await this.prisma.lobby.create({
          data: {
            code: makeCode(),
            hostUserId: userId,
            language,
            difficulty,
            status: "open",
            expiresAt,
            players: { create: { userId } },
          },
          include: lobbyInclude,
        });
        break;
      } catch (error) {
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
      }
    }
    if (!lobby) throw new ApiError(500, "INTERNAL", "Could not allocate a lobby code.");
    await this.jobs.add("lobby-expire", { lobbyId: lobby.id, jobId: `lobby-expire:${lobby.id}` }, RULES.lobby.ttlMs, 5);
    log("info", "lobby created", { code: lobby.code, host: user.username });
    return { created: true, lobby: await this.shapeLobby(lobby) };
  }

  async lobbyView(code: string, userId: string) {
    const lobby = await this.findLobby(code);
    if (!lobby.players.some((player) => player.userId === userId)) throw new ApiError(404, "LOBBY_NOT_FOUND", "Lobby not found.");
    return this.shapeLobby(lobby);
  }

  async joinLobby(userId: string, code: string) {
    const normalized = code.trim().toUpperCase();
    const joined = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM lobbies WHERE code = ${normalized} FOR UPDATE`;
      const lobby = await tx.lobby.findUnique({ where: { code: normalized }, include: lobbyInclude });
      if (!lobby) throw new ApiError(404, "LOBBY_NOT_FOUND", "Lobby not found.");
      if (lobby.players.some((player) => player.userId === userId)) return { lobby, start: false };
      if (lobby.status !== "open" || lobby.expiresAt.getTime() < Date.now()) {
        throw new ApiError(404, "LOBBY_NOT_FOUND", "That lobby is not open.");
      }
      if (lobby.players.length >= 2) throw new ApiError(409, "LOBBY_FULL", "That lobby is full.");
      if (!isLanguage(lobby.language) || !isDifficulty(lobby.difficulty)) throw new ApiError(409, "NO_PROBLEM", "That lobby cannot start.");
      const memberIds = [...lobby.players.map((player) => player.userId), userId].sort();
      const low = memberIds[0];
      const high = memberIds[1];
      if (low && high) await lockUsers(tx, low, high);
      const activeMatch = await tx.matchPlayer.findFirst({ where: { userId: { in: memberIds }, match: { status: { in: ["countdown", "live"] } } } });
      const activeLobby = await tx.lobbyPlayer.findFirst({ where: { userId, lobby: { status: { in: ["open", "countdown"] }, id: { not: lobby.id } } } });
      if (activeMatch || activeLobby) throw new ApiError(409, "MATCH_IN_PROGRESS", "Finish your current match or leave your lobby first.");
      await tx.lobbyPlayer.create({ data: { lobbyId: lobby.id, userId } });
      const fresh = await tx.lobby.findUniqueOrThrow({ where: { id: lobby.id }, include: lobbyInclude });
      const start = fresh.players.length === 2;
      if (start) await tx.lobby.update({ where: { id: lobby.id }, data: { status: "countdown" } });
      return { lobby: fresh, start };
    }, { maxWait: 10_000, timeout: 15_000 });
    if (!joined.start) {
      const view = await this.shapeLobby(joined.lobby);
      if (joined.lobby.players.length < 2) {
        await this.publishLobby(view, joined.lobby.players.map((player) => player.userId));
      }
      return view;
    }
    const lobby = joined.lobby;
    if (!isLanguage(lobby.language) || !isDifficulty(lobby.difficulty)) throw new ApiError(409, "NO_PROBLEM", "That lobby cannot start.");
    const ids = lobby.players.map((player) => player.userId) as [string, string];
    let created: Awaited<ReturnType<ArenaService["createMatch"]>>;
    try {
      created = await this.createMatch({ userIds: ids, language: lobby.language, difficulty: lobby.difficulty, origin: "lobby", rated: false });
    } catch (error) {
      await this.prisma.$transaction(async (tx) => {
        await tx.lobbyPlayer.deleteMany({ where: { lobbyId: lobby.id, userId } });
        await tx.lobby.updateMany({ where: { id: lobby.id, status: "countdown", matchId: null }, data: { status: "open" } });
      });
      throw error;
    }
    await this.prisma.lobby.update({
      where: { id: lobby.id },
      data: { matchId: created.matchId },
    });
    const view = await this.lobbyView(code, userId);
    await this.publishLobby(view, ids);
    return view;
  }

  async leaveLobby(userId: string, code: string): Promise<void> {
    const lobby = await this.findLobby(code);
    if (!lobby.players.some((player) => player.userId === userId)) return;
    if (lobby.status === "countdown" && lobby.matchId) {
      await this.prisma.$transaction(async (tx) => {
        const match = await tx.match.findUnique({ where: { id: lobby.matchId! }, include: { players: true } });
        if (match && (match.status === "countdown" || match.status === "live")) await this.voidMatch(tx, match, userId);
      });
      const next = await this.prisma.lobby.findUnique({ where: { id: lobby.id }, include: lobbyInclude });
      if (next) await this.publishLobby(await this.shapeLobby(next), next.players.map((player) => player.userId));
      return;
    }
    if (lobby.hostUserId === userId) {
      await this.prisma.lobby.update({ where: { id: lobby.id }, data: { status: "cancelled" } });
    } else {
      await this.prisma.lobbyPlayer.delete({ where: { lobbyId_userId: { lobbyId: lobby.id, userId } } });
    }
    const next = await this.prisma.lobby.findUnique({ where: { id: lobby.id }, include: lobbyInclude });
    if (next) await this.publishLobby(await this.shapeLobby(next), next.players.map((player) => player.userId));
  }

  async rematch(userId: string, matchId: string) {
    const match = await this.prisma.match.findUnique({ where: { id: matchId }, include: { players: { include: { user: true } } } });
    if (!match || !match.players.some((player) => player.userId === userId)) throw new ApiError(404, "NOT_FOUND", "Match not found.");
    if (match.status !== "final" && match.status !== "void") throw new ApiError(409, "MATCH_NOT_ACTIVE", "The match is not finished.");
    const created = await this.createLobby(userId, match.language, match.difficulty);
    const opponent = match.players.find((player) => player.userId !== userId);
    if (opponent) {
      await this.realtime.publish(opponent.userId, "lobby.invite", {
        code: created.lobby.code,
        language: created.lobby.language,
        difficulty: created.lobby.difficulty,
        hostUsername: created.lobby.hostUsername,
      });
    }
    return created.lobby;
  }

  async submit(userId: string, matchId: string, key: string, body: SubmitBody) {
    if (!UUID.test(key)) throw new ApiError(422, "VALIDATION", "Idempotency-Key must be a UUID.");
    const receivedAt = new Date();
    const requestHash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const replay = await this.readIdempotent(userId, key, requestHash);
    if (replay) return replay;
    try {
      const result = await this.prisma.$transaction(async (tx) => {
        const again = await tx.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
        if (again) {
          if (again.requestHash !== requestHash) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "That key was used for a different submit.");
          return { httpStatus: again.responseCode, body: again.responseBody as Record<string, unknown>, job: null as string | null };
        }
        await lockMatch(tx, matchId);
        const match = await tx.match.findUnique({ where: { id: matchId }, include: { rounds: true, players: true } });
        if (!match || !match.players.some((player) => player.userId === userId)) throw new ApiError(404, "NOT_FOUND", "Match not found.");
        if (match.status !== "live") throw new ApiError(409, "MATCH_NOT_ACTIVE", "This match is not accepting answers.");
        const round = match.rounds.find((item) => item.roundIndex === body.roundIndex);
        const spec = ROUND_BY_INDEX[body.roundIndex];
        if (!round || !spec || round.status !== "active" || !round.endsAt || round.endsAt.getTime() < receivedAt.getTime()) {
          throw new ApiError(409, "ROUND_CLOSED", "That round is closed.");
        }
        let challenge = await tx.matchPlayerChallenge.findFirst({
          where: { matchId, roundIndex: body.roundIndex, userId },
          orderBy: { ordinal: "desc" },
        });
        if (!challenge) {
          challenge = await tx.matchPlayerChallenge.create({
            data: {
              matchId,
              roundIndex: body.roundIndex,
              userId,
              ordinal: 1,
              problemId: round.problemId,
              snapshot: round.snapshot as unknown as Prisma.InputJsonValue,
              presentedAt: round.startsAt ?? new Date(),
            },
          });
        }
        if (challenge.completedAt) throw new ApiError(409, "QUESTION_COMPLETE", "This question is complete.");
        const snap = asSnap(challenge.snapshot);
        const choice = spec.interaction === "choose_answer";
        if (choice && body.kind === "sample") throw new ApiError(422, "VALIDATION", "Choice rounds have no sample run.");
        if (choice && !body.optionId) throw new ApiError(422, "VALIDATION", "Choose an option.");
        if (!choice && (!body.source || !body.language)) throw new ApiError(422, "VALIDATION", "Send source and language.");
        if (!choice && body.language !== match.language) throw new ApiError(422, "VALIDATION", "Use the match language.");
        if (body.source && body.source.length > RULES.limits.sourceBytes) throw new ApiError(422, "VALIDATION", "Source is too long.");
        await this.assertQuota(tx, userId, matchId, body, spec, challenge.id);
        if (choice) {
          const correct = body.optionId === snap.correctOptionId;
          const now = new Date();
          const timeUsed = Math.max(0, receivedAt.getTime() - challenge.presentedAt.getTime());
          const score = choiceRoundScore(timeUsed, round.durationMs, correct);
          const submission = await tx.submission.create({
            data: {
              matchId,
              roundIndex: body.roundIndex,
              userId,
              challengeId: challenge.id,
              kind: "graded",
              language: match.language,
              optionId: body.optionId,
              receivedAt,
              status: "judged",
              verdict: correct ? "accepted" : "wrong_answer",
              counted: true,
              judgedAt: new Date(),
              idempotencyKey: key,
            },
          });
          await tx.matchPlayerChallenge.update({
            where: { id: challenge.id },
            data: { completedAt: now, solvedAt: correct ? now : null, score: correct ? score : 0 },
          });
          const previousScore = await tx.roundScore.findUnique({
            where: { matchId_roundIndex_userId: { matchId, roundIndex: body.roundIndex, userId } },
          });
          if (previousScore) {
            await tx.roundScore.update({
              where: { matchId_roundIndex_userId: { matchId, roundIndex: body.roundIndex, userId } },
              data: {
                correct: previousScore.correct || correct,
                score: { increment: correct ? score : 0 },
                timeUsedMs: correct && (previousScore.timeUsedMs == null || timeUsed < previousScore.timeUsedMs) ? timeUsed : previousScore.timeUsedMs,
                wrongAttempts: { increment: correct ? 0 : 1 },
              },
            });
          } else {
            await tx.roundScore.create({
              data: { matchId, roundIndex: body.roundIndex, userId, correct, score: correct ? score : 0, timeUsedMs: correct ? timeUsed : null, wrongAttempts: correct ? 0 : 1, selectedOptionId: body.optionId },
            });
          }
          if (correct && now.getTime() < (round.endsAt?.getTime() ?? 0)) {
            await this.assignNextChallenge(tx, matchId, userId, match.language, match.difficulty, round, challenge.ordinal, now);
          }
          await this.refreshTotals(tx, matchId);
          const payload = { submissionId: submission.id, status: "judged", kind: "graded", verdict: submission.verdict, counted: true, score, correct };
          await tx.idempotencyKey.create({ data: { userId, key, requestHash, responseCode: 200, responseBody: payload } });
          return { httpStatus: 200, body: payload, job: null };
        }
        const submission = await tx.submission.create({
          data: {
            matchId,
            roundIndex: body.roundIndex,
            userId,
            challengeId: challenge.id,
            kind: body.kind,
            language: match.language,
            sourceText: body.source,
            receivedAt,
            status: "queued",
            idempotencyKey: key,
          },
        });
        const payload = { submissionId: submission.id, status: "queued", kind: body.kind };
        await tx.idempotencyKey.create({ data: { userId, key, requestHash, responseCode: 202, responseBody: payload } });
        return { httpStatus: 202, body: payload, job: submission.id, priority: body.kind === "graded" ? 1 : 10 };
      });
      if (result.job) await this.jobs.add("judge", { submissionId: result.job, jobId: `judge:${result.job}` }, 0, result.priority ?? 5);
      if (result.httpStatus === 200) await this.pushSnapshots(matchId, "submission");
      else await this.pushProgress(matchId, userId, body.roundIndex, "judging");
      return { httpStatus: result.httpStatus, body: result.body };
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        const saved = await this.readIdempotent(userId, key, requestHash);
        if (saved) return saved;
      }
      throw error;
    }
  }

  async submissionDetail(userId: string, matchId: string, submissionId: string) {
    const row = await this.prisma.submission.findFirst({ where: { id: submissionId, matchId, userId } });
    if (!row) throw new ApiError(404, "NOT_FOUND", "Submission not found.");
    const meta = await this.readMeta(row.id);
    return {
      submissionId: row.id,
      status: row.status,
      kind: row.kind,
      verdict: row.verdict,
      counted: row.counted,
      testsPassed: row.testsPassed,
      testsTotal: row.testsTotal,
      source: row.sourceText,
      compileStderr: meta.compileStderr,
      sampleExcerpt: meta.sampleExcerpt,
    };
  }

  async project(matchId: string, userId: string) {
    const match = await this.loadMatch(matchId);
    const you = match.players.find((player) => player.userId === userId);
    const opponent = match.players.find((player) => player.userId !== userId);
    if (!you || !opponent) throw new ApiError(404, "NOT_FOUND", "Match not found.");
    const presence = await this.redis.client.mget(`presence:${you.userId}`, `presence:${opponent.userId}`);
    const round = currentRound(match);
    const spec = round ? ROUND_BY_INDEX[round.roundIndex] : undefined;
    const challenge = round
      ? match.challenges.filter((item) => item.userId === userId && item.roundIndex === round.roundIndex).sort((a, b) => b.ordinal - a.ordinal)[0]
      : undefined;
    const snap = challenge ? asSnap(challenge.snapshot) : round ? asSnap(round.snapshot) : null;
    const mine = match.submissions.filter((item) => item.userId === userId && (!round || item.roundIndex === round.roundIndex));
    const gradedUsed = round
      ? match.submissions.filter((item) => item.challengeId === challenge?.id && item.kind === "graded" && item.verdict !== "internal_error" && item.status !== "error").length
      : 0;
    const samplesUsed = round
      ? match.submissions.filter((item) => item.challengeId === challenge?.id && item.kind === "sample").length
      : 0;
    const yourScore = round ? match.scores.find((score) => score.userId === userId && score.roundIndex === round.roundIndex) : undefined;
    const theirScore = round ? match.scores.find((score) => score.userId === opponent.userId && score.roundIndex === round.roundIndex) : undefined;
    const choice = spec?.interaction === "choose_answer";
    const showSecret = round?.status === "intermission" || match.status === "final" || match.status === "void";
    return {
      matchId: match.id,
      status: match.status,
      origin: match.origin,
      rated: match.status === "void" ? false : match.rated,
      language: match.language,
      difficulty: match.difficulty,
      serverTime: new Date().toISOString(),
      countdownEndsAt: match.status === "countdown" ? match.countdownEndsAt?.toISOString() ?? null : null,
      you: { username: you.user.username, rating: you.ratingBefore, totalScore: you.totalScore, connected: Boolean(presence[0]) },
      opponent: {
        username: opponent.user.username,
        rating: opponent.ratingBefore,
        totalScore: opponent.totalScore,
        connected: Boolean(presence[1]),
        roundStatus: round ? progressOf(opponent.userId, round.roundIndex, match) : undefined,
      },
      round: round && spec && snap ? {
        index: round.roundIndex,
        type: round.roundType,
        title: spec.title,
        interaction: spec.interaction,
        status: round.status === "intermission" ? "intermission" : round.status,
        startsAt: round.startsAt?.toISOString() ?? null,
        endsAt: round.endsAt?.toISOString() ?? null,
        challengeOrdinal: challenge?.ordinal ?? 1,
        roundScore: yourScore?.score ?? 0,
        challengeSolved: challenge?.solvedAt != null,
        promptMd: snap.promptMd,
        starterCode: snap.starterCode,
        options: choice ? snap.options : null,
        submissionsRemaining: challenge?.completedAt ? 0 : Math.max(0, spec.maxGradedSubmissions - gradedUsed),
        sampleRunsRemaining: choice ? null : Math.max(0, (spec.maxSampleRuns ?? 0) - samplesUsed),
      } : null,
      yourSubmissions: mine.map((item) => ({
        submissionId: item.id,
        kind: item.kind,
        verdict: item.verdict,
        status: item.status,
        testsPassed: item.testsPassed,
        testsTotal: item.testsTotal,
        counted: item.counted,
        receivedAt: item.receivedAt.toISOString(),
      })),
      intermission: round?.status === "intermission" ? {
        endsAt: round.intermissionEndsAt?.toISOString() ?? null,
        yourScore: yourScore?.score ?? 0,
        opponentScore: theirScore?.score ?? 0,
        correctOptionId: showSecret && choice ? snap?.correctOptionId ?? null : null,
        explanationMd: showSecret && choice ? snap?.explanationMd ?? null : null,
      } : null,
      result: match.status === "final" || match.status === "void" ? this.resultFor(match, userId) : null,
    };
  }

  async result(matchId: string, userId: string) {
    const match = await this.loadMatch(matchId);
    if (!match.players.some((player) => player.userId === userId)) throw new ApiError(404, "NOT_FOUND", "Match not found.");
    if (match.status !== "final" && match.status !== "void") throw new ApiError(409, "MATCH_NOT_ACTIVE", "The match is not finished.");
    return this.resultFor(match, userId);
  }

  async sweepStuck(): Promise<void> {
    const queued = await this.prisma.submission.findMany({
      where: { status: "queued", receivedAt: { lt: new Date(Date.now() - 15_000) } },
      take: 20,
    });
    for (const row of queued) {
      const job = await this.jobs.queue.getJob(`judge-${row.id}`);
      const state = await job?.getState();
      if (state === "active" || state === "waiting" || state === "delayed" || state === "waiting-children") continue;
      await job?.remove().catch(() => undefined);
      await this.jobs.add("judge", { submissionId: row.id, jobId: `judge:${row.id}` }, 0, 1);
    }
    const running = await this.prisma.submission.findMany({
      where: { status: "running", receivedAt: { lt: new Date(Date.now() - 60_000) } },
      take: 10,
    });
    for (const row of running) {
      const primary = await this.jobs.queue.getJob(`judge-${row.id}`);
      const primaryState = await primary?.getState();
      if (primaryState === "active" || primaryState === "waiting" || primaryState === "delayed" || primaryState === "waiting-children") continue;
      const retry = await this.jobs.queue.getJob(`judge-retry-${row.id}`);
      const retryState = await retry?.getState();
      if (retryState === "active" || retryState === "waiting" || retryState === "delayed" || retryState === "waiting-children") continue;
      await primary?.remove().catch(() => undefined);
      await retry?.remove().catch(() => undefined);
      const changed = await this.prisma.submission.updateMany({ where: { id: row.id, status: "running" }, data: { status: "queued" } });
      if (changed.count === 1) await this.jobs.add("judge", { submissionId: row.id, jobId: `judge-retry:${row.id}` }, 0, 1);
    }
  }

  private async matchBucket(language: Language, difficulty: Difficulty): Promise<void> {
    const key = queueKey(language, difficulty);
    const raw = await this.redis.client.zrange(key, 0, -1, "WITHSCORES");
    const entries: Array<{ userId: string; rating: number; waitedMs: number }> = [];
    for (let i = 0; i < raw.length; i += 2) {
      const userId = raw[i];
      const rating = Number(raw[i + 1] ?? 0);
      if (!userId) continue;
      const present = await this.redis.client.get(`presence:${userId}`);
      const meta = await this.redis.client.hgetall(metaKey(userId));
      if (!present || !meta.enqueuedAt) {
        await this.redis.client.zrem(key, userId);
        await this.redis.client.del(metaKey(userId));
        if (meta.enqueuedAt) await this.realtime.publish(userId, "queue.reset", {});
        continue;
      }
      entries.push({ userId, rating, waitedMs: Date.now() - Date.parse(meta.enqueuedAt) });
      const rank = await this.redis.client.zrank(key, userId);
      await this.realtime.publish(userId, "queue.position", {
        ahead: rank ?? 0,
        waitedMs: Date.now() - Date.parse(meta.enqueuedAt),
        windowRatingDelta: windowDelta(Date.now() - Date.parse(meta.enqueuedAt)),
      });
    }
    let best: { a: (typeof entries)[number]; b: (typeof entries)[number]; gap: number } | null = null;
    for (let i = 0; i < entries.length; i += 1) {
      for (let j = i + 1; j < entries.length; j += 1) {
        const a = entries[i];
        const b = entries[j];
        if (!a || !b) continue;
        const gap = Math.abs(a.rating - b.rating);
        if (!accepts(a.waitedMs, gap) || !accepts(b.waitedMs, gap)) continue;
        if (!best || gap < best.gap) best = { a, b, gap };
      }
    }
    if (!best) return;
    await this.redis.client.zrem(key, best.a.userId, best.b.userId);
    await this.redis.client.del(metaKey(best.a.userId), metaKey(best.b.userId));
    try {
      await this.createMatch({
        userIds: [best.a.userId, best.b.userId],
        language,
        difficulty,
        origin: "quick",
        rated: true,
      });
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "INTERNAL";
      const message = error instanceof ApiError ? error.message : "Could not start the match.";
      await this.realtime.publish(best.a.userId, "queue.error", { code, message });
      await this.realtime.publish(best.b.userId, "queue.error", { code, message });
      if (!(error instanceof ApiError) || (error.code !== "NO_PROBLEM" && error.code !== "MATCH_IN_PROGRESS")) {
        await this.redis.client.zadd(key, best.a.rating, best.a.userId, best.b.rating, best.b.userId);
      }
    }
  }

  private async createMatch(input: { userIds: [string, string]; language: Language; difficulty: Difficulty; origin: "quick" | "lobby"; rated: boolean }) {
    const [left, right] = input.userIds[0] < input.userIds[1] ? input.userIds : [input.userIds[1], input.userIds[0]];
    const low = left ?? input.userIds[0];
    const high = right ?? input.userIds[1];
    const created = await this.prisma.$transaction(async (tx) => {
      await lockUsers(tx, low, high);
      const busy = await tx.matchPlayer.findFirst({
        where: { userId: { in: [low, high] }, match: { status: { in: ["countdown", "live"] } } },
      });
      if (busy) throw new ApiError(409, "MATCH_IN_PROGRESS", "One of the players is already in a match.");
      if (input.origin === "quick") {
        const inLobby = await tx.lobbyPlayer.findFirst({ where: { userId: { in: [low, high] }, lobby: { status: { in: ["open", "countdown"] } } } });
        if (inLobby) throw new ApiError(409, "MATCH_IN_PROGRESS", "One of the players is already in a lobby.");
      }
      const picked = await this.pickProblems(tx, input.language, input.difficulty, [low, high]);
      if (!picked) throw new ApiError(409, "NO_PROBLEM", "The problem bank has no published set for this language and difficulty.");
      const since = new Date(Date.now() - RULES.matchmaking.samePairWindowHours * 3_600_000);
      const recentRated = await tx.pairHistory.count({ where: { userLow: low, userHigh: high, rated: true, playedAt: { gte: since } } });
      const rated = input.origin === "quick" && input.rated && recentRated < RULES.matchmaking.samePairRatedCap;
      const users = await tx.user.findMany({ where: { id: { in: [low, high] } } });
      const countdownEndsAt = new Date(Date.now() + RULES.countdownMs);
      const match = await tx.match.create({
        data: {
          origin: input.origin,
          rated,
          language: input.language,
          difficulty: input.difficulty,
          status: "countdown",
          countdownEndsAt,
          players: {
            create: users
              .slice()
              .sort((a, b) => (a.id < b.id ? -1 : 1))
              .map((user, index) => ({ userId: user.id, seat: index + 1, ratingBefore: user.rating })),
          },
        },
        include: { players: { include: { user: true } } },
      });
      for (const item of picked) {
        const snapshot = snapshotFromProblem(item.problem);
        await tx.matchRound.create({
          data: {
            matchId: match.id,
            roundIndex: item.round.index,
            roundType: item.round.type,
            problemId: item.problem.id,
            snapshot: snapshot as unknown as Prisma.InputJsonValue,
            durationMs: item.round.durationMs,
            status: "pending",
          },
        });
        await tx.seenProblem.createMany({
          data: [low, high].map((userId) => ({ userId, problemId: item.problem.id, matchId: match.id })),
        });
      }
      await tx.pairHistory.create({ data: { userLow: low, userHigh: high, matchId: match.id, rated } });
      return match;
    }, { maxWait: 10_000, timeout: 30_000 });
    await this.jobs.add("countdown-end", { matchId: created.id, jobId: `countdown-end:${created.id}` }, RULES.countdownMs, 2);
    for (const seat of created.players) {
      const opponent = created.players.find((player) => player.userId !== seat.userId);
      await this.realtime.publish(seat.userId, "queue.matched", {
        matchId: created.id,
        countdownEndsAt: created.countdownEndsAt?.toISOString(),
        language: created.language,
        difficulty: created.difficulty,
        rated: created.rated,
        opponentUsername: opponent?.user.username ?? "opponent",
      });
    }
    return { matchId: created.id, countdownEndsAt: created.countdownEndsAt?.toISOString() ?? new Date().toISOString(), rated: created.rated };
  }

  private async openRound(matchId: string, index: number): Promise<void> {
    const endsAt = await this.prisma.$transaction(async (tx) => {
      await lockMatch(tx, matchId);
      const match = await tx.match.findUnique({ where: { id: matchId }, include: { rounds: true, players: true } });
      if (!match || match.status === "final" || match.status === "void") return null;
      if (index === 1 && match.status === "countdown" && match.countdownEndsAt && match.countdownEndsAt.getTime() > Date.now() + 250) {
        return { wait: match.countdownEndsAt.getTime() - Date.now(), round: null as null };
      }
      const round = match.rounds.find((item) => item.roundIndex === index);
      if (!round || round.status === "active" || round.status === "closed") return null;
      const now = new Date();
      const end = new Date(now.getTime() + round.durationMs);
      if (index === 1) {
        await tx.match.update({ where: { id: matchId }, data: { status: "live", startedAt: now, currentRound: 1 } });
        await tx.lobby.updateMany({ where: { matchId, status: "countdown" }, data: { status: "started" } });
      } else {
        await tx.matchRound.updateMany({ where: { matchId, roundIndex: index - 1, status: "intermission" }, data: { status: "closed" } });
        await tx.match.update({ where: { id: matchId }, data: { currentRound: index } });
      }
      await tx.matchRound.update({ where: { id: round.id }, data: { status: "active", startsAt: now, endsAt: end } });
      for (const player of match.players) {
        await tx.matchPlayerChallenge.upsert({
          where: { matchId_roundIndex_userId_ordinal: { matchId, roundIndex: index, userId: player.userId, ordinal: 1 } },
          create: {
            matchId,
            roundIndex: index,
            userId: player.userId,
            ordinal: 1,
            problemId: round.problemId,
            snapshot: round.snapshot as unknown as Prisma.InputJsonValue,
            presentedAt: now,
          },
          update: {},
        });
      }
      return { wait: null as number | null, round: end };
    }, { maxWait: 10_000, timeout: 30_000 });
    if (!endsAt) return;
    if (endsAt.wait != null) {
      await this.jobs.add("countdown-end", { matchId, jobId: `countdown-end:${matchId}:${Date.now()}` }, endsAt.wait, 2);
      return;
    }
    if (endsAt.round) {
      await this.jobs.add("round-close", { matchId, roundIndex: index, jobId: `round-close:${matchId}:${index}` }, endsAt.round.getTime() - Date.now(), 2);
    }
    await this.pushSnapshots(matchId, "round-start", index);
  }

  private async closeRound(matchId: string, roundIndex: number): Promise<void> {
    const outcome = await this.prisma.$transaction(async (tx) => {
      await lockMatch(tx, matchId);
      const match = await tx.match.findUnique({ where: { id: matchId }, include: { rounds: true, players: true, scores: true } });
      if (!match || match.status !== "live") return "skip" as const;
      const round = match.rounds.find((item) => item.roundIndex === roundIndex);
      if (!round || round.status === "closed" || round.status === "pending") return "skip" as const;
      if (round.status === "active" && round.endsAt && round.endsAt.getTime() > Date.now() + 250) return "early" as const;
      const pending = await tx.submission.count({ where: { matchId, roundIndex, kind: "graded", status: { in: ["queued", "running"] } } });
      if (pending > 0 && round.endsAt && Date.now() < round.endsAt.getTime() + RULES.judgeGraceMs) return "wait" as const;
      if (pending > 0) {
        await tx.submission.updateMany({
          where: { matchId, roundIndex, kind: "graded", status: { in: ["queued", "running"] } },
          data: { status: "error", verdict: "internal_error", judgedAt: new Date() },
        });
      }
      for (const player of match.players) {
        const has = match.scores.some((score) => score.userId === player.userId && score.roundIndex === roundIndex);
        const wrongAttempts = await tx.submission.count({
          where: {
            matchId,
            roundIndex,
            userId: player.userId,
            kind: "graded",
            status: "judged",
            verdict: { notIn: ["accepted", "internal_error"] },
          },
        });
        if (!has) {
          await tx.roundScore.create({
            data: { matchId, roundIndex, userId: player.userId, correct: false, score: 0, wrongAttempts },
          });
        } else {
          await tx.roundScore.update({
            where: { matchId_roundIndex_userId: { matchId, roundIndex, userId: player.userId } },
            data: { wrongAttempts },
          });
        }
      }
      if (roundIndex < 4) {
        const intermissionEndsAt = new Date(Date.now() + RULES.intermissionMs);
        await tx.matchRound.update({ where: { id: round.id }, data: { status: "intermission", intermissionEndsAt } });
        await this.refreshTotals(tx, matchId);
        return "intermission" as const;
      }
      await tx.matchRound.update({ where: { id: round.id }, data: { status: "closed" } });
      await this.finalize(tx, matchId, "completed", null);
      return "final" as const;
    }, { maxWait: 10_000, timeout: 30_000 });
    if (outcome === "early" || outcome === "wait") {
      await this.jobs.add("round-close", { matchId, roundIndex, jobId: `round-close:${matchId}:${roundIndex}:${Date.now()}` }, 1000, 2);
      return;
    }
    if (outcome === "intermission") {
      await this.jobs.add("intermission-end", { matchId, roundIndex, jobId: `intermission-end:${matchId}:${roundIndex}` }, RULES.intermissionMs, 2);
    }
    if (outcome === "intermission" || outcome === "final") await this.pushSnapshots(matchId, outcome === "final" ? "ended" : "round-end", roundIndex);
  }

  private async forfeitIfAbsent(userId: string): Promise<void> {
    if (await this.redis.client.get(`presence:${userId}`)) return;
    const seat = await this.prisma.matchPlayer.findFirst({
      where: { userId, match: { status: { in: ["countdown", "live"] } } },
      include: { match: { include: { players: true, rounds: true, scores: true, submissions: true } } },
    });
    if (!seat) return;
    const match = seat.match;
    const present = match.players.find((player) => player.userId !== userId);
    if (!present) return;
    let ended = false;
    await this.prisma.$transaction(async (tx) => {
      await lockMatch(tx, match.id);
      const fresh = await tx.match.findUnique({ where: { id: match.id } });
      if (!fresh || (fresh.status !== "countdown" && fresh.status !== "live")) return;
      const round1 = match.rounds.find((round) => round.roundIndex === 1);
      const submissions = match.submissions.length;
      const quiet = fresh.status === "countdown" || (
        fresh.currentRound === 1 && submissions === 0 && !!round1?.startsAt &&
        Date.now() < round1.startsAt.getTime() + RULES.voidIfNoSubmissionWithinMs
      );
      if (quiet) {
        await this.voidMatch(tx, match, userId);
        ended = true;
        return;
      }
      const absentScore = match.scores.filter((score) => score.userId === userId).reduce((sum, score) => sum + score.score, 0);
      const presentScore = match.scores.filter((score) => score.userId === present.userId).reduce((sum, score) => sum + score.score, 0);
      if (absentScore > presentScore) return;
      for (const round of match.rounds) {
        for (const player of match.players) {
          const has = match.scores.some((score) => score.userId === player.userId && score.roundIndex === round.roundIndex);
          if (!has) {
            await tx.roundScore.create({ data: { matchId: match.id, roundIndex: round.roundIndex, userId: player.userId, correct: false, score: 0, wrongAttempts: 0 } });
          }
        }
      }
      await tx.matchPlayer.update({ where: { matchId_userId: { matchId: match.id, userId } }, data: { forfeit: true } });
      await tx.matchRound.updateMany({ where: { matchId: match.id, status: { in: ["active", "intermission", "pending"] } }, data: { status: "closed" } });
      await this.finalize(tx, match.id, "forfeit", present.userId);
      ended = true;
    });
    if (ended) await this.pushSnapshots(match.id, "ended");
    else await this.realtime.publish(present.userId, "match.opponent.connection", { connected: false });
  }

  private async judgeSubmission(submissionId: string): Promise<void> {
    const claimed = await this.prisma.submission.updateMany({ where: { id: submissionId, status: "queued" }, data: { status: "running" } });
    if (claimed.count === 0) return;
    const submission = await this.prisma.submission.findUnique({ where: { id: submissionId } });
    if (!submission?.sourceText || !isLanguage(submission.language)) return;
    const round = await this.prisma.matchRound.findUnique({ where: { matchId_roundIndex: { matchId: submission.matchId, roundIndex: submission.roundIndex } } });
    if (!round) return;
    const challenge = submission.challengeId
      ? await this.prisma.matchPlayerChallenge.findUnique({ where: { id: submission.challengeId } })
      : null;
    const snap = challenge ? asSnap(challenge.snapshot) : asSnap(round.snapshot);
    const cases: JudgeCase[] = submission.kind === "sample"
      ? snap.samples.map((test) => ({ ...test, visibility: "sample" as const }))
      : [
          ...snap.samples.map((test) => ({ ...test, visibility: "sample" as const })),
          ...snap.hidden.map((test) => ({ ...test, visibility: "hidden" as const })),
        ];
    const outcome = await this.judge.execute(submission.language, submission.sourceText, cases, {
      timeLimitMs: snap.timeLimitMs,
      memoryLimitKb: snap.memoryLimitKb,
    });
    await this.redis.client.set(`submeta:${submission.id}`, JSON.stringify({ compileStderr: outcome.compileStderr, sampleExcerpt: outcome.sampleExcerpt }), "EX", 86_400);
    const internal = outcome.verdict === "internal_error";
    let score: number | null = null;
    let counted = false;
    const applied = await this.prisma.$transaction(async (tx) => {
      await lockMatch(tx, submission.matchId);
      const fresh = await tx.submission.findUnique({ where: { id: submission.id } });
      const match = await tx.match.findUnique({ where: { id: submission.matchId }, select: { status: true, language: true, difficulty: true } });
      if (!fresh || fresh.status !== "running" || match?.status !== "live") return false;
      const challengeState = fresh.challengeId
        ? await tx.matchPlayerChallenge.findUnique({ where: { id: fresh.challengeId } })
        : null;
      counted = Boolean(
        submission.kind === "graded" &&
        outcome.verdict === "accepted" &&
        challengeState &&
        !challengeState.completedAt &&
        round.endsAt &&
        submission.receivedAt.getTime() <= round.endsAt.getTime(),
      );
      await tx.submission.update({
        where: { id: submission.id },
        data: {
          status: internal ? "error" : "judged",
          verdict: outcome.verdict,
          testsPassed: outcome.testsPassed,
          testsTotal: outcome.testsTotal,
          judgedAt: new Date(),
          counted,
        },
      });
      await tx.submissionTest.createMany({
        data: outcome.tests.map((test) => ({
          submissionId: submission.id,
          ordinal: test.ordinal,
          visibility: test.visibility,
          verdict: test.verdict,
          timeMs: test.timeMs,
          stdoutExcerpt: test.stdoutExcerpt,
        })),
        skipDuplicates: true,
      });
      if (counted && challengeState) {
        const wrong = await tx.submission.count({
          where: {
            challengeId: challengeState.id,
            kind: "graded",
            id: { not: submission.id },
            receivedAt: { lt: submission.receivedAt },
            verdict: { notIn: ["accepted", "internal_error"] },
          },
        });
        const timeUsed = Math.max(0, submission.receivedAt.getTime() - challengeState.presentedAt.getTime());
        score = codeRoundScore(timeUsed, round.durationMs, wrong);
        await tx.matchPlayerChallenge.update({
          where: { id: challengeState.id },
          data: { completedAt: new Date(), solvedAt: new Date(), score },
        });
        const existing = await tx.roundScore.findUnique({
          where: { matchId_roundIndex_userId: { matchId: submission.matchId, roundIndex: submission.roundIndex, userId: submission.userId } },
        });
        if (!existing) {
          await tx.roundScore.create({
            data: { matchId: submission.matchId, roundIndex: submission.roundIndex, userId: submission.userId, correct: true, score, timeUsedMs: timeUsed, wrongAttempts: wrong },
          });
        } else {
          await tx.roundScore.update({
            where: { matchId_roundIndex_userId: { matchId: submission.matchId, roundIndex: submission.roundIndex, userId: submission.userId } },
            data: {
              correct: true,
              score: { increment: score },
              timeUsedMs: existing.timeUsedMs == null || timeUsed < existing.timeUsedMs ? timeUsed : existing.timeUsedMs,
              wrongAttempts: { increment: wrong },
            },
          });
        }
        if (round.endsAt && Date.now() < round.endsAt.getTime()) {
          await this.assignNextChallenge(tx, submission.matchId, submission.userId, match.language, match.difficulty, round, challengeState.ordinal, new Date());
        }
        await this.refreshTotals(tx, submission.matchId);
      }
      return true;
    });
    if (!applied) return;
    await this.realtime.publish(submission.userId, "submission.result", {
      submissionId: submission.id,
      roundIndex: submission.roundIndex,
      kind: submission.kind,
      status: internal ? "error" : "judged",
      verdict: outcome.verdict,
      counted,
      testsPassed: outcome.testsPassed,
      testsTotal: outcome.testsTotal,
      score,
      compileStderr: outcome.verdict === "compile_error" || outcome.verdict === "runtime_error" ? outcome.compileStderr : null,
      sampleExcerpt: outcome.sampleExcerpt,
    });
    await this.pushSnapshots(submission.matchId, "submission");
  }

  private async finalize(tx: Tx, matchId: string, endReason: "completed" | "forfeit", forcedWinner: string | null): Promise<void> {
    await tx.submission.updateMany({
      where: { matchId, status: { in: ["queued", "running"] } },
      data: { status: "error", verdict: "internal_error", judgedAt: new Date() },
    });
    const match = await tx.match.findUnique({ where: { id: matchId }, include: { players: true, scores: true } });
    if (!match || match.status === "final" || match.status === "void") return;
    const [a, b] = match.players;
    if (!a || !b) return;
    await lockUsers(tx, a.userId < b.userId ? a.userId : b.userId, a.userId < b.userId ? b.userId : a.userId);
    const totals = new Map<string, { score: number; time: number }>();
    for (const player of match.players) {
      const rows = match.scores.filter((score) => score.userId === player.userId);
      totals.set(player.userId, {
        score: rows.reduce((sum, row) => sum + row.score, 0),
        time: rows.filter((row) => row.correct && row.timeUsedMs != null).reduce((sum, row) => sum + (row.timeUsedMs ?? 0), 0),
      });
    }
    let winner = forcedWinner;
    let reason: "completed" | "forfeit" | "draw" = endReason;
    if (!winner && endReason !== "forfeit") {
      const left = totals.get(a.userId);
      const right = totals.get(b.userId);
      if (left && right) {
        if (left.score > right.score) winner = a.userId;
        else if (right.score > left.score) winner = b.userId;
        else if (left.time < right.time) winner = a.userId;
        else if (right.time < left.time) winner = b.userId;
        else { winner = null; reason = "completed"; }
      }
    }
    if (!winner && reason === "completed") reason = "draw";
    const users = await tx.user.findMany({ where: { id: { in: [a.userId, b.userId] } } });
    for (const player of match.players) {
      const opponent = match.players.find((item) => item.userId !== player.userId);
      const user = users.find((item) => item.id === player.userId);
      if (!opponent || !user) continue;
      const outcome = winner == null ? "draw" : winner === player.userId ? "win" : "loss";
      const total = totals.get(player.userId);
      let ratingAfter = player.ratingBefore;
      if (match.rated) {
        const actual = outcome === "win" ? 1 : outcome === "draw" ? 0.5 : 0;
        const delta = eloDelta(player.ratingBefore, opponent.ratingBefore, actual, user.ratedMatches);
        ratingAfter = applyElo(player.ratingBefore, delta);
        const expected = 1 / (1 + 10 ** ((opponent.ratingBefore - player.ratingBefore) / RULES.elo.scale));
        await tx.ratingEvent.create({
          data: {
            userId: player.userId,
            matchId,
            ratingBefore: player.ratingBefore,
            ratingAfter,
            delta,
            k: eloK(player.ratingBefore, user.ratedMatches),
            expectedScore: new Prisma.Decimal(expected.toFixed(6)),
            actualScore: new Prisma.Decimal(actual.toFixed(2)),
          },
        });
        await tx.user.update({
          where: { id: player.userId },
          data: {
            rating: ratingAfter,
            ratedMatches: { increment: 1 },
            wins: outcome === "win" ? { increment: 1 } : undefined,
            losses: outcome === "loss" ? { increment: 1 } : undefined,
            draws: outcome === "draw" ? { increment: 1 } : undefined,
          },
        });
      } else {
        await tx.user.update({
          where: { id: player.userId },
          data: {
            wins: outcome === "win" ? { increment: 1 } : undefined,
            losses: outcome === "loss" ? { increment: 1 } : undefined,
            draws: outcome === "draw" ? { increment: 1 } : undefined,
          },
        });
      }
      await tx.matchPlayer.update({
        where: { matchId_userId: { matchId, userId: player.userId } },
        data: { totalScore: total?.score ?? 0, totalCorrectTimeMs: total?.time ?? 0, outcome, ratingAfter },
      });
    }
    await tx.match.update({
      where: { id: matchId },
      data: { status: "final", endReason: reason === "draw" ? "draw" : reason, winnerUserId: winner, endedAt: new Date() },
    });
  }

  private async voidMatch(tx: Tx, match: { id: string; players: Array<{ userId: string; ratingBefore: number }> }, absentUserId: string | null): Promise<void> {
    await tx.submission.updateMany({
      where: { matchId: match.id, status: { in: ["queued", "running"] } },
      data: { status: "error", verdict: "internal_error", judgedAt: new Date() },
    });
    await tx.match.update({ where: { id: match.id }, data: { status: "void", endReason: "void_early", endedAt: new Date(), winnerUserId: null } });
    for (const player of match.players) {
      await tx.matchPlayer.update({
        where: { matchId_userId: { matchId: match.id, userId: player.userId } },
        data: { ratingAfter: player.ratingBefore, outcome: null },
      });
    }
    const lobby = await tx.lobby.findFirst({ where: { matchId: match.id } });
    if (!lobby) return;
    if (absentUserId) await tx.lobbyPlayer.deleteMany({ where: { lobbyId: lobby.id, userId: absentUserId } });
    const hostRemains = !absentUserId || lobby.hostUserId !== absentUserId;
    await tx.lobby.update({
      where: { id: lobby.id },
      data: { status: hostRemains ? "open" : "cancelled", matchId: null },
    });
  }

  private async expireLobby(lobbyId: string): Promise<void> {
    const lobby = await this.prisma.lobby.findUnique({ where: { id: lobbyId } });
    if (!lobby || lobby.status !== "open") return;
    if (lobby.expiresAt.getTime() > Date.now()) return;
    await this.prisma.lobby.update({ where: { id: lobbyId }, data: { status: "expired" } });
  }

  private async pickProblems(tx: Tx, language: string, difficulty: string, userIds: string[]) {
    const recent = await tx.seenProblem.findMany({
      where: { userId: { in: userIds } },
      orderBy: { seenAt: "desc" },
      take: RULES.matchmaking.avoidRecentProblems * 2,
      select: { problemId: true },
    });
    const avoid = recent.map((row) => row.problemId);
    const picked = [];
    for (const round of RULES.rounds) {
      let problem = await tx.problem.findFirst({
        where: { language, difficulty, roundType: round.type, isPublished: true, ...(avoid.length ? { id: { notIn: avoid } } : {}) },
        include: { tests: true },
      });
      if (!problem) {
        problem = await tx.problem.findFirst({
          where: { language, difficulty, roundType: round.type, isPublished: true },
          include: { tests: true },
        });
      }
      if (!problem) return null;
      picked.push({ round, problem });
    }
    return picked;
  }

  private async assignNextChallenge(
    tx: Tx,
    matchId: string,
    userId: string,
    language: string,
    difficulty: string,
    round: { roundIndex: number; roundType: string },
    previousOrdinal: number,
    presentedAt: Date,
  ): Promise<boolean> {
    const used = await tx.matchPlayerChallenge.findMany({
      where: { matchId, roundIndex: round.roundIndex, userId },
      select: { problemId: true },
    });
    const usedIds = used.map((item) => item.problemId);
    const recent = await tx.seenProblem.findMany({
      where: { userId },
      orderBy: { seenAt: "desc" },
      take: RULES.matchmaking.avoidRecentProblems,
      select: { problemId: true },
    });
    const notIn = [...new Set([...usedIds, ...recent.map((item) => item.problemId)])];
    let candidates = await tx.problem.findMany({
      where: { language, difficulty, roundType: round.roundType, isPublished: true, ...(notIn.length ? { id: { notIn } } : {}) },
      include: { tests: true },
      take: 100,
    });
    if (!candidates.length) {
      candidates = await tx.problem.findMany({
        where: { language, difficulty, roundType: round.roundType, isPublished: true, ...(usedIds.length ? { id: { notIn: usedIds } } : {}) },
        include: { tests: true },
        take: 100,
      });
    }
    if (!candidates.length) return false;
    const problem = candidates[randomBytes(4).readUInt32BE(0) % candidates.length]!;
    const snapshot = snapshotFromProblem(problem);
    await tx.matchPlayerChallenge.create({
      data: {
        matchId,
        roundIndex: round.roundIndex,
        userId,
        ordinal: previousOrdinal + 1,
        problemId: problem.id,
        snapshot: snapshot as unknown as Prisma.InputJsonValue,
        presentedAt,
      },
    });
    await tx.seenProblem.create({ data: { userId, problemId: problem.id, matchId } });
    return true;
  }

  private async assertQuota(tx: Tx, userId: string, matchId: string, body: SubmitBody, spec: (typeof RULES.rounds)[number], challengeId: string): Promise<void> {
    if (body.kind === "graded") {
      await rateLimit(this.redis.client, `rl:graded:${userId}`, RULES.rateLimits.gradedSubmissionsPerUserPerMin, 60);
      const used = await tx.submission.count({
        where: { matchId, challengeId, userId, kind: "graded", status: { not: "error" }, NOT: { verdict: "internal_error" } },
      });
      if (used >= spec.maxGradedSubmissions) throw new ApiError(409, "SUBMISSION_QUOTA", "No graded submissions left for this question.");
    } else {
      await rateLimit(this.redis.client, `rl:sample:${userId}`, RULES.rateLimits.sampleRunsPerUserPerMin, 60);
      const used = await tx.submission.count({ where: { challengeId, userId, kind: "sample" } });
      if (used >= (spec.maxSampleRuns ?? 0)) throw new ApiError(409, "SUBMISSION_QUOTA", "No sample runs left for this round.");
      const last = await tx.submission.findFirst({
        where: { challengeId, userId, kind: "sample" },
        orderBy: { receivedAt: "desc" },
      });
      const cooldown = spec.sampleRunCooldownMs ?? 0;
      if (last && Date.now() - last.receivedAt.getTime() < cooldown) {
        throw new ApiError(429, "RATE_LIMITED", "Wait before the next sample run.", {
          retryAfter: Math.ceil((cooldown - (Date.now() - last.receivedAt.getTime())) / 1000),
        });
      }
    }
  }

  private async refreshTotals(tx: Tx, matchId: string): Promise<void> {
    const scores = await tx.roundScore.findMany({ where: { matchId } });
    const players = await tx.matchPlayer.findMany({ where: { matchId } });
    for (const player of players) {
      const rows = scores.filter((score) => score.userId === player.userId);
      await tx.matchPlayer.update({
        where: { matchId_userId: { matchId, userId: player.userId } },
        data: {
          totalScore: rows.reduce((sum, row) => sum + row.score, 0),
          totalCorrectTimeMs: rows.filter((row) => row.correct).reduce((sum, row) => sum + (row.timeUsedMs ?? 0), 0),
        },
      });
    }
  }

  private resultFor(match: Loaded, userId: string) {
    const you = match.players.find((player) => player.userId === userId);
    const opponent = match.players.find((player) => player.userId !== userId);
    if (!you || !opponent) throw new ApiError(404, "NOT_FOUND", "Match not found.");
    const rated = match.status === "void" ? false : match.rated;
    const playerView = (player: Loaded["players"][number]) => ({
      username: player.user.username,
      outcome: match.status === "void" ? null : player.outcome,
      totalScore: player.totalScore,
      ratingBefore: player.ratingBefore,
      ratingAfter: player.ratingAfter ?? player.ratingBefore,
      ratingDelta: rated && player.ratingAfter != null ? player.ratingAfter - player.ratingBefore : null,
    });
    const rounds = match.rounds.slice().sort((a, b) => a.roundIndex - b.roundIndex).map((round) => {
      const spec = ROUND_BY_INDEX[round.roundIndex];
      const snap = asSnap(round.snapshot);
      const yours = match.scores.find((score) => score.userId === userId && score.roundIndex === round.roundIndex);
      const theirs = match.scores.find((score) => score.userId === opponent.userId && score.roundIndex === round.roundIndex);
      return {
        index: round.roundIndex,
        type: round.roundType,
        title: spec?.title ?? round.roundType,
        yourScore: yours?.score ?? 0,
        opponentScore: theirs?.score ?? 0,
        yourTimeMs: yours?.timeUsedMs ?? null,
        opponentTimeMs: theirs?.timeUsedMs ?? null,
        explanationMd: snap.explanationMd,
        correctOptionId: snap.correctOptionId,
        yourOptionId: yours?.selectedOptionId ?? null,
        opponentOptionId: theirs?.selectedOptionId ?? null,
        yourBestSource: bestSource(match.submissions, userId, round.roundIndex),
        opponentBestSource: bestSource(match.submissions, opponent.userId, round.roundIndex),
      };
    });
    return {
      matchId: match.id,
      status: match.status,
      rated,
      endReason: match.endReason,
      language: match.language,
      difficulty: match.difficulty,
      you: playerView(you),
      opponent: playerView(opponent),
      rounds,
    };
  }

  private async loadMatch(matchId: string): Promise<Loaded> {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: {
        players: { include: { user: true } },
        rounds: { orderBy: { roundIndex: "asc" } },
        challenges: true,
        scores: true,
        submissions: { orderBy: { receivedAt: "asc" } },
      },
    });
    if (!match) throw new ApiError(404, "NOT_FOUND", "Match not found.");
    return match;
  }

  private async pushSnapshots(matchId: string, kind: "round-start" | "round-end" | "ended" | "submission", roundIndex?: number): Promise<void> {
    const match = await this.prisma.match.findUnique({ where: { id: matchId }, include: { players: true } });
    if (!match) return;
    for (const player of match.players) {
      const snap = await this.project(matchId, player.userId);
      if (kind === "ended" && snap.result) await this.realtime.publish(player.userId, "match.ended", snap.result);
      if (kind === "round-start" && snap.round) {
        await this.realtime.publish(player.userId, "match.round.started", { ...snap.round, roundIndex: snap.round.index, serverTime: snap.serverTime });
      }
      if (kind === "round-end") {
        await this.realtime.publish(player.userId, "match.round.ended", {
          roundIndex,
          yourScore: snap.intermission?.yourScore ?? 0,
          opponentScore: snap.intermission?.opponentScore ?? 0,
          correctOptionId: snap.intermission?.correctOptionId ?? null,
          explanationMd: snap.intermission?.explanationMd ?? null,
          intermissionEndsAt: snap.intermission?.endsAt ?? null,
        });
      }
      await this.realtime.publish(player.userId, "match.snapshot", snap);
      if (snap.opponent.roundStatus) {
        await this.realtime.publish(player.userId, "match.opponent.progress", {
          roundIndex: snap.round?.index ?? roundIndex ?? null,
          status: snap.opponent.roundStatus,
          totalScore: snap.opponent.totalScore,
        });
      }
    }
  }

  private async pushProgress(matchId: string, userId: string, roundIndex: number, status: string): Promise<void> {
    const match = await this.prisma.match.findUnique({ where: { id: matchId }, include: { players: true } });
    const other = match?.players.find((player) => player.userId !== userId);
    if (other) await this.realtime.publish(other.userId, "match.opponent.progress", { roundIndex, status, totalScore: null });
  }

  private async noteDisconnect(userId: string): Promise<void> {
    await this.prisma.matchPlayer.updateMany({
      where: { userId, lastDisconnectedAt: null, match: { status: { in: ["countdown", "live"] } } },
      data: { lastDisconnectedAt: new Date() },
    });
    const active = await this.prisma.matchPlayer.findFirst({ where: { userId, match: { status: { in: ["countdown", "live"] } } } });
    if (!active) return;
    await this.jobs.add("disconnect-forfeit", { userId, jobId: `disconnect-forfeit:${userId}` }, RULES.disconnect.reconnectGraceMs, 2);
    const other = await this.prisma.matchPlayer.findFirst({ where: { matchId: active.matchId, userId: { not: userId } } });
    if (other) await this.realtime.publish(other.userId, "match.opponent.connection", { connected: false });
  }

  private async noteReconnect(userId: string): Promise<void> {
    const job = await this.jobs.queue.getJob(`disconnect-forfeit:${userId}`);
    await job?.remove().catch(() => undefined);
    await this.prisma.matchPlayer.updateMany({
      where: { userId, match: { status: { in: ["countdown", "live"] } } },
      data: { lastDisconnectedAt: null },
    });
  }

  private async publishPosition(userId: string): Promise<void> {
    const meta = await this.redis.client.hgetall(metaKey(userId));
    if (!meta.language || !meta.difficulty || !meta.enqueuedAt) return;
    const rank = await this.redis.client.zrank(queueKey(meta.language, meta.difficulty), userId);
    const waitedMs = Date.now() - Date.parse(meta.enqueuedAt);
    await this.realtime.publish(userId, "queue.position", { ahead: rank ?? 0, waitedMs, windowRatingDelta: windowDelta(waitedMs) });
  }

  private async readIdempotent(userId: string, key: string, requestHash: string) {
    const row = await this.prisma.idempotencyKey.findUnique({ where: { userId_key: { userId, key } } });
    if (!row) return null;
    if (row.requestHash !== requestHash) throw new ApiError(409, "IDEMPOTENCY_CONFLICT", "That key was used for a different submit.");
    return { httpStatus: row.responseCode, body: row.responseBody as Record<string, unknown> };
  }

  private async readMeta(submissionId: string): Promise<{ compileStderr: string | null; sampleExcerpt: string | null }> {
    const raw = await this.redis.client.get(`submeta:${submissionId}`);
    if (!raw) return { compileStderr: null, sampleExcerpt: null };
    const parsed = JSON.parse(raw) as { compileStderr?: string | null; sampleExcerpt?: string | null };
    return { compileStderr: parsed.compileStderr ?? null, sampleExcerpt: parsed.sampleExcerpt ?? null };
  }

  private async assertFree(userId: string): Promise<void> {
    const active = await this.prisma.matchPlayer.findFirst({ where: { userId, match: { status: { in: ["countdown", "live"] } } } });
    if (active) throw new ApiError(409, "MATCH_IN_PROGRESS", "Finish your current match first.");
    const lobby = await this.prisma.lobbyPlayer.findFirst({ where: { userId, lobby: { status: { in: ["open", "countdown"] } } } });
    if (lobby) throw new ApiError(409, "MATCH_IN_PROGRESS", "Leave your lobby first.");
  }

  private async requireUser(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new ApiError(401, "AUTH_INVALID", "Sign in required.");
    return user;
  }

  private async findLobby(code: string) {
    const normalized = code.trim().toUpperCase();
    const lobby = await this.prisma.lobby.findUnique({ where: { code: normalized }, include: lobbyInclude });
    if (!lobby) throw new ApiError(404, "LOBBY_NOT_FOUND", "Lobby not found.");
    return lobby;
  }

  private async shapeLobby(lobby: LobbyRow) {
    return {
      code: lobby.code,
      language: lobby.language,
      difficulty: lobby.difficulty,
      status: lobby.status,
      hostUsername: lobby.host.username,
      players: lobby.players.map((player) => ({ username: player.user.username })),
      expiresAt: lobby.expiresAt.toISOString(),
      matchId: lobby.matchId ?? undefined,
      countdownEndsAt: lobby.match?.countdownEndsAt?.toISOString(),
    };
  }

  private async publishLobby(view: Awaited<ReturnType<ArenaService["shapeLobby"]>>, userIds: string[]): Promise<void> {
    for (const userId of userIds) await this.realtime.publish(userId, "lobby.state", view);
  }
}

type Loaded = PrismaTypes.MatchGetPayload<{
  include: { players: { include: { user: true } }; rounds: true; challenges: true; scores: true; submissions: true };
}>;

const lobbyInclude = { host: true, players: { include: { user: true } }, match: true } satisfies Prisma.LobbyInclude;
type LobbyRow = PrismaTypes.LobbyGetPayload<{ include: typeof lobbyInclude }>;

function queueKey(language: string, difficulty: string): string {
  return `queue:${language}:${difficulty}`;
}

function metaKey(userId: string): string {
  return `queue:meta:${userId}`;
}

function windowDelta(waitedMs: number): number | null {
  let delta: number | null = 100;
  for (const window of RULES.matchmaking.windows) {
    if (waitedMs >= window.afterMs) delta = window.ratingDelta;
  }
  return delta;
}

function accepts(waitedMs: number, gap: number): boolean {
  const delta = windowDelta(waitedMs);
  return delta == null || gap <= delta;
}

function makeCode(): string {
  const alphabet = RULES.lobby.codeAlphabet;
  const bytes = randomBytes(RULES.lobby.codeLength);
  let code = "";
  for (let i = 0; i < RULES.lobby.codeLength; i += 1) code += alphabet[(bytes[i] ?? 0) % alphabet.length] ?? "A";
  return code;
}

function asSnap(value: Prisma.JsonValue): Snap {
  return value as Snap;
}

function snapshotFromProblem(problem: ProblemWithTests): Snap {
  const tests = problem.tests.slice().sort((a, b) => a.ordinal - b.ordinal);
  return {
    problemId: problem.id,
    slug: problem.slug,
    roundType: problem.roundType,
    language: problem.language,
    title: problem.title,
    promptMd: problem.promptMd,
    starterCode: problem.starterCode,
    explanationMd: problem.explanationMd,
    options: Array.isArray(problem.options) ? problem.options as Snap["options"] : null,
    correctOptionId: problem.correctOptionId,
    timeLimitMs: problem.timeLimitMs,
    memoryLimitKb: problem.memoryLimitKb,
    samples: tests.filter((test) => test.visibility === "sample").map((test) => ({ ordinal: test.ordinal, input: test.inputText, expectedOutput: test.expectedOutput })),
    hidden: tests.filter((test) => test.visibility === "hidden").map((test) => ({ ordinal: test.ordinal, input: test.inputText, expectedOutput: test.expectedOutput })),
  };
}

function currentRound(match: Loaded) {
  if (match.status === "countdown" || match.status === "void") return null;
  const active = match.rounds.find((round) => round.status === "active" || round.status === "intermission");
  if (active) return active;
  return match.rounds.slice().sort((a, b) => b.roundIndex - a.roundIndex)[0] ?? null;
}

function progressOf(userId: string, roundIndex: number, match: Loaded): "solving" | "judging" | "correct" | "wrong" {
  const score = match.scores.find((item) => item.userId === userId && item.roundIndex === roundIndex);
  const challenge = match.challenges
    .filter((item) => item.userId === userId && item.roundIndex === roundIndex)
    .sort((a, b) => b.ordinal - a.ordinal)[0];
  if (!challenge) return score?.correct ? "correct" : "solving";
  if (challenge.completedAt) return score?.correct ? "correct" : "wrong";
  const graded = match.submissions.filter((item) => item.challengeId === challenge.id && item.kind === "graded");
  const latest = graded[graded.length - 1];
  if (!latest) return "solving";
  if (latest.status === "queued" || latest.status === "running") return "judging";
  if (latest.verdict && latest.verdict !== "accepted" && latest.verdict !== "internal_error") return "wrong";
  return "solving";
}

function bestSource(submissions: Loaded["submissions"], userId: string, roundIndex: number): string | null {
  const rows = submissions.filter((item) => item.userId === userId && item.roundIndex === roundIndex && item.kind === "graded" && item.sourceText);
  rows.sort((a, b) => (b.testsPassed ?? -1) - (a.testsPassed ?? -1) || a.receivedAt.getTime() - b.receivedAt.getTime());
  return rows[0]?.sourceText ?? null;
}

async function lockUsers(tx: Tx, low: string, high: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${low}))`;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${high}))`;
}

async function lockMatch(tx: Tx, matchId: string): Promise<void> {
  await tx.$queryRaw`SELECT id FROM matches WHERE id = ${matchId}::uuid FOR UPDATE`;
}
