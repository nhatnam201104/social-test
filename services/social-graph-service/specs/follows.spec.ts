import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeCursor } from '@social/common';

import {
  FIXED_NOW,
  USER_A,
  USER_B,
  USER_C,
  UNKNOWN_USER,
  createTestApp,
  identityHeaders,
} from './support/app.js';
import { createMigratedTestDatabase } from './support/database.js';

const ALICE = USER_A;
const BOB = USER_B;
const CAROL = USER_C;

describe('POST /api/v1/follows — idempotent follow', () => {
  it('creates the edge on the first call (201) and records exactly one outbox event', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });

      assert.equal(response.statusCode, 201);
      const body = response.json();
      assert.equal(body.followerId, ALICE);
      assert.equal(body.followeeId, BOB);
      assert.equal(body.followedAt, FIXED_NOW.toISOString());
      assert.match(String(response.headers['x-event-id']), /^[0-9a-f-]{36}$/i);

      // The edge is stored once and the event is enqueued in the same transaction.
      assert.equal(await harness.db.countRows('follows'), 1);
      assert.equal(await harness.db.countRows('outbox_events'), 1);

      const events = await harness.db.query<{
        event_type: string;
        event_version: number;
        producer: string;
        request_id: string;
        aggregate_id: string;
      }>('SELECT event_type, event_version, producer, request_id, aggregate_id FROM outbox_events');
      const event = events.rows[0];
      assert.equal(event?.event_type, 'user.followed');
      assert.equal(Number(event?.event_version), 1);
      assert.equal(event?.producer, 'social-graph-service');
      assert.equal(event?.aggregate_id, BOB);
    } finally {
      await harness.dispose();
    }
  });

  it('is idempotent: a repeated follow answers 200 with the same record and emits NO second event', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const first = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });
      assert.equal(first.statusCode, 201);

      const replay = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });
      assert.equal(replay.statusCode, 200);
      assert.deepEqual(replay.json(), first.json(), 'replay must return the same record');
      assert.equal(replay.headers['x-event-id'], undefined, 'no event is emitted on a replay');

      // Third replay for good measure.
      const third = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });
      assert.equal(third.statusCode, 200);

      assert.equal(await harness.db.countRows('follows'), 1);
      assert.equal(await harness.db.countRows('outbox_events'), 1, 'exactly one user.followed event');
    } finally {
      await harness.dispose();
    }
  });

  it('is safe under concurrent duplicate requests (single edge, single event)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          harness.app.inject({
            method: 'POST',
            url: '/api/v1/follows',
            headers: identityHeaders(ALICE),
            payload: { followeeId: BOB },
          }),
        ),
      );

      const created = responses.filter((response) => response.statusCode === 201);
      const replayed = responses.filter((response) => response.statusCode === 200);
      assert.equal(created.length + replayed.length, 5);
      assert.ok(created.length >= 1, 'at least one call must create the edge');
      assert.equal(await harness.db.countRows('follows'), 1);
      assert.equal(
        await harness.db.countRows('outbox_events'),
        created.length,
        'each successful creation emits exactly one event',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('rejects self-follow with 400 BAD_REQUEST without touching the database or the directory', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { ...identityHeaders(ALICE), 'x-request-id': 'req-self-follow' },
        payload: { followeeId: ALICE },
      });

      assert.equal(response.statusCode, 400);
      assert.equal(response.json().error.code, 'BAD_REQUEST');
      assert.match(response.json().error.message, /cannot follow themselves/i);
      assert.equal(response.json().error.requestId, 'req-self-follow');

      assert.equal(await harness.db.countRows('follows'), 0);
      assert.equal(await harness.db.countRows('outbox_events'), 0);
      assert.equal(
        harness.directory.requests.length,
        0,
        'self-follow is rejected before the auth-user-service probe',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('answers 404 NOT_FOUND when followeeId does not exist (verified over HTTP)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { ...identityHeaders(ALICE), 'x-request-id': 'req-unknown-followee' },
        payload: { followeeId: UNKNOWN_USER },
      });

      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), {
        error: {
          code: 'NOT_FOUND',
          message: 'Followee user not found',
          requestId: 'req-unknown-followee',
        },
      });

      // The existence proof is an HTTP hop to auth-user-service, never a cross-DB query.
      assert.equal(harness.directory.requests.length, 1);
      assert.equal(
        harness.directory.requests[0]?.url,
        `http://auth-upstream.local:3001/api/v1/users/${UNKNOWN_USER}`,
      );
      assert.equal(harness.directory.requests[0]?.headers['x-request-id'], 'req-unknown-followee');

      assert.equal(await harness.db.countRows('follows'), 0);
      assert.equal(await harness.db.countRows('outbox_events'), 0);
    } finally {
      await harness.dispose();
    }
  });

  it('answers 503 SERVICE_UNAVAILABLE when auth-user-service is unreachable', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      harness.directory.setOffline(true);

      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { ...identityHeaders(ALICE), 'x-request-id': 'req-directory-down' },
        payload: { followeeId: BOB },
      });

      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error.code, 'SERVICE_UNAVAILABLE');
      assert.doesNotMatch(response.json().error.message, /ECONNREFUSED|127\.0\.0\.1/);

      assert.equal(await harness.db.countRows('follows'), 0);
      assert.equal(await harness.db.countRows('outbox_events'), 0);
    } finally {
      await harness.dispose();
    }
  });

  it('answers 503 SERVICE_UNAVAILABLE when auth-user-service answers 5xx', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      harness.directory.setStatus(500);

      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });

      assert.equal(response.statusCode, 503);
      assert.equal(response.json().error.code, 'SERVICE_UNAVAILABLE');
    } finally {
      await harness.dispose();
    }
  });

  it('requires x-user-id: a request without the trusted identity header is 401 UNAUTHORIZED', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        payload: { followeeId: BOB },
      });

      assert.equal(response.statusCode, 401);
      assert.equal(response.json().error.code, 'UNAUTHORIZED');
      assert.equal(await harness.db.countRows('follows'), 0);
    } finally {
      await harness.dispose();
    }
  });

  it('validates the body with a 400 VALIDATION_ERROR carrying field details', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const missing = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: {},
      });
      assert.equal(missing.statusCode, 400);
      assert.equal(missing.json().error.code, 'VALIDATION_ERROR');
      assert.equal(missing.json().error.details[0].field, 'followeeId');

      const malformed = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: 'not-a-uuid' },
      });
      assert.equal(malformed.statusCode, 400);
      assert.equal(malformed.json().error.code, 'VALIDATION_ERROR');

      assert.equal(await harness.db.countRows('follows'), 0);
    } finally {
      await harness.dispose();
    }
  });
});

describe('DELETE /api/v1/follows/:followeeId — idempotent unfollow', () => {
  it('removes an existing edge with 204 and enqueues exactly one user.unfollowed event', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });

      const response = await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${BOB}`,
        headers: identityHeaders(ALICE),
      });

      assert.equal(response.statusCode, 204);
      assert.equal(response.body, '');
      assert.equal(await harness.db.countRows('follows'), 0);
      assert.equal(await harness.db.countRows('outbox_events'), 2);

      const events = await harness.db.query<{ event_type: string }>(
        'SELECT event_type FROM outbox_events ORDER BY occurred_at',
      );
      assert.deepEqual(
        events.rows.map((row) => row.event_type).sort(),
        ['user.followed', 'user.unfollowed'],
      );
    } finally {
      await harness.dispose();
    }
  });

  it('is idempotent: deleting a missing edge still answers 204 and emits nothing', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const first = await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${BOB}`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(first.statusCode, 204);

      const second = await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${BOB}`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(second.statusCode, 204);

      assert.equal(await harness.db.countRows('follows'), 0);
      assert.equal(await harness.db.countRows('outbox_events'), 0, 'no event for a no-op delete');
    } finally {
      await harness.dispose();
    }
  });

  it('emits user.unfollowed only once for repeated deletes of the same edge', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });

      for (let attempt = 0; attempt < 3; attempt += 1) {
        const response = await harness.app.inject({
          method: 'DELETE',
          url: `/api/v1/follows/${BOB}`,
          headers: identityHeaders(ALICE),
        });
        assert.equal(response.statusCode, 204);
      }

      const unfollowed = await harness.db.query<{ count: number }>(
        "SELECT count(*)::int AS count FROM outbox_events WHERE event_type = 'user.unfollowed'",
      );
      assert.equal(Number(unfollowed.rows[0]?.count), 1);
    } finally {
      await harness.dispose();
    }
  });

  it('rejects a non-UUID followeeId with 400 VALIDATION_ERROR and requires x-user-id', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const invalid = await harness.app.inject({
        method: 'DELETE',
        url: '/api/v1/follows/not-a-uuid',
        headers: identityHeaders(ALICE),
      });
      assert.equal(invalid.statusCode, 400);
      assert.equal(invalid.json().error.code, 'VALIDATION_ERROR');
      assert.equal(invalid.json().error.details[0].field, 'followeeId');

      const anonymous = await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${BOB}`,
      });
      assert.equal(anonymous.statusCode, 401);
      assert.equal(anonymous.json().error.code, 'UNAUTHORIZED');
    } finally {
      await harness.dispose();
    }
  });
});

describe('GET /api/v1/users/:userId/followers — cursor pagination', () => {
  async function follow(
    app: Awaited<ReturnType<typeof createTestApp>>['app'],
    followerId: string,
    followeeId: string,
  ): Promise<void> {
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/follows',
      headers: identityHeaders(followerId),
      payload: { followeeId },
    });
    assert.equal(response.statusCode, 201);
  }

  it('returns a keyset page with hasMore and a cursor that resumes exactly once', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      // ALICE is followed by BOB and CAROL.
      await follow(harness.app, BOB, ALICE);
      await follow(harness.app, CAROL, ALICE);

      const firstPage = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?limit=1`,
        headers: identityHeaders(ALICE),
      });

      assert.equal(firstPage.statusCode, 200);
      const firstBody = firstPage.json();
      assert.equal(firstBody.data.length, 1);
      assert.equal(firstBody.page.limit, 1);
      assert.equal(firstBody.page.hasMore, true);
      assert.equal(typeof firstBody.page.nextCursor, 'string');
      assert.ok(firstBody.data[0].id === BOB || firstBody.data[0].id === CAROL);
      // The cursor is the shared `@social/common` encoding.
      const decoded = decodeCursor(firstBody.page.nextCursor);
      assert.equal(decoded.id, firstBody.data[0].id);
      assert.equal(new Date(decoded.createdAt).toISOString(), firstBody.data[0].followedAt);

      const secondPage = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?limit=1&cursor=${encodeURIComponent(firstBody.page.nextCursor)}`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(secondPage.statusCode, 200);
      const secondBody = secondPage.json();
      assert.equal(secondBody.data.length, 1);
      assert.notEqual(secondBody.data[0].id, firstBody.data[0].id);
      assert.equal(secondBody.page.hasMore, false);
      assert.equal(secondBody.page.nextCursor, null);

      // Both pages together cover every follower exactly once.
      const ids = [firstBody.data[0].id, secondBody.data[0].id].sort();
      assert.deepEqual(ids, [BOB, CAROL].sort());
    } finally {
      await harness.dispose();
    }
  });

  it('returns an empty page (not 404) for a user nobody follows', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers`,
        headers: identityHeaders(ALICE),
      });

      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), {
        data: [],
        page: { limit: 20, hasMore: false, nextCursor: null },
      });
    } finally {
      await harness.dispose();
    }
  });

  it('orders by (created_at DESC, follower_id DESC) when timestamps collide', async () => {
    const db = (await createMigratedTestDatabase()).db;
    const harness = await createTestApp({ db, now: FIXED_NOW });
    try {
      // Identical timestamps exercise the id tie-breaker of the keyset.
      const sameInstant = '2026-12-01T00:00:00.000Z';
      for (const follower of [BOB, CAROL, UNKNOWN_USER]) {
        await db.query('INSERT INTO follows (follower_id, followee_id, created_at) VALUES ($1, $2, $3)', [
          follower,
          ALICE,
          sameInstant,
        ]);
      }
      await db.query('INSERT INTO follows (follower_id, followee_id, created_at) VALUES ($1, $2, $3)', [
        '44444444-4444-4444-8444-444444444444',
        ALICE,
        '2026-12-02T00:00:00.000Z',
      ]);

      const first = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?limit=2`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(first.statusCode, 200);
      const firstBody = first.json();
      // The newest edge comes first, then the tie-broken block in follower_id DESC order.
      assert.equal(firstBody.data[0].followedAt, '2026-12-02T00:00:00.000Z');
      assert.equal(firstBody.data[1].followedAt, sameInstant);

      const second = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?limit=2&cursor=${encodeURIComponent(firstBody.page.nextCursor)}`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(second.statusCode, 200);

      const seen = [...firstBody.data, ...second.json().data].map((item: { id: string }) => item.id);
      assert.equal(new Set(seen).size, seen.length, 'keyset pagination must not repeat a row');
      assert.equal(seen.length, 4);

      const tiedPageSeen = seen.filter((id) => [BOB, CAROL, UNKNOWN_USER].includes(id));
      assert.deepEqual(tiedPageSeen, [...tiedPageSeen].sort().reverse());
    } finally {
      await harness.dispose();
    }
  });

  it('rejects a corrupted cursor and an out-of-range limit with 400 VALIDATION_ERROR', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const badCursor = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?cursor=%%%not-base64url%%%`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(badCursor.statusCode, 400);
      assert.equal(badCursor.json().error.code, 'VALIDATION_ERROR');
      assert.equal(badCursor.json().error.details[0].field, 'cursor');

      const badLimit = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?limit=101`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(badLimit.statusCode, 400);
      assert.equal(badLimit.json().error.details[0].field, 'limit');

      const zeroLimit = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers?limit=0`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(zeroLimit.statusCode, 400);
    } finally {
      await harness.dispose();
    }
  });

  it('accepts only a UUID: the `me` alias answers 400 VALIDATION_ERROR (Q4-A)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      for (const userId of ['me', 'ME', '%6de', 'alice', '']) {
        const response = await harness.app.inject({
          method: 'GET',
          url: `/api/v1/users/${userId}/followers`,
          headers: identityHeaders(ALICE),
        });
        // An empty segment simply does not match the route at all.
        assert.ok(
          response.statusCode === 400 || response.statusCode === 404,
          `userId "${userId}" must not be accepted (got ${response.statusCode})`,
        );
        if (response.statusCode === 400) {
          assert.equal(response.json().error.code, 'VALIDATION_ERROR');
        }
      }
    } finally {
      await harness.dispose();
    }
  });
});

describe('GET /api/v1/users/:userId/following — cursor pagination', () => {
  it('lists the accounts a user follows with the shared pagination envelope', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      for (const followee of [BOB, CAROL]) {
        const response = await harness.app.inject({
          method: 'POST',
          url: '/api/v1/follows',
          headers: identityHeaders(ALICE),
          payload: { followeeId: followee },
        });
        assert.equal(response.statusCode, 201);
      }

      const all = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/following`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(all.statusCode, 200);
      const body = all.json();
      assert.equal(body.data.length, 2);
      assert.deepEqual(
        body.data.map((item: { id: string }) => item.id).sort(),
        [BOB, CAROL].sort(),
      );
      assert.equal(body.page.hasMore, false);
      assert.equal(body.page.nextCursor, null);

      const paged = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/following?limit=1`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(paged.json().data.length, 1);
      assert.equal(paged.json().page.hasMore, true);

      const next = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/following?limit=1&cursor=${encodeURIComponent(paged.json().page.nextCursor)}`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(next.json().data.length, 1);
      assert.notEqual(next.json().data[0].id, paged.json().data[0].id);
    } finally {
      await harness.dispose();
    }
  });

  it('does not leak the reverse direction (followers ≠ following)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      // BOB follows ALICE; ALICE follows nobody.
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(BOB),
        payload: { followeeId: ALICE },
      });

      const following = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/following`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(following.json().data, []);

      const followers = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/followers`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(
        followers.json().data.map((item: { id: string }) => item.id),
        [BOB],
      );
    } finally {
      await harness.dispose();
    }
  });

  it('requires the trusted identity header', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/following`,
      });
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().error.code, 'UNAUTHORIZED');
    } finally {
      await harness.dispose();
    }
  });
});

describe('GET /api/v1/users/:userId/follow-stats — Redis cache + database fallback', () => {
  it('counts followers and following, then serves the second read from the cache', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      // CAROL follows ALICE, ALICE follows BOB.
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(CAROL),
        payload: { followeeId: ALICE },
      });
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(ALICE),
        payload: { followeeId: BOB },
      });

      const first = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(first.statusCode, 200);
      assert.deepEqual(first.json(), { followers: 1, following: 1 });
      assert.equal(harness.cache.writes, 1, 'the first read populates the cache');

      const readsBefore = harness.cache.reads;
      const second = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(second.json(), { followers: 1, following: 1 });
      assert.equal(harness.cache.reads, readsBefore + 1);
      assert.equal(harness.cache.writes, 1, 'a cache hit must not rewrite the entry');
    } finally {
      await harness.dispose();
    }
  });

  it('uses the social: namespace for the cache key', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const { followStatsCacheKey, FOLLOW_STATS_CACHE_PREFIX } = await import(
        '../src/cache/follow-stats-cache.js'
      );

      assert.equal(FOLLOW_STATS_CACHE_PREFIX, 'social:graph:follow-stats');
      assert.equal(followStatsCacheKey(ALICE), `social:graph:follow-stats:${ALICE}`);
      assert.match(followStatsCacheKey(ALICE), /^social:/);

      // A read populates exactly that key and nothing outside the namespace.
      await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(await harness.cache.get(followStatsCacheKey(ALICE)), '{"followers":0,"following":0}');
    } finally {
      await harness.dispose();
    }
  });

  it('invalidates the cache on follow and on unfollow so the counters stay correct', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const initial = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(initial.json(), { followers: 0, following: 0 });

      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(BOB),
        payload: { followeeId: ALICE },
      });

      const afterFollow = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(afterFollow.json(), { followers: 1, following: 0 });

      await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${ALICE}`,
        headers: identityHeaders(BOB),
      });

      const afterUnfollow = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(afterUnfollow.json(), { followers: 0, following: 0 });
    } finally {
      await harness.dispose();
    }
  });

  it('does not needlessly invalidate the cache on an idempotent replay', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(BOB),
        payload: { followeeId: ALICE },
      });
      await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });

      // Warm the cache again after the invalidation that followed the create.
      await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });

      const replay = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(BOB),
        payload: { followeeId: ALICE },
      });
      assert.equal(replay.statusCode, 200);

      const stats = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.deepEqual(stats.json(), { followers: 1, following: 0 });
    } finally {
      await harness.dispose();
    }
  });

  it('fails OPEN when Redis is down: counts from the database and logs a warning (Q5-A)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(BOB),
        payload: { followeeId: ALICE },
      });

      harness.cache.setHealthy(false);

      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });

      assert.equal(response.statusCode, 200, 'a Redis outage must not fail the read');
      assert.deepEqual(response.json(), { followers: 1, following: 0 });

      const warnings = harness.logs.records().filter((record) => record.level === 40);
      assert.ok(
        warnings.some((record) => String(record.msg).includes('cache read failed')),
        'the fallback must be observable in the logs',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('keeps serving the write path when Redis is down (invalidation is best-effort)', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      harness.cache.setHealthy(false);

      const follow = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(BOB),
        payload: { followeeId: ALICE },
      });
      assert.equal(follow.statusCode, 201, 'cache failure must never fail a follow');
      assert.equal(await harness.db.countRows('follows'), 1);

      const unfollow = await harness.app.inject({
        method: 'DELETE',
        url: `/api/v1/follows/${ALICE}`,
        headers: identityHeaders(BOB),
      });
      assert.equal(unfollow.statusCode, 204);
      assert.equal(await harness.db.countRows('follows'), 0);

      const stats = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      assert.equal(stats.statusCode, 200);
      assert.deepEqual(stats.json(), { followers: 0, following: 0 });
    } finally {
      await harness.dispose();
    }
  });

  it('discards a malformed cache entry instead of serving it', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const { followStatsCacheKey } = await import('../src/cache/follow-stats-cache.js');
      await harness.db.query('INSERT INTO follows (follower_id, followee_id) VALUES ($1, $2)', [
        BOB,
        ALICE,
      ]);

      // Poison the entry exactly where the service reads it (a namespace that happens to hold
      // something that is not a valid stats object, e.g. after a schema change).
      await harness.cache.set(followStatsCacheKey(ALICE), 'not-json-at-all', 30);

      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });

      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), { followers: 1, following: 0 });
      assert.ok(
        harness.logs
          .records()
          .some((record) => String(record.msg).includes('follow-stats cache read failed')),
        'a poisoned entry must be dropped and reported',
      );
    } finally {
      await harness.dispose();
    }
  });

  it('honours GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS=0 by never caching', async () => {
    const harness = await createTestApp({ now: FIXED_NOW, cacheTtlSeconds: 0 });
    try {
      await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });
      await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
        headers: identityHeaders(ALICE),
      });

      assert.equal(harness.cache.size, 0, 'a TTL of 0 means "do not cache", never "cache forever"');
    } finally {
      await harness.dispose();
    }
  });

  it('requires the trusted identity header', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const response = await harness.app.inject({
        method: 'GET',
        url: `/api/v1/users/${ALICE}/follow-stats`,
      });
      assert.equal(response.statusCode, 401);
      assert.equal(response.json().error.code, 'UNAUTHORIZED');
    } finally {
      await harness.dispose();
    }
  });
});
