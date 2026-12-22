import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { classifyDelayFromFacts } from "../../src/modules/support/tools.js";

describe("Grounded delay classifier", () => {
  const now = new Date("2026-12-22T12:00:00Z");

  it("classifies unpaid PLACED order as payment delay", () => {
    const res = classifyDelayFromFacts({
      status: "PLACED",
      payment_status: "PENDING",
      placed_at: new Date("2026-12-22T11:50:00Z"),
      accepted_at: null,
      ready_at: null,
      picked_up_at: null,
      delivered_at: null,
      assigned_rider_id: null,
      now
    });
    assert.equal(res.reason, "payment");
    assert.equal(res.is_delayed, true);
  });

  it("classifies slow ACCEPTED order as restaurant_prep", () => {
    const res = classifyDelayFromFacts({
      status: "ACCEPTED",
      payment_status: "SUCCEEDED",
      placed_at: new Date("2026-12-22T11:30:00Z"),
      accepted_at: new Date("2026-12-22T11:32:00Z"),
      ready_at: null,
      picked_up_at: null,
      delivered_at: null,
      assigned_rider_id: null,
      now
    });
    assert.equal(res.reason, "restaurant_prep");
    assert.equal(res.is_delayed, true);
  });

  it("classifies unassigned READY order as rider_search", () => {
    const res = classifyDelayFromFacts({
      status: "READY",
      payment_status: "SUCCEEDED",
      placed_at: new Date("2026-12-22T11:40:00Z"),
      accepted_at: new Date("2026-12-22T11:41:00Z"),
      ready_at: new Date("2026-12-22T11:52:00Z"),
      picked_up_at: null,
      delivered_at: null,
      assigned_rider_id: null,
      dispatch_attempts: 4,
      now
    });
    assert.equal(res.reason, "rider_search");
    assert.equal(res.is_delayed, true);
    assert.ok(res.evidence.some((e) => e.includes("dispatch_attempts=4")));
  });

  it("classifies slow PICKED_UP order as rider_travel", () => {
    const res = classifyDelayFromFacts({
      status: "PICKED_UP",
      payment_status: "SUCCEEDED",
      placed_at: new Date("2026-12-22T11:10:00Z"),
      accepted_at: new Date("2026-12-22T11:11:00Z"),
      ready_at: new Date("2026-12-22T11:20:00Z"),
      picked_up_at: new Date("2026-12-22T11:25:00Z"),
      delivered_at: null,
      assigned_rider_id: "30000000-0000-4000-8000-000000000001",
      now
    });
    assert.equal(res.reason, "rider_travel");
    assert.equal(res.is_delayed, true);
  });
});
