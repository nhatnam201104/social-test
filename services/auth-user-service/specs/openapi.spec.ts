import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestApp } from './support/app.js';

interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string };
  paths: Record<string, Record<string, unknown>>;
  components: {
    securitySchemes: Record<string, unknown>;
    schemas: Record<string, unknown>;
  };
}

describe('auth-user-service service endpoints (/health, /ready, /openapi.json)', () => {
  it('serves liveness and readiness against auth_db', async () => {
    const harness = await createTestApp();

    const health = await harness.app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    assert.equal((health.json() as { service: string }).service, 'auth-user-service');
    assert.equal((health.json() as { status: string }).status, 'ok');

    const ready = await harness.app.inject({ method: 'GET', url: '/ready' });
    assert.equal(ready.statusCode, 200);
    const readyBody = ready.json() as { status: string; checks: Record<string, { status: string }> };
    assert.equal(readyBody.status, 'ok');
    assert.equal(readyBody.checks.authDb?.status, 'up');

    await harness.dispose();
  });

  it('reports 503 on /ready when auth_db is unreachable', async () => {
    const harness = await createTestApp({});
    // Break the probe: the ping now rejects, exactly like a dropped connection would.
    const brokenDb = {
      ...harness.db,
      ping: async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:5432');
      },
    };
    await harness.dispose();

    const degraded = await createTestApp({ db: brokenDb as typeof harness.db });
    const response = await degraded.app.inject({ method: 'GET', url: '/ready' });

    assert.equal(response.statusCode, 503);
    const body = response.json() as { status: string; checks: Record<string, { status: string; error?: string }> };
    assert.equal(body.status, 'degraded');
    assert.equal(body.checks.authDb?.status, 'down');
    assert.match(body.checks.authDb?.error ?? '', /ECONNREFUSED/);

    await degraded.dispose();
  });

  it('publishes an OpenAPI 3.1 document for every route', async () => {
    const harness = await createTestApp();

    const response = await harness.app.inject({ method: 'GET', url: '/openapi.json' });
    assert.equal(response.statusCode, 200);
    const document = response.json() as OpenApiDocument;

    assert.equal(document.openapi, '3.1.0');
    assert.equal(document.info.title, 'auth-user-service API');

    for (const [path, method] of [
      ['/health', 'get'],
      ['/ready', 'get'],
      ['/api/v1/auth/register', 'post'],
      ['/api/v1/auth/login', 'post'],
      ['/api/v1/auth/refresh', 'post'],
      ['/api/v1/auth/logout', 'post'],
      ['/api/v1/users/me', 'get'],
      ['/api/v1/users/{idOrUsername}', 'get'],
    ] as const) {
      assert.ok(document.paths[path]?.[method], `missing operation ${method.toUpperCase()} ${path}`);
    }

    assert.ok(document.components.securitySchemes.bearerAuth);
    assert.ok(document.components.schemas.ErrorEnvelope);

    // Response schemas must never describe secret fields.
    const serialized = JSON.stringify(document);
    for (const forbidden of ['passwordHash', 'password_hash']) {
      assert.equal(serialized.includes(`"${forbidden}"`), false, `OpenAPI must not expose ${forbidden}`);
    }

    await harness.dispose();
  });

  it('marks protected operations with bearerAuth', async () => {
    const harness = await createTestApp();
    const document = (await harness.app.inject({ method: 'GET', url: '/openapi.json' })).json() as OpenApiDocument;

    const me = document.paths['/api/v1/users/me']?.get as { security?: unknown[] } | undefined;
    assert.deepEqual(me?.security, [{ bearerAuth: [] }]);

    const logout = document.paths['/api/v1/auth/logout']?.post as { security?: unknown[] } | undefined;
    assert.deepEqual(logout?.security, [{ bearerAuth: [] }]);

    const login = document.paths['/api/v1/auth/login']?.post as { security?: unknown } | undefined;
    assert.equal(login?.security, undefined, 'login must stay public');

    await harness.dispose();
  });
});
