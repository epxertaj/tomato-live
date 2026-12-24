import type { FastifyInstance } from "fastify";
import { env } from "../../config/env.js";
import { query } from "../../db/pool.js";
import { getAuthUser, requireAuth } from "../../common/auth.js";
import { uuidSchema } from "../../common/ids.js";
import { assertOrderAccess, getOrderSnapshotInternal } from "../orders/service.js";
import { trackingBus, type TrackingEventMessage } from "./bus.js";

function writeSseEvent(
  res: NodeJS.WritableStream,
  opts: { id?: string; event: string; data: unknown }
): void {
  if (opts.id) {
    res.write(`id: ${opts.id}\n`);
  }
  res.write(`event: ${opts.event}\n`);
  res.write(`data: ${JSON.stringify(opts.data)}\n\n`);
}

export async function trackingRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/orders/:id/track",
    {
      preHandler: [requireAuth({ allowQueryToken: true })],
      schema: {
        tags: ["tracking"],
        summary: "Authenticated SSE live order tracking stream",
        security: [{ bearerAuth: [] }]
      }
    },
    async (request, reply) => {
      const { id: orderId } = request.params as { id: string };
      uuidSchema.parse(orderId);
      const user = getAuthUser(request);

      await assertOrderAccess(orderId, user);

      // Subscribe before reading state and buffer, so no event falls in between.
      const buffered: TrackingEventMessage[] = [];
      let deliver = (msg: TrackingEventMessage): void => {
        buffered.push(msg);
      };
      const unsubscribe = await trackingBus.subscribe(orderId, (msg) => deliver(msg));
      request.raw.on("close", () => void unsubscribe());
      const snapshot = await getOrderSnapshotInternal(orderId);

      // Determine latest persisted event ID for snapshot & reconnect replay
      const latestEventRes = await query<{ max_id: string | null }>(
        `SELECT MAX(id)::text AS max_id FROM order_tracking_events WHERE order_id = $1`,
        [orderId]
      );
      const latestEventId = latestEventRes.rows[0]?.max_id ?? "0";

      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no"
      });

      // Always send current truth snapshot first so reconnecting clients are immediately up to date
      writeSseEvent(raw, {
        id: latestEventId,
        event: "snapshot",
        data: {
          order_id: snapshot.id,
          status: snapshot.status,
          payment_status: snapshot.payment_status,
          assigned_rider_id: snapshot.assigned_rider_id,
          rider_location: snapshot.rider_location,
          eta_seconds: snapshot.eta_seconds,
          updated_at: snapshot.updated_at,
          timestamp: new Date().toISOString()
        }
      });

      // Replay any missed events when client reconnects with Last-Event-ID
      const lastEventHeader = request.headers["last-event-id"];
      const lastEventIdStr = Array.isArray(lastEventHeader) ? lastEventHeader[0] : lastEventHeader;
      const lastSeenId = lastEventIdStr && /^\d+$/.test(lastEventIdStr) ? lastEventIdStr : null;
      if (lastSeenId) {
        const missedRes = await query<{
          id: string;
          event_type: string;
          payload: Record<string, unknown>;
          created_at: string;
        }>(
          `SELECT id::text, event_type, payload, created_at
           FROM order_tracking_events
           WHERE order_id = $1 AND id > $2::bigint
           ORDER BY id ASC
           LIMIT 100`,
          [orderId, lastSeenId]
        );
        for (const row of missedRes.rows) {
          if (user.role === "customer" && row.event_type === "offer") continue;
          writeSseEvent(raw, {
            id: row.id,
            event: row.event_type,
            data: {
              ...row.payload,
              order_id: orderId,
              timestamp: row.created_at
            }
          });
        }
      }

      deliver = (msg) => {
        if (raw.writableEnded) return;
        // Offer events name candidate riders; customers do not get them.
        if (user.role === "customer" && msg.event_type === "offer") return;
        writeSseEvent(raw, {
          id: msg.event_id,
          event: msg.event_type,
          data: { ...msg.data, order_id: msg.order_id, timestamp: msg.timestamp }
        });
      };
      for (const msg of buffered) deliver(msg);

      const heartbeatTimer = setInterval(() => {
        if (raw.writableEnded) return;
        raw.write(`: heartbeat ${new Date().toISOString()}\n\n`);
      }, env.SSE_HEARTBEAT_MS);

      const cleanup = () => {
        clearInterval(heartbeatTimer);
        void unsubscribe();
      };

      request.raw.on("close", cleanup);
      request.raw.on("error", cleanup);
    }
  );
}
