import { createHash, randomUUID } from 'node:crypto';

import { jwtVerify, SignJWT, type JWTPayload } from 'jose';
import { z } from 'zod';

import type { JwtConfig } from '@social/service-kit';

/**
 * Token scopes. Access tokens can only be used against protected endpoints; refresh tokens can
 * only be exchanged at `/auth/refresh` — a refresh token presented anywhere else is rejected
 * because the verifier checks the `scope` claim.
 */
export const TOKEN_SCOPE = {
  access: 'access',
  refresh: 'refresh',
} as const;

export type TokenScope = (typeof TOKEN_SCOPE)[keyof typeof TOKEN_SCOPE];

export interface TokenClaims extends JWTPayload {
  sub: string;
  jti: string;
  scope: TokenScope;
}

export interface IssuedToken {
  token: string;
  jti: string;
  expiresAt: Date;
  issuedAt: Date;
}

export interface TokenServiceOptions {
  config: JwtConfig;
  /** Injectable clock so tests can jump past `exp` without waiting. */
  now?: () => Date;
}

function secretKey(secret: string): Uint8Array {
  return new TextEncoder().encode(secret);
}

/** sha256 hex of a token — what the database stores instead of the token itself. */
export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Issues and verifies the access/refresh JWT pair (HS256).
 *
 * Access tokens: short-lived (default 900s) and stateless — the service never stores them.
 * Refresh tokens: long-lived (default 14 days) JWTs whose `jti` is also persisted (as a hashed
 * value) so they can be revoked and rotated, which is what makes reuse detection possible.
 */
export class TokenService {
  readonly #config: JwtConfig;
  readonly #now: () => Date;

  constructor(options: TokenServiceOptions) {
    this.#config = options.config;
    this.#now = options.now ?? (() => new Date());
  }

  get accessTtlSeconds(): number {
    return this.#config.JWT_ACCESS_TTL_SECONDS;
  }

  get refreshTtlSeconds(): number {
    return this.#config.JWT_REFRESH_TTL_SECONDS;
  }

  async issueAccessToken(userId: string): Promise<IssuedToken> {
    return this.#issue(userId, TOKEN_SCOPE.access, this.#config.JWT_ACCESS_SECRET, this.accessTtlSeconds);
  }

  async issueRefreshToken(userId: string, familyId?: string): Promise<IssuedToken & { familyId: string }> {
    const family = familyId ?? randomUUID();
    const issued = await this.#issue(userId, TOKEN_SCOPE.refresh, this.#config.JWT_REFRESH_SECRET, this.refreshTtlSeconds);
    return { ...issued, familyId: family };
  }

  /** Verify a token of the expected scope; throws on signature, scope, iss/aud or expiry problems. */
  async verify(token: string, expectedScope: TokenScope): Promise<TokenClaims> {
    const secret =
      expectedScope === TOKEN_SCOPE.access ? this.#config.JWT_ACCESS_SECRET : this.#config.JWT_REFRESH_SECRET;

    const { payload } = await jwtVerify(token, secretKey(secret), {
      issuer: this.#config.JWT_ISSUER,
      audience: this.#config.JWT_AUDIENCE,
      algorithms: ['HS256'],
      currentDate: this.#now(),
    });

    const claims = payload as TokenClaims;
    if (claims.scope !== expectedScope) {
      throw new Error(`Token scope mismatch: expected ${expectedScope}`);
    }
    if (typeof claims.sub !== 'string' || claims.sub.length === 0) {
      throw new Error('Token is missing a subject');
    }
    if (typeof claims.jti !== 'string' || claims.jti.length === 0) {
      throw new Error('Token is missing a jti');
    }

    return claims;
  }

  async #issue(userId: string, scope: TokenScope, secret: string, ttlSeconds: number): Promise<IssuedToken> {
    const issuedAt = this.#now();
    const expiresAt = new Date(issuedAt.getTime() + ttlSeconds * 1000);
    const jti = randomUUID();

    const token = await new SignJWT({ scope })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setJti(jti)
      .setIssuer(this.#config.JWT_ISSUER)
      .setAudience(this.#config.JWT_AUDIENCE)
      .setIssuedAt(Math.floor(issuedAt.getTime() / 1000))
      .setExpirationTime(Math.floor(expiresAt.getTime() / 1000))
      .sign(secretKey(secret));

    return { token, jti, expiresAt, issuedAt };
  }
}

export const bearerTokenSchema = z
  .string()
  .trim()
  .min(1)
  .superRefine((value, context) => {
    const withoutScheme = value.replace(/^Bearer\s+/i, '').trim();
    if (withoutScheme.length === 0 || /^Bearer$/i.test(withoutScheme)) {
      context.addIssue({ code: 'custom', message: 'Bearer token must not be empty' });
    }
  })
  .transform((value) => value.replace(/^Bearer\s+/i, '').trim());

/** Extract the bearer token from an `authorization` header, or `undefined` when absent/malformed. */
export function extractBearerToken(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') {
    return undefined;
  }
  const parsed = bearerTokenSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
