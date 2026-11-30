export type LanguageId = "c" | "cpp" | "python" | "javascript";
export type Difficulty = "easy" | "medium" | "hard";
export type RoundType = "syntax" | "predict" | "logic" | "fix";
export type Interaction = "edit_code" | "choose_answer";

export interface LanguageSpec {
  id: LanguageId;
  label: string;
  sourceFile: string;
  compile: string | null;
  run: string;
}

export interface RoundSpec {
  index: number;
  type: RoundType;
  title: string;
  interaction: Interaction;
  durationMs: number;
  maxGradedSubmissions: number;
  maxSampleRuns?: number;
  sampleRunCooldownMs?: number;
  optionCount?: number;
}

export interface ConstantsFile {
  languages: LanguageSpec[];
  difficulties: Difficulty[];
  rounds: RoundSpec[];
  countdownMs: number;
  intermissionMs: number;
  judgeGraceMs: number;
  disconnect: {
    clientHeartbeatMs: number;
    serverTimeoutMs: number;
    reconnectGraceMs: number;
  };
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
  ratedDifficultyCaps: { minRating: number; blockedDifficulties: Difficulty[] }[];
  matchmaking: {
    tickMs: number;
    windows: { afterMs: number; ratingDelta: number | null }[];
    samePairRatedCap: number;
    samePairWindowHours: number;
    avoidRecentProblems: number;
  };
  lobby: {
    codeLength: number;
    codeAlphabet: string;
    ttlMs: number;
    rated: boolean;
  };
  limits: {
    sourceBytes: number;
    stdoutBytes: number;
    stderrBytes: number;
    compileTimeoutMs: number;
    compileMemoryKb: number;
    defaultRunTimeoutMs: number;
    maxRunTimeoutMs: number;
    defaultMemoryKb: number;
    maxMemoryKb: number;
    pidsLimit: number;
    cpus: string;
    tmpfsMb: number;
    hiddenTestsMin: number;
    hiddenTestsMax: number;
    sampleTestsMin: number;
    sampleTestsMax: number;
    promptMarkdownMaxBytes: number;
    optionTextMaxBytes: number;
  };
  auth: {
    accessTtlSec: number;
    refreshTtlSec: number;
    wsTicketTtlSec: number;
    passwordMinLength: number;
    usernamePattern: string;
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
}

export function roundByIndex(constants: ConstantsFile, index: number): RoundSpec {
  const round = constants.rounds.find((item) => item.index === index);
  if (!round) throw new Error(`Unknown round index ${index}`);
  return round;
}

export function languageById(constants: ConstantsFile, id: string): LanguageSpec {
  const language = constants.languages.find((item) => item.id === id);
  if (!language) throw new Error(`Unknown language ${id}`);
  return language;
}

export function isChoiceRound(round: RoundSpec): boolean {
  return round.interaction === "choose_answer";
}

/** Window whose afterMs is the greatest value still <= waitedMs. */
export function ratingWindow(
  constants: ConstantsFile,
  waitedMs: number,
): { afterMs: number; ratingDelta: number | null } {
  let selected = constants.matchmaking.windows[0];
  if (!selected) throw new Error("matchmaking windows are empty");
  for (const window of constants.matchmaking.windows) {
    if (window.afterMs <= waitedMs && window.afterMs >= selected.afterMs) selected = window;
  }
  return selected;
}

export function difficultyBlocked(constants: ConstantsFile, rating: number, difficulty: Difficulty): boolean {
  for (const cap of constants.ratedDifficultyCaps) {
    if (rating >= cap.minRating && cap.blockedDifficulties.includes(difficulty)) return true;
  }
  return false;
}
