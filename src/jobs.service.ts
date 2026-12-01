import { Injectable, OnModuleDestroy } from "@nestjs/common";
import { Queue } from "bullmq";
import { ConfigService } from "./config.service";
import { createRedis } from "./redis.service";

export const ARENA_QUEUE = "arena";

@Injectable()
export class JobsService implements OnModuleDestroy {
  readonly queue: Queue;

  constructor(config: ConfigService) {
    this.queue = new Queue(ARENA_QUEUE, {
      connection: createRedis(config.values.REDIS_URL),
    });
  }

  async add(name: string, data: Record<string, unknown>, delayMs = 0, priority = 5): Promise<void> {
    const rawJobId = typeof data.jobId === "string" ? data.jobId : undefined;
    // BullMQ custom job IDs cannot contain colons.
    const jobId = rawJobId?.replace(/:/g, "-");
    const payload = { ...data };
    delete payload.jobId;
    try {
      await this.queue.add(name, payload, {
        delay: Math.max(0, delayMs),
        priority,
        jobId,
        removeOnComplete: 1000,
        removeOnFail: 1000,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "";
      if (!message.includes("Job") && !message.toLowerCase().includes("exists")) throw error;
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}
