import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { USER_A, createTestApp, identityHeaders } from './support/app.js';

describe('social-graph-service operational endpoints & OpenAPI 3.1', () => {
  it('serves /health (liveness) with the service name and no dependency checks', async () => {
    const harness = await createTestApp();
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/health' });

      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.equal(body.service, 'social-graph-service');
      assert.equal(body.status, 'ok');
      assert.equal(typeof body.timestamp, 'string');
      assert.equal(body.checks, undefined);
    } finally {
      await harness.dispose();
    }
  });

  it('serves /ready with a real graphDb + redis check (200 when both are up)', async () => {
    const harness = await createTestApp();
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/ready' });

      assert.equal(response.statusCode, 200);
      const body = response.json();
      assert.equal(body.service, 'social-graph-service');
      assert.equal(body.status, 'ok');
      assert.equal(body.checks.graphDb.status, 'up');
      assert.equal(body.checks.redis.status, 'up');
      assert.equal(typeof body.checks.graphDb.latencyMs, 'number');
    } finally {
      await harness.dispose();
    }
  });

  it('degrades /ready to 503 when Redis is down', async () => {
    const harness = await createTestApp();
    try {
      harness.cache.setHealthy(false);

      const response = await harness.app.inject({ method: 'GET', url: '/ready' });
      assert.equal(response.statusCode, 503);
      const body = response.json();
      assert.equal(body.status, 'degraded');
      assert.equal(body.checks.redis.status, 'down');
      assert.equal(body.checks.graphDb.status, 'up');
    } finally {
      await harness.dispose();
    }
  });

  it('degrades /ready to 503 when graph_db is unreachable', async () => {
    const harness = await createTestApp();
    try {
      // `/ready` probes through `db.ping()` (the pool's own `SELECT 1`), so that is what is broken
      // here — patching `query` would not simulate a dead database.
      harness.db.ping = async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
      };

      const response = await harness.app.inject({ method: 'GET', url: '/ready' });
      assert.equal(response.statusCode, 503);
      assert.equal(response.json().status, 'degraded');
      assert.equal(response.json().checks.graphDb.status, 'down');
      assert.equal(response.json().checks.redis.status, 'up');
    } finally {
      await harness.dispose();
    }
  });

  it('publishes an OpenAPI 3.1 document covering every route and the standard schemas', async () => {
    const harness = await createTestApp();
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/openapi.json' });
      assert.equal(response.statusCode, 200);

      const doc = response.json();
      assert.equal(doc.openapi, '3.1.0');
      assert.equal(doc.info.title, 'social-graph-service API');
      assert.ok(doc.components?.securitySchemes?.bearerAuth);
      assert.ok(doc.components?.schemas?.ErrorEnvelope);

      const expectedPaths = [
        '/health',
        '/ready',
        '/api/v1/follows',
        '/api/v1/follows/{followeeId}',
        '/api/v1/users/{userId}/followers',
        '/api/v1/users/{userId}/following',
        '/api/v1/users/{userId}/follow-stats',
      ];
      for (const path of expectedPaths) {
        assert.ok(doc.paths?.[path], `missing OpenAPI path ${path}`);
      }

      // Every business operation is marked authenticated (the trusted header contract).
      assert.ok(doc.paths['/api/v1/follows'].post.security);
      assert.ok(doc.paths['/api/v1/follows/{followeeId}'].delete.security);

      // Documented status codes match the contract, including the idempotent pair 201/200.
      const follow = doc.paths['/api/v1/follows'].post;
      assert.ok(follow.responses['201'], 'follow must document 201 Created');
      assert.ok(follow.responses['200'], 'follow must document 200 OK for a replay');
      assert.ok(follow.responses['400'], 'follow must document 400 (self-follow / validation)');
      assert.ok(follow.responses['401'], 'follow must document 401 (missing x-user-id)');
      assert.ok(follow.responses['404'], 'follow must document 404 (unknown followee)');
      assert.ok(follow.responses['503'], 'follow must document 503 (auth-user-service down)');

      assert.ok(doc.paths['/api/v1/follows/{followeeId}'].delete.responses['204']);
      assert.ok(doc.paths['/api/v1/users/{userId}/followers'].get.responses['200']);
      assert.ok(doc.paths['/api/v1/users/{userId}/following'].get.responses['200']);
      assert.ok(doc.paths['/api/v1/users/{userId}/follow-stats'].get.responses['200']);

      // The paginated list documents its query parameters.
      const params = (doc.paths['/api/v1/users/{userId}/followers'].get.parameters ?? []) as {
        name: string;
        in: string;
      }[];
      const parameterNames = params.map((parameter) => `${parameter.in}:${parameter.name}`).sort();
      assert.deepEqual(parameterNames, ['path:userId', 'query:cursor', 'query:limit']);
    } finally {
      await harness.dispose();
    }
  });

  it('returns the standard ErrorEnvelope 404 for an unknown route', async () => {
    const harness = await createTestApp();
    try {
      const response = await harness.app.inject({ method: 'GET', url: '/api/v1/does-not-exist' });

      assert.equal(response.statusCode, 404);
      assert.equal(response.json().error.code, 'NOT_FOUND');
    } finally {
      await harness.dispose();
    }
  });

  it('propagates x-request-id on every response and rejects a forged one safely', async () => {
    const harness = await createTestApp();
    try {
      const valid = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${USER_A}/follow-stats`,
        headers: { ...identityHeaders(USER_A), 'x-request-id': 'trace_graph_01.2' },
      });
      assert.equal(valid.headers['x-request-id'], 'trace_graph_01.2');

      const invalid = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${USER_A}/follow-stats`,
        headers: { ...identityHeaders(USER_A), 'x-request-id': 'not a valid id!' },
      });
      assert.notEqual(invalid.headers['x-request-id'], 'not a valid id!');
      assert.match(String(invalid.headers['x-request-id']), /^[0-9a-f-]{36}$/i);
    } finally {
      await harness.dispose();
    }
  });

  it('reports a self-follow without leaking internals in the error envelope', async () => {
    const harness = await createTestApp();
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_A },
      });

      assert.equal(response.statusCode, 400);
      assert.deepEqual(response.json().error.details, undefined);
      // The envelope names the semantic problem, never SQL, DSNs or a stack trace.
      assert.equal(response.body.includes('at Object'), false);
      assert.equal(response.body.includes('follows_pkey'), false);
      assert.equal(response.body.includes('follows_no_self_follow'), false);
      assert.equal(response.body.includes('graph_db'), false);
      assert.equal(response.body.includes('postgresql://'), false);
    } finally {
      await harness.dispose();
    }
  });

  it('redacts sensitive fields in the structured logs', async () => {
    const harness = await createTestApp();
    try {
      await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${USER_A}/follow-stats`,
        headers: {
          ...identityHeaders(USER_A),
          authorization: 'Bearer placeholder-access-token-value',
          cookie: 'session=placeholder-cookie-value',
        },
      });

      const raw = harness.logs.rawText();
      assert.equal(raw.includes('placeholder-access-token-value'), false);
      assert.equal(raw.includes('placeholder-cookie-value'), false);

      // Every line is structured JSON carrying the service name (observability contract).
      for (const record of harness.logs.records()) {
        assert.equal(record.service, 'social-graph-service');
      }
    } finally {
      await harness.dispose();
    }
  });
});
