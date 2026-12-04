/**
 * social-test health service (zero dependencies, ES module).
 *
 * Public API:
 *  - getHealthStatus(): { service: "social-test", status: "ok", timestamp: string }
 *  - formatPostSummary(title, author): string
 */

export const SERVICE_NAME = 'social-test';

export const STATUS_OK = 'ok';

/** Fallback author label used when the author is missing or blank. */
export const UNKNOWN_AUTHOR = 'Unknown author';

/**
 * Build the health payload served by the `social-test` service.
 *
 * @returns {{ service: string, status: string, timestamp: string }}
 *   `service` is always "social-test", `status` is always "ok" while the
 *   process is able to serve traffic, and `timestamp` is the current time as
 *   an ISO-8601 (UTC) string.
 */
export function getHealthStatus() {
  return {
    service: SERVICE_NAME,
    status: STATUS_OK,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Build a one-line, human readable summary for a social post.
 *
 * @param {string} title  Post title. Required, must contain non-whitespace text.
 * @param {string} [author] Post author. Blank/missing authors fall back to
 *   "Unknown author".
 * @returns {string} `"<title> by <author>"` with both parts trimmed.
 * @throws {TypeError} When `title` is not a non-empty string, or when
 *   `author` is provided but is not a string.
 */
export function formatPostSummary(title, author) {
  const cleanTitle = normalizeTitle(title);
  const cleanAuthor = normalizeAuthor(author);
  return `${cleanTitle} by ${cleanAuthor}`;
}

function normalizeTitle(title) {
  if (typeof title !== 'string') {
    throw new TypeError('title must be a string');
  }
  const trimmed = title.trim();
  if (trimmed === '') {
    throw new TypeError('title must not be empty');
  }
  return trimmed;
}

function normalizeAuthor(author) {
  if (author === undefined || author === null) {
    return UNKNOWN_AUTHOR;
  }
  if (typeof author !== 'string') {
    throw new TypeError('author must be a string');
  }
  const trimmed = author.trim();
  return trimmed === '' ? UNKNOWN_AUTHOR : trimmed;
}
