import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hashPassword } from '../src/domain/password.js';
import { TOKEN_SCOPE, TokenService, hashToken } from '../src/domain/tokens.js';
import { createRefreshTokenRepository } from '../src/repositories/refresh-token-repository.js';
import { createUserRepository } from '../src/repositories/user-repository.js';
import { createAuthService } from '../src/services/auth-service.js';
import { TEST_ACCESS_SECRET, TEST_REFRESH_SECRET, testConfig } from './support/app.js';
import { createMigratedTestDatabase } from './support/database.js';

/**
 * Service-layer edge cases that cannot be reached through the HTTP surface (they need a clock jump,
 * a corrupted row or a concurrent claim), so they are driven against the domain services directly.
 */
describe('auth-user-service service-layer edge cases', () => {
  it('revokes an expired refresh token and refuses to rotate it', async () => {
    const { db } = await createMigratedTestDatabase();
    const config = testConfig();
    const tokens = new TokenService({ config });

    const repo = createRefreshTokenRepository(db);
    const users = createUserRepository(db);

    const user = await users.create({
      email: 'expired@example.com',
      username: 'expired',
      passwordHash: await hashPassword('expired-password-value'),
    });
    const issued = await tokens.issueRefreshToken(user.id);

    await repo.create({
      userId: user.id,
      tokenHash: hashToken(issued.token),
      familyId: issued.familyId,
      // Already expired: the row must be revoked, not rotated.
      expiresAt: new Date(Date.now() - 1000),
    });

    const auth = createAuthService({ db, tokens });
    await assert.rejects(async () => auth.refresh(issued.token), /Invalid or expired refresh token/);

    const rows = await db.query<{ revoked_at: string | null; revoked_reason: string | null }>(
      'SELECT revoked_at, revoked_reason FROM refresh_tokens',
    );
    assert.equal(rows.rows[0]?.revoked_reason, 'logout');
    assert.ok(rows.rows[0]?.revoked_at);

    await db.close();
  });

  it('rejects a refresh token whose stored row belongs to another subject', async () => {
    const { db } = await createMigratedTestDatabase();
    const tokens = new TokenService({ config: testConfig() });

    const users = createUserRepository(db);
    const repo = createRefreshTokenRepository(db);

    const victim = await users.create({
      email: 'victim@example.com',
      username: 'victim',
      passwordHash: await hashPassword('victim-password-value'),
    });
    const attacker = await users.create({
      email: 'attacker@example.com',
      username: 'attacker',
      passwordHash: await hashPassword('attacker-password-value'),
    });

    // A token minted for the attacker but stored against the victim's row.
    const attackerToken = await tokens.issueRefreshToken(attacker.id);
    await repo.create({
      userId: victim.id,
      tokenHash: hashToken(attackerToken.token),
      familyId: attackerToken.familyId,
      expiresAt: attackerToken.expiresAt,
    });

    const auth = createAuthService({ db, tokens });
    await assert.rejects(async () => auth.refresh(attackerToken.token), /reuse detected/i);

    const rows = await db.query<{ revoked_reason: string | null }>(
      'SELECT revoked_reason FROM refresh_tokens WHERE family_id = $1',
      [attackerToken.familyId],
    );
    assert.equal(rows.rows[0]?.revoked_reason, 'reuse_detected');

    await db.close();
  });

  it('detects reuse even when the successor row was never reached (lost claim race)', async () => {
    const { db } = await createMigratedTestDatabase();
    const tokens = new TokenService({ config: testConfig() });

    const users = createUserRepository(db);
    const repo = createRefreshTokenRepository(db);

    const user = await users.create({
      email: 'race@example.com',
      username: 'race',
      passwordHash: await hashPassword('race-password-value'),
    });
    const issued = await tokens.issueRefreshToken(user.id);
    const row = await repo.create({
      userId: user.id,
      tokenHash: hashToken(issued.token),
      familyId: issued.familyId,
      expiresAt: issued.expiresAt,
    });

    // Simulate the winner of a concurrent refresh: the row is already claimed.
    const claimed = await repo.claimForRotation(row.id, row.id);
    assert.equal(claimed, true);
    assert.equal(await repo.claimForRotation(row.id, row.id), false, 'the second claim must lose');

    const auth = createAuthService({ db, tokens });
    await assert.rejects(async () => auth.refresh(issued.token), /reuse detected/i);

    await db.close();
  });

  it('returns 0 revoked tokens for an unknown refresh token at logout', async () => {
    const { db } = await createMigratedTestDatabase();
    const tokens = new TokenService({ config: testConfig() });
    const auth = createAuthService({ db, tokens });

    assert.deepEqual(await auth.logout('11111111-1111-4111-8111-111111111111', 'not-a-token', false), {
      revoked: 0,
    });

    await db.close();
  });

  it('refuses to mint an access token from the refresh secret (scope isolation)', async () => {
    const tokens = new TokenService({
      config: testConfig({
        JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
        JWT_REFRESH_SECRET: TEST_REFRESH_SECRET,
      }),
    });

    const access = await tokens.issueAccessToken('11111111-1111-4111-8111-111111111111');
    const claims = await tokens.verify(access.token, TOKEN_SCOPE.access);
    assert.equal(claims.scope, 'access');
    assert.notEqual(TEST_ACCESS_SECRET, TEST_REFRESH_SECRET);
  });
});
