import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * Password hashing with `node:crypto` scrypt (no native build step, unlike argon2).
 *
 * Parameters follow the OWASP recommendation for scrypt: N=16384 (2^14), r=8, p=1, 16-byte random
 * salt, 64-byte derived key. The stored string is
 * `scrypt$N$r$p$<salt-base64url>$<hash-base64url>` so the parameters travel with the hash and can
 * be raised later without invalidating existing rows.
 */
export const SCRYPT_N = 16_384;
export const SCRYPT_R = 8;
export const SCRYPT_P = 1;
export const SCRYPT_KEY_LENGTH = 64;
export const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;
const ALGORITHM = 'scrypt';
const FIELD_COUNT = 6;

function scryptAsync(password: string, salt: Buffer, keyLength: number, n: number, r: number, p: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      keyLength,
      { N: n, r, p, maxmem: SCRYPT_MAXMEM },
      (error, derivedKey) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(derivedKey);
      },
    );
  });
}

/** Hash a plaintext password into the self-describing storage format. */
export async function hashPassword(password: string): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) {
    throw new TypeError('Password must be a non-empty string');
  }

  const salt = randomBytes(SCRYPT_SALT_BYTES);
  const derived = await scryptAsync(password, salt, SCRYPT_KEY_LENGTH, SCRYPT_N, SCRYPT_R, SCRYPT_P);

  return [
    ALGORITHM,
    SCRYPT_N,
    SCRYPT_R,
    SCRYPT_P,
    salt.toString('base64url'),
    derived.toString('base64url'),
  ].join('$');
}

interface ParsedHash {
  n: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

/** Parse a stored hash; returns `undefined` for malformed/untrusted input instead of throwing. */
export function parsePasswordHash(stored: string): ParsedHash | undefined {
  if (typeof stored !== 'string') {
    return undefined;
  }

  const parts = stored.split('$');
  if (parts.length !== FIELD_COUNT || parts[0] !== ALGORITHM) {
    return undefined;
  }

  const [, rawN, rawR, rawP, rawSalt, rawHash] = parts;
  const n = Number(rawN);
  const r = Number(rawR);
  const p = Number(rawP);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) {
    return undefined;
  }
  if (n < 2 || n > 1_048_576 || r < 1 || r > 32 || p < 1 || p > 16) {
    return undefined;
  }
  if (!rawSalt || !rawHash) {
    return undefined;
  }

  const salt = Buffer.from(rawSalt, 'base64url');
  const hash = Buffer.from(rawHash, 'base64url');
  if (salt.length === 0 || hash.length === 0) {
    return undefined;
  }

  return { n, r, p, salt, hash };
}

/**
 * Constant-time verification of a plaintext password against a stored hash.
 *
 * Returns `false` (never throws) for malformed hashes so a corrupted row cannot turn a login into
 * a 500 or leak storage details to the client.
 */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (typeof password !== 'string' || password.length === 0) {
    return false;
  }

  const parsed = parsePasswordHash(stored);
  if (!parsed) {
    return false;
  }

  try {
    const derived = await scryptAsync(password, parsed.salt, parsed.hash.length, parsed.n, parsed.r, parsed.p);
    return derived.length === parsed.hash.length && timingSafeEqual(derived, parsed.hash);
  } catch {
    return false;
  }
}
