import type { FastifyInstance } from "fastify";
import { checkDbHealth } from "../../db/pool.js";
import { checkRedisHealth } from "../../redis/client.js";

export async function healthRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/health",
    {
      schema: {
        tags: ["health"],
        summary: "Liveness probe"
      }
    },
    async () => ({
      status: "ok",
      timestamp: new Date().toISOString()
    })
  );

  app.get(
    "/ready",
    {
      schema: {
        tags: ["health"],
        summary: "Readiness probe (checks PostgreSQL and Redis)"
      }
    },
    async (_request, reply) => {
      const [dbOk, redisOk] = await Promise.all([checkDbHealth(), checkRedisHealth()]);
      const ready = dbOk && redisOk;
      return reply.code(ready ? 200 : 503).send({
        status: ready ? "ready" : "not_ready",
        checks: {
          postgres: dbOk ? "ok" : "down",
          redis: redisOk ? "ok" : "down"
        },
        timestamp: new Date().toISOString()
      });
    }
  );
}
