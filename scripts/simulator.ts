// Simulates orders and moving riders through the public API.
// Needs EVAL_ACTORS_ENABLED=true on the server.
import { createHmac, randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

function positiveInt(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

const API = process.env.API_URL ?? "http://localhost:3000";
const SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const RIDERS = positiveInt("SIM_RIDERS", 100);
const ORDERS = positiveInt("SIM_ORDERS", 200);
const WORKERS = Math.min(positiveInt("SIM_WORKERS", 8), ORDERS);
const DURATION_MS = positiveInt("SIM_DURATION_SEC", 120) * 1000;
const REQUEST_MS = positiveInt("SIM_REQUEST_TIMEOUT_MS", 15000);
const BASE = { lat: 12.9716, lng: 77.6412 };
const controller = new AbortController();

async function pause(ms: number): Promise<void> {
  try {
    await wait(ms, undefined, { signal: controller.signal });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
  }
}

async function call<T>(path: string, token?: string, body?: unknown, headers: Record<string, string> = {}, method?: string): Promise<T> {
  const raw = typeof body === "string" ? body : body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(API + path, {
    method: method ?? (raw === undefined ? "GET" : "POST"),
    headers: {
      ...(raw !== undefined && { "Content-Type": "application/json" }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...headers
    },
    body: raw,
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(REQUEST_MS)])
  });
  if (!res.ok) throw new Error(`${path} HTTP ${res.status}`);
  return (await res.json()) as T;
}

type Actor = { id: string; token: string };

async function main() {
  const started = Date.now();
  const createdIds = new Set<string>();
  const ignoredForeignOffers = new Set<string>();
  const owners = new Map<string, string>();
  let created = 0;
  let ready = 0;
  let delivered = 0;
  let duplicates = 0;
  let riderErrors = 0;
  let orderErrors = 0;
  let setupError = false;
  let timedOut = false;
  let running = true;
  let nextOrder = 0;
  let riderLoops: Promise<void>[] = [];

  const deadline = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, DURATION_MS);
  const progress = setInterval(() => {
    console.log({
      elapsedSeconds: Math.round((Date.now() - started) / 1000),
      created, ready, assigned: owners.size, delivered, orderErrors, riderErrors
    });
  }, 10000);

  try {
    console.log(`Starting ${ORDERS} orders, ${RIDERS} riders, ${WORKERS} order workers; limit ${DURATION_MS / 1000}s.`);
    const actors = await call<{ riders: Actor[]; restaurants: Actor[]; customers: Actor[] }>("/api/eval/actors", undefined, {
      riders: RIDERS, restaurants: 5, customers: 40, near: BASE, rider_capacity: 2
    });
    if (!actors.riders.length || !actors.restaurants.length || !actors.customers.length) {
      throw new Error("The server returned an empty actor list.");
    }
    const menus = await Promise.all(
      actors.restaurants.map((r) => call<{ items: { id: string }[] }>(`/api/restaurants/${r.id}/menu`))
    );
    if (menus.some((menu) => !menu.items.length)) throw new Error("A restaurant has no menu items.");

    riderLoops = actors.riders.map(async (rider, i) => {
      let lat = BASE.lat + ((i % 10) - 5) * 0.0012;
      let lng = BASE.lng + (Math.floor(i / 10) - 5) * 0.0012;
      const carrying: { id: string; pickedUp: boolean }[] = [];
      await pause((i * 5000) / actors.riders.length);
      while (running && !controller.signal.aborted) {
        try {
          lat += (Math.random() - 0.5) * 0.0004;
          lng += (Math.random() - 0.5) * 0.0004;
          await call(`/api/riders/${rider.id}/location`, rider.token, { lat, lng, speed: 6 });
          const next = carrying[0];
          if (next) {
            if (!next.pickedUp) {
              await call(`/api/orders/${next.id}/status`, rider.token, { status: "PICKED_UP" });
              next.pickedUp = true;
            }
            await call(`/api/orders/${next.id}/status`, rider.token, { status: "DELIVERED" });
            carrying.shift();
            delivered++;
          }
          const { offers } = await call<{ offers: { offer_id: string; order_id: string }[] }>(`/api/riders/${rider.id}/offers`, rider.token);
          for (const offer of offers) {
            if (!createdIds.has(offer.order_id)) {
              ignoredForeignOffers.add(offer.order_id);
              continue;
            }
            await call(`/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, rider.token, undefined, {}, "POST");
            if (owners.has(offer.order_id)) duplicates++;
            owners.set(offer.order_id, rider.id);
            carrying.push({ id: offer.order_id, pickedUp: false });
          }
        } catch (error) {
          if (!running || controller.signal.aborted) break;
          riderErrors++;
          if (riderErrors <= 5) console.error("Rider request failed:", String(error));
        }
        await pause(5000);
      }
    });

    async function orderWorker() {
      while (!controller.signal.aborted) {
        const i = nextOrder++;
        if (i >= ORDERS) return;
        try {
          const customer = actors.customers[i % actors.customers.length];
          const k = i % actors.restaurants.length;
          const order = await call<{ id: string; total: number }>("/api/orders", customer.token, {
            restaurant_id: actors.restaurants[k].id,
            items: [{ menu_item_id: menus[k].items[0].id, quantity: 1 }],
            delivery_location: { lat: BASE.lat + (Math.random() - 0.5) * 0.02, lng: BASE.lng + (Math.random() - 0.5) * 0.02 }
          }, { "Idempotency-Key": randomUUID() });
          createdIds.add(order.id);
          created++;
          const raw = JSON.stringify({ id: `evt_${randomUUID()}`, type: "payment.succeeded", data: { order_id: order.id, amount: order.total } });
          const t = Math.floor(Date.now() / 1000);
          const v1 = createHmac("sha256", SECRET).update(`${t}.${raw}`).digest("hex");
          await call("/api/payments/webhook", undefined, raw, { "X-Signature": `t=${t},v1=${v1}` });
          for (const status of ["ACCEPTED", "READY"]) {
            await call(`/api/orders/${order.id}/status`, actors.restaurants[k].token, { status });
          }
          ready++;
        } catch (error) {
          if (controller.signal.aborted) return;
          orderErrors++;
          if (orderErrors <= 5) console.error("Order workflow failed:", String(error));
        }
      }
    }
    await Promise.all(Array.from({ length: WORKERS }, () => orderWorker()));
    while (!controller.signal.aborted && delivered < ready) await pause(1000);
  } catch (error) {
    if (!controller.signal.aborted) {
      setupError = true;
      console.error("Simulation failed:", String(error));
    }
  } finally {
    running = false;
    controller.abort();
    clearTimeout(deadline);
    clearInterval(progress);
    await Promise.all(riderLoops);
    console.log({
      orders: ORDERS, created, ready, assigned: owners.size, delivered,
      duplicateAssignments: duplicates, ignoredForeignOffers: ignoredForeignOffers.size, riderErrors, orderErrors, timedOut,
      elapsedSeconds: Math.round((Date.now() - started) / 1000)
    });
    if (setupError || timedOut || duplicates || riderErrors || orderErrors || owners.size !== ORDERS || delivered !== ORDERS) {
      process.exitCode = 1;
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
