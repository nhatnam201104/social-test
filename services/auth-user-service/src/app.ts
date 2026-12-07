import type { FastifyInstance } from 'fastify';

import { createServer, type CreateServerOptions, type ServiceServer } from '@social/service-kit';

import type { AuthServiceConfig } from './config.js';
import { defaultMigrationsDirectory, loadMigrations, runMigrations } from './db/migrate.js';
import { createPgDatabase, type Database } from './db/pool.js';
import { TokenService } from './domain/tokens.js';
import { registerOpenApiDocumentation } from './routes/openapi.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerUserRoutes } from './routes/user.js';
import { createAuthService, createUserService } from './services/auth-service.js';

export const API_PREFIX = '/api/v1';

export interface BuiltApp {
  server: ServiceServer;
  app: FastifyInstance;
  db: Database;
  config: AuthServiceConfig;
  shutdown: () => Promise<void>;
}

export interface BuildAppOptions {
  config: AuthServiceConfig;
  /** Override the database handle (tests inject a pg-mem adapter). */
  db?: Database;
  /**
   * Force the boot-time migration run on or off.
   *
   * When omitted, `RUN_MIGRATIONS_ON_BOOT` from the loaded config decides (documented default:
   * `true`, so `npm run dev:auth` brings an empty `auth_db` up to date). Tests pass `true` here
   * because they migrate explicitly to assert idempotency.
   */
  skipMigrations?: boolean;
  migrationsDirectory?: string;
  /** Inject a deterministic clock/logger destination for tests. */
  loggerDestination?: CreateServerOptions['loggerDestination'];
  fastifyOptions?: CreateServerOptions['fastifyOptions'];
  /** Injectable clock for the token service (tests jump past `exp` without waiting). */
  now?: () => Date;
}

/**
 * Compose the whole service: database, migrations, token service, routes.
 *
 * Nothing is listened on here — `buildApp` is pure wiring so tests can drive it with
 * `app.inject()` and the real entrypoint (`server.ts`) only adds `listen` + shutdown hooks.
 */
export async function buildApp(options: BuildAppOptions): Promise<BuiltApp> {
  const { config } = options;

  const db =
    options.db ??
    createPgDatabase({
      connectionString: config.DATABASE_URL,
      maxPoolSize: config.DATABASE_POOL_MAX,
      connectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
    });

  if (!(options.skipMigrations ?? !config.RUN_MIGRATIONS_ON_BOOT)) {
    const migrations = await loadMigrations(options.migrationsDirectory ?? defaultMigrationsDirectory());
    await runMigrations(db, migrations, { advisoryLock: config.NODE_ENV !== 'test' });
  }

  const tokens = new TokenService({ config, ...(options.now ? { now: options.now } : {}) });

  const server = createServer({
    serviceName: config.SERVICE_NAME,
    port: config.PORT,
    host: config.HOST,
    logLevel: config.LOG_LEVEL,
    // `/ready` proves auth_db is reachable — the only dependency this service owns in Đợt 1b-i.
    readinessChecks: {
      authDb: async () => {
        await db.ping();
      },
    },
    openapi: {
      title: 'auth-user-service API',
      version: '1.0.0',
      description:
        'Registration, login, refresh-token rotation with reuse detection, logout and user profiles.',
    },
    ...(options.loggerDestination ? { loggerDestination: options.loggerDestination } : {}),
    ...(options.fastifyOptions ? { fastifyOptions: options.fastifyOptions } : {}),
  });

  const { app, openapi } = server;
  const auth = createAuthService({ db, tokens });
  const user = createUserService(db);

  registerOpenApiDocumentation(app, openapi);

  // Business routes live under `/api/v1`; probes and the document stay at the root.
  await app.register(
    async (instance: FastifyInstance) => {
      registerAuthRoutes(instance, { auth, tokens });
      registerUserRoutes(instance, { user, tokens });
    },
    { prefix: API_PREFIX },
  );

  return {
    server,
    app,
    db,
    config,
    shutdown: async () => {
      await server.close();
      await db.close();
    },
  };
}
