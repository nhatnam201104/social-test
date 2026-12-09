import { unauthorized } from '@social/common';
import type { FastifyRequest } from 'fastify';
import { jwtVerify, type JWTPayload } from 'jose';

export const ACCESS_TOKEN_SCOPE = 'access' as const;

export interface VerifiedIdentity {
  userId: string;
  jti: string;
  roles: string;
}

export interface AccessTokenVerifierConfig {
  JWT_ACCESS_SECRET: string;
  JWT_ISSUER: string;
  JWT_AUDIENCE: string;
}

export interface AccessTokenVerifierOptions {
  config: AccessTokenVerifierConfig;
  /** Injectable clock so unit tests can test expiry deterministically without waiting. */
  now?: () => Date;
}

declare module 'fastify' {
  interface FastifyRequest {
    /** Verified JWT identity attached strictly by the gateway JWT guard. */
    authUser?: VerifiedIdentity;
  }
}

interface AccessTokenPayload extends JWTPayload {
  scope?: unknown;
  roles?: unknown;
}

const BEARER_HEADER_PATTERN = /^Bearer\s+([^\s]+)$/i;

/**
 * Strictly extract a Bearer token from the `authorization` header.
 *
 * Rejects missing headers, non-Bearer schemes (e.g. `Basic`), empty tokens, or tokens containing
 * embedded whitespace.
 */
export function extractBearerToken(header: string | readonly string[] | undefined): string | undefined {
  const raw = Array.isArray(header) ? header[0] : header;
  if (typeof raw !== 'string') {
    return undefined;
  }
  const match = BEARER_HEADER_PATTERN.exec(raw.trim());
  return match?.[1];
}

/**
 * Normalize an optional `roles` JWT claim into the contract CSV format (`phase-1-service-contracts.md`):
 * lowercase, comma-separated, deduplicated; empty string when absent.
 */
export function normalizeRolesClaim(raw: unknown): string {
  const items: string[] = [];

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (typeof entry === 'string') {
        const cleaned = entry.trim().toLowerCase();
        if (cleaned.length > 0) {
          items.push(cleaned);
        }
      }
    }
  } else if (typeof raw === 'string') {
    for (const entry of raw.split(',')) {
      const cleaned = entry.trim().toLowerCase();
      if (cleaned.length > 0) {
        items.push(cleaned);
      }
    }
  }

  return [...new Set(items)].join(',');
}

/**
 * Verifies HS256 JWT access tokens issued by `auth-user-service`.
 *
 * Enforces `alg=HS256`, `iss`, `aud`, `exp`, non-empty `sub` & `jti`, and `scope === 'access'` so
 * refresh tokens or foreign JWTs can never authenticate a request at the gateway.
 */
export class AccessTokenVerifier {
  readonly #secretKey: Uint8Array;
  readonly #issuer: string;
  readonly #audience: string;
  readonly #now: () => Date;

  constructor(options: AccessTokenVerifierOptions) {
    this.#secretKey = new TextEncoder().encode(options.config.JWT_ACCESS_SECRET);
    this.#issuer = options.config.JWT_ISSUER;
    this.#audience = options.config.JWT_AUDIENCE;
    this.#now = options.now ?? (() => new Date());
  }

  async verifyAccessToken(token: string): Promise<VerifiedIdentity> {
    const { payload } = await jwtVerify(token, this.#secretKey, {
      issuer: this.#issuer,
      audience: this.#audience,
      algorithms: ['HS256'],
      currentDate: this.#now(),
    });

    const claims = payload as AccessTokenPayload;
    if (claims.scope !== ACCESS_TOKEN_SCOPE) {
      throw new Error('Token scope mismatch: expected access');
    }
    if (typeof claims.sub !== 'string' || claims.sub.trim().length === 0) {
      throw new Error('Token is missing a subject');
    }
    if (typeof claims.jti !== 'string' || claims.jti.trim().length === 0) {
      throw new Error('Token is missing a jti');
    }

    return {
      userId: claims.sub.trim(),
      jti: claims.jti.trim(),
      roles: normalizeRolesClaim(claims.roles),
    };
  }
}

/**
 * Authenticate an incoming Fastify request against its `authorization: Bearer <token>` header.
 * Throws a 401 `AppError` (standard `ErrorEnvelope`) when the token is absent, malformed,
 * expired, signed with the wrong key, or carries a non-access scope.
 */
export async function authenticateRequest(
  request: FastifyRequest,
  verifier: AccessTokenVerifier,
): Promise<VerifiedIdentity> {
  const token = extractBearerToken(request.headers.authorization);
  if (!token) {
    throw unauthorized('Missing bearer access token');
  }

  try {
    const identity = await verifier.verifyAccessToken(token);
    request.authUser = identity;
    return identity;
  } catch {
    throw unauthorized('Invalid or expired access token');
  }
}
