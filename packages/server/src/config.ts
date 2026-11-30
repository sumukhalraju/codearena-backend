import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().default(4000),
  WORKER_PORT: z.coerce.number().default(4001),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  WEB_ORIGIN: z.string().url(),
  COOKIE_SECURE: z.enum(["true", "false"]),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_ACCESS_SECRET_PREVIOUS: z.string().optional().default(""),
  REQUIRE_EMAIL_VERIFICATION: z.enum(["true", "false"]).default("false"),
  MAIL_MODE: z.enum(["log", "smtp"]).default("log"),
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().default(587),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASSWORD: z.string().optional().default(""),
  SMTP_FROM: z.string().optional().default("CodeArena <noreply@example.com>"),
  BOOTSTRAP_ADMIN_EMAIL: z.string().optional().default(""),
  BOOTSTRAP_ADMIN_USERNAME: z.string().optional().default(""),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().optional().default(""),
  LOG_SUBMISSION_SOURCE: z.enum(["true", "false"]).default("false"),
  S3_ENDPOINT: z.string().optional().default(""),
  S3_BUCKET: z.string().optional().default(""),
  S3_ACCESS_KEY: z.string().optional().default(""),
  S3_SECRET_KEY: z.string().optional().default(""),
  SANDBOX_DRIVER: z.enum(["docker", "script"]).default("docker"),
  SECCOMP_PATH: z.string().optional(),
});

export type AppConfig = z.infer<typeof schema> & {
  cookieSecure: boolean;
  requireEmailVerification: boolean;
  logSubmissionSource: boolean;
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const message = parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ");
    throw new Error(`Invalid environment: ${message}`);
  }
  const cfg = parsed.data;
  if (cfg.NODE_ENV === "production" && cfg.COOKIE_SECURE !== "true") {
    throw new Error("COOKIE_SECURE must be true in production");
  }
  if (cfg.NODE_ENV === "production" && cfg.LOG_SUBMISSION_SOURCE === "true") {
    throw new Error("LOG_SUBMISSION_SOURCE must be false in production");
  }
  if (cfg.NODE_ENV === "production" && cfg.SANDBOX_DRIVER === "script") {
    throw new Error("SANDBOX_DRIVER=script cannot be set in production");
  }
  if (cfg.NODE_ENV === "production" && cfg.JWT_ACCESS_SECRET.includes("dev-only")) {
    throw new Error("JWT_ACCESS_SECRET is a development placeholder");
  }
  return {
    ...cfg,
    cookieSecure: cfg.COOKIE_SECURE === "true",
    requireEmailVerification: cfg.REQUIRE_EMAIL_VERIFICATION === "true",
    logSubmissionSource: cfg.LOG_SUBMISSION_SOURCE === "true",
  };
}
