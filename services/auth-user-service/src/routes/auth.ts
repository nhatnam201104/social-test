import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import type { OpenApiOperationDefinition } from '@social/service-kit';

import type { TokenService } from '../domain/tokens.js';
import {
  authResponseSchema,
  loginBodySchema,
  logoutBodySchema,
  refreshBodySchema,
  registerBodySchema,
} from '../domain/user.js';
import type { AuthService } from '../services/auth-service.js';
import { createAuthGuard, currentUserId } from './auth-guard.js';

export const logoutResponseSchema = z.object({ revoked: z.number().int().min(0) });

export interface AuthRoutesDeps {
  auth: AuthService;
  tokens: TokenService;
}

/**
 * `POST /api/v1/auth/{register,login,refresh,logout}`.
 *
 * Registered by the caller under the `/api/v1` prefix, so the paths below are relative.
 */
export function registerAuthRoutes(app: FastifyInstance, deps: AuthRoutesDeps): void {
  const authGuard = createAuthGuard(deps.tokens);

  // 201: a resource (the account) was created and a session was opened with it.
  app.post('/auth/register', async (request, reply) => {
    const body = registerBodySchema.parse(request.body);
    const result = await deps.auth.register(body);
    return reply.code(201).send(result);
  });

  app.post('/auth/login', async (request, reply) => {
    const body = loginBodySchema.parse(request.body);
    return reply.code(200).send(await deps.auth.login(body));
  });

  // Rotation: the presented refresh token is revoked and replaced within the same family.
  app.post('/auth/refresh', async (request, reply) => {
    const body = refreshBodySchema.parse(request.body);
    return reply.code(200).send(await deps.auth.refresh(body.refreshToken));
  });

  // Revocation: requires a valid access token so a stolen refresh token alone cannot log out a user.
  app.post('/auth/logout', { preHandler: authGuard }, async (request, reply) => {
    const body = logoutBodySchema.parse(request.body ?? {});
    const result = await deps.auth.logout(
      currentUserId(request),
      body.refreshToken,
      body.allSessions ?? false,
    );
    return reply.code(200).send(result);
  });
}

/** OpenAPI 3.1 operations for the auth routes — the same Zod objects the handlers validate with. */
export function authRouteOperations(): OpenApiOperationDefinition[] {
  return [
    {
      method: 'post',
      path: '/api/v1/auth/register',
      summary: 'Register a new account',
      description: 'Creates the account and immediately returns an access/refresh token pair.',
      tags: ['auth'],
      requestBody: { schema: registerBodySchema },
      responses: {
        '201': { description: 'Account created with a fresh session', schema: authResponseSchema },
        '409': { description: 'Email or username already registered' },
      },
    },
    {
      method: 'post',
      path: '/api/v1/auth/login',
      summary: 'Log in with an email or a username',
      tags: ['auth'],
      requestBody: { schema: loginBodySchema },
      responses: {
        '200': { description: 'Authenticated with a fresh session', schema: authResponseSchema },
      },
    },
    {
      method: 'post',
      path: '/api/v1/auth/refresh',
      summary: 'Rotate a refresh token',
      description:
        'Revokes the presented refresh token and returns a new pair in the same token family. ' +
        'Replaying an already-rotated token revokes the whole family and returns 401.',
      tags: ['auth'],
      requestBody: { schema: refreshBodySchema },
      responses: {
        '200': { description: 'Rotated token pair', schema: authResponseSchema },
        '401': { description: 'Invalid, expired, revoked or reused refresh token' },
      },
    },
    {
      method: 'post',
      path: '/api/v1/auth/logout',
      summary: 'Revoke the current session',
      description: 'Requires a valid access token. Revokes the refresh-token family in use.',
      tags: ['auth'],
      authenticated: true,
      requestBody: { required: false, schema: logoutBodySchema },
      responses: {
        '200': { description: 'Number of revoked refresh tokens', schema: logoutResponseSchema },
        '401': { description: 'Missing or invalid access token' },
      },
    },
  ];
}
