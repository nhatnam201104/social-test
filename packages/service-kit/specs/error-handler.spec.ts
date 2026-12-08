import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AppError, ErrorCode, REQUEST_ID_HEADER } from '@social/common';
import { z } from 'zod';

import { normalizeError } from '../src/error-handler.js';
import { buildTestServer } from './helpers.js';

describe('@social/service-kit error handler', () => {
  it('renders AppError with its status code, code and details', async () => {
    const server = buildTestServer();
    server.app.get('/conflict', async () => {
      throw new AppError({
        code: ErrorCode.CONFLICT,
        statusCode: 409,
        message: 'Username already taken',
        details: [{ field: 'username', message: 'already in use' }],
      });
    });
    await server.app.ready();

    const response = await server.app.inject({ method: 'GET', url: '/conflict' });
    assert.equal(response.statusCode, 409);
    const body = response.json() as {
      error: { code: string; message: string; details: { field: string }[]; requestId: string };
    };
    assert.equal(body.error.code, 'CONFLICT');
    assert.equal(body.error.message, 'Username already taken');
    assert.deepEqual(body.error.details, [{ field: 'username', message: 'already in use' }]);
    assert.equal(body.error.requestId, response.headers[REQUEST_ID_HEADER]);

    await server.dispose();
  });

  it('maps a Zod v4 ZodError onto 400 VALIDATION_ERROR with per-field details', async () => {
    const schema = z.object({ email: z.email(), password: z.string().min(8) });
    const server = buildTestServer();
    server.app.post('/validate', async (request) => schema.parse(request.body));
    await server.app.ready();

    const response = await server.app.inject({
      method: 'POST',
      url: '/validate',
      payload: { email: 'not-an-email', password: 'short' },
    });

    assert.equal(response.statusCode, 400);
    const body = response.json() as {
      error: { code: string; message: string; details: { field: string }[] };
    };
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    assert.equal(body.error.message, 'Request validation failed');
    assert.deepEqual(body.error.details.map((detail) => detail.field), ['email', 'password']);

    await server.dispose();
  });

  it('hides stack traces, internal messages and secrets behind a generic 500 envelope', async () => {
    const server = buildTestServer();
    const secret = 'postgresql://auth_svc:super-secret-db-pass@db:5432/auth_db';
    server.app.get('/explode', async () => {
      const error = new Error(`connect ECONNREFUSED ${secret}`);
      error.stack = `Error: connect ECONNREFUSED ${secret}\n    at secret-place (/app/secret.js:1:1)`;
      throw error;
    });
    await server.app.ready();

    const response = await server.app.inject({
      method: 'GET',
      url: '/explode',
      headers: { [REQUEST_ID_HEADER]: 'explode-id' },
    });

    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json(), {
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
        requestId: 'explode-id',
      },
    });
    assert.equal(response.body.includes('super-secret-db-pass'), false);
    assert.equal(response.body.includes('ECONNREFUSED'), false);
    assert.equal(response.body.toLowerCase().includes('stack'), false);

    // … but the full error is still available in the server log for operators.
    const errorEntry = server.logs.entries().find((entry) => entry.msg === 'request failed unexpectedly');
    assert.ok(errorEntry, 'the 5xx failure must be logged');
    assert.match(server.logs.raw(), /ECONNREFUSED/);

    await server.dispose();
  });

  it('returns 404 NOT_FOUND with the request id for unknown routes', async () => {
    const server = buildTestServer();
    await server.app.ready();

    const response = await server.app.inject({
      method: 'GET',
      url: '/does-not-exist',
      headers: { [REQUEST_ID_HEADER]: 'missing-route-id' },
    });

    assert.equal(response.statusCode, 404);
    const body = response.json() as { error: { code: string; message: string; requestId: string } };
    assert.equal(body.error.code, 'NOT_FOUND');
    assert.match(body.error.message, /not found/);
    assert.equal(body.error.requestId, 'missing-route-id');

    await server.dispose();
  });

  it('keeps Fastify client errors client-safe (malformed JSON body → 400, no parser dump)', async () => {
    const server = buildTestServer();
    server.app.post('/json', async (request) => ({ ok: request.body !== undefined }));
    await server.app.ready();

    const response = await server.app.inject({
      method: 'POST',
      url: '/json',
      headers: { 'content-type': 'application/json' },
      payload: '{"broken": ',
    });

    assert.equal(response.statusCode, 400);
    const body = response.json() as { error: { code: string; message: string; requestId?: string } };
    assert.equal(body.error.code, 'BAD_REQUEST');
    assert.equal(body.error.message, 'Malformed request');
    assert.ok(body.error.requestId);

    await server.dispose();
  });

  it('rejects an oversized body without leaking the limit internals as a 500', async () => {
    const server = buildTestServer({ bodyLimit: 128 });
    server.app.post('/small', async () => ({ ok: true }));
    await server.app.ready();

    const response = await server.app.inject({
      method: 'POST',
      url: '/small',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ data: 'x'.repeat(1024) }),
    });

    assert.equal(response.statusCode, 413);
    const body = response.json() as { error: { code: string; message: string } };
    assert.equal(body.error.message, 'Request body is too large');
    assert.notEqual(body.error.code, 'INTERNAL_ERROR');

    await server.dispose();
  });

  it('normalizes every error shape through one pure function', () => {
    const requestId = 'pure-id';

    const appError = normalizeError(new AppError({ code: ErrorCode.FORBIDDEN, statusCode: 403, message: 'nope' }), requestId);
    assert.equal(appError.statusCode, 403);
    assert.equal(appError.expected, true);
    assert.equal(appError.body.error.requestId, requestId);

    const zodError = normalizeError(z.object({ a: z.string() }).safeParse({}).error, requestId);
    assert.equal(zodError.statusCode, 400);
    assert.equal(zodError.body.error.code, 'VALIDATION_ERROR');

    const frameworkError = normalizeError(Object.assign(new Error('bad'), { statusCode: 404 }), requestId);
    assert.equal(frameworkError.statusCode, 404);
    assert.equal(frameworkError.body.error.code, 'NOT_FOUND');
    assert.equal(frameworkError.body.error.message, 'Resource not found');

    const unknown = normalizeError('a string is thrown', requestId);
    assert.equal(unknown.statusCode, 500);
    assert.equal(unknown.expected, false);
    assert.deepEqual(unknown.body, {
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error', requestId },
    });

    const serverError = normalizeError(Object.assign(new Error('db down'), { statusCode: 503 }), requestId);
    assert.equal(serverError.statusCode, 500, '5xx framework errors are re-masked as 500');
    assert.equal(serverError.body.error.message, 'Internal server error');
  });
});
