export interface ScoringConstants {
  roundMax: number;
  speedWeight: number;
  speedFloor: number;
  wrongAttemptPenalty: number;
  minimumCorrectScore: number;
}

/**
 * Half away from zero. Do not call Math.round.
 * 0.5 → 1, -0.5 → -1, 76.666 → 77, 53.333 → 53.
 */
export function roundHalfAwayFromZero(x: number): number {
  if (x >= 0) return Math.floor(x + 0.5);
  return -Math.floor(-x + 0.5);
}

/** Speed term before a code-round penalty. `t` is clamped to [0, T]. */
export function speedPoints(timeUsedMs: number, durationMs: number, scoring: ScoringConstants): number {
  if (durationMs <= 0) {
    throw new Error("durationMs must be positive");
  }
  const t = Math.min(durationMs, Math.max(0, timeUsedMs));
  const raw = roundHalfAwayFromZero(scoring.roundMax * (1 - scoring.speedWeight * (t / durationMs)));
  if (raw < scoring.speedFloor) return scoring.speedFloor;
  if (raw > scoring.roundMax) return scoring.roundMax;
  return raw;
}

/**
 * Choice rounds stop at the speed term. Wrong is 0.
 * This function does not apply wrongAttemptPenalty.
 */
export function choiceRoundScore(
  correct: boolean,
  timeUsedMs: number,
  durationMs: number,
  scoring: ScoringConstants,
): number {
  if (!correct) return 0;
  return speedPoints(timeUsedMs, durationMs, scoring);
}

/** A correct code round is never 0. */
export function codeRoundScore(
  timeUsedMs: number,
  durationMs: number,
  wrongAttempts: number,
  scoring: ScoringConstants,
): number {
  const speed = speedPoints(timeUsedMs, durationMs, scoring);
  const score = speed - wrongAttempts * scoring.wrongAttemptPenalty;
  if (score < scoring.minimumCorrectScore) return scoring.minimumCorrectScore;
  return score;
}
