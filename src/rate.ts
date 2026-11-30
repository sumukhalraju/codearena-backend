import type Redis from "ioredis";
import { ApiError } from "./api-error";

export async function rateLimit(redis: Redis, key: string, limit: number, windowSec: number): Promise<void> {
  const count = await redis.incr(key);
  if (count === 1) await redis.expire(key, windowSec);
  if (count > limit) {
    const ttl = await redis.ttl(key);
    throw new ApiError(429, "RATE_LIMITED", "Too many attempts. Wait and try again.", {
      retryAfter: Math.max(1, ttl),
    });
  }
}
