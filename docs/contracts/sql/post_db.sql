-- =============================================================================
-- post_db — reference DDL for `post-feed-service` (Đợt 3, port 3003)
-- Owner role : post_svc
-- Idempotent : every statement below is safe to re-run (CREATE ... IF NOT EXISTS,
--              CREATE INDEX ... IF NOT EXISTS). No DROP, no data mutation.
-- Scope      : THIS DATABASE ONLY. Database-per-Service forbids foreign keys or
--              joins that cross into auth_db / graph_db / interact_db. The
--              timeline is built fan-out-on-read over HTTP to social-graph-service.
-- Secrets    : none. Passwords never live in DDL — the service reads
--              POST_DB_PASSWORD / POST_DATABASE_URL from the environment.
-- Contract   : docs/contracts/phase-1-service-contracts.md §3.2 and §5
-- =============================================================================

-- -----------------------------------------------------------------------------
-- posts — author-owned content. author_id is a plain uuid reference to
-- auth-user-service: deliberately NOT a foreign key because the target lives in
-- another service database. Soft delete keeps the row so events stay replayable.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS posts (
  id          uuid NOT NULL PRIMARY KEY,
  author_id   uuid NOT NULL,
  content     text NOT NULL,
  visibility  varchar(16) NOT NULL DEFAULT 'public',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  deleted_at  timestamptz NULL,
  CONSTRAINT posts_content_len_chk CHECK (char_length(content) BETWEEN 1 AND 5000),
  CONSTRAINT posts_visibility_chk CHECK (visibility IN ('public', 'followers'))
);

-- Timeline / user posts keyset pagination: (author_id, created_at) DESC, id DESC.
CREATE INDEX IF NOT EXISTS posts_author_created_idx
  ON posts (author_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

-- Global timeline fallback (public posts) ordered by the same keyset.
CREATE INDEX IF NOT EXISTS posts_created_idx
  ON posts (created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- outbox_events — transactional outbox of the producer side (see contract §4).
-- Inserted in the SAME transaction as the posts row (post.created) or the soft
-- delete update (post.deleted), then relayed to Redis Stream `social:events:v1`.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id      uuid NOT NULL PRIMARY KEY,
  event_type    varchar(64) NOT NULL,
  event_version smallint NOT NULL DEFAULT 1,
  aggregate_id  uuid NOT NULL,
  request_id    varchar(128) NOT NULL,
  producer      varchar(64) NOT NULL DEFAULT 'post-feed-service',
  payload       jsonb NOT NULL,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz NULL,
  CONSTRAINT outbox_events_event_type_chk
    CHECK (event_type IN ('post.created', 'post.deleted')),
  CONSTRAINT outbox_events_version_chk CHECK (event_version = 1)
);

CREATE INDEX IF NOT EXISTS outbox_events_unpublished_idx
  ON outbox_events (occurred_at)
  WHERE published_at IS NULL;

-- -----------------------------------------------------------------------------
-- processed_events — consumer-side idempotency ledger (contract §4).
-- post-feed-service consumes user.followed / user.unfollowed to invalidate the
-- cached timeline of the affected follower.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS processed_events (
  event_id     uuid NOT NULL PRIMARY KEY,
  event_type   varchar(64) NOT NULL,
  consumer     varchar(128) NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS processed_events_processed_at_idx
  ON processed_events (processed_at);
