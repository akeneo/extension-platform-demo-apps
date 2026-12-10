# Extension Platform Node.js Test App

Node.js/TypeScript port of the Symfony marketplace test app. Built to run side-by-side
on Upsun so the two stacks can be compared for cost, scaling, and resource usage.

## Stack

| Layer | Technology |
|---|---|
| Runtime | Node.js 22 |
| HTTP | Express 4 |
| Templates | Nunjucks (Twig-compatible) |
| ORM | Prisma 5 |
| Database | PostgreSQL 15 |
| Queue | BullMQ (Redis-backed) |
| Cache | ioredis with manual tag invalidation |

## Key architecture decisions vs the Symfony app

- **Queue transport**: BullMQ uses Redis for job storage (no `messenger_messages` table).
  Sync status is read from BullMQ job counts (`waiting`, `active`, `delayed`).
- **Cache invalidation**: Tag-aware cache simulated with Redis sets — each key is added to
  a per-tag set, and `cacheInvalidateTags` deletes all members of that set.
- **Token cache**: Akeneo access token stored directly in Redis with a 3500s TTL
  (matching the Symfony `AkeneoTokenProvider`).
- **Worker**: `src/workers/syncWorker.ts` → compiled to `dist/workers/syncWorker.js`,
  run as a separate Upsun worker container.
- **Raw body**: Express captures the raw request body before JSON parsing so HMAC
  signatures can be verified against the original bytes.

## Environment variables

```
DATABASE_URL         postgresql://... (set automatically by Upsun relationship)
REDIS_URL            redis://...      (set automatically by Upsun relationship)
AKENEO_BASE_URL
AKENEO_CLIENT_ID
AKENEO_CLIENT_SECRET
AKENEO_USERNAME
AKENEO_PASSWORD
AKENEO_IMAGE_ATTRIBUTE   comma-separated attribute codes
AKENEO_LABEL_ATTRIBUTE
AKENEO_DESCRIPTION_ATTRIBUTE
AKENEO_SYNC_SECRET       HMAC-SHA512 secret(s) for Action UI Extension, comma-sep
AKENEO_WEBHOOK_SECRET    HMAC-SHA256 secret(s) for Event Platform webhook, comma-sep
PRICE_API_URL
APP_PUBLIC_URL           required — public https URL of the app (webhook + notifications)
EVENT_PLATFORM_URL       https://event.prd.sdk.akeneo.cloud/api/v1
EVENT_PLATFORM_EVENTS    comma-sep event types (default com.akeneo.pim.v1.product.updated)
EVENT_PLATFORM_TECHNICAL_EMAIL
AUTO_RECOVERY_ENABLED    true  — supervisor resumes a system-suspended subscription
AUTO_REPLAY_ENABLED      true  — supervisor replays events captured during a suspension
AUTO_RECREATE            false — recreate the subscription if the platform lost it
SUPERVISOR_INTERVAL_MS   60000
RECOVERY_MAX_BACKLOG     500   — max queue backlog to consider the app healthy
WEBHOOK_BACKPRESSURE_BACKLOG 5000 — queue depth above which the webhook answers 429
PRODUCT_IMAGES_DIR   /var/product-images
PORT                 3000
```

## Akeneo Event Platform

The app manages its own Event Platform subscription (Subscription screen):

- `src/services/eventPlatformClient.ts` — Event Platform API (subscriber, subscription,
  suspend/resume, replay, platform logs), authenticated with the PIM connection token.
- `src/routes/webhook.ts` — `POST /webhook/product-updated`: HMAC check, saves each event
  in `event_log`, dedups by event id, flags replayed events, queues a sync; answers 429
  (never 5xx) on backpressure or failure so the platform redelivers.
- `src/routes/notifications.ts` — `POST /webhook/notifications` (suspended / revoked /
  resumed) and `GET /health`.
- `src/services/subscriptionRecovery.ts` + `src/workers/supervisor.ts` — runs in the
  worker every minute under a Postgres advisory lock: polls the status, resumes after a
  health check with backoff, replays captured events and follows the replay.
- Screens: `/subscription`, `/subscription/logs` (app journal + platform logs),
  `/events` (received events and the sync each triggered).

## Local dev

```bash
# Start PostgreSQL + Redis
docker compose up -d

# Install dependencies and generate Prisma client
npm install
npx prisma generate
npx prisma migrate deploy

# Run the app
npm run dev

# Run the worker (separate terminal)
npm run worker:dev
```
