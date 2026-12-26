import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { env } from "./config/env.js";
import { loggerOptions } from "./common/logger.js";
import { buildErrorEnvelope, registerErrorHandler } from "./common/errors.js";
import { verifyAccessToken } from "./common/auth.js";
import { restaurantRoutes } from "./modules/restaurants/routes.js";
import { opsRoutes } from "./modules/support/ops.js";
import { markActivity } from "./common/activity.js";
import { newId } from "./common/ids.js";
import { healthRoutes } from "./modules/health/routes.js";
import { authRoutes } from "./modules/auth/routes.js";
import { orderRoutes } from "./modules/orders/routes.js";
import { paymentRoutes } from "./modules/payments/routes.js";
import { riderRoutes } from "./modules/riders/routes.js";
import { trackingRoutes } from "./modules/tracking/routes.js";
import { supportRoutes } from "./modules/support/routes.js";
import { evalRoutes } from "./modules/eval/routes.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: Buffer;
  }
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({
    logger: loggerOptions,
    trustProxy: env.TRUST_PROXY as boolean,
    ajv: {
      customOptions: {
        strict: false,
        coerceTypes: false
      }
    },
    genReqId: (req) => {
      const header = req.headers["x-request-id"];
      if (typeof header === "string" && header.trim().length > 0 && header.length <= 128) {
        return header.trim();
      }
      return newId();
    }
  });

  // Preserve exact raw bytes for HMAC webhook verification while still parsing JSON
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const raw = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
    request.rawBody = raw;
    if (raw.length === 0) {
      done(null, {});
      return;
    }
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      done(null, parsed);
    } catch (err) {
      const parseErr = err as Error & { statusCode?: number; code?: string };
      parseErr.statusCode = 400;
      parseErr.code = "INVALID_JSON";
      done(parseErr, undefined);
    }
  });

  await app.register(cors, { origin: true, credentials: true });
  await app.register(helmet, { contentSecurityPolicy: false });
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
    // One bucket per verified actor; anonymous or forged tokens share the IP bucket.
    keyGenerator: (req) => {
      const header = req.headers.authorization;
      if (header?.startsWith("Bearer ")) {
        try {
          return `actor:${verifyAccessToken(header.slice(7).trim()).sub}`;
        } catch {
          return req.ip;
        }
      }
      return req.ip;
    },
    allowList: (req) => req.url.startsWith("/health") || req.url.startsWith("/ready") || req.url.startsWith("/docs")
  });

  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Tomato Live API",
        description:
          "Hackathon-grade, production-minded food-order dispatch, race-safe assignment, SSE live-tracking, and grounded support backend.",
        version: "1.0.0"
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT"
          }
        }
      },
      tags: [
        { name: "health", description: "Liveness & readiness probes" },
        { name: "auth", description: "JWT authentication" },
        { name: "orders", description: "Idempotent order creation & lifecycle" },
        { name: "payments", description: "Signed payment webhooks" },
        { name: "riders", description: "Location UPSERT & offer acceptance" },
        { name: "tracking", description: "Authenticated SSE live tracking" },
        { name: "support", description: "Grounded AI support & delay classification" },
        { name: "eval", description: "Evaluation actor bootstrap (gated)" }
      ]
    }
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "list",
      deepLinking: true
    }
  });

  app.addHook("onRequest", async (request) => markActivity(request.url));

  // Echo request ID on every response
  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Request-Id", request.id);
    return payload;
  });

  // Unified error envelope for errors and 404s
  app.setErrorHandler(registerErrorHandler);
  app.setNotFoundHandler((request, reply) => {
    reply
      .code(404)
      .send(buildErrorEnvelope("NOT_FOUND", `Route ${request.method} ${request.url} not found`, request.id));
  });

  app.get("/", { schema: { hide: true } }, async (_request, reply) => reply.redirect("/docs"));

  await app.register(healthRoutes);
  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(riderRoutes);
  await app.register(trackingRoutes);
  await app.register(supportRoutes);
  await app.register(evalRoutes);
  await app.register(restaurantRoutes);
  await app.register(opsRoutes);

  return app;
}
