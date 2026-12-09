import type { Queryable } from '../db/pool.js';

/** One unpublished outbox row, as read by the relay. */
export interface OutboxRow {
  event_id: string;
  event_type: string;
  event_version: number | string;
  aggregate_id: string;
  request_id: string;
  producer: string;
  payload: unknown;
  occurred_at: Date | string;
}

export interface OutboxInsert {
  eventId: string;
  eventType: string;
  aggregateId: string;
  requestId: string;
  producer: string;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

export interface OutboxRepository {
  /**
   * Insert an outbox row inside the caller's transaction.
   *
   * Called from the same `withTransaction` block as the `follows` write, which is what makes the
   * outbox transactional: either both the edge and its event commit, or neither does.
   */
  insert(tx: Queryable, event: OutboxInsert): Promise<void>;
  /** Unpublished rows in insertion order (`occurred_at` is the enqueue time). */
  claimUnpublished(db: Queryable, limit: number): Promise<OutboxRow[]>;
  /** Stamp `published_at` after a successful `XADD`; idempotent (`published_at IS NULL` guard). */
  markPublished(db: Queryable, eventIds: readonly string[], publishedAt: Date): Promise<number>;
  /** Test/ops helper: number of rows still waiting to be relayed. */
  countUnpublished(db: Queryable): Promise<number>;
}

export function createOutboxRepository(): OutboxRepository {
  return {
    async insert(tx, event) {
      await tx.query(
        `INSERT INTO outbox_events
           (event_id, event_type, event_version, aggregate_id, request_id, producer, payload, occurred_at)
         VALUES ($1, $2, 1, $3, $4, $5, $6, $7)`,
        [
          event.eventId,
          event.eventType,
          event.aggregateId,
          event.requestId,
          event.producer,
          JSON.stringify(event.payload),
          event.occurredAt.toISOString(),
        ],
      );
    },

    async claimUnpublished(db, limit) {
      const result = await db.query<OutboxRow>(
        `SELECT event_id, event_type, event_version, aggregate_id, request_id, producer, payload, occurred_at
           FROM outbox_events
          WHERE published_at IS NULL
          ORDER BY occurred_at ASC, event_id ASC
          LIMIT $1`,
        [limit],
      );
      return result.rows;
    },

    async markPublished(db, eventIds, publishedAt) {
      if (eventIds.length === 0) {
        return 0;
      }

      const placeholders = eventIds.map((_, index) => `$${index + 2}`).join(', ');
      const result = await db.query(
        `UPDATE outbox_events
            SET published_at = $1
          WHERE published_at IS NULL AND event_id IN (${placeholders})`,
        [publishedAt.toISOString(), ...eventIds],
      );
      return result.rowCount ?? 0;
    },

    async countUnpublished(db) {
      const result = await db.query<{ pending: number | string }>(
        'SELECT count(*)::int AS pending FROM outbox_events WHERE published_at IS NULL',
      );
      return Number(result.rows[0]?.pending ?? 0);
    },
  };
}
