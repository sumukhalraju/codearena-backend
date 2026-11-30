import { Module } from "@nestjs/common";
import { ArenaService } from "./arena.service";
import { AuthService } from "./auth.service";
import { CatalogService } from "./catalog.service";
import { ConfigService } from "./config.service";
import { HttpController } from "./http.controller";
import { JobsService } from "./jobs.service";
import { JudgeService } from "./judge.service";
import { PrismaService } from "./prisma.service";
import { ProblemsService } from "./problems.service";
import { RealtimeService } from "./realtime.service";
import { RedisService } from "./redis.service";
import { SeedService } from "./seed.service";
import { WorkerRuntime } from "./worker.runtime";

@Module({
  controllers: [HttpController],
  providers: [
    ConfigService,
    PrismaService,
    RedisService,
    JobsService,
    RealtimeService,
    JudgeService,
    AuthService,
    ArenaService,
    ProblemsService,
    CatalogService,
    SeedService,
    WorkerRuntime,
  ],
})
export class AppModule {}
