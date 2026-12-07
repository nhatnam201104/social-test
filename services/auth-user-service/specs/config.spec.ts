import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { ConfigError } from '@social/common';

import { loadAuthServiceConfig, normalizeAuthServiceEnv } from '../src/config.js';
import { TEST_ACCESS_SECRET, TEST_REFRESH_SECRET, testConfig } from './support/app.js';

const PLACEHOLDER_ENV = {
  AUTH_DATABASE_URL: 'postgresql://auth_svc:local_dev_auth_pass@localhost:5432/auth_db',
  JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
  JWT_REFRESH_SECRET: TEST_REFRESH_SECRET,
};

describe('auth-user-service config', () => {
  it('accepts the AUTH_* names documented in .env.example', () => {
    const config = loadAuthServiceConfig({
      ...PLACEHOLDER_ENV,
      NODE_ENV: 'development',
      AUTH_SERVICE_NAME: 'auth-user-service',
      AUTH_SERVICE_HOST: '127.0.0.1',
      AUTH_SERVICE_PORT: '3001',
      AUTH_DATABASE_POOL_MAX: '12',
      AUTH_DATABASE_CONNECTION_TIMEOUT_MS: '2500',
      AUTH_SERVICE_SHUTDOWN_TIMEOUT_MS: '7000',
      JWT_ACCESS_TTL_SECONDS: '900',
      JWT_REFRESH_TTL_SECONDS: '1209600',
    });

    assert.equal(config.SERVICE_NAME, 'auth-user-service');
    assert.equal(config.HOST, '127.0.0.1');
    assert.equal(config.PORT, 3001);
    assert.equal(config.DATABASE_POOL_MAX, 12);
    assert.equal(config.DATABASE_CONNECTION_TIMEOUT_MS, 2500);
    assert.equal(config.SHUTDOWN_TIMEOUT_MS, 7000);
    assert.equal(config.JWT_ACCESS_TTL_SECONDS, 900);
    assert.equal(config.JWT_REFRESH_TTL_SECONDS, 1_209_600);
    assert.equal(config.NODE_ENV, 'development');
  });

  it('defaults to port 3001 and service name auth-user-service', () => {
    const config = loadAuthServiceConfig(PLACEHOLDER_ENV);
    assert.equal(config.PORT, 3001);
    assert.equal(config.SERVICE_NAME, 'auth-user-service');
    assert.equal(config.HOST, '0.0.0.0');
    assert.equal(config.RUN_MIGRATIONS_ON_BOOT, true);
  });

  it('lets the generic names win over the AUTH_* aliases', () => {
    const normalized = normalizeAuthServiceEnv({
      PORT: '4001',
      AUTH_SERVICE_PORT: '3001',
      DATABASE_URL: 'postgresql://generic@localhost:5432/auth_db',
      AUTH_DATABASE_URL: 'postgresql://alias@localhost:5432/auth_db',
    });

    assert.equal(normalized.PORT, '4001');
    assert.equal(normalized.DATABASE_URL, 'postgresql://generic@localhost:5432/auth_db');
  });

  it('fails fast with field paths (and without values) when required keys are missing', () => {
    assert.throws(
      () => loadAuthServiceConfig({ NODE_ENV: 'test' }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        const paths = error.issues.map((issue) => issue.path);
        assert.ok(paths.includes('DATABASE_URL'));
        assert.ok(paths.includes('JWT_ACCESS_SECRET'));
        assert.ok(paths.includes('JWT_REFRESH_SECRET'));
        return true;
      },
    );
  });

  it('rejects a DATABASE_URL that does not point at PostgreSQL', () => {
    assert.throws(
      () => loadAuthServiceConfig({ ...PLACEHOLDER_ENV, DATABASE_URL: 'mysql://auth_svc:pass@localhost/auth_db' }),
      (error: unknown) =>
        error instanceof ConfigError && error.issues.some((issue) => issue.path === 'DATABASE_URL'),
    );
  });

  it('rejects a short JWT secret and never echoes it', () => {
    const shortSecret = 'short-secret';
    assert.throws(
      () => loadAuthServiceConfig({ ...PLACEHOLDER_ENV, JWT_ACCESS_SECRET: shortSecret }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(error.issues.some((issue) => issue.path === 'JWT_ACCESS_SECRET'));
        assert.equal(error.message.includes(shortSecret), false);
        return true;
      },
    );
  });

  it('parses RUN_MIGRATIONS_ON_BOOT as a boolean', () => {
    assert.equal(loadAuthServiceConfig({ ...PLACEHOLDER_ENV, RUN_MIGRATIONS_ON_BOOT: 'false' }).RUN_MIGRATIONS_ON_BOOT, false);
    assert.equal(loadAuthServiceConfig({ ...PLACEHOLDER_ENV, RUN_MIGRATIONS_ON_BOOT: 'true' }).RUN_MIGRATIONS_ON_BOOT, true);
    assert.throws(
      () => loadAuthServiceConfig({ ...PLACEHOLDER_ENV, RUN_MIGRATIONS_ON_BOOT: 'yes' }),
      (error: unknown) => error instanceof ConfigError,
    );
  });

  it('is the schema the test harness builds its config from', () => {
    const parsed = loadAuthServiceConfig({
      ...PLACEHOLDER_ENV,
      NODE_ENV: 'test',
      SERVICE_NAME: 'auth-user-service',
      PORT: '3001',
    });
    const fromHarness = testConfig();
    assert.equal(parsed.SERVICE_NAME, fromHarness.SERVICE_NAME);
    assert.equal(parsed.PORT, fromHarness.PORT);
    assert.equal(parsed.JWT_ACCESS_TTL_SECONDS, fromHarness.JWT_ACCESS_TTL_SECONDS);
    assert.equal(parsed.JWT_ISSUER, fromHarness.JWT_ISSUER);
    // The schema normalises the string flag into a boolean.
    assert.equal(parsed.RUN_MIGRATIONS_ON_BOOT, true);
    assert.equal(typeof parsed.RUN_MIGRATIONS_ON_BOOT, 'boolean');
  });
});

describe('auth-user-service .env.example contract', () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

  it('documents every variable this service needs, with placeholder-only values', () => {
    const envExample = readFileSync(join(repoRoot, '.env.example'), 'utf8');

    for (const key of [
      'AUTH_DATABASE_URL',
      'AUTH_DB_NAME',
      'AUTH_DB_USER',
      'AUTH_SERVICE_PORT',
      'AUTH_SERVICE_NAME',
      'AUTH_SERVICE_HOST',
      'AUTH_SERVICE_BASE_URL',
      'AUTH_DATABASE_POOL_MAX',
      'JWT_ACCESS_SECRET',
      'JWT_REFRESH_SECRET',
      'JWT_ACCESS_TTL_SECONDS',
      'JWT_REFRESH_TTL_SECONDS',
    ]) {
      assert.match(envExample, new RegExp(`^${key}=`, 'm'), `.env.example must declare ${key}`);
    }

    assert.match(envExample, /^AUTH_SERVICE_PORT=3001$/m);
    assert.match(envExample, /^JWT_ACCESS_TTL_SECONDS=900$/m);
    assert.match(envExample, /^JWT_REFRESH_TTL_SECONDS=1209600$/m);
    assert.match(envExample, /^AUTH_DATABASE_URL=postgresql:\/\/auth_svc:local_dev_auth_pass@localhost:5432\/auth_db$/m);

    // No real-looking credentials: only the documented local-dev placeholders.
    assert.equal(/postgres(?:ql)?:\/\/[^:/\s]+:(?!local_dev_)/.test(envExample), false);
  });

  it('keeps every placeholder JWT secret long enough for the config schema', () => {
    const envExample = readFileSync(join(repoRoot, '.env.example'), 'utf8');
    for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'INTERNAL_AUTH_SECRET']) {
      const match = new RegExp(`^${key}=(.*)$`, 'm').exec(envExample);
      assert.ok(match, `${key} must be declared`);
      assert.ok((match[1] ?? '').length >= 32, `${key} placeholder must be at least 32 characters`);
    }
  });
});
