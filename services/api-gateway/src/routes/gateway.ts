import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { UpstreamProxy } from '../proxy/upstream-proxy.js';
import type { GatewayRateLimiter } from '../rate-limit/redis-rate-limiter.js';
import { authenticateRequest, type AccessTokenVerifier } from '../security/jwt-guard.js';

export interface GatewayRoutesDeps {
  authProxy: UpstreamProxy;
  tokenVerifier: AccessTokenVerifier;
  rateLimiter: GatewayRateLimiter;
}

/**
 * Determine whether a `:idOrUsername` path segment is a case/encoding variant of the reserved
 * `/users/me` endpoint so callers can never bypass the JWT guard with `/users/ME` or `/users/%6de`.
 */
function isReservedMeSegment(rawParam: string): boolean {
  try {
    return decodeURIComponent(rawParam).trim().toLowerCase() === 'me';
  } catch {
    return rawParam.trim().toLowerCase() === 'me';
  }
}

/**
 * Execute the protected-route security pipeline:
 * 1. Verify Bearer JWT access token (`scope=access`) at the gateway edge.
 * 2. Enforce rate limiting:
 *    - valid JWT → per-user bucket (`social:ratelimit:user:<subId>`) per ADR-0003,
 *    - missing/invalid JWT → per-IP bucket (`social:ratelimit:ip:<ip>`) BEFORE re-throwing `401`
 *      so brute-force / token-stuffing traffic still hits `429`.
 * 3. Forward to upstream with trusted `x-user-id`, `x-user-roles`, `x-internal-request` headers.
 */
async function handleProtectedAuthRoute(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: GatewayRoutesDeps,
): Promise<void> {
  let authError: unknown;
  try {
    await authenticateRequest(request, deps.tokenVerifier);
  } catch (err: unknown) {
    authError = err;
  }

  if (authError !== undefined || !request.authUser) {
    await deps.rateLimiter.enforce(request, reply, {
      scope: 'ip',
      identifier: request.ip,
    });
    throw authError;
  }

  await deps.rateLimiter.enforce(request, reply, {
    scope: 'user',
    identifier: request.authUser.userId,
  });

  await deps.authProxy.forward(request, reply, { authenticated: true });
}

/**
 * Execute the public-route pipeline:
 * 1. Enforce per-IP rate limiting (`social:ratelimit:ip:<ip>`).
 * 2. Forward to upstream without any `x-user-*`, `x-internal-*` or `authorization` headers.
 */
async function handlePublicAuthRoute(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: GatewayRoutesDeps,
): Promise<void> {
  await deps.rateLimiter.enforce(request, reply, {
    scope: 'ip',
    identifier: request.ip,
  });

  await deps.authProxy.forward(request, reply, { authenticated: false });
}

/**
 * Register the Đợt 1b-ii gateway routes under `/api/v1`.
 *
 * Explicit allow-listed routes guarantee that protected endpoints can never accidentally fall
 * through to an unauthenticated wildcard proxy.
 */
export function registerGatewayRoutes(app: FastifyInstance, deps: GatewayRoutesDeps): void {
  // Public auth endpoints
  app.post('/auth/register', async (request, reply) => {
    await handlePublicAuthRoute(request, reply, deps);
  });

  app.post('/auth/login', async (request, reply) => {
    await handlePublicAuthRoute(request, reply, deps);
  });

  app.post('/auth/refresh', async (request, reply) => {
    await handlePublicAuthRoute(request, reply, deps);
  });

  // Protected auth endpoint
  app.post('/auth/logout', async (request, reply) => {
    await handleProtectedAuthRoute(request, reply, deps);
  });

  // Protected user endpoint (static route takes priority over parametric `:idOrUsername`)
  app.get('/users/me', async (request, reply) => {
    await handleProtectedAuthRoute(request, reply, deps);
  });

  // Public user profile endpoint (rejects case/encoding variants of `me` through the protected guard)
  app.get<{ Params: { idOrUsername: string } }>('/users/:idOrUsername', async (request, reply) => {
    if (isReservedMeSegment(request.params.idOrUsername)) {
      await handleProtectedAuthRoute(request, reply, deps);
      return;
    }
    await handlePublicAuthRoute(request, reply, deps);
  });
}
