import { z } from 'zod';

import { baseServiceConfigSchema, loadConfig, type ConfigIssue } from '@social/common';

/**
 * Connection-string schema for a service-owned PostgreSQL database.
 *
 * Only `postgresql://` / `postgres://` URLs are accepted so a typo such as `mysql://…` fails at
 * boot instead of at the first query. The URL is never logged by the toolkit and is redacted by
 * the shared logger.
 */
export const databaseUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((value) => value.startsWith('postgresql://') || value.startsWith('postgres://'), {
    message: 'DATABASE_URL must be a postgresql:// or postgres:// connection string',
  })
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (url.protocol === 'postgresql:' || url.protocol === 'postgres:') && url.hostname.length > 0;
      } catch {
        return false;
      }
    },
    { message: 'DATABASE_URL must be an absolute URL with a host' },
  );

/**
 * Standard service configuration: everything every service needs, plus an optional service-owned
 * database connection. Service-specific keys are added with `createServiceConfigSchema({ … })`.
 */
export const serviceConfigSchema = baseServiceConfigSchema.extend({
  DATABASE_URL: databaseUrlSchema.optional(),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_CONNECTION_TIMEOUT_MS: z.coerce.number().int().min(0).max(60_000).default(5_000),
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(0).max(120_000).default(10_000),
});

export type ServiceConfig = z.infer<typeof serviceConfigSchema>;

/**
 * JWT configuration shared by the services that mint or verify tokens.
 *
 * The secrets have a hard 32-character minimum because HS256 keys shorter than the hash output
 * size weaken the MAC. `.env.example` only ships `change-me-local-dev-*` placeholders.
 */
export const jwtConfigSchema = z.object({
  JWT_ISSUER: z.string().trim().min(1).max(128).default('social-test'),
  JWT_AUDIENCE: z.string().trim().min(1).max(128).default('social-test-api'),
  JWT_ACCESS_SECRET: z.string().min(32).max(512),
  JWT_REFRESH_SECRET: z.string().min(32).max(512),
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(30).max(86_400).default(900),
  JWT_REFRESH_TTL_SECONDS: z.coerce.number().int().min(60).max(31_536_000).default(1_209_600),
});

export type JwtConfig = z.infer<typeof jwtConfigSchema>;

/** Extend the standard service schema with service-specific keys (Zod v4 `extend`). */
export function createServiceConfigSchema<TShape extends z.ZodRawShape>(shape: TShape) {
  return serviceConfigSchema.extend(shape);
}

/**
 * Validate the process environment against a schema and throw `ConfigError` on failure.
 *
 * Thin, typed wrapper around `@social/common`'s `loadConfig`: it keeps one entry point for every
 * service so call sites never reach for `process.env` directly.
 */
export function loadServiceConfig<TSchema extends z.ZodType>(
  schema: TSchema,
  env: Record<string, string | undefined> = process.env,
): z.infer<TSchema> {
  return loadConfig(schema, env);
}

/** Collect `ConfigError.issues` in a log-safe shape (never includes the rejected raw value). */
export function describeConfigIssues(issues: readonly ConfigIssue[]): string {
  return issues.map((issue) => `${issue.path}: ${issue.message}`).join('; ');
}
