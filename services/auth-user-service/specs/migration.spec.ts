import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Writable } from 'node:stream';

import { buildApp } from '../src/app.js';
import type { Database } from '../src/db/pool.js';
import { defaultMigrationsDirectory, loadMigrations, runMigrations, splitSqlStatements } from '../src/db/migrate.js';
import { testConfig } from './support/app.js';
import { createMigratedTestDatabase, createTestDatabase } from './support/database.js';

describe('auth-user-service migrations', () => {
  it('ships an idempotent 001 migration for users and refresh_tokens', async () => {
    const migrations = await loadMigrations(defaultMigrationsDirectory());
    assert.equal(migrations.length, 1);
    assert.equal(migrations[0]?.id, '001_init_auth_schema.sql');

    const sql = migrations[0]?.sql ?? '';
    const statementsOnly = sql
      .split('\n')
      .filter((line) => !line.trim().startsWith('--'))
      .join('\n');

    for (const table of ['schema_migrations', 'users', 'refresh_tokens']) {
      assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${table}`, 'i'));
    }
    for (const index of [
      'users_email_lower_uidx',
      'users_username_lower_uidx',
      'refresh_tokens_token_hash_uidx',
      'refresh_tokens_family_id_idx',
      'refresh_tokens_user_id_idx',
    ]) {
      assert.match(sql, new RegExp(`CREATE (UNIQUE )?INDEX IF NOT EXISTS ${index}`, 'i'));
    }

    // Non-portable constructs are deliberately absent (see the migration header). Comments are
    // stripped first because they explain what was intentionally avoided.
    assert.equal(/\bDO\s+\$/i.test(statementsOnly), false, 'no DO $$ blocks');
    assert.equal(/CREATE\s+TRIGGER/i.test(statementsOnly), false, 'no triggers');
    assert.equal(/CREATE\s+EXTENSION/i.test(statementsOnly), false, 'no extensions');
  });

  it('applies the migration to an empty database and records it', async () => {
    const db = createTestDatabase();
    const migrations = await loadMigrations(defaultMigrationsDirectory());

    const first = await runMigrations(db, migrations, { advisoryLock: false });
    assert.deepEqual(first.applied, ['001_init_auth_schema.sql']);
    assert.deepEqual(first.skipped, []);
    assert.equal(await db.countRows('schema_migrations'), 1);

    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    const names = tables.rows.map((row) => row.table_name);
    for (const table of ['users', 'refresh_tokens', 'schema_migrations']) {
      assert.ok(names.includes(table), `expected table ${table} in ${names.join(', ')}`);
    }

    await db.close();
  });

  it('is idempotent: replaying the whole migration set is a no-op that exits cleanly', async () => {
    const { db, migrations } = await createMigratedTestDatabase();

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const result = await runMigrations(db, migrations, { advisoryLock: false });
      assert.deepEqual(result.applied, []);
      assert.deepEqual(result.skipped, ['001_init_auth_schema.sql']);
    }

    // Even the raw SQL replays safely (every statement is CREATE ... IF NOT EXISTS).
    for (const statement of splitSqlStatements(migrations[0]?.sql ?? '')) {
      await db.query(statement);
    }
    assert.equal(await db.countRows('schema_migrations'), 1);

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

  it('honours RUN_MIGRATIONS_ON_BOOT when building the app (default: migrate on boot)', async () => {
    const migrationsDirectory = defaultMigrationsDirectory();

    // Default (`RUN_MIGRATIONS_ON_BOOT` absent ⇒ true): booting creates the schema by itself, which
    // is what `npm run dev:auth` documents. Before the flag was wired up the app silently skipped
    // this and every request failed with "relation users does not exist".
    const booted = await createTestDatabase();
    const enabled = await buildApp({
      config: testConfig({ RUN_MIGRATIONS_ON_BOOT: true }),
      db: booted as unknown as Database,
      migrationsDirectory,
      loggerDestination: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    await enabled.app.ready();
    assert.equal(await booted.countRows('schema_migrations'), 1, 'boot must apply the pending migration');
    await enabled.app.close();

    // `false` ⇒ the app must not touch the schema.
    const skipped = await createTestDatabase();
    const disabled = await buildApp({
      config: testConfig({ RUN_MIGRATIONS_ON_BOOT: false }),
      db: skipped as unknown as Database,
      migrationsDirectory,
      loggerDestination: new Writable({ write: (_c, _e, cb) => cb() }),
    });
    await disabled.app.ready();
    const tables = await skipped.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'",
    );
    assert.equal(
      tables.rows.some((row) => row.table_name === 'users'),
      false,
      'RUN_MIGRATIONS_ON_BOOT=false must leave the schema untouched',
    );
    await disabled.app.close();

    await booted.close();
    await skipped.close();
  });

  it('enforces the invariants the auth flow depends on', async () => {    const { db } = await createMigratedTestDatabase();

    await db.query(
      `INSERT INTO users (id, email, username, password_hash)
       VALUES ($1, $2, $3, $4)`,
      ['11111111-1111-4111-8111-111111111111', 'alice@example.com', 'alice', 'hash'],
    );

    // email / username uniqueness (case-insensitive indexes are created for real PostgreSQL; the
    // primary key and unique token hash are enforced by pg-mem as well).
    await assert.rejects(
      async () =>
        db.query(`INSERT INTO users (id, email, username, password_hash) VALUES ($1, $2, $3, $4)`, [
          '11111111-1111-4111-8111-111111111111',
          'other@example.com',
          'other',
          'hash',
        ]),
      (error: unknown) => (error as { code?: string }).code === '23505',
    );

    // refresh_tokens.user_id is a foreign key with ON DELETE CASCADE.
    await assert.rejects(
      async () =>
        db.query(
          `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
           VALUES ($1, $2, $3, $4, now())`,
          [
            '22222222-1111-4111-8111-111111111111',
            '99999999-1111-4111-8111-111111111111',
            'hash-1',
            '33333333-1111-4111-8111-111111111111',
          ],
        ),
      /foreign key|violates/i,
    );

    await db.query(
      `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '14 days')`,
      [
        '44444444-1111-4111-8111-111111111111',
        '11111111-1111-4111-8111-111111111111',
        'hash-2',
        '55555555-1111-4111-8111-111111111111',
      ],
    );
    assert.equal(await db.countRows('refresh_tokens'), 1);

    await assert.rejects(
      async () =>
        db.query(
          `INSERT INTO refresh_tokens (id, user_id, token_hash, family_id, expires_at)
           VALUES ($1, $2, $3, $4, now())`,
          [
            '66666666-1111-4111-8111-111111111111',
            '11111111-1111-4111-8111-111111111111',
            'hash-2',
            '77777777-1111-4111-8111-111111111111',
          ],
        ),
      (error: unknown) => (error as { code?: string }).code === '23505',
    );

    await db.close();
  });
});
