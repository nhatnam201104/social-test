import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import {
  standardHealthOperations,
  type OpenApiOperationDefinition,
  type OpenApiRegistry,
} from '@social/service-kit';

const registerRequestSchema = z.object({
  email: z.email(),
  username: z.string().min(3).max(32),
  password: z.string().min(10).max(128),
  displayName: z.string().min(1).max(80).optional(),
});

const loginRequestSchema = z.object({
  identifier: z.string().min(1).max(255),
  password: z.string().min(1).max(128),
});

const refreshRequestSchema = z.object({
  refreshToken: z.string().min(1),
});

const logoutRequestSchema = z.object({
  refreshToken: z.string().min(1).optional(),
  allSessions: z.boolean().optional(),
});

const idOrUsernameParamSchema = z.object({
  idOrUsername: z.string().min(1).max(64),
});

const publicUserSchema = z.object({
  id: z.uuid(),
  email: z.email(),
  username: z.string(),
  displayName: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});

const publicProfileSchema = z.object({
  id: z.uuid(),
  username: z.string(),
  displayName: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});

const authResponseSchema = z.object({
  user: publicUserSchema,
  tokens: z.object({
    tokenType: z.literal('Bearer'),
    accessToken: z.string(),
    refreshToken: z.string(),
    accessTokenExpiresIn: z.number().int().positive(),
    refreshTokenExpiresIn: z.number().int().positive(),
  }),
});

const logoutResponseSchema = z.object({
  revoked: z.number().int().min(0),
});

const GATEWAY_COMMON_ERRORS = {
  '429': { description: 'Rate limit exceeded (see Retry-After and X-RateLimit-* headers)' },
  '503': { description: 'Upstream service temporarily unavailable' },
};

const followBodySchema = z.object({
  followeeId: z.uuid(),
});

const followedEdgeSchema = z.object({
  followerId: z.uuid(),
  followeeId: z.uuid(),
  followedAt: z.iso.datetime({ offset: true }),
});

const followeeIdParamSchema = z.object({
  followeeId: z.uuid(),
});

const graphUserIdParamSchema = z.object({
  userId: z.uuid(),
});

const graphPaginationQuerySchema = z.object({
  limit: z.number().int().min(1).max(100),
  cursor: z.string().min(1).optional(),
});

const followUserSchema = z.object({
  id: z.uuid(),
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

const followStatsSchema = z.object({
  followers: z.number().int().min(0),
  following: z.number().int().min(0),
});

const GRAPH_TRUSTED_HEADERS =
  'Requires valid Bearer JWT access token verified at gateway. Strips client x-user-*/x-internal-* headers and injects trusted identity headers.';

/** Every public and authenticated operation exposed through `api-gateway` (:3000). */
export function gatewayOperations(): OpenApiOperationDefinition[] {
  return [
    ...standardHealthOperations(),
    {
      method: 'post',
      path: '/api/v1/auth/register',
      summary: 'Register a new account via gateway',
      description: 'Proxied to auth-user-service. Subject to IP rate limiting.',
      tags: ['auth'],
      requestBody: { schema: registerRequestSchema },
      responses: {
        '201': { description: 'Account created with fresh session tokens', schema: authResponseSchema },
        '409': { description: 'Email or username already registered' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'post',
      path: '/api/v1/auth/login',
      summary: 'Authenticate with email or username via gateway',
      description: 'Proxied to auth-user-service. Subject to IP rate limiting.',
      tags: ['auth'],
      requestBody: { schema: loginRequestSchema },
      responses: {
        '200': { description: 'Authenticated with fresh session tokens', schema: authResponseSchema },
        '401': { description: 'Invalid credentials' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'post',
      path: '/api/v1/auth/refresh',
      summary: 'Rotate refresh token via gateway',
      description: 'Proxied to auth-user-service. Subject to IP rate limiting.',
      tags: ['auth'],
      requestBody: { schema: refreshRequestSchema },
      responses: {
        '200': { description: 'Rotated access/refresh token pair', schema: authResponseSchema },
        '401': { description: 'Invalid, expired, revoked or reused refresh token' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'post',
      path: '/api/v1/auth/logout',
      summary: 'Revoke session via gateway',
      description:
        'Requires valid Bearer JWT access token verified at gateway. Strips client x-user-*/x-internal-* headers and injects trusted identity headers.',
      tags: ['auth'],
      authenticated: true,
      requestBody: { required: false, schema: logoutRequestSchema },
      responses: {
        '200': { description: 'Number of revoked refresh tokens', schema: logoutResponseSchema },
        '401': { description: 'Missing, invalid or expired access token' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/me',
      summary: 'Get authenticated user profile via gateway',
      description:
        'Requires valid Bearer JWT access token verified at gateway. Strips client x-user-*/x-internal-* headers and injects trusted identity headers.',
      tags: ['users'],
      authenticated: true,
      responses: {
        '200': { description: 'Authenticated user profile', schema: publicUserSchema },
        '401': { description: 'Missing, invalid or expired access token' },
        '404': { description: 'User no longer exists' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{idOrUsername}',
      summary: 'Get public user profile by UUID or username via gateway',
      description: 'Public route proxied to auth-user-service. Strips untrusted x-user-*/x-internal-* headers.',
      tags: ['users'],
      params: idOrUsernameParamSchema,
      responses: {
        '200': { description: 'Public user profile (never includes email)', schema: publicProfileSchema },
        '400': { description: 'Invalid UUID or username' },
        '404': { description: 'User not found' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'post',
      path: '/api/v1/follows',
      summary: 'Follow a user via gateway (idempotent)',
      description: `${GRAPH_TRUSTED_HEADERS} Proxied to social-graph-service (:3002). A replayed follow answers 200 with the same record and emits no second user.followed event.`,
      tags: ['graph'],
      authenticated: true,
      requestBody: { schema: followBodySchema },
      responses: {
        '201': { description: 'Follow edge created', schema: followedEdgeSchema },
        '200': { description: 'Follow edge already existed (idempotent replay)', schema: followedEdgeSchema },
        '400': { description: 'Invalid body or self-follow' },
        '401': { description: 'Missing, invalid or expired access token' },
        '404': { description: 'followeeId does not exist' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'delete',
      path: '/api/v1/follows/{followeeId}',
      summary: 'Unfollow a user via gateway (idempotent)',
      description: `${GRAPH_TRUSTED_HEADERS} Proxied to social-graph-service (:3002). Deleting a missing edge is still 204 and emits nothing.`,
      tags: ['graph'],
      authenticated: true,
      params: followeeIdParamSchema,
      responses: {
        '204': { description: 'Follow edge removed, or already absent' },
        '400': { description: 'followeeId is not a UUID' },
        '401': { description: 'Missing, invalid or expired access token' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{userId}/followers',
      summary: 'List followers via gateway (keyset cursor)',
      description: `${GRAPH_TRUSTED_HEADERS} Proxied to social-graph-service (:3002); ordered by (created_at DESC, follower_id DESC).`,
      tags: ['graph'],
      authenticated: true,
      params: graphUserIdParamSchema,
      query: graphPaginationQuerySchema,
      responses: {
        '200': { description: 'A page of followers', schema: paginatedFollowUsersSchema },
        '400': { description: 'Invalid userId, limit or cursor' },
        '401': { description: 'Missing, invalid or expired access token' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{userId}/following',
      summary: 'List following via gateway (keyset cursor)',
      description: `${GRAPH_TRUSTED_HEADERS} Proxied to social-graph-service (:3002); ordered by (created_at DESC, followee_id DESC).`,
      tags: ['graph'],
      authenticated: true,
      params: graphUserIdParamSchema,
      query: graphPaginationQuerySchema,
      responses: {
        '200': { description: 'A page of followed users', schema: paginatedFollowUsersSchema },
        '400': { description: 'Invalid userId, limit or cursor' },
        '401': { description: 'Missing, invalid or expired access token' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{userId}/follow-stats',
      summary: 'Get follower/following counters via gateway',
      description: `${GRAPH_TRUSTED_HEADERS} Proxied to social-graph-service (:3002), which serves the counters from Redis and falls back to graph_db.`,
      tags: ['graph'],
      authenticated: true,
      params: graphUserIdParamSchema,
      responses: {
        '200': { description: 'Follower and following counts', schema: followStatsSchema },
        '400': { description: 'userId is not a UUID' },
        '401': { description: 'Missing, invalid or expired access token' },
        ...GATEWAY_COMMON_ERRORS,
      },
    },
  ];
}

export function registerOpenApiDocumentation(app: FastifyInstance, registry: OpenApiRegistry): void {
  registry.addAll(gatewayOperations());
  app.log.info({ operations: registry.size }, 'openapi document registered');
}
