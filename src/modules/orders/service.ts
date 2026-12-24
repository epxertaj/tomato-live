import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { env } from "../../config/env.js";
import { query, withTransaction } from "../../db/pool.js";
import type { AuthUser } from "../../common/auth.js";
import { AppError } from "../../common/errors.js";
import { newId } from "../../common/ids.js";
import { defaultEtaEstimator, haversineMeters } from "../../common/geo.js";
import { assertValidTransition, type OrderStatus, type PaymentStatus } from "./state-machine.js";

export interface CreateOrderItemInput {
  menu_item_id?: string;
  name?: string;
  quantity: number;
}

export interface CreateOrderInput {
  restaurant_id: string;
  items: CreateOrderItemInput[];
  delivery_location?: { lat: number; lng: number };
  currency?: string;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  currency: string;
  total_amount: number;
  delivery_lat: number | null;
  delivery_lng: number | null;
  assigned_rider_id: string | null;
  batch_id: string | null;
  cancel_reason: string | null;
  cancelled_by_role: string | null;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
}

export function canonicalRequestHash(input: CreateOrderInput): string {
  const normalizedItems = [...input.items]
    .map((item) => ({
      menu_item_id: item.menu_item_id ?? null,
      name: item.name ? item.name.trim() : null,
      quantity: item.quantity
    }))
    .sort((a, b) => {
      const keyA = `${a.menu_item_id ?? ""}:${a.name ?? ""}:${a.quantity}`;
      const keyB = `${b.menu_item_id ?? ""}:${b.name ?? ""}:${b.quantity}`;
      return keyA.localeCompare(keyB);
    });

  const canonical = {
    restaurant_id: input.restaurant_id,
    currency: (input.currency ?? env.DEFAULT_CURRENCY).toUpperCase(),
    items: normalizedItems,
    delivery_location: input.delivery_location
      ? {
          lat: Number(input.delivery_location.lat.toFixed(6)),
          lng: Number(input.delivery_location.lng.toFixed(6))
        }
      : null
  };

  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function formatOrderResponse(order: OrderRecord) {
  return {
    id: order.id,
    status: order.status,
    total: order.total_amount,
    currency: order.currency,
    payment_status: order.payment_status,
    customer_id: order.customer_id,
    restaurant_id: order.restaurant_id,
    assigned_rider_id: order.assigned_rider_id,
    batch_id: order.batch_id,
    delivery_location:
      order.delivery_lat !== null && order.delivery_lng !== null
        ? { lat: order.delivery_lat, lng: order.delivery_lng }
        : null,
    placed_at: order.placed_at,
    accepted_at: order.accepted_at,
    ready_at: order.ready_at,
    picked_up_at: order.picked_up_at,
    delivered_at: order.delivered_at,
    cancelled_at: order.cancelled_at,
    updated_at: order.updated_at
  };
}

export async function recordTrackingEvent(
  client: PoolClient,
  orderId: string,
  eventType: string,
  data: Record<string, unknown>
): Promise<string> {
  const inserted = await client.query<{ id: string }>(
    `INSERT INTO order_tracking_events (order_id, event_type, payload)
     VALUES ($1, $2, $3::jsonb)
     RETURNING id::text`,
    [orderId, eventType, JSON.stringify(data)]
  );
  const eventId = inserted.rows[0].id;
  await client.query(
    `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
     VALUES ('order.tracking', 'order', $1, $2::jsonb)`,
    [
      orderId,
      JSON.stringify({
        event_id: eventId,
        order_id: orderId,
        event_type: eventType,
        timestamp: new Date().toISOString(),
        data
      })
    ]
  );
  return eventId;
}

export async function createOrderIdempotent(
  user: AuthUser,
  idempotencyKey: string,
  input: CreateOrderInput
): Promise<{ order: ReturnType<typeof formatOrderResponse>; replayed: boolean }> {
  const requestHash = canonicalRequestHash(input);
  const currency = (input.currency ?? env.DEFAULT_CURRENCY).toUpperCase();

  return withTransaction(async (client) => {
    // Serialize concurrent duplicate creates for the same (customer, idempotency_key)
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `${user.user_id}:${idempotencyKey}`
    ]);

    const existingKey = await client.query<{ request_hash: string; order_id: string }>(
      `SELECT request_hash, order_id
       FROM order_idempotency_keys
       WHERE customer_id = $1 AND idempotency_key = $2`,
      [user.user_id, idempotencyKey]
    );

    if (existingKey.rows.length > 0) {
      const row = existingKey.rows[0];
      if (row.request_hash !== requestHash) {
        throw new AppError(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency-Key was already used with a different request payload"
        );
      }
      const existingOrder = await client.query<OrderRecord>(
        "SELECT * FROM orders WHERE id = $1",
        [row.order_id]
      );
      return {
        order: formatOrderResponse(existingOrder.rows[0]),
        replayed: true
      };
    }

    // Validate restaurant exists and is open
    const restRes = await client.query<{
      id: string;
      is_open: boolean;
      lat: number;
      lng: number;
    }>("SELECT id, is_open, lat, lng FROM restaurants WHERE id = $1", [input.restaurant_id]);

    if (restRes.rows.length === 0) {
      throw new AppError(404, "RESTAURANT_NOT_FOUND", "Restaurant does not exist");
    }
    if (!restRes.rows[0].is_open) {
      throw new AppError(409, "RESTAURANT_CLOSED", "Restaurant is currently closed");
    }

    // Validate menu items and compute totals server-side (minor integer units)
    const menuIds = input.items.map((i) => i.menu_item_id).filter((id): id is string => Boolean(id));
    if (menuIds.length !== input.items.length) {
      throw new AppError(
        400,
        "VALIDATION_ERROR",
        "Each order item must reference a valid server-side menu_item_id"
      );
    }

    const menuRes = await client.query<{
      id: string;
      name: string;
      unit_price: number;
      currency: string;
      is_available: boolean;
    }>(
      `SELECT id, name, unit_price, currency, is_available
       FROM menu_items
       WHERE restaurant_id = $1 AND id = ANY($2::uuid[])`,
      [input.restaurant_id, menuIds]
    );

    const menuMap = new Map(menuRes.rows.map((m) => [m.id, m]));
    let totalAmount = 0;
    const resolvedItems: Array<{
      menu_item_id: string;
      name: string;
      quantity: number;
      unit_price: number;
      line_total: number;
    }> = [];

    for (const item of input.items) {
      const menuItem = menuMap.get(item.menu_item_id!);
      if (!menuItem) {
        throw new AppError(
          400,
          "INVALID_MENU_ITEM",
          `Menu item ${item.menu_item_id} does not belong to restaurant ${input.restaurant_id}`
        );
      }
      if (!menuItem.is_available) {
        throw new AppError(409, "ITEM_UNAVAILABLE", `Menu item '${menuItem.name}' is unavailable`);
      }
      if (menuItem.currency.toUpperCase() !== currency) {
        throw new AppError(
          400,
          "CURRENCY_MISMATCH",
          `Menu item currency ${menuItem.currency} does not match order currency ${currency}`
        );
      }
      const lineTotal = menuItem.unit_price * item.quantity;
      totalAmount += lineTotal;
      resolvedItems.push({
        menu_item_id: menuItem.id,
        name: menuItem.name,
        quantity: item.quantity,
        unit_price: menuItem.unit_price,
        line_total: lineTotal
      });
    }

    if (totalAmount <= 0 || !Number.isSafeInteger(totalAmount)) {
      throw new AppError(400, "INVALID_TOTAL", "Computed order total is invalid");
    }

    const orderId = newId();
    const deliveryLat = input.delivery_location?.lat ?? null;
    const deliveryLng = input.delivery_location?.lng ?? null;

    const orderInsert = await client.query<OrderRecord>(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, payment_status, currency, total_amount,
         delivery_lat, delivery_lng, delivery_location
       )
       VALUES (
         $1, $2, $3, 'PLACED', 'PENDING', $4, $5,
         $6, $7,
         CASE WHEN $6::double precision IS NOT NULL AND $7::double precision IS NOT NULL
              THEN ST_SetSRID(ST_MakePoint($7, $6), 4326)::geography
              ELSE NULL END
       )
       RETURNING *`,
      [orderId, user.user_id, input.restaurant_id, currency, totalAmount, deliveryLat, deliveryLng]
    );

    for (const item of resolvedItems) {
      await client.query(
        `INSERT INTO order_items (order_id, menu_item_id, name, quantity, unit_price, line_total)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [orderId, item.menu_item_id, item.name, item.quantity, item.unit_price, item.line_total]
      );
    }

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, NULL, 'PLACED', $2, $3, 'order created')`,
      [orderId, user.user_id, user.role]
    );

    await client.query(
      `INSERT INTO order_idempotency_keys (customer_id, idempotency_key, request_hash, order_id)
       VALUES ($1, $2, $3, $4)`,
      [user.user_id, idempotencyKey, requestHash, orderId]
    );

    await recordTrackingEvent(client, orderId, "status", {
      status: "PLACED",
      payment_status: "PENDING"
    });

    return {
      order: formatOrderResponse(orderInsert.rows[0]),
      replayed: false
    };
  });
}

export async function assertOrderAccess(orderId: string, user: AuthUser): Promise<OrderRecord> {
  const res = await query<
    OrderRecord & { restaurant_owner_user_id: string }
  >(
    `SELECT o.*, r.owner_user_id AS restaurant_owner_user_id
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (res.rows.length === 0) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  const order = res.rows[0];
  if (user.role === "admin") return order;
  if (user.role === "customer" && order.customer_id === user.user_id) return order;
  if (user.role === "restaurant" && order.restaurant_owner_user_id === user.user_id) return order;
  if (user.role === "rider") {
    const riderId = user.rider_id ?? user.sub;
    if (order.assigned_rider_id === riderId) return order;
    const offerCheck = await query(
      `SELECT 1 FROM rider_offers WHERE order_id = $1 AND rider_id = $2 AND status = 'OFFERED' LIMIT 1`,
      [orderId, riderId]
    );
    if (offerCheck.rows.length > 0) return order;
  }

  throw new AppError(403, "FORBIDDEN", "You do not have access to this order");
}

export async function getOrderDetails(orderId: string, user: AuthUser) {
  await assertOrderAccess(orderId, user);
  return getOrderSnapshotInternal(orderId);
}

export async function getOrderSnapshotInternal(orderId: string) {
  const res = await query<
    OrderRecord & {
      restaurant_name: string;
      restaurant_lat: number;
      restaurant_lng: number;
      rider_lat: number | null;
      rider_lng: number | null;
      rider_heading: number | null;
      rider_speed: number | null;
      rider_last_seen_at: string | null;
    }
  >(
    `SELECT o.*,
            r.name AS restaurant_name,
            r.lat AS restaurant_lat,
            r.lng AS restaurant_lng,
            rl.lat AS rider_lat,
            rl.lng AS rider_lng,
            rl.heading AS rider_heading,
            rl.speed AS rider_speed,
            rl.last_seen_at AS rider_last_seen_at
     FROM orders o
     JOIN restaurants r ON r.id = o.restaurant_id
     LEFT JOIN rider_locations rl ON rl.rider_id = o.assigned_rider_id
     WHERE o.id = $1`,
    [orderId]
  );

  if (res.rows.length === 0) {
    throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
  }

  const row = res.rows[0];
  // Customers must not keep seeing a rider after the order has ended.
  const finished = row.status === "DELIVERED" || row.status === "CANCELLED";
  const riderLocation =
    !finished && row.rider_lat !== null && row.rider_lng !== null
      ? {
          lat: row.rider_lat,
          lng: row.rider_lng,
          heading: row.rider_heading,
          speed: row.rider_speed,
          last_seen_at: row.rider_last_seen_at
        }
      : null;

  let etaSeconds = defaultEtaEstimator.estimateSeconds({
    orderStatus: row.status,
    riderLocation: riderLocation ? { lat: riderLocation.lat, lng: riderLocation.lng } : null,
    restaurantLocation: { lat: row.restaurant_lat, lng: row.restaurant_lng },
    deliveryLocation:
      row.delivery_lat !== null && row.delivery_lng !== null
        ? { lat: row.delivery_lat, lng: row.delivery_lng }
        : null
  });

  // No rider yet: estimate remaining preparation plus restaurant-to-customer travel.
  if (etaSeconds === null && !finished && row.status !== "PICKED_UP" && row.delivery_lat !== null && row.delivery_lng !== null) {
    const elapsed = (Date.now() - new Date(row.placed_at).getTime()) / 1000;
    const travel =
      (haversineMeters(
        { lat: row.restaurant_lat, lng: row.restaurant_lng },
        { lat: row.delivery_lat, lng: row.delivery_lng }
      ) * env.ETA_ROAD_FACTOR) / (env.ETA_AVERAGE_SPEED_KMH / 3.6);
    const prep = row.status === "READY" ? 0 : Math.max(120, 900 - elapsed);
    etaSeconds = Math.round(prep + travel + 300);
  }

  const [itemsRes, historyRes] = await Promise.all([
    query(
      `SELECT menu_item_id, name, quantity, unit_price, line_total
       FROM order_items WHERE order_id = $1 ORDER BY id ASC`,
      [orderId]
    ),
    query(
      `SELECT from_status, to_status, actor_role, reason, created_at
       FROM order_status_history WHERE order_id = $1 ORDER BY created_at ASC, id ASC`,
      [orderId]
    )
  ]);

  return {
    ...formatOrderResponse(row),
    restaurant: {
      id: row.restaurant_id,
      name: row.restaurant_name,
      lat: row.restaurant_lat,
      lng: row.restaurant_lng
    },
    rider_location: riderLocation,
    eta_seconds: etaSeconds,
    items: itemsRes.rows,
    history: historyRes.rows
  };
}

export async function transitionOrderStatus(params: {
  orderId: string;
  targetStatus: OrderStatus;
  user: AuthUser;
  reason?: string;
}) {
  const { orderId, targetStatus, user, reason } = params;

  return withTransaction(async (client) => {
    // Lock order row first (consistent lock ordering: order -> rider)
    const orderRes = await client.query<OrderRecord & { restaurant_owner_user_id: string }>(
      `SELECT o.*, r.owner_user_id AS restaurant_owner_user_id
       FROM orders o
       JOIN restaurants r ON r.id = o.restaurant_id
       WHERE o.id = $1
       FOR UPDATE OF o`,
      [orderId]
    );

    if (orderRes.rows.length === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", "Order not found");
    }

    const order = orderRes.rows[0];

    // Ownership checks
    if (user.role === "customer" && order.customer_id !== user.user_id) {
      throw new AppError(403, "FORBIDDEN", "You can only update your own orders");
    }
    if (user.role === "restaurant" && order.restaurant_owner_user_id !== user.user_id) {
      throw new AppError(403, "FORBIDDEN", "You can only update orders for your restaurant");
    }
    if (user.role === "rider") {
      const riderId = user.rider_id ?? user.sub;
      if (order.assigned_rider_id !== riderId) {
        throw new AppError(403, "FORBIDDEN", "Only the assigned rider can update delivery status");
      }
    }

    assertValidTransition({
      from: order.status,
      to: targetStatus,
      role: user.role,
      paymentStatus: order.payment_status,
      reason,
      hasAssignedRider: Boolean(order.assigned_rider_id)
    });

    const timestampColumn =
      targetStatus === "ACCEPTED"
        ? "accepted_at"
        : targetStatus === "READY"
          ? "ready_at"
          : targetStatus === "PICKED_UP"
            ? "picked_up_at"
            : targetStatus === "DELIVERED"
              ? "delivered_at"
              : targetStatus === "CANCELLED"
                ? "cancelled_at"
                : null;

    const updatedRes = await client.query<OrderRecord>(
      `UPDATE orders
       SET status = $2,
           ${timestampColumn ? `${timestampColumn} = NOW(),` : ""}
           cancel_reason = CASE WHEN $2 = 'CANCELLED' THEN COALESCE($3, cancel_reason) ELSE cancel_reason END,
           cancelled_by_role = CASE WHEN $2 = 'CANCELLED' THEN $4 ELSE cancelled_by_role END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [orderId, targetStatus, reason ?? null, user.role]
    );

    await client.query(
      `INSERT INTO order_status_history (order_id, from_status, to_status, actor_id, actor_role, reason)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orderId, order.status, targetStatus, user.user_id, user.role, reason ?? null]
    );

    // If order is READY, commit transactional outbox event for async dispatch (do NOT search/assign inline)
    if (targetStatus === "READY") {
      await client.query(
        `INSERT INTO outbox_events (event_type, aggregate_type, aggregate_id, payload)
         VALUES ('order.ready', 'order', $1, $2::jsonb)`,
        [
          orderId,
          JSON.stringify({
            order_id: orderId,
            restaurant_id: order.restaurant_id,
            attempt: 1,
            reason: "order_ready"
          })
        ]
      );
    }

    // If order is DELIVERED or CANCELLED, close active assignment/offer rows to release rider capacity
    if (targetStatus === "DELIVERED") {
      await client.query(
        `UPDATE order_assignments SET status = 'COMPLETED', ended_at = NOW()
         WHERE order_id = $1 AND status = 'ACTIVE'`,
        [orderId]
      );
    }

    if (targetStatus === "CANCELLED") {
      await client.query(
        `UPDATE rider_offers SET status = 'CANCELLED', responded_at = NOW()
         WHERE order_id = $1 AND status = 'OFFERED'`,
        [orderId]
      );
      await client.query(
        `UPDATE order_assignments SET status = 'CANCELLED', ended_at = NOW()
         WHERE order_id = $1 AND status = 'ACTIVE'`,
        [orderId]
      );
    }

    await recordTrackingEvent(client, orderId, "status", {
      from_status: order.status,
      status: targetStatus,
      assigned_rider_id: updatedRes.rows[0].assigned_rider_id,
      reason: reason ?? null
    });

    return formatOrderResponse(updatedRes.rows[0]);
  });
}
