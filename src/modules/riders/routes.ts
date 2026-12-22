import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { getAuthUser, requireAuth, requireRoles } from "../../common/auth.js";
import { uuidSchema } from "../../common/ids.js";
import {
  acceptOffer,
  declineOffer,
  listActiveOffersForRider,
  upsertRiderLocation
} from "./service.js";

const locationBodySchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed: z.number().min(0).max(100).optional()
});

export async function riderRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/riders/:id/location",
    {
      preHandler: [requireAuth(), requireRoles("rider", "admin")],
      schema: {
        tags: ["riders"],
        summary: "Update rider latest location (atomic PostGIS UPSERT)",
        security: [{ bearerAuth: [] }],
        body: {
          type: "object",
          required: ["lat", "lng"],
          properties: {
            lat: { type: "number", example: 12.9718 },
            lng: { type: "number", example: 77.6414 },
            heading: { type: "number", example: 90 },
            speed: { type: "number", example: 5.5 }
          }
        }
      }
    },
    async (request) => {
      const { id } = request.params as { id: string };
      uuidSchema.parse(id);
      const body = locationBodySchema.parse(request.body);
      const user = getAuthUser(request);
      return upsertRiderLocation(id, body, user);
    }
  );

  app.get(
    "/api/riders/:id/offers",
    {
      preHandler: [requireAuth(), requireRoles("rider", "admin")],
      schema: {
        tags: ["riders"],
        summary: "List active unexpired offers for a rider",
        security: [{ bearerAuth: [] }]
      }
    },
    async (request) => {
      const { id } = request.params as { id: string };
      uuidSchema.parse(id);
      const user = getAuthUser(request);
      // Exact required shape: {"offers":[{"offer_id":"...","order_id":"..."}]}
      return listActiveOffersForRider(id, user);
    }
  );

  app.post(
    "/api/riders/:id/offers/:offerId/accept",
    {
      preHandler: [requireAuth(), requireRoles("rider")],
      schema: {
        tags: ["riders"],
        summary: "Accept an unexpired offer atomically",
        security: [{ bearerAuth: [] }]
      }
    },
    async (request) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      uuidSchema.parse(id);
      uuidSchema.parse(offerId);
      const user = getAuthUser(request);
      return acceptOffer(id, offerId, user);
    }
  );

  app.post(
    "/api/riders/:id/offers/:offerId/decline",
    {
      preHandler: [requireAuth(), requireRoles("rider")],
      schema: {
        tags: ["riders"],
        summary: "Decline an active offer and trigger next rider",
        security: [{ bearerAuth: [] }]
      }
    },
    async (request) => {
      const { id, offerId } = request.params as { id: string; offerId: string };
      uuidSchema.parse(id);
      uuidSchema.parse(offerId);
      const user = getAuthUser(request);
      return declineOffer(id, offerId, user);
    }
  );
}
