import type { Role } from "../../common/auth.js";
import { AppError } from "../../common/errors.js";

export type OrderStatus = "PLACED" | "ACCEPTED" | "READY" | "PICKED_UP" | "DELIVERED" | "CANCELLED";
export type PaymentStatus = "PENDING" | "SUCCEEDED" | "FAILED";

export const FORWARD_TRANSITIONS: Readonly<Record<OrderStatus, OrderStatus | null>> = {
  PLACED: "ACCEPTED",
  ACCEPTED: "READY",
  READY: "PICKED_UP",
  PICKED_UP: "DELIVERED",
  DELIVERED: null,
  CANCELLED: null
};

export interface TransitionCheckInput {
  from: OrderStatus;
  to: OrderStatus;
  role: Role;
  paymentStatus: PaymentStatus;
  reason?: string;
  hasAssignedRider?: boolean;
}

export function assertValidTransition(input: TransitionCheckInput): void {
  const { from, to, role, paymentStatus, reason } = input;

  if (from === to) {
    throw new AppError(409, "INVALID_TRANSITION", `Order is already in status ${from}`);
  }

  if (from === "DELIVERED" || from === "CANCELLED") {
    throw new AppError(
      409,
      "INVALID_TRANSITION",
      `Cannot transition terminal order from ${from} to ${to}`
    );
  }

  if (to === "CANCELLED") {
    if (role === "customer") {
      if (from !== "PLACED") {
        throw new AppError(
          403,
          "CANCEL_NOT_ALLOWED",
          `Customers may only cancel orders while PLACED (current status: ${from})`
        );
      }
      return;
    }

    if (role === "restaurant") {
      if (from === "PICKED_UP") {
        throw new AppError(
          403,
          "CANCEL_NOT_ALLOWED",
          "Restaurants cannot cancel an order after PICKED_UP; admin intervention is required"
        );
      }
      return;
    }

    if (role === "admin") {
      if (from === "PICKED_UP" && (!reason || reason.trim().length < 5)) {
        throw new AppError(
          400,
          "CANCEL_REASON_REQUIRED",
          "Admin cancellation after PICKED_UP requires an audited reason (at least 5 characters)"
        );
      }
      return;
    }

    throw new AppError(403, "FORBIDDEN", "Riders are not permitted to cancel orders");
  }

  const expectedNext = FORWARD_TRANSITIONS[from];
  if (expectedNext !== to) {
    throw new AppError(
      409,
      "INVALID_TRANSITION",
      `Illegal transition from ${from} to ${to}. Allowed next forward status: ${expectedNext ?? "none"}`
    );
  }

  // Enforce role permissions on forward transitions
  if (to === "ACCEPTED") {
    if (role !== "restaurant" && role !== "admin") {
      throw new AppError(403, "FORBIDDEN", "Only restaurant or admin may accept an order");
    }
    if (paymentStatus !== "SUCCEEDED") {
      throw new AppError(
        409,
        "PAYMENT_REQUIRED",
        `Cannot move order to ACCEPTED while payment status is ${paymentStatus}`
      );
    }
    return;
  }

  if (to === "READY") {
    if (role !== "restaurant" && role !== "admin") {
      throw new AppError(403, "FORBIDDEN", "Only restaurant or admin may mark an order READY");
    }
    return;
  }

  if (to === "PICKED_UP" || to === "DELIVERED") {
    if (role !== "rider" && role !== "admin") {
      throw new AppError(403, "FORBIDDEN", `Only assigned rider or admin may mark an order ${to}`);
    }
    return;
  }
}
