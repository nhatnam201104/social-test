import type { FastifyInstance } from 'fastify';

import { createServer, type CreateServerOptions, type ServiceServer } from '@social/service-kit';

import type { GatewayConfig } from './config.js';
import { UpstreamProxy, type FetchLike } from './proxy/upstream-proxy.js';
import {
  GatewayRateLimiter,
  RedisRateLimitStore,
  type RateLimitStore,
} from './rate-limit/redis-rate-limiter.js';
import { registerGatewayRoutes } from './routes/gateway.js';
import { registerOpenApiDocumentation } from './routes/openapi.js';
import { AccessTokenVerifier } from './security/jwt-guard.js';
import { registerTrustedHeaderSanitizer } from './security/trusted-headers.js';

export const API_PREFIX = '/api/v1';

export interface BuiltGatewayApp {
  server: ServiceServer;
  app: FastifyInstance;
  config: GatewayConfig;
  rateLimiter: GatewayRateLimiter;
  rateLimitStore: RateLimitStore;
  shutdown: () => Promise<void>;
}

export interface BuildGatewayAppOptions {
  config: GatewayConfig;
  /** Injectable rate-limit store (tests pass `InMemoryRateLimitStore`). */
  rateLimitStore?: RateLimitStore;
  /** Injectable fetch implementation for proxying & upstream readiness (tests pass a stub). */
  fetchImpl?: FetchLike;
  /** Injectable clock for JWT expiry & rate-limit window tests. */
  now?: () => Date;
  /** Injectable pino destination (tests assert log redaction and request-id lines). */
  loggerDestination?: CreateServerOptions['loggerDestination'];
  fastifyOptions?: CreateServerOptions['fastifyOptions'];
}

/**
 * Compose `api-gateway` (:3000): Fastify server toolkit, mandatory header sanitizer, JWT verifier,
 * Redis rate limiter, upstream reverse proxy, readiness checks and OpenAPI 3.1 registry.
 *
 * Pure wiring without binding a socket so unit tests can drive the gateway via `app.inject()`.
 */
export async function buildGatewayApp(options: BuildGatewayAppOptions): Promise<BuiltGatewayApp> {
  const { config } = options;

  const authProxy = new UpstreamProxy({
    upstreamBaseUrl: config.AUTH_SERVICE_URL,
    upstreamName: 'auth-user-service',
    timeoutMs: config.UPSTREAM_TIMEOUT_MS,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  // social-graph-service (:3002) — same proxy implementation, so header stripping, request-id
  // propagation, origin escape guards and 503 mapping are identical by construction.
  const graphProxy = new UpstreamProxy({
    upstreamBaseUrl: config.GRAPH_SERVICE_URL,
    upstreamName: 'social-graph-service',
    timeoutMs: config.UPSTREAM_TIMEOUT_MS,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });

  // Create server first so its redacting logger is available to the Redis client if we own it.
  let rateLimitStore: RateLimitStore | undefined = options.rateLimitStore;

  const server = createServer({
    serviceName: config.SERVICE_NAME,
    port: config.PORT,
    host: config.HOST,
    logLevel: config.LOG_LEVEL,
    readinessTimeoutMs: config.READINESS_TIMEOUT_MS,
    readinessChecks: {
      redis: async () => {
        if (!rateLimitStore) {
          throw new Error('Redis store not initialized');
        }
        await rateLimitStore.ping();
      },
      authService: async () => {
        await authProxy.checkReadiness(config.READINESS_TIMEOUT_MS);
      },
    },
    openapi: {
      title: 'api-gateway API',
      version: '1.0.0',
      description:
        'Single entry point for social-test: JWT access-token verification, mandatory spoofed header stripping, Redis rate limiting and reverse proxy.',
    },
    ...(options.loggerDestination ? { loggerDestination: options.loggerDestination } : {}),
    fastifyOptions: {
      trustProxy: config.TRUST_PROXY,
      ...options.fastifyOptions,
    },
  });

  if (!rateLimitStore) {
    rateLimitStore = new RedisRateLimitStore({
      redisUrl: config.REDIS_URL,
      logger: server.logger,
      connectTimeoutMs: config.READINESS_TIMEOUT_MS,
    });
  }

  const resolvedStore = rateLimitStore;
  const { app, openapi } = server;

  // ADR-0002: strip x-user-* and x-internal-* unconditionally on EVERY request before routing.
  registerTrustedHeaderSanitizer(app);

  const tokenVerifier = new AccessTokenVerifier({
    config,
    ...(options.now ? { now: options.now } : {}),
  });

  const rateLimiter = new GatewayRateLimiter({
    store: resolvedStore,
    windowMs: config.RATE_LIMIT_WINDOW_MS,
    max: config.RATE_LIMIT_MAX,
    failureMode: config.RATE_LIMIT_FAILURE_MODE,
    ...(options.now ? { now: options.now } : {}),
  });

  registerOpenApiDocumentation(app, openapi);

  await app.register(
    async (instance: FastifyInstance) => {
      registerGatewayRoutes(instance, {
        authProxy,
        graphProxy,
        tokenVerifier,
        rateLimiter,
      });
    },
    { prefix: API_PREFIX },
  );

  let shutdownDone = false;

  return {
    server,
    app,
    config,
    rateLimiter,
    rateLimitStore: resolvedStore,
    shutdown: async () => {
      if (shutdownDone) {
        return;
      }
      shutdownDone = true;
      await server.close();
      await resolvedStore.close();
    },
  };
}
