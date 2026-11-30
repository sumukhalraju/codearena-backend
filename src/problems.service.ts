import { Injectable } from "@nestjs/common";
import { Prisma, type Problem } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { ApiError } from "./api-error";
import { isDifficulty, isLanguage, languageById, RULES, type Language } from "./domain/rules";
import { JobsService } from "./jobs.service";
import { JudgeService, type JudgeCase } from "./judge.service";
import { PrismaService } from "./prisma.service";
import { RedisService } from "./redis.service";

export type Draft = {
  slug: string;
  language: string;
  difficulty: string;
  roundType: string;
  title: string;
  promptMd: string;
  starterCode?: string | null;
  explanationMd: string;
  options?: Array<{ id: string; text: string }> | null;
  correctOptionId?: string | null;
  timeLimitMs?: number;
  memoryLimitKb?: number;
  samples?: Array<{ input: string; expectedOutput: string }>;
  hidden?: Array<{ input: string; expectedOutput: string }>;
};

@Injectable()
export class ProblemsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
    private readonly judge: JudgeService,
    private readonly redis: RedisService,
  ) {}

  async listPublished(filter: { language?: string; difficulty?: string; roundType?: string }) {
    const items = await this.prisma.problem.findMany({
      where: {
        isPublished: true,
        language: filter.language,
        difficulty: filter.difficulty,
        roundType: filter.roundType,
      },
      orderBy: { slug: "asc" },
      select: { id: true, slug: true, title: true, language: true, difficulty: true, roundType: true },
    });
    return { items };
  }

  async getForSetter(id: string, role: string) {
    if (role !== "setter" && role !== "admin") throw new ApiError(404, "NOT_FOUND", "Problem not found.");
    const problem = await this.prisma.problem.findUnique({ where: { id }, include: { tests: { orderBy: { ordinal: "asc" } } } });
    if (!problem) throw new ApiError(404, "NOT_FOUND", "Problem not found.");
    return toProblem(problem);
  }

  async create(userId: string, role: string, draft: Draft) {
    this.requireSetter(role);
    const data = this.normalize(draft);
    try {
      const problem = await this.prisma.problem.create({
        data: { ...data.problem, createdBy: userId, tests: { create: data.tests } },
        include: { tests: true },
      });
      return toProblem(problem);
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ApiError(409, "VALIDATION", "That slug is already used.");
      }
      throw error;
    }
  }

  async update(id: string, role: string, draft: Draft) {
    this.requireSetter(role);
    const current = await this.prisma.problem.findUnique({ where: { id } });
    if (!current) throw new ApiError(404, "NOT_FOUND", "Problem not found.");
    if (current.isPublished) throw new ApiError(409, "PROBLEM_FROZEN", "Unpublish the problem before editing it.");
    const data = this.normalize(draft);
    await this.prisma.testCase.deleteMany({ where: { problemId: id } });
    const problem = await this.prisma.problem.update({
      where: { id },
      data: {
        ...data.problem,
        referencePassedAt: null,
        tests: { create: data.tests },
      },
      include: { tests: true },
    });
    return toProblem(problem);
  }

  async publish(id: string, role: string) {
    this.requireSetter(role);
    const problem = await this.prisma.problem.findUnique({ where: { id }, include: { tests: true } });
    if (!problem) throw new ApiError(404, "NOT_FOUND", "Problem not found.");
    const choice = problem.roundType === "predict" || problem.roundType === "logic";
    if (choice) {
      const options = Array.isArray(problem.options) ? problem.options : [];
      if (options.length !== 4 || !problem.correctOptionId || !problem.starterCode) {
        throw new ApiError(422, "VALIDATION", "A choice problem needs a starter and exactly four options.");
      }
    } else if (!problem.referencePassedAt) {
      throw new ApiError(422, "VALIDATION", "Run a reference solution that passes every test before publishing.");
    }
    const updated = await this.prisma.problem.update({
      where: { id },
      data: { isPublished: true },
      include: { tests: true },
    });
    return toProblem(updated);
  }

  async unpublish(id: string, role: string) {
    this.requireSetter(role);
    const problem = await this.prisma.problem.update({
      where: { id },
      data: { isPublished: false },
      include: { tests: true },
    }).catch(() => null);
    if (!problem) throw new ApiError(404, "NOT_FOUND", "Problem not found.");
    return toProblem(problem);
  }

  async importPack(userId: string, role: string, pack: { packVersion: number; problems: Draft[] }) {
    this.requireSetter(role);
    if (pack.packVersion !== 1) throw new ApiError(422, "VALIDATION", "packVersion must be 1.");
    const slugs = pack.problems.map((item) => item.slug);
    const clash = await this.prisma.problem.findFirst({ where: { slug: { in: slugs } } });
    if (clash) throw new ApiError(409, "VALIDATION", `Slug ${clash.slug} already exists. The pack was not imported.`);
    const ids: string[] = [];
    await this.prisma.$transaction(async (tx) => {
      for (const draft of pack.problems) {
        const data = this.normalize(draft);
        const created = await tx.problem.create({
          data: { ...data.problem, createdBy: userId, tests: { create: data.tests } },
        });
        ids.push(created.id);
      }
    });
    return { created: ids.length, ids };
  }

  async queueReference(id: string, role: string, userId: string, source: string) {
    this.requireSetter(role);
    if (source.length > RULES.limits.sourceBytes) throw new ApiError(422, "VALIDATION", "Source is too long.");
    const problem = await this.prisma.problem.findUnique({ where: { id }, include: { tests: true } });
    if (!problem) throw new ApiError(404, "NOT_FOUND", "Problem not found.");
    if (!isLanguage(problem.language)) throw new ApiError(422, "VALIDATION", "Problem language is not runnable.");
    const runId = randomUUID();
    await this.redis.client.set(
      `refrun:${runId}`,
      JSON.stringify({ runId, problemId: id, userId, source, status: "queued", language: problem.language }),
      "EX",
      86_400,
    );
    await this.jobs.add("reference-run", { runId }, 0, 5);
    return { runId, status: "queued" as const };
  }

  async getReference(runId: string, role: string) {
    this.requireSetter(role);
    const raw = await this.redis.client.get(`refrun:${runId}`);
    if (!raw) throw new ApiError(404, "NOT_FOUND", "Reference run not found.");
    const body = JSON.parse(raw) as Record<string, unknown>;
    return {
      submissionId: runId,
      status: body.status ?? "queued",
      kind: "graded",
      verdict: body.verdict ?? undefined,
      counted: false,
      testsPassed: body.testsPassed ?? null,
      testsTotal: body.testsTotal ?? null,
      source: null,
      compileStderr: body.compileStderr ?? null,
      sampleExcerpt: body.sampleExcerpt ?? null,
    };
  }

  async finishReference(runId: string): Promise<void> {
    const raw = await this.redis.client.get(`refrun:${runId}`);
    if (!raw) return;
    const body = JSON.parse(raw) as { problemId: string; source: string; language: Language; status: string };
    if (body.status !== "queued") return;
    const problem = await this.prisma.problem.findUnique({ where: { id: body.problemId }, include: { tests: true } });
    if (!problem) return;
    const cases: JudgeCase[] = problem.tests
      .slice()
      .sort((a, b) => a.ordinal - b.ordinal)
      .map((test) => ({
        ordinal: test.ordinal,
        visibility: test.visibility === "hidden" ? "hidden" : "sample",
        input: test.inputText,
        expectedOutput: test.expectedOutput,
      }));
    const outcome = await this.judge.execute(body.language, body.source, cases, {
      timeLimitMs: problem.timeLimitMs,
      memoryLimitKb: problem.memoryLimitKb,
    });
    if (outcome.verdict === "accepted") {
      await this.prisma.problem.update({ where: { id: problem.id }, data: { referencePassedAt: new Date() } });
    }
    await this.redis.client.set(
      `refrun:${runId}`,
      JSON.stringify({
        ...body,
        status: outcome.verdict === "internal_error" ? "error" : "judged",
        verdict: outcome.verdict,
        testsPassed: outcome.testsPassed,
        testsTotal: outcome.testsTotal,
        compileStderr: outcome.compileStderr,
        sampleExcerpt: outcome.sampleExcerpt,
      }),
      "EX",
      86_400,
    );
  }

  async setRole(actorRole: string, userId: string, role: string) {
    if (actorRole !== "admin") throw new ApiError(403, "AUTH_INVALID", "Admin only.");
    if (role !== "player" && role !== "setter" && role !== "admin") {
      throw new ApiError(422, "VALIDATION", "Unknown role.");
    }
    const user = await this.prisma.user.update({ where: { id: userId }, data: { role } }).catch(() => null);
    if (!user) throw new ApiError(404, "NOT_FOUND", "User not found.");
    return user;
  }

  private requireSetter(role: string): void {
    if (role !== "setter" && role !== "admin") throw new ApiError(403, "AUTH_INVALID", "Setter access required.");
  }

  private normalize(draft: Draft): { problem: Prisma.ProblemUncheckedCreateWithoutTestsInput; tests: Prisma.TestCaseCreateWithoutProblemInput[] } {
    if (!isLanguage(draft.language) || !isDifficulty(draft.difficulty)) {
      throw new ApiError(422, "VALIDATION", "Language or difficulty is not valid.");
    }
    if (!["syntax", "predict", "logic", "fix"].includes(draft.roundType)) {
      throw new ApiError(422, "VALIDATION", "Round type is not valid.");
    }
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(draft.slug)) throw new ApiError(422, "VALIDATION", "Slug is not valid.");
    languageById(draft.language);
    const choice = draft.roundType === "predict" || draft.roundType === "logic";
    const samples = draft.samples ?? [];
    const hidden = draft.hidden ?? [];
    if (choice) {
      if (!draft.starterCode || !draft.options || draft.options.length !== 4 || !draft.correctOptionId) {
        throw new ApiError(422, "VALIDATION", "Choice rounds need a starter, four options, and a correct option.");
      }
      if (!draft.options.some((option) => option.id === draft.correctOptionId)) {
        throw new ApiError(422, "VALIDATION", "correctOptionId must match an option.");
      }
    } else {
      if (!draft.starterCode) throw new ApiError(422, "VALIDATION", "Code rounds need starter code.");
      if (samples.length < RULES.limits.sampleTestsMin || samples.length > RULES.limits.sampleTestsMax) {
        throw new ApiError(422, "VALIDATION", "Code rounds need 1 to 3 sample tests.");
      }
      if (hidden.length < RULES.limits.hiddenTestsMin || hidden.length > RULES.limits.hiddenTestsMax) {
        throw new ApiError(422, "VALIDATION", "Code rounds need at least 3 hidden tests.");
      }
    }
    const timeLimitMs = choice ? 2000 : draft.timeLimitMs ?? 2000;
    const memoryLimitKb = draft.memoryLimitKb ?? 131072;
    if (timeLimitMs < 100 || timeLimitMs > 5000 || memoryLimitKb < 32768 || memoryLimitKb > 262144) {
      throw new ApiError(422, "VALIDATION", "Time or memory limit is outside the allowed range.");
    }
    const tests = [
      ...samples.map((test, index) => ({ visibility: "sample", ordinal: index + 1, inputText: test.input, expectedOutput: test.expectedOutput })),
      ...hidden.map((test, index) => ({ visibility: "hidden", ordinal: index + 1, inputText: test.input, expectedOutput: test.expectedOutput })),
    ];
    return {
      problem: {
        slug: draft.slug,
        language: draft.language,
        difficulty: draft.difficulty,
        roundType: draft.roundType,
        title: draft.title,
        promptMd: draft.promptMd,
        starterCode: draft.starterCode ?? null,
        explanationMd: draft.explanationMd,
        options: choice ? (draft.options as Prisma.InputJsonValue) : Prisma.DbNull,
        correctOptionId: choice ? draft.correctOptionId ?? null : null,
        timeLimitMs,
        memoryLimitKb,
      },
      tests,
    };
  }
}

function toProblem(problem: Problem & { tests: Array<{ visibility: string; ordinal: number; inputText: string; expectedOutput: string }> }) {
  const samples = problem.tests.filter((test) => test.visibility === "sample").sort((a, b) => a.ordinal - b.ordinal);
  const hidden = problem.tests.filter((test) => test.visibility === "hidden").sort((a, b) => a.ordinal - b.ordinal);
  return {
    id: problem.id,
    slug: problem.slug,
    language: problem.language,
    difficulty: problem.difficulty,
    roundType: problem.roundType,
    title: problem.title,
    promptMd: problem.promptMd,
    starterCode: problem.starterCode,
    explanationMd: problem.explanationMd,
    options: problem.options,
    correctOptionId: problem.correctOptionId,
    timeLimitMs: problem.timeLimitMs,
    memoryLimitKb: problem.memoryLimitKb,
    isPublished: problem.isPublished,
    referencePassedAt: problem.referencePassedAt?.toISOString() ?? null,
    samples: samples.map((test) => ({ input: test.inputText, expectedOutput: test.expectedOutput })),
    hidden: hidden.map((test) => ({ input: test.inputText, expectedOutput: test.expectedOutput })),
  };
}
