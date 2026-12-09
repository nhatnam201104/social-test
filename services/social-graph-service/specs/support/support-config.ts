import { loadGraphServiceConfig, type GraphServiceConfig } from '../../src/config.js';

/** A valid config object for tests (no Redis/Postgres connection is ever opened). */
export function testConfig(overrides: Partial<GraphServiceConfig> = {}): GraphServiceConfig {
  return {
    NODE_ENV: 'test',
    SERVICE_NAME: 'social-graph-service',
    HOST: '127.0.0.1',
    PORT: 3002,
    LOG_LEVEL: 'info',
    DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
    DATABASE_POOL_MAX: 5,
    DATABASE_CONNECTION_TIMEOUT_MS: 1000,
    SHUTDOWN_TIMEOUT_MS: 1000,
    REDIS_URL: 'redis://localhost:6379',
    AUTH_SERVICE_URL: 'http://localhost:3001',
    AUTH_SERVICE_TIMEOUT_MS: 500,
    GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS: 30,
    OUTBOX_RELAY_ENABLED: false,
    OUTBOX_POLL_INTERVAL_MS: 1000,
    OUTBOX_BATCH_SIZE: 100,
    RUN_MIGRATIONS_ON_BOOT: false,
    ...overrides,
  };
}

/** Build a config from a plain env map (exercises the `GRAPH_*` aliases and Zod validation). */
export function loadTestConfig(env: Record<string, string | undefined>): GraphServiceConfig {
  return loadGraphServiceConfig({
    NODE_ENV: 'test',
    GRAPH_DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
    REDIS_URL: 'redis://localhost:6379',
    ...env,
  });
}
