import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { RoadAdjustedEtaEstimator, haversineMeters } from "../../src/common/geo.js";

describe("ETA estimator", () => {
  const estimator = new RoadAdjustedEtaEstimator({
    roadFactor: 1.35,
    averageSpeedKmh: 22,
    minSeconds: 60,
    maxSeconds: 7200
  });

  it("returns null until rider location exists", () => {
    const eta = estimator.estimateSeconds({
      orderStatus: "READY",
      riderLocation: null,
      restaurantLocation: { lat: 12.9716, lng: 77.6412 },
      deliveryLocation: { lat: 12.9816, lng: 77.6512 }
    });
    assert.equal(eta, null);
  });

  it("returns 0 for DELIVERED and null for CANCELLED", () => {
    assert.equal(
      estimator.estimateSeconds({
        orderStatus: "DELIVERED",
        riderLocation: { lat: 12.9716, lng: 77.6412 },
        restaurantLocation: { lat: 12.9716, lng: 77.6412 },
        deliveryLocation: { lat: 12.9816, lng: 77.6512 }
      }),
      0
    );
    assert.equal(
      estimator.estimateSeconds({
        orderStatus: "CANCELLED",
        riderLocation: { lat: 12.9716, lng: 77.6412 },
        restaurantLocation: { lat: 12.9716, lng: 77.6412 },
        deliveryLocation: { lat: 12.9816, lng: 77.6512 }
      }),
      null
    );
  });

  it("decreases as the rider approaches delivery location", () => {
    const restaurant = { lat: 12.9716, lng: 77.6412 };
    const delivery = { lat: 12.9916, lng: 77.6612 };
    const farEta = estimator.estimateSeconds({
      orderStatus: "PICKED_UP",
      riderLocation: { lat: 12.9716, lng: 77.6412 },
      restaurantLocation: restaurant,
      deliveryLocation: delivery
    });
    const closeEta = estimator.estimateSeconds({
      orderStatus: "PICKED_UP",
      riderLocation: { lat: 12.9886, lng: 77.6582 },
      restaurantLocation: restaurant,
      deliveryLocation: delivery
    });
    assert.ok(farEta !== null && closeEta !== null);
    assert.ok(closeEta < farEta);
  });

  it("computes sensible haversine distance", () => {
    const d = haversineMeters({ lat: 12.9716, lng: 77.6412 }, { lat: 12.9816, lng: 77.6412 });
    assert.ok(d > 1000 && d < 1200);
  });
});
