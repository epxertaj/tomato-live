import { Redis } from "ioredis";
import { env } from "../config/env.js";

export function createRedisClient(name = "default"): Redis {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName: `tomato-live:${name}`
  });
  client.on("error", () => {
    // Callers handle readiness/logging; prevent unhandled error crashes during transient disconnects
  });
  return client;
}

export const redis = createRedisClient("api");

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const pong = await redis.ping();
    return pong === "PONG";
  } catch {
    return false;
  }
}
