import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { createHash, randomBytes } from "node:crypto";
import type { Server as HttpServer } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import { RULES } from "./domain/rules";
import { ConfigService } from "./config.service";
import { createRedis, RedisService } from "./redis.service";

export type ClientEvent = { userId: string; type: string; payload: Record<string, unknown> };

@Injectable()
export class RealtimeService implements OnModuleInit, OnModuleDestroy {
  private readonly sockets = new Map<string, Set<WebSocket>>();
  private subscriber: ReturnType<typeof createRedis> | null = null;
  private wss: WebSocketServer | null = null;
  private handler: ((event: ClientEvent) => void) | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly redis: RedisService,
  ) {}

  async onModuleInit(): Promise<void> {
    this.subscriber = createRedis(this.config.values.REDIS_URL);
    await this.subscriber.psubscribe("user:*");
    this.subscriber.on("pmessage", (_pattern, channel, message) => {
      this.deliverLocal(channel.slice("user:".length), message);
    });
  }

  setHandler(handler: (event: ClientEvent) => void): void {
    this.handler = handler;
  }

  attach(server: HttpServer): void {
    this.wss = new WebSocketServer({ server, path: "/ws/v1" });
    this.wss.on("connection", (ws, request) => {
      void this.onConnection(ws, request.url ?? "");
    });
  }

  async issueTicket(userId: string): Promise<{ ticket: string; expiresIn: number }> {
    const ticket = randomBytes(32).toString("hex");
    await this.redis.client.set(`wsticket:${ticket}`, userId, "EX", RULES.auth.wsTicketTtlSec);
    return { ticket, expiresIn: RULES.auth.wsTicketTtlSec };
  }

  async publish(userId: string, type: string, payload: unknown): Promise<void> {
    await this.redis.client.publish(`user:${userId}`, JSON.stringify({ type, payload }));
  }

  async touchPresence(userId: string, ttlSec?: number): Promise<void> {
    await this.redis.client.set(
      `presence:${userId}`,
      "1",
      "EX",
      ttlSec ?? Math.ceil(RULES.disconnect.serverTimeoutMs / 1000),
    );
  }

  async clearPresence(userId: string): Promise<void> {
    await this.redis.client.del(`presence:${userId}`);
  }

  private deliverLocal(userId: string, message: string): void {
    const sockets = this.sockets.get(userId);
    if (!sockets) return;
    for (const ws of sockets) {
      if (ws.bufferedAmount > 1_000_000) {
        ws.close(4408);
        continue;
      }
      ws.send(message);
    }
  }

  private async onConnection(ws: WebSocket, url: string): Promise<void> {
    const ticket = new URL(url, "http://localhost").searchParams.get("ticket");
    const userId = ticket ? await this.redis.client.getdel(ticket.startsWith("wsticket:") ? ticket : `wsticket:${ticket}`) : null;
    if (!userId) {
      ws.close(4401);
      return;
    }
    const bucket = this.sockets.get(userId) ?? new Set<WebSocket>();
    bucket.add(ws);
    this.sockets.set(userId, bucket);
    await this.touchPresence(userId);
    ws.send(JSON.stringify({ type: "hello", payload: { userId, serverTime: new Date().toISOString() } }));
    ws.on("message", (raw: RawData) => {
      void this.onMessage(userId, ws, raw.toString());
    });
    ws.on("close", () => {
      bucket.delete(ws);
      if (bucket.size === 0) {
        this.sockets.delete(userId);
        void this.clearPresence(userId);
        this.handler?.({ userId, type: "socket.closed", payload: {} });
      }
    });
  }

  private async onMessage(userId: string, ws: WebSocket, raw: string): Promise<void> {
    if (Buffer.byteLength(raw) > 65_536) {
      ws.close(4400);
      return;
    }
    let body: { type?: string; payload?: Record<string, unknown> };
    try {
      body = JSON.parse(raw) as { type?: string; payload?: Record<string, unknown> };
    } catch {
      ws.send(JSON.stringify({ type: "error", payload: { code: "VALIDATION", message: "Invalid JSON." } }));
      return;
    }
    if (body.type === "ping") {
      await this.touchPresence(userId);
      ws.send(JSON.stringify({
        type: "pong",
        payload: { sentAt: body.payload?.sentAt ?? null, serverTime: new Date().toISOString() },
      }));
      return;
    }
    const known = body.type === "match.join" || body.type === "match.leave" || body.type === "lobby.join" || body.type === "queue.watch";
    if (!known || !body.type) {
      ws.send(JSON.stringify({ type: "error", payload: { code: "VALIDATION", message: "Unknown event." } }));
      return;
    }
    this.handler?.({ userId, type: body.type, payload: body.payload ?? {} });
  }

  async onModuleDestroy(): Promise<void> {
    this.wss?.close();
    await this.subscriber?.quit();
  }
}

export function hashToken(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
