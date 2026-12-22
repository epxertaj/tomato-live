import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAuthUser, requireAuth, requireRoles } from "../../common/auth.js";
import { AppError } from "../../common/errors.js";
import { uuidSchema } from "../../common/ids.js";
import { createOrderIdempotent, getOrderDetails, transitionOrderStatus } from "./service.js";

const createOrderBodySchema = z.object({
  restaurant_id: z.string().uuid(),
  items: z
    .array(
      z.object({
        menu_item_id: z.string().uuid(),
        name: z.string().min(1).max(120).optional(),
        quantity: z.number().int().min(1).max(50)
      })
    )
    .min(1)
    .max(50),
  delivery_location: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180)
    })
    .optional(),
  currency: z.string().length(3).optional()
});

const statusBodySchema = z.object({
  status: z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  reason: z.string().max(500).optional()
});

export async function orderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/orders",
    {
      preHandler: [requireAuth(), requireRoles("customer")],
      schema: {
        tags: ["orders"],
        summary: "Create order (idempotent, customer only)",
        security: [{ bearerAuth: [] }],
        headers: {
          type: "object",
          required: ["idempotency-key"],
          properties: {
            "idempotency-key": { type: "string", example: "order-demo-001" }
          }
        },
        body: {
          type: "object",
          required: ["restaurant_id", "items"],
          properties: {
            restaurant_id: { type: "string", format: "uuid", example: "10000000-0000-4000-8000-000000000001" },
            items: {
              type: "array",
              items: {
                type: "object",
                required: ["menu_item_id", "quantity"],
                properties: {
                  menu_item_id: { type: "string", format: "uuid", example: "20000000-0000-4000-8000-000000000001" },
                  quantity: { type: "integer", minimum: 1, example: 1 }
                }
              }
            },
            delivery_location: {
              type: "object",
              properties: {
                lat: { type: "number", example: 12.978 },
                lng: { type: "number", example: 77.645 }
              }
            },
            currency: { type: "string", example: "INR" }
          }
        }
      }
    },
    async (request, reply) => {
      const idempotencyKey = request.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length < 1 || idempotencyKey.trim().length > 128) {
        throw new AppError(400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required (1-128 chars)");
      }
      const body = createOrderBodySchema.parse(request.body);
      const user = getAuthUser(request);
      const { order, replayed } = await createOrderIdempotent(user, idempotencyKey.trim(), body);
      reply.header("X-Idempotency-Replay", replayed ? "true" : "false");
      return reply.code(replayed ? 200 : 201).send(order);
    }
  );

  app.get(
    "/api/orders/:id",
    {
      preHandler: [requireAuth()],
      schema: {
        tags: ["orders"],
        summary: "Get order details with ownership/assignment check",
        security: [{ bearerAuth: [] }]
      }
    },
    async (request) => {
      const { id } = request.params as { id: string };
      uuidSchema.parse(id);
      const user = getAuthUser(request);
      return getOrderDetails(id, user);
    }
  );

  app.post(
    "/api/orders/:id/status",
    {
      preHandler: [requireAuth()],
      schema: {
        tags: ["orders"],
        summary: "Transition order status",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["status"],
          properties: {
            status: {
              type: "string",
              enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
              example: "ACCEPTED"
            },
            reason: { type: "string", example: "Optional reason (required for admin cancel after PICKED_UP)" }
          }
        }
      }
    },
    async (request) => {
      const { id } = request.params as { id: string };
      uuidSchema.parse(id);
      const body = statusBodySchema.parse(request.body);
      const user = getAuthUser(request);
      return transitionOrderStatus({
        orderId: id,
        targetStatus: body.status,
        user,
        reason: body.reason
      });
    }
  );
}
