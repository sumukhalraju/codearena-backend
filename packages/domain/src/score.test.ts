import { describe, expect, it } from "vitest";
import { loadConstants } from "./constants.js";
import { choiceRoundScore, codeRoundScore, roundHalfAwayFromZero, speedPoints } from "./score.js";

const scoring = loadConstants().scoring;

describe("roundHalfAwayFromZero", () => {
  it("rounds halves away from zero and the worked fractions", () => {
    expect(roundHalfAwayFromZero(0.5)).toBe(1);
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1);
    expect(roundHalfAwayFromZero(76.666)).toBe(77);
    expect(roundHalfAwayFromZero(53.333)).toBe(53);
  });
});

describe("speed boundaries", () => {
  it("gives 100 at t = 0 and 30 at t = T", () => {
    expect(speedPoints(0, 90000, scoring)).toBe(100);
    expect(speedPoints(90000, 90000, scoring)).toBe(30);
    expect(speedPoints(40000, 40000, scoring)).toBe(30);
  });
});

describe("worked match", () => {
  it("matches every cell in the match-engine table", () => {
    const a1 = codeRoundScore(30000, 90000, 1, scoring);
    const b1 = 0;
    const a2 = choiceRoundScore(true, 10000, 40000, scoring);
    const b2 = choiceRoundScore(false, 10000, 40000, scoring);
    const a3 = choiceRoundScore(false, 25000, 50000, scoring);
    const b3 = choiceRoundScore(true, 25000, 50000, scoring);
    const a4 = codeRoundScore(60000, 180000, 0, scoring);
    const b4 = codeRoundScore(120000, 180000, 2, scoring);

    expect(a1).toBe(67);
    expect(b1).toBe(0);
    expect(a2).toBe(83);
    expect(b2).toBe(0);
    expect(a3).toBe(0);
    expect(b3).toBe(65);
    expect(a4).toBe(77);
    expect(b4).toBe(33);
    expect(a1 + a2 + a3 + a4).toBe(227);
    expect(b1 + b2 + b3 + b4).toBe(98);
  });

  it("does not let a choice grade call the penalty", () => {
    expect(choiceRoundScore(true, 90000, 90000, scoring)).toBe(30);
  });

  it("floors a heavily penalized correct code round at 1", () => {
    expect(codeRoundScore(90000, 90000, 10, scoring)).toBe(1);
    expect(codeRoundScore(0, 90000, 100, scoring)).toBe(1);
  });
});
