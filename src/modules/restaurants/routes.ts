import type { FastifyInstance } from "fastify";
import { query } from "../../db/pool.js";
import { uuidSchema } from "../../common/ids.js";

export async function restaurantRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/restaurants/:id/menu", { schema: { tags: ["orders"], summary: "List a restaurant's menu" } }, async (request) => {
    const id = uuidSchema.parse((request.params as { id: string }).id);
    const res = await query(
      `SELECT id, name, unit_price, currency, is_available FROM menu_items WHERE restaurant_id = $1 ORDER BY name`,
      [id]
    );
    return { items: res.rows };
  });
}
