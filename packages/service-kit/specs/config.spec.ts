import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { ConfigError, DEFAULT_REDACT_PATHS, REQUEST_ID_HEADER } from '@social/common';
import { z } from 'zod';

import {
  createServiceConfigSchema,
  databaseUrlSchema,
  jwtConfigSchema,
  loadServiceConfig,
  serviceConfigSchema,
} from '../src/config.js';
import { registerGracefulShutdown, createServer } from '../src/server.js';
import { buildTestServer } from './helpers.js';

const VALID_JWT_ENV = {
  JWT_ACCESS_SECRET: 'placeholder-unit-test-access-secret-32-chars',
  JWT_REFRESH_SECRET: 'placeholder-unit-test-refresh-secret-32-chars',
};

describe('@social/service-kit config', () => {
  it('parses the standard service configuration with defaults', () => {
    const config = loadServiceConfig(serviceConfigSchema, {
      SERVICE_NAME: 'auth-user-service',
      PORT: '3001',
      DATABASE_URL: 'postgresql://auth_svc:local_dev_auth_pass@localhost:5432/auth_db',
    });

    assert.equal(config.SERVICE_NAME, 'auth-user-service');
    assert.equal(config.PORT, 3001);
    assert.equal(config.HOST, '0.0.0.0');
    assert.equal(config.LOG_LEVEL, 'info');
    assert.equal(config.DATABASE_POOL_MAX, 10);
    assert.equal(config.DATABASE_CONNECTION_TIMEOUT_MS, 5000);
    assert.equal(config.SHUTDOWN_TIMEOUT_MS, 10_000);
  });

  it('rejects non-postgres connection strings and out-of-range numbers', () => {
    for (const DATABASE_URL of ['mysql://user:pass@host/db', 'http://localhost/db', 'not-a-url']) {
      assert.throws(
        () =>
          loadServiceConfig(serviceConfigSchema, {
            SERVICE_NAME: 'auth-user-service',
            PORT: '3001',
            DATABASE_URL,
          }),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError);
          assert.ok(error.issues.some((issue) => issue.path === 'DATABASE_URL'));
          return true;
        },
        `${DATABASE_URL} must be rejected`,
      );
    }

    assert.throws(
      () =>
        loadServiceConfig(serviceConfigSchema, {
          SERVICE_NAME: 'auth-user-service',
          PORT: '3001',
          DATABASE_POOL_MAX: '0',
        }),
      (error: unknown) => error instanceof ConfigError && error.issues.some((i) => i.path === 'DATABASE_POOL_MAX'),
    );
  });

  it('parses JWT configuration with the documented TTL defaults', () => {
    const config = loadServiceConfig(jwtConfigSchema, VALID_JWT_ENV);
    assert.equal(config.JWT_ACCESS_TTL_SECONDS, 900);
    assert.equal(config.JWT_REFRESH_TTL_SECONDS, 1_209_600);
    assert.equal(config.JWT_ISSUER, 'social-test');
    assert.equal(config.JWT_AUDIENCE, 'social-test-api');
  });

  it('refuses secrets shorter than 32 characters and never echoes them', () => {
    const shortSecret = 'too-short';
    assert.throws(
      () =>
        loadServiceConfig(jwtConfigSchema, {
          JWT_ACCESS_SECRET: shortSecret,
          JWT_REFRESH_SECRET: VALID_JWT_ENV.JWT_REFRESH_SECRET,
        }),
      (error: unknown) => {
        assert.ok(error instanceof ConfigError);
        assert.ok(error.issues.some((issue) => issue.path === 'JWT_ACCESS_SECRET'));
        assert.equal(error.message.includes(shortSecret), false);
        return true;
      },
    );
  });

  it('extends the base schema per service without losing shared keys', () => {
    const schema = createServiceConfigSchema({
      AUTH_SERVICE_BASE_URL: z.url().optional(),
    });
    const config = loadServiceConfig(schema, {
      SERVICE_NAME: 'auth-user-service',
      PORT: '3001',
      AUTH_SERVICE_BASE_URL: 'http://localhost:3001',
    });

    assert.equal(config.AUTH_SERVICE_BASE_URL, 'http://localhost:3001');
    assert.equal(config.PORT, 3001);
    assert.equal(config.DATABASE_POOL_MAX, 10);
  });

  it('validates the database URL schema in isolation', () => {
    assert.equal(
      databaseUrlSchema.parse('postgres://auth_svc:local_dev_auth_pass@localhost:5432/auth_db'),
      'postgres://auth_svc:local_dev_auth_pass@localhost:5432/auth_db',
    );
    assert.equal(databaseUrlSchema.safeParse('postgresql://').success, false);
    assert.equal(databaseUrlSchema.safeParse('').success, false);
  });

  it('documents a redaction list that covers every credential-bearing field', () => {
    for (const path of [
      'password',
      'passwordHash',
      'authorization',
      'cookie',
      'token',
      'refreshToken',
      'secret',
      '*.password',
      '*.passwordHash',
      '*.token',
    ]) {
      assert.ok(
        DEFAULT_REDACT_PATHS.includes(path),
        `DEFAULT_REDACT_PATHS must contain ${path}`,
      );
    }
  });
});

describe('@social/service-kit logger redaction', () => {
  it('redacts password, passwordHash, authorization, cookie, token and refreshToken in log lines', async () => {
    const server = buildTestServer();
    await server.app.ready();

    server.logger.info(
      {
        password: 'plain-password-value',
        passwordHash: 'scrypt$16384$8$1$salt$hash',
        authorization: 'Bearer header-token-value',
        cookie: 'session=cookie-value',
        token: 'raw-token-value',
        refreshToken: 'raw-refresh-token-value',
        secret: 'raw-secret-value',
        nested: {
          password: 'nested-password-value',
          passwordHash: 'nested-hash-value',
          token: 'nested-token-value',
        },
        safe: 'visible-value',
      },
      'redaction probe',
    );

    const probe = server.logs.entries().find((entry) => entry.msg === 'redaction probe');
    assert.ok(probe);

    for (const key of ['password', 'passwordHash', 'authorization', 'cookie', 'token', 'refreshToken', 'secret']) {
      assert.equal(probe[key], '[REDACTED]', `${key} must be redacted`);
    }
    assert.deepEqual(probe.nested, {
      password: '[REDACTED]',
      passwordHash: '[REDACTED]',
      token: '[REDACTED]',
    });
    assert.equal(probe.safe, 'visible-value');

    const raw = server.logs.raw();
    for (const leaked of [
      'plain-password-value',
      'scrypt$16384$8$1$salt$hash',
      'header-token-value',
      'cookie-value',
      'raw-token-value',
      'raw-refresh-token-value',
      'raw-secret-value',
      'nested-password-value',
      'nested-hash-value',
      'nested-token-value',
    ]) {
      assert.equal(raw.includes(leaked), false, `log output must not contain ${leaked}`);
    }

    await server.dispose();
  });

  it('never logs request bodies (a body-carried password cannot reach the log stream)', async () => {
    const server = buildTestServer();
    server.app.post('/login', async () => ({ ok: true }));
    await server.app.ready();

    await server.app.inject({
      method: 'POST',
      url: '/login',
      headers: { [REQUEST_ID_HEADER]: 'login-id' },
      payload: { email: 'alice@example.com', password: 'body-level-secret-value' },
    });

    const raw = server.logs.raw();
    assert.equal(raw.includes('body-level-secret-value'), false);
    assert.match(raw, /request completed/);

    await server.dispose();
  });

  it('writes structured JSON with service metadata on every line', async () => {
    const server = buildTestServer({ serviceName: 'auth-user-service' });
    await server.app.ready();
    await server.app.inject({ method: 'GET', url: '/health' });

    const entries = server.logs.entries();
    assert.ok(entries.length > 0);
    for (const entry of entries) {
      assert.equal(entry.service, 'auth-user-service');
      assert.equal(typeof entry.time, 'string');
    }

    await server.dispose();
  });
});

describe('@social/service-kit graceful shutdown', () => {
  it('runs cleanup handlers and calls close() once per signal', async () => {
    const server = buildTestServer();
    await server.app.ready();

    const exits: number[] = [];
    const cleanup = registerGracefulShutdown(server, {
      signals: ['SIGUSR2'],
      timeoutMs: 5_000,
      exit: (code) => exits.push(code),
    });

    process.emit('SIGUSR2');
    await new Promise((resolve) => setTimeout(resolve, 50));

    assert.deepEqual(exits, [0]);
    cleanup();
  });

  it('forces a non-zero exit when the drain exceeds the deadline', async () => {
    const exits: number[] = [];
    const cleanup = registerGracefulShutdown(
      {
        close: async () => new Promise<void>(() => undefined),
      },
      { signals: ['SIGUSR1'], timeoutMs: 10, exit: (code) => exits.push(code) },
    );

    process.emit('SIGUSR1');
    await new Promise((resolve) => setTimeout(resolve, 60));

    assert.deepEqual(exits, [1]);
    cleanup();
  });

  it('exits immediately on a second signal while the first drain is in flight', async () => {
    const exits: number[] = [];
    const cleanup = registerGracefulShutdown(
      { close: async () => new Promise<void>(() => undefined) },
      { signals: ['SIGUSR1'], timeoutMs: 10_000, exit: (code) => exits.push(code) },
    );

    process.emit('SIGUSR1');
    process.emit('SIGUSR1');
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(exits, [1]);
    cleanup();
  });

  it('close() is idempotent and safe to call twice', async () => {
    const server = createServer({ serviceName: 'closable', port: 0 });
    await server.close();
    await server.close();
    assert.ok(true);
  });
});
