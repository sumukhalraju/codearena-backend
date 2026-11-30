import { describe, expect, it } from "vitest";
import { loadConstants } from "./constants.js";
import { ratePlayer, selectK } from "./elo.js";

const elo = loadConstants().elo;

describe("Elo", () => {
  it("matches the worked 1200 vs 1200 win with K = 40", () => {
    const winner = ratePlayer(
      { ratingBefore: 1200, opponentRatingBefore: 1200, ratedMatchesBefore: 0, actual: 1 },
      elo,
    );
    const loser = ratePlayer(
      { ratingBefore: 1200, opponentRatingBefore: 1200, ratedMatchesBefore: 0, actual: 0 },
      elo,
    );
    expect(winner.k).toBe(40);
    expect(winner.delta).toBe(20);
    expect(winner.ratingAfter).toBe(1220);
    expect(loser.delta).toBe(-20);
    expect(loser.ratingAfter).toBe(1180);
  });

  it("keeps a 100-rated loser at the floor and does not clip the winner", () => {
    const loser = ratePlayer(
      { ratingBefore: 100, opponentRatingBefore: 1200, ratedMatchesBefore: 0, actual: 0 },
      elo,
    );
    const winner = ratePlayer(
      { ratingBefore: 1200, opponentRatingBefore: 100, ratedMatchesBefore: 0, actual: 1 },
      elo,
    );
    expect(loser.ratingAfter).toBe(100);
    expect(winner.ratingAfter).toBe(1200 + winner.delta);
    expect(winner.delta).toBeGreaterThan(0);
  });

  it("selects K from the match-engine order", () => {
    expect(selectK(2000, 9, elo)).toBe(40);
    expect(selectK(1999, 9, elo)).toBe(40);
    expect(selectK(2000, 10, elo)).toBe(10);
    expect(selectK(1999, 10, elo)).toBe(20);
    expect(selectK(1200, 10, elo)).toBe(20);
  });
});
