import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildUpstreamTargetUrl } from '../src/proxy/upstream-proxy.js';
import { createGatewayTestHarness, mintTestJwt } from './support/gateway-test-helpers.js';

describe('api-gateway proxy, probes and OpenAPI contract', () => {
  it('exposes /health, /ready (redis + authService), and OpenAPI 3.1 /openapi.json', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const health = await harness.built.app.inject({ method: 'GET', url: '/health' });
      assert.equal(health.statusCode, 200);
      assert.equal(health.json().service, 'api-gateway');
      assert.equal(health.json().status, 'ok');

      const readyOk = await harness.built.app.inject({ method: 'GET', url: '/ready' });
      assert.equal(readyOk.statusCode, 200);
      const readyBody = readyOk.json();
      assert.equal(readyBody.status, 'ok');
      assert.equal(readyBody.checks.redis.status, 'up');
      assert.equal(readyBody.checks.authService.status, 'up');

      // Redis down -> /ready returns 503 degraded
      harness.store.setHealthy(false);
      const readyNoRedis = await harness.built.app.inject({ method: 'GET', url: '/ready' });
      assert.equal(readyNoRedis.statusCode, 503);
      assert.equal(readyNoRedis.json().status, 'degraded');
      assert.equal(readyNoRedis.json().checks.redis.status, 'down');
      harness.store.setHealthy(true);

      // auth-user-service /ready returns 503 -> gateway /ready returns 503 degraded
      harness.upstream.setReadyStatus(503);
      const readyNoAuth = await harness.built.app.inject({ method: 'GET', url: '/ready' });
      assert.equal(readyNoAuth.statusCode, 503);
      assert.equal(readyNoAuth.json().checks.authService.status, 'down');
      harness.upstream.setReadyStatus(200);

      // OpenAPI 3.1 document exposes all gateway routes and security scheme
      const openapiRes = await harness.built.app.inject({ method: 'GET', url: '/openapi.json' });
      assert.equal(openapiRes.statusCode, 200);
      const doc = openapiRes.json();
      assert.equal(doc.openapi, '3.1.0');
      assert.ok(doc.components?.securitySchemes?.bearerAuth);

      const expectedPaths = [
        '/health',
        '/ready',
        '/api/v1/auth/register',
        '/api/v1/auth/login',
        '/api/v1/auth/refresh',
        '/api/v1/auth/logout',
        '/api/v1/users/me',
        '/api/v1/users/{idOrUsername}',
      ];
      for (const path of expectedPaths) {
        assert.ok(doc.paths?.[path], `missing OpenAPI path ${path}`);
      }
      assert.deepEqual(doc.paths['/api/v1/users/me'].get.security, [{ bearerAuth: [] }]);
      assert.deepEqual(doc.paths['/api/v1/auth/logout'].post.security, [{ bearerAuth: [] }]);
      assert.ok(doc.paths['/api/v1/auth/login'].post.responses['429']);
      assert.ok(doc.paths['/api/v1/auth/login'].post.responses['503']);
    } finally {
      await harness.close();
    }
  });

  it('propagates valid x-request-id and replaces invalid x-request-id end-to-end', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const validRes = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
        headers: { 'x-request-id': 'trace_abc-01.99' },
      });
      assert.equal(validRes.statusCode, 200);
      assert.equal(validRes.headers['x-request-id'], 'trace_abc-01.99');
      assert.equal(harness.upstream.requests[0]!.headers['x-request-id'], 'trace_abc-01.99');

      const invalidRes = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
        headers: { 'x-request-id': 'bad id with spaces!' },
      });
      assert.equal(invalidRes.statusCode, 200);
      const generatedId = String(invalidRes.headers['x-request-id']);
      assert.notEqual(generatedId, 'bad id with spaces!');
      assert.match(generatedId, /^[0-9a-f-]{36}$/i);
      assert.equal(harness.upstream.requests[1]!.headers['x-request-id'], generatedId);
    } finally {
      await harness.close();
    }
  });

  it('forwards JSON bodies, preserves upstream status codes, handles empty logout body and omits authorization on public routes', async () => {
    const start = new Date('2026-12-09T03:00:00.000Z');
    const harness = await createGatewayTestHarness({ now: start });
    try {
      // Public POST /api/v1/auth/register -> 201 forwarded faithfully, client authorization NOT sent upstream
      harness.upstream.setHandler(async () => {
        return new Response(JSON.stringify({ id: 'user-1', status: 'created' }), {
          status: 201,
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
            connection: 'keep-alive',
          },
        });
      });

      const registerRes = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/register',
        headers: {
          authorization: 'Bearer should-not-forward-on-public',
        },
        payload: {
          email: 'alice@example.com',
          username: 'alice',
          password: 'placeholder-register-password-1234',
        },
      });

      assert.equal(registerRes.statusCode, 201);
      assert.deepEqual(registerRes.json(), { id: 'user-1', status: 'created' });
      assert.equal(registerRes.headers['cache-control'], 'no-store');
      assert.equal(harness.upstream.requests[0]!.headers.authorization, undefined);
      assert.equal(
        JSON.parse(harness.upstream.requests[0]!.body ?? '{}').username,
        'alice',
      );

      // Protected POST /api/v1/auth/logout with NO body must not send a JSON content-type header
      harness.upstream.setHandler(async () =>
        new Response(JSON.stringify({ revoked: 1 }), {
          status: 200,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }),
      );
      const token = await mintTestJwt({ sub: '11111111-1111-4111-8111-111111111111', now: start });
      const logoutRes = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(logoutRes.statusCode, 200);
      assert.deepEqual(logoutRes.json(), { revoked: 1 });
      assert.equal(harness.upstream.requests[1]!.body, undefined);
      assert.equal(harness.upstream.requests[1]!.headers['content-type'], undefined);
      assert.equal(harness.upstream.requests[1]!.headers.authorization, `Bearer ${token}`);

      // Raw bearer token must never appear in gateway logs
      assert.equal(harness.logs.rawText().includes(token), false);
    } finally {
      await harness.close();
    }
  });

  it('maps upstream connectivity errors to 503 SERVICE_UNAVAILABLE without leaking internal details', async () => {
    const harness = await createGatewayTestHarness();
    try {
      harness.upstream.setHandler(async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:3001 internal-secret-dsn');
      });

      const res = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { 'x-request-id': 'req-upstream-down' },
        payload: { identifier: 'alice', password: 'placeholder-login-password-1234' },
      });

      assert.equal(res.statusCode, 503);
      assert.deepEqual(res.json(), {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Upstream auth-user-service is temporarily unavailable',
          requestId: 'req-upstream-down',
        },
      });
    } finally {
      await harness.close();
    }
  });

  it('returns 404 NOT_FOUND ErrorEnvelope for unknown routes and guards upstream target URLs against origin escapes', async () => {
    assert.throws(() => buildUpstreamTargetUrl('http://localhost:3001', '//evil.example/steal'));
    assert.throws(() => buildUpstreamTargetUrl('http://localhost:3001', 'http://evil.example/steal'));
    assert.equal(
      buildUpstreamTargetUrl('http://localhost:3001', '/api/v1/users/me?foo=1').toString(),
      'http://localhost:3001/api/v1/users/me?foo=1',
    );

    const harness = await createGatewayTestHarness();
    try {
      const res = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/not-implemented-yet',
      });
      assert.equal(res.statusCode, 404);
      assert.equal(res.json().error.code, 'NOT_FOUND');

      // Calling shutdown twice must be idempotent
      await harness.built.shutdown();
      await harness.built.shutdown();
    } finally {
      await harness.close();
    }
  });
});
