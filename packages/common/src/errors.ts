import { ZodError } from 'zod';

export const ErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;

export type ErrorCodeType = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface ErrorDetail {
  field?: string;
  message: string;
}

export interface ErrorEnvelope {
  error: {
    code: ErrorCodeType;
    message: string;
    details?: ErrorDetail[];
    requestId?: string;
  };
}

export class AppError extends Error {
  public readonly code: ErrorCodeType;
  public readonly statusCode: number;
  public readonly details?: ErrorDetail[];
  public readonly isOperational: boolean;

  constructor(params: {
    code: ErrorCodeType;
    statusCode: number;
    message: string;
    details?: ErrorDetail[];
    isOperational?: boolean;
    cause?: unknown;
  }) {
    super(params.message, params.cause !== undefined ? { cause: params.cause } : undefined);
    this.name = 'AppError';
    this.code = params.code;
    this.statusCode = params.statusCode;
    this.details = params.details;
    this.isOperational = params.isOperational ?? true;
  }
}

export const badRequest = (message: string, details?: ErrorDetail[]): AppError =>
  new AppError({ code: ErrorCode.BAD_REQUEST, statusCode: 400, message, details });

export const validationError = (message: string, details?: ErrorDetail[]): AppError =>
  new AppError({ code: ErrorCode.VALIDATION_ERROR, statusCode: 400, message, details });

export const unauthorized = (message = 'Unauthorized'): AppError =>
  new AppError({ code: ErrorCode.UNAUTHORIZED, statusCode: 401, message });

export const forbidden = (message = 'Forbidden'): AppError =>
  new AppError({ code: ErrorCode.FORBIDDEN, statusCode: 403, message });

export const notFound = (message = 'Resource not found'): AppError =>
  new AppError({ code: ErrorCode.NOT_FOUND, statusCode: 404, message });

export const conflict = (message: string): AppError =>
  new AppError({ code: ErrorCode.CONFLICT, statusCode: 409, message });

export const rateLimited = (message = 'Too many requests'): AppError =>
  new AppError({ code: ErrorCode.RATE_LIMITED, statusCode: 429, message });

export const serviceUnavailable = (message = 'Service temporarily unavailable'): AppError =>
  new AppError({ code: ErrorCode.SERVICE_UNAVAILABLE, statusCode: 503, message });

/**
 * Render a Zod issue path as a dot-separated string.
 *
 * Zod v4 widened `issue.path` from `(string | number)[]` to `PropertyKey[]`, so a segment may now be
 * a `symbol`. Calling `Array.prototype.join` directly on such a path throws
 * `TypeError: Cannot convert a Symbol value to a string`, which would turn a 400 validation response
 * into a 500. Converting every segment with `String()` keeps the existing contract for the
 * `ErrorDetail.field` shape (`['tags', 1]` still renders as `tags.1`) while never throwing.
 */
export function formatIssuePath(path: readonly PropertyKey[]): string {
  return path.map((segment) => String(segment)).join('.');
}

export function formatErrorResponse(
  err: unknown,
  requestId?: string,
): { statusCode: number; body: ErrorEnvelope } {
  if (err instanceof AppError) {
    return {
      statusCode: err.statusCode,
      body: {
        error: {
          code: err.code,
          message: err.message,
          ...(err.details && err.details.length > 0 ? { details: err.details } : {}),
          ...(requestId ? { requestId } : {}),
        },
      },
    };
  }

  if (err instanceof ZodError) {
    const details: ErrorDetail[] = err.issues.map((issue) => ({
      ...(issue.path.length > 0 ? { field: formatIssuePath(issue.path) } : {}),
      message: issue.message,
    }));
    return {
      statusCode: 400,
      body: {
        error: {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Request validation failed',
          details,
          ...(requestId ? { requestId } : {}),
        },
      },
    };
  }

  return {
    statusCode: 500,
    body: {
      error: {
        code: ErrorCode.INTERNAL_ERROR,
        message: 'Internal server error',
        ...(requestId ? { requestId } : {}),
      },
    },
  };
}
