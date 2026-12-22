# Tomato Live

A food-order dispatch, race-safe assignment, SSE live-tracking, and grounded support backend built with **TypeScript, Fastify, PostgreSQL/PostGIS, Redis, and BullMQ**.

## Architecture

One codebase runs in two separate process modes:

- **API (`dist/server.js`)**: Fastify HTTP server with OpenAPI UI at `/docs`, JWT RBAC, idempotent order creation, HMAC-verified payment webhooks, bounded latest-location PostGIS UPSERT, authenticated SSE tracking gateway, and grounded support endpoint.
- **Worker (`dist/worker/index.js`)**: BullMQ consumer for asynchronous dispatch (`order-dispatch`) and offer expiry (`offer-expiry`), plus a transactional outbox relay loop that reliably publishes `order.ready`, `offer.created`, and `order.tracking` events.

```
Client / Eval Runner
        │
        ▼
   Fastify API ──────────────────► Redis Pub/Sub ──► SSE Tracking Stream
        │                                ▲
        ▼                                │
PostgreSQL + PostGIS ◄── Transactional Outbox Relay ◄── BullMQ Queues
                                                            ▲
                                                            │
                                                     Dispatch Worker
```

### Bonus implemented in the live path
- **Route batching**: When a `READY` order is dispatched, the dispatch query prioritizes an eligible online rider who already holds an active `READY` order at the **same restaurant** (within `DISPATCH_BATCH_MAX_DETOUR_METERS`) and still has capacity (`< DISPATCH_BATCH_MAX_ORDERS`, default 2). Both orders share a `batch_id` while enforcing every uniqueness and capacity invariant in PostgreSQL.
- **Per-IP rate limiting**: Configured via `@fastify/rate-limit` (exempts `/health`, `/ready`, `/docs`).

---

## Quick Start (Docker Compose)

1. Copy the environment example:
   ```bash
   cp .env.example .env
   ```
2. Start PostgreSQL/PostGIS, Redis, migrations, seed, API, and worker:
   ```bash
   docker compose up --build
   ```
3. Verify:
   - API liveness: `GET http://localhost:3000/health`
   - API readiness: `GET http://localhost:3000/ready`
   - OpenAPI UI: `http://localhost:3000/docs`

To enable the evaluation actor bootstrap hook in Docker Compose:
```bash
EVAL_ACTORS_ENABLED=true docker compose up --build
```

### Local Admin & Seed Accounts

Running `npm run seed` (or `migrate` in Compose) idempotently seeds:

| Role | Email | Password / Source | Fixed ID |
| --- | --- | --- | --- |
| `admin` | `BOOTSTRAP_ADMIN_EMAIL` (`admin@tomato.local`) | `BOOTSTRAP_ADMIN_PASSWORD` (`change-me-local-admin`) | `00000000-0000-4000-8000-000000000001` |
| `restaurant` | `kitchen@tomato.local` | `demo-pass-1234` | Restaurant: `10000000-0000-4000-8000-000000000001` |
| `customer` | `customer@tomato.local` | `demo-pass-1234` | `00000000-0000-4000-8000-000000000003` |
| `rider` | `rider@tomato.local` | `demo-pass-1234` | Rider: `30000000-0000-4000-8000-000000000001` |

Seeded menu items (minor integer units, INR paise):
- `Margherita Pizza`: `20000000-0000-4000-8000-000000000001` (`39900`)
- `Paneer Tikka Bowl`: `20000000-0000-4000-8000-000000000002` (`29900`)

---

## Local Development (without Docker for Node)

```bash
npm install
npm run build
npm run migrate:dev
npm run seed:dev

# Terminal 1: API
npm run dev

# Terminal 2: Worker
npm run dev:worker
```

---

## Required API Contract & Roles

All errors return a single envelope:
```json
{
  "error": {
    "code": "STRING_CODE",
    "message": "Human readable message",
    "details": null,
    "request_id": "uuid"
  }
}
```

| Method & Path | Role | Notes |
| --- | --- | --- |
| `POST /api/auth/login` | Public | Returns short-lived JWT |
| `POST /api/auth/register` | Public | Registers a `customer` account |
| `POST /api/orders` | `customer` | Requires `Idempotency-Key` header. Validates restaurant, menu items, quantities, and totals server-side. Returns `id`, `status`, `total`. |
| `GET /api/orders/:id` | Owner / assigned rider / `admin` | Returns order snapshot, items, history, rider location, and ETA |
| `POST /api/orders/:id/status` | Role-checked | Enforces strict state machine. `READY` commits an outbox event and returns immediately without searching for/assigning a rider. |
| `POST /api/riders/:id/location` | Own `rider` / `admin` | Validates `lat`, `lng`, optional `heading`/`speed`. Atomic single-row PostGIS UPSERT. |
| `GET /api/riders/:id/offers` | Own `rider` / `admin` | Returns **exactly** `{"offers":[{"offer_id":"...","order_id":"..."}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | Own `rider` | Atomically converts unexpired offer reservation to active assignment. Late accept returns `409`. |
| `POST /api/riders/:id/offers/:offerId/decline` | Own `rider` | Declines active offer, releases capacity, and triggers next nearest rider |
| `GET /api/orders/:id/track` | Owner / assigned rider / `admin` | Authenticated SSE stream (supports `Authorization: Bearer` or `?token=`) |
| `POST /api/payments/webhook` | HMAC-signed | Exact raw body HMAC-SHA256 verification (`PAYMENT_WEBHOOK_SECRET`) |
| `POST /api/support/ask` | Authorized actor | Grounded tool-based answers (`get_order_snapshot`, `classify_delay`) |
| `POST /api/eval/actors` | Gated | Disabled unless `EVAL_ACTORS_ENABLED=true`. Exact response shape with no extra top-level fields. |
| `GET /health` | Public | Liveness probe |
| `GET /ready` | Public | Readiness probe checking PostgreSQL & Redis |
| `GET /docs` | Public | OpenAPI 3.1 Swagger UI |

---

## Order Lifecycle & Idempotency

Legal forward transitions only:

```
PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED
```

- New orders start `PLACED` with `payment_status = PENDING`.
- Restaurant/admin cannot move an order to `ACCEPTED` until `payment_status = SUCCEEDED`.
- Cancellation rules:
  - `customer`: may cancel only while `PLACED`.
  - `restaurant`: may cancel before `PICKED_UP`.
  - `admin`: may cancel at any non-terminal state; cancelling after `PICKED_UP` **requires** an audited `reason` (>= 5 characters).
  - `rider`: cannot cancel orders.
- All state transitions are recorded in append-only `order_status_history`.
- Order creation is idempotent per `(customer_id, Idempotency-Key)` using a transaction-scoped advisory lock, canonical SHA-256 request hash, and unique constraint:
  - Same key + same payload → returns original order.
  - Same key + different payload → returns `409 IDEMPOTENCY_CONFLICT`.
  - Concurrent duplicate requests → produce exactly one order.

---

## Payment Webhook Verification

- Secret env var: `PAYMENT_WEBHOOK_SECRET` (evaluator test value documented in `.env.example`: `whsec_aiopen_r2_test`).
- Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`
- Enforces: exact raw request bytes, timestamp tolerance (`300s`), strict hex format, constant-time `timingSafeEqual`.
- Rejects invalid/expired signatures, unsupported event types, amount/currency mismatches, and unknown orders.
- Unique constraint on `payment_events.event_id`: repeated event IDs have no side effects and return `409 WEBHOOK_REPLAY`.

Generate a signed `curl` command:
```bash
npm run webhook:example -- <ORDER_ID> <AMOUNT> <EVENT_ID>
```

---

## Bounded Location Storage & Scaling

- `rider_locations` stores **at most one row per rider** (`rider_id PRIMARY KEY`), updated via atomic `INSERT ... ON CONFLICT (rider_id) DO UPDATE`.
- No unbounded ping history table is kept.
- PostGIS `GEOGRAPHY(POINT, 4326)` column indexed with `GiST` enables sub-millisecond `ST_DWithin` / `ST_Distance` queries.
- Riders are eligible for dispatch only when `is_active = TRUE`, `is_suspended = FALSE`, and `last_seen_at` is within `RIDER_ONLINE_WINDOW_SEC` (default `60s`). Riders silent longer than 60s are treated as offline.

---

## Race-Safe Dispatch Strategy (Highest Priority)

Invariants are enforced **inside PostgreSQL transactions and constraints**, never only in memory or Redis locks:

1. **One live offer per order**: partial unique index `uq_rider_offers_active_order ON rider_offers (order_id) WHERE status = 'OFFERED'`.
2. **One active assignment per order**: partial unique index `uq_order_assignments_active_order ON order_assignments (order_id) WHERE status = 'ACTIVE'`.
3. **Strict lock order**: every dispatch, accept, decline, status update, and expiry transaction locks the **`orders` row first**, then the **`riders` row** (`FOR UPDATE` / `FOR UPDATE SKIP LOCKED`), then the **`rider_offers` row**. This eliminates deadlocks.
4. **Capacity reservation**: before creating an offer (30s expiry), the rider row is locked and capacity usage is computed as `COUNT(active assignments) + COUNT(unexpired live offers)`. An offer is inserted only if `used < capacity`.
5. **Late acceptance**: accepting after `expires_at <= NOW()` marks the offer `EXPIRED`, commits that status (plus an outbox event to offer the next nearest eligible rider), and returns `409 OFFER_EXPIRED`.
6. **Duplicate queue deliveries & backoff**: BullMQ jobs are safely idempotent. If no rider is eligible, the order stays `READY` and retries with bounded exponential backoff (`2s` base up to `30s` max). Subsequent rider location pings can also trigger immediate retries for nearby waiting `READY` orders.

---

## Live Tracking (SSE) & ETA

- `GET /api/orders/:id/track` authenticates first (`Authorization: Bearer <jwt>` or `?token=<jwt>`).
- On connect, sends a `snapshot` event containing current truth (`status`, `payment_status`, `assigned_rider_id`, `rider_location`, `eta_seconds`).
- Supports reconnect via `Last-Event-ID`, replaying missed rows from `order_tracking_events`.
- Publishes live `status`, `offer`, `assigned`, `location`, and `payment` events via PostgreSQL outbox → Redis Pub/Sub → SSE.
- Sends periodic `: heartbeat` comments (`SSE_HEARTBEAT_MS`, default `15s`).
- ETA is behind the `EtaEstimator` interface using a road-adjusted haversine formula (`ETA_ROAD_FACTOR=1.35`, `ETA_AVERAGE_SPEED_KMH=22`, clamped `60s..7200s`), returning `null` until an assigned rider location exists. It does not claim turn-by-turn map precision.

---

## Grounded AI Support & Fallback

- `POST /api/support/ask` authorizes the caller **before** running internal tools:
  - `get_order_snapshot(order_id)`
  - `classify_delay(order_id)` → `payment`, `restaurant_prep`, `rider_search`, `rider_travel`, or `unknown` with timestamp evidence.
- When `OPENAI_API_KEY` is configured, only the JSON tool outputs are passed to the model (temperature `0`).
- When `OPENAI_API_KEY` is unset (or the API call fails), a deterministic template answer is built from the exact same tool outputs (`mode: "deterministic_fallback"`).

---

## Testing & Simulator

```bash
# Type check & compile
npm run typecheck
npm run build

# Unit tests (no DB/Redis required)
npm test

# Integration & race-safety tests (requires running Postgres/PostGIS + Redis)
npm run test:integration

# Load simulator (200 orders, 100 moving riders; requires EVAL_ACTORS_ENABLED=true)
npm run simulator
```

The simulator prints:
- Orders created & `READY`
- Offers accepted
- Active assignments
- Duplicate assignments (target: `0`)
- Capacity violations (target: `0`)

---

## Troubleshooting

- **`/ready` returns 503**: verify PostgreSQL (`postgis/postgis:16-3.4-alpine`) and Redis are running and reachable at `DATABASE_URL` / `REDIS_URL`.
- **`POST /api/eval/actors` returns 404**: set `EVAL_ACTORS_ENABLED=true` and restart the API process.
- **Webhook returns `401 INVALID_SIGNATURE`**: ensure the HMAC signs the **exact raw bytes** (`"<t>.<raw body>"`) with `PAYMENT_WEBHOOK_SECRET` and that timestamp `t` is within 300 seconds of server time.
- **Orders remain `READY`**: ensure the worker process (`npm run worker`) is running and at least one active, non-suspended rider sent a location ping within the last 60 seconds inside `DISPATCH_RADIUS_METERS`.
