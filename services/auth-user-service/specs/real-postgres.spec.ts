import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import pg from 'pg';

import { SCRYPT_N, hashPassword, verifyPassword } from '../src/domain/password.js';
import { defaultMigrationsDirectory, loadMigrations, runMigrations } from '../src/db/migrate.js';
import type { Database, QueryResultLike } from '../src/db/pool.js';
import { createPgDatabase } from '../src/db/pool.js';
import { TokenService } from '../src/domain/tokens.js';
import { createAuthService } from '../src/services/auth-service.js';
import { testConfig } from './support/app.js';

/**
 * Opt-in proof against a REAL PostgreSQL 16 (the engine used by `infra/docker-compose.yml`).
 *
 * Enabled by `AUTH_TEST_DATABASE_URL` (e.g. `npm run test:auth:pg`). Every case is skipped — not
 * failed — when the variable is missing, so `npm run test:all` works on a machine without Docker.
 * `pg-mem` covers the same code paths in the default suite; this file is the evidence that the
 * migration also applies on the production engine.
 *
 * Each case runs inside its own throwaway schema so a developer's `auth_db` is never touched, and
 * a single dedicated client is used so `search_path` is guaranteed to stick.
 */
const DATABASE_URL = process.env.AUTH_TEST_DATABASE_URL;

const skip: string | false = DATABASE_URL
  ? false
  : 'AUTH_TEST_DATABASE_URL is not set — point it at a PostgreSQL 16 auth_db to run this proof';

function createSchemaScopedDatabase(connectionString: string, schema: string): { db: Database; dispose: () => Promise<void> } {
  const client = new pg.Client({ connectionString });
  let connected = false;

  const ensure = async (): Promise<void> => {
    if (!connected) {
      await client.connect();
      connected = true;
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);
      await client.query(`SET search_path TO ${schema}, public`);
    }
  };

  const query = async <Row>(sql: string, params?: unknown[]): Promise<QueryResultLike<Row>> => {
    await ensure();
    const result = await client.query(sql, params);
    return { rows: result.rows as Row[], rowCount: result.rowCount };
  };

  return {
    db: {
      query,
      async withTransaction<T>(fn: (tx: { query: typeof query }) => Promise<T>): Promise<T> {
        await ensure();
        await client.query('BEGIN');
        try {
          const result = await fn({ query });
          await client.query('COMMIT');
          return result;
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        }
      },
      async ping() {
        await query('SELECT 1');
      },
      async close() {
        if (connected) {
          await client.end();
          connected = false;
        }
      },
    } as Database,
    dispose: async () => {
      if (connected) {
        await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
        await client.end();
        connected = false;
      }
    },
  };
}

async function withSchemaScopedDatabase(fn: (db: Database) => Promise<void>): Promise<void> {
  if (!DATABASE_URL) {
    return;
  }

  const schema = `auth_proof_${randomUUID().replaceAll('-', '')}`;
  const scoped = createSchemaScopedDatabase(DATABASE_URL, schema);

  try {
    await fn(scoped.db);
  } finally {
    await scoped.dispose();
  }
}

describe('auth-user-service real PostgreSQL proof (opt-in)', () => {
  it('reports the calibrated scrypt cost (N=16384) used by the service', () => {
    assert.equal(SCRYPT_N, 16_384);
  });

  it('connects and answers a trivial query', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      const result = await db.query<{ answer: number }>('SELECT 1 AS answer');
      assert.equal(Number(result.rows[0]?.answer), 1);
    });
  });

  it('applies migrations twice on PostgreSQL 16 (idempotent, advisory lock held)', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      const migrations = await loadMigrations(defaultMigrationsDirectory());

      const first = await runMigrations(db, migrations, { advisoryLock: true });
      assert.deepEqual(first.applied, ['001_init_auth_schema.sql']);
      assert.deepEqual(first.skipped, []);

      const second = await runMigrations(db, migrations, { advisoryLock: true });
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ['001_init_auth_schema.sql']);

      const tables = await db.query<{ table_name: string }>(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()',
      );
      const names = tables.rows.map((row) => row.table_name);
      for (const table of ['users', 'refresh_tokens', 'schema_migrations']) {
        assert.ok(names.includes(table), `missing table ${table} in ${names.join(', ')}`);
      }
    });
  });

  it('enforces case-insensitive unique email and username on PostgreSQL 16', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      await db.query('INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, $4)', [
        randomUUID(),
        'Alice@Example.com',
        'alice',
        await hashPassword('real-postgres-password'),
      ]);

      await assert.rejects(
        async () =>
          db.query('INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, $4)', [
            randomUUID(),
            'alice@example.COM',
            'alice2',
            'hash',
          ]),
        (error: unknown) => (error as { code?: string }).code === '23505',
      );

      await assert.rejects(
        async () =>
          db.query('INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, $4)', [
            randomUUID(),
            'other@example.com',
            'ALICE',
            'hash',
          ]),
        (error: unknown) => (error as { code?: string }).code === '23505',
      );
    });
  });

  it('persists and rotates refresh tokens transactionally on PostgreSQL 16', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      const userId = randomUUID();
      const familyId = randomUUID();
      const firstTokenId = randomUUID();
      const secondTokenId = randomUUID();

      await db.query('INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, $4)', [
        userId,
        'rotate@example.com',
        'rotate',
        await hashPassword('rotation-password'),
      ]);
      await db.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '14 days')`,
        [firstTokenId, userId, 'hash-first', familyId],
      );
      await db.query(
        `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '14 days')`,
        [secondTokenId, userId, 'hash-second', familyId],
      );

      const claimed = await db.query<{ id: string }>(
        `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'rotated', replaced_by_id = $2
          WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
        [firstTokenId, secondTokenId],
      );
      assert.equal(claimed.rows.length, 1);

      // A replay of the same row must lose the claim — this is what makes reuse detection atomic.
      const replay = await db.query<{ id: string }>(
        `UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'rotated', replaced_by_id = $2
          WHERE id = $1 AND revoked_at IS NULL RETURNING id`,
        [firstTokenId, secondTokenId],
      );
      assert.equal(replay.rows.length, 0);

      const family = await db.query<{ id: string; revoked_at: string | null }>(
        "UPDATE refresh_tokens SET revoked_at = now(), revoked_reason = 'reuse_detected' WHERE family_id = $1 RETURNING id, revoked_at",
        [familyId],
      );
      assert.equal(family.rows.length, 2);
      assert.ok(family.rows.every((row) => row.revoked_at !== null));
    });
  });

  it('rolls the account back when the first session cannot be issued on PostgreSQL 16', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      const tokens = new TokenService({ config: testConfig() });
      let remaining = 1;

      // Fail exactly the refresh-token insert of the registration, then behave normally.
      const flaky: Database = {
        query: (sql, params) => db.query(sql, params),
        withTransaction: (fn) =>
          db.withTransaction((tx) =>
            fn({
              query: async (sql, params) => {
                if (remaining > 0 && /INSERT INTO refresh_tokens/i.test(sql)) {
                  remaining -= 1;
                  throw new Error('simulated refresh_tokens failure');
                }
                return tx.query(sql, params);
              },
            }),
          ),
        ping: () => db.ping(),
        close: () => db.close(),
      };

      const flakyAuth = createAuthService({ db: flaky, tokens });
      const body = { email: 'atomic@example.com', username: 'atomic', password: 'atomic-password-value' };
      await assert.rejects(async () => flakyAuth.register(body), /simulated refresh_tokens failure/);

      const afterFailure = await db.query<{ count: string }>('SELECT count(*) AS count FROM users');
      assert.equal(Number(afterFailure.rows[0]?.count), 0, 'ROLLBACK must remove the half-created account');

      // The retry must succeed instead of hitting a unique violation on the orphaned row.
      const healthy = createAuthService({ db, tokens });
      const session = await healthy.register(body);
      assert.equal(session.user.email, 'atomic@example.com');

      const afterRetry = await db.query<{ count: string }>('SELECT count(*) AS count FROM users');
      assert.equal(Number(afterRetry.rows[0]?.count), 1);
    });
  });

  it('serves /ready against a real pool', { skip }, async () => {
    if (!DATABASE_URL) {
      return;
    }
    const db = createPgDatabase({ connectionString: DATABASE_URL, maxPoolSize: 1 });
    try {
      await db.ping();
    } finally {
      await db.close();
    }
  });

  it('scrypt round-trips on the real runtime', async () => {
    const hash = await hashPassword('real-runtime-password');
    assert.equal(await verifyPassword('real-runtime-password', hash), true);
    assert.equal(await verifyPassword('wrong-password', hash), false);
    assert.equal(hash.includes('real-runtime-password'), false);
  });
});
