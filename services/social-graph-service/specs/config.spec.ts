import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '@social/common';

import { loadGraphServiceConfig, normalizeGraphServiceEnv } from '../src/config.js';

function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) {
      continue;
    }
    const separatorIndex = line.indexOf('=');
    if (separatorIndex <= 0) {
      continue;
    }
    result[line.slice(0, separatorIndex).trim()] = line.slice(separatorIndex + 1).trim();
  }
  return result;
}

/** Walk up from this module until the repository's `.env.example` is found. */
function findRepoRoot(startDir: string): string {
  let current = resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, '.env.example'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(`Cannot locate the repository root above ${resolve(startDir)}`);
}

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

describe('social-graph-service configuration', () => {
  it('loads valid config through the GRAPH_* aliases used by .env.example', () => {
    const config = loadGraphServiceConfig({
      NODE_ENV: 'development',
      LOG_LEVEL: 'debug',
      GRAPH_SERVICE_NAME: 'social-graph-service',
      GRAPH_SERVICE_HOST: '127.0.0.1',
      GRAPH_SERVICE_PORT: '3002',
      GRAPH_SERVICE_SHUTDOWN_TIMEOUT_MS: '8000',
      GRAPH_DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
      GRAPH_DATABASE_POOL_MAX: '7',
      REDIS_URL: 'redis://localhost:6379',
      AUTH_SERVICE_URL: 'http://localhost:3001/',
    });

    assert.equal(config.SERVICE_NAME, 'social-graph-service');
    assert.equal(config.HOST, '127.0.0.1');
    assert.equal(config.PORT, 3002);
    assert.equal(config.SHUTDOWN_TIMEOUT_MS, 8000);
    assert.equal(config.DATABASE_POOL_MAX, 7);
    assert.equal(config.REDIS_URL, 'redis://localhost:6379');
    assert.equal(config.AUTH_SERVICE_URL, 'http://localhost:3001');
    assert.equal(config.AUTH_SERVICE_TIMEOUT_MS, 2_000);
    assert.equal(config.GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS, 30);
    assert.equal(config.OUTBOX_RELAY_ENABLED, true);
    assert.equal(config.OUTBOX_BATCH_SIZE, 100);
    assert.equal(config.RUN_MIGRATIONS_ON_BOOT, true);
  });

  it('prefers a canonical key over its GRAPH_* alias', () => {
    const env = normalizeGraphServiceEnv({
      PORT: '3102',
      GRAPH_SERVICE_PORT: '3002',
      DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@graph.internal:5432/graph_db',
      GRAPH_DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
    });

    assert.equal(env.PORT, '3102');
    assert.equal(env.DATABASE_URL, 'postgresql://graph_svc:local_dev_graph_pass@graph.internal:5432/graph_db');
  });

  it('requires a PostgreSQL DATABASE_URL and rejects foreign schemes', () => {
    assert.throws(
      () => loadGraphServiceConfig({ REDIS_URL: 'redis://localhost:6379' }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /DATABASE_URL/);
        return true;
      },
    );

    assert.throws(
      () =>
        loadGraphServiceConfig({
          DATABASE_URL: 'mysql://graph_svc:placeholder@localhost:3306/graph_db',
          REDIS_URL: 'redis://localhost:6379',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /DATABASE_URL/);
        return true;
      },
    );
  });

  it('requires a Redis URL and rejects non-redis schemes', () => {
    assert.throws(
      () =>
        loadGraphServiceConfig({
          DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /REDIS_URL/);
        return true;
      },
    );

    assert.throws(
      () =>
        loadGraphServiceConfig({
          DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
          REDIS_URL: 'http://localhost:6379',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /REDIS_URL/);
        return true;
      },
    );
  });

  it('validates the auth-service URL and the bounded numeric knobs', () => {
    const base = {
      DATABASE_URL: 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db',
      REDIS_URL: 'redis://localhost:6379',
    };

    assert.throws(
      () => loadGraphServiceConfig({ ...base, AUTH_SERVICE_URL: 'ftp://localhost:3001' }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /AUTH_SERVICE_URL/);
        return true;
      },
    );

    assert.throws(
      () => loadGraphServiceConfig({ ...base, PORT: '0', OUTBOX_BATCH_SIZE: '0' }),
      ConfigError,
    );

    assert.throws(
      () => loadGraphServiceConfig({ ...base, OUTBOX_RELAY_ENABLED: 'sometimes' }),
      ConfigError,
    );

    assert.throws(
      () => loadGraphServiceConfig({ ...base, GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS: '999999' }),
      ConfigError,
    );
  });

  it('never leaks a rejected secret value in the ConfigError message', () => {
    const rejectedUrl = 'postgresql://graph_svc:local_dev_graph_pass@localhost:5432/graph_db';
    assert.throws(
      () =>
        loadGraphServiceConfig({
          DATABASE_URL: rejectedUrl,
          REDIS_URL: 'redis://localhost:6379',
          GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS: 'not-a-number',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS/);
        assert.equal(err.message.includes(rejectedUrl), false);
        return true;
      },
    );
  });

  it('loads directly from the repository .env.example placeholders', async () => {
    const raw = await readFile(join(REPO_ROOT, '.env.example'), 'utf8');
    const config = loadGraphServiceConfig(parseDotEnv(raw));

    assert.equal(config.SERVICE_NAME, 'social-graph-service');
    assert.equal(config.PORT, 3002);
    assert.equal(config.AUTH_SERVICE_URL, 'http://localhost:3001');
    assert.equal(config.REDIS_URL, 'redis://localhost:6379');
    assert.match(config.DATABASE_URL, /^postgresql:\/\/graph_svc:/);
    assert.match(config.DATABASE_URL, /graph_db$/);
    assert.equal(config.GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS, 30);
    assert.equal(config.OUTBOX_RELAY_ENABLED, true);
  });

  it('declares no JWT secret: the gateway is the single authentication boundary (ADR-0002)', async () => {
    const raw = await readFile(join(REPO_ROOT, '.env.example'), 'utf8');
    const config = loadGraphServiceConfig(parseDotEnv(raw)) as Record<string, unknown>;

    for (const forbidden of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'INTERNAL_AUTH_SECRET']) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(config, forbidden),
        false,
        `graph service must not read ${forbidden}`,
      );
    }
  });
});
