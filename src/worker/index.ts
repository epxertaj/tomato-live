import { isIdle } from "../common/activity.js";
import pino from "pino";
import { Worker } from "bullmq";
import { env } from "../config/env.js";
import { loggerOptions } from "../common/logger.js";
import { closePool, withTransaction } from "../db/pool.js";
import { createRedisClient } from "../redis/client.js";
import {
  closeQueues,
  enqueueDispatch,
  enqueueOfferExpiry,
  type DispatchJobData,
  type OfferExpiryJobData
} from "../queues/queues.js";
import { dispatchOrder, expireOffer, sweepDispatch } from "../modules/dispatch/service.js";
import { trackingBus, type TrackingEventMessage } from "../modules/tracking/bus.js";

const logger = pino({ ...loggerOptions, base: { service: "tomato-live-worker" } });

interface OutboxRow {
  id: string;
  event_type: string;
  aggregate_type: string;
  aggregate_id: string;
  payload: Record<string, unknown>;
}

async function processOutboxBatch(): Promise<number> {
  const rows = await withTransaction(async (client) => {
    const res = await client.query<OutboxRow>(
      `SELECT id::text, event_type, aggregate_type, aggregate_id, payload
       FROM outbox_events
       WHERE published_at IS NULL
       ORDER BY attempts ASC, id ASC
       LIMIT $1
       FOR UPDATE SKIP LOCKED`,
      [env.OUTBOX_BATCH_SIZE]
    );

    if (res.rows.length === 0) return [] as OutboxRow[];

    for (const row of res.rows) {
      try {
        if (row.event_type === "order.ready") {
          const orderId = String(row.payload.order_id ?? row.aggregate_id);
          const attempt = Number(row.payload.attempt ?? 1);
          const reason = typeof row.payload.reason === "string" ? row.payload.reason : "outbox";
          await enqueueDispatch(orderId, {
            attempt,
            reason,
            jobIdSuffix: `obx-${row.id}`
          });
        } else if (row.event_type === "offer.created") {
          const offerId = String(row.payload.offer_id ?? row.aggregate_id);
          const orderId = String(row.payload.order_id);
          const delayMs = Number(row.payload.delay_ms ?? env.OFFER_EXPIRY_SEC * 1000);
          await enqueueOfferExpiry(offerId, orderId, delayMs);
        } else if (row.event_type === "order.tracking") {
          const msg = row.payload as unknown as TrackingEventMessage;
          await trackingBus.publish(msg);
        }

        await client.query(
          `UPDATE outbox_events SET published_at = NOW(), attempts = attempts + 1 WHERE id = $1`,
          [row.id]
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error({ outbox_id: row.id, event_type: row.event_type, err: message }, "Outbox event publish failed");
        await client.query(
          `UPDATE outbox_events SET attempts = attempts + 1, last_error = $2 WHERE id = $1`,
          [row.id, message.slice(0, 500)]
        );
      }
    }

    return res.rows;
  });

  return rows.length;
}

async function startWorker(): Promise<void> {
  const dispatchConn = createRedisClient("worker-dispatch");
  const expiryConn = createRedisClient("worker-expiry");

  const dispatchWorker = new Worker<DispatchJobData>(
    env.DISPATCH_QUEUE_NAME,
    async (job) => {
      logger.info(
        { job_id: job.id, order_id: job.data.orderId, attempt: job.data.attempt, reason: job.data.reason },
        "Processing dispatch job"
      );
      const outcome = await dispatchOrder(job.data.orderId, job.data.attempt);
      logger.info({ job_id: job.id, outcome }, "Dispatch job finished");
      return outcome;
    },
    {
      connection: dispatchConn,
      concurrency: 10
    }
  );

  const expiryWorker = new Worker<OfferExpiryJobData>(
    env.OFFER_EXPIRY_QUEUE_NAME,
    async (job) => {
      logger.info({ job_id: job.id, offer_id: job.data.offerId, order_id: job.data.orderId }, "Processing offer expiry");
      const result = await expireOffer(job.data.offerId, job.data.orderId);
      logger.info({ job_id: job.id, result }, "Offer expiry finished");
      return result;
    },
    {
      connection: expiryConn,
      concurrency: 10
    }
  );

  dispatchWorker.on("failed", (job, err) => {
    logger.error({ job_id: job?.id, order_id: job?.data.orderId, err: err.message }, "Dispatch worker job failed");
  });

  expiryWorker.on("failed", (job, err) => {
    logger.error({ job_id: job?.id, offer_id: job?.data.offerId, err: err.message }, "Expiry worker job failed");
  });

  let stopping = false;
  let polling = false;
  const pollTimer = setInterval(async () => {
    if (stopping || polling || isIdle()) return;
    polling = true;
    try {
      let processed = 0;
      do {
        processed = await processOutboxBatch();
      } while (processed >= env.OUTBOX_BATCH_SIZE && !stopping);
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, "Outbox poll loop error");
    } finally {
      polling = false;
    }
  }, env.OUTBOX_POLL_INTERVAL_MS);

  // Safety net: recovers lost expiry jobs and orders whose retries ran out.
  let sweeping = false;
  const sweepTimer = setInterval(async () => {
    if (stopping || sweeping || isIdle()) return;
    sweeping = true;
    try {
      await sweepDispatch();
    } catch (err) {
      logger.error({ err: err instanceof Error ? err.message : String(err) }, "Sweep error");
    } finally {
      sweeping = false;
    }
  }, 5000);

  logger.info(
    {
      dispatch_queue: env.DISPATCH_QUEUE_NAME,
      expiry_queue: env.OFFER_EXPIRY_QUEUE_NAME,
      outbox_poll_ms: env.OUTBOX_POLL_INTERVAL_MS
    },
    "Tomato Live worker started"
  );

  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    logger.info({ signal }, "Shutting down worker...");
    clearInterval(pollTimer);
    clearInterval(sweepTimer);
    await Promise.allSettled([dispatchWorker.close(), expiryWorker.close()]);
    dispatchConn.disconnect();
    expiryConn.disconnect();
    await Promise.allSettled([trackingBus.close(), closeQueues(), closePool()]);
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

startWorker().catch((err) => {
  logger.fatal({ err }, "Worker failed to start");
  process.exit(1);
});
