import { ConfigError } from '@social/common';
import { registerGracefulShutdown } from '@social/service-kit';

import { buildApp } from './app.js';
import { loadAuthServiceConfig } from './config.js';

/**
 * Entrypoint of auth-user-service (:3001).
 *
 * Boot order: validate env → connect auth_db → run pending migrations → listen → trap signals.
 * A configuration error prints only the offending field paths (never the values) and exits 78.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadAuthServiceConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`auth-user-service: invalid configuration — ${error.message}`);
      process.exit(78);
    }
    throw error;
  }

  const { server, shutdown, app } = await buildApp({ config });

  registerGracefulShutdown(
    { close: shutdown },
    { timeoutMs: config.SHUTDOWN_TIMEOUT_MS, logger: server.logger },
  );

  const url = await server.listen();
  app.log.info(
    {
      url,
      port: config.PORT,
      database: 'auth_db',
      accessTokenTtlSeconds: config.JWT_ACCESS_TTL_SECONDS,
      refreshTokenTtlSeconds: config.JWT_REFRESH_TTL_SECONDS,
    },
    'auth-user-service listening',
  );
}

main().catch((error: unknown) => {
  console.error('auth-user-service: fatal startup error', error);
  process.exit(1);
});
