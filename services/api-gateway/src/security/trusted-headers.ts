import type { FastifyInstance } from 'fastify';

/**
 * Header prefixes reserved exclusively for internal gateway-to-service communication (ADR-0002).
 *
 * Any incoming client header matching these prefixes MUST be stripped unconditionally before
 * authentication, rate limiting, or proxying. This rule is intentionally non-configurable.
 */
export const STRIPPED_HEADER_PREFIXES = ['x-user-', 'x-internal-'] as const;

export const TRUSTED_HEADER_USER_ID = 'x-user-id';
export const TRUSTED_HEADER_USER_ROLES = 'x-user-roles';
export const TRUSTED_HEADER_INTERNAL_REQUEST = 'x-internal-request';

export interface TrustedIdentity {
  userId: string;
  roles: string;
}

/** Case-insensitive check for headers that an external client is forbidden from supplying. */
export function isUntrustedIdentityHeader(headerName: string): boolean {
  const lowered = headerName.toLowerCase();
  return STRIPPED_HEADER_PREFIXES.some((prefix) => lowered.startsWith(prefix));
}

/**
 * Mutate a headers dictionary in place, deleting every `x-user-*` and `x-internal-*` key
 * regardless of letter casing. Returns the sorted list of stripped lowercased header names.
 */
export function stripUntrustedHeaders(headers: Record<string, unknown>): string[] {
  const stripped = new Set<string>();

  for (const key of Object.keys(headers)) {
    if (isUntrustedIdentityHeader(key)) {
      delete headers[key];
      stripped.add(key.toLowerCase());
    }
  }

  return [...stripped].sort();
}

/**
 * Build the authoritative internal identity headers from a verified JWT identity.
 *
 * Called ONLY after JWT verification succeeds on protected routes; values come strictly from
 * verified claims and never from the client request.
 */
export function buildTrustedIdentityHeaders(identity: TrustedIdentity): Record<string, string> {
  return {
    [TRUSTED_HEADER_USER_ID]: identity.userId,
    [TRUSTED_HEADER_USER_ROLES]: identity.roles,
    [TRUSTED_HEADER_INTERNAL_REQUEST]: 'true',
  };
}

/**
 * Install the mandatory `onRequest` sanitizer on the Fastify instance.
 *
 * Runs for EVERY route (public, protected, ops) before any route handler or proxy hook executes.
 * Logs only the stripped header names (never raw values) to keep logs safe from attacker payloads.
 */
export function registerTrustedHeaderSanitizer(app: FastifyInstance): void {
  app.addHook('onRequest', async (request) => {
    const strippedHeaders = stripUntrustedHeaders(request.headers as Record<string, unknown>);
    if (strippedHeaders.length > 0) {
      request.log.warn(
        { strippedHeaders, method: request.method, url: request.url },
        'stripped untrusted client identity headers',
      );
    }
  });
}
