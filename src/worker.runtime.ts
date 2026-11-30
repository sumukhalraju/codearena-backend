import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { Worker } from "bullmq";
import { ArenaService } from "./arena.service";
import { ConfigService } from "./config.service";
import { RULES } from "./domain/rules";
import { ARENA_QUEUE, JobsService } from "./jobs.service";
import { log } from "./log";
import { ProblemsService } from "./problems.service";
import { createRedis } from "./redis.service";

@Injectable()
export class WorkerRuntime implements OnModuleDestroy {
  private worker: Worker | null = null;
  private timer: NodeJS.Timeout | null = null;
  private started = false;

  constructor(
    private readonly config: ConfigService,
    private readonly arena: ArenaService,
    private readonly problems: ProblemsService,
    private readonly jobs: JobsService,
  ) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.worker = new Worker(
      ARENA_QUEUE,
      async (job) => {
        if (job.name === "reference-run") {
          await this.problems.finishReference(String((job.data as { runId?: string }).runId ?? ""));
          return;
        }
        await this.arena.handleJob(job.name, job.data as Record<string, unknown>);
      },
      { connection: createRedis(this.config.values.REDIS_URL), concurrency: 2 },
    );
    this.worker.on("failed", (job, error) => {
      log("error", "job failed", { name: job?.name, err: error.message });
    });
    this.timer = setInterval(() => {
      void this.arena.tickMatcher().catch((error: unknown) => log("error", "matcher", { err: error instanceof Error ? error.message : "error" }));
      void this.arena.sweepStuck().catch((error: unknown) => log("error", "sweep", { err: error instanceof Error ? error.message : "error" }));
    }, RULES.matchmaking.tickMs);
    void this.jobs;
    log("info", "worker started", { embed: this.config.values.embedWorker });
  }

  async onModuleDestroy(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.worker?.close();
  }
}
