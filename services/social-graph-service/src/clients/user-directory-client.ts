import { notFound, serviceUnavailable } from '@social/common';

/** Minimal `fetch` signature so tests can inject an in-process stub. */
export type FetchLike = typeof fetch;

export interface UserDirectoryClientOptions {
  baseUrl: string;
  timeoutMs?: number;
  fetchImpl?: FetchLike;
}

export interface UserDirectoryClient {
  /**
   * Assert that a user id exists.
   *
   * Resolves when `auth-user-service` answers `2xx`; throws `404 NOT_FOUND` when it answers `4xx`
   * (the id is not a real user — including a syntactically valid but unknown UUID) and
   * `503 SERVICE_UNAVAILABLE` when the directory cannot be reached or answers `5xx`.
   *
   * This HTTP hop is what replaces a forbidden cross-database read (`graph_db` may never join
   * `auth_db` — ADR-0001).
   */
  ensureUserExists(userId: string, requestId: string): Promise<void>;
}

/**
 * Client of `auth-user-service` `GET /api/v1/users/:idOrUsername`.
 *
 * Only the boolean outcome matters here: the graph service needs "does this UUID exist?", never
 * the profile body, so the response payload is discarded immediately (and can never be logged).
 */
export function createUserDirectoryClient(options: UserDirectoryClientOptions): UserDirectoryClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, '');
  const timeoutMs = options.timeoutMs ?? 2_000;
  const fetchImpl = options.fetchImpl ?? fetch;

  return {
    async ensureUserExists(userId, requestId) {
      const targetUrl = `${baseUrl}/api/v1/users/${encodeURIComponent(userId)}`;

      let response: Response;
      try {
        response = await fetchImpl(targetUrl, {
          method: 'GET',
          headers: {
            accept: 'application/json',
            'x-request-id': requestId,
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch {
        // Connection refused / DNS failure / timeout — the upstream is down, not the resource.
        throw serviceUnavailable('User directory service is temporarily unavailable');
      }

      // Always drain the body so keep-alive sockets are released, whatever the outcome.
      await response.body?.cancel();

      if (response.ok) {
        return;
      }
      if (response.status >= 400 && response.status < 500) {
        throw notFound('Followee user not found');
      }
      throw serviceUnavailable('User directory service is temporarily unavailable');
    },
  };
}
