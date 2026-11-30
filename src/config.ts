import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().default(4000),
  WORKER_PORT: z.coerce.number().default(4001),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  WEB_ORIGIN: z.string().default("http://localhost:3000"),
  COOKIE_SECURE: z.enum(["true", "false"]).default("false"),
  COOKIE_SAMESITE: z.enum(["lax", "none"]).default("lax"),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_SECRET_PREVIOUS: z.string().default(""),
  REQUIRE_EMAIL_VERIFICATION: z.enum(["true", "false"]).default("false"),
  MAIL_MODE: z.enum(["log", "smtp"]).default("log"),
  SMTP_HOST: z.string().default(""),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().default(""),
  SMTP_PASSWORD: z.string().default(""),
  SMTP_FROM: z.string().default("CodeArena <noreply@example.com>"),
  BOOTSTRAP_ADMIN_EMAIL: z.string().default(""),
  BOOTSTRAP_ADMIN_USERNAME: z.string().default(""),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().default(""),
  LOG_SUBMISSION_SOURCE: z.enum(["true", "false"]).default("false"),
  EMBED_WORKER: z.enum(["true", "false"]).default("true"),
  SANDBOX_DRIVER: z.enum(["piston", "docker"]).default("piston"),
  PISTON_URL: z.string().default("https://emkc.org"),
  SEED_DEMO_PACK: z.enum(["true", "false"]).default("true"),
});

export type AppConfig = z.infer<typeof envSchema> & {
  origins: string[];
  cookieSecure: boolean;
  embedWorker: boolean;
  requireEmailVerification: boolean;
  logSubmissionSource: boolean;
};

export function loadConfig(): AppConfig {
  const parsed = envSchema.parse(process.env);
  return {
    ...parsed,
    origins: parsed.WEB_ORIGIN.split(",").map((item) => item.trim()).filter(Boolean),
    cookieSecure: parsed.COOKIE_SECURE === "true",
    embedWorker: parsed.EMBED_WORKER === "true",
    requireEmailVerification: parsed.REQUIRE_EMAIL_VERIFICATION === "true",
    logSubmissionSource: parsed.LOG_SUBMISSION_SOURCE === "true",
  };
}
