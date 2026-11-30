import { Injectable } from "@nestjs/common";
import Docker from "dockerode";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigService } from "./config.service";
import { languageById, normalizeOutput, outputsMatch, RULES, type Language } from "./domain/rules";
import { log } from "./log";

export type JudgeCase = { ordinal: number; visibility: "sample" | "hidden"; input: string; expectedOutput: string };

export type JudgeTestResult = {
  ordinal: number;
  visibility: "sample" | "hidden";
  verdict: string;
  timeMs: number;
  stdoutExcerpt: string | null;
};

export type JudgeOutcome = {
  verdict: string;
  testsPassed: number;
  testsTotal: number;
  compileStderr: string | null;
  sampleExcerpt: string | null;
  tests: JudgeTestResult[];
};

type Obs = { stdout: string; stderr: string; code: number; signal: string | null; ms: number; oom: boolean };

const PISTON_NAME: Record<Language, string> = {
  python: "python",
  javascript: "javascript",
  c: "c",
  cpp: "c++",
};

@Injectable()
export class JudgeService {
  private versions: Map<string, string> | null = null;

  constructor(private readonly config: ConfigService) {}

  async execute(language: Language, source: string, cases: JudgeCase[], limits: { timeLimitMs: number; memoryLimitKb: number }): Promise<JudgeOutcome> {
    const hiddenTotal = cases.filter((item) => item.visibility === "hidden").length;
    const samples = cases.filter((item) => item.visibility === "sample");
    const hidden = cases.filter((item) => item.visibility === "hidden");
    const ordered = [...samples, ...hidden];
    const results: JudgeTestResult[] = [];
    let compileStderr: string | null = null;
    let sampleExcerpt: string | null = null;
    let overall = "accepted";
    let stop = false;

    for (const test of ordered) {
      if (stop) break;
      let obs: Obs;
      try {
        obs = await this.runOnce(language, source, test.input, limits);
      } catch (error) {
        log("error", "judge infrastructure failure", { err: error instanceof Error ? error.message : "error" });
        return {
          verdict: "internal_error",
          testsPassed: 0,
          testsTotal: hiddenTotal,
          compileStderr: null,
          sampleExcerpt: null,
          tests: results,
        };
      }
      const verdict = this.classify(obs, test.expectedOutput);
      if (verdict === "compile_error") compileStderr = obs.stderr.slice(0, RULES.limits.stderrBytes);
      if (test.visibility === "sample") sampleExcerpt = normalizeOutput(obs.stdout).slice(0, 500);
      results.push({
        ordinal: test.ordinal,
        visibility: test.visibility,
        verdict,
        timeMs: obs.ms,
        stdoutExcerpt: test.visibility === "sample" ? normalizeOutput(obs.stdout).slice(0, 500) : null,
      });
      if (verdict !== "accepted") {
        overall = verdict;
        if (test.visibility === "sample") stop = true;
      }
    }

    const hiddenResults = results.filter((item) => item.visibility === "hidden");
    const testsPassed = overall === "accepted" ? hiddenTotal : hiddenResults.filter((item) => item.verdict === "accepted").length;
    return {
      verdict: overall,
      testsPassed: samples.length > 0 && results.some((item) => item.visibility === "sample" && item.verdict !== "accepted") ? 0 : testsPassed,
      testsTotal: hiddenTotal,
      compileStderr,
      sampleExcerpt,
      tests: results,
    };
  }

  private classify(obs: Obs, expected: string): string {
    if (obs.oom) return "memory_limit";
    if (obs.signal === "SIGKILL" || obs.signal === "SIGTERM") return "time_limit";
    if (obs.code !== 0 && obs.stderr.toLowerCase().includes("error:") && !obs.stdout) {
      const compileLike = /error:|syntaxerror|SyntaxError|unexpected/i.test(obs.stderr);
      if (compileLike && obs.ms < 1500 && obs.stdout.length === 0) return "compile_error";
    }
    if (obs.stdout.length > RULES.limits.stdoutBytes) return "output_limit";
    if (obs.code !== 0) return "runtime_error";
    return outputsMatch(obs.stdout, expected) ? "accepted" : "wrong_answer";
  }

  private async runOnce(language: Language, source: string, stdin: string, limits: { timeLimitMs: number; memoryLimitKb: number }): Promise<Obs> {
    if (this.config.values.SANDBOX_DRIVER === "docker") return this.runDocker(language, source, stdin, limits);
    return this.runPiston(language, source, stdin, limits);
  }

  private async runPiston(language: Language, source: string, stdin: string, limits: { timeLimitMs: number; memoryLimitKb: number }): Promise<Obs> {
    const spec = languageById(language);
    const version = await this.pistonVersion(PISTON_NAME[language]);
    const started = Date.now();
    const response = await fetch(`${this.config.values.PISTON_URL}/api/v2/piston/execute`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        language: PISTON_NAME[language],
        version,
        files: [{ name: spec.sourceFile, content: source }],
        stdin,
        run_timeout: limits.timeLimitMs,
        compile_timeout: RULES.limits.compileTimeoutMs,
        run_memory_limit: limits.memoryLimitKb * 1024,
      }),
    });
    if (!response.ok) throw new Error(`piston ${response.status}`);
    const body = (await response.json()) as {
      compile?: { code: number; stdout: string; stderr: string };
      run: { code: number; stdout: string; stderr: string; signal: string | null };
    };
    const compileFailed = body.compile && body.compile.code !== 0;
    const run = body.run ?? { code: 0, stdout: "", stderr: "", signal: null };
    return {
      stdout: compileFailed ? "" : run.stdout ?? "",
      stderr: ((compileFailed ? body.compile?.stderr : run.stderr) ?? "").slice(0, RULES.limits.stderrBytes),
      code: compileFailed ? body.compile?.code ?? 1 : run.code,
      signal: run.signal,
      ms: Date.now() - started,
      oom: false,
    };
  }

  private async pistonVersion(language: string): Promise<string> {
    if (!this.versions) {
      const response = await fetch(`${this.config.values.PISTON_URL}/api/v2/piston/runtimes`);
      if (!response.ok) throw new Error(`piston runtimes ${response.status}`);
      const list = (await response.json()) as Array<{ language: string; version: string }>;
      this.versions = new Map();
      for (const item of list) {
        if (!this.versions.has(item.language)) this.versions.set(item.language, item.version);
      }
    }
    const version = this.versions.get(language);
    if (!version) throw new Error(`piston has no runtime for ${language}`);
    return version;
  }

  private async runDocker(language: Language, source: string, stdin: string, limits: { timeLimitMs: number; memoryLimitKb: number }): Promise<Obs> {
    const spec = languageById(language);
    const dir = await mkdtemp(join(tmpdir(), "ca-"));
    const started = Date.now();
    try {
      await writeFile(join(dir, spec.sourceFile), source, "utf8");
      const docker = new Docker(process.platform === "win32" ? { socketPath: "//./pipe/docker_engine" } : undefined);
      const image = `codearena-lang-${language === "cpp" ? "cpp" : language}`;
      const command = spec.compile ? `${spec.compile} && ${spec.run}` : spec.run;
      const container = await docker.createContainer({
        Image: image,
        Cmd: ["sh", "-c", command],
        User: "10000:10000",
        WorkingDir: "/work",
        OpenStdin: true,
        StdinOnce: true,
        HostConfig: {
          AutoRemove: true,
          NetworkMode: "none",
          ReadonlyRootfs: true,
          CapDrop: ["ALL"],
          SecurityOpt: ["no-new-privileges:true"],
          PidsLimit: 64,
          Memory: limits.memoryLimitKb * 1024,
          MemorySwap: limits.memoryLimitKb * 1024,
          NanoCpus: 1_000_000_000,
          Tmpfs: { "/tmp": "rw,exec,nosuid,nodev,size=64m" },
          Binds: [`${dir}:/work:ro`],
        },
      });
      const stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
      const done = new Promise<Obs>((resolve) => {
        const chunks: Buffer[] = [];
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", async () => {
          const inspect = await container.inspect().catch(() => null);
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            stdout: text.slice(0, RULES.limits.stdoutBytes + 1),
            stderr: "",
            code: inspect?.State.ExitCode ?? 1,
            signal: null,
            ms: Date.now() - started,
            oom: Boolean(inspect?.State.OOMKilled),
          });
        });
      });
      stream.write(stdin);
      stream.end();
      await container.start();
      const timer = setTimeout(() => {
        void container.kill().catch(() => undefined);
      }, limits.timeLimitMs + 1000);
      const obs = await done;
      clearTimeout(timer);
      if (obs.ms > limits.timeLimitMs + 1000) return { ...obs, signal: "SIGKILL", code: 137 };
      return obs;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
