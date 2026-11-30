import { describe, expect, it } from "vitest";
import {
  applyElo,
  choiceRoundScore,
  codeRoundScore,
  eloDelta,
  eloK,
  normalizeOutput,
  outputsMatch,
  roundHalfAwayFromZero,
  speedScore,
} from "./rules";

describe("rounding", () => {
  it("rounds half away from zero", () => {
    expect(roundHalfAwayFromZero(0.5)).toBe(1);
    expect(roundHalfAwayFromZero(-0.5)).toBe(-1);
    expect(roundHalfAwayFromZero(76.666)).toBe(77);
    expect(roundHalfAwayFromZero(53.333)).toBe(53);
  });
});

describe("the worked match", () => {
  it("scores every cell from the rulebook", () => {
    expect(codeRoundScore(30000, 90000, 1)).toBe(67);
    expect(choiceRoundScore(10000, 40000, true)).toBe(83);
    expect(choiceRoundScore(10000, 40000, false)).toBe(0);
    expect(choiceRoundScore(25000, 50000, true)).toBe(65);
    expect(codeRoundScore(60000, 180000, 0)).toBe(77);
    expect(codeRoundScore(120000, 180000, 2)).toBe(33);
  });

  it("uses the speed boundaries", () => {
    expect(speedScore(0, 90000)).toBe(100);
    expect(speedScore(90000, 90000)).toBe(30);
    expect(codeRoundScore(0, 90000, 20)).toBe(1);
  });
});

describe("elo", () => {
  it("moves two equal provisional players by 20", () => {
    expect(eloK(1200, 0)).toBe(40);
    expect(eloDelta(1200, 1200, 1, 0)).toBe(20);
    expect(eloDelta(1200, 1200, 0, 0)).toBe(-20);
    expect(applyElo(1200, 20)).toBe(1220);
    expect(applyElo(1200, -20)).toBe(1180);
  });

  it("does not take clipped points back from the winner", () => {
    expect(applyElo(100, -40)).toBe(100);
    expect(eloDelta(100, 100, 1, 0)).toBe(20);
    expect(applyElo(100, eloDelta(100, 100, 0, 0))).toBe(100);
  });

  it("picks K in the specified order", () => {
    expect(eloK(2000, 3)).toBe(40);
    expect(eloK(2000, 10)).toBe(10);
    expect(eloK(1500, 10)).toBe(20);
    expect(eloK(1500, 9)).toBe(40);
  });
});

describe("output compare", () => {
  it("ignores one trailing newline, trailing spaces, and CR", () => {
    expect(outputsMatch("6\r\n", "6\n")).toBe(true);
    expect(outputsMatch("6 \n", "6")).toBe(true);
    expect(outputsMatch(" 6", "6")).toBe(false);
    expect(outputsMatch("6", "6.0")).toBe(false);
    expect(normalizeOutput("a \nb\n")).toBe("a\nb");
  });
});
