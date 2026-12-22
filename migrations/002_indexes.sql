-- Geospatial GiST indexes
CREATE INDEX IF NOT EXISTS idx_restaurants_location_gist
  ON restaurants USING GIST (location);

CREATE INDEX IF NOT EXISTS idx_rider_locations_gist
  ON rider_locations USING GIST (location);

CREATE INDEX IF NOT EXISTS idx_rider_locations_last_seen
  ON rider_locations (last_seen_at DESC);

-- CRITICAL RACE-SAFETY INVARIANTS
-- 1. At most one live OFFERED offer per order
CREATE UNIQUE INDEX IF NOT EXISTS uq_rider_offers_active_order
  ON rider_offers (order_id)
  WHERE status = 'OFFERED';

-- 2. At most one ACTIVE assignment per order
CREATE UNIQUE INDEX IF NOT EXISTS uq_order_assignments_active_order
  ON order_assignments (order_id)
  WHERE status = 'ACTIVE';

-- Query performance indexes
CREATE INDEX IF NOT EXISTS idx_rider_offers_rider_status_expires
  ON rider_offers (rider_id, status, expires_at);

CREATE INDEX IF NOT EXISTS idx_rider_offers_order_rider_status
  ON rider_offers (order_id, rider_id, status);

CREATE INDEX IF NOT EXISTS idx_order_assignments_rider_status
  ON order_assignments (rider_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_status_updated
  ON orders (status, updated_at);

CREATE INDEX IF NOT EXISTS idx_orders_restaurant_status
  ON orders (restaurant_id, status);

CREATE INDEX IF NOT EXISTS idx_orders_assigned_rider_status
  ON orders (assigned_rider_id, status)
  WHERE assigned_rider_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_order_status_history_order_created
  ON order_status_history (order_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_order_tracking_events_order_id
  ON order_tracking_events (order_id, id ASC);

CREATE INDEX IF NOT EXISTS idx_outbox_unpublished
  ON outbox_events (id ASC)
  WHERE published_at IS NULL;
