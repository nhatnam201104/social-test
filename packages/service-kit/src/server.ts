import {
  createLogger,
  type AppLogger,
  type CreateLoggerOptions,
  type HealthCheckFn,
  type LogLevel,
} from '@social/common';
import fastify, {
  LogController,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';

import { registerErrorHandler } from './error-handler.js';
import { registerHealthRoutes } from './health-routes.js';
import { registerOpenApiRoute, OpenApiRegistry, type OpenApiInfoOptions } from './openapi.js';
import {
  REQUEST_ID_LOG_LABEL,
  registerRequestId,
  resolveIncomingRequestId,
} from './request-id.js';

/** 16 KiB is plenty for JSON auth/profile payloads and keeps request bodies well bounded. */
export const DEFAULT_BODY_LIMIT_BYTES = 16 * 1024;

export interface CreateServerOptions {
  serviceName: string;
  port: number;
  host?: string;
  logLevel?: LogLevel;
  /** Injected logger destination (tests capture JSON lines here). */
  loggerDestination?: CreateLoggerOptions['destination'];
  logger?: AppLogger;
  bodyLimit?: number;
  readinessChecks?: Record<string, HealthCheckFn>;
  readinessTimeoutMs?: number;
  openapi?: OpenApiInfoOptions;
  /** Extra Fastify options merged last — tests use this, services must not need it. */
  fastifyOptions?: FastifyServerOptions;
}

export interface ServiceServer {
  app: FastifyInstance;
  logger: AppLogger;
  openapi: OpenApiRegistry;
  /** Start listening; resolves with the bound URL. */
  listen: () => Promise<string>;
  /** Close the HTTP server and flush logs; safe to call twice. */
  close: () => Promise<void>;
}

/**
 * Build the shared Fastify 5 app: redacting pino logger, request-id lifecycle, standard error
 * envelope, `/health`, `/ready` and `/openapi.json`. Pair it with `registerGracefulShutdown()` so
 * termination signals drain the server instead of dropping requests.
 *
 * Route modules are registered by the caller after this factory returns.
 */
export function createServer(options: CreateServerOptions): ServiceServer {
  const logger =
    options.logger ??
    createLogger({
      service: options.serviceName,
      level: options.logLevel ?? 'info',
      ...(options.loggerDestination ? { destination: options.loggerDestination } : {}),
    });

  const app = fastify({
    loggerInstance: logger,
    // Validation + generation both live in `@social/common` (`resolveRequestId`) so the accepted
    // character set cannot drift between the toolkit and the services.
    requestIdHeader: false,
    genReqId: (request) =>
      resolveIncomingRequestId(
        request.headers as Record<string, string | string[] | undefined>,
      ),
    logController: new LogController({
      requestIdLogLabel: REQUEST_ID_LOG_LABEL,
      // Fastify's built-in request logging would emit a second "request completed" line per request
      // (with its own `req`/`res` serialisers). The toolkit owns the request log instead, so each
      // request produces exactly one line with the fields the services actually rely on.
      disableRequestLogging: true,
    }),
    bodyLimit: options.bodyLimit ?? DEFAULT_BODY_LIMIT_BYTES,
    trustProxy: false,
    ...options.fastifyOptions,
  });

  registerRequestId(app);

  // One request log line on completion, with method/url/status and response time. Bodies are never
  // logged; sensitive headers are redacted by the shared pino `redact` configuration.
  app.addHook('onResponse', async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        url: request.url,
        statusCode: reply.statusCode,
        responseTimeMs: Math.round(reply.elapsedTime * 1000) / 1000,
      },
      'request completed',
    );
  });

  const openapi = new OpenApiRegistry(
    options.openapi ?? {
      title: `${options.serviceName} API`,
      version: '1.0.0',
      description: `OpenAPI 3.1 document generated from the Zod schemas of ${options.serviceName}.`,
    },
  );

  registerHealthRoutes(app, {
    serviceName: options.serviceName,
    ...(options.readinessChecks ? { readinessChecks: options.readinessChecks } : {}),
    ...(options.readinessTimeoutMs !== undefined ? { readinessTimeoutMs: options.readinessTimeoutMs } : {}),
  });
  registerOpenApiRoute(app, { registry: openapi });
  registerErrorHandler(app);

  let closed = false;

  return {
    app,
    logger,
    openapi,
    listen: async () => {
      await app.listen({ port: options.port, host: options.host ?? '0.0.0.0' });
      return app.listeningOrigin;
    },
    close: async () => {
      if (closed) {
        return;
      }
      closed = true;
      await app.close();
    },
  };
}

export interface GracefulShutdownHandlers {
  /** Signal names to trap; defaults to SIGINT + SIGTERM. */
  signals?: NodeJS.Signals[];
  /** Hard deadline before `process.exit(1)` (defaults to 10s). */
  timeoutMs?: number;
  logger?: AppLogger;
  /** Injected for tests. */
  exit?: (code: number) => void;
}

/**
 * Close the server on the first termination signal, then exit.
 *
 * A second signal — or the timeout — exits immediately with `1` so an orchestrator never waits on
 * a stuck drain. Both `close()` and the timeout are idempotent, so double-signalling is safe.
 */
export function registerGracefulShutdown(
  server: Pick<ServiceServer, 'close'>,
  handlers: GracefulShutdownHandlers = {},
): () => void {
  const signals = handlers.signals ?? (['SIGINT', 'SIGTERM'] satisfies NodeJS.Signals[]);
  const timeoutMs = handlers.timeoutMs ?? 10_000;
  const exit = handlers.exit ?? ((code: number) => process.exit(code));
  const logger = handlers.logger;

  let shuttingDown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const cleanup = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    for (const signal of signals) {
      process.removeListener(signal, onSignal);
    }
  };

  const onSignal = (signal: NodeJS.Signals): void => {
    if (shuttingDown) {
      logger?.warn({ signal }, 'second termination signal received — exiting immediately');
      cleanup();
      exit(1);
      return;
    }
    shuttingDown = true;
    logger?.info({ signal, timeoutMs }, 'graceful shutdown started');

    timer = setTimeout(() => {
      logger?.error({ signal, timeoutMs }, 'graceful shutdown timed out — forcing exit');
      cleanup();
      exit(1);
    }, timeoutMs);
    timer.unref?.();

    void server
      .close()
      .then(() => {
        logger?.info({ signal }, 'graceful shutdown complete');
        cleanup();
        exit(0);
      })
      .catch((error: unknown) => {
        logger?.error({ signal, err: error }, 'graceful shutdown failed');
        cleanup();
        exit(1);
      });
  };

  for (const signal of signals) {
    process.on(signal, onSignal);
  }

  return cleanup;
}

