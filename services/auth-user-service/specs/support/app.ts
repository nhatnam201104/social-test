import { Writable } from 'node:stream';

import type { FastifyInstance } from 'fastify';

import { buildApp } from '../../src/app.js';
import type { AuthServiceConfig } from '../../src/config.js';
import { TokenService } from '../../src/domain/tokens.js';
import type { Database } from '../../src/db/pool.js';
import { createMigratedTestDatabase, type TestDatabase } from './database.js';

export const TEST_ACCESS_SECRET = 'placeholder-test-access-secret-value-32-chars';
export const TEST_REFRESH_SECRET = 'placeholder-test-refresh-secret-value-32-chars';

export function testConfig(overrides: Partial<AuthServiceConfig> = {}): AuthServiceConfig {
  return {
    NODE_ENV: 'test',
    SERVICE_NAME: 'auth-user-service',
    HOST: '127.0.0.1',
    PORT: 3001,
    LOG_LEVEL: 'info',
    DATABASE_URL: 'postgresql://auth_svc:local_dev_auth_pass@localhost:5432/auth_db',
    DATABASE_POOL_MAX: 5,
    DATABASE_CONNECTION_TIMEOUT_MS: 1000,
    SHUTDOWN_TIMEOUT_MS: 1000,
    JWT_ISSUER: 'social-test',
    JWT_AUDIENCE: 'social-test-api',
    JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
    JWT_REFRESH_SECRET: TEST_REFRESH_SECRET,
    JWT_ACCESS_TTL_SECONDS: 900,
    JWT_REFRESH_TTL_SECONDS: 1_209_600,
    RUN_MIGRATIONS_ON_BOOT: false,
    ...overrides,
  };
}

export interface TestApp {
  app: FastifyInstance;
  db: TestDatabase;
  tokens: TokenService;
  config: AuthServiceConfig;
  logLines: () => Record<string, unknown>[];
  logRaw: () => string;
  dispose: () => Promise<void>;
}

/** Build the real service (routes + handlers) on top of an in-memory auth_db. */
export async function createTestApp(
  options: {
    config?: Partial<AuthServiceConfig>;
    db?: TestDatabase;
    now?: () => Date;
  } = {},
): Promise<TestApp> {
  const db = options.db ?? (await createMigratedTestDatabase()).db;
  const config = testConfig(options.config);

  const lines: string[] = [];
  const destination = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(chunk.toString('utf8'));
      callback();
    },
  });

  const built = await buildApp({
    config,
    db: db as unknown as Database,
    skipMigrations: true,
    loggerDestination: destination,
    ...(options.now ? { now: options.now } : {}),
  });

  await built.app.ready();

  return {
    app: built.app,
    db,
    tokens: new TokenService({ config, ...(options.now ? { now: options.now } : {}) }),
    config,
    logLines: () =>
      lines
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
    logRaw: () => lines.join(''),
    dispose: async () => {
      await built.app.close();
      await db.close();
    },
  };
}

export interface RegisteredUser {
  id: string;
  email: string;
  username: string;
  password: string;
  accessToken: string;
  refreshToken: string;
}

export const VALID_PASSWORD = 'placeholder-correct-horse-battery-staple';

/** Register one account through the HTTP layer (the same path a client would take). */
export async function registerUser(
  app: FastifyInstance,
  overrides: { email?: string; username?: string; password?: string; displayName?: string } = {},
): Promise<RegisteredUser> {
  const email = overrides.email ?? 'alice@example.com';
  const username = overrides.username ?? 'alice';
  const password = overrides.password ?? VALID_PASSWORD;

  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: {
      email,
      username,
      password,
      ...(overrides.displayName ? { displayName: overrides.displayName } : {}),
    },
  });

  if (response.statusCode !== 201) {
    throw new Error(`Registration failed (${response.statusCode}): ${response.body}`);
  }

  const body = response.json() as {
    user: { id: string };
    tokens: { accessToken: string; refreshToken: string };
  };

  return {
    id: body.user.id,
    email,
    username,
    password,
    accessToken: body.tokens.accessToken,
    refreshToken: body.tokens.refreshToken,
  };
}
