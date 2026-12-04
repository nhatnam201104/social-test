import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { describe, it } from 'node:test';

import {
  AppError,
  DEFAULT_PAGE_LIMIT,
  ErrorCode,
  MAX_PAGE_LIMIT,
  REQUEST_ID_HEADER,
  REQUEST_ID_PATTERN,
  buildPaginatedResponse,
  createLogger,
  createRequestLogger,
  cursorPaginationQuerySchema,
  cursorPayloadSchema,
  decodeCursor,
  encodeCursor,
  formatErrorResponse,
  isValidRequestId,
  resolveRequestId,
  type CursorPayload,
} from '../src/index.js';

const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('@social/common request-id', () => {
  it('validates allowed request IDs and rejects empty, oversized, unsafe, and non-string values', () => {
    assert.equal(REQUEST_ID_HEADER, 'x-request-id');
    assert.equal(REQUEST_ID_PATTERN.test('req_01.ab-CD'), true);

    assert.equal(isValidRequestId('a'), true);
    assert.equal(isValidRequestId('req-123_abc.456'), true);
    assert.equal(isValidRequestId('550e8400-e29b-41d4-a716-446655440000'), true);
    assert.equal(isValidRequestId('x'.repeat(128)), true);

    const invalidInputs: unknown[] = [
      '',
      ' ',
      'x'.repeat(129),
      'req 123',
      ' req-123',
      'req-123 ',
      'req\t123',
      'req-1\r\nX-Injected: yes',
      'req-1\nfoo',
      'req-1\rfoo',
      'req/123',
      'req:123',
      'req@123',
      null,
      undefined,
      12345,
      {},
      ['req-123'],
    ];

    for (const candidate of invalidInputs) {
      assert.equal(
        isValidRequestId(candidate),
        false,
        `expected ${JSON.stringify(candidate)} to be rejected`,
      );
    }
  });

  it('resolves exact, mixed-case, array, and trimmed request-id headers', () => {
    let generatorCalls = 0;
    const generator = (): string => {
      generatorCalls += 1;
      return 'generated-id';
    };

    assert.equal(
      resolveRequestId({ 'x-request-id': 'req-exact-01' }, generator),
      'req-exact-01',
    );
    assert.equal(
      resolveRequestId({ 'X-Request-Id': 'req-mixed-02' }, generator),
      'req-mixed-02',
    );
    assert.equal(
      resolveRequestId({ 'X-REQUEST-ID': '  req_trimmed.03  ' }, generator),
      'req_trimmed.03',
    );
    assert.equal(
      resolveRequestId(
        { 'X-Request-Id': ['  req-array-first  ', 'req-array-second'] },
        generator,
      ),
      'req-array-first',
    );
    assert.equal(generatorCalls, 0);
  });

  it('falls back to UUIDv4 or custom generator when header is missing or unsafe', () => {
    assert.match(resolveRequestId(), UUID_V4_PATTERN);
    assert.match(resolveRequestId({}), UUID_V4_PATTERN);
    assert.match(resolveRequestId({ 'x-request-id': undefined }), UUID_V4_PATTERN);
    assert.match(resolveRequestId({ 'x-request-id': 'bad\r\nX-Evil: 1' }), UUID_V4_PATTERN);
    assert.match(resolveRequestId({ 'X-Request-Id': ['bad value', 'good-id'] }), UUID_V4_PATTERN);

    const unsafeHeadersList = [
      undefined,
      {},
      { 'x-request-id': '' },
      { 'x-request-id': '   ' },
      { 'x-request-id': [] },
      { 'X-Request-Id': 'a'.repeat(129) },
      { 'X-Request-Id': 'has space' },
      { 'X-Request-Id': 'line1\r\nline2' },
    ];

    let counter = 0;
    for (const headers of unsafeHeadersList) {
      const expected = `custom-id-${++counter}`;
      const resolved = resolveRequestId(headers, () => expected);
      assert.equal(resolved, expected);
    }
  });

  it('creates a child request logger that binds requestId while preserving service and redaction', () => {
    const lines: string[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        lines.push(chunk.toString('utf8'));
        callback();
      },
    });

    const baseLogger = createLogger({
      service: 'post-feed-service',
      level: 'info',
      destination: sink,
    });

    const reqLogger = createRequestLogger(baseLogger, 'req-trace-99');
    reqLogger.info(
      {
        password: 'plain-password-sample',
        req: { headers: { authorization: 'Bearer sample-header-value' } },
        nested: { token: 'nested-token-value', visibleKey: 'ok' },
      },
      'handling timeline request',
    );

    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    assert.equal(entry.service, 'post-feed-service');
    assert.equal(entry.requestId, 'req-trace-99');
    assert.equal(entry.msg, 'handling timeline request');
    assert.equal(entry.password, '[REDACTED]');
    assert.deepEqual(entry.req, { headers: { authorization: '[REDACTED]' } });
    assert.deepEqual(entry.nested, { token: '[REDACTED]', visibleKey: 'ok' });
  });
});

describe('@social/common pagination', () => {
  it('encodes and decodes cursors with UTC Z and timezone offset timestamps', () => {
    const samples: CursorPayload[] = [
      { createdAt: '2026-12-04T15:30:00.000Z', id: 'post_01' },
      { createdAt: '2026-12-04T15:30:00Z', id: 'post-02' },
      { createdAt: '2026-12-04T22:30:00+07:00', id: 'post.03' },
      { createdAt: '2026-12-04T10:30:00.250-05:00', id: 'id_with_max_'.padEnd(128, 'x') },
    ];

    for (const payload of samples) {
      const encoded = encodeCursor(payload);
      assert.match(encoded, /^[A-Za-z0-9_-]+$/);
      assert.deepEqual(decodeCursor(encoded), payload);
    }

    const trimmedCursor = encodeCursor({
      createdAt: '  2026-12-04T15:30:00Z  ',
      id: '  post-trimmed  ',
    });
    assert.deepEqual(decodeCursor(trimmedCursor), {
      createdAt: '2026-12-04T15:30:00Z',
      id: 'post-trimmed',
    });
    assert.equal(cursorPayloadSchema.safeParse({ createdAt: '2026-12-04T15:30:00+07:00', id: 'p1' }).success, true);
  });

  it('throws AppError VALIDATION_ERROR on invalid encodeCursor payloads', () => {
    const invalidPayloads: CursorPayload[] = [
      { createdAt: '', id: 'post_1' },
      { createdAt: 'not-a-timestamp', id: 'post_1' },
      { createdAt: '2026-12-04T15:30:00', id: 'post_1' },
      { createdAt: '2026-02-30T15:30:00Z', id: 'post_1' },
      { createdAt: '2026-12-04T15:30:00Z', id: '' },
      { createdAt: '2026-12-04T15:30:00Z', id: '   ' },
      { createdAt: '2026-12-04T15:30:00Z', id: 'a'.repeat(129) },
    ];

    for (const payload of invalidPayloads) {
      assert.throws(
        () => encodeCursor(payload),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal(err.code, ErrorCode.VALIDATION_ERROR);
          assert.equal(err.statusCode, 400);
          return true;
        },
        `expected encodeCursor(${JSON.stringify(payload)}) to throw validationError`,
      );
    }
  });

  it('rejects tampered, malformed, non-JSON, missing-field, and invalid-date cursors as HTTP 400', () => {
    const validCursor = encodeCursor({
      createdAt: '2026-12-04T15:30:00.000Z',
      id: 'post_123',
    });
    const lastChar = validCursor.at(-1) ?? 'A';
    const alteredLastChar = lastChar === 'A' ? 'B' : 'A';
    const tamperedLastChar = `${validCursor.slice(0, -1)}${alteredLastChar}`;

    const badCursors: unknown[] = [
      null,
      undefined,
      123,
      '',
      '   ',
      'abc+def/==',
      'invalid!cursor',
      Buffer.from('{"createdAt":"2026-12-04T15:30:00Z","id":"12"}', 'utf8').toString('base64'),
      `${validCursor}a`,
      tamperedLastChar,
      Buffer.from([0xff, 0xfe, 0xfd]).toString('base64url'),
      Buffer.from('not-valid-json', 'utf8').toString('base64url'),
      Buffer.from('null', 'utf8').toString('base64url'),
      Buffer.from('[]', 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-12-04T15:30:00Z' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ id: 'post_1' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-12-04', id: 'post_1' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-02-31T00:00:00Z', id: 'post_1' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-12-04T15:30:00Z', id: '' }), 'utf8').toString('base64url'),
      Buffer.from(JSON.stringify({ createdAt: '2026-12-04T15:30:00Z', id: 'x'.repeat(129) }), 'utf8').toString('base64url'),
    ];

    for (const badCursor of badCursors) {
      let caught: unknown;
      try {
        decodeCursor(badCursor as string);
      } catch (err) {
        caught = err;
      }

      assert.ok(
        caught instanceof AppError,
        `expected decodeCursor(${JSON.stringify(badCursor)}) to throw AppError`,
      );
      assert.equal(caught.code, ErrorCode.VALIDATION_ERROR);
      assert.equal(caught.statusCode, 400);
      assert.equal(caught.message, 'Invalid pagination cursor');

      const formatted = formatErrorResponse(caught, 'req-cursor-err');
      assert.equal(formatted.statusCode, 400);
      assert.equal(formatted.body.error.code, ErrorCode.VALIDATION_ERROR);
      assert.equal(formatted.body.error.message, 'Invalid pagination cursor');
      assert.equal(formatted.body.error.requestId, 'req-cursor-err');
    }
  });

  it('parses cursorPaginationQuerySchema defaults, coercion, and rejects out-of-range inputs', () => {
    assert.equal(DEFAULT_PAGE_LIMIT, 20);
    assert.equal(MAX_PAGE_LIMIT, 100);

    const defaultQuery = cursorPaginationQuerySchema.parse({});
    assert.equal(defaultQuery.limit, 20);
    assert.equal(defaultQuery.cursor, undefined);

    const coercedQuery = cursorPaginationQuerySchema.parse({ limit: '50' });
    assert.equal(coercedQuery.limit, 50);
    assert.equal(coercedQuery.cursor, undefined);

    assert.deepEqual(
      cursorPaginationQuerySchema.parse({ limit: '100', cursor: '  opaque_cursor  ' }),
      {
        limit: 100,
        cursor: 'opaque_cursor',
      },
    );

    const invalidQueries: unknown[] = [
      { limit: 0 },
      { limit: '0' },
      { limit: -1 },
      { limit: 101 },
      { limit: '101' },
      { limit: 12.5 },
      { limit: '12.5' },
      { limit: '' },
      { limit: 'abc' },
      { cursor: '' },
      { cursor: '   ' },
    ];

    for (const query of invalidQueries) {
      const parsed = cursorPaginationQuerySchema.safeParse(query);
      assert.equal(
        parsed.success,
        false,
        `expected cursorPaginationQuerySchema to reject ${JSON.stringify(query)}`,
      );
    }
  });

  it('builds paginated responses using the limit + 1 lookahead pattern and validates limit', () => {
    interface PostItem {
      id: string;
      createdAt: string;
      title: string;
    }

    const toCursor = (item: PostItem): CursorPayload => ({
      createdAt: item.createdAt,
      id: item.id,
    });

    const sampleItems: PostItem[] = [
      { id: 'p1', createdAt: '2026-12-04T12:00:00.000Z', title: 'first' },
      { id: 'p2', createdAt: '2026-12-04T11:00:00.000Z', title: 'second' },
      { id: 'p3', createdAt: '2026-12-04T10:00:00.000Z', title: 'third' },
      { id: 'p4', createdAt: '2026-12-04T09:00:00.000Z', title: 'fourth' },
    ];

    const emptyRes = buildPaginatedResponse<PostItem>([], 10, toCursor);
    assert.deepEqual(emptyRes, {
      data: [],
      page: { limit: 10, hasMore: false, nextCursor: null },
    });

    const fewerItems = sampleItems.slice(0, 2);
    const fewerRes = buildPaginatedResponse(fewerItems, 3, toCursor);
    assert.deepEqual(fewerRes.data, fewerItems);
    assert.notEqual(fewerRes.data, fewerItems);
    assert.deepEqual(fewerRes.page, { limit: 3, hasMore: false, nextCursor: null });

    const exactItems = sampleItems.slice(0, 3);
    const exactRes = buildPaginatedResponse(exactItems, 3, toCursor);
    assert.deepEqual(exactRes.data, exactItems);
    assert.deepEqual(exactRes.page, { limit: 3, hasMore: false, nextCursor: null });

    const lookaheadRes = buildPaginatedResponse(sampleItems, 3, toCursor);
    assert.equal(lookaheadRes.data.length, 3);
    assert.deepEqual(lookaheadRes.data, sampleItems.slice(0, 3));
    assert.equal(lookaheadRes.page.limit, 3);
    assert.equal(lookaheadRes.page.hasMore, true);
    assert.equal(typeof lookaheadRes.page.nextCursor, 'string');
    assert.deepEqual(decodeCursor(lookaheadRes.page.nextCursor ?? ''), {
      createdAt: '2026-12-04T10:00:00.000Z',
      id: 'p3',
    });

    for (const invalidLimit of [0, -5, MAX_PAGE_LIMIT + 1, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      assert.throws(
        () => buildPaginatedResponse(sampleItems, invalidLimit, toCursor),
        (err: unknown) => {
          assert.ok(err instanceof AppError);
          assert.equal(err.code, ErrorCode.VALIDATION_ERROR);
          assert.equal(err.statusCode, 400);
          return true;
        },
        `expected buildPaginatedResponse with limit=${String(invalidLimit)} to throw validationError`,
      );
    }
  });
});
