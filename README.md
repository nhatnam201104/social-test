# social-test

Minimal, dependency-free Node.js service used to bootstrap the **social-test CI/CD pipeline**
and its SOP Git sync. It exposes two pure functions that the rest of the platform can import:

| Export | Contract |
| --- | --- |
| `getHealthStatus()` | `{ service: "social-test", status: "ok", timestamp: "<ISO-8601 UTC>" }` |
| `formatPostSummary(title, author)` | `"<title> by <author>"` (trims input, falls back to `Unknown author`, throws `TypeError` on invalid input) |

## Requirements

- Node.js >= 20 (built-in test runner, native ESM). No `npm install` step — the package has
  **zero runtime and dev dependencies**.

## Run the tests

```bash
node --test          # same as: npm test
```

Expected result: all tests pass, exit code `0`.

Quick manual smoke check:

```bash
node --input-type=module -e "import { getHealthStatus, formatPostSummary } from './src/health.js'; console.log(getHealthStatus(), formatPostSummary('Hello world', 'Alice'));"
```

## Layout

```
.
├── .github/workflows/ci.yml        # GitHub Actions: node --test on push + pull_request
├── package.json                    # name=social-test, type=module, scripts.test=node --test
├── src/health.js                   # getHealthStatus(), formatPostSummary()
├── test/health.test.js             # node:test + node:assert/strict unit tests
├── sops/social-test-cicd-sop.md    # SOP: CI/CD pipeline & SOP Git sync
└── README.md
```

## CI

`.github/workflows/ci.yml` runs on every `push` and `pull_request` (and `workflow_dispatch`):

1. `actions/checkout` + `actions/setup-node` (Node 20.x and 22.x matrix).
2. Guard: all six required scaffold files must exist and be non-empty.
3. `npm test` → `node --test`.
4. Health-service smoke check (Node 22.x leg).

The workflow only needs `contents: read`; no secrets, no publishing, no external services.

## SOP

The operational runbook for this pipeline lives in
[`sops/social-test-cicd-sop.md`](sops/social-test-cicd-sop.md): scope, the three execution
steps (bootstrap → 0-token CI gate → commit/PR sync), gate rules, and verification commands
for the bound repository <https://github.com/nhatnam201104/social-test.git>.

## License

UNLICENSED — internal MSW Team Server project.

---

## Monorepo & Local Development (Microservices Foundation)

This repository is organized as an `npm workspaces` monorepo (`packages/*`, `services/*`) while
preserving the zero-dependency root health baseline above.

### Workspace Layout

- `packages/common` (`@social/common`) — shared structured logger (`pino` with automatic redaction),
  standardized `AppError` / HTTP error envelope, liveness & readiness healthcheck helpers, and
  Zod-based configuration loader.
- `packages/service-kit` (`@social/service-kit`) — the Fastify 5 server toolkit every service reuses:
  app factory with request-id + redacting logger + standard error envelope, `/health`, `/ready`,
  `/openapi.json` (OpenAPI 3.1 generated from Zod v4 schemas) and graceful shutdown.
- `services/auth-user-service` (`@social/auth-user-service`, port `3001`, DB `auth_db`) — the auth &
  user profile service: scrypt password hashing, JWT access/refresh tokens with rotation,
  revocation and reuse detection, plus public/own profile endpoints.
- `services/` — microservices added incrementally from Phase 1 onward.
- `infra/docker-compose.yml` — local PostgreSQL 16 (Database-per-Service: `auth_db`, `graph_db`,
  `post_db`, `interact_db` with isolated roles via `infra/postgres/init-dbs.sh`) and Redis 7.
- `.github/workflows/ci-workspaces.yml` — runs `lint`, `typecheck`, `build`, `test:all`,
  Docker Compose config validation, and `gitleaks` secret scanning on every push & PR.

### Local Setup

1. Copy the placeholder environment file (never commit `.env`):

   ```bash
   cp .env.example .env
   ```

2. Install dependencies and verify all workspaces:

   ```bash
   npm install
   npm run lint
   npm run typecheck
   npm run build
   npm run test:all
   ```

3. Start local PostgreSQL & Redis (and wait until healthy):

   ```bash
   npm run docker:up
   ```

4. Stop local infrastructure (add `:reset` to wipe volumes):

   ```bash
   npm run docker:down
   ```

5. Run local secret scan with `gitleaks` via Docker (no license required):

   ```bash
   docker run --rm -v "$PWD:/repo" zricethezav/gitleaks:v8.24.2 detect --source=/repo --verbose --redact
   ```

## Verify the Foundation

Đợt 0 (monorepo foundation) ships a single local gate that re-runs the foundation Finish
Conditions and exits non-zero on the first red step. Use it before opening a PR:

```bash
bash scripts/verify-foundation.sh     # or: npm run verify:foundation
docker compose -f infra/docker-compose.yml config -q
```

The script covers `npm ci` → `lint` → `typecheck` → `build` → `test:all`, the Docker Compose
config/runtime proof, the repository invariants (frozen foundation files, append-only docs,
scope guards) and `gitleaks`. Steps that cannot run locally (no Docker daemon, no `gitleaks`)
are reported as `SKIP` — the corresponding GitHub Actions jobs are authoritative for those.

Reference documents:

- [`docs/plan/phase-1-plan.md`](docs/plan/phase-1-plan.md) — the approved 8-đợt master plan
  (services & ports, database-per-service, the five locked decisions, technical debt).
- [`sops/social-test-delivery-sop.md`](sops/social-test-delivery-sop.md) — the 6-step delivery
  SOP (Plan → Duyệt → Implement → Gate 0-token → PR/Merge → Xác nhận) with the forbidden zone
  and the Release Manager merge gate.

## Shared Toolkit (`@social/service-kit`)

`packages/service-kit` wraps Fastify 5 around `@social/common` so no service has to re-implement
the cross-cutting concerns. Import it and you get:

| Concern | Behaviour |
| --- | --- |
| **Server factory** | `createServer({ serviceName, port, … })` builds the app, body limit `16 KiB`, and exposes `listen()` / idempotent `close()`; `registerGracefulShutdown()` traps `SIGINT`/`SIGTERM`, drains once, and force-exits (`1`) on a second signal or after `SHUTDOWN_TIMEOUT_MS`. |
| **Structured logging** | `pino` JSON with `service` on every line and `redact` (default `[REDACTED]`) for `password`, `passwordHash`, `password_hash`, `authorization`, `cookie`, `token`, `accessToken`, `refreshToken`, `secret`, plus `*.<field>` variants. Request bodies are never logged. |
| **Request-ID** | Accepts `x-request-id` only when it matches `[A-Za-z0-9._-]{1,128}`; otherwise generates a UUID (never trusts the raw header). Echoes it in the response header, binds it to every log line (`requestId`) and to `ErrorEnvelope.error.requestId`. |
| **Error handler** | Normalises `AppError` → its own status/code, `ZodError` (v4) → `400 VALIDATION_ERROR` with per-field `details`, Fastify 4xx → generic client message; every 5xx becomes `500 INTERNAL_ERROR` / `"Internal server error"` with **no stack, no driver text, no secret** (the full error only reaches the server log). |
| **Zod v4 env config** | `serviceConfigSchema` (NODE_ENV, SERVICE_NAME, HOST, PORT, LOG_LEVEL, DATABASE_URL, pool/timeout knobs), `jwtConfigSchema` (secrets ≥ 32 chars, TTLs), `createServiceConfigSchema({ … })` to extend per service, and `loadServiceConfig()` → `ConfigError` listing field paths only (never values). |
| **Standard endpoints** | `GET /health` (liveness), `GET /ready` (readiness — `200` when every dependency probe passes, `503` `degraded` with a per-dependency `checks` map otherwise), `GET /openapi.json` (OpenAPI **3.1.0**, generated with Zod v4's native `z.toJSONSchema()` — no `zod-to-json-schema`, no `@fastify/swagger`). |

```ts
import { createServer, registerGracefulShutdown } from '@social/service-kit';

const server = createServer({
  serviceName: 'my-service',
  port: 3002,
  readinessChecks: { postgres: async () => { await db.ping(); } },
});
registerGracefulShutdown(server, { timeoutMs: 10_000, logger: server.logger });
await server.listen();
```

## auth-user-service (`:3001`, `auth_db`)

`services/auth-user-service` owns the `auth_db` PostgreSQL database (Database-per-Service) and
publishes the auth + profile API used by the gateway in Đợt 1b-ii.

### API

| Method & path | Auth | Description |
| --- | --- | --- |
| `POST /api/v1/auth/register` | — | Create the account and return `201` with a fresh token pair. Duplicate email/username → `409 CONFLICT`. |
| `POST /api/v1/auth/login` | — | Log in with `identifier` (email **or** username) + password. Unknown user and wrong password return the same `401` message. |
| `POST /api/v1/auth/refresh` | — | Rotate the refresh token: the presented token is revoked, a new pair in the **same family** is issued. Replaying an already-rotated token revokes the whole family → `401`. |
| `POST /api/v1/auth/logout` | Bearer access | Revoke the session's token family (`{ "revoked": n }`); `allSessions: true` revokes every session. |
| `GET /api/v1/users/me` | Bearer access | Own profile (includes `email`, never the password hash). |
| `GET /api/v1/users/:idOrUsername` | — | Public profile by **UUID or username** (no email, no internal fields). |
| `GET /health`, `GET /ready`, `GET /openapi.json` | — | Standard toolkit endpoints; `/ready` pings `auth_db`. |

### Security model

- **Passwords** — `scrypt` from `node:crypto` (`N=16384, r=8, p=1`, 16-byte random salt, 64-byte key),
  stored as `scrypt$N$r$p$salt$hash` and compared with `timingSafeEqual`. No native build step.
- **Tokens** — JWT HS256 via `jose`. Access token `900s` with `scope=access`; refresh token
  `1 209 600s` (14 days) with `scope=refresh` and a `jti`. Different secrets per scope, and the
  verifier checks the scope, so a refresh token can never authenticate a request.
- **Rotation & reuse detection** — the database stores `sha256(refreshToken)` (never the token) with
  `family_id` / `replaced_by_id`. A successful refresh atomically claims the row
  (`revoked_at IS NULL`) and links the successor; a second use of the same token is treated as
  reuse → the whole family is revoked (`revoked_reason = 'reuse_detected'`) and the caller gets `401`.
- **No leakage** — `toPublicUser()` / `toPublicProfile()` are the only shapes crossing HTTP; the
  logger redacts credentials, and tests assert the response and log streams contain no
  `passwordHash`, `scrypt$` marker or token.

### Migrations

```bash
npm run db:migrate:auth     # applies migrations/*.sql to AUTH_DATABASE_URL (advisory-locked)
```

`migrations/001_init_auth_schema.sql` is **idempotent** (`CREATE TABLE/INDEX IF NOT EXISTS`; no
`DO $$` blocks, triggers or extensions) and the runner records each applied file in
`schema_migrations` inside the same transaction, so replaying it (or booting several replicas) is
safe. The service also runs pending migrations on boot unless `RUN_MIGRATIONS_ON_BOOT=false`.

### Environment

| Variable | Placeholder in `.env.example` | Purpose |
| --- | --- | --- |
| `AUTH_DATABASE_URL` | `postgresql://auth_svc:local_dev_auth_pass@localhost:5432/auth_db` | `auth_db` connection (the only DB this service touches) |
| `AUTH_SERVICE_PORT` / `AUTH_SERVICE_HOST` / `AUTH_SERVICE_NAME` | `3001` / `0.0.0.0` / `auth-user-service` | Listen configuration |
| `AUTH_SERVICE_BASE_URL` | `http://localhost:3001` | Public base URL (used by the gateway in 1b-ii) |
| `AUTH_DATABASE_POOL_MAX` | `10` | Pool size |
| `JWT_ACCESS_SECRET` / `JWT_REFRESH_SECRET` | `change-me-local-dev-*` | HS256 secrets, **≥ 32 characters**, placeholders only |
| `JWT_ACCESS_TTL_SECONDS` / `JWT_REFRESH_TTL_SECONDS` | `900` / `1209600` | Token lifetimes |

The `AUTH_*` names are accepted as aliases of the generic toolkit names (`DATABASE_URL`, `PORT`,
`HOST`, `SERVICE_NAME`, …), so the same `.env` serves the service and the toolkit.

### Run & test

```bash
cp .env.example .env            # then replace the placeholders (never commit .env)
npm run docker:up               # PostgreSQL 16 (auth_db + auth_svc) and Redis
npm run db:migrate:auth         # idempotent migration
npm run dev:auth                # :3001, /health /ready /openapi.json
npm run test:all                # in-process tests (pg-mem + fastify.inject) — no DB needed
AUTH_TEST_DATABASE_URL=postgresql://auth_svc:local_dev_auth_pass@localhost:5432/auth_db \
  npm run test:auth:pg          # opt-in proof against real PostgreSQL (skipped when unset)
```

## api-gateway (`:3000`, Redis `:6379`)

`services/api-gateway` is the single public entry point for `social-test` (Đợt 1b-ii), built on
`@social/common` and `@social/service-kit`. It owns no PostgreSQL database; it verifies JWT access
tokens, enforces Redis-backed fixed-window rate limits, strips spoofed client identity headers and
proxies authenticated and public requests to upstream microservices.

### Routing & Security

| Method & path | Auth (gateway) | Rate-limit scope | Upstream |
| --- | --- | --- | --- |
| `POST /api/v1/auth/register` | Public | `ip` | `auth-user-service` (`:3001`) |
| `POST /api/v1/auth/login` | Public | `ip` | `auth-user-service` (`:3001`) |
| `POST /api/v1/auth/refresh` | Public | `ip` | `auth-user-service` (`:3001`) |
| `POST /api/v1/auth/logout` | Bearer JWT (`scope=access`) | `user` (fallback `ip` on 401) | `auth-user-service` (`:3001`) |
| `GET /api/v1/users/me` | Bearer JWT (`scope=access`) | `user` (fallback `ip` on 401) | `auth-user-service` (`:3001`) |
| `GET /api/v1/users/:idOrUsername` | Public (`me` variants protected) | `ip` | `auth-user-service` (`:3001`) |
| `GET /health`, `GET /ready`, `GET /openapi.json` | — | Exempt | Gateway local (`/ready` checks Redis + `auth-user-service`) |

- **Header sanitization (ADR-0002)** — an unconditional `onRequest` hook strips every client-supplied
  `x-user-*` and `x-internal-*` header (case-insensitive) on all routes. Only after HS256 JWT
  verification succeeds (`scope=access`, `iss`, `aud`, `exp`, `sub`, `jti`) does the gateway attach
  trusted `x-user-id`, `x-user-roles` and `x-internal-request: true` headers from verified claims.
- **Redis rate limit (ADR-0003)** — atomic Lua fixed-window counter (`INCR` + `PEXPIRE` + `PTTL`)
  under the `social:ratelimit:{scope}:{identifier}` namespace. Emits `X-RateLimit-Limit`,
  `X-RateLimit-Remaining`, `X-RateLimit-Reset` on `/api/v1/*`, returning `429` (`RATE_LIMITED`
  `ErrorEnvelope`) with `Retry-After` when exceeded. Defaults to ADR-0003 controlled `fail-open`
  with warning log and degraded counter when Redis is unreachable (configurable to `fail-closed`
  returning `503`).
- **Upstream proxy** — uses Node's built-in `fetch` with configurable timeout (`UPSTREAM_TIMEOUT_MS`),
  propagates `x-request-id`, filters hop-by-hop headers, guards against origin escapes and maps
  upstream outages to `503 SERVICE_UNAVAILABLE`.

### Run & E2E verification

```bash
npm run docker:up       # PostgreSQL 16 + Redis 7
npm run db:migrate:auth # idempotent auth_db migrations
npm run dev:auth        # auth-user-service on :3001
npm run dev:gateway     # api-gateway on :3000
npm run e2e:gateway     # 12-step live E2E suite through :3000 (including Redis 429)
```

In GitHub Actions, the `e2e-gateway` job in `.github/workflows/ci-workspaces.yml` runs the full
live stack and uploads `e2e-gateway-evidence` (`e2e-gateway-evidence.mp4` + `e2e-gateway-log.txt`)
as a CI artifact.


## social-graph-service (`:3002`, `graph_db`)

`services/social-graph-service` is the social graph of `social-test` (Đợt 2): it owns the directed
`follows` edges of `graph_db` (role `graph_svc`, Database-per-Service per ADR-0001), caches the
follower/following counters in Redis and publishes `user.followed` / `user.unfollowed` on the Redis
Stream `social:events:v1` through a transactional outbox (ADR-0003). It is built on `@social/common`
and `@social/service-kit`, exactly like `auth-user-service`.

### API

| Method & path | Auth | Success | Notes |
| --- | --- | --- | --- |
| `POST /api/v1/follows` | ✅ `x-user-id` | `201` new / `200` replay | Body `{ "followeeId": "<uuid>" }`; follower is the trusted `x-user-id`. Idempotent: a replay returns the same record and emits **no** second event. |
| `DELETE /api/v1/follows/:followeeId` | ✅ | `204` | Unfollow idempotent: a missing edge is still `204` and emits nothing. |
| `GET /api/v1/users/:userId/followers` | ✅ | `200` `PaginatedResponse<FollowUser>` | Keyset `(created_at DESC, follower_id DESC)`, `limit` 1–100 (default 20). |
| `GET /api/v1/users/:userId/following` | ✅ | `200` `PaginatedResponse<FollowUser>` | Keyset `(created_at DESC, followee_id DESC)`. |
| `GET /api/v1/users/:userId/follow-stats` | ✅ | `200` `{ followers, following }` | Redis cache first (`social:graph:follow-stats:<userId>`), database fallback. |
| `GET /health`, `GET /ready`, `GET /openapi.json` | — | `200` / `503` | `/ready` checks the real `graph_db` **and** Redis; OpenAPI 3.1 is generated from the Zod schemas. |

`/api/v1/follows` through the gateway (`:3000`) is JWT-protected, rate limited per user and forwards
trusted `x-user-id` / `x-user-roles` / `x-internal-request` headers (ADR-0002). The graph service
never verifies a JWT itself.

### Errors & invariants

- Self-follow (`followerId == followeeId`) ⇒ `400 BAD_REQUEST` (also blocked by a DB `CHECK`).
- Unknown `followeeId` ⇒ `404 NOT_FOUND`, verified over **HTTP** against `auth-user-service`
  (`GET /api/v1/users/:id`) — never by a cross-database join. Upstream unreachable/5xx ⇒
  `503 SERVICE_UNAVAILABLE`.
- Missing `x-user-id` on any business route ⇒ `401 UNAUTHORIZED`.
- `:userId` is a **UUID** only; the `me` alias answers `400 VALIDATION_ERROR` (`400`/`404` for a
  malformed path, per the router). All errors use the shared `ErrorEnvelope`.
- Redis failures **fail open** (ADR-0003 §2): `follow-stats` counts from `graph_db` and logs a
  `warn`; the cache is invalidated on every real follow/unfollow and bounded by a TTL.

### Events (`social:events:v1`)

Both events follow `docs/contracts/events-v1.schema.json` 100 %: `eventId`, `eventType`, `version`,
`occurredAt`, `requestId`, `producer` (`social-graph-service`) and `payload`.

| Event | Payload |
| --- | --- |
| `user.followed` | `{ followId, followerId, followeeId, followedAt }` |
| `user.unfollowed` | `{ followerId, followeeId, unfollowedAt }` |

The `outbox_events` row is written in the **same transaction** as the `follows` row, so a committed
follow always has its event. The relay `XADD`s (`MAXLEN ~ 100000`) and stamps `published_at` only
after the write succeeds; a Redis outage therefore delays an event instead of losing it, and
consumers dedupe on `eventId` (`processed_events`).

### Migrations & environment

```bash
npm run db:migrate:graph   # idempotent graph_db migrations (advisory lock 0x47525048)
npm run dev:graph          # social-graph-service on :3002
npm run dev:gateway        # api-gateway on :3000 (proxies /api/v1/follows & /api/v1/users/:id/*)
```

| Variable | Default | Purpose |
| --- | --- | --- |
| `GRAPH_DATABASE_URL` | — | `graph_db` DSN (role `graph_svc`); the only database this service touches. |
| `REDIS_URL` | — | Cache + Redis Streams. |
| `AUTH_SERVICE_URL` | `http://localhost:3001` | Existence probe for `followeeId` (no cross-DB join). |
| `GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS` | `30` | `follow-stats` cache TTL (`0` disables caching). |
| `OUTBOX_RELAY_ENABLED` / `OUTBOX_POLL_INTERVAL_MS` / `OUTBOX_BATCH_SIZE` | `true` / `1000` / `100` | Outbox relay tuning. |
| `GRAPH_SERVICE_URL` | `http://localhost:3002` | Gateway → graph service upstream. |

### Run & test

```bash
npm run test:all                                    # unit + integration (pg-mem, no DB/Redis needed)
GRAPH_TEST_DATABASE_URL=postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db \
  npm run test:graph:pg                             # opt-in proof against real PostgreSQL 16
```
