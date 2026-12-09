import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Database, Queryable } from './pool.js';

/**
 * Advisory-lock key for the graph migrations (`0x47525048` = "GRPH").
 *
 * A distinct key per service is mandatory: two services migrating different databases in the same
 * PostgreSQL cluster must never serialize against each other.
 */
export const MIGRATION_LOCK_KEY = 0x47525048;

export interface MigrationFile {
  /** File name, used as the primary key in `schema_migrations`. */
  id: string;
  sql: string;
}

export interface RunMigrationsOptions {
  /** Take `pg_advisory_xact_lock` while applying a file (disabled for pg-mem). */
  advisoryLock?: boolean;
  lockKey?: number;
  /** Called right after a migration is recorded as applied (used for logging). */
  onApplied?: (id: string) => void;
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const BOOKKEEPING_DDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
    id         text        PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
)`;

/**
 * Split a migration file into individual statements.
 *
 * Handles the two constructs that make a naive `split(';')` wrong: `--` line comments and
 * single-quoted string literals (including `''` escapes). Dollar-quoted blocks are copied
 * verbatim so a future `DO $$ … $$` migration still works.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = '';
  let index = 0;

  while (index < sql.length) {
    const char = sql[index] as string;
    const next = sql[index + 1];

    if (char === '-' && next === '-') {
      const lineEnd = sql.indexOf('\n', index);
      index = lineEnd === -1 ? sql.length : lineEnd + 1;
      continue;
    }

    if (char === "'") {
      // Copy the literal (with '' escapes) verbatim.
      let literal = char;
      index += 1;
      while (index < sql.length) {
        const literalChar = sql[index] as string;
        literal += literalChar;
        index += 1;
        if (literalChar === "'") {
          if (sql[index] === "'") {
            literal += "'";
            index += 1;
            continue;
          }
          break;
        }
      }
      current += literal;
      continue;
    }

    if (char === '$') {
      const dollarTag = /^\$[A-Za-z_]*\$/.exec(sql.slice(index));
      if (dollarTag) {
        const tag = dollarTag[0];
        const blockEnd = sql.indexOf(tag, index + tag.length);
        const end = blockEnd === -1 ? sql.length : blockEnd + tag.length;
        current += sql.slice(index, end);
        index = end;
        continue;
      }
    }

    if (char === ';') {
      statements.push(current);
      current = '';
      index += 1;
      continue;
    }

    current += char;
    index += 1;
  }

  statements.push(current);

  return statements
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** Read every `*.sql` file in `directory`, sorted by name so the order is deterministic. */
export async function loadMigrations(directory: string): Promise<MigrationFile[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right));

  return Promise.all(
    files.map(async (id) => ({ id, sql: await readFile(join(directory, id), 'utf8') })),
  );
}

/**
 * Locate this service's `migrations/` directory.
 *
 * The module lives at `src/db/` (typecheck), `dist/db/` (build) or `dist-test/src/db/`
 * (compiled tests), so the directory is found by walking up from this file until a sibling
 * `migrations` folder appears — no per-layout hardcoding, no cwd dependency.
 */
export function defaultMigrationsDirectory(startDir: string = dirname(fileURLToPath(import.meta.url))): string {
  let current = resolve(startDir);

  for (let depth = 0; depth < 6; depth += 1) {
    const candidate = join(current, 'migrations');
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  throw new Error(`Cannot locate a migrations/ directory above ${resolve(startDir)}`);
}

async function appliedMigrationIds(db: Queryable): Promise<Set<string>> {
  const result = await db.query<{ id: string }>('SELECT id FROM schema_migrations');
  return new Set(result.rows.map((row) => row.id));
}

/**
 * Apply pending migrations, in file order, inside one transaction per file.
 *
 * Idempotent: already-applied files are skipped by primary key, and every file additionally uses
 * `CREATE ... IF NOT EXISTS`, so replaying the whole directory is safe. A single row per file is
 * written to `schema_migrations` in the same transaction as the DDL, so a crash mid-file leaves no
 * bookkeeping behind.
 */
export async function runMigrations(
  db: Database,
  migrations: readonly MigrationFile[],
  options: RunMigrationsOptions = {},
): Promise<MigrationResult> {
  const advisoryLock = options.advisoryLock ?? true;
  const lockKey = options.lockKey ?? MIGRATION_LOCK_KEY;

  await db.query(BOOKKEEPING_DDL);

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const migration of migrations) {
    const alreadyApplied = (await appliedMigrationIds(db)).has(migration.id);
    if (alreadyApplied) {
      skipped.push(migration.id);
      continue;
    }

    const statements = splitSqlStatements(migration.sql);

    await db.withTransaction(async (tx) => {
      if (advisoryLock) {
        await tx.query('SELECT pg_advisory_xact_lock($1)', [lockKey]);
      }

      // Re-check inside the lock: another replica may have applied it while we waited.
      if ((await appliedMigrationIds(tx)).has(migration.id)) {
        skipped.push(migration.id);
        return;
      }

      for (const statement of statements) {
        await tx.query(statement);
      }

      await tx.query(
        'INSERT INTO schema_migrations (id) VALUES ($1) ON CONFLICT (id) DO NOTHING',
        [migration.id],
      );
    });

    if (!skipped.includes(migration.id)) {
      applied.push(migration.id);
      options.onApplied?.(migration.id);
    }
  }

  return { applied, skipped };
}
