import { z, type ZodError } from 'zod';

import { formatIssuePath, validationError, type ErrorDetail } from './errors.js';

export const DEFAULT_PAGE_LIMIT = 20;
export const MAX_PAGE_LIMIT = 100;

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

export interface CursorPayload {
  createdAt: string;
  id: string;
}

export const cursorPayloadSchema = z.object({
  createdAt: z.string().trim().min(1).pipe(z.iso.datetime({ offset: true })),
  id: z.string().trim().min(1).max(128),
});

export const cursorPaginationQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_LIMIT).default(DEFAULT_PAGE_LIMIT),
  cursor: z.string().trim().min(1).optional(),
});

export type CursorPaginationQuery = z.infer<typeof cursorPaginationQuerySchema>;

export interface PageInfo {
  limit: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface PaginatedResponse<T> {
  data: T[];
  page: PageInfo;
}

function toValidationDetails(error: ZodError, fallbackField?: string): ErrorDetail[] {
  return error.issues.map((issue) => ({
    ...(issue.path.length > 0
      ? { field: formatIssuePath(issue.path) }
      : fallbackField
        ? { field: fallbackField }
        : {}),
    message: issue.message,
  }));
}

export function encodeCursor(payload: CursorPayload): string {
  const parsed = cursorPayloadSchema.safeParse(payload);
  if (!parsed.success) {
    throw validationError('Invalid pagination cursor payload', toValidationDetails(parsed.error));
  }

  const canonical: CursorPayload = {
    createdAt: parsed.data.createdAt,
    id: parsed.data.id,
  };
  return Buffer.from(JSON.stringify(canonical), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string): CursorPayload {
  if (typeof cursor !== 'string' || cursor.length === 0 || !BASE64URL_PATTERN.test(cursor)) {
    throw validationError('Invalid pagination cursor', [
      { field: 'cursor', message: 'Cursor must be a non-empty base64url string' },
    ]);
  }

  const decodedBuffer = Buffer.from(cursor, 'base64url');
  if (decodedBuffer.length === 0 || decodedBuffer.toString('base64url') !== cursor) {
    throw validationError('Invalid pagination cursor', [
      { field: 'cursor', message: 'Cursor is not valid canonical base64url encoding' },
    ]);
  }

  const decodedText = decodedBuffer.toString('utf8');
  if (!Buffer.from(decodedText, 'utf8').equals(decodedBuffer)) {
    throw validationError('Invalid pagination cursor', [
      { field: 'cursor', message: 'Cursor payload is not valid UTF-8' },
    ]);
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(decodedText);
  } catch {
    throw validationError('Invalid pagination cursor', [
      { field: 'cursor', message: 'Cursor payload is not valid JSON' },
    ]);
  }

  const parsed = cursorPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw validationError(
      'Invalid pagination cursor',
      toValidationDetails(parsed.error, 'cursor'),
    );
  }

  return {
    createdAt: parsed.data.createdAt,
    id: parsed.data.id,
  };
}

export function buildPaginatedResponse<T>(
  items: readonly T[],
  limit: number,
  getCursor: (item: T) => CursorPayload,
): PaginatedResponse<T> {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
    throw validationError(
      `Pagination limit must be an integer between 1 and ${MAX_PAGE_LIMIT}`,
      [{ field: 'limit', message: `Expected integer between 1 and ${MAX_PAGE_LIMIT}` }],
    );
  }

  const hasMore = items.length > limit;
  const data = hasMore ? items.slice(0, limit) : [...items];
  const nextCursor = hasMore ? encodeCursor(getCursor(data[limit - 1] as T)) : null;

  return {
    data,
    page: {
      limit,
      hasMore,
      nextCursor,
    },
  };
}
