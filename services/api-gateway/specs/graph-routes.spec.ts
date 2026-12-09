import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createGatewayTestHarness, mintTestJwt } from './support/gateway-test-helpers.js';
import { GRAPH_UPSTREAM, GRAPH_USER_A, GRAPH_USER_B } from './support/graph-test-helpers.js';

const AUTH_UPSTREAM = 'http://auth-upstream.local:3001';

/** Assert that a proxied request really went to social-graph-service and nowhere else. */
function assertGraphUpstream(
  harness: Awaited<ReturnType<typeof createGatewayTestHarness>>,
  index: number,
): void {
  const request = harness.upstream.requests[index];
  assert.ok(request, `expected proxied request #${index}`);
  assert.equal(request.origin, new URL(GRAPH_UPSTREAM).origin, 'must be routed to social-graph-service');
  assert.notEqual(request.origin, new URL(AUTH_UPSTREAM).origin);
}

describe('api-gateway → social-graph-service routing', () => {
  it('forwards the five graph routes to GRAPH_SERVICE_URL with the trusted identity headers', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const identity = await mintTestJwt({ sub: GRAPH_USER_A, roles: ['user'] });
      const headers = { authorization: `Bearer ${identity}` };

      const follow = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers,
        payload: { followeeId: GRAPH_USER_B },
      });
      assert.equal(follow.statusCode, 200);
      assertGraphUpstream(harness, 0);
      assert.equal(harness.upstream.requests[0]?.method, 'POST');
      assert.equal(harness.upstream.requests[0]?.pathname, '/api/v1/follows');
      assert.equal(harness.upstream.requests[0]?.headers['x-user-id'], GRAPH_USER_A);
      assert.equal(harness.upstream.requests[0]?.headers['x-user-roles'], 'user');
      assert.equal(harness.upstream.requests[0]?.headers['x-internal-request'], 'true');
      assert.deepEqual(JSON.parse(harness.upstream.requests[0]?.body ?? '{}'), {
        followeeId: GRAPH_USER_B,
      });

      const unfollow = await harness.built.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${GRAPH_USER_B}`,
        headers,
      });
      assert.equal(unfollow.statusCode, 200);
      assertGraphUpstream(harness, 1);
      assert.equal(harness.upstream.requests[1]?.method, 'DELETE');
      assert.equal(harness.upstream.requests[1]?.pathname, `/api/v1/follows/${GRAPH_USER_B}`);
      assert.equal(harness.upstream.requests[1]?.headers['x-user-id'], GRAPH_USER_A);

      for (const suffix of ['followers', 'following', 'follow-stats']) {
        const response = await harness.built.app.inject({
          method: 'GET',
          url: `/api/v1/users/${GRAPH_USER_B}/${suffix}?limit=5`,
          headers,
        });
        assert.equal(response.statusCode, 200, `${suffix} must be routed`);
      }

      assert.equal(harness.upstream.requests.length, 5);
      const graphSuffixes = harness.upstream.requests.slice(2).map((request) => request.pathname);
      assert.deepEqual(graphSuffixes, [
        `/api/v1/users/${GRAPH_USER_B}/followers`,
        `/api/v1/users/${GRAPH_USER_B}/following`,
        `/api/v1/users/${GRAPH_USER_B}/follow-stats`,
      ]);
      // Query strings are preserved verbatim (pagination cursor/limit).
      assert.equal(harness.upstream.requests[2]?.search, '?limit=5');
      for (const index of [2, 3, 4]) {
        assertGraphUpstream(harness, index);
        assert.equal(harness.upstream.requests[index]?.headers['x-user-id'], GRAPH_USER_A);
      }
    } finally {
      await harness.close();
    }
  });

  it('keeps the existing auth-user-service routing untouched', async () => {
    const harness = await createGatewayTestHarness();
    try {
      await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { identifier: 'alice', password: 'placeholder-login-password-1234' },
      });
      await harness.built.app.inject({ method: 'GET', url: '/api/v1/users/alice' });

      const token = await mintTestJwt({ sub: GRAPH_USER_A });
      await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: { authorization: `Bearer ${token}` },
      });

      assert.equal(harness.upstream.requests.length, 3);
      for (const request of harness.upstream.requests) {
        assert.equal(
          request.origin,
          new URL(AUTH_UPSTREAM).origin,
          'auth routes must keep going to auth-user-service',
        );
      }
      assert.deepEqual(
        harness.upstream.requests.map((request) => request.pathname),
        ['/api/v1/auth/login', '/api/v1/users/alice', '/api/v1/users/me'],
      );
    } finally {
      await harness.close();
    }
  });

  it('does not let `/users/:userId/followers` be shadowed by the auth `/users/:idOrUsername` route', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const token = await mintTestJwt({ sub: GRAPH_USER_A });

      const followers = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_B}/followers`,
        headers: { authorization: `Bearer ${token}` },
      });
      assert.equal(followers.statusCode, 200);
      assertGraphUpstream(harness, 0);
      assert.equal(harness.upstream.requests[0]?.pathname, `/api/v1/users/${GRAPH_USER_B}/followers`);

      // The two-segment profile route still exists and still goes to auth-user-service.
      const profile = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
      });
      assert.equal(profile.statusCode, 200);
      assert.equal(harness.upstream.requests[1]?.origin, new URL(AUTH_UPSTREAM).origin);
      assert.equal(harness.upstream.requests[1]?.pathname, '/api/v1/users/alice');
    } finally {
      await harness.close();
    }
  });

  it('rejects every graph route with 401 when the access token is missing or invalid', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const cases: { method: 'GET' | 'POST' | 'DELETE'; url: string; payload?: unknown }[] = [
        { method: 'POST', url: '/api/v1/follows', payload: { followeeId: GRAPH_USER_B } },
        { method: 'DELETE', url: `/api/v1/follows/${GRAPH_USER_B}` },
        { method: 'GET', url: `/api/v1/users/${GRAPH_USER_A}/followers` },
        { method: 'GET', url: `/api/v1/users/${GRAPH_USER_A}/following` },
        { method: 'GET', url: `/api/v1/users/${GRAPH_USER_A}/follow-stats` },
      ];

      for (const target of cases) {
        const anonymous = await harness.built.app.inject({
          method: target.method,
          url: target.url,
          ...(target.payload ? { payload: target.payload as object } : {}),
        });
        assert.equal(anonymous.statusCode, 401, `${target.method} ${target.url} must require a JWT`);
        assert.equal(anonymous.json().error.code, 'UNAUTHORIZED');

        const forged = await harness.built.app.inject({
          method: target.method,
          url: target.url,
          headers: { authorization: 'Bearer not-a-jwt' },
          ...(target.payload ? { payload: target.payload as object } : {}),
        });
        assert.equal(forged.statusCode, 401, `${target.method} ${target.url} must reject a forged JWT`);
      }

      assert.equal(
        harness.upstream.requests.length,
        0,
        'nothing may reach social-graph-service without a verified identity',
      );
    } finally {
      await harness.close();
    }
  });

  it('strips spoofed x-user-*/x-internal-* headers on graph routes and re-attaches the JWT subject', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const spoofedId = '99999999-9999-4999-8999-999999999999';
      const token = await mintTestJwt({ sub: GRAPH_USER_A, roles: ['user'] });

      const response = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_B}/follow-stats`,
        headers: {
          authorization: `Bearer ${token}`,
          'X-User-Id': spoofedId,
          'X-User-Roles': 'root',
          'X-Internal-Request': 'false',
          'X-Internal-Signature': 'forged-value-must-not-leak',
        },
      });

      assert.equal(response.statusCode, 200);
      const upstreamHeaders = harness.upstream.requests[0]?.headers;
      assert.equal(upstreamHeaders?.['x-user-id'], GRAPH_USER_A, 'the JWT subject wins, never the client value');
      assert.equal(upstreamHeaders?.['x-user-roles'], 'user');
      assert.equal(upstreamHeaders?.['x-internal-request'], 'true');
      assert.equal(upstreamHeaders?.['x-internal-signature'], undefined);
      assert.equal(harness.upstream.requests[0]?.url.includes(spoofedId), false);

      const raw = harness.logs.rawText();
      assert.equal(raw.includes('forged-value-must-not-leak'), false);
      assert.equal(raw.includes(spoofedId), false);
      assert.equal(raw.includes(token), false, 'the raw JWT must never be logged');
    } finally {
      await harness.close();
    }
  });

  it('propagates x-request-id end-to-end to social-graph-service', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const token = await mintTestJwt({ sub: GRAPH_USER_A });

      const response = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { authorization: `Bearer ${token}`, 'x-request-id': 'trace-graph-42' },
        payload: { followeeId: GRAPH_USER_B },
      });

      assert.equal(response.statusCode, 200);
      assert.equal(response.headers['x-request-id'], 'trace-graph-42');
      assert.equal(harness.upstream.requests[0]?.headers['x-request-id'], 'trace-graph-42');
    } finally {
      await harness.close();
    }
  });

  it('rate-limits graph routes per authenticated user and returns 429 RATE_LIMITED', async () => {
    const harness = await createGatewayTestHarness({
      env: { RATE_LIMIT_MAX: '2', RATE_LIMIT_WINDOW_MS: '10000' },
    });
    try {
      const token = await mintTestJwt({ sub: GRAPH_USER_A });
      const headers = { authorization: `Bearer ${token}` };

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const response = await harness.built.app.inject({
          method: 'GET',
          url: `/api/v1/users/${GRAPH_USER_B}/followers`,
          headers,
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers['x-ratelimit-remaining'], String(2 - attempt));
      }

      const blocked = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_B}/followers`,
        headers: { ...headers, 'x-request-id': 'req-graph-limited' },
      });
      assert.equal(blocked.statusCode, 429);
      assert.deepEqual(blocked.json(), {
        error: {
          code: 'RATE_LIMITED',
          message: 'Rate limit exceeded. Please retry later.',
          requestId: 'req-graph-limited',
        },
      });
      assert.ok(Number(blocked.headers['retry-after']) >= 1);
      assert.equal(harness.upstream.requests.length, 2, 'the blocked call must not reach upstream');

      // The per-user bucket is shared across graph routes: another route is blocked too.
      const blockedOtherRoute = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_A}/follow-stats`,
        headers,
      });
      assert.equal(blockedOtherRoute.statusCode, 429);

      // A different user has an independent bucket.
      const otherToken = await mintTestJwt({ sub: GRAPH_USER_B });
      const otherUser = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_A}/follow-stats`,
        headers: { authorization: `Bearer ${otherToken}` },
      });
      assert.equal(otherUser.statusCode, 200);
    } finally {
      await harness.close();
    }
  });

  it('falls back to the IP bucket for graph routes when the JWT is missing (429 still applies)', async () => {
    const harness = await createGatewayTestHarness({
      env: { RATE_LIMIT_MAX: '1', RATE_LIMIT_WINDOW_MS: '10000' },
    });
    try {
      const first = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_A}/followers`,
      });
      assert.equal(first.statusCode, 401);

      const second = await harness.built.app.inject({
        method: 'GET',
        url: `/api/v1/users/${GRAPH_USER_A}/followers`,
      });
      assert.equal(second.statusCode, 429, 'token stuffing must hit the IP bucket');
      assert.equal(harness.upstream.requests.length, 0);
    } finally {
      await harness.close();
    }
  });

  it('maps a social-graph-service outage to 503 SERVICE_UNAVAILABLE', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const token = await mintTestJwt({ sub: GRAPH_USER_A });
      harness.upstream.setHandler(async (request) => {
        if (request.origin === new URL(GRAPH_UPSTREAM).origin) {
          throw new Error('connect ECONNREFUSED 127.0.0.1:3002 graph_db-secret-dsn');
        }
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
      });

      const response = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { authorization: `Bearer ${token}`, 'x-request-id': 'req-graph-down' },
        payload: { followeeId: GRAPH_USER_B },
      });

      assert.equal(response.statusCode, 503);
      assert.deepEqual(response.json(), {
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'Upstream social-graph-service is temporarily unavailable',
          requestId: 'req-graph-down',
        },
      });
      assert.equal(response.body.includes('ECONNREFUSED'), false);
      assert.equal(response.body.includes('graph_db-secret-dsn'), false);

      // auth-user-service keeps working while the graph service is down.
      const authStillUp = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
      });
      assert.equal(authStillUp.statusCode, 200);
    } finally {
      await harness.close();
    }
  });

  it('preserves upstream status codes verbatim (201/200/204/400/404)', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const token = await mintTestJwt({ sub: GRAPH_USER_A });
      const headers = { authorization: `Bearer ${token}` };

      const scenarios: { status: number; body: unknown; method: 'GET' | 'POST' | 'DELETE'; url: string }[] = [
        {
          status: 201,
          body: { followerId: GRAPH_USER_A, followeeId: GRAPH_USER_B, followedAt: '2026-12-09T03:00:00.000Z' },
          method: 'POST',
          url: '/api/v1/follows',
        },
        {
          status: 200,
          body: { followerId: GRAPH_USER_A, followeeId: GRAPH_USER_B, followedAt: '2026-12-09T03:00:00.000Z' },
          method: 'POST',
          url: '/api/v1/follows',
        },
        { status: 204, body: undefined, method: 'DELETE', url: `/api/v1/follows/${GRAPH_USER_B}` },
        {
          status: 400,
          body: { error: { code: 'BAD_REQUEST', message: 'A user cannot follow themselves' } },
          method: 'POST',
          url: '/api/v1/follows',
        },
        {
          status: 404,
          body: { error: { code: 'NOT_FOUND', message: 'Followee user not found' } },
          method: 'POST',
          url: '/api/v1/follows',
        },
      ];

      for (const scenario of scenarios) {
        harness.upstream.setHandler(async () =>
          scenario.body === undefined
            ? new Response(null, { status: scenario.status })
            : new Response(JSON.stringify(scenario.body), {
                status: scenario.status,
                headers: { 'content-type': 'application/json; charset=utf-8' },
              }),
        );

        const response = await harness.built.app.inject({
          method: scenario.method,
          url: scenario.url,
          headers,
          ...(scenario.method === 'POST' ? { payload: { followeeId: GRAPH_USER_B } } : {}),
        });

        assert.equal(response.statusCode, scenario.status, `${scenario.method} ${scenario.url}`);
        if (scenario.status === 204) {
          assert.equal(response.body, '');
        } else {
          assert.deepEqual(response.json(), scenario.body);
        }
      }
    } finally {
      await harness.close();
    }
  });

  it('documents all five graph operations in the OpenAPI 3.1 document', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const response = await harness.built.app.inject({ method: 'GET', url: '/openapi.json' });
      assert.equal(response.statusCode, 200);
      const doc = response.json();

      const graphPaths = [
        ['/api/v1/follows', 'post'],
        ['/api/v1/follows/{followeeId}', 'delete'],
        ['/api/v1/users/{userId}/followers', 'get'],
        ['/api/v1/users/{userId}/following', 'get'],
        ['/api/v1/users/{userId}/follow-stats', 'get'],
      ] as const;

      for (const [path, method] of graphPaths) {
        assert.ok(doc.paths?.[path]?.[method], `missing OpenAPI operation ${method} ${path}`);
        assert.deepEqual(
          doc.paths[path][method].security,
          [{ bearerAuth: [] }],
          `${method} ${path} must be documented as authenticated`,
        );
        assert.ok(doc.paths[path][method].responses['429'], `${method} ${path} must document 429`);
        assert.ok(doc.paths[path][method].responses['503'], `${method} ${path} must document 503`);
      }

      assert.ok(doc.tags.some((tag: { name: string }) => tag.name === 'graph'));
      // The pre-existing auth operations are still advertised.
      assert.ok(doc.paths['/api/v1/auth/login']);
      assert.ok(doc.paths['/api/v1/users/{idOrUsername}']);
    } finally {
      await harness.close();
    }
  });

  it('keeps /ready scoped to redis + authService (Q6-A: the graph service is NOT a readiness gate)', async () => {
    const harness = await createGatewayTestHarness();
    try {
      // Even with the graph upstream pointing at an unreachable origin, /ready stays 200.
      const response = await harness.built.app.inject({ method: 'GET', url: '/ready' });
      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.deepEqual(Object.keys(body.checks).sort(), ['authService', 'redis']);
      assert.equal(body.checks.graphService, undefined);
    } finally {
      await harness.close();
    }
  });
});
