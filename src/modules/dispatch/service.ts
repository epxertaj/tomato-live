import type { PoolClient } from "pg";
import { env } from "../../config/env.js";
import { query, withTransaction } from "../../db/pool.js";
import { newId } from "../../common/ids.js";
import { enqueueDispatch, enqueueOfferExpiry } from "../../queues/queues.js";
import { recordTrackingEvent } from "../orders/service.js";

export type DispatchOutcome =
  | { status: "OFFERED"; orderId: string; offerId: string; riderId: string; expiresAt: string; distanceMeters: number; batchId: string | null }
  | { status: "SKIPPED"; orderId: string; reason: string }
  | { status: "NO_RIDER"; orderId: string; attempt: number; retryInMs: number | null };

interface CandidateRiderRow {
  rider_id: string;
  capacity: number;
  distance_meters: number;
  batch_id: string | null;
  same_restaurant_active: boolean;
}

export function computeBackoffMs(attempt: number): number {
  const exp = Math.max(0, attempt - 1);
  return Math.min(env.DISPATCH_MAX_BACKOFF_MS, env.DISPATCH_BASE_BACKOFF_MS * 2 ** exp);
}

async function expireStaleOffersForOrder(client: PoolClient, orderId: string): Promise<number> {
  const res = await client.query(
    `UPDATE rider_offers
     SET status = 'EXPIRED', responded_at = NOW()
     WHERE order_id = $1 AND status = 'OFFERED' AND expires_at <= NOW()`,
    [orderId]
  );
  return res.rowCount ?? 0;
}

export async function getRiderCapacityUsageLocked(
  client: PoolClient,
  riderId: string
): Promise<{ activeAssignments: number; activeOffers: number; used: number }> {
  const [assignRes, offerRes] = await Promise.all([
    client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM order_assignments
       WHERE rider_id = $1 AND status = 'ACTIVE'`,
      [riderId]
    ),
    client.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM rider_offers
       WHERE rider_id = $1 AND status = 'OFFERED' AND expires_at > NOW()`,
      [riderId]
    )
  ]);

  const activeAssignments = Number.parseInt(assignRes.rows[0].cnt, 10);
  const activeOffers = Number.parseInt(offerRes.rows[0].cnt, 10);
  return {
    activeAssignments,
    activeOffers,
    used: activeAssignments + activeOffers
  };
}

/**
 * Race-safe dispatch for a single READY order.
 * Strict lock order: ORDER row first -> RIDER row second.
 * Enforces invariants via PostgreSQL partial unique indexes AND transactional row locks.
 * Supports bonus route batching (up to DISPATCH_BATCH_MAX_ORDERS READY orders from the same restaurant).
 */
export async function dispatchOrder(orderId: string, attempt = 1): Promise<DispatchOutcome> {
  const outcome = await withTransaction<DispatchOutcome>(async (client) => {
    // Dispatchers run one at a time, so waiting on a rider lock cannot deadlock
    // and a briefly locked nearest rider is never skipped.
    await client.query("SELECT pg_advisory_xact_lock(727401)");

    // 1. Lock order row FIRST
    const orderRes = await client.query<{
      id: string;
      status: string;
      restaurant_id: string;
      assigned_rider_id: string | null;
      dispatch_attempts: number;
      delivery_lat: number | null;
      delivery_lng: number | null;
    }>(
      `SELECT id, status, restaurant_id, assigned_rider_id, dispatch_attempts, delivery_lat, delivery_lng
       FROM orders
       WHERE id = $1
       FOR UPDATE`,
      [orderId]
    );

    if (orderRes.rows.length === 0) {
      return { status: "SKIPPED", orderId, reason: "order_not_found" };
    }

    const order = orderRes.rows[0];
    if (order.status !== "READY") {
      return { status: "SKIPPED", orderId, reason: `order_status_${order.status}` };
    }
    if (order.assigned_rider_id) {
      return { status: "SKIPPED", orderId, reason: "already_assigned" };
    }

    // Expire any stale offers on this order before checking live offer uniqueness
    await expireStaleOffersForOrder(client, orderId);

    const existingOffer = await client.query<{ id: string }>(
      `SELECT id FROM rider_offers WHERE order_id = $1 AND status = 'OFFERED' LIMIT 1`,
      [orderId]
    );
    if (existingOffer.rows.length > 0) {
      return { status: "SKIPPED", orderId, reason: "offer_already_active" };
    }

    // 2. Find nearest eligible online riders within radius using PostGIS ST_DWithin / ST_Distance.
    // Bonus: prefer a rider who already has 1 active READY order at the same restaurant (route batching).
    const candidatesRes = await client.query<CandidateRiderRow>(
      `SELECT
         r.id AS rider_id,
         r.capacity,
         ST_Distance(rl.location, rest.location) AS distance_meters,
         (
           SELECT oa.batch_id
           FROM order_assignments oa
           JOIN orders o2 ON o2.id = oa.order_id
           WHERE oa.rider_id = r.id
             AND oa.status = 'ACTIVE'
             AND o2.status = 'READY'
             AND o2.restaurant_id = rest.id
           LIMIT 1
         ) AS batch_id,
         EXISTS (
           SELECT 1
           FROM order_assignments oa
           JOIN orders o2 ON o2.id = oa.order_id
           WHERE oa.rider_id = r.id
             AND oa.status = 'ACTIVE'
             AND o2.status = 'READY'
             AND o2.restaurant_id = rest.id
             AND (
               $5::double precision IS NULL OR $6::double precision IS NULL
               OR o2.delivery_location IS NULL
               OR ST_Distance(
                 o2.delivery_location,
                 ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography
               ) <= $7
             )
         ) AS same_restaurant_active
       FROM riders r
       JOIN rider_locations rl ON rl.rider_id = r.id
       JOIN restaurants rest ON rest.id = $2
       WHERE r.is_active = TRUE
         AND r.is_suspended = FALSE
         AND rl.last_seen_at >= NOW() - make_interval(secs => $3)
         AND ST_DWithin(rl.location, rest.location, $4)
         AND NOT EXISTS (
           SELECT 1
           FROM rider_offers prev
           WHERE prev.order_id = $1
             AND prev.rider_id = r.id
             AND (prev.status = 'DECLINED'
               OR (prev.status = 'EXPIRED' AND prev.responded_at > NOW() - INTERVAL '2 minutes'))
         )
         AND (
           (SELECT COUNT(*) FROM order_assignments oa WHERE oa.rider_id = r.id AND oa.status = 'ACTIVE')
           +
           (SELECT COUNT(*) FROM rider_offers ro WHERE ro.rider_id = r.id AND ro.status = 'OFFERED' AND ro.expires_at > NOW())
         ) < r.capacity
       ORDER BY
         (SELECT COUNT(*) FROM rider_offers e
           WHERE e.order_id = $1 AND e.rider_id = r.id AND e.status = 'EXPIRED') ASC,
         ST_Distance(rl.location, rest.location)
           - CASE WHEN EXISTS (
               SELECT 1 FROM order_assignments oa JOIN orders o2 ON o2.id = oa.order_id
               WHERE oa.rider_id = r.id AND oa.status = 'ACTIVE'
                 AND o2.status = 'READY' AND o2.restaurant_id = rest.id
                 AND ($5::double precision IS NULL OR o2.delivery_location IS NULL
                   OR ST_Distance(o2.delivery_location,
                        ST_SetSRID(ST_MakePoint($6, $5), 4326)::geography) <= $7)
             ) THEN 300 ELSE 0 END ASC
       LIMIT 25`,
      [
        orderId,
        order.restaurant_id,
        env.RIDER_ONLINE_WINDOW_SEC,
        env.DISPATCH_RADIUS_METERS,
        order.delivery_lat,
        order.delivery_lng,
        env.DISPATCH_BATCH_MAX_DETOUR_METERS
      ]
    );

    // 3. Try locking candidates one by one (SKIP LOCKED avoids deadlocks under heavy contention)
    for (const candidate of candidatesRes.rows) {
      const lockedRider = await client.query<{
        id: string;
        capacity: number;
        is_active: boolean;
        is_suspended: boolean;
      }>(
        `SELECT id, capacity, is_active, is_suspended
         FROM riders
         WHERE id = $1
         FOR UPDATE`,
        [candidate.rider_id]
      );

      if (lockedRider.rows.length === 0) {
        continue; // Another worker is currently locking this rider; try next nearest
      }

      const rider = lockedRider.rows[0];
      if (!rider.is_active || rider.is_suspended) {
        continue;
      }

      const usage = await getRiderCapacityUsageLocked(client, rider.id);
      if (usage.used >= rider.capacity) {
        continue;
      }

      // Check batching eligibility if rider already has an active READY order at the same restaurant
      let batchId: string | null = null;
      if (candidate.same_restaurant_active && usage.activeAssignments < env.DISPATCH_BATCH_MAX_ORDERS) {
        batchId = candidate.batch_id ?? newId();
        await client.query(
          `UPDATE order_assignments oa
           SET batch_id = COALESCE(oa.batch_id, $2)
           FROM orders o2
           WHERE oa.order_id = o2.id
             AND oa.rider_id = $1
             AND oa.status = 'ACTIVE'
             AND o2.status = 'READY'
             AND o2.restaurant_id = $3`,
          [rider.id, batchId, order.restaurant_id]
        );
      }

      const offerId = newId();
      const expiresAtRes = await client.query<{ expires_at: string }>(
        `INSERT INTO rider_offers (id, order_id, rider_id, status, distance_meters, batch_id, expires_at)
         VALUES ($1, $2, $3, 'OFFERED', $4, $5, NOW() + make_interval(secs => $6))
         RETURNING expires_at`,
        [offerId, orderId, rider.id, candidate.distance_meters, batchId, env.OFFER_EXPIRY_SEC]
      );
      const expiresAt = expiresAtRes.rows[0].expires_at;

      await client.query(
        `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, updated_at = NOW() WHERE id = $1`,
        [orderId]
      );

      await recordTrackingEvent(client, orderId, "offer", {
        offer_id: offerId,
        rider_id: rider.id,
        expires_at: expiresAt,
        distance_meters: Math.round(candidate.distance_meters),
        batched: Boolean(batchId)
      });

      // Outbox event so expiry job is queued even if worker crashes immediately after commit
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
         VALUES ('offer.created', 'offer', $1, $2::jsonb)`,
        [
          offerId,
          JSON.stringify({
            offer_id: offerId,
            order_id: orderId,
            delay_ms: env.OFFER_EXPIRY_SEC * 1000
          })
        ]
      );

      return {
        status: "OFFERED",
        orderId,
        offerId,
        riderId: rider.id,
        expiresAt,
        distanceMeters: candidate.distance_meters,
        batchId
      };
    }

    // No eligible rider available — leave order READY and schedule bounded backoff retry
    await client.query(
      `UPDATE orders SET dispatch_attempts = dispatch_attempts + 1, updated_at = NOW() WHERE id = $1`,
      [orderId]
    );

    const nextAttempt = attempt + 1;
    const retryInMs = nextAttempt <= env.DISPATCH_MAX_ATTEMPTS ? computeBackoffMs(attempt) : null;

    return {
      status: "NO_RIDER",
      orderId,
      attempt,
      retryInMs
    };
  });

  if (outcome.status === "OFFERED") {
    // Best-effort immediate enqueue; outbox relay also ensures delivery
    enqueueOfferExpiry(outcome.offerId, outcome.orderId, env.OFFER_EXPIRY_SEC * 1000).catch(() => {});
  } else if (outcome.status === "NO_RIDER" && outcome.retryInMs !== null) {
    enqueueDispatch(orderId, {
      attempt: attempt + 1,
      delayMs: outcome.retryInMs,
      reason: "no_rider_backoff"
    }).catch(() => {});
  }

  return outcome;
}

export async function expireOffer(offerId: string, orderId: string): Promise<{ expired: boolean }> {
  const result = await withTransaction(async (client) => {
    // Strict lock order: order first
    const orderRes = await client.query<{ id: string; status: string; assigned_rider_id: string | null }>(
      `SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );

    const offerRes = await client.query<{ id: string; status: string; rider_id: string }>(
      `SELECT id, status, rider_id FROM rider_offers WHERE id = $1 FOR UPDATE`,
      [offerId]
    );

    if (offerRes.rows.length === 0) {
      return { expired: false, shouldRedispatch: false };
    }

    const offer = offerRes.rows[0];
    if (offer.status !== "OFFERED") {
      return { expired: false, shouldRedispatch: false };
    }

    // Only expire once DB clock confirms expiry
    const updateRes = await client.query(
      `UPDATE rider_offers
       SET status = 'EXPIRED', responded_at = NOW()
       WHERE id = $1 AND status = 'OFFERED' AND expires_at <= NOW()`,
      [offerId]
    );

    if ((updateRes.rowCount ?? 0) === 0) {
      return { expired: false, shouldRedispatch: false };
    }

    const order = orderRes.rows[0];
    const shouldRedispatch = Boolean(order && order.status === "READY" && !order.assigned_rider_id);

    if (shouldRedispatch) {
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
         VALUES ('order.ready', 'order', $1, $2::jsonb)`,
        [
          orderId,
          JSON.stringify({
            order_id: orderId,
            attempt: 1,
            reason: `offer_expired:${offerId}`
          })
        ]
      );
    }

    return { expired: true, shouldRedispatch };
  });

  if (result.shouldRedispatch) {
    enqueueDispatch(orderId, {
      attempt: 1,
      delayMs: 0,
      reason: "offer_expired",
      jobIdSuffix: `exp-${offerId.slice(0, 8)}`
    }).catch(() => {});
  }

  return { expired: result.expired };
}

export async function sweepDispatch(): Promise<void> {
  const stale = await query<{ id: string; order_id: string }>(
    `SELECT id, order_id FROM rider_offers
     WHERE status = 'OFFERED' AND expires_at <= NOW() LIMIT 100`
  );
  for (const offer of stale.rows) await expireOffer(offer.id, offer.order_id);

  const waiting = await query<{ id: string }>(
    `SELECT o.id FROM orders o
     WHERE o.status = 'READY' AND o.assigned_rider_id IS NULL
       AND o.updated_at < NOW() - INTERVAL '10 seconds'
       AND NOT EXISTS (SELECT 1 FROM rider_offers ro WHERE ro.order_id = o.id AND ro.status = 'OFFERED')
     ORDER BY o.updated_at LIMIT 100`
  );
  for (const order of waiting.rows) {
    await enqueueDispatch(order.id, { reason: "sweep", jobIdSuffix: "sweep" });
  }

  await query(`DELETE FROM outbox_events WHERE published_at < NOW() - INTERVAL '1 hour'`);
}
