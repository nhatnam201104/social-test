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
import { formatIssuePath } from '../src/errors.js';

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

    const schema = z.object({ email: z.email() });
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

describe('@social/common zod v4 compatibility', () => {
  it('keeps the ErrorEnvelope contract for Zod v4 ZodError', () => {
    const schema = z.object({
      email: z.email(),
      AGE: z.coerce.number().int().min(18),
    });
    const parsed = schema.safeParse({ email: 'not-an-email', AGE: '7' });
    assert.equal(parsed.success, false);
    assert.ok(parsed.error instanceof z.ZodError);

    const response = formatErrorResponse(parsed.error, 'req-v4-1');

    assert.equal(response.statusCode, 400);
    assert.equal(response.body.error.code, ErrorCode.VALIDATION_ERROR);
    assert.equal(response.body.error.message, 'Request validation failed');
    assert.equal(response.body.error.requestId, 'req-v4-1');
    assert.deepEqual(
      response.body.error.details?.map((detail) => detail.field),
      ['email', 'AGE'],
    );
    for (const detail of response.body.error.details ?? []) {
      assert.equal(typeof detail.message, 'string');
      assert.ok(detail.message.length > 0);
    }
  });

  it('renders non-string issue path segments (symbol / number) without throwing', () => {
    // Zod v4 widened issue.path to PropertyKey[], so a segment may be a symbol. A bare
    // `path.join('.')` would throw `TypeError: Cannot convert a Symbol value to a string`
    // and turn a 400 validation response into a 500.
    const symbolKeyed = z.record(z.symbol(), z.string().min(3));
    const failed = symbolKeyed.safeParse({ [Symbol('k')]: 'ab' });
    assert.equal(failed.success, false);
    assert.ok(failed.error instanceof z.ZodError);
    assert.equal(typeof failed.error.issues[0]?.path[0], 'symbol');

    const response = formatErrorResponse(failed.error);
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.error.details?.[0]?.field, 'Symbol(k)');

    const numericPath = z.object({ tags: z.array(z.string().min(2)) });
    const numericFailed = numericPath.safeParse({ tags: ['ok', 'x'] });
    assert.equal(numericFailed.success, false);
    assert.ok(numericFailed.error instanceof z.ZodError);
    assert.equal(formatErrorResponse(numericFailed.error).body.error.details?.[0]?.field, 'tags.1');

    const manual = new z.ZodError([
      { code: 'custom', path: [Symbol('cfg')], message: 'unexpected configuration value' },
    ]);
    assert.equal(formatErrorResponse(manual).body.error.details?.[0]?.field, 'Symbol(cfg)');
    assert.equal(formatIssuePath([Symbol('cfg'), 'nested', 2]), 'Symbol(cfg).nested.2');

    assert.throws(
      () => loadConfig(z.record(z.symbol(), z.string().min(3)), { [Symbol('cfg')]: 'ab' }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.equal(err.issues[0]?.path, 'Symbol(cfg)');
        return true;
      },
    );
  });

  it('keeps PORT coercion behaviour and config-error paths on zod v4', () => {
    const config = loadConfig(baseServiceConfigSchema, {
      SERVICE_NAME: 'auth-user-service',
      PORT: '3000',
    });
    assert.equal(config.PORT, 3000);
    assert.equal(config.HOST, '0.0.0.0');
    assert.equal(config.NODE_ENV, 'development');
    assert.equal(config.LOG_LEVEL, 'info');

    assert.equal(loadConfig(baseServiceConfigSchema, { SERVICE_NAME: 'svc', PORT: ' 3000 ' }).PORT, 3000);

    for (const port of ['0', '65536', 'abc', '', '3_000', '3000.5']) {
      assert.throws(
        () => loadConfig(baseServiceConfigSchema, { SERVICE_NAME: 'svc', PORT: port }),
        (err: unknown) => {
          assert.ok(err instanceof ConfigError);
          assert.ok(err.issues.some((issue) => issue.path === 'PORT'));
          return true;
        },
        `PORT=${JSON.stringify(port)} must be rejected`,
      );
    }

    assert.throws(
      () => loadConfig(baseServiceConfigSchema, { PORT: '3000' }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.issues.some((issue) => issue.path === 'SERVICE_NAME'));
        return true;
      },
    );

    assert.throws(
      () => loadConfig(baseServiceConfigSchema, { SERVICE_NAME: 'svc', PORT: '3000', NODE_ENV: 'staging' }),
      (err: unknown) => {
        assert.ok(err instanceof ConfigError);
        assert.ok(err.issues.some((issue) => issue.path === 'NODE_ENV'));
        return true;
      },
    );
  });

  it('never echoes rejected raw values through ConfigError or the error envelope', () => {
    const sentinel = 'sentinel-raw-leak';
    const customSchema = baseServiceConfigSchema.extend({ SIGNING_KEY: z.string().min(32) });

    let captured: ConfigError | undefined;
    try {
      loadConfig(customSchema, {
        SERVICE_NAME: 'auth-user-service',
        PORT: '3000',
        SIGNING_KEY: sentinel,
      });
    } catch (err) {
      assert.ok(err instanceof ConfigError);
      captured = err;
    }
    assert.ok(captured instanceof ConfigError);
    assert.ok(captured.issues.some((issue) => issue.path === 'SIGNING_KEY'));
    assert.equal(captured.message.includes(sentinel), false);
    assert.equal(JSON.stringify(captured.issues).includes(sentinel), false);

    const parsed = z
      .object({ SIGNING_KEY: z.string().min(32) })
      .safeParse({ SIGNING_KEY: sentinel });
    assert.equal(parsed.success, false);
    assert.ok(parsed.error instanceof z.ZodError);
    assert.equal(JSON.stringify(parsed.error.issues).includes(sentinel), false);
    assert.equal(JSON.stringify(formatErrorResponse(parsed.error, 'req-v4-4')).includes(sentinel), false);
  });
});
