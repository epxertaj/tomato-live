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

### Bonus implemented
- **Route batching**: a rider already holding a `READY` order from the same restaurant (with a nearby drop) is preferred if at most 300 m farther than the nearest rider.
- **Rate limiting**: per authenticated actor, per IP for anonymous requests (default 1200/min).

---

## Quick Start (Docker Compose)

1. Copy the environment example, then set `JWT_SECRET` and `BOOTSTRAP_ADMIN_PASSWORD`:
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
| `admin` | `BOOTSTRAP_ADMIN_EMAIL` (`admin@tomato.local`) | `BOOTSTRAP_ADMIN_PASSWORD` (required in production) | `00000000-0000-4000-8000-000000000001` |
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
| `GET /api/restaurants/:id/menu` | Public | Menu item IDs for ordering |
| `GET /api/ops/delays` | `admin` | Delay reason per active order |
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

## Location Storage

- `rider_locations` holds one row per rider, updated with an atomic upsert.
- Location pings are pushed to subscribers through Redis and are not stored as history.
- Riders silent for more than 60 s are excluded from dispatch.

---

## Dispatch Safety

- Dispatchers are serialized with a transaction-scoped advisory lock; order and rider rows are locked before writing.
- Partial unique indexes allow one live offer and one active assignment per order.
- Capacity counts active assignments plus unexpired offers.
- A late accept returns `409 OFFER_EXPIRED` and the order is offered again.
- A 5 s sweep expires overdue offers and retries waiting orders, so a lost queue job does not strand an order.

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
- When `GEMINI_API_KEY` is configured, support uses Gemini function calling through its OpenAI-compatible interface. The default model is `gemini-3.5-flash-lite`; set `GEMINI_MODEL` to change it. Gemini takes precedence if both providers are configured.
- OpenAI remains available through `OPENAI_API_KEY`. When no provider is configured or a model call fails, support returns a template built from the same tool outputs (`mode: "deterministic_fallback"`). For `mode: "llm"`, the model must call both tools and select the answer focus. Customer-facing facts and ETA are rendered from the order snapshot and delay results.

---

## Testing & Simulator

```bash
npm run typecheck
npm test                  # unit
npm run test:integration  # needs Postgres/PostGIS and Redis; skips or fails without them
npm run simulator         # 200 orders, 100 moving riders; set API_URL, needs EVAL_ACTORS_ENABLED=true
```

## Feature Status

| Feature | Status |
| --- | --- |
| M1 to M6 | Implemented |
| M7 AI support | Implemented; model tool calling needs `GEMINI_API_KEY` or `OPENAI_API_KEY`, otherwise template answers |
| G1 race tests, G2 simulator | Implemented |
| Batching, rate limiting | Implemented |
| Surge-aware assignment | Not implemented |

## AI Usage Log

| Tool | Used for |
| --- | --- |
| Gemini | Generated the initial codebase: database schema and migrations, order lifecycle and idempotency, payment webhook verification, rider dispatch and offers, live tracking (SSE), support endpoint, simulator, tests, Docker setup and README |
| Claude (Anthropic) | Audited the initial code; fixed offer expiry, the outbox relay, nearest-rider dispatch, rate limiting, validation and support tool calling; added menu and ops endpoints, recovery tests, a rewritten simulator and `ARCHITECTURE.md`; updated docs and guided deployment |
| OpenAI Codex | Updated the simulator with concurrent order processing, progress reporting, request and run time limits, filtering to orders created by the current run, and optional Gemini function calling |

**Verification:** A simulator run against the live deployment (5 riders, 5 orders) delivered all 5 orders, with no duplicate assignments or rider errors.

**Load verification:** The reported 100-rider, 300-order run delivered all 300 orders in 93 seconds with zero duplicate assignments, rider errors, or order errors.
---

## Troubleshooting

- **`/ready` returns 503**: verify PostgreSQL (`postgis/postgis:16-3.4-alpine`) and Redis are running and reachable at `DATABASE_URL` / `REDIS_URL`.
- **`POST /api/eval/actors` returns 404**: set `EVAL_ACTORS_ENABLED=true` and restart the API process.
- **Webhook returns `401 INVALID_SIGNATURE`**: ensure the HMAC signs the **exact raw bytes** (`"<t>.<raw body>"`) with `PAYMENT_WEBHOOK_SECRET` and that timestamp `t` is within 300 seconds of server time.
- **Orders remain `READY`**: ensure the worker process (`npm run worker`) is running and at least one active, non-suspended rider sent a location ping within the last 60 seconds inside `DISPATCH_RADIUS_METERS`.
