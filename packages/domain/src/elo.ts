import { roundHalfAwayFromZero } from "./score.js";

export interface EloConstants {
  floor: number;
  kProvisional: number;
  provisionalMatches: number;
  kNormal: number;
  kHigh: number;
  highRatingAt: number;
  scale: number;
}

/** K uses the pre-match rating and the pre-match rated-match count. */
export function selectK(ratingBefore: number, ratedMatchesBefore: number, elo: EloConstants): number {
  if (ratedMatchesBefore < elo.provisionalMatches) return elo.kProvisional;
  if (ratingBefore >= elo.highRatingAt) return elo.kHigh;
  return elo.kNormal;
}

export function expectedScore(ratingBefore: number, opponentRatingBefore: number, scale: number): number {
  return 1 / (1 + 10 ** ((opponentRatingBefore - ratingBefore) / scale));
}

export interface EloInput {
  ratingBefore: number;
  opponentRatingBefore: number;
  ratedMatchesBefore: number;
  actual: 0 | 0.5 | 1;
}

export interface EloResult {
  k: number;
  expected: number;
  delta: number;
  ratingAfter: number;
}

/**
 * The floor clips only this player. The opponent still receives their own full delta.
 */
export function ratePlayer(input: EloInput, elo: EloConstants): EloResult {
  const k = selectK(input.ratingBefore, input.ratedMatchesBefore, elo);
  const expected = expectedScore(input.ratingBefore, input.opponentRatingBefore, elo.scale);
  const delta = roundHalfAwayFromZero(k * (input.actual - expected));
  const ratingAfter = Math.max(elo.floor, input.ratingBefore + delta);
  return { k, expected, delta, ratingAfter };
}
