import "reflect-metadata";
import { loadEnvFile } from "./load-env";

loadEnvFile();

import { randomUUID } from "node:crypto";
import { NestFactory } from "@nestjs/core";
import type { NextFunction, Request, Response } from "express";
import { AppModule } from "./app.module";
import { ArenaService } from "./arena.service";
import { ConfigService } from "./config.service";
import { AllExceptionsFilter } from "./http.controller";
import { log } from "./log";
import { RealtimeService } from "./realtime.service";
import { SeedService } from "./seed.service";
import { WorkerRuntime } from "./worker.runtime";

async function main(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: ["error", "warn", "log"] });
  const config = app.get(ConfigService);
  app.enableCors({
    origin: (origin, callback) => {
      if (!origin || config.values.origins.includes(origin)) callback(null, true);
      else callback(null, false);
    },
    credentials: true,
  });
  const expressApp = app.getHttpAdapter().getInstance() as { set: (key: string, value: number) => void; use: (fn: (req: Request, res: Response, next: NextFunction) => void) => void };
  expressApp.set("trust proxy", 1);
  expressApp.use((req, res, next) => {
    const requestId = randomUUID();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader("X-Request-Id", requestId);
    next();
  });
  app.useGlobalFilters(new AllExceptionsFilter());
  app.enableShutdownHooks();
  await app.init();
  await app.get(SeedService).run();
  const realtime = app.get(RealtimeService);
  const arena = app.get(ArenaService);
  realtime.setHandler((event) => {
    void arena.onClient(event);
  });
  realtime.attach(app.getHttpServer());
  if (config.values.embedWorker) app.get(WorkerRuntime).start();
  await app.listen(config.values.PORT);
  log("info", "api listening", { port: config.values.PORT, sandbox: config.values.SANDBOX_DRIVER });
}

void main();
