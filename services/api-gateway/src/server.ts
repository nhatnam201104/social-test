import { ConfigError } from '@social/common';
import { registerGracefulShutdown } from '@social/service-kit';

import { buildGatewayApp } from './app.js';
import { loadGatewayConfig } from './config.js';

/**
 * Entrypoint of api-gateway (:3000).
 *
 * Boot order: validate env → wire Redis & upstream proxy → trap shutdown signals → listen.
 * Invalid config prints field paths only (never raw values) and exits 78.
 */
async function main(): Promise<void> {
  let config;
  try {
    config = loadGatewayConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      console.error(`api-gateway: invalid configuration — ${error.message}`);
      process.exit(78);
    }
    throw error;
  }

  const { server, shutdown, app } = await buildGatewayApp({ config });

  registerGracefulShutdown(
    { close: shutdown },
    { timeoutMs: config.SHUTDOWN_TIMEOUT_MS, logger: server.logger },
  );

  const url = await server.listen();
  // Safe startup log: never prints secrets or raw Redis URL (which could contain credentials).
  const redisHost = new URL(config.REDIS_URL).host;
  app.log.info(
    {
      url,
      port: config.PORT,
      authServiceUrl: config.AUTH_SERVICE_URL,
      redisHost,
      rateLimitMax: config.RATE_LIMIT_MAX,
      rateLimitWindowMs: config.RATE_LIMIT_WINDOW_MS,
      rateLimitFailureMode: config.RATE_LIMIT_FAILURE_MODE,
    },
    'api-gateway listening',
  );
}

main().catch((error: unknown) => {
  console.error('api-gateway: fatal startup error', error);
  process.exit(1);
});
