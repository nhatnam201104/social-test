import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';
import { z } from 'zod';

import {
  AppError,
  ConfigError,
  ErrorCode,
  badRequest,
  baseServiceConfigSchema,
  conflict,
  createLivenessPayload,
  createLogger,
  forbidden,
  formatErrorResponse,
  loadConfig,
  notFound,
  rateLimited,
  runReadinessChecks,
  serviceUnavailable,
  unauthorized,
  validationError,
} from '../src/index.js';

describe('@social/common logger', () => {
  it('writes JSON logs with service metadata and redacts sensitive fields', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });

    const logger = createLogger({
      service: 'test-service',
      level: 'info',
      destination: sink,
    });

    logger.info(
      {
        password: 'plain-password-sample',
        req: { headers: { authorization: 'Bearer sample-header-value' } },
        nested: { token: 'nested-token-value', safeField: 'visible' },
      },
      'user login attempt',
    );

    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    assert.equal(entry.service, 'test-service');
    assert.equal(entry.msg, 'user login attempt');
    assert.equal(typeof entry.time, 'string');
    assert.equal(entry.password, '[REDACTED]');
    assert.deepEqual(entry.req, { headers: { authorization: '[REDACTED]' } });
    assert.deepEqual(entry.nested, { token: '[REDACTED]', safeField: 'visible' });
  });
});

describe('@social/common errors', () => {
  it('constructs standard AppError instances with expected status codes', () => {
    assert.equal(badRequest('invalid').statusCode, 400);
    assert.equal(validationError('bad input').code, ErrorCode.VALIDATION_ERROR);
    assert.equal(unauthorized().statusCode, 401);
    assert.equal(forbidden().statusCode, 403);
    assert.equal(notFound().statusCode, 404);
    assert.equal(conflict('already exists').statusCode, 409);
    assert.equal(rateLimited().statusCode, 429);
    assert.equal(serviceUnavailable().statusCode, 503);
  });

  it('formats AppError, ZodError, and masks unexpected Error internals', () => {
    const appRes = formatErrorResponse(
      new AppError({
        code: ErrorCode.CONFLICT,
        statusCode: 409,
        message: 'Username already taken',
        details: [{ field: 'username', message: 'duplicate' }],
      }),
      'req-123',
    );
    assert.equal(appRes.statusCode, 409);
    assert.deepEqual(appRes.body, {
      error: {
        code: 'CONFLICT',
        message: 'Username already taken',
        details: [{ field: 'username', message: 'duplicate' }],
        requestId: 'req-123',
      },
    });

    const schema = z.object({ email: z.string().email() });
    const parsed = schema.safeParse({ email: 'not-an-email' });
    assert.equal(parsed.success, false);
    const zodRes = formatErrorResponse(parsed.error, 'req-456');
    assert.equal(zodRes.statusCode, 400);
    assert.equal(zodRes.body.error.code, ErrorCode.VALIDATION_ERROR);
    assert.equal(zodRes.body.error.details?.[0]?.field, 'email');
    assert.equal(zodRes.body.error.requestId, 'req-456');

    const internalRes = formatErrorResponse(
      new Error('sensitive database stack detail'),
      'req-789',
    );
    assert.equal(internalRes.statusCode, 500);
    assert.deepEqual(internalRes.body, {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        requestId: 'req-789',
      },
    });
  });
});

describe('@social/common health', () => {
  it('builds a valid liveness payload', () => {
    const payload = createLivenessPayload('auth-user-service');
    assert.equal(payload.service, 'auth-user-service');
    assert.equal(payload.status, 'ok');
    assert.ok(Number.isFinite(Date.parse(payload.timestamp)));
  });

  it('returns 200 ok when all readiness checks pass', async () => {
    const result = await runReadinessChecks('post-feed-service', {
      postgres: async () => undefined,
      redis: () => undefined,
    });

    assert.equal(result.ok, true);
    assert.equal(result.httpStatus, 200);
    assert.equal(result.payload.status, 'ok');
    assert.equal(result.payload.checks?.postgres?.status, 'up');
    assert.equal(result.payload.checks?.redis?.status, 'up');
  });

  it('returns 503 degraded when a dependency fails or times out', async () => {
    const result = await runReadinessChecks(
      'post-feed-service',
      {
        postgres: async () => {
          throw new Error('connection refused');
        },
        redis: async () => {
          await new Promise((resolve) => setTimeout(resolve, 80));
        },
      },
      25,
    );

    assert.equal(result.ok, false);
    assert.equal(result.httpStatus, 503);
    assert.equal(result.payload.status, 'degraded');
    assert.equal(result.payload.checks?.postgres?.status, 'down');
    assert.equal(result.payload.checks?.postgres?.error, 'connection refused');
    assert.equal(result.payload.checks?.redis?.status, 'down');
    assert.match(result.payload.checks?.redis?.error ?? '', /timed out/);
  });
});

describe('@social/common config', () => {
  it('parses and coerces valid environment configuration', () => {
    const config = loadConfig(baseServiceConfigSchema, {
      NODE_ENV: 'test',
      SERVICE_NAME: 'api-gateway',
      PORT: '3000',
    });

    assert.equal(config.NODE_ENV, 'test');
    assert.equal(config.SERVICE_NAME, 'api-gateway');
    assert.equal(config.HOST, '0.0.0.0');
    assert.equal(config.PORT, 3000);
    assert.equal(config.LOG_LEVEL, 'info');
  });

  it('throws ConfigError with field paths without leaking invalid values', () => {
    const customSchema = baseServiceConfigSchema.extend({
      SIGNING_KEY: z.string().min(32),
    });

    assert.throws(
      () =>
        loadConfig(customSchema, {
          SERVICE_NAME: 'auth-user-service',
          PORT: '99999',
          SIGNING_KEY: 'too-short-raw-value',
        }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.issues.some((i) => i.path === 'PORT'));
        assert.ok(err.issues.some((i) => i.path === 'SIGNING_KEY'));
        assert.equal(err.message.includes('too-short-raw-value'), false);
        return true;
      },
    );
  });
});
