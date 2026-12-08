-- =============================================================================
-- interact_db — reference DDL for `interaction-service` (Đợt 4, port 3004)
-- Owner role : interact_svc
-- Idempotent : every statement below is safe to re-run (CREATE ... IF NOT EXISTS,
--              CREATE INDEX ... IF NOT EXISTS). No DROP, no data mutation.
-- Scope      : THIS DATABASE ONLY. Database-per-Service forbids foreign keys or
--              joins that cross into auth_db / graph_db / post_db. post_id and
--              user_id are plain uuid references validated over HTTP / events.
-- Secrets    : none. Passwords never live in DDL — the service reads
--              INTERACT_DB_PASSWORD / INTERACT_DATABASE_URL from the environment.
-- Contract   : docs/contracts/phase-1-service-contracts.md §3.3 and §5
-- =============================================================================

-- -----------------------------------------------------------------------------
-- likes — one row per (post_id, user_id). The unique constraint is what makes
-- POST /api/v1/posts/:postId/likes idempotent: a replayed like conflicts, the
-- service returns 200 with the existing record and emits no second post.liked.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS likes (
  id         uuid NOT NULL PRIMARY KEY,
  post_id    uuid NOT NULL,
  user_id    uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz NULL,
  CONSTRAINT likes_post_user_uniq UNIQUE (post_id, user_id)
);

-- "who liked this post" keyset pagination.
CREATE INDEX IF NOT EXISTS likes_post_created_idx
  ON likes (post_id, created_at DESC, id DESC)
  WHERE deleted_at IS NULL;

-- "which posts did this user like" (profile / cleanup after post.deleted).
CREATE INDEX IF NOT EXISTS likes_user_created_idx
  ON likes (user_id, created_at DESC, id DESC);

-- -----------------------------------------------------------------------------
-- comments — flat-with-parent comments on a post. parent_comment_id is a
-- self-reference WITHIN this database, so a foreign key is allowed and useful.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS comments (
  id                uuid NOT NULL PRIMARY KEY,
  post_id           uuid NOT NULL,
  author_id         uuid NOT NULL,
  parent_comment_id uuid NULL,
  content           text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  deleted_at        timestamptz NULL,
  CONSTRAINT comments_content_len_chk CHECK (char_length(content) BETWEEN 1 AND 2000),
  CONSTRAINT comments_parent_fk FOREIGN KEY (parent_comment_id)
    REFERENCES comments (id) ON DELETE SET NULL,
  CONSTRAINT comments_no_self_parent CHECK (parent_comment_id IS NULL OR parent_comment_id <> id)
);

-- Comment list per post, ascending keyset (created_at, id).
CREATE INDEX IF NOT EXISTS comments_post_created_idx
  ON comments (post_id, created_at ASC, id ASC)
  WHERE deleted_at IS NULL;

-- Replies of one parent comment.
CREATE INDEX IF NOT EXISTS comments_parent_idx
  ON comments (parent_comment_id, created_at ASC)
  WHERE parent_comment_id IS NOT NULL AND deleted_at IS NULL;

-- -----------------------------------------------------------------------------
-- outbox_events — transactional outbox of the producer side (see contract §4).
-- Written in the SAME transaction as the like/comment row, then relayed to the
-- Redis Stream `social:events:v1`.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id      uuid NOT NULL PRIMARY KEY,
  event_type    varchar(64) NOT NULL,
  event_version smallint NOT NULL DEFAULT 1,
  aggregate_id  uuid NOT NULL,
  request_id    varchar(128) NOT NULL,
  producer      varchar(64) NOT NULL DEFAULT 'interaction-service',
  payload       jsonb NOT NULL,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz NULL,
  CONSTRAINT outbox_events_event_type_chk
    CHECK (event_type IN ('post.liked', 'post.commented')),
  CONSTRAINT outbox_events_version_chk CHECK (event_version = 1)
);

CREATE INDEX IF NOT EXISTS outbox_events_unpublished_idx
  ON outbox_events (occurred_at)
  WHERE published_at IS NULL;

-- -----------------------------------------------------------------------------
-- processed_events — consumer-side idempotency ledger (contract §4).
-- interaction-service consumes post.deleted to clean up likes/comments counters.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS processed_events (
  event_id     uuid NOT NULL PRIMARY KEY,
  event_type   varchar(64) NOT NULL,
  consumer     varchar(128) NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS processed_events_processed_at_idx
  ON processed_events (processed_at);
