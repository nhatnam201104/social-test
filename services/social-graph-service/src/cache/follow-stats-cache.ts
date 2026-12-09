import type { AppLogger } from '@social/common';
import { Redis } from 'ioredis';

/**
 * Cache port for the `follow-stats` read model.
 *
 * Hidden behind an interface so unit tests never need a live Redis, and so the service can degrade
 * gracefully (Q5-A: fail-open) when the cache is unavailable.
 */
export interface CacheStore {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** `social:` namespace + graph service + read model (contract §4: never outside `social:`). */
export const FOLLOW_STATS_CACHE_PREFIX = 'social:graph:follow-stats';

/** Cache key of one user's follower/following counters. */
export function followStatsCacheKey(userId: string): string {
  return `${FOLLOW_STATS_CACHE_PREFIX}:${userId}`;
}

export interface RedisCacheStoreOptions {
  redisUrl: string;
  logger?: AppLogger;
  connectTimeoutMs?: number;
}

/** Production cache backed by `ioredis`. */
export class RedisCacheStore implements CacheStore {
  readonly #client: Redis;
  #closed = false;

  constructor(options: RedisCacheStoreOptions) {
    this.#client = new Redis(options.redisUrl, {
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: options.connectTimeoutMs ?? 2_000,
      retryStrategy: (times: number) => Math.min(times * 200, 2_000),
    });

    this.#client.on('error', (err: Error) => {
      options.logger?.warn({ err: { name: err.name, message: err.message } }, 'redis cache client error');
    });
  }

  async get(key: string): Promise<string | null> {
    return this.#client.get(key);
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    if (ttlSeconds <= 0) {
      // TTL 0 means "do not cache" rather than "cache forever" — an infinite counter is worse than
      // a slightly slower read model.
      return;
    }
    await this.#client.set(key, value, 'EX', ttlSeconds);
  }

  async del(key: string): Promise<void> {
    await this.#client.del(key);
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

/** Deterministic in-process cache for unit tests (TTL support + failure injection). */
export class InMemoryCacheStore implements CacheStore {
  readonly #entries = new Map<string, { value: string; expiresAtMs: number }>();
  readonly #now: () => Date;
  #healthy = true;
  #reads = 0;
  #writes = 0;

  constructor(options: { now?: () => Date } = {}) {
    this.#now = options.now ?? (() => new Date());
  }

  get reads(): number {
    return this.#reads;
  }

  get writes(): number {
    return this.#writes;
  }

  get size(): number {
    return this.#entries.size;
  }

  setHealthy(healthy: boolean): void {
    this.#healthy = healthy;
  }

  async get(key: string): Promise<string | null> {
    this.#reads += 1;
    if (!this.#healthy) {
      throw new Error('Redis cache unavailable');
    }

    const entry = this.#entries.get(key);
    if (!entry) {
      return null;
    }
    if (entry.expiresAtMs <= this.#now().getTime()) {
      this.#entries.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlSeconds: number): Promise<void> {
    this.#writes += 1;
    if (!this.#healthy) {
      throw new Error('Redis cache unavailable');
    }
    if (ttlSeconds <= 0) {
      return;
    }
    this.#entries.set(key, {
      value,
      expiresAtMs: this.#now().getTime() + ttlSeconds * 1000,
    });
  }

  async del(key: string): Promise<void> {
    if (!this.#healthy) {
      throw new Error('Redis cache unavailable');
    }
    this.#entries.delete(key);
  }

  async ping(): Promise<void> {
    if (!this.#healthy) {
      throw new Error('Redis cache unavailable');
    }
  }

  async close(): Promise<void> {
    this.#entries.clear();
  }
}
