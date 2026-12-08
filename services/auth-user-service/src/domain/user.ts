import { z } from 'zod';

/**
 * Public user projection — the ONLY user shape that may cross the HTTP boundary.
 *
 * `password_hash` (and every internal column) is deliberately absent, so "never leak the hash" is
 * enforced by the type system instead of by discipline at each call site.
 */
export const publicUserSchema = z.object({
  id: z.uuid(),
  email: z.email(),
  username: z.string().min(3).max(32),
  displayName: z.string().min(1).max(64).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
});

export type PublicUser = z.infer<typeof publicUserSchema>;

/** Public profile returned by `GET /api/v1/users/:idOrUsername` (never includes the email). */
export const publicProfileSchema = z.object({
  id: z.uuid(),
  username: z.string().min(3).max(32),
  displayName: z.string().min(1).max(64).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});

export type PublicProfile = z.infer<typeof publicProfileSchema>;

/** A `users` row exactly as stored. */
export interface UserRow {
  id: string;
  email: string;
  username: string;
  display_name: string | null;
  password_hash: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

/** Strip every internal field (most importantly `password_hash`) from a stored row. */
export function toPublicUser(row: UserRow): PublicUser {
  return publicUserSchema.parse({
    id: row.id,
    email: row.email,
    username: row.username,
    displayName: row.display_name,
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  });
}

/** Public profile projection: no email, no timestamps beyond `createdAt`. */
export function toPublicProfile(row: UserRow): PublicProfile {
  return publicProfileSchema.parse({
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    createdAt: toIsoString(row.created_at),
  });
}

const USERNAME_PATTERN = /^[a-z0-9_]{3,32}$/;

/** Registration payload. Mirrored in OpenAPI through `z.toJSONSchema()`. */
export const registerBodySchema = z.object({
  email: z
    .string()
    .trim()
    .min(3)
    .max(254)
    .pipe(z.email())
    .transform((value) => value.toLowerCase()),
  username: z
    .string()
    .trim()
    .min(3)
    .max(32)
    .transform((value) => value.toLowerCase())
    .refine((value) => USERNAME_PATTERN.test(value), {
      message: 'Username must be 3-32 characters: lowercase letters, digits or underscore',
    }),
  password: z
    .string()
    .min(10, { message: 'Password must be at least 10 characters' })
    .max(128, { message: 'Password must be at most 128 characters' }),
  displayName: z.string().trim().min(1).max(64).optional(),
});

export type RegisterBody = z.infer<typeof registerBodySchema>;

/** Login payload — email or username, plus the password. */
export const loginBodySchema = z.object({
  identifier: z.string().trim().min(3).max(254),
  password: z.string().min(1).max(128),
});

export type LoginBody = z.infer<typeof loginBodySchema>;

export const refreshBodySchema = z.object({
  refreshToken: z.string().trim().min(1).max(4096),
});

export type RefreshBody = z.infer<typeof refreshBodySchema>;

export const logoutBodySchema = z.object({
  refreshToken: z.string().trim().min(1).max(4096).optional(),
  /** Log out every session of the caller instead of only the presented refresh token. */
  allSessions: z.boolean().optional(),
});

export type LogoutBody = z.infer<typeof logoutBodySchema>;

/** `GET /api/v1/users/:idOrUsername` — one route accepting either a UUID or a username. */
export const idOrUsernameParamSchema = z.object({
  idOrUsername: z
    .string()
    .trim()
    .min(1)
    .max(254)
    .regex(/^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[A-Za-z0-9_]{3,32})$/, {
      message: 'Must be a UUID or a 3-32 character username',
    }),
});

export type IdOrUsernameParam = z.infer<typeof idOrUsernameParamSchema>;

const UUID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/** Distinguish the UUID form from the username form accepted by `/users/:idOrUsername`. */
export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

export const authResponseSchema = z.object({
  user: publicUserSchema,
  tokens: z.object({
    tokenType: z.literal('Bearer'),
    accessToken: z.string(),
    refreshToken: z.string(),
    accessTokenExpiresIn: z.number().int(),
    refreshTokenExpiresIn: z.number().int(),
  }),
});

export type AuthResponse = z.infer<typeof authResponseSchema>;
