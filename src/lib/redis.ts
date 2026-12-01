import { Redis } from "@upstash/redis";

let client: Redis | undefined;

/**
 * Lazily create the Upstash REST client for server-side Redis operations.
 * BullMQ and the existing realtime/matchmaking services must keep using the
 * TCP connection configured by REDIS_URL.
 */
export function getUpstashRedis(): Redis {
  if (client) return client;

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) {
    throw new Error("UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are required.");
  }

  client = new Redis({ url, token });
  return client;
}
