import { Queue } from "bullmq";
import { env } from "../config/env.js";
import { createRedisClient } from "../redis/client.js";

export interface DispatchJobData {
  orderId: string;
  attempt: number;
  reason?: string;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
}

const queueConnection = createRedisClient("bullmq-producer");

export const dispatchQueue = new Queue<DispatchJobData>(env.DISPATCH_QUEUE_NAME, {
  connection: queueConnection,
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: true
  }
});

export const offerExpiryQueue = new Queue<OfferExpiryJobData>(env.OFFER_EXPIRY_QUEUE_NAME, {
  connection: queueConnection,
  defaultJobOptions: {
    removeOnComplete: true,
    removeOnFail: true
  }
});

export async function enqueueDispatch(
  orderId: string,
  opts: { attempt?: number; delayMs?: number; reason?: string; jobIdSuffix?: string } = {}
): Promise<string> {
  const attempt = opts.attempt ?? 1;
  const delay = opts.delayMs ?? 0;
  // Deterministic job ID prevents duplicate queued work while keeping retries distinct
  const suffix = opts.jobIdSuffix ?? `a${attempt}`;
  const jobId = `dispatch-${orderId}-${suffix}`;
  const job = await dispatchQueue.add(
    "dispatch-order",
    { orderId, attempt, reason: opts.reason },
    {
      jobId,
      delay: Math.max(0, Math.floor(delay))
    }
  );
  return job.id ?? jobId;
}

export async function enqueueOfferExpiry(offerId: string, orderId: string, delayMs: number): Promise<string> {
  const jobId = `expire-${offerId}`;
  const job = await offerExpiryQueue.add(
    "expire-offer",
    { offerId, orderId },
    {
      jobId,
      delay: Math.max(0, Math.floor(delayMs))
    }
  );
  return job.id ?? jobId;
}

export async function closeQueues(): Promise<void> {
  await Promise.allSettled([dispatchQueue.close(), offerExpiryQueue.close()]);
  queueConnection.disconnect();
}
