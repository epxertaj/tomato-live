# Architecture

## Diagram

```mermaid
flowchart LR
  C[Customer / Restaurant / Rider] -->|HTTP| API[Fastify API]
  PP[Payment provider] -->|signed webhook| API
  API -->|transaction| DB[(PostgreSQL + PostGIS)]
  DB -->|outbox rows| W[Worker]
  W -->|jobs| R[(Redis: BullMQ + Pub/Sub)]
  R --> W
  W -->|offers, expiry, sweep| DB
  W -->|status events| R
  API -->|location events| R
  R -->|Pub/Sub| SSE[SSE stream] --> C
  API -->|tool results| LLM[LLM, optional]
```

One codebase. It runs as separate API and worker processes (Compose) or as one (`dist/all.js`).

## Data model

```mermaid
erDiagram
  users ||--o{ restaurants : owns
  users ||--o| riders : is
  users ||--o{ orders : places
  restaurants ||--o{ menu_items : has
  restaurants ||--o{ orders : receives
  orders ||--o{ order_items : contains
  orders ||--o{ order_status_history : logs
  orders ||--o{ rider_offers : offered
  orders ||--o{ order_assignments : assigned
  orders ||--o{ payment_events : paid_by
  riders ||--o| rider_locations : "latest position"
  riders ||--o{ rider_offers : receives
  riders ||--o{ order_assignments : carries
```

Also: `order_idempotency_keys`, `order_tracking_events`, `outbox_events`.

## Trade-offs

| Decision | Gain | Cost |
| --- | --- | --- |
| Postgres is the source of truth for offers and capacity | Invariants survive a Redis loss | More database load |
| One global dispatch lock | Simple, deadlock-free, never skips the nearest rider | Dispatch throughput is capped by one transaction at a time |
| Transactional outbox | Events are not lost between commit and publish | Up to 500 ms delay, at-least-once delivery |
| Location events are not stored | Database does not grow with pings | A reconnecting client gets the latest position only |
| 5 s sweep | Recovers lost jobs and stranded orders | Periodic queries |
| Haversine ETA with road factor | No external map service | Ignores traffic and batch stops |

## Scaling location writes

Each ping is one upsert plus two indexed reads. Next steps at higher volume: move latest positions to Redis GEO, batch writes, and partition by city.

## Known limits

- No surge-aware assignment.
- ETA is missing after pickup if the order has no delivery location.
- A rider who declines an order is not offered it again.
