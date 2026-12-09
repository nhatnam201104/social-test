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
  ];
}

export function registerOpenApiDocumentation(app: FastifyInstance, registry: OpenApiRegistry): void {
  registry.addAll(gatewayOperations());
  app.log.info({ operations: registry.size }, 'openapi document registered');
}
