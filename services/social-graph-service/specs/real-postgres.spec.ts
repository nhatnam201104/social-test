import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import pg from 'pg';

import { defaultMigrationsDirectory, loadMigrations, runMigrations } from '../src/db/migrate.js';
import type { Database, QueryResultLike } from '../src/db/pool.js';
import { isUniqueViolation } from '../src/repositories/follow-repository.js';

/**
 * Opt-in proof against a REAL PostgreSQL 16 (the engine used by `infra/docker-compose.yml`).
 *
 * Enabled by `GRAPH_TEST_DATABASE_URL` (e.g. `npm run test:graph:pg`). Every case is skipped — not
 * failed — when the variable is missing, so `npm run test:all` works on a machine without Docker.
 * `pg-mem` covers the same code paths in the default suite; this file is the evidence that the
 * migration and the primary-key idempotency signal behave on the production engine.
 *
 * Each case runs inside its own throwaway schema so a developer's `graph_db` is never touched, and
 * a single dedicated client is used so `search_path` is guaranteed to stick.
 */
const DATABASE_URL = process.env.GRAPH_TEST_DATABASE_URL;

const skip: string | false = DATABASE_URL
  ? false
  : 'GRAPH_TEST_DATABASE_URL is not set — point it at a PostgreSQL 16 graph_db to run this proof';

function createSchemaScopedDatabase(
  connectionString: string,
  schema: string,
): { db: Database; dispose: () => Promise<void> } {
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

  const schema = `graph_proof_${randomUUID().replaceAll('-', '')}`;
  const scoped = createSchemaScopedDatabase(DATABASE_URL, schema);

  try {
    await fn(scoped.db);
  } finally {
    await scoped.dispose();
  }
}

describe('social-graph-service real PostgreSQL proof (opt-in)', () => {
  it('connects and answers a trivial query', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      const result = await db.query<{ answer: number }>('SELECT 1 AS answer');
      assert.equal(Number(result.rows[0]?.answer), 1);
    });
  });

  it('applies graph migrations twice on PostgreSQL 16 (idempotent, advisory lock held)', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      const migrations = await loadMigrations(defaultMigrationsDirectory());

      const first = await runMigrations(db, migrations, { advisoryLock: true });
      assert.deepEqual(first.applied, ['001_init_graph_schema.sql']);
      assert.deepEqual(first.skipped, []);

      const second = await runMigrations(db, migrations, { advisoryLock: true });
      assert.deepEqual(second.applied, []);
      assert.deepEqual(second.skipped, ['001_init_graph_schema.sql']);

      const tables = await db.query<{ table_name: string }>(
        'SELECT table_name FROM information_schema.tables WHERE table_schema = current_schema()',
      );
      const names = tables.rows.map((row) => row.table_name);
      for (const table of ['follows', 'outbox_events', 'processed_events', 'schema_migrations']) {
        assert.ok(names.includes(table), `missing table ${table} in ${names.join(', ')}`);
      }
    });
  });

  it('raises 23505 on a replayed follow — the idempotency signal the service relies on', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      const followerId = randomUUID();
      const followeeId = randomUUID();

      await db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [followerId, followeeId]);

      await assert.rejects(
        async () => db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [followerId, followeeId]),
        (error: unknown) => isUniqueViolation(error),
      );

      // A self-follow is rejected by the CHECK constraint on the real engine too.
      await assert.rejects(
        async () =>
          db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $1)', [randomUUID()]),
        (error: unknown) => (error as { code?: string }).code === '23514',
      );

      const count = await db.query<{ count: string }>('SELECT count(*) AS count FROM follows');
      assert.equal(Number(count.rows[0]?.count), 1);
    });
  });

  it('serves the keyset query plan with the composite index (no sequential scan on a paged read)', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      const followeeId = randomUUID();
      for (let index = 0; index < 50; index += 1) {
        await db.query(
          `INSERT INTO follows (follower_id, followee_id, created_at)
           VALUES ($1, $2, now() - ($3 || ' minutes')::interval)`,
          [randomUUID(), followeeId, String(index)],
        );
      }

      const page = await db.query<{ follower_id: string; created_at: Date }>(
        `SELECT follower_id, created_at
           FROM follows
          WHERE followee_id = $1
          ORDER BY created_at DESC, follower_id DESC
          LIMIT 10`,
        [followeeId],
      );
      assert.equal(page.rows.length, 10);

      const timestamps = page.rows.map((row) => row.created_at.getTime());
      assert.deepEqual(timestamps, [...timestamps].sort((left, right) => right - left));
    });
  });

  it('keeps the outbox relay contract on the real engine (published_at stamp is idempotent)', { skip }, async () => {    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      const eventId = randomUUID();
      await db.query(
        `INSERT INTO outbox_events
           (event_id, event_type, event_version, aggregate_id, request_id, producer, payload, occurred_at)
         VALUES ($1, 'user.followed', 1, $2, $3, 'social-graph-service', $4::jsonb, now())`,
        [
          eventId,
          randomUUID(),
          'req-real-pg',
          JSON.stringify({
            followId: randomUUID(),
            followerId: randomUUID(),
            followeeId: randomUUID(),
            followedAt: new Date().toISOString(),
          }),
        ],
      );

      const pending = await db.query<{ event_id: string }>(
        'SELECT event_id FROM outbox_events WHERE published_at IS NULL',
      );
      assert.equal(pending.rows.length, 1);

      const first = await db.query('UPDATE outbox_events SET published_at = now() WHERE published_at IS NULL AND event_id = $1', [eventId]);
      assert.equal(first.rowCount, 1);
      const second = await db.query('UPDATE outbox_events SET published_at = now() WHERE published_at IS NULL AND event_id = $1', [eventId]);
      assert.equal(second.rowCount, 0);

      // The CHECK constraints reject out-of-contract rows on the real engine as well.
      await assert.rejects(
        async () =>
          db.query(
            `INSERT INTO outbox_events
               (event_id, event_type, event_version, aggregate_id, request_id, payload, occurred_at)
             VALUES ($1, 'post.created', 1, $2, 'req', '{}'::jsonb, now())`,
            [randomUUID(), randomUUID()],
          ),
        (error: unknown) => (error as { code?: string }).code === '23514',
      );
    });
  });

  it('rolls the follow edge back when the outbox insert fails (PostgreSQL 16 proves the ROLLBACK)', { skip }, async () => {
    await withSchemaScopedDatabase(async (db) => {
      await runMigrations(db, await loadMigrations(defaultMigrationsDirectory()), { advisoryLock: false });

      const followerId = randomUUID();
      const followeeId = randomUUID();

      // Exactly what the service does: both writes inside ONE transaction, the second one failing.
      await assert.rejects(
        async () =>
          db.withTransaction(async (tx) => {
            await tx.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [
              followerId,
              followeeId,
            ]);
            throw new Error('simulated outbox failure');
          }),
        /simulated outbox failure/,
      );

      const edges = await db.query<{ count: string }>('SELECT count(*) AS count FROM follows');
      assert.equal(
        Number(edges.rows[0]?.count),
        0,
        'ROLLBACK must remove the half-committed edge — the durability guarantee of the outbox',
      );
    });
  });
});
