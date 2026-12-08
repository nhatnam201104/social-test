import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  TOKEN_SCOPE,
  TokenService,
  extractBearerToken,
  hashToken,
} from '../src/domain/tokens.js';
import { testConfig } from './support/app.js';

const USER_ID = '11111111-1111-4111-8111-111111111111';

function createTokens(now?: () => Date): TokenService {
  return new TokenService({ config: testConfig(), ...(now ? { now } : {}) });
}

describe('auth-user-service tokens (jose HS256)', () => {
  it('issues an access token with scope=access, sub, jti and the documented TTL', async () => {
    const tokens = createTokens();
    const issued = await tokens.issueAccessToken(USER_ID);

    assert.equal(issued.expiresAt.getTime() - issued.issuedAt.getTime(), 900 * 1000);
    assert.match(issued.token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

    const claims = await tokens.verify(issued.token, TOKEN_SCOPE.access);
    assert.equal(claims.sub, USER_ID);
    assert.equal(claims.scope, 'access');
    assert.equal(claims.jti, issued.jti);
    assert.equal(claims.iss, 'social-test');
    assert.equal(claims.aud, 'social-test-api');
  });

  it('issues a refresh token with scope=refresh inside a token family', async () => {
    const tokens = createTokens();
    const issued = await tokens.issueRefreshToken(USER_ID);

    assert.equal(issued.expiresAt.getTime() - issued.issuedAt.getTime(), 1_209_600 * 1000);
    assert.match(issued.familyId, /^[0-9a-f-]{36}$/);

    const claims = await tokens.verify(issued.token, TOKEN_SCOPE.refresh);
    assert.equal(claims.scope, 'refresh');

    const sameFamily = await tokens.issueRefreshToken(USER_ID, issued.familyId);
    assert.equal(sameFamily.familyId, issued.familyId);
  });

  it('refuses to use a refresh token as an access token and vice versa', async () => {
    const tokens = createTokens();
    const access = await tokens.issueAccessToken(USER_ID);
    const refresh = await tokens.issueRefreshToken(USER_ID);

    // Access and refresh tokens are signed with different secrets AND carry different scopes, so
    // both checks fire — either one alone is enough to reject the token.
    await assert.rejects(
      async () => tokens.verify(refresh.token, TOKEN_SCOPE.access),
      /scope|signature|verification/i,
    );
    await assert.rejects(
      async () => tokens.verify(access.token, TOKEN_SCOPE.refresh),
      /scope|signature|verification/i,
    );

    // With the same secret the scope claim is what rejects the swap.
    const sameSecret = new TokenService({
      config: testConfig({
        JWT_ACCESS_SECRET: 'placeholder-shared-secret-value-at-least-32',
        JWT_REFRESH_SECRET: 'placeholder-shared-secret-value-at-least-32',
      }),
    });
    const sharedRefresh = await sameSecret.issueRefreshToken(USER_ID);
    await assert.rejects(
      async () => sameSecret.verify(sharedRefresh.token, TOKEN_SCOPE.access),
      /scope/i,
    );
  });

  it('rejects tokens signed with a different secret and expired tokens', async () => {
    const tokens = createTokens();
    const access = await tokens.issueAccessToken(USER_ID);

    const foreign = new TokenService({
      config: testConfig({ JWT_ACCESS_SECRET: 'placeholder-another-access-secret-32-chars' }),
    });
    await assert.rejects(async () => foreign.verify(access.token, TOKEN_SCOPE.access), /signature/i);

    const later = new Date(Date.now() + 901 * 1000);
    const expiredService = new TokenService({ config: testConfig(), now: () => later });
    await assert.rejects(async () => expiredService.verify(access.token, TOKEN_SCOPE.access), /exp/i);
  });

  it('hashes tokens to a stable sha256 hex (never stores the token itself)', async () => {
    const tokens = createTokens();
    const issued = await tokens.issueRefreshToken(USER_ID);

    const hash = hashToken(issued.token);
    assert.match(hash, /^[0-9a-f]{64}$/);
    assert.equal(hash, hashToken(issued.token));
    assert.notEqual(hash, issued.token);
    assert.equal(hash.includes(issued.token), false);
  });

  it('extracts the bearer token and tolerates malformed authorization headers', () => {
    assert.equal(extractBearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
    assert.equal(extractBearerToken('bearer abc.def.ghi'), 'abc.def.ghi');
    assert.equal(extractBearerToken('  Bearer   abc.def.ghi  '), 'abc.def.ghi');
    assert.equal(extractBearerToken('abc.def.ghi'), 'abc.def.ghi');
    assert.equal(extractBearerToken(['Bearer first', 'Bearer second']), 'first');
    assert.equal(extractBearerToken(undefined), undefined);
    assert.equal(extractBearerToken(''), undefined);
    assert.equal(extractBearerToken('Bearer    '), undefined);
  });
});
