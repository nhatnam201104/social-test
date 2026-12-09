import {
  REQUEST_ID_HEADER,
  cursorPaginationQuerySchema,
  decodeCursor,
} from '@social/common';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { OpenApiOperationDefinition } from '@social/service-kit';

import {
  followBodySchema,
  followStatsSchema,
  followeeParamSchema,
  followUserSchema,
  userIdParamSchema,
} from '../domain/follow.js';
import { requireInternalUserId } from '../domain/identity.js';
import type { FollowService } from '../services/follow-service.js';

export interface FollowRoutesDeps {
  followService: FollowService;
}

/** Request id used for the outbox envelope: the propagated `x-request-id` (ADR-0002). */
function requestIdOf(request: { requestId: string }): string {
  return request.requestId;
}

/**
 * Register the five `/api/v1` graph endpoints (contract §3.1).
 *
 * Every route resolves the caller from the trusted `x-user-id` header (ADR-0002) and throws
 * `401 UNAUTHORIZED` when the gateway did not supply one — the service never parses a JWT itself.
 */
export function registerFollowRoutes(app: FastifyInstance, deps: FollowRoutesDeps): void {
  // POST /api/v1/follows — idempotent follow (201 new / 200 replay, no second event).
  app.post('/follows', async (request, reply) => {
    const followerId = requireInternalUserId(request);
    const body = followBodySchema.parse(request.body ?? {});

    const result = await deps.followService.follow(
      { followerId, requestId: requestIdOf(request) },
      body.followeeId,
    );

    reply.header(REQUEST_ID_HEADER, requestIdOf(request));
    if (result.envelope) {
      // Surfaced so callers/CI can correlate the HTTP response with the stream entry without
      // reading the outbox; it is the idempotency key of the emitted event.
      reply.header('x-event-id', result.envelope.eventId);
    }

    return reply.code(result.created ? 201 : 200).send(result.follow);
  });

  // DELETE /api/v1/follows/:followeeId — idempotent unfollow (always 204).
  app.delete<{ Params: { followeeId: string } }>('/follows/:followeeId', async (request, reply) => {
    const followerId = requireInternalUserId(request);
    const params = followeeParamSchema.parse(request.params);

    await deps.followService.unfollow(
      { followerId, requestId: requestIdOf(request) },
      params.followeeId,
    );

    reply.header(REQUEST_ID_HEADER, requestIdOf(request));
    return reply.code(204).send();
  });

  // GET /api/v1/users/:userId/followers — keyset pagination (created_at DESC, follower_id DESC).
  app.get<{ Params: { userId: string } }>('/users/:userId/followers', async (request, reply) => {
    requireInternalUserId(request);
    const params = userIdParamSchema.parse(request.params);
    const query = cursorPaginationQuerySchema.parse(request.query ?? {});

    const page = await deps.followService.listFollowers(params.userId, {
      limit: query.limit,
      ...(query.cursor ? { cursor: decodeCursor(query.cursor) } : {}),
    });

    return reply.code(200).send(page);
  });

  // GET /api/v1/users/:userId/following — keyset pagination (created_at DESC, followee_id DESC).
  app.get<{ Params: { userId: string } }>('/users/:userId/following', async (request, reply) => {
    requireInternalUserId(request);
    const params = userIdParamSchema.parse(request.params);
    const query = cursorPaginationQuerySchema.parse(request.query ?? {});

    const page = await deps.followService.listFollowing(params.userId, {
      limit: query.limit,
      ...(query.cursor ? { cursor: decodeCursor(query.cursor) } : {}),
    });

    return reply.code(200).send(page);
  });

  // GET /api/v1/users/:userId/follow-stats — Redis cache first, database fallback.
  app.get<{ Params: { userId: string } }>('/users/:userId/follow-stats', async (request, reply) => {
    requireInternalUserId(request);
    const params = userIdParamSchema.parse(request.params);

    const stats = await deps.followService.getFollowStats(params.userId);
    return reply.code(200).send(stats);
  });
}

const followBodyOpenApi = z.object({
  followeeId: z.uuid(),
});

const followeeIdParamsOpenApi = z.object({
  followeeId: z.uuid(),
});

const userIdParamsOpenApi = z.object({
  userId: z.uuid(),
});

const paginationQueryOpenApi = z.object({
  limit: z.number().int().min(1).max(100),
  cursor: z.string().min(1).optional(),
});

const followedEdgeSchema = z.object({
  followerId: z.uuid(),
  followeeId: z.uuid(),
  followedAt: z.iso.datetime({ offset: true }),
});

const paginatedFollowUsersSchema = z.object({
  data: z.array(followUserSchema),
  page: z.object({
    limit: z.number().int(),
    hasMore: z.boolean(),
    nextCursor: z.string().nullable(),
  }),
});

/** OpenAPI 3.1 operations of the five graph endpoints. */
export function followRouteOperations(): OpenApiOperationDefinition[] {
  return [
    {
      method: 'post',
      path: '/api/v1/follows',
      summary: 'Follow a user (idempotent)',
      description:
        'Creates the edge (follower = trusted x-user-id). A replayed follow answers 200 with the same record and emits no second user.followed event. Self-follow is 400 BAD_REQUEST; an unknown followeeId is 404 NOT_FOUND (verified over HTTP against auth-user-service).',
      tags: ['graph'],
      authenticated: true,
      requestBody: { schema: followBodyOpenApi },
      responses: {
        '201': { description: 'Edge created on this call', schema: followedEdgeSchema },
        '200': { description: 'Edge already existed (idempotent replay)', schema: followedEdgeSchema },
        '400': { description: 'Invalid body or self-follow' },
        '401': { description: 'Missing trusted internal identity (x-user-id)' },
        '404': { description: 'followeeId does not exist' },
        '503': { description: 'auth-user-service is unreachable' },
      },
    },
    {
      method: 'delete',
      path: '/api/v1/follows/{followeeId}',
      summary: 'Unfollow a user (idempotent)',
      description:
        'Deletes the edge when present and emits user.unfollowed exactly once. Deleting a missing edge is still 204 and emits nothing.',
      tags: ['graph'],
      authenticated: true,
      params: followeeIdParamsOpenApi,
      responses: {
        '204': { description: 'Edge removed, or already absent' },
        '401': { description: 'Missing trusted internal identity (x-user-id)' },
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{userId}/followers',
      summary: 'List followers (keyset cursor)',
      description: 'Ordered by (created_at DESC, follower_id DESC) with an opaque base64url cursor.',
      tags: ['graph'],
      authenticated: true,
      params: userIdParamsOpenApi,
      query: paginationQueryOpenApi,
      responses: {
        '200': { description: 'A page of followers', schema: paginatedFollowUsersSchema },
        '400': { description: 'Invalid userId, limit or cursor' },
        '401': { description: 'Missing trusted internal identity (x-user-id)' },
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{userId}/following',
      summary: 'List following (keyset cursor)',
      description: 'Ordered by (created_at DESC, followee_id DESC) with an opaque base64url cursor.',
      tags: ['graph'],
      authenticated: true,
      params: userIdParamsOpenApi,
      query: paginationQueryOpenApi,
      responses: {
        '200': { description: 'A page of followed users', schema: paginatedFollowUsersSchema },
        '400': { description: 'Invalid userId, limit or cursor' },
        '401': { description: 'Missing trusted internal identity (x-user-id)' },
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{userId}/follow-stats',
      summary: 'Follower/following counters',
      description:
        'Served from the Redis cache (social:graph:follow-stats:<userId>) when possible, otherwise counted in graph_db and cached for GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS. A Redis failure falls back to the database (fail-open, ADR-0003 §2).',
      tags: ['graph'],
      authenticated: true,
      params: userIdParamsOpenApi,
      responses: {
        '200': { description: 'Follower and following counts', schema: followStatsSchema },
        '400': { description: 'userId is not a UUID' },
        '401': { description: 'Missing trusted internal identity (x-user-id)' },
      },
    },
  ];
}
