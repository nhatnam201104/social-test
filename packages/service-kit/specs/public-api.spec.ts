import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import * as toolkit from '../src/index.js';

/**
 * The toolkit's public surface is a contract for every future service: dropping an export silently
 * breaks a downstream workspace, so it is asserted here instead of being discovered at build time.
 */
describe('@social/service-kit public API', () => {
  it('exports the server factory, request-id, error handler, health and openapi helpers', () => {
    const expected = [
      'DEFAULT_BODY_LIMIT_BYTES',
      'createServer',
      'registerGracefulShutdown',
      'REQUEST_ID_LOG_LABEL',
      'createScopedLogger',
      'readRequestIdHeader',
      'registerRequestId',
      'resolveIncomingRequestId',
      'normalizeError',
      'registerErrorHandler',
      'registerHealthRoutes',
      'ERROR_ENVELOPE_SCHEMA',
      'HEALTH_PAYLOAD_SCHEMA',
      'OPENAPI_ROUTE_PATH',
      'OPENAPI_VERSION',
      'OpenApiRegistry',
      'registerOpenApiRoute',
      'standardHealthOperations',
      'toJsonSchema',
      'createServiceConfigSchema',
      'databaseUrlSchema',
      'describeConfigIssues',
      'jwtConfigSchema',
      'loadServiceConfig',
      'serviceConfigSchema',
    ];

    for (const name of expected) {
      assert.ok(name in toolkit, `@social/service-kit must export ${name}`);
    }
  });

  it('keeps a 16 KiB default body limit and OpenAPI 3.1.0', () => {
    assert.equal(toolkit.DEFAULT_BODY_LIMIT_BYTES, 16 * 1024);
    assert.equal(toolkit.OPENAPI_VERSION, '3.1.0');
    assert.equal(toolkit.OPENAPI_ROUTE_PATH, '/openapi.json');
  });

  it('exposes describeConfigIssues for log-safe config reporting', () => {
    assert.equal(
      toolkit.describeConfigIssues([
        { path: 'PORT', message: 'too big' },
        { path: 'JWT_ACCESS_SECRET', message: 'too short' },
      ]),
      'PORT: too big; JWT_ACCESS_SECRET: too short',
    );
    assert.equal(toolkit.describeConfigIssues([]), '');
  });

  it('builds a document that is structurally valid OpenAPI 3.1', () => {
    const registry = new toolkit.OpenApiRegistry({ title: 'surface', version: '1.2.3' });
    registry.addAll(toolkit.standardHealthOperations());
    const document = registry.toDocument() as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, Record<string, { responses: Record<string, { description: string }> }>>;
      components: { securitySchemes: Record<string, unknown>; schemas: Record<string, unknown> };
    };

    assert.match(document.openapi, /^3\.1\.\d+$/);
    assert.equal(document.info.title, 'surface');
    assert.equal(document.info.version, '1.2.3');
    assert.ok(Object.keys(document.paths).length >= 2);

    for (const [path, operations] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        assert.match(method, /^(get|post|put|patch|delete)$/);
        assert.ok(path.startsWith('/'));
        assert.ok(operation.responses && Object.keys(operation.responses).length > 0);
        for (const response of Object.values(operation.responses)) {
          assert.equal(typeof response.description, 'string');
          assert.ok(response.description.length > 0);
        }
      }
    }

    assert.ok(document.components.securitySchemes.bearerAuth);
    assert.ok(document.components.schemas.ErrorEnvelope);
    assert.ok(document.components.schemas.HealthPayload);
  });
});
