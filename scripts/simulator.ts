import "dotenv/config";
import { query, closePool } from "../src/db/pool.js";
import { formatWebhookSignatureHeader } from "../src/modules/payments/webhook.js";
import { newId } from "../src/common/ids.js";

const API_URL = process.env.API_URL ?? "http://localhost:3000";
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const NUM_RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const NUM_ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const NUM_RESTAURANTS = Number(process.env.SIM_RESTAURANTS ?? 5);
const NUM_CUSTOMERS = Number(process.env.SIM_CUSTOMERS ?? 40);
const BASE_LAT = 12.9716;
const BASE_LNG = 77.6412;

interface EvalActor {
  id: string;
  token: string;
  capacity?: number;
}

async function apiJson<T>(path: string, init: RequestInit): Promise<T> {
  const res = await fetch(`${API_URL}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(init.headers ?? {})
    }
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`${init.method ?? "GET"} ${path} failed (${res.status}): ${text}`);
  }
  return JSON.parse(text) as T;
}

async function main() {
  console.log(`Starting Tomato Live simulator against ${API_URL}`);
  console.log(`Config: ${NUM_ORDERS} orders, ${NUM_RIDERS} riders, ${NUM_RESTAURANTS} restaurants`);

  // 1. Bootstrap eval actors (requires EVAL_ACTORS_ENABLED=true on API)
  const actors = await apiJson<{
    riders: EvalActor[];
    restaurants: EvalActor[];
    customers: EvalActor[];
  }>("/api/eval/actors", {
    method: "POST",
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: { lat: BASE_LAT, lng: BASE_LNG },
      rider_capacity: 2
    })
  });

  // Lookup one menu item per restaurant
  const menuItems = await query<{ restaurant_id: string; id: string; unit_price: number }>(
    `SELECT DISTINCT ON (restaurant_id) restaurant_id, id, unit_price
     FROM menu_items
     WHERE restaurant_id = ANY($1::uuid[])`,
    [actors.restaurants.map((r) => r.id)]
  );
  const menuByRestaurant = new Map(menuItems.rows.map((m) => [m.restaurant_id, m]));

  // 2. Move all riders with initial location pings
  await Promise.all(
    actors.riders.map((rider, i) =>
      apiJson(`/api/riders/${rider.id}/location`, {
        method: "POST",
        headers: { Authorization: `Bearer ${rider.token}` },
        body: JSON.stringify({
          lat: BASE_LAT + ((i % 10) - 5) * 0.0012,
          lng: BASE_LNG + (Math.floor(i / 10) - 5) * 0.0012,
          heading: (i * 37) % 360,
          speed: 6.5
        })
      })
    )
  );

  // 3. Create 200 orders, pay via signed webhook, move ACCEPTED -> READY
  const createdOrderIds: string[] = [];
  const batchSize = 20;
  for (let start = 0; start < NUM_ORDERS; start += batchSize) {
    const chunk = Array.from({ length: Math.min(batchSize, NUM_ORDERS - start) }, (_, idx) => start + idx);
    await Promise.all(
      chunk.map(async (idx) => {
        const customer = actors.customers[idx % actors.customers.length];
        const restaurant = actors.restaurants[idx % actors.restaurants.length];
        const menuItem = menuByRestaurant.get(restaurant.id);
        if (!menuItem) return;

        const order = await apiJson<{ id: string; total: number }>("/api/orders", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${customer.token}`,
            "Idempotency-Key": `sim-${newId()}`
          },
          body: JSON.stringify({
            restaurant_id: restaurant.id,
            items: [{ menu_item_id: menuItem.id, quantity: 1 }],
            delivery_location: {
              lat: BASE_LAT + (Math.random() - 0.5) * 0.02,
              lng: BASE_LNG + (Math.random() - 0.5) * 0.02
            }
          })
        });

        const webhookPayload = JSON.stringify({
          id: `evt_sim_${newId()}`,
          type: "payment.succeeded",
          data: { order_id: order.id, amount: order.total }
        });
        const ts = Math.floor(Date.now() / 1000);
        await apiJson("/api/payments/webhook", {
          method: "POST",
          headers: {
            "X-Signature": formatWebhookSignatureHeader(WEBHOOK_SECRET, ts, webhookPayload)
          },
          body: webhookPayload
        });

        await apiJson(`/api/orders/${order.id}/status`, {
          method: "POST",
          headers: { Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: "ACCEPTED" })
        });
        await apiJson(`/api/orders/${order.id}/status`, {
          method: "POST",
          headers: { Authorization: `Bearer ${restaurant.token}` },
          body: JSON.stringify({ status: "READY" })
        });

        createdOrderIds.push(order.id);
      })
    );
  }

  // 4. Poll offers and have riders move & accept offers for ~20s
  let acceptedCount = 0;
  for (let tick = 0; tick < 10; tick++) {
    await new Promise((r) => setTimeout(r, 2000));
    await Promise.all(
      actors.riders.map(async (rider) => {
        try {
          const { offers } = await apiJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
            `/api/riders/${rider.id}/offers`,
            { method: "GET", headers: { Authorization: `Bearer ${rider.token}` } }
          );
          for (const offer of offers) {
            try {
              await apiJson(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
                method: "POST",
                headers: { Authorization: `Bearer ${rider.token}` }
              });
              acceptedCount++;
            } catch {
              // Expired or already handled
            }
          }
        } catch {
          // Ignore transient poll errors
        }
      })
    );
  }

  // 5. Verify invariants directly in PostgreSQL
  const [assignedRes, dupRes, capRes] = await Promise.all([
    query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM order_assignments
       WHERE order_id = ANY($1::uuid[]) AND status = 'ACTIVE'`,
      [createdOrderIds]
    ),
    query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM (
         SELECT order_id FROM order_assignments
         WHERE order_id = ANY($1::uuid[]) AND status = 'ACTIVE'
         GROUP BY order_id HAVING COUNT(*) > 1
       ) dups`,
      [createdOrderIds]
    ),
    query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM (
         SELECT r.id, r.capacity,
                (SELECT COUNT(*) FROM order_assignments oa WHERE oa.rider_id = r.id AND oa.status = 'ACTIVE') AS active_cnt
         FROM riders r
         WHERE r.id = ANY($1::uuid[])
       ) stats
       WHERE active_cnt > capacity`,
      [actors.riders.map((r) => r.id)]
    )
  ]);

  console.log("\n=== SIMULATION SUMMARY ===");
  console.log(`Orders created & READY:  ${createdOrderIds.length}`);
  console.log(`Offers accepted:         ${acceptedCount}`);
  console.log(`Active assignments:      ${assignedRes.rows[0].cnt}`);
  console.log(`Duplicate assignments:   ${dupRes.rows[0].cnt}`);
  console.log(`Capacity violations:     ${capRes.rows[0].cnt}`);
}

main()
  .catch((err) => {
    console.error("Simulator failed:", err);
    process.exitCode = 1;
  })
  .finally(() => closePool());
