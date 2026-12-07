import {
  REQUEST_ID_HEADER,
  createRequestLogger,
  resolveRequestId,
  type AppLogger,
} from '@social/common';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * Request-id contract shared by every service.
 *
 * - a client may send `x-request-id`; it is accepted only when it matches
 *   `@social/common`'s `REQUEST_ID_PATTERN` (`[A-Za-z0-9._-]{1,128}`),
 * - otherwise a fresh UUID is generated (never trust the raw header, it ends up in logs),
 * - the value is echoed back through the `x-request-id` response header,
 * - every log line produced for the request carries `requestId` (Fastify's `logController`
 *   `requestIdLogLabel`), and `ErrorEnvelope.error.requestId` uses the same value.
 */
declare module 'fastify' {
  interface FastifyRequest {
    requestId: string;
  }
}

export interface RequestIdPluginOptions {
  /** Custom generator, mainly so tests can assert a deterministic id. */
  generator?: () => string;
  /** Response header name — defaults to `x-request-id`. */
  headerName?: string;
}

export const REQUEST_ID_LOG_LABEL = 'requestId';

/**
 * Resolve the id for an incoming request. Exported so the Fastify `genReqId` hook and the unit
 * tests share exactly one implementation.
 */
export function resolveIncomingRequestId(
  headers: Record<string, string | string[] | undefined> | undefined,
  generator?: () => string,
): string {
  return resolveRequestId(headers, generator);
}

/**
 * Register the request-id lifecycle on a Fastify instance.
 *
 * Must be called before any route is added so the `onRequest` hook runs for every route.
 */
export function registerRequestId(app: FastifyInstance, options: RequestIdPluginOptions = {}): void {
  const headerName = options.headerName ?? REQUEST_ID_HEADER;

  app.decorateRequest('requestId', '');

  app.addHook('onRequest', async (request, reply) => {
    // `request.id` is produced by Fastify's `genReqId` (see `createServer`), which already ran the
    // same validation/generation logic — reuse it so both values can never diverge.
    request.requestId = String(request.id);
    reply.header(headerName, request.requestId);
  });
}

/** Child logger bound to a request id (used by workers/jobs that have no Fastify request). */
export function createScopedLogger(logger: AppLogger, requestId: string): AppLogger {
  return createRequestLogger(logger, requestId);
}

/** Header value as Fastify exposes it (readonly array in some typings). */
export function readRequestIdHeader(request: FastifyRequest): string | undefined {
  const value = request.headers[REQUEST_ID_HEADER];
  if (typeof value === 'string') {
    return value;
  }
  return Array.isArray(value) ? value[0] : undefined;
}
