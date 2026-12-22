import { env } from "./config/env.js";
import { closePool } from "./db/pool.js";
import { redis } from "./redis/client.js";
import { closeQueues } from "./queues/queues.js";
import { trackingBus } from "./modules/tracking/bus.js";
import { buildApp } from "./app.js";

async function start(): Promise<void> {
  const app = await buildApp();

  const shutdown = async (signal: string) => {
    app.log.info({ signal }, "Shutting down API server...");
    await app.close();
    await Promise.allSettled([trackingBus.close(), closeQueues(), closePool()]);
    redis.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info({ port: env.PORT, host: env.HOST }, "Tomato Live API server listening");
}

start().catch((err) => {
  console.error("Failed to start API server:", err);
  process.exit(1);
});
