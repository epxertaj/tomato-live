import type { FastifyInstance } from "fastify";
import { query } from "../../db/pool.js";
import { requireAuth, requireRoles } from "../../common/auth.js";
import { classifyDelayFromFacts } from "./tools.js";

export async function opsRoutes(app: FastifyInstance): Promise<void> {
  app.get(
    "/api/ops/delays",
    {
      preHandler: [requireAuth(), requireRoles("admin")],
      schema: { tags: ["support"], summary: "Delay reasons for active orders (ops)", security: [{ bearerAuth: [] }] }
    },
    async () => {
      const res = await query<Parameters<typeof classifyDelayFromFacts>[0] & { id: string }>(
        `SELECT id, status, payment_status, placed_at, accepted_at, ready_at, picked_up_at,
                delivered_at, assigned_rider_id, dispatch_attempts
         FROM orders WHERE status NOT IN ('DELIVERED', 'CANCELLED')
         ORDER BY placed_at LIMIT 500`
      );
      return { orders: res.rows.map((o) => ({ order_id: o.id, status: o.status, ...classifyDelayFromFacts(o) })) };
    }
  );
}
