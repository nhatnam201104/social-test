import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { REQUEST_ID_HEADER, REQUEST_ID_PATTERN } from '@social/common';

import {
  REQUEST_ID_LOG_LABEL,
  registerRequestId,
  resolveIncomingRequestId,
} from '../src/request-id.js';
import { buildTestServer } from './helpers.js';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('@social/service-kit request-id', () => {
  it('accepts a well-formed client x-request-id and echoes it back', async () => {
    const server = buildTestServer();
    await server.app.ready();

    const response = await server.app.inject({
      method: 'GET',
      url: '/health',
      headers: { [REQUEST_ID_HEADER]: 'client-trace_1.abc' },
    });

    assert.equal(response.statusCode, 200);
    assert.equal(response.headers[REQUEST_ID_HEADER], 'client-trace_1.abc');
    await server.dispose();
  });

  it('generates a UUID when the header is missing, empty, too long or contains illegal characters', async () => {
    const server = buildTestServer();
    await server.app.ready();

    for (const headerValue of [undefined, '', '   ', 'a'.repeat(129), 'bad id with spaces', 'semi;colon']) {
      const response = await server.app.inject({
        method: 'GET',
        url: '/health',
        ...(headerValue === undefined ? {} : { headers: { [REQUEST_ID_HEADER]: headerValue } }),
      });

      const generated = response.headers[REQUEST_ID_HEADER];
      assert.equal(response.statusCode, 200);
      assert.equal(typeof generated, 'string');
      assert.match(String(generated), UUID_V4, `header ${JSON.stringify(headerValue)} must be replaced`);
    }

    await server.dispose();
  });

  it('never trusts an over-long header value and keeps the id inside the accepted pattern', async () => {
    const server = buildTestServer();
    await server.app.ready();

    const response = await server.app.inject({
      method: 'GET',
      url: '/health',
      headers: { [REQUEST_ID_HEADER]: `${'x'.repeat(300)}` },
    });

    const requestId = String(response.headers[REQUEST_ID_HEADER]);
    assert.ok(requestId.length <= 128);
    assert.match(requestId, REQUEST_ID_PATTERN);
    await server.dispose();
  });

  it('binds the request id to every log line of the request lifecycle', async () => {
    const server = buildTestServer();
    await server.app.ready();

    await server.app.inject({
      method: 'GET',
      url: '/health',
      headers: { [REQUEST_ID_HEADER]: 'log-bound-id' },
    });

    const entries = server.logs.entries();
    assert.ok(entries.length > 0, 'at least one log line is expected');
    for (const entry of entries) {
      assert.equal(entry[REQUEST_ID_LOG_LABEL], 'log-bound-id');
    }

    const completed = entries.find((entry) => entry.msg === 'request completed');
    assert.ok(completed, 'a completion log line is expected');
    assert.equal(completed.method, 'GET');
    assert.equal(completed.url, '/health');
    assert.equal(completed.statusCode, 200);
    assert.equal(typeof completed.responseTimeMs, 'number');

    await server.dispose();
  });

  it('writes exactly one request-completion log line per request (no duplicate, no header dump)', async () => {
    const server = buildTestServer();
    server.app.get('/echo', async () => ({ ok: true }));
    await server.app.ready();

    server.logs.entries();
    const before = server.logs.entries().length;

    await server.app.inject({
      method: 'GET',
      url: '/echo',
      headers: { [REQUEST_ID_HEADER]: 'single-line-id', authorization: 'Bearer leak-me-not' },
    });

    const produced = server.logs.entries().slice(before);
    const completions = produced.filter((entry) => entry.msg === 'request completed');
    assert.equal(completions.length, 1, 'exactly one completion line per request');
    assert.equal(completions[0]?.requestId, 'single-line-id');

    // The toolkit logs method/url/status only — Fastify's raw `req`/`res` serialisers (which would
    // copy every header into the log) must be disabled.
    for (const entry of produced) {
      assert.equal('req' in entry, false, 'raw request serialiser must not be logged');
      assert.equal('res' in entry, false, 'raw response serialiser must not be logged');
    }
    assert.equal(JSON.stringify(produced).includes('leak-me-not'), false);

    await server.dispose();
  });

  it('exposes the id to handlers and to the ErrorEnvelope requestId field', async () => {
    const server = buildTestServer();
    server.app.get('/echo-request-id', async (request) => ({ requestId: request.requestId }));
    server.app.get('/boom', async () => {
      throw new Error('internal detail that must not leak');
    });
    await server.app.ready();

    const echoed = await server.app.inject({
      method: 'GET',
      url: '/echo-request-id',
      headers: { [REQUEST_ID_HEADER]: 'handler-id-42' },
    });
    assert.deepEqual(echoed.json(), { requestId: 'handler-id-42' });

    const failed = await server.app.inject({
      method: 'GET',
      url: '/boom',
      headers: { [REQUEST_ID_HEADER]: 'handler-id-42' },
    });
    assert.equal(failed.statusCode, 500);
    assert.equal((failed.json() as { error: { requestId: string } }).error.requestId, 'handler-id-42');
    assert.equal(failed.body.includes('internal detail that must not leak'), false);

    await server.dispose();
  });

  it('resolveIncomingRequestId mirrors the acceptance rules used by the Fastify hook', () => {
    assert.equal(
      resolveIncomingRequestId({ [REQUEST_ID_HEADER]: 'keep-me' }, () => 'generated'),
      'keep-me',
    );
    assert.equal(
      resolveIncomingRequestId({ [REQUEST_ID_HEADER]: ' padded ' }, () => 'generated'),
      'padded',
    );
    assert.equal(resolveIncomingRequestId({}, () => 'generated'), 'generated');
    assert.equal(
      resolveIncomingRequestId({ [REQUEST_ID_HEADER]: ['first-value', 'second-value'] }, () => 'generated'),
      'first-value',
    );
    assert.match(resolveIncomingRequestId(undefined), UUID_V4);
  });

  it('can be mounted on a bare Fastify instance exactly once', async () => {
    const server = buildTestServer();
    // The factory already registered it — a second registration would duplicate the decorate call.
    assert.throws(() => registerRequestId(server.app), /already been added|already declared/);
    await server.dispose();
  });
});
