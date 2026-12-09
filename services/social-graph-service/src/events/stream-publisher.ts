import type { AppLogger } from '@social/common';
import { Redis } from 'ioredis';

import { envelopeToStreamFields, type EventEnvelope } from './event-envelope.js';

/** Main stream name (contract §4). Never construct it ad hoc — import this constant. */
export const EVENTS_STREAM = 'social:events:v1';

/** Dead-letter stream name (contract §4). Producers do not publish here yet, but it is defined. */
export const EVENTS_DLQ_STREAM = 'social:events:v1:dlq';

/** Approximate trim so the stream cannot grow without bound (contract §4: `MAXLEN ~ 100000`). */
export const EVENTS_STREAM_MAX_LEN = 100_000;

/**
 * Publish port.
 *
 * Keeping Redis behind this one-method interface is what lets the outbox relay, the service and the
 * tests share a single contract without a live Redis server (Q2-A keeps the helper local to this
 * service, but the seam is the same one `@social/service-kit` will adopt in Đợt 3).
 */
export interface StreamPublisher {
  /** `XADD` the envelope and resolve with the generated stream entry id. */
  publish(envelope: EventEnvelope<unknown>): Promise<string>;
  /** Connectivity probe used by `/ready`. */
  ping(): Promise<void>;
  close(): Promise<void>;
}

export interface RedisStreamPublisherOptions {
  redisUrl: string;
  logger?: AppLogger;
  connectTimeoutMs?: number;
  stream?: string;
  maxLen?: number;
}

/** Production publisher backed by `ioredis` (`XADD social:events:v1 MAXLEN ~ 100000 …`). */
export class RedisStreamPublisher implements StreamPublisher {
  readonly #client: Redis;
  readonly #stream: string;
  readonly #maxLen: number;
  #closed = false;

  constructor(options: RedisStreamPublisherOptions) {
    this.#stream = options.stream ?? EVENTS_STREAM;
    this.#maxLen = options.maxLen ?? EVENTS_STREAM_MAX_LEN;
    this.#client = new Redis(options.redisUrl, {
      // Fail fast instead of queuing commands forever when Redis is unreachable: the relay keeps
      // the outbox row and retries on the next tick, which is exactly the at-least-once contract.
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: options.connectTimeoutMs ?? 2_000,
      retryStrategy: (times: number) => Math.min(times * 200, 2_000),
    });

    // Always attach an error listener so transient Redis errors never crash the Node process.
    this.#client.on('error', (err: Error) => {
      options.logger?.warn({ err: { name: err.name, message: err.message } }, 'redis stream client error');
    });
  }

  async publish(envelope: EventEnvelope<unknown>): Promise<string> {
    const fields = envelopeToStreamFields(envelope);
    const args: string[] = [
      this.#stream,
      'MAXLEN',
      '~',
      String(this.#maxLen),
      '*',
    ];
    for (const [key, value] of Object.entries(fields)) {
      args.push(key, value);
    }

    const entryId = await this.#client.xadd(...(args as [string, ...string[]]));
    if (typeof entryId !== 'string' || entryId.length === 0) {
      throw new Error('Unexpected Redis XADD response');
    }
    return entryId;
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

/** One captured `XADD`, used by the in-memory publisher for assertions. */
export interface PublishedEntry {
  stream: string;
  entryId: string;
  fields: Record<string, string>;
}

/** Deterministic in-process publisher for unit tests (records entries, supports failure injection). */
export class InMemoryStreamPublisher implements StreamPublisher {
  readonly #entries: PublishedEntry[] = [];
  #failWith: Error | null = null;
  #failed = false;
  #healthy = true;
  #sequence = 0;

  /** Every published stream entry, in publish order. */
  get entries(): readonly PublishedEntry[] {
    return this.#entries;
  }

  /** Force the next publish (or every publish) to throw, simulating a Redis outage. */
  failNextPublish(error: Error = new Error('Redis stream unavailable')): void {
    this.#failWith = error;
    this.#failed = false;
  }

  /** Fail every publish from now on (`true`) or recover (`false`). */
  setPublishingAvailable(available: boolean): void {
    this.#healthy = available;
  }

  setHealthy(healthy: boolean): void {
    this.#healthy = healthy;
  }

  async publish(envelope: EventEnvelope<unknown>): Promise<string> {
    if (!this.#healthy) {
      throw new Error('Redis stream unavailable');
    }
    if (this.#failWith && !this.#failed) {
      this.#failed = true;
      throw this.#failWith;
    }

    this.#sequence += 1;
    const entryId = `${Date.now()}-${this.#sequence}`;
    this.#entries.push({
      stream: EVENTS_STREAM,
      entryId,
      fields: envelopeToStreamFields(envelope),
    });
    return entryId;
  }

  async ping(): Promise<void> {
    if (!this.#healthy) {
      throw new Error('Redis stream unavailable');
    }
  }

  async close(): Promise<void> {
    this.#entries.length = 0;
  }
}
