import { z } from 'zod';

import { createServiceConfigSchema, loadServiceConfig } from '@social/service-kit';

/** Redis connection URL schema (`redis://` or `rediss://`), validated at boot. */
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

/** HTTP(S) base URL of a sibling service, with trailing slashes stripped. */
export const serviceUrlSchema = z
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

/**
 * Environment contract of social-graph-service (:3002).
 *
 * The service owns exactly one database (`graph_db`, role `graph_svc`) — Database-per-Service,
 * ADR-0001 — and reads `auth-user-service` over HTTP when it must prove a `followeeId` exists. No
 * JWT secret is configured here on purpose: per ADR-0002 the gateway is the single authentication
 * boundary, so a downstream service never verifies tokens.
 */
export const graphServiceConfigSchema = createServiceConfigSchema({
  SERVICE_NAME: z.string().trim().min(1).default('social-graph-service'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3002),
  /** graph_db — the only database this service is allowed to touch. */
  DATABASE_URL: z
    .string()
    .trim()
    .min(1)
    .refine((value) => value.startsWith('postgresql://') || value.startsWith('postgres://'), {
      message: 'DATABASE_URL must be a postgresql:// or postgres:// connection string',
    }),
  REDIS_URL: redisUrlSchema,
  /** `auth-user-service` base URL — the HTTP hop that replaces a forbidden cross-DB lookup. */
  AUTH_SERVICE_URL: serviceUrlSchema.default('http://localhost:3001'),
  /** Timeout of the `followeeId` existence probe (bounded: it runs on the request path). */
  AUTH_SERVICE_TIMEOUT_MS: z.coerce.number().int().min(100).max(10_000).default(2_000),
  /** TTL of the `follow-stats` cache entry under `social:graph:follow-stats:<userId>`. */
  GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS: z.coerce.number().int().min(0).max(86_400).default(30),
  /** Enable the outbox → Redis Streams relay worker (disabled in focused unit tests). */
  OUTBOX_RELAY_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** Relay poll interval in milliseconds. */
  OUTBOX_POLL_INTERVAL_MS: z.coerce.number().int().min(50).max(60_000).default(1_000),
  /** Maximum number of outbox rows published per poll (keeps a single tick bounded). */
  OUTBOX_BATCH_SIZE: z.coerce.number().int().min(1).max(1_000).default(100),
  /** Run pending migrations on boot (local dev convenience; CI/prod run the CLI explicitly). */
  RUN_MIGRATIONS_ON_BOOT: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
});

export type GraphServiceConfig = z.infer<typeof graphServiceConfigSchema>;

/** `GRAPH_*` → generic name, only when the generic name is absent (`.env.example` naming). */
const GRAPH_ENV_ALIASES: readonly [generic: string, graphSpecific: string][] = [
  ['SERVICE_NAME', 'GRAPH_SERVICE_NAME'],
  ['HOST', 'GRAPH_SERVICE_HOST'],
  ['PORT', 'GRAPH_SERVICE_PORT'],
  ['DATABASE_URL', 'GRAPH_DATABASE_URL'],
  ['DATABASE_POOL_MAX', 'GRAPH_DATABASE_POOL_MAX'],
  ['DATABASE_CONNECTION_TIMEOUT_MS', 'GRAPH_DATABASE_CONNECTION_TIMEOUT_MS'],
  ['SHUTDOWN_TIMEOUT_MS', 'GRAPH_SERVICE_SHUTDOWN_TIMEOUT_MS'],
];

/** Copy `GRAPH_*` values onto their generic names without overwriting anything already set. */
export function normalizeGraphServiceEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = { ...env };

  for (const [generic, graphSpecific] of GRAPH_ENV_ALIASES) {
    if (normalized[generic] === undefined && env[graphSpecific] !== undefined) {
      normalized[generic] = env[graphSpecific];
    }
  }

  return normalized;
}

export function loadGraphServiceConfig(
  env: Record<string, string | undefined> = process.env,
): GraphServiceConfig {
  return loadServiceConfig(graphServiceConfigSchema, normalizeGraphServiceEnv(env));
}
