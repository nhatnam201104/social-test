import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { REQUEST_ID_HEADER } from '@social/common';
import { z } from 'zod';

import {
  OPENAPI_ROUTE_PATH,
  OPENAPI_VERSION,
  OpenApiRegistry,
  standardHealthOperations,
  toJsonSchema,
} from '../src/openapi.js';
import { buildTestServer } from './helpers.js';

interface OpenApiDocument {
  openapi: string;
  info: { title: string; version: string; description?: string };
  paths: Record<string, Record<string, unknown>>;
  components: { schemas: Record<string, unknown>; securitySchemes: Record<string, unknown> };
}

describe('@social/service-kit /health + /ready', () => {
  it('serves liveness at /health with service, status and timestamp', async () => {
    const server = buildTestServer({ serviceName: 'auth-user-service' });
    await server.app.ready();

    const response = await server.app.inject({ method: 'GET', url: '/health' });
    assert.equal(response.statusCode, 200);
    const body = response.json() as { service: string; status: string; timestamp: string };
    assert.equal(body.service, 'auth-user-service');
    assert.equal(body.status, 'ok');
    assert.ok(Number.isFinite(Date.parse(body.timestamp)));
    assert.equal(response.headers[REQUEST_ID_HEADER] !== undefined, true);

    await server.dispose();
  });

  it('returns 200 on /ready when every dependency check passes', async () => {
    let postgresCalls = 0;
    const server = buildTestServer({
      serviceName: 'auth-user-service',
      readinessChecks: {
        postgres: async () => {
          postgresCalls += 1;
        },
      },
    });
    await server.app.ready();

    const response = await server.app.inject({ method: 'GET', url: '/ready' });
    assert.equal(response.statusCode, 200);
    const body = response.json() as {
      status: string;
      checks: Record<string, { status: string; latencyMs: number }>;
    };
    assert.equal(body.status, 'ok');
    assert.equal(body.checks.postgres?.status, 'up');
    assert.equal(typeof body.checks.postgres?.latencyMs, 'number');
    assert.equal(postgresCalls, 1);

    await server.dispose();
  });

  it('returns 503 degraded on /ready when a dependency is down or times out', async () => {
    const server = buildTestServer({
      serviceName: 'auth-user-service',
      readinessTimeoutMs: 20,
      readinessChecks: {
        postgres: async () => {
          throw new Error('connection refused');
        },
        redis: async () => new Promise((resolve) => setTimeout(resolve, 80)),
      },
    });
    await server.app.ready();

    const broken = await server.app.inject({ method: 'GET', url: '/ready' });
    assert.equal(broken.statusCode, 503);
    const body = broken.json() as {
      status: string;
      checks: Record<string, { status: string; error?: string }>;
    };
    assert.equal(body.status, 'degraded');
    assert.equal(body.checks.postgres?.status, 'down');
    assert.equal(body.checks.postgres?.error, 'connection refused');
    assert.equal(body.checks.redis?.status, 'down');
    assert.match(body.checks.redis?.error ?? '', /timed out/);

    await server.dispose();
  });

  it('reports 200 on /ready with no checks registered (liveness-only service)', async () => {
    const server = buildTestServer();
    await server.app.ready();

    const response = await server.app.inject({ method: 'GET', url: '/ready' });
    assert.equal(response.statusCode, 200);
    assert.deepEqual((response.json() as { checks: unknown }).checks, {});

    await server.dispose();
  });
});

describe('@social/service-kit /openapi.json', () => {
  it('serves a valid OpenAPI 3.1.0 document with the standard probes', async () => {
    const server = buildTestServer({ serviceName: 'auth-user-service' });
    server.openapi.addAll(standardHealthOperations());
    await server.app.ready();

    const response = await server.app.inject({ method: 'GET', url: OPENAPI_ROUTE_PATH });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers['content-type']), /application\/json/);
    assert.equal(response.headers['cache-control'], 'no-store');

    const document = response.json() as OpenApiDocument;
    assert.equal(document.openapi, OPENAPI_VERSION);
    assert.equal(document.openapi, '3.1.0');
    assert.equal(document.info.title, 'auth-user-service API');
    assert.ok(document.info.version);
    assert.ok(document.paths['/health']?.get);
    assert.ok(document.paths['/ready']?.get);
    assert.ok(document.paths[OPENAPI_ROUTE_PATH] === undefined, 'the document route itself is omitted');
    assert.ok(document.components.schemas.ErrorEnvelope);

    // OpenAPI 3.1 → JSON Schema 2020-12: nullable types are expressed as type arrays, not `nullable`.
    assert.equal(JSON.stringify(document).includes('"nullable"'), false);

    await server.dispose();
  });

  it('renders Zod v4 request/response schemas into the document', async () => {
    const loginBody = z.object({ email: z.email(), password: z.string().min(8) });
    const loginResponse = z.object({
      user: z.object({ id: z.uuid(), username: z.string() }),
      tokens: z.object({ accessToken: z.string(), refreshToken: z.string() }),
    });

    const server = buildTestServer();
    server.openapi.add({
      method: 'post',
      path: '/api/v1/auth/login',
      summary: 'Log in',
      tags: ['auth'],
      requestBody: { schema: loginBody },
      responses: { '200': { description: 'Logged in', schema: loginResponse } },
    });
    await server.app.ready();

    const document = (await server.app.inject({ method: 'GET', url: OPENAPI_ROUTE_PATH })).json() as {
      paths: Record<string, { post: { requestBody: { content: Record<string, { schema: Record<string, unknown> }> }; responses: Record<string, unknown>; tags: string[] } }>;
    };

    const operation = document.paths['/api/v1/auth/login']?.post;
    assert.ok(operation);
    const bodySchema = operation.requestBody.content['application/json']?.schema;
    assert.ok(bodySchema);
    assert.equal(bodySchema.type, 'object');
    assert.deepEqual(bodySchema.required, ['email', 'password']);
    assert.ok(operation.responses['200']);
    assert.ok(operation.responses['400']);
    assert.ok(operation.responses['500']);
    assert.deepEqual(operation.tags, ['auth']);

    await server.dispose();
  });

  it('adds bearerAuth to authenticated operations and path/query parameters', async () => {
    const server = buildTestServer();
    server.openapi.add({
      method: 'get',
      path: '/api/v1/users/{idOrUsername}',
      summary: 'Get public profile',
      authenticated: true,
      params: z.object({ idOrUsername: z.string().min(1) }),
      query: z.object({ include: z.enum(['followers', 'following']).optional() }),
      responses: { '200': { description: 'Profile', schema: z.object({ id: z.uuid() }) } },
    });
    await server.app.ready();

    const document = (await server.app.inject({ method: 'GET', url: OPENAPI_ROUTE_PATH })).json() as {
      paths: Record<string, { get: { parameters: { name: string; in: string; required: boolean }[]; security: unknown[]; responses: Record<string, unknown> } }>;
    };

    const operation = document.paths['/api/v1/users/{idOrUsername}']?.get;
    assert.ok(operation);
    assert.deepEqual(operation.security, [{ bearerAuth: [] }]);
    const pathParam = operation.parameters.find((parameter) => parameter.in === 'path');
    assert.equal(pathParam?.name, 'idOrUsername');
    assert.equal(pathParam?.required, true);
    const queryParam = operation.parameters.find((parameter) => parameter.in === 'query');
    assert.equal(queryParam?.name, 'include');
    assert.ok(operation.responses['401']);

    await server.dispose();
  });

  it('strips the JSON Schema $schema dialect from embedded fragments', () => {
    const fragment = toJsonSchema(z.object({ id: z.uuid() }));
    assert.equal(fragment.$schema, undefined);
    assert.equal(fragment.type, 'object');

    const registry = new OpenApiRegistry({ title: 'api', version: '0.0.1' });
    assert.equal(registry.size, 0);
    assert.throws(
      () => registry.add({ method: 'get', path: 'no-leading-slash', summary: 'x', responses: {} }),
      /must start with/,
    );
  });

  it('renders a fresh document on every request so late route registrations are included', async () => {
    const server = buildTestServer();
    await server.app.ready();

    const first = (await server.app.inject({ method: 'GET', url: OPENAPI_ROUTE_PATH })).json() as OpenApiDocument;
    assert.deepEqual(Object.keys(first.paths), []);

    server.openapi.add({
      method: 'get',
      path: '/late',
      summary: 'Registered after ready()',
      responses: { '200': { description: 'ok' } },
    });

    const second = (await server.app.inject({ method: 'GET', url: OPENAPI_ROUTE_PATH })).json() as OpenApiDocument;
    assert.ok(second.paths['/late']?.get);

    await server.dispose();
  });
});
