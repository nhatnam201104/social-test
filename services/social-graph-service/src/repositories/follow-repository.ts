import type { CursorPayload } from '@social/common';

import type { FollowRow } from '../domain/follow.js';
import type { Database, Queryable } from '../db/pool.js';

/** A page request: the decoded cursor (if any) plus the page size (the service passes `limit + 1`). */
export interface KeysetQuery {
  cursor?: CursorPayload;
  limit: number;
}

export interface EdgeKey {
  followerId: string;
  followeeId: string;
}

export interface FollowRepository {
  /**
   * Insert the edge with an explicit `created_at`.
   *
   * A repeated follow is rejected by the composite primary key `(follower_id, followee_id)` with
   * SQLSTATE `23505` — that violation IS the idempotency signal (contract §3.1: "the second call
   * hits the primary key"). `ON CONFLICT DO NOTHING … RETURNING` was deliberately NOT used: its
   * "did a row come back?" contract is not honoured by every engine (pg-mem returns the existing
   * row), so a silent regression would create duplicate events without any test going red.
   */
  insertEdge(tx: Queryable, params: EdgeKey & { createdAt: Date }): Promise<string>;
  /** Read the stored edge timestamp, or `undefined` when the edge does not exist. */
  findEdge(db: Queryable, params: EdgeKey): Promise<string | undefined>;
  /** Delete the edge and report whether a row was actually removed (the unfollow idempotency key). */
  deleteEdge(tx: Queryable, params: EdgeKey): Promise<boolean>;
  /** "Who follows `userId`" — keyset `(created_at DESC, follower_id DESC)`. */
  listFollowers(userId: string, page: KeysetQuery): Promise<FollowRow[]>;
  /** "Who does `userId` follow" — keyset `(created_at DESC, followee_id DESC)`. */
  listFollowing(userId: string, page: KeysetQuery): Promise<FollowRow[]>;
  countFollowers(userId: string): Promise<number>;
  countFollowing(userId: string): Promise<number>;
}

/** SQLSTATE `unique_violation` — what the composite primary key raises on a replayed follow. */
export const UNIQUE_VIOLATION = '23505';

/**
 * Detect a PostgreSQL unique-constraint violation without importing `pg` types into the domain.
 *
 * Returning `false` for anything else is essential: a swallowed error here would turn an unrelated
 * database failure into a bogus "already following" answer.
 */
export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === UNIQUE_VIOLATION
  );
}

function readTimestamp(value: unknown): string | undefined {
  if (value instanceof Date) {
    return value.toISOString();
  }
  return typeof value === 'string' ? value : undefined;
}

/**
 * PostgreSQL implementation of the graph repository.
 *
 * Every statement touches `follows` in `graph_db` only: there is no join, no subquery and no
 * reference to any other service database (ADR-0001). Cross-service facts (does this user exist?)
 * are obtained over HTTP by the service layer, never by a cross-DB read.
 */
export function createFollowRepository(db: Database): FollowRepository {
  return {
    async insertEdge(tx, params) {
      const result = await tx.query<{ created_at: Date | string }>(
        `INSERT INTO follows (follower_id, followee_id, created_at)
         VALUES ($1, $2, $3)
         RETURNING created_at`,
        [params.followerId, params.followeeId, params.createdAt.toISOString()],
      );

      const row = result.rows[0];
      const createdAt = row ? readTimestamp(row.created_at) : undefined;
      return createdAt ?? params.createdAt.toISOString();
    },

    async findEdge(queryable, params) {
      const result = await queryable.query<{ created_at: Date | string }>(
        'SELECT created_at FROM follows WHERE follower_id = $1 AND followee_id = $2',
        [params.followerId, params.followeeId],
      );

      const row = result.rows[0];
      return row ? readTimestamp(row.created_at) : undefined;
    },

    async deleteEdge(tx, params) {
      const result = await tx.query<{ follower_id: string }>(
        `DELETE FROM follows
          WHERE follower_id = $1 AND followee_id = $2
          RETURNING follower_id`,
        [params.followerId, params.followeeId],
      );

      return result.rows.length > 0;
    },

    async listFollowers(userId, page) {
      if (page.cursor) {
        const result = await db.query<FollowRow>(
          `SELECT follower_id, followee_id, created_at
             FROM follows
            WHERE followee_id = $1
              AND (created_at < $2 OR (created_at = $2 AND follower_id < $3))
            ORDER BY created_at DESC, follower_id DESC
            LIMIT $4`,
          [userId, page.cursor.createdAt, page.cursor.id, page.limit],
        );
        return result.rows;
      }

      const result = await db.query<FollowRow>(
        `SELECT follower_id, followee_id, created_at
           FROM follows
          WHERE followee_id = $1
          ORDER BY created_at DESC, follower_id DESC
          LIMIT $2`,
        [userId, page.limit],
      );
      return result.rows;
    },

    async listFollowing(userId, page) {
      if (page.cursor) {
        const result = await db.query<FollowRow>(
          `SELECT follower_id, followee_id, created_at
             FROM follows
            WHERE follower_id = $1
              AND (created_at < $2 OR (created_at = $2 AND followee_id < $3))
            ORDER BY created_at DESC, followee_id DESC
            LIMIT $4`,
          [userId, page.cursor.createdAt, page.cursor.id, page.limit],
        );
        return result.rows;
      }

      const result = await db.query<FollowRow>(
        `SELECT follower_id, followee_id, created_at
           FROM follows
          WHERE follower_id = $1
          ORDER BY created_at DESC, followee_id DESC
          LIMIT $2`,
        [userId, page.limit],
      );
      return result.rows;
    },

    async countFollowers(userId) {
      const result = await db.query<{ followers: number | string }>(
        'SELECT count(*)::int AS followers FROM follows WHERE followee_id = $1',
        [userId],
      );
      return Number(result.rows[0]?.followers ?? 0);
    },

    async countFollowing(userId) {
      const result = await db.query<{ following: number | string }>(
        'SELECT count(*)::int AS following FROM follows WHERE follower_id = $1',
        [userId],
      );
      return Number(result.rows[0]?.following ?? 0);
    },
  };
}
