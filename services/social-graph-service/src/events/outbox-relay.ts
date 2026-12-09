import type { AppLogger } from '@social/common';

import type { Database } from '../db/pool.js';
import { createOutboxRepository, type OutboxRepository, type OutboxRow } from '../repositories/outbox-repository.js';
import { buildEventEnvelope, type GraphEventType } from './event-envelope.js';
import type { StreamPublisher } from './stream-publisher.js';

/** Shape of the JSON stored in `outbox_events.payload` (i.e. the envelope `payload` object). */
export type StoredEventPayload = Record<string, unknown>;

export interface OutboxRelayOptions {
  db: Database;
  publisher: StreamPublisher;
  logger?: AppLogger;
  /** Maximum rows relayed per tick (default 100). */
  batchSize?: number;
  /** Injectable clock for deterministic `published_at` assertions. */
  now?: () => Date;
  /** Injectable outbox repository (tests can wrap the real one). */
  repository?: OutboxRepository;
}

export interface RelayTickResult {
  /** Rows read from the outbox this tick. */
  claimed: number;
  /** Rows successfully `XADD`-ed and stamped `published_at`. */
  published: number;
  /** Rows that failed to publish and stay unpublished for the next tick. */
  failed: number;
}

/**
 * Transactional-outbox relay: `outbox_events` → Redis Stream `social:events:v1`.
 *
 * Guarantees (contract §4 + ADR-0003):
 * - the event is enqueued in the SAME database transaction as the business write, so a committed
 *   follow always has its event and an aborted follow never leaks one;
 * - a row is stamped `published_at` ONLY after `XADD` succeeded, so a Redis outage merely delays
 *   the event instead of losing it;
 * - the relay is at-least-once, and consumers dedupe on `eventId` (`processed_events`).
 */
export class OutboxRelay {
  readonly #db: Database;
  readonly #publisher: StreamPublisher;
  readonly #repository: OutboxRepository;
  readonly #logger: AppLogger | undefined;
  readonly #batchSize: number;
  readonly #now: () => Date;
  #timer: ReturnType<typeof setInterval> | undefined;
  #running = false;
  #stopped = false;

  constructor(options: OutboxRelayOptions) {
    this.#db = options.db;
    this.#publisher = options.publisher;
    this.#repository = options.repository ?? createOutboxRepository();
    this.#logger = options.logger;
    this.#batchSize = options.batchSize ?? 100;
    this.#now = options.now ?? (() => new Date());
  }

  /**
   * Convert a stored outbox row back into its envelope v1.
   *
   * The payload JSON is stored verbatim in `outbox_events.payload`, so the relay does not have to
   * understand each event — it only re-attaches the envelope metadata.
   */
  toEnvelope(row: OutboxRow) {
    return buildEventEnvelope({
      eventId: row.event_id,
      eventType: row.event_type as GraphEventType,
      requestId: row.request_id,
      occurredAt: row.occurred_at instanceof Date ? row.occurred_at : new Date(row.occurred_at),
      payload: row.payload as StoredEventPayload,
    });
  }

  /** Publish one batch. Never throws: a failure is logged and retried on the next tick. */
  async tick(): Promise<RelayTickResult> {
    const rows = await this.#repository.claimUnpublished(this.#db, this.#batchSize);
    if (rows.length === 0) {
      return { claimed: 0, published: 0, failed: 0 };
    }

    const publishedIds: string[] = [];
    let failed = 0;

    for (const row of rows) {
      try {
        await this.#publisher.publish(this.toEnvelope(row) as ReturnType<OutboxRelay['toEnvelope']>);
        publishedIds.push(row.event_id);
      } catch (err: unknown) {
        failed += 1;
        this.#logger?.warn(
          {
            err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
            eventId: row.event_id,
            eventType: row.event_type,
          },
          'outbox publish failed — row stays unpublished and will be retried',
        );
      }
    }

    if (publishedIds.length > 0) {
      await this.#repository.markPublished(this.#db, publishedIds, this.#now());
    }

    return { claimed: rows.length, published: publishedIds.length, failed };
  }

  /** Start polling every `intervalMs` (no-op when already started). */
  start(intervalMs: number): void {
    if (this.#timer !== undefined || this.#stopped) {
      return;
    }

    this.#timer = setInterval(() => {
      if (this.#running) {
        return;
      }
      this.#running = true;
      void this.tick()
        .catch((err: unknown) => {
          this.#logger?.error(
            { err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) } },
            'outbox relay tick failed',
          );
        })
        .finally(() => {
          this.#running = false;
        });
    }, intervalMs);
    // Never keep the event loop alive only because of the relay (graceful shutdown must exit).
    this.#timer.unref?.();
  }

  /** Stop polling; safe to call twice. */
  stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }
}
