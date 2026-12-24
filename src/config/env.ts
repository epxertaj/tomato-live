import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  TRUST_PROXY: z
    .string()
    .default("1")
    .transform((v) => (/^\d+$/.test(v) ? Number(v) : v === "true") as boolean | number),

  DATABASE_URL: z.string().default("postgres://tomato:tomato@localhost:5432/tomato_live"),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20),

  REDIS_URL: z.string().default("redis://localhost:6379"),
  DISPATCH_QUEUE_NAME: z.string().default("order-dispatch"),
  OFFER_EXPIRY_QUEUE_NAME: z.string().default("offer-expiry"),

  JWT_SECRET: z.string().min(16).default("dev-only-jwt-secret-change-me-in-production-32bytes"),
  JWT_ISSUER: z.string().default("tomato-live"),
  JWT_EXPIRES_IN: z.string().default("1h"),

  PAYMENT_WEBHOOK_SECRET: z.string().default("whsec_aiopen_r2_test"),
  PAYMENT_WEBHOOK_TOLERANCE_SEC: z.coerce.number().int().min(30).max(3600).default(300),
  DEFAULT_CURRENCY: z.string().min(3).max(3).default("INR"),

  EVAL_ACTORS_ENABLED: z
    .string()
    .default("false")
    .transform((v) => v === "true" || v === "1"),

  BOOTSTRAP_ADMIN_EMAIL: z.string().email().default("admin@tomato.local"),
  BOOTSTRAP_ADMIN_PASSWORD: z.string().min(6).default("change-me-local-admin"),

  RIDER_ONLINE_WINDOW_SEC: z.coerce.number().int().min(10).max(600).default(60),
  DISPATCH_RADIUS_METERS: z.coerce.number().int().min(100).max(50000).default(5000),
  OFFER_EXPIRY_SEC: z.coerce.number().int().min(5).max(300).default(30),
  DISPATCH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(30).default(8),
  DISPATCH_BASE_BACKOFF_MS: z.coerce.number().int().min(100).max(60000).default(2000),
  DISPATCH_MAX_BACKOFF_MS: z.coerce.number().int().min(1000).max(300000).default(30000),
  DISPATCH_BATCH_MAX_ORDERS: z.coerce.number().int().min(1).max(4).default(2),
  DISPATCH_BATCH_MAX_DETOUR_METERS: z.coerce.number().int().min(100).max(10000).default(2500),

  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(100).max(10000).default(500),
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),

  SSE_HEARTBEAT_MS: z.coerce.number().int().min(5000).max(60000).default(15000),

  ETA_ROAD_FACTOR: z.coerce.number().min(1).max(3).default(1.35),
  ETA_AVERAGE_SPEED_KMH: z.coerce.number().min(5).max(80).default(22),
  ETA_MIN_SECONDS: z.coerce.number().int().min(30).max(600).default(60),
  ETA_MAX_SECONDS: z.coerce.number().int().min(600).max(14400).default(7200),

  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().default("gemini-3.5-flash-lite"),
  OPENAI_API_KEY: z.string().optional().default(""),
  OPENAI_BASE_URL: z.string().default("https://api.openai.com/v1"),
  OPENAI_MODEL: z.string().default("gpt-4o-mini"),

  RATE_LIMIT_MAX: z.coerce.number().int().min(10).max(10000).default(1200),
  RATE_LIMIT_WINDOW: z.string().default("1 minute")
});

export type Env = z.infer<typeof envSchema>;
export const env: Env = envSchema.parse(process.env);

if (env.NODE_ENV === "production" && env.JWT_SECRET.startsWith("dev-only")) {
  throw new Error("Set JWT_SECRET to a private random value in production");
}
