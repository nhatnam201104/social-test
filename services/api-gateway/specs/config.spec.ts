import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '@social/common';

import { loadGatewayConfig, normalizeGatewayEnv } from '../src/config.js';
import { TEST_ACCESS_SECRET } from './support/gateway-test-helpers.js';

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
    const key = line.slice(0, separatorIndex).trim();
    const value = line.slice(separatorIndex + 1).trim();
    result[key] = value;
  }
  return result;
}

describe('api-gateway configuration', () => {
  it('loads valid config using gateway-specific and shared .env.example aliases', () => {
    const config = loadGatewayConfig({
      NODE_ENV: 'development',
      LOG_LEVEL: 'debug',
      API_GATEWAY_NAME: 'api-gateway',
      API_GATEWAY_HOST: '127.0.0.1',
      API_GATEWAY_PORT: '3000',
      API_GATEWAY_SHUTDOWN_TIMEOUT_MS: '8000',
      AUTH_SERVICE_BASE_URL: 'http://localhost:3001/',
      REDIS_URL: 'redis://localhost:6379',
      JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
    });

    assert.equal(config.SERVICE_NAME, 'api-gateway');
    assert.equal(config.HOST, '127.0.0.1');
    assert.equal(config.PORT, 3000);
    assert.equal(config.SHUTDOWN_TIMEOUT_MS, 8000);
    assert.equal(config.AUTH_SERVICE_URL, 'http://localhost:3001');
    assert.equal(config.GRAPH_SERVICE_URL, 'http://localhost:3002');
    assert.equal(config.REDIS_URL, 'redis://localhost:6379');
    assert.equal(config.JWT_ISSUER, 'social-test');
    assert.equal(config.JWT_AUDIENCE, 'social-test-api');
    assert.equal(config.RATE_LIMIT_WINDOW_MS, 60_000);
    assert.equal(config.RATE_LIMIT_MAX, 60);
    assert.equal(config.RATE_LIMIT_FAILURE_MODE, 'fail-open');
    assert.equal(config.UPSTREAM_TIMEOUT_MS, 5_000);
    assert.equal(config.TRUST_PROXY, false);
  });

  it('prefers canonical keys over alias keys when both are provided', () => {
    const env = normalizeGatewayEnv({
      PORT: '3100',
      API_GATEWAY_PORT: '3000',
      AUTH_SERVICE_URL: 'http://auth.internal:3001///',
      AUTH_SERVICE_BASE_URL: 'http://localhost:3001',
      REDIS_URL: 'rediss://redis.internal:6380',
      JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
      RATE_LIMIT_FAILURE_MODE: 'fail-closed',
      TRUST_PROXY: 'true',
    });

    const config = loadGatewayConfig(env);
    assert.equal(config.PORT, 3100);
    assert.equal(config.AUTH_SERVICE_URL, 'http://auth.internal:3001');
    assert.equal(config.RATE_LIMIT_FAILURE_MODE, 'fail-closed');
    assert.equal(config.TRUST_PROXY, true);
  });

  it('rejects missing REDIS_URL or non-redis URL scheme', () => {
    assert.throws(
      () =>
        loadGatewayConfig({
          JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /REDIS_URL/);
        return true;
      },
    );

    assert.throws(
      () =>
        loadGatewayConfig({
          REDIS_URL: 'http://localhost:6379',
          JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /REDIS_URL/);
        return true;
      },
    );
  });

  it('rejects invalid AUTH_SERVICE_URL scheme', () => {
    assert.throws(
      () =>
        loadGatewayConfig({
          AUTH_SERVICE_URL: 'ftp://localhost:3001',
          REDIS_URL: 'redis://localhost:6379',
          JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /AUTH_SERVICE_URL/);
        return true;
      },
    );
  });

  it('resolves GRAPH_SERVICE_URL from the canonical key, the alias, or its default', () => {
    const withCanonical = loadGatewayConfig({
      REDIS_URL: 'redis://localhost:6379',
      JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
      GRAPH_SERVICE_URL: 'http://graph.internal:3002///',
    });
    assert.equal(withCanonical.GRAPH_SERVICE_URL, 'http://graph.internal:3002');

    const withAlias = normalizeGatewayEnv({
      GRAPH_SERVICE_URL: 'http://canonical.internal:3002',
      GRAPH_SERVICE_BASE_URL: 'http://alias.internal:3002',
    });
    assert.equal(withAlias.GRAPH_SERVICE_URL, 'http://canonical.internal:3002');

    const aliasOnly = loadGatewayConfig(
      normalizeGatewayEnv({
        REDIS_URL: 'redis://localhost:6379',
        JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
        GRAPH_SERVICE_BASE_URL: 'http://alias.internal:3002',
      }),
    );
    assert.equal(aliasOnly.GRAPH_SERVICE_URL, 'http://alias.internal:3002');

    // Default keeps `npm run dev:gateway` working with no graph-specific env at all.
    const defaulted = loadGatewayConfig({
      REDIS_URL: 'redis://localhost:6379',
      JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
    });
    assert.equal(defaulted.GRAPH_SERVICE_URL, 'http://localhost:3002');
  });

  it('rejects a GRAPH_SERVICE_URL that is not an absolute HTTP(S) URL', () => {
    for (const invalid of ['ftp://graph.local:3002', 'graph-service:3002', 'http://', '']) {
      assert.throws(
        () =>
          loadGatewayConfig({
            REDIS_URL: 'redis://localhost:6379',
            JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
            GRAPH_SERVICE_URL: invalid,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ConfigError, `"${invalid}" must be rejected`);
          assert.match(err.message, /GRAPH_SERVICE_URL/);
          return true;
        },
      );
    }
  });

  it('rejects short JWT_ACCESS_SECRET without leaking its value in ConfigError', () => {
    const shortSecret = 'placeholder-too-short';
    assert.throws(
      () =>
        loadGatewayConfig({
          REDIS_URL: 'redis://localhost:6379',
          JWT_ACCESS_SECRET: shortSecret,
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.match(err.message, /JWT_ACCESS_SECRET/);
        assert.equal(err.message.includes(shortSecret), false);
        return true;
      },
    );
  });

  it('rejects invalid rate-limit bounds and failure modes', () => {
    assert.throws(
      () =>
        loadGatewayConfig({
          REDIS_URL: 'redis://localhost:6379',
          JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
          RATE_LIMIT_MAX: '0',
          RATE_LIMIT_WINDOW_MS: '500',
          RATE_LIMIT_FAILURE_MODE: 'drop-all',
        }),
      ConfigError,
    );
  });

  it('loads directly from repository .env.example with placeholder values', async () => {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');
    const raw = await readFile(resolve(repoRoot, '.env.example'), 'utf8');
    const envMap = parseDotEnv(raw);

    const config = loadGatewayConfig(envMap);
    assert.equal(config.SERVICE_NAME, 'api-gateway');
    assert.equal(config.PORT, 3000);
    assert.equal(config.AUTH_SERVICE_URL, 'http://localhost:3001');
    assert.equal(config.GRAPH_SERVICE_URL, 'http://localhost:3002');
    assert.equal(config.REDIS_URL, 'redis://localhost:6379');
    assert.equal(config.RATE_LIMIT_WINDOW_MS, 60_000);
    assert.equal(config.RATE_LIMIT_MAX, 60);
    assert.equal(config.RATE_LIMIT_FAILURE_MODE, 'fail-open');
    assert.match(config.JWT_ACCESS_SECRET, /^change-me-/);
  });
});
