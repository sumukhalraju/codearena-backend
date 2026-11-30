import "reflect-metadata";
import { loadEnvFile } from "./load-env";

loadEnvFile();

import { createServer } from "node:http";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { ConfigService } from "./config.service";
import { log } from "./log";
import { WorkerRuntime } from "./worker.runtime";

async function main(): Promise<void> {
  const app = await NestFactory.create(AppModule, { logger: ["error", "warn"] });
  await app.init();
  const config = app.get(ConfigService);
  app.get(WorkerRuntime).start();
  const server = createServer((req, res) => {
    if (req.url === "/health/live") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  server.listen(config.values.WORKER_PORT);
  log("info", "worker process listening", { port: config.values.WORKER_PORT });
}

void main();
