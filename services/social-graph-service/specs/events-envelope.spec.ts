import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  EVENT_PRODUCER,
  EVENT_VERSION,
  buildEventEnvelope,
  envelopeToStreamFields,
  normalizeEventRequestId,
} from '../src/events/event-envelope.js';
import { EVENTS_DLQ_STREAM, EVENTS_STREAM, EVENTS_STREAM_MAX_LEN } from '../src/events/stream-publisher.js';

function findRepoRoot(startDir: string): string {
  let current = resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'docs', 'contracts', 'events-v1.schema.json'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(`Cannot locate the repository root above ${resolve(startDir)}`);
}

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

type JsonSchema = Record<string, unknown>;

const schemaDocumentPromise: Promise<JsonSchema> = readFile(
  join(REPO_ROOT, 'docs', 'contracts', 'events-v1.schema.json'),
  'utf8',
).then((raw) => JSON.parse(raw) as JsonSchema);

const ISO_8601 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Validate an envelope against the REAL contract document.
 *
 * The workspace has no JSON-Schema validator dependency (and adding one just for tests would be a
 * supply-chain cost), so this helper implements exactly the keywords the contract uses —
 * `type`, `required`, `additionalProperties`, `const`, `enum`, `pattern`, `minLength`, `maxLength`,
 * `format` (uuid/date-time), `properties`, `$ref`, `allOf`, `unevaluatedProperties` — and nothing
 * else. Any keyword it does not understand fails loudly instead of silently passing.
 */
function resolveRef(schema: JsonSchema, root: JsonSchema): JsonSchema {
  const ref = schema.$ref;
  if (typeof ref !== 'string') {
    return schema;
  }
  if (!ref.startsWith('#/')) {
    throw new Error(`Unsupported $ref: ${ref}`);
  }
  let node: unknown = root;
  for (const segment of ref.slice(2).split('/')) {
    node = (node as Record<string, unknown> | undefined)?.[segment];
  }
  if (typeof node !== 'object' || node === null) {
    throw new Error(`Unresolvable $ref: ${ref}`);
  }
  return node as JsonSchema;
}

const KNOWN_KEYWORDS = new Set([
  '$schema',
  '$id',
  '$defs',
  'title',
  'description',
  'type',
  'required',
  'additionalProperties',
  'unevaluatedProperties',
  'const',
  'enum',
  'pattern',
  'minLength',
  'maxLength',
  'format',
  'properties',
  'items',
  'minimum',
  'maximum',
  '$ref',
  'allOf',
  'oneOf',
  'default',
]);

function validate(value: unknown, schema: JsonSchema, root: JsonSchema, path = '$'): string[] {
  for (const keyword of Object.keys(schema)) {
    if (!KNOWN_KEYWORDS.has(keyword)) {
      return [`${path}: validator does not implement keyword "${keyword}"`];
    }
  }

  const resolved = resolveRef(schema, root);
  if (resolved !== schema) {
    return validate(value, resolved, root, path);
  }

  const errors: string[] = [];

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf as JsonSchema[]) {
      errors.push(...validate(value, sub, root, path));
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf as JsonSchema[];
    const matching = branches.filter((branch) => validate(value, branch, root, path).length === 0);
    if (matching.length !== 1) {
      errors.push(`${path}: matched ${matching.length} branches of oneOf (expected exactly 1)`);
    }
  }

  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    const actual =
      value === null
        ? 'null'
        : Array.isArray(value)
          ? 'array'
          : Number.isInteger(value)
            ? 'integer'
            : typeof value;
    const satisfies = types.some((type) =>
      type === 'integer' ? actual === 'integer' || actual === 'number' : type === actual,
    );
    if (!satisfies) {
      errors.push(`${path}: expected type ${types.join('|')} but received ${actual}`);
      return errors;
    }
  }

  if (Array.isArray(schema.enum) && !(schema.enum as unknown[]).includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} is not in the enum`);
  }

  if (schema.const !== undefined && value !== schema.const) {
    errors.push(`${path}: expected const ${JSON.stringify(schema.const)}`);
  }

  if (typeof value === 'string') {
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: "${value}" does not match ${schema.pattern}`);
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: shorter than minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: longer than maxLength ${schema.maxLength}`);
    }
    if (schema.format === 'uuid' && !UUID_V4.test(value)) {
      errors.push(`${path}: "${value}" is not a UUID`);
    }
    if (schema.format === 'date-time' && (!ISO_8601.test(value) || Number.isNaN(Date.parse(value)))) {
      errors.push(`${path}: "${value}" is not a millisecond-precision ISO-8601 UTC timestamp`);
    }
  }

  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: below minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: above maximum ${schema.maximum}`);
    }
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;

    if (Array.isArray(schema.required)) {
      for (const key of schema.required as string[]) {
        if (!(key in record)) {
          errors.push(`${path}: missing required property "${key}"`);
        }
      }
    }

    const properties = (schema.properties ?? {}) as Record<string, JsonSchema>;
    for (const [key, subSchema] of Object.entries(properties)) {
      if (key in record) {
        errors.push(...validate(record[key], subSchema, root, `${path}.${key}`));
      }
    }

    const additional = schema.additionalProperties;
    const unevaluated = schema.unevaluatedProperties;
    const declared = new Set(Object.keys(properties));
    // `allOf` branches contribute their own properties; the contract relies on that for the
    // per-event `eventType`/`producer`/`payload` refinements.
    for (const sub of (schema.allOf as JsonSchema[] | undefined) ?? []) {
      const resolvedSub = resolveRef(sub, root);
      for (const key of Object.keys((resolvedSub.properties ?? {}) as Record<string, unknown>)) {
        declared.add(key);
      }
    }

    for (const key of Object.keys(record)) {
      if (declared.has(key)) {
        continue;
      }
      if (additional === false || unevaluated === false) {
        errors.push(`${path}: unexpected property "${key}"`);
      }
    }
  }

  return errors;
}

describe('event envelope v1 (docs/contracts/events-v1.schema.json)', () => {
  const followedPayload = {
    followId: '40000000-0000-4000-8000-000000000001',
    followerId: '11111111-1111-4111-8111-111111111111',
    followeeId: '22222222-2222-4222-8222-222222222222',
    followedAt: '2026-12-09T03:00:00.000Z',
  };
  const unfollowedPayload = {
    followerId: '11111111-1111-4111-8111-111111111111',
    followeeId: '22222222-2222-4222-8222-222222222222',
    unfollowedAt: '2026-12-09T03:05:00.000Z',
  };

  it('publishes on the contract stream names and trim policy', () => {
    assert.equal(EVENTS_STREAM, 'social:events:v1');
    assert.equal(EVENTS_DLQ_STREAM, 'social:events:v1:dlq');
    assert.equal(EVENTS_STREAM_MAX_LEN, 100_000);
  });

  it('declares the contract producer and version', () => {
    assert.equal(EVENT_PRODUCER, 'social-graph-service');
    assert.equal(EVENT_VERSION, 1);
  });

  it('produces a user.followed envelope that validates against the real JSON Schema', async () => {
    const schema = await schemaDocumentPromise;
    const envelope = buildEventEnvelope({
      eventType: 'user.followed',
      requestId: 'req-followed-1',
      occurredAt: new Date('2026-12-09T03:00:00.000Z'),
      payload: followedPayload,
    });

    assert.deepEqual(validate(envelope, schema, schema), []);
    assert.equal(envelope.producer, 'social-graph-service');
    assert.equal(envelope.version, 1);
    assert.equal(envelope.eventType, 'user.followed');
    assert.match(envelope.eventId, UUID_V4);
    assert.equal(envelope.requestId, 'req-followed-1');
    assert.deepEqual(Object.keys(envelope).sort(), [
      'eventId',
      'eventType',
      'occurredAt',
      'payload',
      'producer',
      'requestId',
      'version',
    ]);
  });

  it('produces a user.unfollowed envelope that validates against the real JSON Schema', async () => {
    const schema = await schemaDocumentPromise;
    const envelope = buildEventEnvelope({
      eventType: 'user.unfollowed',
      requestId: 'req-unfollowed-1',
      occurredAt: new Date('2026-12-09T03:05:00.000Z'),
      payload: unfollowedPayload,
    });

    assert.deepEqual(validate(envelope, schema, schema), []);
  });

  it('rejects the shapes the contract forbids (proving the validator is not a no-op)', async () => {
    const schema = await schemaDocumentPromise;
    const valid = buildEventEnvelope({
      eventType: 'user.followed',
      requestId: 'req-negative',
      occurredAt: new Date('2026-12-09T03:00:00.000Z'),
      payload: followedPayload,
    });

    // Extra root property (additionalProperties: false).
    assert.notDeepEqual(validate({ ...valid, extra: true }, schema, schema), []);

    // Wrong producer for the event type.
    assert.notDeepEqual(validate({ ...valid, producer: 'post-feed-service' }, schema, schema), []);

    // Missing mandatory envelope field.
    const { payload: _payload, ...withoutPayload } = valid;
    assert.notDeepEqual(validate(withoutPayload, schema, schema), []);

    // A payload missing a required property.
    assert.notDeepEqual(
      validate({ ...valid, payload: { followId: followedPayload.followId } }, schema, schema),
      [],
    );

    // version is `const 1`.
    assert.notDeepEqual(validate({ ...valid, version: 2 }, schema, schema), []);
  });

  it('keeps the envelope to exactly the seven mandatory stream fields', () => {
    const envelope = buildEventEnvelope({
      eventType: 'user.followed',
      requestId: 'req-fields',
      occurredAt: new Date('2026-12-09T03:00:00.000Z'),
      payload: followedPayload,
    });

    const fields = envelopeToStreamFields(envelope);
    assert.deepEqual(Object.keys(fields).sort(), [
      'eventId',
      'eventType',
      'occurredAt',
      'payload',
      'producer',
      'requestId',
      'version',
    ]);
    assert.deepEqual(JSON.parse(fields.payload ?? '{}'), followedPayload);
    assert.equal(
      fields.version,
      '1',
      'XADD fields are strings on the wire; the integer conversion is the consumer’s job',
    );
  });

  it('propagates a valid x-request-id verbatim and replaces an invalid one', () => {
    assert.equal(normalizeEventRequestId('trace_abc-01.99'), 'trace_abc-01.99');
    assert.match(normalizeEventRequestId(undefined), UUID_V4);
    assert.match(normalizeEventRequestId('has spaces and !!!'), UUID_V4);
    assert.match(normalizeEventRequestId('x'.repeat(129)), UUID_V4);
  });

  it('never regenerates the request id of an inbound call', () => {
    const inbound = 'request-id-from-gateway.1';
    const first = buildEventEnvelope({
      eventType: 'user.unfollowed',
      requestId: inbound,
      occurredAt: new Date('2026-12-09T03:05:00.000Z'),
      payload: unfollowedPayload,
    });
    const second = buildEventEnvelope({
      eventType: 'user.unfollowed',
      requestId: inbound,
      occurredAt: new Date('2026-12-09T03:05:00.000Z'),
      payload: unfollowedPayload,
    });

    assert.equal(first.requestId, inbound);
    assert.equal(second.requestId, inbound);
    assert.notEqual(first.eventId, second.eventId);
  });
});
