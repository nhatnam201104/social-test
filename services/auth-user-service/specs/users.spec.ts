import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createTestApp, registerUser } from './support/app.js';

type ProfileBody = {
  id: string;
  username: string;
  displayName: string | null;
  createdAt: string;
  email?: string;
};

type MeBody = ProfileBody & { email: string; updatedAt: string };

type ErrorBody = { error: { code: string; message: string; requestId: string } };

describe('auth-user-service GET /api/v1/users/me', () => {
  it('returns the authenticated profile with the email but without any secret field', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app, { displayName: 'Alice Doe' });

    const response = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/users/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });

    assert.equal(response.statusCode, 200);
    const body = response.json() as MeBody;
    assert.equal(body.id, user.id);
    assert.equal(body.email, 'alice@example.com');
    assert.equal(body.username, 'alice');
    assert.equal(body.displayName, 'Alice Doe');
    assert.ok(Number.isFinite(Date.parse(body.createdAt)));
    assert.ok(Number.isFinite(Date.parse(body.updatedAt)));

    for (const forbidden of ['passwordHash', 'password_hash', 'password', 'refreshToken', 'scrypt$']) {
      assert.equal(response.body.includes(forbidden), false, `/me must not leak ${forbidden}`);
    }

    await harness.dispose();
  });

  it('rejects missing, malformed and refresh-token credentials with 401', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    for (const headers of [
      {},
      { authorization: 'Bearer' },
      { authorization: 'Bearer not.a.jwt' },
      { authorization: `Bearer ${user.refreshToken}` },
    ]) {
      const response = await harness.app.inject({ method: 'GET', url: '/api/v1/users/me', headers });
      assert.equal(response.statusCode, 401, `headers=${JSON.stringify(headers)}`);
      const body = response.json() as ErrorBody;
      assert.equal(body.error.code, 'UNAUTHORIZED');
      assert.ok(body.error.requestId, 'the error envelope carries the request id');
    }

    await harness.dispose();
  });
});

describe('auth-user-service GET /api/v1/users/:idOrUsername', () => {
  it('accepts either a UUID or a username and returns the public profile only', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app, { displayName: 'Alice Doe' });

    for (const idOrUsername of [user.id, 'alice', 'ALICE']) {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${idOrUsername}`,
      });

      assert.equal(response.statusCode, 200, `idOrUsername=${idOrUsername}`);
      const body = response.json() as ProfileBody;
      assert.equal(body.id, user.id);
      assert.equal(body.username, 'alice');
      assert.equal(body.displayName, 'Alice Doe');
      assert.equal(body.email, undefined, 'the public profile must not expose the email');
      assert.equal(response.body.includes('password'), false);
      assert.equal(response.body.includes('scrypt$'), false);
    }

    await harness.dispose();
  });

  it('returns 404 NOT_FOUND for an unknown id or username', async () => {
    const harness = await createTestApp();
    await registerUser(harness.app);

    for (const idOrUsername of ['ghost', '99999999-1111-4111-8111-111111111111']) {
      const response = await harness.app.inject({ method: 'GET', url: `/api/v1/users/${idOrUsername}` });
      assert.equal(response.statusCode, 404);
      const body = response.json() as ErrorBody;
      assert.equal(body.error.code, 'NOT_FOUND');
      assert.ok(body.error.requestId);
    }

    await harness.dispose();
  });

  it('rejects a value that is neither a UUID nor a valid username with 400', async () => {
    const harness = await createTestApp();
    await registerUser(harness.app);

    for (const idOrUsername of ['x', 'bad%20name', 'has-dash', 'a'.repeat(40)]) {
      const response = await harness.app.inject({ method: 'GET', url: `/api/v1/users/${idOrUsername}` });
      assert.equal(response.statusCode, 400, `idOrUsername=${idOrUsername}`);
      assert.equal((response.json() as ErrorBody).error.code, 'VALIDATION_ERROR');
    }

    await harness.dispose();
  });

  it('does not confuse /users/me with a username lookup', async () => {
    const harness = await createTestApp();
    const user = await registerUser(harness.app);

    const withoutAuth = await harness.app.inject({ method: 'GET', url: '/api/v1/users/me' });
    assert.equal(withoutAuth.statusCode, 401, '/users/me stays protected');

    const withAuth = await harness.app.inject({
      method: 'GET',
      url: '/api/v1/users/me',
      headers: { authorization: `Bearer ${user.accessToken}` },
    });
    assert.equal(withAuth.statusCode, 200);
    assert.equal((withAuth.json() as MeBody).email, 'alice@example.com');

    await harness.dispose();
  });
});
