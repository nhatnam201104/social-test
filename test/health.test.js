import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SERVICE_NAME,
  UNKNOWN_AUTHOR,
  formatPostSummary,
  getHealthStatus,
} from '../src/health.js';

describe('getHealthStatus()', () => {
  it('returns the social-test service name and ok status', () => {
    const health = getHealthStatus();

    assert.equal(health.service, 'social-test');
    assert.equal(health.service, SERVICE_NAME);
    assert.equal(health.status, 'ok');
  });

  it('returns exactly the three documented top-level keys', () => {
    const health = getHealthStatus();

    assert.deepEqual(Object.keys(health).sort(), ['service', 'status', 'timestamp']);
  });

  it('returns a parseable ISO-8601 UTC timestamp close to now', () => {
    const before = Date.now();
    const { timestamp } = getHealthStatus();
    const after = Date.now();

    assert.equal(typeof timestamp, 'string');
    assert.match(timestamp, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const parsed = Date.parse(timestamp);
    assert.ok(Number.isFinite(parsed), 'timestamp must parse to a valid epoch value');
    assert.ok(parsed >= before - 1000, 'timestamp must not be before the call window');
    assert.ok(parsed <= after + 1000, 'timestamp must not be after the call window');
  });

  it('returns a fresh object on every call', () => {
    const first = getHealthStatus();
    const second = getHealthStatus();

    assert.notEqual(first, second);
    first.status = 'degraded';
    assert.equal(getHealthStatus().status, 'ok');
  });

  it('produces strictly non-decreasing timestamps across sequential calls', () => {
    const first = Date.parse(getHealthStatus().timestamp);
    const second = Date.parse(getHealthStatus().timestamp);

    assert.ok(second >= first);
  });

  it('is JSON serialisable for HTTP responses', () => {
    const payload = getHealthStatus();
    const roundTripped = JSON.parse(JSON.stringify(payload));

    assert.deepEqual(roundTripped, payload);
  });
});

describe('formatPostSummary()', () => {
  it('combines a title and an author', () => {
    assert.equal(formatPostSummary('Hello world', 'Alice'), 'Hello world by Alice');
  });

  it('trims surrounding whitespace from both arguments', () => {
    assert.equal(formatPostSummary('  Hello world  ', '  Alice  '), 'Hello world by Alice');
  });

  it('falls back to the unknown author label for blank or missing authors', () => {
    assert.equal(formatPostSummary('Hello world'), 'Hello world by Unknown author');
    assert.equal(formatPostSummary('Hello world', ''), 'Hello world by Unknown author');
    assert.equal(formatPostSummary('Hello world', '   '), 'Hello world by Unknown author');
    assert.equal(formatPostSummary('Hello world', undefined), 'Hello world by Unknown author');
    assert.equal(formatPostSummary('Hello world', null), 'Hello world by Unknown author');
    assert.equal(UNKNOWN_AUTHOR, 'Unknown author');
  });

  it('preserves inner whitespace and punctuation of the title', () => {
    assert.equal(
      formatPostSummary('Ship it: v1  GA!', 'Bob'),
      'Ship it: v1  GA! by Bob',
    );
  });

  it('rejects a non-string or empty title', () => {
    assert.throws(() => formatPostSummary(), TypeError);
    assert.throws(() => formatPostSummary(''), TypeError);
    assert.throws(() => formatPostSummary('   '), TypeError);
    assert.throws(() => formatPostSummary(42), TypeError);
    assert.throws(() => formatPostSummary(['array']), TypeError);
  });

  it('rejects a non-string author', () => {
    assert.throws(() => formatPostSummary('Hello world', 42), TypeError);
    assert.throws(() => formatPostSummary('Hello world', { name: 'Alice' }), TypeError);
  });

  it('supports unicode titles and authors', () => {
    assert.equal(formatPostSummary('Xin chào thế giới', 'Nguyễn Văn A'), 'Xin chào thế giới by Nguyễn Văn A');
  });
});
