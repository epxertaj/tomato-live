import { getOrderSnapshotInternal } from "../orders/service.js";
import { query } from "../../db/pool.js";

export type DelayReason = "payment" | "restaurant_prep" | "rider_search" | "rider_travel" | "unknown";

export interface DelayClassificationInput {
  status: string;
  payment_status: string;
  placed_at: string | Date;
  accepted_at: string | Date | null;
  ready_at: string | Date | null;
  picked_up_at: string | Date | null;
  delivered_at: string | Date | null;
  assigned_rider_id: string | null;
  dispatch_attempts?: number;
  now?: Date;
}

export interface DelayClassification {
  reason: DelayReason;
  is_delayed: boolean;
  elapsed_minutes: number;
  evidence: string[];
}

function minutesBetween(start: string | Date, end: Date): number {
  const startMs = start instanceof Date ? start.getTime() : new Date(start).getTime();
  return Math.max(0, (end.getTime() - startMs) / 60_000);
}

/**
 * Pure deterministic delay classifier grounded strictly in actual order timestamps/state.
 * Thresholds:
 *  - payment pending > 3 min
 *  - restaurant prep (ACCEPTED -> READY) > 20 min
 *  - rider search (READY unassigned) > 5 min
 *  - rider travel (PICKED_UP or assigned READY -> DELIVERED) > 25 min
 */
export function classifyDelayFromFacts(input: DelayClassificationInput): DelayClassification {
  const now = input.now ?? new Date();
  const evidence: string[] = [];

  if (input.status === "DELIVERED" || input.status === "CANCELLED") {
    return {
      reason: "unknown",
      is_delayed: false,
      elapsed_minutes: Number(minutesBetween(input.placed_at, now).toFixed(1)),
      evidence: [`Order is already in terminal status ${input.status}`]
    };
  }

  if (input.status === "PLACED" && input.payment_status !== "SUCCEEDED") {
    const mins = minutesBetween(input.placed_at, now);
    evidence.push(`payment_status=${input.payment_status}`);
    evidence.push(`minutes_since_placed=${mins.toFixed(1)}`);
    return {
      reason: "payment",
      is_delayed: mins > 3,
      elapsed_minutes: Number(mins.toFixed(1)),
      evidence
    };
  }

  if (input.status === "PLACED" || input.status === "ACCEPTED") {
    const ref = input.accepted_at ?? input.placed_at;
    const mins = minutesBetween(ref, now);
    evidence.push(`status=${input.status}`);
    evidence.push(`minutes_in_prep=${mins.toFixed(1)}`);
    return {
      reason: "restaurant_prep",
      is_delayed: mins > 20,
      elapsed_minutes: Number(mins.toFixed(1)),
      evidence
    };
  }

  if (input.status === "READY" && !input.assigned_rider_id) {
    const ref = input.ready_at ?? input.placed_at;
    const mins = minutesBetween(ref, now);
    evidence.push("status=READY");
    evidence.push("assigned_rider_id=null");
    evidence.push(`minutes_waiting_for_rider=${mins.toFixed(1)}`);
    if (typeof input.dispatch_attempts === "number") {
      evidence.push(`dispatch_attempts=${input.dispatch_attempts}`);
    }
    return {
      reason: "rider_search",
      is_delayed: mins > 5,
      elapsed_minutes: Number(mins.toFixed(1)),
      evidence
    };
  }

  if (input.status === "PICKED_UP" || (input.status === "READY" && input.assigned_rider_id)) {
    const ref = input.picked_up_at ?? input.ready_at ?? input.placed_at;
    const mins = minutesBetween(ref, now);
    evidence.push(`status=${input.status}`);
    evidence.push(`assigned_rider_id=${input.assigned_rider_id}`);
    evidence.push(`minutes_in_travel=${mins.toFixed(1)}`);
    return {
      reason: "rider_travel",
      is_delayed: mins > 25,
      elapsed_minutes: Number(mins.toFixed(1)),
      evidence
    };
  }

  return {
    reason: "unknown",
    is_delayed: false,
    elapsed_minutes: Number(minutesBetween(input.placed_at, now).toFixed(1)),
    evidence: ["No specific delay indicator matched from current timestamps"]
  };
}

/** Internal tool 1: grounded order snapshot */
export async function get_order_snapshot(orderId: string) {
  return getOrderSnapshotInternal(orderId);
}

/** Internal tool 2: grounded delay classification */
export async function classify_delay(orderId: string): Promise<DelayClassification> {
  const res = await query<{
    status: string;
    payment_status: string;
    placed_at: string;
    accepted_at: string | null;
    ready_at: string | null;
    picked_up_at: string | null;
    delivered_at: string | null;
    assigned_rider_id: string | null;
    dispatch_attempts: number;
  }>(
    `SELECT status, payment_status, placed_at, accepted_at, ready_at, picked_up_at,
            delivered_at, assigned_rider_id, dispatch_attempts
     FROM orders
     WHERE id = $1`,
    [orderId]
  );

  if (res.rows.length === 0) {
    return {
      reason: "unknown",
      is_delayed: false,
      elapsed_minutes: 0,
      evidence: ["Order not found"]
    };
  }

  return classifyDelayFromFacts(res.rows[0]);
}
