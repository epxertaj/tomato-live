// 200 orders, 100 moving riders, driven purely through the public API.
// Needs EVAL_ACTORS_ENABLED=true on the server.
import { createHmac, randomUUID } from "node:crypto";

const API = process.env.API_URL ?? "http://localhost:3000";
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const RIDERS = Number(process.env.SIM_RIDERS ?? 100);
const ORDERS = Number(process.env.SIM_ORDERS ?? 200);
const BASE = { lat: 12.9716, lng: 77.6412 };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failures = 0;

async function call<T>(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}, method?: string): Promise<T> {
  const raw = typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(API + path, {
    method: method ?? (raw === undefined ? "GET" : "POST"),
    headers: {
      ...(raw !== undefined && { "Content-Type": "application/json" }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers
    },
    body: raw
  });
  if (!res.ok) throw new Error(`${path} ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

type Actor = { id: string; token: string };

async function main() {
  const actors = await call<{ riders: Actor[]; restaurants: Actor[]; customers: Actor[] }>("/api/eval/actors", undefined, {
    riders: RIDERS, restaurants: 5, customers: 40, near: BASE, rider_capacity: 2
  });
  const menus = await Promise.all(
    actors.restaurants.map((r) => call<{ items: { id: string }[] }>(`/api/restaurants/${r.id}/menu`))
  );

  const owners = new Map<string, string>(); // order -> rider
  let duplicates = 0;
  let delivered = 0;
  let running = true;

  const riderLoops = actors.riders.map(async (rider, i) => {
    let lat = BASE.lat + ((i % 10) - 5) * 0.0012;
    let lng = BASE.lng + (Math.floor(i / 10) - 5) * 0.0012;
    const carrying: string[] = [];
    await sleep((i * 5000) / RIDERS);
    while (running) {
      try {
        lat += (Math.random() - 0.5) * 0.0004;
        lng += (Math.random() - 0.5) * 0.0004;
        await call(`/api/riders/${rider.id}/location`, rider.token, { lat, lng, speed: 6 });
        const next = carrying.shift();
        if (next) {
          for (const status of ["PICKED_UP", "DELIVERED"]) {
            await call(`/api/orders/${next}/status`, rider.token, { status });
          }
          delivered++;
        }
        const { offers } = await call<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${rider.id}/offers`, rider.token);
        for (const o of offers) {
          await call(`/api/riders/${rider.id}/offers/${o.offer_id}/accept`, rider.token, undefined, {}, "POST");
          if (owners.has(o.order_id)) duplicates++;
          owners.set(o.order_id, rider.id);
          carrying.push(o.order_id);
        }
      } catch (err) {
        failures++;
        if (failures <= 5) console.error(String(err));
      }
      await sleep(5000);
    }
  });

  const started = Date.now();
  for (let i = 0; i < ORDERS; i++) {
    const customer = actors.customers[i % actors.customers.length];
    const k = i % actors.restaurants.length;
    const order = await call<{ id: string; total: number }>(
      "/api/orders",
      customer.token,
      {
        restaurant_id: actors.restaurants[k].id,
        items: [{ menu_item_id: menus[k].items[0].id, quantity: 1 }],
        delivery_location: { lat: BASE.lat + (Math.random() - 0.5) * 0.02, lng: BASE.lng + (Math.random() - 0.5) * 0.02 }
      },
      { "Idempotency-Key": randomUUID() }
    );
    const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: order.id, amount: order.total } });
    const t = Math.floor(Date.now() / 1000);
    const v1 = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
    await call("/api/payments/webhook", undefined, raw, { "X-Signature": `t=${t},v1=${v1}` });
    for (const status of ["ACCEPTED", "READY"]) {
      await call(`/api/orders/${order.id}/status`, actors.restaurants[k].token, { status });
    }
    await sleep(300);
  }

  while (delivered < ORDERS && Date.now() - started < 240_000) await sleep(2000);
  running = false;
  await Promise.all(riderLoops);
  console.log({ orders: ORDERS, assigned: owners.size, delivered, duplicateAssignments: duplicates, riderErrors: failures });
  if (duplicates > 0 || owners.size < ORDERS) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
