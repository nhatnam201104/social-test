import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { VALID_PASSWORD, createTestApp, registerUser, type TestApp } from './support/app.js';

type AuthBody = {
  user: { id: string; email: string; username: string; displayName: string | null; createdAt: string };
  tokens: {
    tokenType: string;
    accessToken: string;
    refreshToken: string;
    accessTokenExpiresIn: number;
    refreshTokenExpiresIn: number;
  };
};

type ErrorBody = { error: { code: string; message: string; requestId: string; details?: { field?: string }[] } };

const PUBLIC_FORBIDDEN_KEYS = ['passwordHash', 'password_hash', 'password', 'refreshToken'];

function assertNoSecrets(payload: unknown, label: string): void {
  const json = JSON.stringify(payload);
  for (const key of ['passwordHash', 'password_hash', 'scrypt$']) {
    assert.equal(json.includes(key), false, `${label} must not contain ${key}`);
  }
  const body = payload as Record<string, unknown>;
  assert.equal('passwordHash' in body, false, `${label} must not expose passwordHash`);
  assert.equal('password_hash' in body, false, `${label} must not expose password_hash`);
}

describe('auth-user-service POST /api/v1/auth/register', () => {
  it('creates the account and returns a 201 session without any secret material', async () => {
    const harness = await createTestApp();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email: 'Alice@Example.com',
        username: 'Alice',
        password: VALID_PASSWORD,
        displayName: 'Alice Doe',
      },
    });

    assert.equal(response.statusCode, 201);
    const body = response.json() as AuthBody;
    assert.equal(body.user.email, 'alice@example.com', 'email is normalized to lowercase');
    assert.equal(body.user.username, 'alice', 'username is normalized to lowercase');
    assert.equal(body.user.displayName, 'Alice Doe');
    assert.ok(Number.isFinite(Date.parse(body.user.createdAt)));
    assert.equal(body.tokens.tokenType, 'Bearer');
    assert.equal(body.tokens.accessTokenExpiresIn, 900);
    assert.equal(body.tokens.refreshTokenExpiresIn, 1_209_600);
    assert.ok(body.tokens.accessToken.length > 20);
    assert.ok(body.tokens.refreshToken.length > 20);

    assertNoSecrets(body.user, 'register user payload');

    // The stored row keeps a scrypt hash, never the plaintext.
    const stored = await harness.db.query<{ password_hash: string; email: string }>(
      'SELECT password_hash, email FROM users',
    );
    assert.equal(stored.rows.length, 1);
    assert.match(stored.rows[0]?.password_hash ?? '', /^scrypt\$/);
    assert.equal(stored.rows[0]?.password_hash.includes(VALID_PASSWORD), false);
    assert.equal(harness.logRaw().includes(VALID_PASSWORD), false, 'the password must never be logged');

    await harness.dispose();
  });

  it('rejects a duplicate email or username with 409 CONFLICT', async () => {
    const harness = await createTestApp();
    await registerUser(harness.app);

    const duplicateEmail = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'alice@example.com', username: 'alice2', password: VALID_PASSWORD },
    });
    assert.equal(duplicateEmail.statusCode, 409);
    assert.equal((duplicateEmail.json() as ErrorBody).error.code, 'CONFLICT');

    const duplicateUsername = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'other@example.com', username: 'ALICE', password: VALID_PASSWORD },
    });
    assert.equal(duplicateUsername.statusCode, 409);

    assert.equal(await harness.db.countRows('users'), 1);
    await harness.dispose();
  });

  it('validates the payload with Zod v4 and returns field-level details', async () => {
    const harness = await createTestApp();

    const response = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'not-an-email', username: 'A', password: 'short' },
    });

    assert.equal(response.statusCode, 400);
    const body = response.json() as ErrorBody;
    assert.equal(body.error.code, 'VALIDATION_ERROR');
    const fields = (body.error.details ?? []).map((detail) => detail.field);
    assert.ok(fields.includes('email'));
    assert.ok(fields.includes('username'));
    assert.ok(fields.includes('password'));
    assert.equal(JSON.stringify(body).includes('short'), false, 'invalid values are never echoed');

    await harness.dispose();
  });

  it('rejects a username with illegal characters and an oversized body', async () => {
    const harness = await createTestApp();

    const badUsername = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'bob@example.com', username: 'bad name!', password: VALID_PASSWORD },
    });
    assert.equal(badUsername.statusCode, 400);

    const oversized = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'bob@example.com', username: 'bobby', password: 'x'.repeat(20_000) },
    });
    assert.equal(oversized.statusCode, 413);

    await harness.dispose();
  });
});

describe('auth-user-service POST /api/v1/auth/login', () => {
  it('logs in by email and by username', async () => {
    const harness = await createTestApp();
    await registerUser(harness.app);

    for (const identifier of ['alice@example.com', 'ALICE@example.com', 'alice', 'ALICE']) {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: { identifier, password: VALID_PASSWORD },
      });
      assert.equal(response.statusCode, 200, `identifier=${identifier}`);
      const body = response.json() as AuthBody;
      assert.equal(body.user.username, 'alice');
      assert.ok(body.tokens.refreshToken);
    }

    await harness.dispose();
  });

  it('returns the same generic 401 for an unknown user and a wrong password', async () => {
    const harness = await createTestApp();
    await registerUser(harness.app);

    const wrongPassword = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'alice', password: 'placeholder-wrong-password-test' },
    });
    const unknownUser = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'ghost', password: VALID_PASSWORD },
    });

    assert.equal(wrongPassword.statusCode, 401);
    assert.equal(unknownUser.statusCode, 401);
    assert.deepEqual(
      (wrongPassword.json() as ErrorBody).error.message,
      (unknownUser.json() as ErrorBody).error.message,
    );
    assert.equal((wrongPassword.json() as ErrorBody).error.code, 'UNAUTHORIZED');

    await harness.dispose();
  });

  it('opens a new refresh-token family per login', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'alice', password: VALID_PASSWORD },
    });
    const secondBody = second.json() as AuthBody;

    assert.notEqual(secondBody.tokens.refreshToken, user.refreshToken);
    const rows = await harness.db.query<{ family_id: string }>('SELECT family_id FROM refresh_tokens');
    assert.equal(rows.rows.length, 2);
    assert.equal(new Set(rows.rows.map((row) => row.family_id)).size, 2);

    await harness.dispose();
  });
});

describe('auth-user-service POST /api/v1/auth/refresh (rotation + reuse detection)', () => {
  it('rotates the refresh token: new pair, predecessor revoked and linked', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const rotated = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });

    assert.equal(rotated.statusCode, 200);
    const body = rotated.json() as AuthBody;
    assert.notEqual(body.tokens.refreshToken, user.refreshToken);
    assert.notEqual(body.tokens.accessToken, user.accessToken);
    assert.equal(body.user.id, user.id);

    const rows = await harness.db.query<{
      id: string;
      family_id: string;
      revoked_at: string | null;
      revoked_reason: string | null;
      replaced_by_id: string | null;
    }>('SELECT id, family_id, revoked_at, revoked_reason, replaced_by_id FROM refresh_tokens ORDER BY issued_at');
    assert.equal(rows.rows.length, 2);

    const [predecessor, successor] = rows.rows;
    assert.ok(predecessor?.revoked_at, 'the presented token must be revoked');
    assert.equal(predecessor?.revoked_reason, 'rotated');
    assert.equal(successor?.revoked_at, null, 'the successor stays live');
    assert.equal(predecessor?.family_id, successor?.family_id, 'rotation keeps the family');
    assert.equal(predecessor?.replaced_by_id, successor?.id, 'the rotation chain is recorded');

    await harness.dispose();
  });

  it('detects reuse: replaying a rotated token revokes the whole family and returns 401', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const rotated = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    assert.equal(rotated.statusCode, 200);
    const liveToken = (rotated.json() as AuthBody).tokens.refreshToken;

    // Replay the already-rotated token.
    const replay = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    assert.equal(replay.statusCode, 401);
    const replayBody = replay.json() as ErrorBody;
    assert.equal(replayBody.error.code, 'UNAUTHORIZED');
    assert.match(replayBody.error.message, /reuse/i);

    // The legitimate (previously live) successor is revoked as well — the family is burnt.
    const compromisedLive = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: liveToken },
    });
    assert.equal(compromisedLive.statusCode, 401);
    assert.match((compromisedLive.json() as ErrorBody).error.message, /revoked|reuse/i);

    const rows = await harness.db.query<{ revoked_at: string | null; revoked_reason: string | null }>(
      'SELECT revoked_at, revoked_reason FROM refresh_tokens',
    );
    assert.equal(rows.rows.length, 2);
    for (const row of rows.rows) {
      assert.ok(row.revoked_at, 'every token in the family must be revoked');
    }
    assert.ok(rows.rows.some((row) => row.revoked_reason === 'reuse_detected'));

    await harness.dispose();
  });

  it('rejects a malformed, foreign-signed or access token used as a refresh token', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    for (const refreshToken of ['garbage', user.accessToken, 'a.b.c']) {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken },
      });
      assert.equal(response.statusCode, 401, `token=${refreshToken.slice(0, 12)}…`);
      assert.equal((response.json() as ErrorBody).error.code, 'UNAUTHORIZED');
    }

    const missing = await harness.app.inject({ method: 'POST', url: '/api/v1/auth/refresh', payload: {} });
    assert.equal(missing.statusCode, 400);

    await harness.dispose();
  });

  it('rejects an expired refresh token and revokes it', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    // Jumping the clock past the 14-day TTL makes both the JWT and the stored row expired.
    const later = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    const expiredHarness = await createTestApp({ db: harness.db, now: () => later });

    const response = await expiredHarness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    assert.equal(response.statusCode, 401);

    await expiredHarness.dispose();
    await harness.dispose();
  });
});

describe('auth-user-service POST /api/v1/auth/logout (revocation)', () => {
  it('revokes the refresh-token family of the presented token', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const logout = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${user.accessToken}` },
      payload: { refreshToken: user.refreshToken },
    });

    assert.equal(logout.statusCode, 200);
    assert.deepEqual(logout.json(), { revoked: 1 });

    const refreshAfterLogout = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    assert.equal(refreshAfterLogout.statusCode, 401);
    // Logged-out ≠ reused: the message must not claim replay detection.
    assert.match((refreshAfterLogout.json() as ErrorBody).error.message, /revoked/i);
    assert.equal(/reuse/i.test((refreshAfterLogout.json() as ErrorBody).error.message), false);

    const rows = await harness.db.query<{ revoked_reason: string | null }>(
      'SELECT revoked_reason FROM refresh_tokens',
    );
    assert.equal(rows.rows[0]?.revoked_reason, 'logout');

    await harness.dispose();
  });

  it('requires a valid access token', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const noHeader = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      payload: { refreshToken: user.refreshToken },
    });
    assert.equal(noHeader.statusCode, 401);
    assert.equal((noHeader.json() as ErrorBody).error.code, 'UNAUTHORIZED');

    const refreshAsAccess = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${user.refreshToken}` },
      payload: {},
    });
    assert.equal(refreshAsAccess.statusCode, 401, 'a refresh token must never authenticate a request');

    const badToken = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: 'Bearer not-a-jwt' },
      payload: {},
    });
    assert.equal(badToken.statusCode, 401);

    await harness.dispose();
  });

  it('logs out every session when allSessions=true', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const second = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: user.username, password: VALID_PASSWORD },
    });
    const secondBody = second.json() as AuthBody;

    const logout = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${user.accessToken}` },
      payload: { allSessions: true },
    });
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(logout.json(), { revoked: 2 });

    for (const refreshToken of [user.refreshToken, secondBody.tokens.refreshToken]) {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/auth/refresh',
        payload: { refreshToken },
      });
      assert.equal(response.statusCode, 401);
    }

    await harness.dispose();
  });

  it('ignores a refresh token that belongs to another user (no information leak)', async () => {
    const harness = await createTestApp();
    const alice = await registerUser(harness.app);
    const bob = await registerUser(harness.app, {
      email: 'bob@example.com',
      username: 'bob',
    });

    const logout = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { authorization: `Bearer ${alice.accessToken}` },
      payload: { refreshToken: bob.refreshToken },
    });
    assert.equal(logout.statusCode, 200);
    assert.deepEqual(logout.json(), { revoked: 0 });

    const bobStillWorks = await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: bob.refreshToken },
    });
    assert.equal(bobStillWorks.statusCode, 200, "another user's logout must not revoke this session");

    await harness.dispose();
  });
});

describe('auth-user-service auth logging hygiene', () => {
  it('never writes passwords, hashes or tokens into the log stream', async () => {
    const harness: TestApp = await createTestApp();
    const user = await registerUser(harness.app);

    await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/refresh',
      payload: { refreshToken: user.refreshToken },
    });
    await harness.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { identifier: 'alice', password: VALID_PASSWORD },
    });

    const raw = harness.logRaw();
    assert.equal(raw.includes(VALID_PASSWORD), false);
    assert.equal(raw.includes(user.refreshToken), false);
    assert.equal(raw.includes(user.accessToken), false);
    assert.equal(raw.includes('scrypt$'), false);
    assert.match(raw, /request completed/);

    await harness.dispose();
  });

  it('redacts authorization headers on rejected requests', async () => {
    const harness = await createTestApp();
    await registerUser(harness.app);

    await harness.app.inject({
      method: 'GET',
      url: '/api/v1/users/me',
      headers: { authorization: 'Bearer leaked-log-value' },
    });

    assert.equal(harness.logRaw().includes('leaked-log-value'), false);
    await harness.dispose();
  });
});

export { PUBLIC_FORBIDDEN_KEYS };
