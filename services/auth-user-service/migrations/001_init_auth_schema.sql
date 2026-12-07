-- ============================================================================
-- auth_db schema — auth-user-service (Đợt 1b-i)
--
-- Idempotent by construction: every statement is CREATE ... IF NOT EXISTS so the
-- file can be replayed on an existing database (and every test replays it twice).
-- Deliberately avoided, to stay portable across the supported engines:
--   * DO $$ ... $$ blocks (pg-mem cannot plan them),
--   * triggers / partial indexes / generated columns,
--   * non-default extensions (uuid generation happens in the application).
-- ============================================================================

-- Bookkeeping for the migration runner. The runner inserts one row per file.
CREATE TABLE IF NOT EXISTS schema_migrations (
    id         text        PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);

-- Users of the social network. Email and username are unique across the service
-- (case-insensitive uniqueness is enforced in the repository layer with lower(...)).
CREATE TABLE IF NOT EXISTS users (
    id            uuid        PRIMARY KEY,
    email         text        NOT NULL,
    username      text        NOT NULL,
    display_name  text,
    password_hash text        NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uidx ON users (lower(email));
CREATE UNIQUE INDEX IF NOT EXISTS users_username_lower_uidx ON users (lower(username));

-- Refresh-token store.
--   token_hash    — sha256 hex of the opaque refresh token (the token itself is never stored),
--   family_id     — one login session; every rotation keeps the family,
--   replaced_by_id— points at the successor row, so a replay of a rotated token is detectable,
--   revoked_at    — set on logout, on rotation and when a family is revoked after reuse.
CREATE TABLE IF NOT EXISTS refresh_tokens (
    id            uuid        PRIMARY KEY,
    user_id       uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash    text        NOT NULL,
    family_id     uuid        NOT NULL,
    replaced_by_id uuid       REFERENCES refresh_tokens (id),
    issued_at     timestamptz NOT NULL DEFAULT now(),
    expires_at    timestamptz NOT NULL,
    revoked_at    timestamptz,
    revoked_reason text
);

CREATE UNIQUE INDEX IF NOT EXISTS refresh_tokens_token_hash_uidx ON refresh_tokens (token_hash);
CREATE INDEX IF NOT EXISTS refresh_tokens_family_id_idx ON refresh_tokens (family_id);
CREATE INDEX IF NOT EXISTS refresh_tokens_user_id_idx ON refresh_tokens (user_id);
