import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  SCRYPT_KEY_LENGTH,
  SCRYPT_N,
  SCRYPT_P,
  SCRYPT_R,
  hashPassword,
  parsePasswordHash,
  verifyPassword,
} from '../src/domain/password.js';

describe('auth-user-service password hashing (scrypt)', () => {
  it('stores a self-describing scrypt hash with a random salt', async () => {
    const hash = await hashPassword('correct-horse-battery-staple');
    const parsed = parsePasswordHash(hash);

    assert.ok(parsed);
    assert.equal(parsed.n, SCRYPT_N);
    assert.equal(parsed.r, SCRYPT_R);
    assert.equal(parsed.p, SCRYPT_P);
    assert.equal(parsed.hash.length, SCRYPT_KEY_LENGTH);
    assert.equal(parsed.salt.length, 16);
    assert.match(hash, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);

    // The plaintext must never appear in the stored value.
    assert.equal(hash.includes('correct-horse-battery-staple'), false);
  });

  it('produces a different hash (salt) for the same password', async () => {
    const first = await hashPassword('same-password-value');
    const second = await hashPassword('same-password-value');
    assert.notEqual(first, second);

    assert.equal(await verifyPassword('same-password-value', first), true);
    assert.equal(await verifyPassword('same-password-value', second), true);
  });

  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hashPassword('right-password-value');
    assert.equal(await verifyPassword('right-password-value', hash), true);
    assert.equal(await verifyPassword('wrong-password-value', hash), false);
    assert.equal(await verifyPassword('', hash), false);
    assert.equal(await verifyPassword('right-password-value ', hash), false);
  });

  it('never throws on malformed stored hashes (returns false instead)', async () => {
    for (const stored of [
      '',
      'plaintext',
      'scrypt$16384$8$1$only-five-fields',
      'bcrypt$16384$8$1$c2FsdA$aGFzaA',
      'scrypt$not-a-number$8$1$c2FsdA$aGFzaA',
      'scrypt$16777216$8$1$c2FsdA$aGFzaA',
      'scrypt$16384$8$1$$',
      'scrypt$16384$8$1$c2FsdA$',
    ]) {
      assert.equal(await verifyPassword('any-password', stored), false, `stored=${stored}`);
      assert.equal(parsePasswordHash(stored), undefined, `parsed stored=${stored}`);
    }
  });

  it('rejects an empty plaintext when hashing', async () => {
    await assert.rejects(async () => hashPassword(''), /non-empty string/);
  });

  it('is CPU-bounded (a hash takes a measurable but bounded amount of time)', async () => {
    const startedAt = Date.now();
    await hashPassword('timing-probe-password');
    const elapsed = Date.now() - startedAt;

    assert.ok(elapsed >= 5, `scrypt must not be a no-op (took ${elapsed}ms)`);
    assert.ok(elapsed < 5_000, `scrypt must stay usable at login (took ${elapsed}ms)`);
  });
});
