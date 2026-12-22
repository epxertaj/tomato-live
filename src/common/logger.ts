import type { LoggerOptions } from "pino";
import { env } from "../config/env.js";

export const loggerOptions: LoggerOptions = {
  level: env.LOG_LEVEL,
  base: { service: "tomato-live" },
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers['x-signature']",
      "req.headers.cookie",
      "password",
      "password_hash",
      "token",
      "jwt_secret",
      "payment_webhook_secret",
      "openai_api_key",
      "*.password",
      "*.token",
      "*.authorization",
      "*.email"
    ],
    censor: "[REDACTED]"
  }
};
