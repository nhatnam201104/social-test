import { rateLimited, serviceUnavailable, type AppLogger } from '@social/common';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { Redis } from 'ioredis';

import type { RateLimitFailureMode } from '../config.js';

/**
 * Key prefix complying with both `phase-1-service-contracts.md` (`social:` namespace) and
 * ADR-0003 (`ratelimit:{scope}:{identifier}`).
 */
export const RATE_LIMIT_KEY_PREFIX = 'social:ratelimit';

export type RateLimitScope = 'ip' | 'user';

export interface RateLimitTarget {
  scope: RateLimitScope;
  identifier: string;
}

export interface RateLimitConsumeResult {
  count: number;
  ttlMs: number;
}

export interface RateLimitDecision {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetEpochSeconds: number;
  retryAfterSeconds: number;
  degraded: boolean;
}

export interface RateLimitStore {
  consume(key: string, windowMs: number): Promise<RateLimitConsumeResult>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Atomic fixed-window counter in Redis (`INCR` + `PEXPIRE` + `PTTL` in one round-trip).
 *
 * Also repairs any key that lost its expiry (`ttl < 0`), preventing permanent lockouts if a
 * crash happened mid-window in an external client.
 */
export const FIXED_WINDOW_LUA = `
local current = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if current == 1 or ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return { current, ttl }
`.trim();

/** Format a rate-limit key under the `social:ratelimit:` namespace. */
export function buildRateLimitKey(target: RateLimitTarget): string {
  const safeId = target.identifier.trim().replace(/\s+/g, '_') || 'unknown';
  return `${RATE_LIMIT_KEY_PREFIX}:${target.scope}:${safeId}`;
}

export interface RedisRateLimitStoreOptions {
  redisUrl: string;
  logger?: AppLogger;
  connectTimeoutMs?: number;
}

/** Production Redis-backed store using `ioredis`. */
export class RedisRateLimitStore implements RateLimitStore {
  readonly #client: Redis;
  #closed = false;

  constructor(options: RedisRateLimitStoreOptions) {
    this.#client = new Redis(options.redisUrl, {
      // Fail fast when Redis is unreachable instead of queuing requests in memory forever.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: options.connectTimeoutMs ?? 2_000,
      retryStrategy: (times: number) => Math.min(times * 200, 2_000),
    });

    // Always attach an error listener so transient Redis errors never crash the Node process.
    this.#client.on('error', (err: Error) => {
      options.logger?.warn({ err: { name: err.name, message: err.message } }, 'redis client error');
    });
  }

  async consume(key: string, windowMs: number): Promise<RateLimitConsumeResult> {
    const raw = (await this.#client.eval(
      FIXED_WINDOW_LUA,
      1,
      key,
      String(windowMs),
    )) as [number | string, number | string];

    const count = Number(raw[0]);
    const ttlMs = Number(raw[1]);

    if (!Number.isFinite(count) || !Number.isFinite(ttlMs)) {
      throw new Error('Unexpected Redis rate-limit Lua response');
    }

    return { count, ttlMs: Math.max(0, ttlMs) };
  }

  async ping(): Promise<void> {
    const response = await this.#client.ping();
    if (response !== 'PONG') {
      throw new Error(`Unexpected Redis PING response: ${String(response)}`);
    }
  }

  async close(): Promise<void> {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    try {
      await this.#client.quit();
    } catch {
      this.#client.disconnect();
    }
  }
}

interface MemoryBucket {
  count: number;
  expiresAtMs: number;
}

/** Deterministic in-process store for unit tests (supports injectable clock, zero network I/O). */
export class InMemoryRateLimitStore implements RateLimitStore {
  readonly #buckets = new Map<string, MemoryBucket>();
  readonly #now: () => Date;
  #healthy = true;
  #failConsumeError: Error | null = null;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  setHealthy(healthy: boolean): void {
    this.#healthy = healthy;
  }

  setConsumeError(error: Error | null): void {
    this.#failConsumeError = error;
  }

  async consume(key: string, windowMs: number): Promise<RateLimitConsumeResult> {
    if (this.#failConsumeError) {
      throw this.#failConsumeError;
    }
    if (!this.#healthy) {
      throw new Error('Redis store unavailable');
    }

    const nowMs = this.#now().getTime();
    const existing = this.#buckets.get(key);

    if (!existing || existing.expiresAtMs <= nowMs) {
      const next: MemoryBucket = { count: 1, expiresAtMs: nowMs + windowMs };
      this.#buckets.set(key, next);
      return { count: 1, ttlMs: windowMs };
    }

    existing.count += 1;
    return { count: existing.count, ttlMs: Math.max(0, existing.expiresAtMs - nowMs) };
  }

  async ping(): Promise<void> {
    if (!this.#healthy) {
      throw new Error('Redis store unavailable');
    }
  }

  async close(): Promise<void> {
    this.#buckets.clear();
  }
}

export interface GatewayRateLimiterOptions {
  store: RateLimitStore;
  windowMs: number;
  max: number;
  failureMode: RateLimitFailureMode;
  now?: () => Date;
}

/**
 * Enforces fixed-window rate limits per scope (`ip` or `user`), emits standard `X-RateLimit-*`
 * headers, and throws a 429 `RATE_LIMITED` `AppError` with `Retry-After` when exceeded.
 */
export class GatewayRateLimiter {
  readonly #store: RateLimitStore;
  readonly #windowMs: number;
  readonly #max: number;
  readonly #failureMode: RateLimitFailureMode;
  readonly #now: () => Date;
  #degradedErrors = 0;

  constructor(options: GatewayRateLimiterOptions) {
    this.#store = options.store;
    this.#windowMs = options.windowMs;
    this.#max = options.max;
    this.#failureMode = options.failureMode;
    this.#now = options.now ?? (() => new Date());
  }

  /** Number of times Redis failed during rate-limit checks (ADR-0003 metric counter). */
  get degradedErrors(): number {
    return this.#degradedErrors;
  }

  async enforce(
    request: FastifyRequest,
    reply: FastifyReply,
    target: RateLimitTarget,
  ): Promise<RateLimitDecision> {
    const key = buildRateLimitKey(target);
    const nowMs = this.#now().getTime();

    let result: RateLimitConsumeResult;
    try {
      result = await this.#store.consume(key, this.#windowMs);
    } catch (err: unknown) {
      this.#degradedErrors += 1;
      request.log.warn(
        {
          err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
          scope: target.scope,
          failureMode: this.#failureMode,
          degradedErrors: this.#degradedErrors,
        },
        'rate limit store unavailable',
      );

      if (this.#failureMode === 'fail-closed') {
        throw serviceUnavailable('Rate limit service temporarily unavailable');
      }

      return {
        allowed: true,
        limit: this.#max,
        remaining: this.#max,
        resetEpochSeconds: Math.ceil((nowMs + this.#windowMs) / 1000),
        retryAfterSeconds: 0,
        degraded: true,
      };
    }

    const ttlMs = Math.max(0, result.ttlMs);
    const remaining = Math.max(0, this.#max - result.count);
    const resetEpochSeconds = Math.ceil((nowMs + ttlMs) / 1000);
    const retryAfterSeconds = Math.max(1, Math.ceil(ttlMs / 1000));

    reply.header('x-ratelimit-limit', String(this.#max));
    reply.header('x-ratelimit-remaining', String(remaining));
    reply.header('x-ratelimit-reset', String(resetEpochSeconds));

    if (result.count > this.#max) {
      reply.header('retry-after', String(retryAfterSeconds));
      throw rateLimited('Rate limit exceeded. Please retry later.');
    }

    return {
      allowed: true,
      limit: this.#max,
      remaining,
      resetEpochSeconds,
      retryAfterSeconds: 0,
      degraded: false,
    };
  }
}
