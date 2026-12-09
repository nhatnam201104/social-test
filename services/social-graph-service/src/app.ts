import type { FastifyInstance } from 'fastify';

import { createServer, type CreateServerOptions, type ServiceServer } from '@social/service-kit';

import { RedisCacheStore, type CacheStore } from './cache/follow-stats-cache.js';
import { createUserDirectoryClient, type FetchLike, type UserDirectoryClient } from './clients/user-directory-client.js';
import type { GraphServiceConfig } from './config.js';
import { defaultMigrationsDirectory, loadMigrations, runMigrations } from './db/migrate.js';
import { createPgDatabase, type Database } from './db/pool.js';
import { OutboxRelay } from './events/outbox-relay.js';
import { RedisStreamPublisher, type StreamPublisher } from './events/stream-publisher.js';
import { createFollowRepository } from './repositories/follow-repository.js';
import { createOutboxRepository } from './repositories/outbox-repository.js';
import { registerFollowRoutes } from './routes/follows.js';
import { registerOpenApiDocumentation } from './routes/openapi.js';
import { createFollowService } from './services/follow-service.js';

export const API_PREFIX = '/api/v1';

export interface BuiltGraphApp {
  server: ServiceServer;
  app: FastifyInstance;
  config: GraphServiceConfig;
  db: Database;
  cache: CacheStore;
  publisher: StreamPublisher;
  relay: OutboxRelay;
  shutdown: () => Promise<void>;
}

export interface BuildGraphAppOptions {
  config: GraphServiceConfig;
  /** Override the database handle (tests inject a pg-mem adapter). */
  db?: Database;
  /** Override the cache (tests inject `InMemoryCacheStore`). */
  cache?: CacheStore;
  /** Override the stream publisher (tests inject `InMemoryStreamPublisher`). */
  publisher?: StreamPublisher;
  /** Override the `auth-user-service` client (tests inject a stub). */
  userDirectory?: UserDirectoryClient;
  /** Override the injected `fetch` used by the user-directory client. */
  fetchImpl?: FetchLike;
  /** Force the boot-time migration run on or off (defaults to `RUN_MIGRATIONS_ON_BOOT`). */
  skipMigrations?: boolean;
  migrationsDirectory?: string;
  /** Start the outbox relay poller (defaults to `OUTBOX_RELAY_ENABLED`). */
  startOutboxRelay?: boolean;
  loggerDestination?: CreateServerOptions['loggerDestination'];
  fastifyOptions?: CreateServerOptions['fastifyOptions'];
  /** Injectable clock (tests pin `occurredAt`). */
  now?: () => Date;
}

/**
 * Compose `social-graph-service` (:3002): Fastify toolkit, graph_db, Redis cache, Redis Streams
 * outbox relay and the five `/api/v1` graph endpoints.
 *
 * Nothing is listened on here — `buildGraphApp` is pure wiring so tests can drive the app with
 * `app.inject()`; the real entrypoint (`server.ts`) only adds `listen` and shutdown hooks.
 */
export async function buildGraphApp(options: BuildGraphAppOptions): Promise<BuiltGraphApp> {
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

  // Created before `createServer()` so the readiness closure can reference it, but only *built*
  // after it so the Redis clients can reuse the server's redacting logger.
  let cacheStore: CacheStore | undefined = options.cache;
  let streamPublisher: StreamPublisher | undefined = options.publisher;

  const server = createServer({
    serviceName: config.SERVICE_NAME,
    port: config.PORT,
    host: config.HOST,
    logLevel: config.LOG_LEVEL,
    // `/ready` proves both dependencies this service owns: graph_db and Redis (contract §2.1).
    readinessChecks: {
      graphDb: async () => {
        await db.ping();
      },
      redis: async () => {
        if (!cacheStore) {
          throw new Error('Redis cache not initialized');
        }
        await cacheStore.ping();
      },
    },
    openapi: {
      title: 'social-graph-service API',
      version: '1.0.0',
      description:
        'Idempotent follow/unfollow, keyset-paginated follower/following lists, cached follow counters and a transactional outbox publishing user.followed / user.unfollowed on the Redis Stream social:events:v1.',
    },
    ...(options.loggerDestination ? { loggerDestination: options.loggerDestination } : {}),
    ...(options.fastifyOptions ? { fastifyOptions: options.fastifyOptions } : {}),
  });

  const { app, openapi, logger } = server;

  if (!cacheStore) {
    cacheStore = new RedisCacheStore({ redisUrl: config.REDIS_URL, logger });
  }
  if (!streamPublisher) {
    streamPublisher = new RedisStreamPublisher({ redisUrl: config.REDIS_URL, logger });
  }

  const cache: CacheStore = cacheStore;
  const publisher: StreamPublisher = streamPublisher;

  const users =
    options.userDirectory ??
    createUserDirectoryClient({
      baseUrl: config.AUTH_SERVICE_URL,
      timeoutMs: config.AUTH_SERVICE_TIMEOUT_MS,
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    });

  const followService = createFollowService({
    db,
    follows: createFollowRepository(db),
    outbox: createOutboxRepository(),
    users,
    cache,
    followStatsCacheTtlSeconds: config.GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS,
    logger,
    ...(options.now ? { now: options.now } : {}),
  });

  const relay = new OutboxRelay({
    db,
    publisher,
    logger,
    batchSize: config.OUTBOX_BATCH_SIZE,
  });

  registerOpenApiDocumentation(app, openapi);

  await app.register(
    async (instance: FastifyInstance) => {
      registerFollowRoutes(instance, { followService });
    },
    { prefix: API_PREFIX },
  );

  if (options.startOutboxRelay ?? config.OUTBOX_RELAY_ENABLED) {
    relay.start(config.OUTBOX_POLL_INTERVAL_MS);
  }

  let shutdownDone = false;

  return {
    server,
    app,
    config,
    db,
    cache,
    publisher,
    relay,
    shutdown: async () => {
      if (shutdownDone) {
        return;
      }
      shutdownDone = true;
      // Order matters: stop producing work, drain HTTP, then release the dependencies.
      relay.stop();
      await server.close();
      await Promise.allSettled([publisher.close(), cache.close()]);
      await db.close();
    },
  };
}
