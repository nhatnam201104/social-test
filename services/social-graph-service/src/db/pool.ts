import pg from 'pg';

/**
 * Minimal database port used by repositories so production (`pg`) and tests (`pg-mem`) share one
 * contract without importing each other's types.
 */
export interface QueryResultLike<Row> {
  rows: Row[];
  rowCount: number | null;
}

export interface Queryable {
  query<Row>(sql: string, params?: unknown[]): Promise<QueryResultLike<Row>>;
}

export interface Database extends Queryable {
  /** Run `fn` with a transactional handle; rolls back when `fn` throws. */
  withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** Cheap connectivity probe used by `/ready`. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface CreateDatabaseOptions {
  connectionString: string;
  maxPoolSize?: number;
  connectionTimeoutMs?: number;
}

/**
 * Build the production database handle on top of a `pg` connection pool.
 *
 * The pool is lazy: no connection is opened until the first query, which keeps `/health` working
 * while `graph_db` is still starting up (only `/ready` degrades).
 */
export function createPgDatabase(options: CreateDatabaseOptions): Database {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    max: options.maxPoolSize ?? 10,
    connectionTimeoutMillis: options.connectionTimeoutMs ?? 5_000,
    idleTimeoutMillis: 30_000,
    application_name: 'social-graph-service',
  });

  // An idle client erroring out must never crash the process (e.g. DB restart during a deploy).
  pool.on('error', () => undefined);

  return {
    query<Row>(sql: string, params?: unknown[]) {
      return pool.query(sql, params as unknown[]) as unknown as Promise<QueryResultLike<Row>>;
    },
    async withTransaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn({
          query<Row>(sql: string, params?: unknown[]) {
            return client.query(sql, params as unknown[]) as unknown as Promise<QueryResultLike<Row>>;
          },
        });
        await client.query('COMMIT');
        return result;
      } catch (error) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // The connection is already broken — surface the original error, not the rollback one.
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
  };
}
