import { newDb } from 'pg-mem';

import type { Database, QueryResultLike } from '../../src/db/pool.js';
import { defaultMigrationsDirectory, loadMigrations, runMigrations } from '../../src/db/migrate.js';

export interface TestDatabase extends Database {
  /** Number of rows in a table (test-only helper). */
  countRows: (table: 'follows' | 'outbox_events' | 'processed_events' | 'schema_migrations') => Promise<number>;
  /** Raw query helper (test-only alias of `query`). */
  raw: Database['query'];
  /** Every `CREATE TABLE`-managed table currently present (test-only helper). */
  tableNames: () => Promise<string[]>;
}

/**
 * In-memory PostgreSQL built with `pg-mem`.
 *
 * `noAstCoverageCheck` is required because pg-mem refuses to plan a repeated
 * `CREATE TABLE IF NOT EXISTS` (it cannot prove the parsed AST was fully consumed); real
 * PostgreSQL 16 accepts the statement, and this harness only needs to prove the migration file is
 * replayable.
 */
export function createTestDatabase(): TestDatabase {
  const memory = newDb({ noAstCoverageCheck: true });
  const { Pool } = memory.adapters.createPg();
  const pool = new Pool() as {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
    connect: () => Promise<{
      query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
      release: () => void;
    }>;
    end: () => Promise<void>;
  };

  const query = async <Row>(sql: string, params?: unknown[]): Promise<QueryResultLike<Row>> => {
    const result = await pool.query(sql, params);
    return { rows: result.rows as Row[], rowCount: result.rowCount };
  };

  const db: TestDatabase = {
    query,
    raw: query,
    async withTransaction<T>(fn: (tx: Database) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx: Database = {
          query: async <Row>(sql: string, params?: unknown[]) => {
            const inner = await client.query(sql, params);
            return { rows: inner.rows as Row[], rowCount: inner.rowCount };
          },
          // Nested transactions are flattened: pg-mem has no savepoint support worth relying on.
          withTransaction: async <U>(nested: (inner: Database) => Promise<U>) => nested(tx),
          ping: async () => undefined,
          close: async () => undefined,
        };
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // ignore: the original error is what matters
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async ping() {
      await pool.query('SELECT 1');
    },
    async close() {
      await pool.end();
    },
    async countRows(table) {
      const result = await db.query<{ count: number | string }>(`SELECT count(*)::int AS count FROM ${table}`);
      return Number(result.rows[0]?.count ?? 0);
    },
    async tableNames() {
      const result = await db.query<{ table_name: string }>(
        "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
      );
      return result.rows.map((row) => row.table_name);
    },
  };

  return db;
}

/** Create and migrate a fresh in-memory graph_db. */
export async function createMigratedTestDatabase(
  options: { runTwice?: boolean } = {},
): Promise<{
  db: TestDatabase;
  migrations: Awaited<ReturnType<typeof loadMigrations>>;
}> {
  const db = createTestDatabase();
  const migrations = await loadMigrations(defaultMigrationsDirectory());

  // pg-mem has no advisory locks, so the runner is used in non-locking mode here.
  await runMigrations(db, migrations, { advisoryLock: false });

  if (options.runTwice) {
    await runMigrations(db, migrations, { advisoryLock: false });
  }

  return { db, migrations };
}
