import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../../src/app.js";
import { query, closePool, checkDbHealth } from "../../src/db/pool.js";
import { checkRedisHealth, redis } from "../../src/redis/client.js";
import { closeQueues } from "../../src/queues/queues.js";
import { trackingBus } from "../../src/modules/tracking/bus.js";
import { runMigrations } from "../../src/db/migrate.js";
import { runSeed, SEED_IDS } from "../../src/db/seed.js";
import { signAccessToken } from "../../src/common/auth.js";
import { formatWebhookSignatureHeader } from "../../src/modules/payments/webhook.js";
import { dispatchOrder } from "../../src/modules/dispatch/service.js";
import { env } from "../../src/config/env.js";
import { newId } from "../../src/common/ids.js";

/**
 * Full integration & concurrency race tests.
 * Requires running PostgreSQL/PostGIS and Redis (see docker-compose.yml).
 * Skips cleanly when infrastructure is unreachable.
 */
describe("Integration: API, webhooks, idempotency, access control, dispatch races", async () => {
  const dbReady = await checkDbHealth();
  const redisReady = await checkRedisHealth();

  if (!dbReady || !redisReady) {
    it("SKIPPED: Postgres/Redis not running locally", { skip: true }, () => {});
    return;
  }

  let app: Awaited<ReturnType<typeof buildApp>>;
  let customerToken: string;
  let otherCustomerToken: string;
  let restaurantToken: string;
  let riderToken: string;
  let adminToken: string;

  before(async () => {
    await runMigrations();
    await runSeed();
    app = await buildApp();
    await app.ready();

    customerToken = signAccessToken({ sub: SEED_IDS.customerUser, user_id: SEED_IDS.customerUser, role: "customer" });
    otherCustomerToken = signAccessToken({ sub: newId(), user_id: newId(), role: "customer" });
    restaurantToken = signAccessToken({
      sub: SEED_IDS.restaurantOwner,
      user_id: SEED_IDS.restaurantOwner,
      role: "restaurant",
      restaurant_id: SEED_IDS.restaurant
    });
    riderToken = signAccessToken({
      sub: SEED_IDS.rider,
      user_id: SEED_IDS.riderUser,
      role: "rider",
      rider_id: SEED_IDS.rider
    });
    adminToken = signAccessToken({ sub: SEED_IDS.adminUser, user_id: SEED_IDS.adminUser, role: "admin" });
  });

  after(async () => {
    await app?.close();
    await Promise.allSettled([trackingBus.close(), closeQueues(), closePool()]);
    redis.disconnect();
  });

  it("enforces idempotent order creation (replay returns same order, changed payload returns 409)", async () => {
    const key = `idem-${newId()}`;
    const payload = {
      restaurant_id: SEED_IDS.restaurant,
      items: [{ menu_item_id: SEED_IDS.menuMargherita, quantity: 1 }],
      delivery_location: { lat: 12.978, lng: 77.645 }
    };

    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/api/orders",
        headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": key },
        payload
      }),
      app.inject({
        method: "POST",
        url: "/api/orders",
        headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": key },
        payload
      })
    ]);

    assert.ok([200, 201].includes(r1.statusCode));
    assert.ok([200, 201].includes(r2.statusCode));
    const b1 = r1.json();
    const b2 = r2.json();
    assert.equal(b1.id, b2.id);
    assert.equal(b1.total, 39900);

    const conflict = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": key },
      payload: {
        ...payload,
        items: [{ menu_item_id: SEED_IDS.menuMargherita, quantity: 2 }]
      }
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, "IDEMPOTENCY_CONFLICT");
  });

  it("verifies signed payment webhook, rejects tampering, and reports replay as 409", async () => {
    const key = `idem-pay-${newId()}`;
    const orderRes = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": key },
      payload: {
        restaurant_id: SEED_IDS.restaurant,
        items: [{ menu_item_id: SEED_IDS.menuPaneerBowl, quantity: 1 }]
      }
    });
    const order = orderRes.json();

    // Cannot accept before payment
    const prematureAccept = await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurantToken}` },
      payload: { status: "ACCEPTED" }
    });
    assert.equal(prematureAccept.statusCode, 409);

    const webhookBody = JSON.stringify({
      id: `evt_${newId()}`,
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total }
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = formatWebhookSignatureHeader(env.PAYMENT_WEBHOOK_SECRET, ts, webhookBody);

    // Invalid signature rejected
    const badSig = await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": `t=${ts},v1=${"0".repeat(64)}` },
      payload: webhookBody
    });
    assert.equal(badSig.statusCode, 401);

    // Valid webhook succeeds
    const ok = await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": sig },
      payload: webhookBody
    });
    assert.equal(ok.statusCode, 200);

    // Replay returns 409
    const replay = await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: { "content-type": "application/json", "x-signature": sig },
      payload: webhookBody
    });
    assert.equal(replay.statusCode, 409);
  });

  it("enforces access control on GET /api/orders/:id", async () => {
    const orderRes = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `idem-acl-${newId()}` },
      payload: {
        restaurant_id: SEED_IDS.restaurant,
        items: [{ menu_item_id: SEED_IDS.menuMargherita, quantity: 1 }]
      }
    });
    const orderId = orderRes.json().id;

    const denied = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${otherCustomerToken}` }
    });
    assert.equal(denied.statusCode, 403);

    const allowed = await app.inject({
      method: "GET",
      url: `/api/orders/${orderId}`,
      headers: { authorization: `Bearer ${adminToken}` }
    });
    assert.equal(allowed.statusCode, 200);
  });

  it("prevents duplicate offers, duplicate assignments, and capacity overruns under concurrent dispatch/accept", async () => {
    // Isolate this race from previous runs that may occupy the demo rider.
    const ownerUser = newId();
    const riderUser = newId();
    const raceRestaurant = newId();
    const raceMenu = newId();
    const raceRider = newId();
    const lat = -40 + Math.random();
    const lng = 10 + Math.random();
    await query(`INSERT INTO users (id, role) VALUES ($1, 'restaurant'), ($2, 'rider')`, [ownerUser, riderUser]);
    await query(`INSERT INTO restaurants (id, owner_user_id, name, lat, lng, location, is_open)
      VALUES ($1, $2, 'Race test kitchen', $3, $4,
        ST_SetSRID(ST_MakePoint($4::double precision, $3::double precision), 4326)::geography, TRUE)`,
      [raceRestaurant, ownerUser, lat, lng]);
    await query(`INSERT INTO menu_items (id, restaurant_id, name, unit_price, currency, is_available)
      VALUES ($1, $2, 'Race test item', 100, 'INR', TRUE)`, [raceMenu, raceRestaurant]);
    await query(`INSERT INTO riders (id, user_id, capacity, is_active, is_suspended)
      VALUES ($1, $2, 2, TRUE, FALSE)`, [raceRider, riderUser]);
    const raceRestaurantToken = signAccessToken({ sub: ownerUser, user_id: ownerUser, role: "restaurant", restaurant_id: raceRestaurant });
    const raceRiderToken = signAccessToken({ sub: raceRider, user_id: riderUser, role: "rider", rider_id: raceRider });
    // Ensure demo rider is fresh near restaurant
    await app.inject({
      method: "POST",
      url: `/api/riders/${raceRider}/location`,
      headers: { authorization: `Bearer ${raceRiderToken}` },
      payload: { lat, lng, heading: 90, speed: 5 }
    });

    // Create, pay, accept, mark READY
    const createRes = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `idem-race-${newId()}` },
      payload: {
        restaurant_id: raceRestaurant,
        items: [{ menu_item_id: raceMenu, quantity: 1 }],
        delivery_location: { lat: 12.976, lng: 77.646 }
      }
    });
    const order = createRes.json();

    const webhookBody = JSON.stringify({
      id: `evt_race_${newId()}`,
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total }
    });
    const ts = Math.floor(Date.now() / 1000);
    await app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": formatWebhookSignatureHeader(env.PAYMENT_WEBHOOK_SECRET, ts, webhookBody)
      },
      payload: webhookBody
    });

    await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${raceRestaurantToken}` },
      payload: { status: "ACCEPTED" }
    });
    await app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${raceRestaurantToken}` },
      payload: { status: "READY" }
    });

    // Race 5 concurrent dispatch attempts for the same order
    const outcomes = await Promise.all([
      dispatchOrder(order.id, 1),
      dispatchOrder(order.id, 1),
      dispatchOrder(order.id, 1),
      dispatchOrder(order.id, 1),
      dispatchOrder(order.id, 1)
    ]);

    const offered = outcomes.filter((o) => o.status === "OFFERED");
    assert.equal(offered.length, 1, "Expected exactly 1 live offer across concurrent dispatches");

    const offerId = (offered[0] as { offerId: string }).offerId;
    const riderId = (offered[0] as { riderId: string }).riderId;

    // Verify GET /api/riders/:id/offers returns exact shape
    const offersRes = await app.inject({
      method: "GET",
      url: `/api/riders/${riderId}/offers`,
      headers: { authorization: `Bearer ${raceRiderToken}` }
    });
    assert.equal(offersRes.statusCode, 200);
    const offersBody = offersRes.json();
    assert.deepEqual(Object.keys(offersBody), ["offers"]);

    // Race 3 concurrent accept calls for the same offer
    const accepts = await Promise.all([
      app.inject({
        method: "POST",
        url: `/api/riders/${riderId}/offers/${offerId}/accept`,
        headers: { authorization: `Bearer ${raceRiderToken}` }
      }),
      app.inject({
        method: "POST",
        url: `/api/riders/${riderId}/offers/${offerId}/accept`,
        headers: { authorization: `Bearer ${raceRiderToken}` }
      }),
      app.inject({
        method: "POST",
        url: `/api/riders/${riderId}/offers/${offerId}/accept`,
        headers: { authorization: `Bearer ${raceRiderToken}` }
      })
    ]);

    const successes = accepts.filter((r) => r.statusCode === 200);
    assert.equal(successes.length, 1, "Expected exactly 1 successful accept");

    const activeAssignments = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM order_assignments WHERE order_id = $1 AND status = 'ACTIVE'`,
      [order.id]
    );
    assert.equal(Number(activeAssignments.rows[0].cnt), 1);
  });

  it("rejects late acceptance after offer expiry", async () => {
    const createRes = await app.inject({
      method: "POST",
      url: "/api/orders",
      headers: { authorization: `Bearer ${customerToken}`, "idempotency-key": `idem-exp-${newId()}` },
      payload: {
        restaurant_id: SEED_IDS.restaurant,
        items: [{ menu_item_id: SEED_IDS.menuPaneerBowl, quantity: 1 }]
      }
    });
    const order = createRes.json();
    await query(`UPDATE orders SET payment_status = 'SUCCEEDED', status = 'READY', ready_at = NOW() WHERE id = $1`, [order.id]);

    const offerId = newId();
    await query(
      `INSERT INTO rider_offers (id, order_id, rider_id, status, expires_at)
       VALUES ($1, $2, $3, 'OFFERED', NOW() - INTERVAL '10 seconds')`,
      [offerId, order.id, SEED_IDS.rider]
    );

    const lateRes = await app.inject({
      method: "POST",
      url: `/api/riders/${SEED_IDS.rider}/offers/${offerId}/accept`,
      headers: { authorization: `Bearer ${riderToken}` }
    });
    assert.equal(lateRes.statusCode, 409);
    assert.equal(lateRes.json().error.code, "OFFER_EXPIRED");
  });
});
