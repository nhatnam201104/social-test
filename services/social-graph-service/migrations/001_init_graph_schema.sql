-- ============================================================================
-- graph_db schema — social-graph-service (Đợt 2, port 3002, role graph_svc)
--
-- Source of truth: docs/contracts/sql/graph_db.sql (§5 of
-- docs/contracts/phase-1-service-contracts.md). Kept byte-for-byte equivalent in
-- intent: same tables, same constraints, same indexes.
--
-- Idempotent by construction: every statement is CREATE ... IF NOT EXISTS, so the
-- file can be replayed on an existing database (the unit suite replays it twice).
-- Deliberately avoided, to stay portable across the supported engines:
--   * DO $$ ... $$ blocks (pg-mem cannot plan them),
--   * triggers / generated columns / non-default extensions (UUIDs are generated
--     in the application with randomUUID()).
--
-- Scope: THIS DATABASE ONLY. Database-per-Service (ADR-0001) forbids foreign keys
-- or joins that cross into auth_db / post_db / interact_db. `follower_id` and
-- `followee_id` are UUIDs WITHOUT a foreign key: existence of a user is verified
-- over HTTP against auth-user-service, never by a cross-database join.
--
-- Secrets: none. Passwords never live in DDL — the service reads
-- GRAPH_DB_PASSWORD / GRAPH_DATABASE_URL from the environment.
-- ============================================================================

-- Bookkeeping for the migration runner. The runner inserts one row per file, in the
-- same transaction as the DDL, so a crash mid-file leaves no bookkeeping behind.
CREATE TABLE IF NOT EXISTS schema_migrations (
    id         text        PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);

-- -----------------------------------------------------------------------------
-- follows — directed social edge (follower -> followee).
-- One row per (follower_id, followee_id) makes POST /api/v1/follows idempotent:
-- a repeated call hits the primary key and returns 200 instead of creating a
-- duplicate edge, and therefore emits no second user.followed event.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS follows (
    follower_id uuid        NOT NULL,
    followee_id uuid        NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT follows_pkey PRIMARY KEY (follower_id, followee_id),
    CONSTRAINT follows_no_self_follow CHECK (follower_id <> followee_id)
);

-- "who follows me" — followers list ordered by the keyset (created_at, follower_id).
CREATE INDEX IF NOT EXISTS follows_followee_created_idx
    ON follows (followee_id, created_at DESC, follower_id DESC);

-- "who do I follow" — following list ordered by the keyset (created_at, followee_id).
CREATE INDEX IF NOT EXISTS follows_follower_created_idx
    ON follows (follower_id, created_at DESC, followee_id DESC);

-- -----------------------------------------------------------------------------
-- outbox_events — transactional outbox of the producer side (contract §4).
-- Written in the SAME transaction as the follows row, then relayed to the Redis
-- Stream `social:events:v1` by the outbox relay. Guarantees zero lost events.
-- `payload` holds the JSON of the `payload` object of the envelope v1.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_events (
    event_id      uuid        NOT NULL PRIMARY KEY,
    event_type    varchar(64) NOT NULL,
    event_version smallint    NOT NULL DEFAULT 1,
    aggregate_id  uuid        NOT NULL,
    request_id    varchar(128) NOT NULL,
    producer      varchar(64) NOT NULL DEFAULT 'social-graph-service',
    payload       jsonb       NOT NULL,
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
-- event_id is the idempotency key: INSERT ... ON CONFLICT DO NOTHING; zero affected
-- rows means the event was already handled, so the consumer XACKs and skips.
-- Kept per service database, never shared.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS processed_events (
    event_id     uuid        NOT NULL PRIMARY KEY,
    event_type   varchar(64) NOT NULL,
    consumer     varchar(128) NOT NULL,
    processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS processed_events_processed_at_idx
    ON processed_events (processed_at);
