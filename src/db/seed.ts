import bcrypt from "bcryptjs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { env } from "../config/env.js";
import { withTransaction, closePool } from "./pool.js";

// Deterministic local bootstrap UUIDs so README examples work out of the box
export const SEED_IDS = {
  adminUser: "00000000-0000-4000-8000-000000000001",
  restaurantOwner: "00000000-0000-4000-8000-000000000002",
  restaurant: "10000000-0000-4000-8000-000000000001",
  menuMargherita: "20000000-0000-4000-8000-000000000001",
  menuPaneerBowl: "20000000-0000-4000-8000-000000000002",
  customerUser: "00000000-0000-4000-8000-000000000003",
  riderUser: "00000000-0000-4000-8000-000000000004",
  rider: "30000000-0000-4000-8000-000000000001"
} as const;

export async function runSeed(): Promise<void> {
  if (env.NODE_ENV === "production" && env.BOOTSTRAP_ADMIN_PASSWORD === "change-me-local-admin") {
    throw new Error("Set BOOTSTRAP_ADMIN_PASSWORD in production");
  }
  const adminHash = await bcrypt.hash(env.BOOTSTRAP_ADMIN_PASSWORD, 10);
  const demoHash = await bcrypt.hash("demo-pass-1234", 10);

  await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO users (id, email, password_hash, role, display_name)
       VALUES ($1, $2, $3, 'admin', 'Local Admin')
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.adminUser, env.BOOTSTRAP_ADMIN_EMAIL.toLowerCase(), adminHash]
    );

    await client.query(
      `INSERT INTO users (id, email, password_hash, role, display_name)
       VALUES ($1, $2, $3, 'restaurant', 'Tomato Kitchen Owner')
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.restaurantOwner, "kitchen@tomato.local", demoHash]
    );

    await client.query(
      `INSERT INTO restaurants (id, owner_user_id, name, lat, lng, location, is_open)
       VALUES ($1, $2, 'Tomato Kitchen Indiranagar', 12.9716, 77.6412,
               ST_SetSRID(ST_MakePoint(77.6412, 12.9716), 4326)::geography, TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.restaurant, SEED_IDS.restaurantOwner]
    );

    await client.query(
      `INSERT INTO menu_items (id, restaurant_id, name, unit_price, currency, is_available)
       VALUES
         ($1, $3, 'Margherita Pizza', 39900, 'INR', TRUE),
         ($2, $3, 'Paneer Tikka Bowl', 29900, 'INR', TRUE)
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.menuMargherita, SEED_IDS.menuPaneerBowl, SEED_IDS.restaurant]
    );

    await client.query(
      `INSERT INTO users (id, email, password_hash, role, display_name)
       VALUES ($1, $2, $3, 'customer', 'Demo Customer')
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.customerUser, "customer@tomato.local", demoHash]
    );

    await client.query(
      `INSERT INTO users (id, email, password_hash, role, display_name)
       VALUES ($1, $2, $3, 'rider', 'Demo Rider')
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.riderUser, "rider@tomato.local", demoHash]
    );

    await client.query(
      `INSERT INTO riders (id, user_id, capacity, is_active, is_suspended)
       VALUES ($1, $2, 2, TRUE, FALSE)
       ON CONFLICT (id) DO NOTHING`,
      [SEED_IDS.rider, SEED_IDS.riderUser]
    );

    await client.query(
      `INSERT INTO rider_locations (rider_id, location, lat, lng, heading, speed, last_seen_at)
       VALUES ($1, ST_SetSRID(ST_MakePoint(77.6425, 12.9722), 4326)::geography, 12.9722, 77.6425, 90, 5.5, NOW())
       ON CONFLICT (rider_id) DO NOTHING`,
      [SEED_IDS.rider]
    );
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runSeed()
    .then(() => {
      console.log("Seed completed successfully.");
    })
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exitCode = 1;
    })
    .finally(() => closePool());
}
