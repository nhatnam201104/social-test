import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { UpstreamProxy } from '../proxy/upstream-proxy.js';
import type { GatewayRateLimiter } from '../rate-limit/redis-rate-limiter.js';
import { authenticateRequest, type AccessTokenVerifier } from '../security/jwt-guard.js';

export interface GatewayRoutesDeps {
  authProxy: UpstreamProxy;
  /** social-graph-service proxy (:3002) — `undefined` when the upstream is not configured. */
  graphProxy?: UpstreamProxy;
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
async function handleProtectedRoute(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: GatewayRoutesDeps,
  proxy: UpstreamProxy,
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

  await proxy.forward(request, reply, { authenticated: true });
}

/**
 * Execute the public-route pipeline:
 * 1. Enforce per-IP rate limiting (`social:ratelimit:ip:<ip>`).
 * 2. Forward to upstream without any `x-user-*`, `x-internal-*` or `authorization` headers.
 */
async function handlePublicRoute(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: GatewayRoutesDeps,
  proxy: UpstreamProxy,
): Promise<void> {
  await deps.rateLimiter.enforce(request, reply, {
    scope: 'ip',
    identifier: request.ip,
  });

  await proxy.forward(request, reply, { authenticated: false });
}

/**
 * Register the gateway routes under `/api/v1`.
 *
 * Explicit allow-listed routes guarantee that protected endpoints can never accidentally fall
 * through to an unauthenticated wildcard proxy.
 *
 * Upstream map (contract §3.1 / phase-1 plan §2):
 * - `auth-user-service` (:3001) — `/auth/*`, `/users/me`, `/users/:idOrUsername`
 * - `social-graph-service` (:3002) — `/follows`, `/follows/:followeeId`, `/users/:userId/{followers,following,follow-stats}`
 *
 * Route precedence: Fastify ranks by segment count and static-vs-parametric weight, so
 * `/users/:userId/followers` (3 segments) is registered independently of `/users/:idOrUsername`
 * (2 segments) and can never shadow it.
 */
export function registerGatewayRoutes(app: FastifyInstance, deps: GatewayRoutesDeps): void {
  const { authProxy, graphProxy } = deps;

  // ---------------------------------------------------------------- auth-user-service routes

  // Public auth endpoints
  app.post('/auth/register', async (request, reply) => {
    await handlePublicRoute(request, reply, deps, authProxy);
  });

  app.post('/auth/login', async (request, reply) => {
    await handlePublicRoute(request, reply, deps, authProxy);
  });

  app.post('/auth/refresh', async (request, reply) => {
    await handlePublicRoute(request, reply, deps, authProxy);
  });

  // Protected auth endpoint
  app.post('/auth/logout', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, authProxy);
  });

  // Protected user endpoint (static route takes priority over parametric `:idOrUsername`)
  app.get('/users/me', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, authProxy);
  });

  // Public user profile endpoint (rejects case/encoding variants of `me` through the protected guard)
  app.get<{ Params: { idOrUsername: string } }>('/users/:idOrUsername', async (request, reply) => {
    if (isReservedMeSegment(request.params.idOrUsername)) {
      await handleProtectedRoute(request, reply, deps, authProxy);
      return;
    }
    await handlePublicRoute(request, reply, deps, authProxy);
  });

  // ---------------------------------------------------------------- social-graph-service routes

  if (!graphProxy) {
    // Fail loudly at boot rather than silently serving 404 for half the API surface.
    throw new Error('registerGatewayRoutes requires a graphProxy for social-graph-service routes');
  }

  app.post('/follows', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, graphProxy);
  });

  app.delete<{ Params: { followeeId: string } }>('/follows/:followeeId', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, graphProxy);
  });

  // The three `/users/:userId/*` graph routes are one segment longer than `/users/:idOrUsername`,
  // so they coexist without ambiguity and always require a verified identity.
  app.get<{ Params: { userId: string } }>('/users/:userId/followers', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, graphProxy);
  });

  app.get<{ Params: { userId: string } }>('/users/:userId/following', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, graphProxy);
  });

  app.get<{ Params: { userId: string } }>('/users/:userId/follow-stats', async (request, reply) => {
    await handleProtectedRoute(request, reply, deps, graphProxy);
  });
}
