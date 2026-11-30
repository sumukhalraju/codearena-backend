import { describe, expect, it } from "vitest";
import { outputsEqual } from "./compare-output.js";

describe("output compare", () => {
  it("ignores one trailing newline, trailing spaces, and CRLF", () => {
    expect(outputsEqual("6\n", "6")).toBe(true);
    expect(outputsEqual("6\r\n", "6\n")).toBe(true);
    expect(outputsEqual("6 \n", "6")).toBe(true);
    expect(outputsEqual("6\t", "6")).toBe(true);
  });

  it("keeps leading spaces and does not coerce numbers", () => {
    expect(outputsEqual(" 6", "6")).toBe(false);
    expect(outputsEqual("6", "6.0")).toBe(false);
  });
});
