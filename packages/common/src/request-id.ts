import { randomUUID } from 'node:crypto';

import type { AppLogger } from './logger.js';

export const REQUEST_ID_HEADER = 'x-request-id';

export const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export type IncomingHeaders = Record<string, string | readonly string[] | undefined>;

export function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value);
}

function extractRequestIdHeader(headers?: IncomingHeaders): string | undefined {
  if (!headers) {
    return undefined;
  }

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== REQUEST_ID_HEADER) {
      continue;
    }

    if (typeof value === 'string') {
      return value;
    }

    if (Array.isArray(value)) {
      const first: unknown = value[0];
      return typeof first === 'string' ? first : undefined;
    }
  }

  return undefined;
}

export function resolveRequestId(
  headers?: IncomingHeaders,
  generator?: () => string,
): string {
  const raw = extractRequestIdHeader(headers);
  const candidate = raw?.trim();
  if (isValidRequestId(candidate)) {
    return candidate;
  }

  return generator ? generator() : randomUUID();
}

export function createRequestLogger(logger: AppLogger, requestId: string): AppLogger {
  return logger.child({ requestId });
}
