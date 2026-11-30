import { Injectable, OnModuleDestroy } from "@nestjs/common";
import Redis from "ioredis";
import { AppConfig } from "./config";
import { ConfigService } from "./config.service";

export function createRedis(url: string): Redis {
  return new Redis(url, { maxRetriesPerRequest: null });
}

@Injectable()
export class RedisService implements OnModuleDestroy {
  readonly client: Redis;

  constructor(config: ConfigService) {
    this.client = createRedis(config.values.REDIS_URL);
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }
}

export type { AppConfig };
