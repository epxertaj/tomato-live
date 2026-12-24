import { env } from "../../config/env.js";
import { query, withTransaction } from "../../db/pool.js";
import type { AuthUser } from "../../common/auth.js";
import { AppError } from "../../common/errors.js";
import { newId } from "../../common/ids.js";
import { defaultEtaEstimator } from "../../common/geo.js";
import { enqueueDispatch } from "../../queues/queues.js";
import { trackingBus, type TrackingEventMessage } from "../tracking/bus.js";
import { recordTrackingEvent } from "../orders/service.js";
import { getRiderCapacityUsageLocked } from "../dispatch/service.js";

export interface LocationPingInput {
  lat: number;
  lng: number;
  heading?: number;
  speed?: number;
}

export function assertRiderAccess(riderId: string, user: AuthUser): void {
  if (user.role === "admin") return;
  if (user.role === "rider" && (user.rider_id === riderId || user.sub === riderId)) return;
  throw new AppError(403, "FORBIDDEN", "Riders may only access or update their own resource");
}

/**
 * Atomic single-row UPSERT for rider latest location (bounded writes).
 * Also emits live location + ETA tracking events for any active orders assigned to this rider,
 * and triggers a dispatch retry if there are waiting READY unassigned orders nearby.
 */
export async function upsertRiderLocation(riderId: string, input: LocationPingInput, user: AuthUser) {
  assertRiderAccess(riderId, user);

  const result = await withTransaction(async (client) => {
    const riderCheck = await client.query<{ id: string }>(
      "SELECT id FROM riders WHERE id = $1",
      [riderId]
    );
    if (riderCheck.rows.length === 0) {
      throw new AppError(404, "RIDER_NOT_FOUND", "Rider not found");
    }

    const upserted = await client.query<{
      rider_id: string;
      lat: number;
      lng: number;
      heading: number | null;
      speed: number | null;
      last_seen_at: string;
    }>(
      `INSERT INTO rider_locations (rider_id, location, lat, lng, heading, speed, last_seen_at)
       VALUES (
         $1,
         ST_SetSRID(ST_MakePoint($3, $2), 4326)::geography,
         $2, $3, $4, $5, NOW()
       )
       ON CONFLICT (rider_id) DO UPDATE SET
         location = EXCLUDED.location,
         lat = EXCLUDED.lat,
         lng = EXCLUDED.lng,
         heading = COALESCE(EXCLUDED.heading, rider_locations.heading),
         speed = COALESCE(EXCLUDED.speed, rider_locations.speed),
         last_seen_at = NOW()
       RETURNING rider_id, lat, lng, heading, speed, last_seen_at`,
      [riderId, input.lat, input.lng, input.heading ?? null, input.speed ?? null]
    );

    const loc = upserted.rows[0];

    // Update live tracking stream for any active orders assigned to this rider
    const activeOrders = await client.query<{
      id: string;
      status: string;
      restaurant_lat: number;
      restaurant_lng: number;
      delivery_lat: number | null;
      delivery_lng: number | null;
    }>(
      `SELECT o.id, o.status, r.lat AS restaurant_lat, r.lng AS restaurant_lng,
              o.delivery_lat, o.delivery_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.assigned_rider_id = $1 AND o.status IN ('READY', 'PICKED_UP')`,
      [riderId]
    );

    const live: TrackingEventMessage[] = [];
    for (const order of activeOrders.rows) {
      const etaSeconds = defaultEtaEstimator.estimateSeconds({
        orderStatus: order.status,
        riderLocation: { lat: loc.lat, lng: loc.lng },
        restaurantLocation: { lat: order.restaurant_lat, lng: order.restaurant_lng },
        deliveryLocation:
          order.delivery_lat !== null && order.delivery_lng !== null
            ? { lat: order.delivery_lat, lng: order.delivery_lng }
            : null
      });

      // Published after commit and never stored: ping volume must not grow the database.
      live.push({ event_id: "", order_id: order.id, event_type: "location", timestamp: new Date().toISOString(), data: {
        rider_id: riderId,
        lat: loc.lat,
        lng: loc.lng,
        heading: loc.heading,
        speed: loc.speed,
        last_seen_at: loc.last_seen_at,
        eta_seconds: etaSeconds
      } });
    }

    // Check for waiting READY unassigned orders nearby so a fresh ping can trigger retry
    const waitingOrders = await client.query<{ id: string }>(
      `SELECT o.id
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.status = 'READY'
         AND o.assigned_rider_id IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM rider_offers ro
           WHERE ro.order_id = o.id AND ro.status = 'OFFERED' AND ro.expires_at > NOW()
         )
         AND ST_DWithin(
           r.location,
           ST_SetSRID(ST_MakePoint($2, $1), 4326)::geography,
           $3
         )
       ORDER BY o.ready_at ASC NULLS LAST
       LIMIT 3`,
      [loc.lat, loc.lng, env.DISPATCH_RADIUS_METERS]
    );

    return {
      location: loc,
      live,
      waitingOrderIds: waitingOrders.rows.map((w) => w.id)
    };
  });

  for (const msg of result.live) {
    trackingBus.publish(msg).catch(() => {});
  }

  // Best-effort async dispatch trigger outside transaction
  const bucket = Math.floor(Date.now() / 5000);
  for (const orderId of result.waitingOrderIds) {
    enqueueDispatch(orderId, {
      attempt: 1,
      delayMs: 0,
      reason: "rider_ping_retry",
      jobIdSuffix: `ping-${bucket}`
    }).catch(() => {});
  }

  return result.location;
}

/**
 * Returns EXACTLY {"offers":[{"offer_id":"...","order_id":"..."}]} per required API contract.
 */
export async function listActiveOffersForRider(
  riderId: string,
  user: AuthUser
): Promise<{ offers: Array<{ offer_id: string; order_id: string }> }> {
  assertRiderAccess(riderId, user);

  const res = await query<{ offer_id: string; order_id: string }>(
    `SELECT id AS offer_id, order_id
     FROM rider_offers
     WHERE rider_id = $1
       AND status = 'OFFERED'
       AND expires_at > NOW()
     ORDER BY created_at ASC`,
    [riderId]
  );

  return {
    offers: res.rows.map((r) => ({
      offer_id: r.offer_id,
      order_id: r.order_id
    }))
  };
}

type AcceptResult =
  | { ok: true; data: { assignment_id: string; order_id: string; rider_id: string; offer_id: string; status: string; batch_id: string | null } }
  | { ok: false; statusCode: number; code: string; message: string; redispatchOrderId?: string };

/**
 * Atomically converts an unexpired offer reservation into an active order assignment.
 * Strict lock order: ORDER row first -> RIDER row second -> OFFER row third.
 * Late acceptance commits EXPIRED status, triggers redispatch, and returns 409 CONFLICT.
 */
export async function acceptOffer(riderId: string, offerId: string, user: AuthUser) {
  assertRiderAccess(riderId, user);

  const result = await withTransaction<AcceptResult>(async (client) => {
    // Look up order_id first so we can lock ORDER before RIDER (prevents deadlocks)
    const offerLookup = await client.query<{ order_id: string; rider_id: string }>(
      `SELECT order_id, rider_id FROM rider_offers WHERE id = $1`,
      [offerId]
    );
    if (offerLookup.rows.length === 0) {
      return { ok: false, statusCode: 404, code: "OFFER_NOT_FOUND", message: "Offer not found" };
    }
    if (offerLookup.rows[0].rider_id !== riderId) {
      return { ok: false, statusCode: 403, code: "FORBIDDEN", message: "Offer does not belong to this rider" };
    }

    const orderId = offerLookup.rows[0].order_id;

    // 1. Lock ORDER row first
    const orderRes = await client.query<{
      id: string;
      status: string;
      assigned_rider_id: string | null;
      restaurant_lat: number;
      restaurant_lng: number;
      delivery_lat: number | null;
      delivery_lng: number | null;
    }>(
      `SELECT o.id, o.status, o.assigned_rider_id,
              r.lat AS restaurant_lat, r.lng AS restaurant_lng,
              o.delivery_lat, o.delivery_lng
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );

    if (orderRes.rows.length === 0) {
      return { ok: false, statusCode: 404, code: "ORDER_NOT_FOUND", message: "Order not found" };
    }
    const order = orderRes.rows[0];

    // 2. Lock RIDER row second
    const riderRes = await client.query<{
      id: string;
      capacity: number;
      is_active: boolean;
      is_suspended: boolean;
    }>(
      `SELECT id, capacity, is_active, is_suspended
       FROM riders
       WHERE id = $1
       FOR UPDATE`,
      [riderId]
    );

    if (riderRes.rows.length === 0) {
      return { ok: false, statusCode: 404, code: "RIDER_NOT_FOUND", message: "Rider not found" };
    }
    const rider = riderRes.rows[0];

    // 3. Lock OFFER row third
    const offerRes = await client.query<{
      id: string;
      status: string;
      batch_id: string | null;
      is_expired: boolean;
    }>(
      `SELECT id, status, batch_id, (expires_at <= NOW()) AS is_expired
       FROM rider_offers
       WHERE id = $1
       FOR UPDATE`,
      [offerId]
    );
    const offer = offerRes.rows[0];

    if (offer.status === "EXPIRED") {
      return { ok: false, statusCode: 409, code: "OFFER_EXPIRED", message: "Offer has already expired" };
    }
    if (offer.status !== "OFFERED") {
      return {
        ok: false,
        statusCode: 409,
        code: "OFFER_NOT_ACTIVE",
        message: `Offer cannot be accepted in status ${offer.status}`
      };
    }

    if (offer.is_expired) {
      await client.query(
        `UPDATE rider_offers SET status = 'EXPIRED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      if (order.status === "READY" && !order.assigned_rider_id) {
        await client.query(
          `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
           VALUES ('order.ready', 'order', $1, $2::jsonb)`,
          [orderId, JSON.stringify({ order_id: orderId, attempt: 1, reason: "late_accept_expired" })]
        );
      }
      return {
        ok: false,
        statusCode: 409,
        code: "OFFER_EXPIRED",
        message: "Offer expired before acceptance",
        redispatchOrderId: order.status === "READY" && !order.assigned_rider_id ? orderId : undefined
      };
    }

    if (order.status !== "READY" || order.assigned_rider_id) {
      await client.query(
        `UPDATE rider_offers SET status = 'CANCELLED', responded_at = NOW() WHERE id = $1`,
        [offerId]
      );
      return {
        ok: false,
        statusCode: 409,
        code: "ORDER_NOT_AVAILABLE",
        message: "Order is no longer available for assignment"
      };
    }

    if (!rider.is_active || rider.is_suspended) {
      return {
        ok: false,
        statusCode: 409,
        code: "RIDER_INELIGIBLE",
        message: "Rider is inactive or suspended"
      };
    }

    // Re-check capacity strictly (this offer already reserves 1 slot, so activeAssignments + otherOffers must be < capacity)
    const usage = await getRiderCapacityUsageLocked(client, riderId);
    if (usage.used > rider.capacity) {
      return {
        ok: false,
        statusCode: 409,
        code: "CAPACITY_EXCEEDED",
        message: "Rider capacity limit would be exceeded"
      };
    }

    // Atomically convert offer reservation -> ACTIVE assignment
    await client.query(
      `UPDATE rider_offers SET status = 'ACCEPTED', responded_at = NOW() WHERE id = $1`,
      [offerId]
    );

    const assignmentId = newId();
    await client.query(
      `INSERT INTO order_assignments (id, order_id, rider_id, offer_id, batch_id, status)
       VALUES ($1, $2, $3, $4, $5, 'ACTIVE')`,
      [assignmentId, orderId, riderId, offerId, offer.batch_id]
    );

    await client.query(
      `UPDATE orders
       SET assigned_rider_id = $2,
           batch_id = COALESCE($3, batch_id),
           updated_at = NOW()
       WHERE id = $1`,
      [orderId, riderId, offer.batch_id]
    );

    // Fetch rider location to emit immediate ETA in tracking stream
    const locRes = await client.query<{ lat: number; lng: number; last_seen_at: string }>(
      `SELECT lat, lng, last_seen_at FROM rider_locations WHERE rider_id = $1`,
      [riderId]
    );
    const loc = locRes.rows[0] ?? null;
    const etaSeconds = defaultEtaEstimator.estimateSeconds({
      orderStatus: order.status,
      riderLocation: loc ? { lat: loc.lat, lng: loc.lng } : null,
      restaurantLocation: { lat: order.restaurant_lat, lng: order.restaurant_lng },
      deliveryLocation:
        order.delivery_lat !== null && order.delivery_lng !== null
          ? { lat: order.delivery_lat, lng: order.delivery_lng }
          : null
    });

    await recordTrackingEvent(client, orderId, "assigned", {
      assignment_id: assignmentId,
      rider_id: riderId,
      batch_id: offer.batch_id,
      rider_location: loc,
      eta_seconds: etaSeconds
    });

    return {
      ok: true,
      data: {
        assignment_id: assignmentId,
        order_id: orderId,
        rider_id: riderId,
        offer_id: offerId,
        status: "ACTIVE",
        batch_id: offer.batch_id
      }
    };
  });

  if (!result.ok) {
    if (result.redispatchOrderId) {
      enqueueDispatch(result.redispatchOrderId, {
        attempt: 1,
        delayMs: 0,
        reason: "offer_expired",
        jobIdSuffix: `late-${offerId.slice(0, 8)}`
      }).catch(() => {});
    }
    throw new AppError(result.statusCode, result.code, result.message);
  }

  return result.data;
}

export async function declineOffer(riderId: string, offerId: string, user: AuthUser) {
  assertRiderAccess(riderId, user);

  const result = await withTransaction(async (client) => {
    const offerLookup = await client.query<{ order_id: string; rider_id: string }>(
      `SELECT order_id, rider_id FROM rider_offers WHERE id = $1`,
      [offerId]
    );
    if (offerLookup.rows.length === 0) {
      throw new AppError(404, "OFFER_NOT_FOUND", "Offer not found");
    }
    if (offerLookup.rows[0].rider_id !== riderId) {
      throw new AppError(403, "FORBIDDEN", "Offer does not belong to this rider");
    }

    const orderId = offerLookup.rows[0].order_id;
    const orderRes = await client.query<{ id: string; status: string; assigned_rider_id: string | null }>(
      `SELECT id, status, assigned_rider_id FROM orders WHERE id = $1 FOR UPDATE`,
      [orderId]
    );

    const updateRes = await client.query(
      `UPDATE rider_offers
       SET status = 'DECLINED', responded_at = NOW()
       WHERE id = $1 AND status = 'OFFERED'`,
      [offerId]
    );

    if ((updateRes.rowCount ?? 0) === 0) {
      throw new AppError(409, "OFFER_NOT_ACTIVE", "Offer is no longer active");
    }

    const order = orderRes.rows[0];
    const shouldRedispatch = Boolean(order && order.status === "READY" && !order.assigned_rider_id);
    if (shouldRedispatch) {
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
         VALUES ('order.ready', 'order', $1, $2::jsonb)`,
        [orderId, JSON.stringify({ order_id: orderId, attempt: 1, reason: `offer_declined:${offerId}` })]
      );
    }

    return { orderId, shouldRedispatch };
  });

  if (result.shouldRedispatch) {
    enqueueDispatch(result.orderId, {
      attempt: 1,
      delayMs: 0,
      reason: "offer_declined",
      jobIdSuffix: `dec-${offerId.slice(0, 8)}`
    }).catch(() => {});
  }

  return { offer_id: offerId, status: "DECLINED" };
}
