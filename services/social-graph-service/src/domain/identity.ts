import { unauthorized } from '@social/common';
import type { FastifyRequest } from 'fastify';

/**
 * Trusted internal identity headers set by `api-gateway` (ADR-0002, contracts §1.1).
 *
 * A downstream service never verifies a JWT: it trusts these headers because only the gateway can
 * reach it (private network / loopback). The gateway strips every client-supplied `x-user-*` and
 * `x-internal-*` header before attaching the verified values, so a forged header cannot survive.
 */
export const TRUSTED_HEADER_USER_ID = 'x-user-id';
export const TRUSTED_HEADER_USER_ROLES = 'x-user-roles';
export const TRUSTED_HEADER_INTERNAL_REQUEST = 'x-internal-request';

/** Internal identity extracted from the trusted gateway headers. */
export interface InternalIdentity {
  userId: string;
  roles: string[];
  /** `true` when the request carries `x-internal-request: true` (i.e. it came through the gateway). */
  internal: boolean;
}

/** Read the first value of a possibly repeated header. */
export function firstHeaderValue(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return Array.isArray(value) ? value[0] : undefined;
}

/**
 * Parse `x-user-roles` (CSV, lowercase, per ADR-0002) into a list.
 *
 * Values are normalized (trimmed, lowercased, deduplicated) so a role check can never be bypassed
 * by casing; an absent header yields an empty list (a user with no roles is still authenticated).
 */
export function parseRolesHeader(raw: string | readonly string[] | undefined): string[] {
  const value = firstHeaderValue(raw);
  if (!value) {
    return [];
  }

  const roles = value
    .split(',')
    .map((role) => role.trim().toLowerCase())
    .filter((role) => role.length > 0);

  return [...new Set(roles)];
}

/**
 * Resolve the internal identity of a request.
 *
 * Returns `undefined` when `x-user-id` is absent — the caller decides whether that is a `401`
 * (protected route) or fine (a probe). Routes that need authentication call `requireInternalUserId`
 * instead, which always throws a `401 UNAUTHORIZED` `ErrorEnvelope` for a missing identity.
 */
export function resolveInternalIdentity(request: FastifyRequest): InternalIdentity | undefined {
  const userId = firstHeaderValue(request.headers[TRUSTED_HEADER_USER_ID])?.trim();
  if (!userId) {
    return undefined;
  }

  return {
    userId,
    roles: parseRolesHeader(request.headers[TRUSTED_HEADER_USER_ROLES]),
    internal: firstHeaderValue(request.headers[TRUSTED_HEADER_INTERNAL_REQUEST])?.trim() === 'true',
  };
}

/** The authenticated user id, or a `401 UNAUTHORIZED` when the gateway did not provide one. */
export function requireInternalUserId(request: FastifyRequest): string {
  const identity = resolveInternalIdentity(request);
  if (!identity) {
    throw unauthorized('Missing trusted internal identity (x-user-id)');
  }
  return identity.userId;
}
