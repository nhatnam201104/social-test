import { randomUUID } from 'node:crypto';

import { loadGatewayConfig, type GatewayConfig } from '../../src/config.js';

export const GRAPH_UPSTREAM = 'http://graph-upstream.local:3002';
export const AUTH_UPSTREAM = 'http://auth-upstream.local:3001';

/** Graph IDs used by the routing/security specs. */
export const GRAPH_USER_A = '11111111-1111-4111-8111-111111111111';
export const GRAPH_USER_B = '22222222-2222-4222-8222-222222222222';

/**
 * Gateway config that points the two upstreams at *different* origins.
 *
 * Distinct origins are what make the routing assertions meaningful: a request that leaks to the
 * wrong service shows up as a different `pathname`/host in the captured requests.
 */
export function createGraphGatewayConfig(
  overrides: Record<string, string | undefined> = {},
): GatewayConfig {
  return loadGatewayConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    API_GATEWAY_PORT: '3000',
    AUTH_SERVICE_URL: AUTH_UPSTREAM,
    GRAPH_SERVICE_URL: GRAPH_UPSTREAM,
    REDIS_URL: 'redis://localhost:6379',
    JWT_ACCESS_SECRET: 'placeholder-gateway-access-secret-0123456789abcdef',
    JWT_ISSUER: 'social-test',
    JWT_AUDIENCE: 'social-test-api',
    RATE_LIMIT_WINDOW_MS: '60000',
    RATE_LIMIT_MAX: '20',
    RATE_LIMIT_FAILURE_MODE: 'fail-open',
    UPSTREAM_TIMEOUT_MS: '2000',
    READINESS_TIMEOUT_MS: '1000',
    ...overrides,
  });
}

/** A fresh valid-looking UUID for tests that only need "some id". */
export function newId(): string {
  return randomUUID();
}
