import { randomUUID } from 'node:crypto';

import { conflict, notFound, unauthorized } from '@social/common';

import type { Database, Queryable } from '../db/pool.js';
import { hashPassword, verifyPassword } from '../domain/password.js';
import { hashToken, type TokenService } from '../domain/tokens.js';
import {
  toPublicProfile,
  toPublicUser,
  type AuthResponse,
  type LoginBody,
  type PublicProfile,
  type PublicUser,
  type RegisterBody,
  type UserRow,
} from '../domain/user.js';
import { createRefreshTokenRepository } from '../repositories/refresh-token-repository.js';
import { createUserRepository } from '../repositories/user-repository.js';

export interface AuthServiceDeps {
  db: Database;
  tokens: TokenService;
}

export interface AuthService {
  register(body: RegisterBody): Promise<AuthResponse>;
  login(body: LoginBody): Promise<AuthResponse>;
  /** Rotate the presented refresh token; a replayed token revokes the whole family. */
  refresh(refreshToken: string): Promise<AuthResponse>;
  logout(userId: string, refreshToken: string | undefined, allSessions: boolean): Promise<{ revoked: number }>;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: string }).code === '23505';
}

function repositories(db: Queryable) {
  return {
    users: createUserRepository(db),
    refreshTokens: createRefreshTokenRepository(db),
  };
}

/** Result of the transactional part of a refresh attempt. */
type RefreshOutcome =
  | { kind: 'rotated'; response: AuthResponse }
  | { kind: 'reuse' }
  | { kind: 'revoked' }
  | { kind: 'expired' }
  | { kind: 'unknown' };

/**
 * Auth domain service: registration, login, refresh rotation with reuse detection, and logout.
 *
 * Rotation / reuse-detection model (token family):
 *  1. every registration or login opens one `family_id`;
 *  2. a successful refresh revokes the presented row (`revoked_at IS NULL` guard) and inserts its
 *     successor into the same family, recording `replaced_by_id`;
 *  3. presenting a token that was revoked *by rotation* means the secret leaked or was replayed, so
 *     the WHOLE family is revoked and the caller gets a 401 — both the attacker and the legitimate
 *     client must log in again. A token revoked by an explicit logout is simply over (401, nothing
 *     left to revoke), which keeps the two failure modes distinguishable in the audit trail.
 *
 * Revocations that must survive the failed request (reuse detection, expiry cleanup) are returned
 * as an outcome instead of thrown inside the transaction, so the commit is not rolled back by the
 * very 401 the handler returns.
 */
export function createAuthService(deps: AuthServiceDeps): AuthService {
  const { db, tokens } = deps;

  async function issueSession(
    tx: Queryable,
    user: UserRow,
    familyId: string,
  ): Promise<{ response: AuthResponse; refreshTokenId: string }> {
    const access = await tokens.issueAccessToken(user.id);
    const refresh = await tokens.issueRefreshToken(user.id, familyId);

    const created = await repositories(tx).refreshTokens.create({
      userId: user.id,
      tokenHash: hashToken(refresh.token),
      familyId: refresh.familyId,
      expiresAt: refresh.expiresAt,
    });

    return {
      refreshTokenId: created.id,
      response: {
        user: toPublicUser(user),
        tokens: {
          tokenType: 'Bearer',
          accessToken: access.token,
          refreshToken: refresh.token,
          accessTokenExpiresIn: tokens.accessTtlSeconds,
          refreshTokenExpiresIn: tokens.refreshTtlSeconds,
        },
      },
    };
  }

  return {
    async register(body) {
      const passwordHash = await hashPassword(body.password);

      // The account and its first session are created in ONE transaction: if issuing the refresh
      // token fails, the user row must roll back too. Otherwise the client sees a 500 while the
      // email/username is already taken, and the account can never be re-registered or logged into
      // (no session, no password confirmation path).
      return db.withTransaction(async (tx) => {
        const { users } = repositories(tx);

        let created;
        try {
          created = await users.create({
            email: body.email,
            username: body.username,
            passwordHash,
            displayName: body.displayName ?? null,
          });
        } catch (error) {
          if (isUniqueViolation(error)) {
            throw conflict('Email or username is already registered');
          }
          throw error;
        }

        return (await issueSession(tx, created, randomUUID())).response;
      });
    },

    async login(body) {
      const { users } = repositories(db);
      const identifier = body.identifier.trim().toLowerCase();
      const user = identifier.includes('@')
        ? await users.findByEmail(identifier)
        : await users.findByUsername(identifier);

      // One generic message for "unknown user" and "wrong password" — never reveal which one failed.
      const invalidCredentials = unauthorized('Invalid credentials');
      if (!user) {
        // Still run one hash verification so response time does not disclose account existence.
        await verifyPassword(body.password, 'scrypt$16384$8$1$AAAAAAAAAAAAAAAAAAAAAA$AAAAAAAA');
        throw invalidCredentials;
      }

      const valid = await verifyPassword(body.password, user.password_hash);
      if (!valid) {
        throw invalidCredentials;
      }

      return db.withTransaction(async (tx) => (await issueSession(tx, user, randomUUID())).response);
    },

    async refresh(refreshToken) {
      let subject: string;
      try {
        const claims = await tokens.verify(refreshToken, 'refresh');
        subject = claims.sub;
      } catch {
        throw unauthorized('Invalid or expired refresh token');
      }

      const tokenHash = hashToken(refreshToken);

      const outcome = await db.withTransaction<RefreshOutcome>(async (tx) => {
        const { users, refreshTokens } = repositories(tx);
        const stored = await refreshTokens.findByHash(tokenHash);
        if (!stored) {
          return { kind: 'unknown' };
        }

        // A token that was already revoked. Two very different cases:
        //   * revoked by rotation  ⇒ someone replayed an old secret: burn the whole family,
        //   * revoked by logout    ⇒ the session is simply over; nothing left to revoke.
        if (stored.revoked_at !== null) {
          if (stored.revoked_reason === 'rotated') {
            await refreshTokens.revokeFamily(stored.family_id, 'reuse_detected');
            return { kind: 'reuse' };
          }
          return { kind: 'revoked' };
        }

        if (new Date(stored.expires_at).getTime() <= Date.now()) {
          await refreshTokens.revokeById(stored.id, 'logout');
          return { kind: 'expired' };
        }

        const user = await users.findById(stored.user_id);
        if (!user || user.id !== subject) {
          await refreshTokens.revokeFamily(stored.family_id, 'reuse_detected');
          return { kind: 'reuse' };
        }

        // Claim the presented row atomically while the successor is already stored: the
        // `revoked_at IS NULL` guard makes a concurrent refresh of the same token lose, and that
        // loser is handled as reuse.
        const session = await issueSession(tx, user, stored.family_id);
        const claimed = await refreshTokens.claimForRotation(stored.id, session.refreshTokenId);
        if (!claimed) {
          await refreshTokens.revokeFamily(stored.family_id, 'reuse_detected');
          return { kind: 'reuse' };
        }

        return { kind: 'rotated', response: session.response };
      });

      switch (outcome.kind) {
        case 'rotated':
          return outcome.response;
        case 'reuse':
          throw unauthorized('Refresh token reuse detected — session revoked');
        case 'revoked':
          throw unauthorized('Refresh token has been revoked — log in again');
        default:
          throw unauthorized('Invalid or expired refresh token');
      }
    },

    async logout(userId, refreshToken, allSessions) {
      const { refreshTokens } = repositories(db);

      if (allSessions || !refreshToken) {
        return { revoked: await refreshTokens.revokeAllForUser(userId, 'logout_all') };
      }

      const stored = await refreshTokens.findByHash(hashToken(refreshToken));
      // Unknown or foreign token: no information leak, and the caller's sessions stay untouched.
      if (!stored || stored.user_id !== userId) {
        return { revoked: 0 };
      }

      // "Log out this session" ⇒ revoke the family the presented token belongs to.
      return { revoked: await refreshTokens.revokeFamily(stored.family_id, 'logout') };
    },
  };
}

export interface UserService {
  getMe(userId: string): Promise<PublicUser>;
  getPublicProfile(idOrUsername: string): Promise<PublicProfile>;
}

/** Profile reads. Both projections are stripped of every internal field. */
export function createUserService(db: Queryable): UserService {
  const { users } = repositories(db);

  return {
    async getMe(userId) {
      const user = await users.findById(userId);
      if (!user) {
        throw notFound('User not found');
      }
      return toPublicUser(user);
    },

    async getPublicProfile(idOrUsername) {
      const user = await users.findByIdOrUsername(idOrUsername);
      if (!user) {
        throw notFound('User not found');
      }
      return toPublicProfile(user);
    },
  };
}
