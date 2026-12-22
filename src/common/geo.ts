import { env } from "../config/env.js";

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface EtaInput {
  orderStatus: string;
  riderLocation: Coordinates | null;
  restaurantLocation: Coordinates | null;
  deliveryLocation: Coordinates | null;
}

export interface EtaEstimator {
  estimateSeconds(input: EtaInput): number | null;
}

const EARTH_RADIUS_METERS = 6_371_000;

export function haversineMeters(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const sinLat = Math.sin(dLat / 2);
  const sinLng = Math.sin(dLng / 2);
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLng * sinLng;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * Road-adjusted haversine ETA fallback.
 * Does not claim map/routing precision; clamps implausible values and
 * returns null until an assigned rider location exists.
 */
export class RoadAdjustedEtaEstimator implements EtaEstimator {
  private readonly roadFactor: number;
  private readonly speedMps: number;
  private readonly minSeconds: number;
  private readonly maxSeconds: number;

  constructor(opts?: {
    roadFactor?: number;
    averageSpeedKmh?: number;
    minSeconds?: number;
    maxSeconds?: number;
  }) {
    this.roadFactor = opts?.roadFactor ?? env.ETA_ROAD_FACTOR;
    const speedKmh = opts?.averageSpeedKmh ?? env.ETA_AVERAGE_SPEED_KMH;
    this.speedMps = (speedKmh * 1000) / 3600;
    this.minSeconds = opts?.minSeconds ?? env.ETA_MIN_SECONDS;
    this.maxSeconds = opts?.maxSeconds ?? env.ETA_MAX_SECONDS;
  }

  estimateSeconds(input: EtaInput): number | null {
    if (input.orderStatus === "DELIVERED") return 0;
    if (input.orderStatus === "CANCELLED") return null;
    if (!input.riderLocation) return null;

    let distanceMeters = 0;

    if (input.orderStatus === "PICKED_UP") {
      if (!input.deliveryLocation) return null;
      distanceMeters = haversineMeters(input.riderLocation, input.deliveryLocation);
    } else {
      // Rider → restaurant (+ restaurant → customer when delivery coords exist)
      if (!input.restaurantLocation) return null;
      distanceMeters += haversineMeters(input.riderLocation, input.restaurantLocation);
      if (input.deliveryLocation) {
        distanceMeters += haversineMeters(input.restaurantLocation, input.deliveryLocation);
      }
    }

    const roadMeters = distanceMeters * this.roadFactor;
    const rawSeconds = roadMeters / this.speedMps;
    if (!Number.isFinite(rawSeconds)) return null;

    const clamped = Math.max(this.minSeconds, Math.min(this.maxSeconds, Math.round(rawSeconds)));
    return clamped;
  }
}

export const defaultEtaEstimator: EtaEstimator = new RoadAdjustedEtaEstimator();
