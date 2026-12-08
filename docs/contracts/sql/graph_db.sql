-- =============================================================================
-- graph_db — reference DDL for `social-graph-service` (Đợt 2, port 3002)
-- Owner role : graph_svc
-- Idempotent : every statement below is safe to re-run (CREATE ... IF NOT EXISTS,
--              CREATE INDEX ... IF NOT EXISTS). No DROP, no data mutation.
-- Scope      : THIS DATABASE ONLY. Database-per-Service forbids foreign keys or
--              joins that cross into auth_db / post_db / interact_db.
-- Secrets    : none. Passwords never live in DDL — the service reads
--              GRAPH_DB_PASSWORD / GRAPH_DATABASE_URL from the environment.
-- Contract   : docs/contracts/phase-1-service-contracts.md §3.1 and §5
-- =============================================================================

-- -----------------------------------------------------------------------------
-- follows — directed social edge (follower -> followee).
-- A single row per (follower_id, followee_id) makes POST /api/v1/follows
-- idempotent: the second call hits the primary key and returns 200 instead of
-- creating a duplicate edge (and emits no second user.followed event).
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS follows (
  follower_id uuid NOT NULL,
  followee_id uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT follows_pkey PRIMARY KEY (follower_id, followee_id),
  CONSTRAINT follows_no_self_follow CHECK (follower_id <> followee_id)
);

-- "who follows me" — followers list ordered by keyset (created_at, follower_id).
CREATE INDEX IF NOT EXISTS follows_followee_created_idx
  ON follows (followee_id, created_at DESC, follower_id DESC);

-- "who do I follow" — following list ordered by keyset (created_at, followee_id).
CREATE INDEX IF NOT EXISTS follows_follower_created_idx
  ON follows (follower_id, created_at DESC, followee_id DESC);

-- -----------------------------------------------------------------------------
-- outbox_events — transactional outbox of the producer side (see contract §4).
-- Written in the SAME transaction as the follows row, then relayed to the Redis
-- Stream `social:events:v1` by the outbox worker. Guarantees zero lost events.
-- payload holds the JSON of the `payload` object of the envelope v1.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id      uuid NOT NULL PRIMARY KEY,
  event_type    varchar(64) NOT NULL,
  event_version smallint NOT NULL DEFAULT 1,
  aggregate_id  uuid NOT NULL,
  request_id    varchar(128) NOT NULL,
  producer      varchar(64) NOT NULL DEFAULT 'social-graph-service',
  payload       jsonb NOT NULL,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz NULL,
  CONSTRAINT outbox_events_event_type_chk
    CHECK (event_type IN ('user.followed', 'user.unfollowed')),
  CONSTRAINT outbox_events_version_chk CHECK (event_version = 1)
);

-- Relay worker poll: unpublished rows in insertion order.
CREATE INDEX IF NOT EXISTS outbox_events_unpublished_idx
  ON outbox_events (occurred_at)
  WHERE published_at IS NULL;

-- -----------------------------------------------------------------------------
-- processed_events — consumer-side idempotency ledger (contract §4).
-- event_id is the idempotency key: `INSERT ... ON CONFLICT DO NOTHING`; zero
-- affected rows means the event was already handled, so the consumer XACKs and
-- skips. Kept per service database, never shared.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS processed_events (
  event_id     uuid NOT NULL PRIMARY KEY,
  event_type   varchar(64) NOT NULL,
  consumer     varchar(128) NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS processed_events_processed_at_idx
  ON processed_events (processed_at);
