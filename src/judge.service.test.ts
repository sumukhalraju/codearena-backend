import { describe, expect, it, vi } from "vitest";
import { JudgeService, type JudgeCase } from "./judge.service";
import type { ConfigService } from "./config.service";

describe("JudgeService", () => {
  it("reports no hidden-test counts for a sample-only run", async () => {
    const service = new JudgeService({} as ConfigService);
    const runOnce = vi.fn().mockResolvedValue({
      stdout: "2\n",
      stderr: "",
      code: 0,
      signal: null,
      ms: 3,
      oom: false,
      outputLimit: false,
    });
    (service as unknown as { runOnce: typeof runOnce }).runOnce = runOnce;
    const cases: JudgeCase[] = [{ ordinal: 1, visibility: "sample", input: "1\n", expectedOutput: "2\n" }];

    const result = await service.execute("python", "print(2)", cases, { timeLimitMs: 1000, memoryLimitKb: 32768 });

    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ verdict: "accepted", testsPassed: 0, testsTotal: 0 });
    expect(result.tests.map((test) => test.visibility)).toEqual(["sample"]);
  });
});
