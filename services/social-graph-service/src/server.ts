import { ConfigError } from '@social/common';
import { registerGracefulShutdown } from '@social/service-kit';

import { buildGraphApp } from './app.js';
import { loadGraphServiceConfig } from './config.js';

/**
 * Entrypoint of social-graph-service (:3002).
 *
 * Boot order: validate env → connect graph_db → run pending migrations → listen → trap signals.
 * A configuration error prints only the offending field paths (never the values) and exits 78.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadGraphServiceConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`social-graph-service: invalid configuration — ${error.message}`);
      process.exit(78);
    }
    throw error;
  }

  const { server, shutdown, app } = await buildGraphApp({ config });

  registerGracefulShutdown(
    { close: shutdown },
    { timeoutMs: config.SHUTDOWN_TIMEOUT_MS, logger: server.logger },
  );

  const url = await server.listen();
  // Safe startup log: the Redis URL is reduced to its host so credentials can never be printed.
  app.log.info(
    {
      url,
      port: config.PORT,
      database: 'graph_db',
      redisHost: new URL(config.REDIS_URL).host,
      authServiceUrl: config.AUTH_SERVICE_URL,
      followStatsCacheTtlSeconds: config.GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS,
      outboxRelayEnabled: config.OUTBOX_RELAY_ENABLED,
    },
    'social-graph-service listening',
  );
}

main().catch((error: unknown) => {
  console.error('social-graph-service: fatal startup error', error);
  process.exit(1);
});
