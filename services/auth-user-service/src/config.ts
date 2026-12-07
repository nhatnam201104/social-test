import { z } from 'zod';

import { createServiceConfigSchema, jwtConfigSchema, loadServiceConfig } from '@social/service-kit';

/**
 * Environment contract of auth-user-service (:3001).
 *
 * All values are read once at boot; a missing/invalid key aborts the process with a
 * `ConfigError` that lists the offending field paths (never the raw values).
 *
 * `.env.example` names the auth-specific variables `AUTH_*` (they are shared by the whole local
 * compose stack), while the toolkit expects the generic names. `normalizeAuthServiceEnv` bridges
 * the two so both spellings work and no deployment has to rename its variables.
 */
export const authServiceConfigSchema = createServiceConfigSchema({
  SERVICE_NAME: z.string().trim().min(1).default('auth-user-service'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3001),
  // auth_db — the only database this service is allowed to touch (Database-per-Service).
  DATABASE_URL: z
    .string()
    .trim()
    .min(1)
    .refine((value) => value.startsWith('postgresql://') || value.startsWith('postgres://'), {
      message: 'DATABASE_URL must be a postgresql:// or postgres:// connection string',
    }),
  JWT_ACCESS_SECRET: jwtConfigSchema.shape.JWT_ACCESS_SECRET,
  JWT_REFRESH_SECRET: jwtConfigSchema.shape.JWT_REFRESH_SECRET,
  JWT_ISSUER: jwtConfigSchema.shape.JWT_ISSUER,
  JWT_AUDIENCE: jwtConfigSchema.shape.JWT_AUDIENCE,
  JWT_ACCESS_TTL_SECONDS: jwtConfigSchema.shape.JWT_ACCESS_TTL_SECONDS,
  JWT_REFRESH_TTL_SECONDS: jwtConfigSchema.shape.JWT_REFRESH_TTL_SECONDS,
  /** Run pending migrations on boot (local dev convenience; CI/prod run the CLI explicitly). */
  RUN_MIGRATIONS_ON_BOOT: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
});

export type AuthServiceConfig = z.infer<typeof authServiceConfigSchema>;

/** `AUTH_*` → generic name, only when the generic name is absent. */
const AUTH_ENV_ALIASES: readonly [generic: string, authSpecific: string][] = [
  ['SERVICE_NAME', 'AUTH_SERVICE_NAME'],
  ['HOST', 'AUTH_SERVICE_HOST'],
  ['PORT', 'AUTH_SERVICE_PORT'],
  ['DATABASE_URL', 'AUTH_DATABASE_URL'],
  ['DATABASE_POOL_MAX', 'AUTH_DATABASE_POOL_MAX'],
  ['DATABASE_CONNECTION_TIMEOUT_MS', 'AUTH_DATABASE_CONNECTION_TIMEOUT_MS'],
  ['SHUTDOWN_TIMEOUT_MS', 'AUTH_SERVICE_SHUTDOWN_TIMEOUT_MS'],
];

/** Copy `AUTH_*` values onto their generic names without overwriting anything already set. */
export function normalizeAuthServiceEnv(
  env: Record<string, string | undefined> = process.env,
): Record<string, string | undefined> {
  const normalized: Record<string, string | undefined> = { ...env };

  for (const [generic, authSpecific] of AUTH_ENV_ALIASES) {
    if (normalized[generic] === undefined && env[authSpecific] !== undefined) {
      normalized[generic] = env[authSpecific];
    }
  }

  return normalized;
}

export function loadAuthServiceConfig(env: Record<string, string | undefined> = process.env): AuthServiceConfig {
  return loadServiceConfig(authServiceConfigSchema, normalizeAuthServiceEnv(env));
}
