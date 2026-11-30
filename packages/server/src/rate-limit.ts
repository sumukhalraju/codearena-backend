import type { Redis } from "ioredis";
import { DomainError } from "./errors.js";

/** Sliding window. Returns Retry-After seconds when the caller is over the cap. */
export async function hitRateLimit(
  redis: Redis,
  key: string,
  limit: number,
  windowSec: number,
): Promise<void> {
  const now = Date.now();
  const member = `${now}:${Math.random().toString(16).slice(2)}`;
  const windowMs = windowSec * 1000;
  const count = await redis
    .multi()
    .zremrangebyscore(key, 0, now - windowMs)
    .zadd(key, now, member)
    .zcard(key)
    .expire(key, windowSec)
    .exec();
  const card = Number(count?.[2]?.[1] ?? 0);
  if (card > limit) {
    throw new DomainError("RATE_LIMITED", 429, "Too many attempts.", { retryAfter: windowSec });
  }
}
