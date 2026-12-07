import {
  AppError,
  ErrorCode,
  formatErrorResponse,
  type ErrorDetail,
  type ErrorEnvelope,
} from '@social/common';
import type { FastifyError, FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

/**
 * A client-facing error response. `requestId` is always present, `stack` never is, and internal
 * error details (SQL, driver messages, secrets) are never copied into the envelope.
 */
export interface NormalizedError {
  statusCode: number;
  body: ErrorEnvelope;
  /** `false` for 5xx: the toolkit logs those with the full error and a stack trace. */
  expected: boolean;
}

/** Generic replacement messages for framework errors so no driver/internal text leaks out. */
const FRAMEWORK_ERROR_MESSAGES: Record<number, string> = {
  400: 'Malformed request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Resource not found',
  405: 'Method not allowed',
  406: 'Not acceptable',
  408: 'Request timeout',
  413: 'Request body is too large',
  415: 'Unsupported media type',
  429: 'Too many requests',
};

function frameworkErrorCode(statusCode: number): ErrorEnvelope['error']['code'] {
  switch (statusCode) {
    case 400:
      return ErrorCode.BAD_REQUEST;
    case 401:
      return ErrorCode.UNAUTHORIZED;
    case 403:
      return ErrorCode.FORBIDDEN;
    case 404:
      return ErrorCode.NOT_FOUND;
    case 409:
      return ErrorCode.CONFLICT;
    case 429:
      return ErrorCode.RATE_LIMITED;
    case 503:
      return ErrorCode.SERVICE_UNAVAILABLE;
    default:
      return statusCode >= 400 && statusCode < 500
        ? ErrorCode.BAD_REQUEST
        : ErrorCode.INTERNAL_ERROR;
  }
}

/** Fastify errors always carry a numeric `statusCode`; anything else is treated as unexpected. */
function readFastifyStatusCode(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) {
    return undefined;
  }
  const candidate = (err as FastifyError).statusCode;
  return typeof candidate === 'number' && Number.isInteger(candidate) && candidate >= 400 && candidate < 600
    ? candidate
    : undefined;
}

/**
 * Map any thrown value onto the standard `ErrorEnvelope`.
 *
 * Order of precedence:
 * 1. `AppError` (already an operational, client-safe error),
 * 2. `ZodError` v4 (request validation → 400 with per-field details),
 * 3. Fastify/payload errors carrying a 4xx `statusCode` → generic message, code from the status,
 * 4. everything else → 500 `INTERNAL_ERROR` with a fixed message (never the original one).
 */
export function normalizeError(err: unknown, requestId: string): NormalizedError {
  if (err instanceof AppError) {
    const formatted = formatErrorResponse(err, requestId);
    return { ...formatted, expected: err.statusCode < 500 };
  }

  if (err instanceof ZodError) {
    const details: ErrorDetail[] = err.issues.map((issue) => ({
      ...(issue.path.length > 0 ? { field: issue.path.map(String).join('.') } : {}),
      message: issue.message,
    }));
    return {
      statusCode: 400,
      body: {
        error: {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Request validation failed',
          details,
          requestId,
        },
      },
      expected: true,
    };
  }

  const statusCode = readFastifyStatusCode(err);
  if (statusCode !== undefined && statusCode < 500) {
    return {
      statusCode,
      body: {
        error: {
          code: frameworkErrorCode(statusCode),
          message: FRAMEWORK_ERROR_MESSAGES[statusCode] ?? 'Request could not be processed',
          requestId,
        },
      },
      expected: true,
    };
  }

  // Unexpected: the original message/stack stays in the server log only.
  return { ...formatErrorResponse(err, requestId), expected: false };
}

/**
 * Install the standard error + not-found handlers.
 *
 * 5xx responses are logged at `error` with the full error object (whose sensitive fields are
 * redacted by the shared pino configuration); 4xx responses are logged at `warn` without the
 * request payload so credentials never reach the log stream.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, request, reply) => {
    const requestId = request.requestId || String(request.id);
    const normalized = normalizeError(err, requestId);

    if (normalized.expected) {
      request.log.warn(
        {
          err: { name: (err as Error)?.name, message: (err as Error)?.message },
          statusCode: normalized.statusCode,
          errorCode: normalized.body.error.code,
        },
        'request failed with a client error',
      );
    } else {
      request.log.error({ err, statusCode: normalized.statusCode }, 'request failed unexpectedly');
    }

    // `void err` keeps the raw payload out of the response: only the envelope is serialized.
    reply.code(normalized.statusCode).send(normalized.body);
  });

  app.setNotFoundHandler((request, reply) => {
    const requestId = request.requestId || String(request.id);
    reply.code(404).send({
      error: {
        code: ErrorCode.NOT_FOUND,
        message: `Route ${request.method} ${request.url} not found`,
        requestId,
      },
    } satisfies ErrorEnvelope);
  });
}
