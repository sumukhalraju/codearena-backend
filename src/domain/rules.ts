import { readFileSync } from "node:fs";
import { join } from "node:path";

const constants = JSON.parse(
  readFileSync(join(__dirname, "../../contracts/constants.json"), "utf8"),
) as {
  rounds: Array<{
    index: number;
    type: string;
    title: string;
    interaction: "edit_code" | "choose_answer";
    durationMs: number;
    maxGradedSubmissions: number;
    maxSampleRuns?: number;
    sampleRunCooldownMs?: number;
  }>;
  countdownMs: number;
  intermissionMs: number;
  judgeGraceMs: number;
  disconnect: { clientHeartbeatMs: number; serverTimeoutMs: number; reconnectGraceMs: number };
  voidIfNoSubmissionWithinMs: number;
  scoring: {
    roundMax: number;
    speedWeight: number;
    speedFloor: number;
    wrongAttemptPenalty: number;
    minimumCorrectScore: number;
  };
  elo: {
    start: number;
    floor: number;
    kProvisional: number;
    provisionalMatches: number;
    kNormal: number;
    kHigh: number;
    highRatingAt: number;
    scale: number;
  };
  ratedDifficultyCaps: Array<{ minRating: number; blockedDifficulties: string[] }>;
  matchmaking: {
    tickMs: number;
    windows: Array<{ afterMs: number; ratingDelta: number | null }>;
    samePairRatedCap: number;
    samePairWindowHours: number;
    avoidRecentProblems: number;
  };
  lobby: { codeLength: number; codeAlphabet: string; ttlMs: number; rated: boolean };
  limits: {
    sourceBytes: number;
    stdoutBytes: number;
    stderrBytes: number;
    compileTimeoutMs: number;
    defaultRunTimeoutMs: number;
    maxRunTimeoutMs: number;
    defaultMemoryKb: number;
    maxMemoryKb: number;
    hiddenTestsMin: number;
    hiddenTestsMax: number;
    sampleTestsMin: number;
    sampleTestsMax: number;
  };
  auth: {
    accessTtlSec: number;
    refreshTtlSec: number;
    wsTicketTtlSec: number;
    passwordMinLength: number;
    resetTtlSec: number;
  };
  rateLimits: {
    signupPerIpPerHour: number;
    loginPerIpPer15Min: number;
    loginPerAccountPer15Min: number;
    gradedSubmissionsPerUserPerMin: number;
    sampleRunsPerUserPerMin: number;
    queueJoinsPerUserPerMin: number;
  };
  languages: Array<{ id: string; label: string; sourceFile: string; compile: string | null; run: string }>;
};

export type Language = "c" | "cpp" | "python" | "javascript";
export type Difficulty = "easy" | "medium" | "hard";
export type RoundType = "syntax" | "predict" | "logic" | "fix";

export const RULES = constants;

export const ROUND_BY_INDEX = Object.fromEntries(
  constants.rounds.map((round) => [round.index, round]),
) as Record<number, (typeof constants.rounds)[number]>;

export function roundHalfAwayFromZero(value: number): number {
  if (value >= 0) return Math.floor(value + 0.5);
  return -Math.floor(-value + 0.5);
}

export function speedScore(timeUsedMs: number, durationMs: number): number {
  const t = Math.min(durationMs, Math.max(0, timeUsedMs));
  const raw = 100 * (1 - RULES.scoring.speedWeight * (t / durationMs));
  const rounded = roundHalfAwayFromZero(raw);
  return Math.min(RULES.scoring.roundMax, Math.max(RULES.scoring.speedFloor, rounded));
}

export function codeRoundScore(timeUsedMs: number, durationMs: number, wrongAttempts: number): number {
  const speed = speedScore(timeUsedMs, durationMs);
  const score = speed - wrongAttempts * RULES.scoring.wrongAttemptPenalty;
  return Math.max(RULES.scoring.minimumCorrectScore, score);
}

export function choiceRoundScore(timeUsedMs: number, durationMs: number, correct: boolean): number {
  if (!correct) return 0;
  return speedScore(timeUsedMs, durationMs);
}

export function eloK(ratingBefore: number, ratedMatchesBefore: number): number {
  if (ratedMatchesBefore < RULES.elo.provisionalMatches) return RULES.elo.kProvisional;
  if (ratingBefore >= RULES.elo.highRatingAt) return RULES.elo.kHigh;
  return RULES.elo.kNormal;
}

export function eloDelta(ratingBefore: number, opponentRating: number, actual: number, ratedMatchesBefore: number): number {
  const expected = 1 / (1 + 10 ** ((opponentRating - ratingBefore) / RULES.elo.scale));
  const k = eloK(ratingBefore, ratedMatchesBefore);
  return roundHalfAwayFromZero(k * (actual - expected));
}

export function applyElo(ratingBefore: number, delta: number): number {
  return Math.max(RULES.elo.floor, ratingBefore + delta);
}

export function difficultyBlocked(rating: number, difficulty: Difficulty): boolean {
  return RULES.ratedDifficultyCaps.some(
    (cap) => rating >= cap.minRating && cap.blockedDifficulties.includes(difficulty),
  );
}

export function normalizeOutput(value: string): string {
  const unified = value.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const trimmedLines = unified
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, ""))
    .join("\n");
  return trimmedLines.endsWith("\n") ? trimmedLines.slice(0, -1) : trimmedLines;
}

export function outputsMatch(actual: string, expected: string): boolean {
  return normalizeOutput(actual) === normalizeOutput(expected);
}

export function isLanguage(value: string): value is Language {
  return value === "c" || value === "cpp" || value === "python" || value === "javascript";
}

export function isDifficulty(value: string): value is Difficulty {
  return value === "easy" || value === "medium" || value === "hard";
}

export function languageById(id: string): (typeof RULES.languages)[number] {
  const found = RULES.languages.find((language) => language.id === id);
  if (!found) throw new Error(`Unknown language ${id}`);
  return found;
}
