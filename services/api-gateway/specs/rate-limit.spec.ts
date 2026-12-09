import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildRateLimitKey, RATE_LIMIT_KEY_PREFIX } from '../src/rate-limit/redis-rate-limiter.js';
import { createGatewayTestHarness, mintTestJwt } from './support/gateway-test-helpers.js';

describe('Redis rate limiter (ADR-0003)', () => {
  it('formats keys under the social:ratelimit namespace', () => {
    assert.equal(
      buildRateLimitKey({ scope: 'ip', identifier: '127.0.0.1' }),
      `${RATE_LIMIT_KEY_PREFIX}:ip:127.0.0.1`,
    );
    assert.equal(
      buildRateLimitKey({ scope: 'user', identifier: 'user-123' }),
      'social:ratelimit:user:user-123',
    );
  });

  it('enforces RATE_LIMIT_MAX, emits X-RateLimit-* + Retry-After headers, returns 429 ErrorEnvelope and resets after window', async () => {
    const start = new Date('2026-12-09T03:00:00.000Z');
    const harness = await createGatewayTestHarness({
      now: start,
      env: {
        RATE_LIMIT_MAX: '3',
        RATE_LIMIT_WINDOW_MS: '10000',
      },
    });

    try {
      for (let i = 1; i <= 3; i += 1) {
        const res = await harness.built.app.inject({
          method: 'GET',
          url: '/api/v1/users/alice',
        });
        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['x-ratelimit-limit'], '3');
        assert.equal(res.headers['x-ratelimit-remaining'], String(3 - i));
        assert.ok(Number(res.headers['x-ratelimit-reset']) >= Math.floor(start.getTime() / 1000));
        assert.equal(res.headers['retry-after'], undefined);
      }

      // 4th request exceeds limit -> 429 RATE_LIMITED without hitting upstream
      const blocked = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
        headers: { 'x-request-id': 'req-rate-limited' },
      });
      assert.equal(blocked.statusCode, 429);
      assert.equal(blocked.headers['x-ratelimit-limit'], '3');
      assert.equal(blocked.headers['x-ratelimit-remaining'], '0');
      assert.ok(Number(blocked.headers['retry-after']) >= 1);
      assert.deepEqual(blocked.json(), {
        error: {
          code: 'RATE_LIMITED',
          message: 'Rate limit exceeded. Please retry later.',
          requestId: 'req-rate-limited',
        },
      });
      assert.equal(harness.upstream.requests.length, 3);

      // Health & OpenAPI ops routes remain accessible even while rate limited
      const healthRes = await harness.built.app.inject({ method: 'GET', url: '/health' });
      assert.equal(healthRes.statusCode, 200);
      const openApiRes = await harness.built.app.inject({ method: 'GET', url: '/openapi.json' });
      assert.equal(openApiRes.statusCode, 200);

      // After advancing past the window, quota resets cleanly
      harness.advanceTimeMs(10_001);
      const afterReset = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
      });
      assert.equal(afterReset.statusCode, 200);
      assert.equal(afterReset.headers['x-ratelimit-remaining'], '2');
    } finally {
      await harness.close();
    }
  });

  it('isolates authenticated user rate-limit buckets on the same IP', async () => {
    const start = new Date('2026-12-09T03:00:00.000Z');
    const harness = await createGatewayTestHarness({
      now: start,
      env: {
        RATE_LIMIT_MAX: '2',
        RATE_LIMIT_WINDOW_MS: '60000',
      },
    });

    try {
      const tokenA = await mintTestJwt({ sub: '11111111-1111-4111-8111-111111111111', now: start });
      const tokenB = await mintTestJwt({ sub: '22222222-2222-4222-8222-222222222222', now: start });

      // Exhaust user A's quota (2 allowed, 3rd blocked)
      assert.equal(
        (await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/me', headers: { authorization: `Bearer ${tokenA}` } })).statusCode,
        200,
      );
      assert.equal(
        (await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/me', headers: { authorization: `Bearer ${tokenA}` } })).statusCode,
        200,
      );
      assert.equal(
        (await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/me', headers: { authorization: `Bearer ${tokenA}` } })).statusCode,
        429,
      );

      // User B on the same IP still has full quota
      const userBRes = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: { authorization: `Bearer ${tokenB}` },
      });
      assert.equal(userBRes.statusCode, 200);
      assert.equal(userBRes.headers['x-ratelimit-remaining'], '1');
    } finally {
      await harness.close();
    }
  });

  it('rate-limits repeated unauthenticated requests on protected routes by IP', async () => {
    const harness = await createGatewayTestHarness({
      env: { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '60000' },
    });

    try {
      assert.equal((await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/me' })).statusCode, 401);
      assert.equal((await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/me' })).statusCode, 401);
      const third = await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/me' });
      assert.equal(third.statusCode, 429);
      assert.equal(third.json().error.code, 'RATE_LIMITED');
    } finally {
      await harness.close();
    }
  });

  it('supports ADR-0003 fail-open mode when Redis store throws (warn log + degraded counter)', async () => {
    const harness = await createGatewayTestHarness({
      env: { RATE_LIMIT_FAILURE_MODE: 'fail-open' },
    });

    try {
      harness.store.setConsumeError(new Error('ECONNREFUSED redis'));

      const res = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
      });

      assert.equal(res.statusCode, 200);
      assert.equal(harness.built.rateLimiter.degradedErrors, 1);
      assert.equal(harness.logs.rawText().includes('rate limit store unavailable'), true);
    } finally {
      await harness.close();
    }
  });

  it('supports fail-closed mode returning 503 SERVICE_UNAVAILABLE when Redis store throws', async () => {
    const harness = await createGatewayTestHarness({
      env: { RATE_LIMIT_FAILURE_MODE: 'fail-closed' },
    });

    try {
      harness.store.setConsumeError(new Error('ECONNREFUSED redis'));

      const res = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
      });

      assert.equal(res.statusCode, 503);
      assert.equal(res.json().error.code, 'SERVICE_UNAVAILABLE');
      assert.equal(harness.built.rateLimiter.degradedErrors, 1);
      assert.equal(harness.upstream.requests.length, 0);
    } finally {
      await harness.close();
    }
  });
});
