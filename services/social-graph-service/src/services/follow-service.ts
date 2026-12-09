import { randomUUID } from 'node:crypto';

import {
  badRequest,
  buildPaginatedResponse,
  type AppLogger,
  type CursorPayload,
  type PaginatedResponse,
} from '@social/common';

import { followStatsCacheKey, type CacheStore } from '../cache/follow-stats-cache.js';
import type { UserDirectoryClient } from '../clients/user-directory-client.js';
import type { Database } from '../db/pool.js';
import {
  followStatsSchema,
  toFollowUser,
  type FollowStats,
  type FollowUser,
} from '../domain/follow.js';
import { buildEventEnvelope, type EventEnvelope } from '../events/event-envelope.js';
import type { FollowRepository } from '../repositories/follow-repository.js';
import { isUniqueViolation } from '../repositories/follow-repository.js';
import type { OutboxRepository } from '../repositories/outbox-repository.js';

export interface FollowServiceDeps {
  db: Database;
  follows: FollowRepository;
  outbox: OutboxRepository;
  users: UserDirectoryClient;
  cache: CacheStore;
  followStatsCacheTtlSeconds: number;
  logger?: AppLogger;
  now?: () => Date;
  /** Injected for deterministic `eventId` assertions. */
  generateEventId?: () => string;
}

export interface FollowRequestContext {
  followerId: string;
  requestId: string;
}

export interface FollowedEdge {
  followerId: string;
  followeeId: string;
  followedAt: string;
}

export interface FollowResult {
  /** `true` ⇒ `201 Created`, `false` ⇒ `200 OK` (the edge already existed). */
  created: boolean;
  follow: FollowedEdge;
  /** Envelope enqueued in the same transaction; absent for a replayed follow (no second event). */
  envelope?: EventEnvelope<Record<string, unknown>>;
}

export interface UnfollowResult {
  /** `true` only when a row was actually deleted (an outbox event follows exactly that case). */
  removed: boolean;
}

export interface PageQuery {
  limit: number;
  cursor?: CursorPayload;
}

export interface FollowService {
  follow(context: FollowRequestContext, followeeId: string): Promise<FollowResult>;
  unfollow(context: FollowRequestContext, followeeId: string): Promise<UnfollowResult>;
  listFollowers(userId: string, page: PageQuery): Promise<PaginatedResponse<FollowUser>>;
  listFollowing(userId: string, page: PageQuery): Promise<PaginatedResponse<FollowUser>>;
  getFollowStats(userId: string): Promise<FollowStats>;
}

/**
 * Business logic of the social graph.
 *
 * Idempotency (contract §3.1) is enforced structurally rather than with a read-then-write check in
 * application code: `follows` has `PRIMARY KEY (follower_id, followee_id)`, so a replayed follow is
 * rejected by the database itself with SQLSTATE `23505`. The outbox insert only runs in the branch
 * where the edge was genuinely created, which is what makes "follow twice ⇒ 200 and exactly one
 * `user.followed`" hold under concurrency rather than only in a single-threaded test.
 */
export function createFollowService(deps: FollowServiceDeps): FollowService {
  const now = deps.now ?? (() => new Date());
  const generateEventId = deps.generateEventId ?? (() => randomUUID());

  /**
   * Drop the cached counters of both sides of an edge.
   *
   * A cache failure must never fail the write: invalidation is best-effort and the entry also
   * carries a TTL, so a stale counter is bounded by `GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS`.
   */
  const invalidateStats = async (userIds: readonly string[]): Promise<void> => {
    for (const userId of new Set(userIds)) {
      try {
        await deps.cache.del(followStatsCacheKey(userId));
      } catch (err: unknown) {
        deps.logger?.warn(
          {
            err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
            userId,
          },
          'follow-stats cache invalidation failed — TTL will expire the stale entry',
        );
      }
    }
  };

  return {
    async follow(context, followeeId) {
      if (context.followerId === followeeId) {
        // Checked before the directory probe: self-follow is invalid regardless of whether the id
        // exists, and it must not cost an HTTP round-trip.
        throw badRequest('A user cannot follow themselves');
      }

      // Cross-service existence proof over HTTP (never a cross-DB join — ADR-0001).
      await deps.users.ensureUserExists(followeeId, context.requestId);

      const occurredAt = now();

      const outcome = await deps.db.withTransaction(async (tx) => {
        let createdAt: string;
        try {
          createdAt = await deps.follows.insertEdge(tx, {
            followerId: context.followerId,
            followeeId,
            createdAt: occurredAt,
          });
        } catch (error: unknown) {
          if (!isUniqueViolation(error)) {
            // Never mask an unrelated database failure as "already following".
            throw error;
          }

          // Replay: the composite primary key rejected the duplicate. Answer 200 with the record
          // that is already stored, and deliberately emit NO second event.
          const existing = await deps.follows.findEdge(tx, {
            followerId: context.followerId,
            followeeId,
          });
          return {
            created: false as const,
            followedAt: existing ?? occurredAt.toISOString(),
            envelope: undefined,
          };
        }

        const envelope = buildEventEnvelope({
          eventId: generateEventId(),
          eventType: 'user.followed',
          requestId: context.requestId,
          occurredAt,
          payload: {
            followId: randomUUID(),
            followerId: context.followerId,
            followeeId,
            followedAt: createdAt,
          },
        });

        // Same transaction as the `follows` row: this is the durability guarantee (contract §4).
        await deps.outbox.insert(tx, {
          eventId: envelope.eventId,
          eventType: envelope.eventType,
          aggregateId: followeeId,
          requestId: envelope.requestId,
          producer: envelope.producer,
          payload: envelope.payload as unknown as Record<string, unknown>,
          occurredAt,
        });

        return { created: true as const, followedAt: createdAt, envelope };
      });

      if (outcome.created) {
        await invalidateStats([context.followerId, followeeId]);
      }

      return {
        created: outcome.created,
        follow: {
          followerId: context.followerId,
          followeeId,
          followedAt: outcome.followedAt,
        },
        ...(outcome.envelope ? { envelope: outcome.envelope } : {}),
      };
    },

    async unfollow(context, followeeId) {
      const occurredAt = now();

      const removed = await deps.db.withTransaction(async (tx) => {
        const deleted = await deps.follows.deleteEdge(tx, {
          followerId: context.followerId,
          followeeId,
        });

        if (!deleted) {
          // Idempotent delete: nothing was there, so nothing is emitted.
          return false;
        }

        const envelope = buildEventEnvelope({
          eventId: generateEventId(),
          eventType: 'user.unfollowed',
          requestId: context.requestId,
          occurredAt,
          payload: {
            followerId: context.followerId,
            followeeId,
            unfollowedAt: occurredAt.toISOString(),
          },
        });

        await deps.outbox.insert(tx, {
          eventId: envelope.eventId,
          eventType: envelope.eventType,
          aggregateId: followeeId,
          requestId: envelope.requestId,
          producer: envelope.producer,
          payload: envelope.payload as unknown as Record<string, unknown>,
          occurredAt,
        });

        return true;
      });

      if (removed) {
        await invalidateStats([context.followerId, followeeId]);
      }

      return { removed };
    },

    async listFollowers(userId, page) {
      const rows = await deps.follows.listFollowers(userId, {
        limit: page.limit + 1,
        ...(page.cursor ? { cursor: page.cursor } : {}),
      });

      return buildPaginatedResponse(
        rows.map((row) => toFollowUser(row, 'follower')),
        page.limit,
        (item) => ({ createdAt: item.followedAt, id: item.id }),
      );
    },

    async listFollowing(userId, page) {
      const rows = await deps.follows.listFollowing(userId, {
        limit: page.limit + 1,
        ...(page.cursor ? { cursor: page.cursor } : {}),
      });

      return buildPaginatedResponse(
        rows.map((row) => toFollowUser(row, 'followee')),
        page.limit,
        (item) => ({ createdAt: item.followedAt, id: item.id }),
      );
    },

    async getFollowStats(userId) {
      const key = followStatsCacheKey(userId);

      // Q5-A / ADR-0003 §2: the cache is an accelerator, never a source of truth. A Redis failure
      // degrades to a database count with a warning log instead of failing the request.
      try {
        const cached = await deps.cache.get(key);
        if (cached !== null) {
          const parsed = followStatsSchema.safeParse(JSON.parse(cached));
          if (parsed.success) {
            return parsed.data;
          }
          deps.logger?.warn({ userId }, 'discarding malformed follow-stats cache entry');
        }
      } catch (err: unknown) {
        deps.logger?.warn(
          {
            err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
            userId,
          },
          'follow-stats cache read failed — falling back to the database',
        );
      }

      const [followers, following] = await Promise.all([
        deps.follows.countFollowers(userId),
        deps.follows.countFollowing(userId),
      ]);
      const stats: FollowStats = { followers, following };

      try {
        await deps.cache.set(key, JSON.stringify(stats), deps.followStatsCacheTtlSeconds);
      } catch (err: unknown) {
        deps.logger?.warn(
          {
            err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
            userId,
          },
          'follow-stats cache write failed — serving the database value anyway',
        );
      }

      return stats;
    },
  };
}
