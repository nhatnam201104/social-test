import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { newDb } from 'pg-mem';

import {
  defaultMigrationsDirectory,
  loadMigrations,
  runMigrations,
  splitSqlStatements,
} from '../src/db/migrate.js';
import type { Database } from '../src/db/pool.js';
import { createMigratedTestDatabase, createTestDatabase } from './support/database.js';

/**
 * Locate the repository root by walking up until `docs/contracts` is found.
 *
 * The module lives at `specs/` (typecheck), `dist-test/specs/` (compiled tests) or a nested output
 * directory, so a fixed `../..` depth would break as soon as the build layout changes.
 */
function findRepoRoot(startDir: string): string {
  let current = resolve(startDir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'docs', 'contracts', 'sql', 'graph_db.sql'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  throw new Error(`Cannot locate the repository root above ${resolve(startDir)}`);
}

const REPO_ROOT = findRepoRoot(dirname(fileURLToPath(import.meta.url)));

describe('social-graph-service migrations (graph_db)', () => {
  it('ships an idempotent 001 migration matching docs/contracts/sql/graph_db.sql', async () => {
    const migrations = await loadMigrations(defaultMigrationsDirectory());
    assert.equal(migrations.length, 1);
    assert.equal(migrations[0]?.id, '001_init_graph_schema.sql');

    const sql = migrations[0]?.sql ?? '';

    // Every table the contract requires, each created idempotently.
    for (const table of ['schema_migrations', 'follows', 'outbox_events', 'processed_events']) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`, 'i'));
    }
    for (const index of [
      'follows_followee_created_idx',
      'follows_follower_created_idx',
      'outbox_events_unpublished_idx',
      'processed_events_processed_at_idx',
    ]) {
      assert.match(sql, new RegExp(`CREATE INDEX IF NOT EXISTS ${index}`, 'i'));
    }

    // The invariants the idempotency guarantee rests on.
    assert.match(sql, /PRIMARY KEY \(follower_id, followee_id\)/i);
    assert.match(sql, /CHECK \(follower_id <> followee_id\)/i);
    assert.match(sql, /CHECK \(event_version = 1\)/i);
    assert.match(sql, /CHECK \(event_type IN \('user\.followed', 'user\.unfollowed'\)\)/i);

    // No drops, no data mutation: replaying the file must never destroy an edge or an event.
    const statementsOnly = splitSqlStatements(sql).join('\n');
    assert.equal(/\bDROP\b/i.test(statementsOnly), false, 'no DROP statements');
    assert.equal(/\bDELETE\s+FROM\b/i.test(statementsOnly), false, 'no DELETE statements');
    assert.equal(/\bTRUNCATE\b/i.test(statementsOnly), false, 'no TRUNCATE statements');

    // No foreign key into another service's database (Database-per-Service, ADR-0001).
    assert.equal(/REFERENCES\s+(users|auth_db\.|post_db\.|interact_db\.)/i.test(statementsOnly), false);

    // Deliberately avoided constructs (see the migration header).
    assert.equal(/\bDO\s+\$/i.test(statementsOnly), false, 'no DO $$ blocks');
    assert.equal(/CREATE\s+TRIGGER/i.test(statementsOnly), false, 'no triggers');
    assert.equal(/CREATE\s+EXTENSION/i.test(statementsOnly), false, 'no extensions');
  });

  it('stays structurally aligned with the reference DDL docs/contracts/sql/graph_db.sql', async () => {
    const reference = await readFile(resolve(REPO_ROOT, 'docs/contracts/sql/graph_db.sql'), 'utf8');
    const [migration] = await loadMigrations(defaultMigrationsDirectory());

    const normalize = (source: string): string =>
      source
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('--'))
        .join(' ')
        // Column alignment is cosmetic: compare the statement, not the padding.
        .replace(/\s+/g, ' ')
        .replace(/\s*;\s*$/, '')
        .trim();

    const migrationStatements = splitSqlStatements(migration?.sql ?? '').map(normalize);
    const referenceStatements = splitSqlStatements(reference).map(normalize);

    for (const statement of referenceStatements) {
      assert.ok(
        migrationStatements.includes(statement),
        `migration is missing the reference statement:\n${statement}`,
      );
    }

    // The migration adds only the runner's own bookkeeping table on top of the reference DDL.
    const extra = migrationStatements.filter((statement) => !referenceStatements.includes(statement));
    assert.equal(extra.length, 1, `unexpected extra statements: ${extra.join(' | ')}`);
    assert.match(extra[0] ?? '', /CREATE TABLE IF NOT EXISTS schema_migrations/i);
  });

  it('applies the migration to an empty database and records it', async () => {
    const db = createTestDatabase();
    const migrations = await loadMigrations(defaultMigrationsDirectory());

    const first = await runMigrations(db, migrations, { advisoryLock: false });
    assert.deepEqual(first.applied, ['001_init_graph_schema.sql']);
    assert.deepEqual(first.skipped, []);
    assert.equal(await db.countRows('schema_migrations'), 1);

    const names = await db.tableNames();
    for (const table of ['follows', 'outbox_events', 'processed_events', 'schema_migrations']) {
      assert.ok(names.includes(table), `expected table ${table} in ${names.join(', ')}`);
    }

    await db.close();
  });

  it('is idempotent: replaying the whole migration set is a no-op', async () => {
    const { db, migrations } = await createMigratedTestDatabase();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await runMigrations(db, migrations, { advisoryLock: false });
      assert.deepEqual(result.applied, []);
      assert.deepEqual(result.skipped, ['001_init_graph_schema.sql']);
    }

    // Even the raw SQL replays safely (every statement is CREATE ... IF NOT EXISTS).
    for (const statement of splitSqlStatements(migrations[0]?.sql ?? '')) {
      await db.query(statement);
    }
    assert.equal(await db.countRows('schema_migrations'), 1);

    await db.close();
  });

  it('enforces the follows invariants: composite PK, no self-follow, no cross-DB FK', async () => {
    const { db } = await createMigratedTestDatabase();

    const alice = '11111111-1111-4111-8111-111111111111';
    const bob = '22222222-2222-4222-8222-222222222222';

    await db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [alice, bob]);

    // Replaying the same edge violates the composite primary key — this is what makes the
    // `ON CONFLICT DO NOTHING` idempotency guarantee possible.
    await assert.rejects(
      async () => db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [alice, bob]),
      (error: unknown) => (error as { code?: string }).code === '23505',
    );

    // Self-follow is rejected by the CHECK constraint even if the service layer were bypassed.
    await assert.rejects(
      async () => db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $1)', [alice]),
      /check constraint|violates/i,
    );

    // The reverse edge is a different relationship and must be allowed.
    await db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [bob, alice]);
    assert.equal(await db.countRows('follows'), 2);

    await db.close();
  });

  it('restricts outbox_events to the two graph events with version 1', async () => {
    const { db } = await createMigratedTestDatabase();
    const insertSql = `INSERT INTO outbox_events
        (event_id, event_type, event_version, aggregate_id, request_id, producer, payload, occurred_at)
      VALUES ($1, $2, $3, $4, $5, 'social-graph-service', $6, now())`;

    await assert.rejects(
      async () =>
        db.query(insertSql, [
          '40000000-0000-4000-8000-000000000001',
          'post.created',
          1,
          '22222222-2222-4222-8222-222222222222',
          'req-1',
          JSON.stringify({}),
        ]),
      /check constraint|violates/i,
    );

    await assert.rejects(
      async () =>
        db.query(insertSql, [
          '40000000-0000-4000-8000-000000000002',
          'user.followed',
          2,
          '22222222-2222-4222-8222-222222222222',
          'req-2',
          JSON.stringify({}),
        ]),
      /check constraint|violates/i,
    );

    await db.query(insertSql, [
      '40000000-0000-4000-8000-000000000003',
      'user.followed',
      1,
      '22222222-2222-4222-8222-222222222222',
      'req-3',
      JSON.stringify({ followId: '40000000-0000-4000-8000-000000000004' }),
    ]);
    assert.equal(await db.countRows('outbox_events'), 1);

    await db.close();
  });

  it('splits SQL statements without breaking literals or comments', () => {
    const sql = [
      '-- a comment with a ; semicolon',
      "CREATE TABLE IF NOT EXISTS demo (id text primary key, note text DEFAULT 'a;b', other text DEFAULT 'it''s');",
      'CREATE INDEX IF NOT EXISTS demo_note_idx ON demo (note);',
      '',
    ].join('\n');

    const statements = splitSqlStatements(sql);
    assert.equal(statements.length, 2);
    assert.match(statements[0] ?? '', /^CREATE TABLE/);
    assert.match(statements[1] ?? '', /^CREATE INDEX/);
    assert.equal(statements.some((statement) => statement.startsWith('--')), false);
  });

  it('uses a migration advisory-lock key distinct from auth-user-service', async () => {
    const graphMigrations = await import('../src/db/migrate.js');
    const pgMem = newDb({ noAstCoverageCheck: true });
    assert.ok(pgMem);
    // 0x47525048 = "GRPH"; auth-user-service uses 0x41555448 = "AUTH". Sharing a key would make two
    // services serialize against each other on the same cluster.
    assert.equal(graphMigrations.MIGRATION_LOCK_KEY, 0x47525048);
    assert.notEqual(graphMigrations.MIGRATION_LOCK_KEY, 0x41555448);
  });

  it('honours RUN_MIGRATIONS_ON_BOOT when building the app (default: migrate on boot)', async () => {
    const { buildGraphApp } = await import('../src/app.js');
    const { InMemoryCacheStore } = await import('../src/cache/follow-stats-cache.js');
    const { InMemoryStreamPublisher } = await import('../src/events/stream-publisher.js');
    const { createStubDirectory } = await import('./support/app.js');
    const { testConfig } = await import('./support/support-config.js');
    const { Writable } = await import('node:stream');
    const migrationsDirectory = defaultMigrationsDirectory();
    const directory = createStubDirectory();

    // Default (`RUN_MIGRATIONS_ON_BOOT` absent ⇒ true) boots the schema by itself, which is what
    // `npm run dev:graph` documents.
    const booted = createTestDatabase();
    const enabled = await buildGraphApp({
      config: testConfig({ RUN_MIGRATIONS_ON_BOOT: true }),
      db: booted as unknown as Database,
      cache: new InMemoryCacheStore(),
      publisher: new InMemoryStreamPublisher(),
      userDirectory: directory.client,
      migrationsDirectory,
      startOutboxRelay: false,
      loggerDestination: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    await enabled.app.ready();
    assert.equal(await booted.countRows('schema_migrations'), 1, 'boot must apply the pending migration');
    await enabled.shutdown();
    await booted.close();

    // `false` ⇒ the app must not touch the schema.
    const skipped = createTestDatabase();
    const disabled = await buildGraphApp({
      config: testConfig({ RUN_MIGRATIONS_ON_BOOT: false }),
      db: skipped as unknown as Database,
      cache: new InMemoryCacheStore(),
      publisher: new InMemoryStreamPublisher(),
      userDirectory: directory.client,
      migrationsDirectory,
      startOutboxRelay: false,
      loggerDestination: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    await disabled.app.ready();
    const tables = await skipped.tableNames();
    assert.equal(
      tables.includes('follows'),
      false,
      'RUN_MIGRATIONS_ON_BOOT=false must leave the schema untouched',
    );
    await disabled.shutdown();
    await skipped.close();
  });
});
