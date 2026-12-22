import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertValidTransition } from "../../src/modules/orders/state-machine.js";
import { AppError } from "../../src/common/errors.js";

describe("Order state machine", () => {
  it("allows legal forward lifecycle when paid", () => {
    assert.doesNotThrow(() =>
      assertValidTransition({ from: "PLACED", to: "ACCEPTED", role: "restaurant", paymentStatus: "SUCCEEDED" })
    );
    assert.doesNotThrow(() =>
      assertValidTransition({ from: "ACCEPTED", to: "READY", role: "restaurant", paymentStatus: "SUCCEEDED" })
    );
    assert.doesNotThrow(() =>
      assertValidTransition({ from: "READY", to: "PICKED_UP", role: "rider", paymentStatus: "SUCCEEDED" })
    );
    assert.doesNotThrow(() =>
      assertValidTransition({ from: "PICKED_UP", to: "DELIVERED", role: "rider", paymentStatus: "SUCCEEDED" })
    );
  });

  it("blocks restaurant from accepting an unpaid order", () => {
    assert.throws(
      () =>
        assertValidTransition({ from: "PLACED", to: "ACCEPTED", role: "restaurant", paymentStatus: "PENDING" }),
      (err: unknown) => err instanceof AppError && err.statusCode === 409 && err.code === "PAYMENT_REQUIRED"
    );
  });

  it("rejects skipped or backward transitions", () => {
    assert.throws(
      () => assertValidTransition({ from: "PLACED", to: "READY", role: "restaurant", paymentStatus: "SUCCEEDED" }),
      (err: unknown) => err instanceof AppError && err.code === "INVALID_TRANSITION"
    );
    assert.throws(
      () => assertValidTransition({ from: "READY", to: "ACCEPTED", role: "restaurant", paymentStatus: "SUCCEEDED" }),
      (err: unknown) => err instanceof AppError && err.code === "INVALID_TRANSITION"
    );
    assert.throws(
      () => assertValidTransition({ from: "DELIVERED", to: "CANCELLED", role: "admin", paymentStatus: "SUCCEEDED", reason: "test reason" }),
      (err: unknown) => err instanceof AppError && err.code === "INVALID_TRANSITION"
    );
  });

  it("enforces cancellation rules per role and audited admin reason after pickup", () => {
    assert.doesNotThrow(() =>
      assertValidTransition({ from: "PLACED", to: "CANCELLED", role: "customer", paymentStatus: "PENDING" })
    );
    assert.throws(
      () => assertValidTransition({ from: "ACCEPTED", to: "CANCELLED", role: "customer", paymentStatus: "SUCCEEDED" }),
      (err: unknown) => err instanceof AppError && err.code === "CANCEL_NOT_ALLOWED"
    );
    assert.doesNotThrow(() =>
      assertValidTransition({ from: "READY", to: "CANCELLED", role: "restaurant", paymentStatus: "SUCCEEDED" })
    );
    assert.throws(
      () => assertValidTransition({ from: "PICKED_UP", to: "CANCELLED", role: "restaurant", paymentStatus: "SUCCEEDED" }),
      (err: unknown) => err instanceof AppError && err.code === "CANCEL_NOT_ALLOWED"
    );
    assert.throws(
      () => assertValidTransition({ from: "PICKED_UP", to: "CANCELLED", role: "admin", paymentStatus: "SUCCEEDED" }),
      (err: unknown) => err instanceof AppError && err.code === "CANCEL_REASON_REQUIRED"
    );
    assert.doesNotThrow(() =>
      assertValidTransition({
        from: "PICKED_UP",
        to: "CANCELLED",
        role: "admin",
        paymentStatus: "SUCCEEDED",
        reason: "Customer unreachable; damaged package"
      })
    );
  });
});
