import { z } from 'zod';

/** Shared UUID path/body parameter. */
export const uuidSchema = z.uuid();

/**
 * `POST /api/v1/follows` body.
 *
 * The follower is NEVER taken from the body — it comes from the trusted `x-user-id` header — so a
 * caller can only create edges for themselves.
 */
export const followBodySchema = z.object({
  followeeId: uuidSchema,
});

export type FollowBody = z.infer<typeof followBodySchema>;

/**
 * `DELETE /api/v1/follows/:followeeId` path params.
 *
 * Contract §3.1: `:userId` is always a UUID. The `/users/:userId/*` alias `me` is deliberately NOT
 * supported (Q4-A) — `me` fails this schema and answers `400 VALIDATION_ERROR`.
 */
export const followeeParamSchema = z.object({
  followeeId: uuidSchema,
});

export type FolloweeParam = z.infer<typeof followeeParamSchema>;

/** `GET /api/v1/users/:userId/…` path params (UUID only, no `me` alias — Q4-A). */
export const userIdParamSchema = z.object({
  userId: uuidSchema,
});

export type UserIdParam = z.infer<typeof userIdParamSchema>;

/** One row of a followers/following page. */
export const followUserSchema = z.object({
  id: uuidSchema,
  followedAt: z.iso.datetime({ offset: true }),
});

export type FollowUser = z.infer<typeof followUserSchema>;

/** `GET /api/v1/users/:userId/follow-stats` response (contract §3.1). */
export const followStatsSchema = z.object({
  followers: z.number().int().min(0),
  following: z.number().int().min(0),
});

export type FollowStats = z.infer<typeof followStatsSchema>;

/** A stored `follows` row. */
export interface FollowRow {
  follower_id: string;
  followee_id: string;
  created_at: Date | string;
}

/** Normalize a `timestamptz` (Date from `pg`, string from pg-mem/JSON) into ISO-8601 UTC. */
export function toIsoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/**
 * Project a stored edge into the public `FollowUser` shape.
 *
 * `id` is the *other* side of the edge: the follower for a followers page, the followee for a
 * following page. `followedAt` is the edge creation time (the pagination key).
 */
export function toFollowUser(row: FollowRow, side: 'follower' | 'followee'): FollowUser {
  return {
    id: side === 'follower' ? row.follower_id : row.followee_id,
    followedAt: toIsoTimestamp(row.created_at),
  };
}
