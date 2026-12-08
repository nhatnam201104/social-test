import { randomUUID } from 'node:crypto';

import type { Queryable } from '../db/pool.js';

export type RevocationReason = 'logout' | 'rotated' | 'reuse_detected' | 'logout_all';

export interface RefreshTokenRow {
  id: string;
  user_id: string;
  token_hash: string;
  family_id: string;
  replaced_by_id: string | null;
  issued_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
  revoked_reason: string | null;
}

export interface CreateRefreshTokenInput {
  userId: string;
  tokenHash: string;
  familyId: string;
  expiresAt: Date;
}

export interface RefreshTokenRepository {
  create(input: CreateRefreshTokenInput): Promise<RefreshTokenRow>;
  findByHash(tokenHash: string): Promise<RefreshTokenRow | undefined>;
  /**
   * Atomically mark a live token as rotated. Returns `false` when the row was already revoked —
   * that is the signal that a refresh token was replayed.
   */
  claimForRotation(tokenId: string, replacementId: string): Promise<boolean>;
  /** Revoke a whole token family (all rotations of one login session). */
  revokeFamily(familyId: string, reason: RevocationReason): Promise<number>;
  /** Revoke a single token (logout of the presented refresh token). */
  revokeById(tokenId: string, reason: RevocationReason): Promise<boolean>;
  /** Revoke every active token of a user (logout from all sessions). */
  revokeAllForUser(userId: string, reason: RevocationReason): Promise<number>;
  /** Delete expired rows (housekeeping; keeps the table small). */
  deleteExpired(userId?: string): Promise<number>;
}

const REFRESH_COLUMNS =
  'id, user_id, token_hash, family_id, replaced_by_id, issued_at, expires_at, revoked_at, revoked_reason';

export function createRefreshTokenRepository(db: Queryable): RefreshTokenRepository {
  return {
    async create(input) {
      const result = await db.query<RefreshTokenRow>(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${REFRESH_COLUMNS}`,
        [randomUUID(), input.userId, input.tokenHash, input.familyId, input.expiresAt.toISOString()],
      );

      const row = result.rows[0];
      if (!row) {
        throw new Error('Refresh token insert did not return a row');
      }
      return row;
    },

    async findByHash(tokenHash) {
      const result = await db.query<RefreshTokenRow>(
        `SELECT ${REFRESH_COLUMNS} FROM refresh_tokens WHERE token_hash = $1`,
        [tokenHash],
      );
      return result.rows[0];
    },

    async claimForRotation(tokenId, replacementId) {
      const result = await db.query<{ id: string }>(
        `UPDATE refresh_tokens
            SET revoked_at = now(), revoked_reason = 'rotated', replaced_by_id = $2
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [tokenId, replacementId],
      );
      return result.rows.length === 1;
    },

    async revokeFamily(familyId, reason) {
      const result = await db.query<{ id: string }>(
        `UPDATE refresh_tokens
            SET revoked_at = now(), revoked_reason = $2
          WHERE family_id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [familyId, reason],
      );
      return result.rows.length;
    },

    async revokeById(tokenId, reason) {
      const result = await db.query<{ id: string }>(
        `UPDATE refresh_tokens
            SET revoked_at = now(), revoked_reason = $2
          WHERE id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [tokenId, reason],
      );
      return result.rows.length === 1;
    },

    async revokeAllForUser(userId, reason) {
      const result = await db.query<{ id: string }>(
        `UPDATE refresh_tokens
            SET revoked_at = now(), revoked_reason = $2
          WHERE user_id = $1 AND revoked_at IS NULL
          RETURNING id`,
        [userId, reason],
      );
      return result.rows.length;
    },

    async deleteExpired(userId) {
      const result = userId
        ? await db.query<{ id: string }>(
            'DELETE FROM refresh_tokens WHERE user_id = $1 AND expires_at < now() RETURNING id',
            [userId],
          )
        : await db.query<{ id: string }>('DELETE FROM refresh_tokens WHERE expires_at < now() RETURNING id', []);
      return result.rows.length;
    },
  };
}
