import {
  createLivenessPayload,
  runReadinessChecks,
  type HealthCheckFn,
  type HealthPayload,
} from '@social/common';
import type { FastifyInstance } from 'fastify';

export interface HealthRoutesOptions {
  /** Reported back as `payload.service`. */
  serviceName: string;
  /** Named dependency probes (`postgres`, `redis`, …). Empty ⇒ `/ready` only proves liveness. */
  readinessChecks?: Record<string, HealthCheckFn>;
  /** Per-check timeout in milliseconds (default 2000). */
  readinessTimeoutMs?: number;
  /** Disable request logging for the probes (they are high frequency). */
  silent?: boolean;
}

export interface ReadyResponse {
  payload: HealthPayload;
  statusCode: 200 | 503;
}

/**
 * Register the two standard probes:
 *
 * - `GET /health` — liveness only, always `200` while the process can answer,
 * - `GET /ready` — readiness, `200` when every dependency check passes and `503` (with a
 *   per-dependency `checks` map) otherwise.
 */
export function registerHealthRoutes(app: FastifyInstance, options: HealthRoutesOptions): void {
  const readinessChecks = options.readinessChecks ?? {};
  const timeoutMs = options.readinessTimeoutMs ?? 2000;

  app.get('/health', async () => createLivenessPayload(options.serviceName));

  app.get('/ready', async (_request, reply) => {
    const result = await runReadinessChecks(options.serviceName, readinessChecks, timeoutMs);
    return reply.code(result.httpStatus).send(result.payload);
  });
}
