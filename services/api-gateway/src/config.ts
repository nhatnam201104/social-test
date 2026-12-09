import { z } from 'zod';

import { createServiceConfigSchema, jwtConfigSchema, loadServiceConfig } from '@social/service-kit';

/**
 * HTTP(S) upstream base URL schema.
 *
 * Strips trailing slashes so callers can safely concatenate route paths without double slashes.
 */
export const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => value.startsWith('http://') || value.startsWith('https://'), {
    message: 'Must be an http:// or https:// URL',
  })
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0;
      } catch {
        return false;
      }
    },
    { message: 'Must be an absolute HTTP(S) URL with a host' },
  )
  .transform((value) => value.replace(/\/+$/, ''));

/** Redis connection URL schema (`redis://` or `rediss://`). */
export const redisUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => value.startsWith('redis://') || value.startsWith('rediss://'), {
    message: 'REDIS_URL must be a redis:// or rediss:// connection string',
  })
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (parsed.protocol === 'redis:' || parsed.protocol === 'rediss:') && parsed.hostname.length > 0;
      } catch {
        return false;
      }
    },
    { message: 'REDIS_URL must be an absolute Redis URL with a host' },
  );

export const rateLimitFailureModeSchema = z.enum(['fail-open', 'fail-closed']);

export type RateLimitFailureMode = z.infer<typeof rateLimitFailureModeSchema>;

/**
 * Environment contract of api-gateway (:3000).
 *
 * Least-privilege note: the gateway only verifies JWT access tokens, so it intentionally requires
 * `JWT_ACCESS_SECRET` and does NOT read `JWT_REFRESH_SECRET` or any PostgreSQL `DATABASE_URL`.
 */
export const gatewayConfigSchema = createServiceConfigSchema({
  SERVICE_NAME: z.string().trim().min(1).default('api-gateway'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  AUTH_SERVICE_URL: httpUrlSchema.default('http://localhost:3001'),
  /** social-graph-service (:3002) — follow/unfollow, follower lists and follow counters. */
  GRAPH_SERVICE_URL: httpUrlSchema.default('http://localhost:3002'),
  REDIS_URL: redisUrlSchema,
  JWT_ACCESS_SECRET: jwtConfigSchema.shape.JWT_ACCESS_SECRET,
  JWT_ISSUER: jwtConfigSchema.shape.JWT_ISSUER,
  JWT_AUDIENCE: jwtConfigSchema.shape.JWT_AUDIENCE,
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1_000).max(3_600_000).default(60_000),
  RATE_LIMIT_MAX: z.coerce.number().int().min(1).max(100_000).default(60),
  /**
   * Behaviour when Redis cannot be reached during a rate-limit check.
   * Default `fail-open` follows ADR-0003 (controlled fail-open + warn log + degraded counter);
   * operators can tighten to `fail-closed` (503) via environment variable if desired.
   */
  RATE_LIMIT_FAILURE_MODE: rateLimitFailureModeSchema.default('fail-open'),
  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  READINESS_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
  TRUST_PROXY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

export type GatewayConfig = z.infer<typeof gatewayConfigSchema>;

/** `API_GATEWAY_*` / shared `.env.example` names → generic config names when absent. */
const GATEWAY_ENV_ALIASES: readonly [generic: string, alias: string][] = [
  ['SERVICE_NAME', 'API_GATEWAY_NAME'],
  ['HOST', 'API_GATEWAY_HOST'],
  ['PORT', 'API_GATEWAY_PORT'],
  ['SHUTDOWN_TIMEOUT_MS', 'API_GATEWAY_SHUTDOWN_TIMEOUT_MS'],
  ['AUTH_SERVICE_URL', 'AUTH_SERVICE_BASE_URL'],
  ['GRAPH_SERVICE_URL', 'GRAPH_SERVICE_BASE_URL'],
];

/** Copy gateway-specific env aliases onto their canonical names without overwriting explicit keys. */
export function normalizeGatewayEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = { ...env };

  for (const [canonical, alias] of GATEWAY_ENV_ALIASES) {
    if (normalized[canonical] === undefined && env[alias] !== undefined) {
      normalized[canonical] = env[alias];
    }
  }

  return normalized;
}

export function loadGatewayConfig(
  env: Record<string, string | undefined> = process.env,
): GatewayConfig {
  return loadServiceConfig(gatewayConfigSchema, normalizeGatewayEnv(env));
}
