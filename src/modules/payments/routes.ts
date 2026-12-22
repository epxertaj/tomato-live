import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../../config/env.js";
import { withTransaction } from "../../db/pool.js";
import { AppError } from "../../common/errors.js";
import { recordTrackingEvent } from "../orders/service.js";
import { verifyWebhookSignature } from "./webhook.js";

const webhookBodySchema = z.object({
  id: z.string().min(1).max(200),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().uuid(),
    amount: z.number().int().positive(),
    currency: z.string().length(3).optional()
  })
});

export async function paymentRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/payments/webhook",
    {
      config: { rawBody: true },
      schema: {
        tags: ["payments"],
        summary: "Signed payment webhook (HMAC-SHA256 over exact raw bytes)",
        headers: {
          type: "object",
          required: ["x-signature"],
          properties: {
            "x-signature": { type: "string", example: "t=1700000000,v1=<hex-hmac-sha256>" }
          }
        },
        body: {
          type: "object",
          required: ["id", "type", "data"],
          properties: {
            id: { type: "string", example: "evt_demo_001" },
            type: { type: "string", example: "payment.succeeded" },
            data: {
              type: "object",
              required: ["order_id", "amount"],
              properties: {
                order_id: { type: "string", format: "uuid" },
                amount: { type: "integer", example: 39900 },
                currency: { type: "string", example: "INR" }
              }
            }
          }
        }
      }
    },
    async (request, reply) => {
      const rawBody: Buffer =
        request.rawBody ?? Buffer.from(typeof request.body === "string" ? request.body : JSON.stringify(request.body));
      const signatureHeader = request.headers["x-signature"] as string | undefined;

      verifyWebhookSignature({
        header: signatureHeader,
        rawBody,
        secret: env.PAYMENT_WEBHOOK_SECRET,
        toleranceSec: env.PAYMENT_WEBHOOK_TOLERANCE_SEC
      });

      const payload = webhookBodySchema.parse(request.body);
      if (payload.type !== "payment.succeeded") {
        throw new AppError(400, "UNSUPPORTED_EVENT_TYPE", `Unsupported payment event type: ${payload.type}`);
      }

      const eventCurrency = (payload.data.currency ?? env.DEFAULT_CURRENCY).toUpperCase();

      const result = await withTransaction(async (client) => {
        // Lock order row before checking/inserting payment event
        const orderRes = await client.query<{
          id: string;
          status: string;
          payment_status: string;
          total_amount: number;
          currency: string;
        }>(
          `SELECT id, status, payment_status, total_amount, currency
           FROM orders
           WHERE id = $1
           FOR UPDATE`,
          [payload.data.order_id]
        );

        if (orderRes.rows.length === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", "Referenced order does not exist");
        }

        // Check replay via unique event_id constraint
        const existingEvent = await client.query(
          "SELECT event_id FROM payment_events WHERE event_id = $1",
          [payload.id]
        );
        if (existingEvent.rows.length > 0) {
          return { replayed: true, orderId: payload.data.order_id };
        }

        const order = orderRes.rows[0];
        if (payload.data.amount !== order.total_amount) {
          throw new AppError(
            400,
            "AMOUNT_MISMATCH",
            `Webhook amount ${payload.data.amount} does not match order total ${order.total_amount}`
          );
        }

        if (eventCurrency !== order.currency.toUpperCase()) {
          throw new AppError(
            400,
            "CURRENCY_MISMATCH",
            `Webhook currency ${eventCurrency} does not match order currency ${order.currency}`
          );
        }

        try {
          await client.query(
            `INSERT INTO payment_events (event_id, order_id, event_type, amount, currency, raw_payload)
             VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
            [
              payload.id,
              order.id,
              payload.type,
              payload.data.amount,
              eventCurrency,
              JSON.stringify(payload)
            ]
          );
        } catch (err) {
          const pgErr = err as { code?: string };
          if (pgErr.code === "23505") {
            return { replayed: true, orderId: order.id };
          }
          throw err;
        }

        // Mark payment SUCCEEDED without skipping lifecycle transition or creating another order
        if (order.payment_status !== "SUCCEEDED") {
          await client.query(
            `UPDATE orders
             SET payment_status = 'SUCCEEDED', updated_at = NOW()
             WHERE id = $1`,
            [order.id]
          );

          await recordTrackingEvent(client, order.id, "payment", {
            payment_status: "SUCCEEDED",
            event_id: payload.id,
            amount: payload.data.amount,
            currency: eventCurrency
          });
        }

        return { replayed: false, orderId: order.id, status: order.status };
      });

      if (result.replayed) {
        throw new AppError(409, "WEBHOOK_REPLAY", "Payment webhook event was already processed", {
          event_id: payload.id,
          replay: true
        });
      }

      return reply.code(200).send({
        received: true,
        replay: false,
        event_id: payload.id,
        order_id: result.orderId,
        payment_status: "SUCCEEDED"
      });
    }
  );
}
