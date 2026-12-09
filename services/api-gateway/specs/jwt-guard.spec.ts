import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AccessTokenVerifier,
  extractBearerToken,
  normalizeRolesClaim,
} from '../src/security/jwt-guard.js';
import {
  createGatewayTestHarness,
  mintTestJwt,
  TEST_ACCESS_SECRET,
  TEST_AUDIENCE,
  TEST_ISSUER,
  TEST_REFRESH_SECRET,
} from './support/gateway-test-helpers.js';

describe('JWT access-token guard', () => {
  it('parses valid Bearer headers and rejects malformed or non-Bearer values', () => {
    assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
    assert.equal(extractBearerToken('bearer   abc.def.ghi  '), 'abc.def.ghi');
    assert.equal(extractBearerToken(undefined), undefined);
    assert.equal(extractBearerToken(''), undefined);
    assert.equal(extractBearerToken('Bearer '), undefined);
    assert.equal(extractBearerToken('Basic dXNlcjpwYXNz'), undefined);
    assert.equal(extractBearerToken('abc.def.ghi'), undefined);
    assert.equal(extractBearerToken('Bearer token-one token-two'), undefined);
  });

  it('normalizes optional roles claim into lowercase deduplicated CSV', () => {
    assert.equal(normalizeRolesClaim(['Admin', ' user ', 'admin', '']), 'admin,user');
    assert.equal(normalizeRolesClaim(' User , MODERATOR , user '), 'user,moderator');
    assert.equal(normalizeRolesClaim(undefined), '');
    assert.equal(normalizeRolesClaim(42), '');
  });

  it('verifies valid access tokens and rejects refresh/expired/wrong-secret/wrong-audience tokens', async () => {
    let now = new Date('2026-12-09T03:00:00.000Z');
    const verifier = new AccessTokenVerifier({
      config: {
        JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
        JWT_ISSUER: TEST_ISSUER,
        JWT_AUDIENCE: TEST_AUDIENCE,
      },
      now: () => now,
    });

    const userId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const valid = await mintTestJwt({ sub: userId, scope: 'access', now });
    const identity = await verifier.verifyAccessToken(valid);
    assert.equal(identity.userId, userId);
    assert.equal(identity.roles, '');
    assert.ok(identity.jti.length > 0);

    // Refresh token signed with refresh secret -> rejected
    const refreshWithRefreshSecret = await mintTestJwt({
      sub: userId,
      scope: 'refresh',
      secret: TEST_REFRESH_SECRET,
      now,
    });
    await assert.rejects(() => verifier.verifyAccessToken(refreshWithRefreshSecret));

    // Refresh token even if signed with access secret -> scope check rejects it
    const refreshWithAccessSecret = await mintTestJwt({
      sub: userId,
      scope: 'refresh',
      secret: TEST_ACCESS_SECRET,
      now,
    });
    await assert.rejects(() => verifier.verifyAccessToken(refreshWithAccessSecret));

    // Wrong issuer or audience -> rejected
    const wrongIssuer = await mintTestJwt({ sub: userId, issuer: 'other-issuer', now });
    await assert.rejects(() => verifier.verifyAccessToken(wrongIssuer));

    const wrongAudience = await mintTestJwt({ sub: userId, audience: 'other-api', now });
    await assert.rejects(() => verifier.verifyAccessToken(wrongAudience));

    // Missing subject or jti -> rejected
    const missingSub = await mintTestJwt({ sub: '', now });
    await assert.rejects(() => verifier.verifyAccessToken(missingSub));

    const missingJti = await mintTestJwt({ sub: userId, jti: '', now });
    await assert.rejects(() => verifier.verifyAccessToken(missingJti));

    // Expired token -> rejected
    now = new Date('2026-12-09T03:20:00.000Z');
    await assert.rejects(() => verifier.verifyAccessToken(valid));
  });

  it('rejects missing, invalid, expired, and refresh tokens at protected gateway routes with 401 ErrorEnvelope', async () => {
    const start = new Date('2026-12-09T03:00:00.000Z');
    const harness = await createGatewayTestHarness({ now: start });
    try {
      const refreshToken = await mintTestJwt({
        scope: 'refresh',
        secret: TEST_REFRESH_SECRET,
        now: start,
      });
      const shortLivedAccess = await mintTestJwt({
        scope: 'access',
        expiresInSeconds: 30,
        now: start,
      });

      // 1. Missing token on GET /api/v1/users/me (even with spoofed x-user-id)
      const missingRes = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: {
          'x-request-id': 'req-missing-token',
          'x-user-id': '11111111-1111-4111-8111-111111111111',
        },
      });
      assert.equal(missingRes.statusCode, 401);
      assert.deepEqual(missingRes.json(), {
        error: {
          code: 'UNAUTHORIZED',
          message: 'Missing bearer access token',
          requestId: 'req-missing-token',
        },
      });

      // 2. Refresh token on POST /api/v1/auth/logout
      const refreshRes = await harness.built.app.inject({
        method: 'POST',
        url: '/api/v1/auth/logout',
        headers: {
          authorization: `Bearer ${refreshToken}`,
        },
        payload: {},
      });
      assert.equal(refreshRes.statusCode, 401);
      assert.equal(refreshRes.json().error.code, 'UNAUTHORIZED');

      // 3. Case/URL-encoding bypass attempts on /api/v1/users/me
      for (const path of ['/api/v1/users/ME', '/api/v1/users/%6de']) {
        const bypassRes = await harness.built.app.inject({
          method: 'GET',
          url: path,
        });
        assert.equal(bypassRes.statusCode, 401, `expected 401 for ${path}`);
        assert.equal(bypassRes.json().error.code, 'UNAUTHORIZED');
      }

      // 4. Expired access token
      harness.advanceTimeMs(60_000);
      const expiredRes = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: {
          authorization: `Bearer ${shortLivedAccess}`,
        },
      });
      assert.equal(expiredRes.statusCode, 401);
      assert.equal(expiredRes.json().error.code, 'UNAUTHORIZED');

      // Upstream must NEVER have been contacted for any unauthenticated request.
      assert.equal(harness.upstream.requests.length, 0);

      // Raw tokens must never leak into gateway logs.
      const rawLogs = harness.logs.rawText();
      assert.equal(rawLogs.includes(refreshToken), false);
      assert.equal(rawLogs.includes(shortLivedAccess), false);
    } finally {
      await harness.close();
    }
  });
});
