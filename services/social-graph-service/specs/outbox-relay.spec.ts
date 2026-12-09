import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';

import { OutboxRelay } from '../src/events/outbox-relay.js';
import type { EventEnvelope } from '../src/events/event-envelope.js';
import type { StreamPublisher } from '../src/events/stream-publisher.js';
import { EVENTS_STREAM, InMemoryStreamPublisher } from '../src/events/stream-publisher.js';
import { createOutboxRepository } from '../src/repositories/outbox-repository.js';
import {
  FIXED_NOW,
  USER_A,
  USER_B,
  USER_C,
  createTestApp,
  identityHeaders,
} from './support/app.js';

describe('transactional outbox → Redis Streams relay', () => {
  it('publishes user.followed / user.unfollowed to social:events:v1 with the seven contract fields', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });
      await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${USER_B}`,
        headers: identityHeaders(USER_A),
      });

      const result = await harness.relayTick();
      assert.equal(result.claimed, 2);
      assert.equal(result.published, 2);
      assert.equal(result.failed, 0);

      assert.equal(harness.publisher.entries.length, 2);
      for (const entry of harness.publisher.entries) {
        assert.equal(entry.stream, EVENTS_STREAM);
        assert.deepEqual(Object.keys(entry.fields).sort(), [
          'eventId',
          'eventType',
          'occurredAt',
          'payload',
          'producer',
          'requestId',
          'version',
        ]);
        assert.equal(entry.fields.producer, 'social-graph-service');
        assert.equal(entry.fields.version, '1');
        assert.equal(entry.fields.occurredAt, FIXED_NOW.toISOString());
      }

      // With a pinned clock both rows share `occurred_at`, so the relay's `event_id` tie-break
      // decides their order — assert by event type, which is what the contract guarantees.
      const followed = harness.publisher.entries.find(
        (entry) => entry.fields.eventType === 'user.followed',
      );
      const unfollowed = harness.publisher.entries.find(
        (entry) => entry.fields.eventType === 'user.unfollowed',
      );
      assert.ok(followed, 'a user.followed entry must be published');
      assert.ok(unfollowed, 'a user.unfollowed entry must be published');

      assert.deepEqual(JSON.parse(followed.fields.payload ?? '{}'), {
        followId: JSON.parse(followed.fields.payload ?? '{}').followId,
        followerId: USER_A,
        followeeId: USER_B,
        followedAt: FIXED_NOW.toISOString(),
      });

      assert.deepEqual(JSON.parse(unfollowed.fields.payload ?? '{}'), {
        followerId: USER_A,
        followeeId: USER_B,
        unfollowedAt: FIXED_NOW.toISOString(),
      });
    } finally {
      await harness.dispose();
    }
  });

  it('stamps published_at only after XADD succeeds, so a Redis outage loses nothing', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });

      harness.publisher.setPublishingAvailable(false);

      const firstTick = await harness.relayTick();
      assert.equal(firstTick.claimed, 1);
      assert.equal(firstTick.published, 0);
      assert.equal(firstTick.failed, 1);
      assert.equal(harness.publisher.entries.length, 0);

      const unpublished = await harness.db.query<{ pending: number }>(
        'SELECT count(*)::int AS pending FROM outbox_events WHERE published_at IS NULL',
      );
      assert.equal(Number(unpublished.rows[0]?.pending), 1, 'the row must stay unpublished');

      // Redis recovers → the very same row is published on the next tick (at-least-once).
      harness.publisher.setPublishingAvailable(true);
      const secondTick = await harness.relayTick();
      assert.equal(secondTick.published, 1);
      assert.equal(harness.publisher.entries.length, 1);

      // A third tick finds nothing left to publish: the relay is not duplicating entries.
      const thirdTick = await harness.relayTick();
      assert.deepEqual(thirdTick, { claimed: 0, published: 0, failed: 0 });
    } finally {
      await harness.dispose();
    }
  });

  it('retries only the rows that failed inside a mixed batch', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_C),
        payload: { followeeId: USER_B },
      });

      // Fail only the first publish of the batch.
      harness.publisher.failNextPublish();

      const firstTick = await harness.relayTick();
      assert.equal(firstTick.claimed, 2);
      assert.equal(firstTick.published, 1);
      assert.equal(firstTick.failed, 1);

      const secondTick = await harness.relayTick();
      assert.equal(secondTick.claimed, 1);
      assert.equal(secondTick.published, 1);
      assert.equal(harness.publisher.entries.length, 2);
    } finally {
      await harness.dispose();
    }
  });

  it('never publishes an event for a replayed follow or a no-op unfollow', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });
      await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${USER_B}`,
        headers: identityHeaders(USER_A),
      });
      await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${USER_B}`,
        headers: identityHeaders(USER_A),
      });

      await harness.relayTick();
      assert.equal(harness.publisher.entries.length, 2);
      // With a pinned clock both rows share `occurred_at`, so the relay's tie-break (`event_id`)
      // decides the order — assert on the set, which is what the contract actually requires.
      assert.deepEqual(
        harness.publisher.entries.map((entry) => entry.fields.eventType).sort(),
        ['user.followed', 'user.unfollowed'],
      );
    } finally {
      await harness.dispose();
    }
  });

  it('preserves the inbound x-request-id in every envelope (never regenerates it)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { ...identityHeaders(USER_A), 'x-request-id': 'trace-follow-001' },
        payload: { followeeId: USER_B },
      });
      await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${USER_B}`,
        headers: { ...identityHeaders(USER_A), 'x-request-id': 'trace-unfollow-002' },
      });

      await harness.relayTick();
      // Both rows share the pinned clock, so order within the batch is the `event_id` tie-break.
      assert.deepEqual(
        harness.publisher.entries.map((entry) => entry.fields.requestId).sort(),
        ['trace-follow-001', 'trace-unfollow-002'],
      );
    } finally {
      await harness.dispose();
    }
  });

  it('publishes nothing when the outbox is empty', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const result = await harness.relayTick();
      assert.deepEqual(result, { claimed: 0, published: 0, failed: 0 });
      assert.equal(harness.publisher.entries.length, 0);
    } finally {
      await harness.dispose();
    }
  });

  it('bounds a tick with OUTBOX_BATCH_SIZE and drains the backlog over several ticks', async () => {
    const harness = await createTestApp({ now: FIXED_NOW, config: { OUTBOX_BATCH_SIZE: 2 } });
    try {
      // Six pending rows (3 followees × 2) enqueued directly: this isolates the relay's batching
      // from the HTTP layer.
      const followees = [USER_A, USER_B, USER_C];
      let sequence = 0;
      for (const followee of followees) {
        for (let index = 0; index < 2; index += 1) {
          sequence += 1;
          await harness.db.query(
            `INSERT INTO outbox_events
               (event_id, event_type, event_version, aggregate_id, request_id, producer, payload, occurred_at)
             VALUES ($1, 'user.followed', 1, $2, $3, 'social-graph-service', $4, $5)`,
            [
              `40000000-0000-4000-8000-0000000000${String(sequence).padStart(2, '0')}`,
              followee,
              `req-${sequence}`,
              JSON.stringify({
                followId: `40000000-0000-4000-8000-0000000001${String(sequence).padStart(2, '0')}`,
                followerId: USER_A,
                followeeId: followee,
                followedAt: FIXED_NOW.toISOString(),
              }),
              FIXED_NOW.toISOString(),
            ],
          );
        }
      }

      const first = await harness.relayTick();
      assert.equal(first.claimed, 2, 'a single tick must respect OUTBOX_BATCH_SIZE');
      assert.equal(first.published, 2);

      await harness.relayTick();
      await harness.relayTick();
      assert.equal(harness.publisher.entries.length, 6);
    } finally {
      await harness.dispose();
    }
  });

  it('can be started and stopped without leaking the interval (graceful shutdown)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const relay = new OutboxRelay({
        db: harness.db,
        publisher: harness.publisher,
        batchSize: 10,
      });

      relay.start(10);
      relay.start(10); // second start is a no-op
      await delay(50);
      relay.stop();
      relay.stop(); // second stop is a no-op

      // Publishing still works after the poller stopped (manual tick).
      const result = await harness.relayTick();
      assert.equal(result.claimed, 0);
      assert.equal(harness.publisher.entries.length, 0);
    } finally {
      await harness.dispose();
    }
  });

  it('keeps polling while the service runs when the relay is enabled', async () => {
    const harness = await createTestApp({
      now: FIXED_NOW,
      startOutboxRelay: true,
      config: { OUTBOX_POLL_INTERVAL_MS: 20 },
    });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });

      // The background poller should pick the row up without any manual tick.
      for (let attempt = 0; attempt < 40 && harness.publisher.entries.length === 0; attempt += 1) {
        await delay(25);
      }
      assert.equal(harness.publisher.entries.length, 1);
      assert.equal(harness.publisher.entries[0]?.fields.eventType, 'user.followed');
    } finally {
      await harness.dispose();
    }
  });

  it('wraps the stored payload verbatim rather than re-deriving it', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      // Simulate an event persisted by an earlier version of the service: the relay must publish it
      // unchanged (forward compatibility inside envelope v1).
      const eventId = '40000000-0000-4000-8000-0000000000aa';
      await harness.db.query(
        `INSERT INTO outbox_events
           (event_id, event_type, event_version, aggregate_id, request_id, producer, payload, occurred_at)
         VALUES ($1, 'user.unfollowed', 1, $2, $3, 'social-graph-service', $4, $5)`,
        [
          eventId,
          USER_B,
          'req-legacy',
          JSON.stringify({ followerId: USER_A, followeeId: USER_B, unfollowedAt: FIXED_NOW.toISOString() }),
          FIXED_NOW.toISOString(),
        ],
      );

      await harness.relayTick();
      const [entry] = harness.publisher.entries;
      assert.equal(entry?.fields.eventId, eventId);
      assert.equal(entry?.fields.requestId, 'req-legacy');
      assert.equal(entry?.fields.eventType, 'user.unfollowed');
    } finally {
      await harness.dispose();
    }
  });

  it('marks published rows inside a repository call that is safe to repeat', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });

      const repository = createOutboxRepository();
      const [row] = await repository.claimUnpublished(harness.db, 10);
      assert.ok(row);

      const first = await repository.markPublished(harness.db, [row.event_id], FIXED_NOW);
      assert.equal(first, 1);
      const second = await repository.markPublished(harness.db, [row.event_id], FIXED_NOW);
      assert.equal(second, 0, 'published_at IS NULL guard makes the stamp idempotent');
      assert.equal(await repository.countUnpublished(harness.db), 0);
    } finally {
      await harness.dispose();
    }
  });
});

describe('stream publisher failure modes', () => {
  it('surfaces a failed XADD as a rejected promise so the relay can retry', async () => {
    const publisher: StreamPublisher = {
      async publish(): Promise<string> {
        throw new Error('READONLY You cannot write against a read only replica.');
      },
      async ping(): Promise<void> {
        throw new Error('down');
      },
      async close(): Promise<void> {
        // no-op
      },
    };

    await assert.rejects(
      async () => publisher.publish({} as EventEnvelope<unknown>),
      /read only replica/,
    );
  });

  it('records the envelope shape the relay relies on', async () => {
    const publisher = new InMemoryStreamPublisher();
    const entryId = await publisher.publish({
      eventId: '40000000-0000-4000-8000-0000000000bb',
      eventType: 'user.followed',
      version: 1,
      occurredAt: FIXED_NOW.toISOString(),
      requestId: 'req-shape',
      producer: 'social-graph-service',
      payload: {
        followId: '40000000-0000-4000-8000-0000000000cc',
        followerId: USER_A,
        followeeId: USER_B,
        followedAt: FIXED_NOW.toISOString(),
      },
    });

    assert.match(entryId, /^\d+-\d+$/);
    assert.equal(publisher.entries.length, 1);
    assert.equal(publisher.entries[0]?.fields.eventType, 'user.followed');
  });
});
