import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { query, closePool } from "../../src/db/pool.js";
import { runMigrations } from "../../src/db/migrate.js";
import { closeQueues, enqueueOfferExpiry, offerExpiryQueue } from "../../src/queues/queues.js";
import { dispatchOrder, sweepDispatch } from "../../src/modules/dispatch/service.js";
import { newId } from "../../src/common/ids.js";

describe("Dispatch recovery and capacity", () => {
  const restaurant = newId();
  const customer = newId();
  const rider = newId();
  const lat = -40 + Math.random();

  async function readyOrder(): Promise<string> {
    const id = newId();
    await query(
      `INSERT INTO orders (id, customer_id, restaurant_id, status, payment_status, total_amount)
       VALUES ($1, $2, $3, 'READY', 'SUCCEEDED', 1)`,
      [id, customer, restaurant]
    );
    return id;
  }

  before(async () => {
    await runMigrations();
    const owner = newId();
    const user = newId();
    for (const [id, role] of [[owner, "restaurant"], [customer, "customer"], [user, "rider"]]) {
      await query(`INSERT INTO users (id, role) VALUES ($1, $2)`, [id, role]);
    }
    await query(
      `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, location)
       VALUES ($1, $2, 't', $3, 10, ST_SetSRID(ST_MakePoint(10, $3), 4326)::geography)`,
      [restaurant, owner, lat]
    );
    await query(`INSERT INTO riders (id, user_id, capacity) VALUES ($1, $2, 2)`, [rider, user]);
    await query(
      `INSERT INTO rider_locations (rider_id, location, lat, lng)
       VALUES ($1, ST_SetSRID(ST_MakePoint(10, $2), 4326)::geography, $2, 10)`,
      [rider, lat]
    );
  });

  after(async () => {
    await Promise.allSettled([closeQueues(), closePool()]);
  });

  it("never exceeds capacity under 20 parallel dispatches", async () => {
    const orders = await Promise.all(Array.from({ length: 20 }, readyOrder));
    const outcomes = await Promise.all(orders.map((o) => dispatchOrder(o)));
    assert.equal(outcomes.filter((o) => o.status === "OFFERED").length, 2);
  });

  it("accepts the offer-expiry job id", async () => {
    const id = newId();
    await enqueueOfferExpiry(id, newId(), 60_000);
    const job = await offerExpiryQueue.getJob(`expire-${id}`);
    assert.ok(job);
    await job.remove();
  });

  it("expires stale offers without a queue job", async () => {
    await query(`UPDATE rider_offers SET expires_at = NOW() - INTERVAL '1 second' WHERE rider_id = $1`, [rider]);
    await sweepDispatch();
    const res = await query(`SELECT 1 FROM rider_offers WHERE rider_id = $1 AND status = 'OFFERED' AND expires_at <= NOW()`, [rider]);
    assert.equal(res.rowCount, 0);
  });
});
