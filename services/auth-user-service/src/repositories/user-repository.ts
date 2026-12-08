import { randomUUID } from 'node:crypto';

import type { Queryable } from '../db/pool.js';
import type { UserRow } from '../domain/user.js';

export interface CreateUserInput {
  email: string;
  username: string;
  passwordHash: string;
  displayName?: string | null;
}

export interface UserRepository {
  create(input: CreateUserInput): Promise<UserRow>;
  findById(id: string): Promise<UserRow | undefined>;
  findByEmail(email: string): Promise<UserRow | undefined>;
  findByUsername(username: string): Promise<UserRow | undefined>;
  /** Case-insensitive lookup used by `GET /users/:idOrUsername`. */
  findByIdOrUsername(idOrUsername: string): Promise<UserRow | undefined>;
  updateDisplayName(userId: string, displayName: string): Promise<UserRow | undefined>;
}

const USER_COLUMNS =
  'id, email, username, display_name, password_hash, created_at, updated_at';

export function createUserRepository(db: Queryable): UserRepository {
  return {
    async create(input) {
      const result = await db.query<UserRow>(
        `INSERT INTO users (id, email, username, display_name, password_hash)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING ${USER_COLUMNS}`,
        [randomUUID(), input.email, input.username, input.displayName ?? null, input.passwordHash],
      );

      const row = result.rows[0];
      if (!row) {
        throw new Error('User insert did not return a row');
      }
      return row;
    },

    async findById(id) {
      const result = await db.query<UserRow>(`SELECT ${USER_COLUMNS} FROM users WHERE id = $1`, [id]);
      return result.rows[0];
    },

    async findByEmail(email) {
      const result = await db.query<UserRow>(
        `SELECT ${USER_COLUMNS} FROM users WHERE lower(email) = lower($1)`,
        [email],
      );
      return result.rows[0];
    },

    async findByUsername(username) {
      const result = await db.query<UserRow>(
        `SELECT ${USER_COLUMNS} FROM users WHERE lower(username) = lower($1)`,
        [username],
      );
      return result.rows[0];
    },

    async findByIdOrUsername(idOrUsername) {
      const result = await db.query<UserRow>(
        `SELECT ${USER_COLUMNS} FROM users WHERE id::text = $1 OR lower(username) = lower($1) LIMIT 1`,
        [idOrUsername],
      );
      return result.rows[0];
    },

    async updateDisplayName(userId, displayName) {
      const result = await db.query<UserRow>(
        `UPDATE users SET display_name = $2, updated_at = now() WHERE id = $1 RETURNING ${USER_COLUMNS}`,
        [userId, displayName],
      );
      return result.rows[0];
    },
  };
}
