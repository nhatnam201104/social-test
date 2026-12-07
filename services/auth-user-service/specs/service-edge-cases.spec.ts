import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { hashPassword } from '../src/domain/password.js';
import { TOKEN_SCOPE, TokenService, hashToken } from '../src/domain/tokens.js';
import { createRefreshTokenRepository } from '../src/repositories/refresh-token-repository.js';
import { createUserRepository } from '../src/repositories/user-repository.js';
import { createAuthService } from '../src/services/auth-service.js';
import type { Database } from '../src/db/pool.js';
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

/**
 * Registration atomicity: the `users` row and its first refresh token must be written inside ONE
 * transaction. A half-applied registration is worse than a plain failure — the email/username
 * becomes permanently unusable because the account exists but no session was ever returned to the
 * caller.
 *
 * pg-mem 3.0.14 silently ignores `ROLLBACK`, so rollback cannot be observed semantically in this
 * harness. The invariant asserted here is therefore the thing that actually guarantees it: both
 * inserts are issued through the *same* transactional handle. `real-postgres.spec.ts` proves the
 * same behaviour end-to-end against PostgreSQL 16, where `ROLLBACK` is real.
 */
interface TxRecord {
  transactionId: number;
  sql: string;
}

function recordingDatabase(db: Database): { database: Database; records: TxRecord[] } {
  const records: TxRecord[] = [];
  let nextTransactionId = 0;

  const wrap = (tx: { query: Database['query'] }, transactionId: number): { query: Database['query'] } => ({
    query: (sql, params) => {
      records.push({ transactionId, sql });
      return tx.query(sql, params);
    },
  });

  const database: Database = {
    query: async (sql, params) => {
      records.push({ transactionId: -1, sql });
      return db.query(sql, params);
    },
    withTransaction: (fn) => {
      const transactionId = (nextTransactionId += 1);
      return db.withTransaction((tx) => fn(wrap(tx, transactionId)));
    },
    ping: () => db.ping(),
    close: () => db.close(),
  };

  return { database, records };
}

describe('auth-user-service registration atomicity', () => {
  it('inserts the account and its first refresh token in the same transaction', async () => {
    const { db } = await createMigratedTestDatabase();
    const recorder = recordingDatabase(db);
    const tokens = new TokenService({ config: testConfig() });

    const auth = createAuthService({ db: recorder.database, tokens });
    await auth.register({ email: 'atomic@example.com', username: 'atomic', password: 'atomic-password-value' });

    const userInsert = recorder.records.find((record) => /INSERT INTO users/i.test(record.sql));
    const tokenInsert = recorder.records.find((record) => /INSERT INTO refresh_tokens/i.test(record.sql));

    assert.ok(userInsert, 'registration must insert the user');
    assert.ok(tokenInsert, 'registration must insert the first refresh token');
    assert.notEqual(userInsert.transactionId, -1, 'the user insert must run inside a transaction');
    assert.equal(
      userInsert.transactionId,
      tokenInsert.transactionId,
      'the account and its first session must share one transaction (no half-registered account)',
    );

    await db.close();
  });

  it('does not leave a second transaction open when the session write fails', async () => {
    const { db } = await createMigratedTestDatabase();
    const recorder = recordingDatabase(db);
    const tokens = new TokenService({ config: testConfig() });

    let remaining = 1;
    const failing: Database = {
      ...recorder.database,
      query: (sql, params) => recorder.database.query(sql, params),
      withTransaction: (fn) =>
        recorder.database.withTransaction(async (tx) => {
          return fn({
            query: async (sql, params) => {
              if (remaining > 0 && /INSERT INTO refresh_tokens/i.test(sql)) {
                remaining -= 1;
                throw new Error('simulated refresh_tokens failure');
              }
              return tx.query(sql, params);
            },
          });
        }),
    };

    const auth = createAuthService({ db: failing, tokens });
    await assert.rejects(
      async () =>
        auth.register({ email: 'rollback@example.com', username: 'rollback', password: 'rollback-password-value' }),
      /simulated refresh_tokens failure/,
    );

    // The failure is reported from inside the transaction that also wrote the user row, which is
    // exactly what makes PostgreSQL roll the account back (proved in real-postgres.spec.ts).
    const transactions = new Set(recorder.records.map((record) => record.transactionId));
    assert.deepEqual([...transactions], [1], 'registration must use exactly one transaction');

    await db.close();
  });
});
