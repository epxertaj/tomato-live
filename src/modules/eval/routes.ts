import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { env } from "../../config/env.js";
import { withTransaction } from "../../db/pool.js";
import { signAccessToken } from "../../common/auth.js";
import { AppError } from "../../common/errors.js";
import { newId } from "../../common/ids.js";

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(200).default(1),
  restaurants: z.number().int().min(0).max(50).default(1),
  customers: z.number().int().min(0).max(200).default(1),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180)
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2)
});

export async function evalRoutes(app: FastifyInstance): Promise<void> {
  app.post(
    "/api/eval/actors",
    {
      schema: {
        tags: ["eval"],
        summary: "Create evaluation actors (disabled unless EVAL_ACTORS_ENABLED=true)",
        body: {
          type: "object",
          required: ["near"],
          properties: {
            riders: { type: "integer", example: 3 },
            restaurants: { type: "integer", example: 1 },
            customers: { type: "integer", example: 1 },
            near: {
              type: "object",
              required: ["lat", "lng"],
              properties: {
                lat: { type: "number", example: 12.9716 },
                lng: { type: "number", example: 77.6412 }
              }
            },
            rider_capacity: { type: "integer", example: 2 }
          }
        }
      }
    },
    async (request) => {
      if (!env.EVAL_ACTORS_ENABLED) {
        throw new AppError(404, "EVAL_DISABLED", "Evaluation actor hook is disabled");
      }

      const body = evalActorsSchema.parse(request.body);

      const created = await withTransaction(async (client) => {
        const riders: Array<{ id: string; token: string; capacity: number }> = [];
        const restaurants: Array<{ id: string; token: string }> = [];
        const customers: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < body.riders; i++) {
          const userId = newId();
          const riderId = newId();
          // Scatter riders very close to the supplied point (~50-250m)
          const lat = body.near.lat + (Math.random() - 0.5) * 0.004;
          const lng = body.near.lng + (Math.random() - 0.5) * 0.004;

          await client.query(
            `INSERT INTO users (id, role, display_name) VALUES ($1, 'rider', $2)`,
            [userId, `Eval Rider ${i + 1}`]
          );
          await client.query(
            `INSERT INTO riders (id, user_id, capacity, is_active, is_suspended)
             VALUES ($1, $2, $3, TRUE, FALSE)`,
            [riderId, userId, body.rider_capacity]
          );
          await client.query(
            `INSERT INTO rider_locations (rider_id, location, lat, lng, last_seen_at)
             VALUES ($1, ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography, $2, $3, NOW())`,
            [riderId, lat, lng]
          );

          const token = signAccessToken({
            sub: riderId,
            user_id: userId,
            role: "rider",
            rider_id: riderId
          });
          riders.push({ id: riderId, token, capacity: body.rider_capacity });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const ownerId = newId();
          const restaurantId = newId();
          const lat = body.near.lat + (Math.random() - 0.5) * 0.002;
          const lng = body.near.lng + (Math.random() - 0.5) * 0.002;

          await client.query(
            `INSERT INTO users (id, role, display_name) VALUES ($1, 'restaurant', $2)`,
            [ownerId, `Eval Restaurant Owner ${i + 1}`]
          );
          await client.query(
            `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, location, is_open)
             VALUES ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($5, $4), 4326)::geography, TRUE)`,
            [restaurantId, ownerId, `Eval Kitchen ${i + 1}`, lat, lng]
          );
          await client.query(
            `INSERT INTO menu_items (id, restaurant_id, name, unit_price, currency, is_available)
             VALUES ($1, $2, 'Eval Combo Meal', 25000, $3, TRUE)`,
            [newId(), restaurantId, env.DEFAULT_CURRENCY.toUpperCase()]
          );

          const token = signAccessToken({
            sub: ownerId,
            user_id: ownerId,
            role: "restaurant",
            restaurant_id: restaurantId
          });
          restaurants.push({ id: restaurantId, token });
        }

        for (let i = 0; i < body.customers; i++) {
          const customerId = newId();
          await client.query(
            `INSERT INTO users (id, role, display_name) VALUES ($1, 'customer', $2)`,
            [customerId, `Eval Customer ${i + 1}`]
          );

          const token = signAccessToken({
            sub: customerId,
            user_id: customerId,
            role: "customer"
          });
          customers.push({ id: customerId, token });
        }

        // Exact response shape with NO extra top-level fields
        return { riders, restaurants, customers };
      });

      return created;
    }
  );
}
