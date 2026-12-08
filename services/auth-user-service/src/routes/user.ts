import type { FastifyInstance } from 'fastify';

import type { OpenApiOperationDefinition } from '@social/service-kit';

import type { TokenService } from '../domain/tokens.js';
import { idOrUsernameParamSchema, publicProfileSchema, publicUserSchema } from '../domain/user.js';
import type { UserService } from '../services/auth-service.js';
import { createAuthGuard, currentUserId } from './auth-guard.js';

export interface UserRoutesDeps {
  user: UserService;
  tokens: TokenService;
}

/**
 * `GET /api/v1/users/me` (own profile, authenticated) and
 * `GET /api/v1/users/:idOrUsername` (public profile by UUID **or** username — one flexible route).
 */
export function registerUserRoutes(app: FastifyInstance, deps: UserRoutesDeps): void {
  const authGuard = createAuthGuard(deps.tokens);

  app.get('/users/me', { preHandler: authGuard }, async (request, reply) => {
    const profile = await deps.user.getMe(currentUserId(request));
    return reply.code(200).send(profile);
  });

  app.get<{ Params: { idOrUsername: string } }>('/users/:idOrUsername', async (request, reply) => {
    const { idOrUsername } = idOrUsernameParamSchema.parse(request.params);
    const profile = await deps.user.getPublicProfile(idOrUsername);
    return reply.code(200).send(profile);
  });
}

export function userRouteOperations(): OpenApiOperationDefinition[] {
  return [
    {
      method: 'get',
      path: '/api/v1/users/me',
      summary: 'Get the authenticated profile',
      tags: ['users'],
      authenticated: true,
      responses: {
        '200': { description: 'Own profile (never includes the password hash)', schema: publicUserSchema },
        '401': { description: 'Missing or invalid access token' },
        '404': { description: 'User no longer exists' },
      },
    },
    {
      method: 'get',
      path: '/api/v1/users/{idOrUsername}',
      summary: 'Get a public profile by id or username',
      description: 'Accepts a UUID or a username; never returns the email or any internal field.',
      tags: ['users'],
      params: idOrUsernameParamSchema,
      responses: {
        '200': { description: 'Public profile', schema: publicProfileSchema },
        '400': { description: 'Value is neither a UUID nor a valid username' },
        '404': { description: 'No user matches the given id or username' },
      },
    },
  ];
}
