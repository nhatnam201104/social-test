import { ConfigError } from '@social/common';

import { loadAuthServiceConfig } from '../config.js';
import { defaultMigrationsDirectory, loadMigrations, runMigrations } from './migrate.js';
import { createPgDatabase } from './pool.js';

/**
 * `npm run db:migrate` — apply pending `migrations/*.sql` against auth_db.
 *
 * Uses a transaction-scoped advisory lock, so two replicas booting at the same time migrate
 * safely. Intended for CI/deploy; local dev can rely on the boot-time run instead.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadAuthServiceConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`auth-user-service migrate: invalid configuration — ${error.message}`);
      process.exit(78);
    }
    throw error;
  }

  const db = createPgDatabase({
    connectionString: config.DATABASE_URL,
    maxPoolSize: 1,
    connectionTimeoutMs: config.DATABASE_CONNECTION_TIMEOUT_MS,
  });

  try {
    const directory = defaultMigrationsDirectory();
    const migrations = await loadMigrations(directory);
    const result = await runMigrations(db, migrations, {
      onApplied: (id) => console.log(`applied ${id}`),
    });

    console.log(
      `auth-user-service migrate: ${result.applied.length} applied, ${result.skipped.length} already up to date`,
    );
  } finally {
    await db.close();
  }
}

main().catch((error: unknown) => {
  console.error('auth-user-service migrate: failed', error);
  process.exit(1);
});
