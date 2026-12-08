import { unauthorized } from '@social/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { extractBearerToken, type TokenService } from '../domain/tokens.js';

declare module 'fastify' {
  interface FastifyRequest {
    /** Verified `sub` of the presented access token (set by `requireAuth`). */
    userId?: string;
  }
}

/**
 * Authenticate a request from its `authorization: Bearer <access token>` header.
 *
 * Only `scope=access` tokens are accepted: a refresh token presented here fails verification, so
 * it can never be used as a session credential. Throws a 401 `AppError` on any failure.
 */
export async function requireAuth(request: FastifyRequest, tokens: TokenService): Promise<string> {
  const token = extractBearerToken(request.headers.authorization);
  if (!token) {
    throw unauthorized('Missing bearer access token');
  }

  try {
    const claims = await tokens.verify(token, 'access');
    request.userId = claims.sub;
    return claims.sub;
  } catch {
    throw unauthorized('Invalid or expired access token');
  }
}

/** Pre-handler helper: run `requireAuth` and remember the user id on the request. */
export function createAuthGuard(tokens: TokenService) {
  return async function authGuard(request: FastifyRequest, _reply: FastifyReply): Promise<void> {
    await requireAuth(request, tokens);
  };
}

/** The authenticated user id, or a 401 when the guard was not applied. */
export function currentUserId(request: FastifyRequest): string {
  if (!request.userId) {
    throw unauthorized('Authentication required');
  }
  return request.userId;
}
