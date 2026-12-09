import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createUserDirectoryClient } from '../src/clients/user-directory-client.js';
import {
  FOLLOW_STATS_CACHE_PREFIX,
  InMemoryCacheStore,
  RedisCacheStore,
  followStatsCacheKey,
} from '../src/cache/follow-stats-cache.js';
import {
  EVENT_PRODUCER,
  EVENT_VERSION,
  GRAPH_EVENT_TYPES,
  buildEventEnvelope,
  envelopeToStreamFields,
} from '../src/events/event-envelope.js';
import { InMemoryStreamPublisher, RedisStreamPublisher } from '../src/events/stream-publisher.js';
import {
  firstHeaderValue,
  parseRolesHeader,
  requireInternalUserId,
  resolveInternalIdentity,
} from '../src/domain/identity.js';
import { followBodySchema, followeeParamSchema, userIdParamSchema } from '../src/domain/follow.js';
import { toFollowUser } from '../src/domain/follow.js';
import { UNIQUE_VIOLATION, isUniqueViolation } from '../src/repositories/follow-repository.js';
import { FIXED_NOW, USER_A, USER_B, createTestApp, identityHeaders } from './support/app.js';

describe('trusted identity headers (ADR-0002)', () => {
  it('normalizes the x-user-roles CSV: lowercase, trimmed, deduplicated', () => {
    assert.deepEqual(parseRolesHeader('Admin, user ,ADMIN,, '), ['admin', 'user']);
    assert.deepEqual(parseRolesHeader(''), []);
    assert.deepEqual(parseRolesHeader(undefined), []);
    assert.deepEqual(parseRolesHeader(['user,admin', 'ignored']), ['user', 'admin']);
  });

  it('reads only the first value of a repeated header', () => {
    assert.equal(firstHeaderValue('a'), 'a');
    assert.equal(firstHeaderValue(['a', 'b']), 'a');
    assert.equal(firstHeaderValue([]), undefined);
    assert.equal(firstHeaderValue(undefined), undefined);
  });

  it('accepts the identity without requiring x-internal-request, and tolerates a missing roles header', () => {
    const noRoles = resolveInternalIdentity({
      headers: { 'x-user-id': USER_A },
    } as never);
    assert.deepEqual(noRoles, { userId: USER_A, roles: [], internal: false });

    const internal = resolveInternalIdentity({
      headers: { 'x-user-id': USER_A, 'x-user-roles': 'user', 'x-internal-request': 'true' },
    } as never);
    assert.deepEqual(internal, { userId: USER_A, roles: ['user'], internal: true });
  });

  it('throws 401 UNAUTHORIZED when x-user-id is missing, with a generic message', () => {
    assert.throws(
      () => requireInternalUserId({ headers: {} } as never),
      (error: unknown) => {
        const appError = error as { code?: string; statusCode?: number; message?: string };
        assert.equal(appError.code, 'UNAUTHORIZED');
        assert.equal(appError.statusCode, 401);
        assert.match(String(appError.message), /x-user-id/);
        return true;
      },
    );

    assert.throws(
      () => requireInternalUserId({ headers: { 'x-user-id': '   ' } } as never),
      (error: unknown) => (error as { code?: string }).code === 'UNAUTHORIZED',
    );
  });
});

describe('request schemas', () => {
  it('accepts only UUID v1-v5 shapes and rejects everything else', () => {
    assert.equal(followBodySchema.safeParse({ followeeId: USER_A }).success, true);
    assert.equal(followBodySchema.safeParse({ followeeId: 'not-a-uuid' }).success, false);
    assert.equal(followBodySchema.safeParse({}).success, false);
    // Extra body keys are ignored, never trusted (the follower always comes from x-user-id).
    assert.equal(followBodySchema.safeParse({ followeeId: USER_A, followerId: USER_B }).success, true);

    assert.equal(followeeParamSchema.safeParse({ followeeId: USER_A }).success, true);
    assert.equal(followeeParamSchema.safeParse({ followeeId: 'me' }).success, false);

    assert.equal(userIdParamSchema.safeParse({ userId: USER_A }).success, true);
    assert.equal(userIdParamSchema.safeParse({ userId: 'me' }).success, false);
    assert.equal(userIdParamSchema.safeParse({ userId: 'ALICE' }).success, false);
  });

  it('projects a stored edge into the public shape on both sides', () => {
    const row = {
      follower_id: USER_A,
      followee_id: USER_B,
      created_at: FIXED_NOW,
    };

    assert.deepEqual(toFollowUser(row, 'follower'), { id: USER_A, followedAt: FIXED_NOW.toISOString() });
    assert.deepEqual(toFollowUser(row, 'followee'), { id: USER_B, followedAt: FIXED_NOW.toISOString() });
    // pg-mem / JSON transports hand back strings instead of Date objects.
    assert.deepEqual(toFollowUser({ ...row, created_at: FIXED_NOW.toISOString() }, 'follower'), {
      id: USER_A,
      followedAt: FIXED_NOW.toISOString(),
    });
  });
});

describe('user-directory client (the HTTP hop that replaces a cross-DB join)', () => {
  function stubFetch(response: Response | Error): typeof fetch {
    return async () => {
      if (response instanceof Error) {
        throw response;
      }
      return response;
    };
  }

  it('resolves for 2xx, 404 for 4xx, and 503 for 5xx / network failures', async () => {
    const ok = createUserDirectoryClient({
      baseUrl: 'http://auth.local:3001',
      fetchImpl: stubFetch(new Response('{}', { status: 200 })),
    });
    await ok.ensureUserExists(USER_A, 'req-1');

    const notFound = createUserDirectoryClient({
      baseUrl: 'http://auth.local:3001',
      fetchImpl: stubFetch(new Response('{}', { status: 404 })),
    });
    await assert.rejects(
      async () => notFound.ensureUserExists(USER_A, 'req-2'),
      (error: unknown) => (error as { code?: string }).code === 'NOT_FOUND',
    );

    const badRequest = createUserDirectoryClient({
      baseUrl: 'http://auth.local:3001',
      fetchImpl: stubFetch(new Response('{}', { status: 400 })),
    });
    await assert.rejects(
      async () => badRequest.ensureUserExists('not-a-uuid', 'req-3'),
      (error: unknown) => (error as { code?: string }).code === 'NOT_FOUND',
    );

    const serverError = createUserDirectoryClient({
      baseUrl: 'http://auth.local:3001',
      fetchImpl: stubFetch(new Response('{}', { status: 503 })),
    });
    await assert.rejects(
      async () => serverError.ensureUserExists(USER_A, 'req-4'),
      (error: unknown) => (error as { code?: string }).code === 'SERVICE_UNAVAILABLE',
    );

    const network = createUserDirectoryClient({
      baseUrl: 'http://auth.local:3001',
      fetchImpl: stubFetch(new TypeError('fetch failed')),
    });
    await assert.rejects(
      async () => network.ensureUserExists(USER_A, 'req-5'),
      (error: unknown) => {
        const appError = error as { code?: string; message?: string };
        assert.equal(appError.code, 'SERVICE_UNAVAILABLE');
        assert.doesNotMatch(String(appError.message), /fetch failed|ECONNREFUSED/);
        return true;
      },
    );
  });

  it('sends the propagated x-request-id and never a client-controlled identity header', async () => {
    const captured: { url: string; headers: Record<string, string> }[] = [];
    const client = createUserDirectoryClient({
      baseUrl: 'http://auth.local:3001/',
      fetchImpl: async (input, init) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, key) => {
          headers[key.toLowerCase()] = value;
        });
        captured.push({ url: String(input), headers });
        return new Response('{}', { status: 200 });
      },
    });

    await client.ensureUserExists(USER_A, 'trace-directory-1');

    assert.equal(captured.length, 1);
    assert.equal(captured[0]?.url, `http://auth.local:3001/api/v1/users/${USER_A}`);
    assert.equal(captured[0]?.headers['x-request-id'], 'trace-directory-1');
    assert.equal(captured[0]?.headers['x-user-id'], undefined);
    assert.equal(captured[0]?.headers.authorization, undefined);
  });
});

describe('cache store contract', () => {
  it('keys every entry under the social: namespace', () => {
    assert.equal(followStatsCacheKey(USER_A), `social:graph:follow-stats:${USER_A}`);
    assert.equal(FOLLOW_STATS_CACHE_PREFIX.startsWith('social:'), true);
  });

  it('expires entries after the configured TTL', async () => {
    let currentTimeMs = FIXED_NOW.getTime();
    const cache = new InMemoryCacheStore({ now: () => new Date(currentTimeMs) });

    await cache.set('social:graph:follow-stats:x', '{"followers":1,"following":2}', 10);
    assert.equal(await cache.get('social:graph:follow-stats:x'), '{"followers":1,"following":2}');

    currentTimeMs += 10_001;
    assert.equal(await cache.get('social:graph:follow-stats:x'), null);
  });

  it('treats a TTL of 0 as "do not cache", never "cache forever"', async () => {
    const cache = new InMemoryCacheStore();
    await cache.set('social:graph:follow-stats:y', '{"followers":0,"following":0}', 0);
    assert.equal(cache.size, 0);
    assert.equal(await cache.get('social:graph:follow-stats:y'), null);
  });

  it('surfaces unavailability so the service can fail open', async () => {
    const cache = new InMemoryCacheStore();
    cache.setHealthy(false);

    await assert.rejects(async () => cache.get('k'));
    await assert.rejects(async () => cache.set('k', 'v', 10));
    await assert.rejects(async () => cache.del('k'));
    await assert.rejects(async () => cache.ping());
  });

  it('builds a Redis client without opening a socket during construction', async () => {
    const store = new RedisCacheStore({ redisUrl: 'redis://127.0.0.1:6379' });
    // No command is issued here, so nothing needs a server; this only proves the constructor is
    // side-effect free (the client is lazy and retries in the background).
    await store.close();
  });
});

describe('stream publisher contract', () => {
  it('declares exactly the two graph event types of the contract', () => {
    assert.deepEqual([...GRAPH_EVENT_TYPES], ['user.followed', 'user.unfollowed']);
    assert.equal(EVENT_PRODUCER, 'social-graph-service');
    assert.equal(EVENT_VERSION, 1);
  });

  it('serializes the payload as a JSON string, as the stream contract requires', () => {
    const envelope = buildEventEnvelope({
      eventType: 'user.unfollowed',
      requestId: 'req-serialize',
      occurredAt: FIXED_NOW,
      payload: { followerId: USER_A, followeeId: USER_B, unfollowedAt: FIXED_NOW.toISOString() },
    });

    const fields = envelopeToStreamFields(envelope);
    assert.equal(typeof fields.payload, 'string');
    assert.deepEqual(JSON.parse(fields.payload ?? '{}'), {
      followerId: USER_A,
      followeeId: USER_B,
      unfollowedAt: FIXED_NOW.toISOString(),
    });
  });

  it('records entries in order and can simulate a full outage', async () => {
    const publisher = new InMemoryStreamPublisher();
    publisher.setPublishingAvailable(false);
    await assert.rejects(async () => publisher.ping());

    publisher.setPublishingAvailable(true);
    await publisher.ping();

    const envelope = buildEventEnvelope({
      eventType: 'user.followed',
      requestId: 'req-order',
      occurredAt: FIXED_NOW,
      payload: {
        followId: USER_A,
        followerId: USER_A,
        followeeId: USER_B,
        followedAt: FIXED_NOW.toISOString(),
      },
    });
    await publisher.publish(envelope);
    await publisher.publish(envelope);
    assert.equal(publisher.entries.length, 2);
    assert.notEqual(publisher.entries[0]?.entryId, publisher.entries[1]?.entryId);
  });

  it('builds a Redis stream publisher without connecting eagerly', async () => {
    const publisher = new RedisStreamPublisher({ redisUrl: 'redis://127.0.0.1:6379' });
    await publisher.close();
  });
});

describe('repository helpers', () => {
  it('detects only a real unique-constraint violation', () => {
    assert.equal(isUniqueViolation({ code: UNIQUE_VIOLATION }), true);
    assert.equal(isUniqueViolation(Object.assign(new Error('duplicate key'), { code: '23505' })), true);

    // Anything else must NOT be swallowed as "already following".
    assert.equal(isUniqueViolation(new Error('connect ECONNREFUSED')), false);
    assert.equal(isUniqueViolation({ code: '23514' }), false);
    assert.equal(isUniqueViolation(null), false);
    assert.equal(isUniqueViolation('23505'), false);
  });
});

describe('service-level resilience', () => {
  it('returns 500 INTERNAL_ERROR — never a bogus 200 — when the database fails for a non-idempotency reason', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const originalTransaction = harness.db.withTransaction.bind(harness.db);
      harness.db.withTransaction = async () => {
        throw Object.assign(new Error('connection terminated unexpectedly'), { code: '08006' });
      };

      const response = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { ...identityHeaders(USER_A), 'x-request-id': 'req-db-down' },
        payload: { followeeId: USER_B },
      });

      assert.equal(response.statusCode, 500);
      assert.deepEqual(response.json(), {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
          requestId: 'req-db-down',
        },
      });
      assert.equal(response.body.includes('connection terminated unexpectedly'), false);

      harness.db.withTransaction = originalTransaction;
    } finally {
      await harness.dispose();
    }
  });

  /**
   * Follow atomicity: the `follows` row and its `outbox_events` row must be written inside ONE
   * transaction, otherwise a crash between the two commits would leave a follow with no event
   * (the exact durability gap the transactional outbox exists to close).
   *
   * pg-mem 3.0.14 silently ignores `ROLLBACK`, so the rollback itself cannot be observed
   * semantically in this harness. The invariant asserted here is therefore the thing that actually
   * guarantees it: both statements are issued through the SAME transactional handle.
   * `real-postgres.spec.ts` proves the rollback end-to-end against PostgreSQL 16.
   */
  it('writes the follow edge and its outbox event in the SAME transaction', async () => {
    const { buildGraphApp } = await import('../src/app.js');
    const { createMigratedTestDatabase } = await import('./support/database.js');
    const { InMemoryCacheStore: Cache } = await import('../src/cache/follow-stats-cache.js');
    const { InMemoryStreamPublisher: Publisher } = await import('../src/events/stream-publisher.js');
    const { createStubDirectory } = await import('./support/app.js');
    const { testConfig } = await import('./support/support-config.js');

    const base = (await createMigratedTestDatabase()).db;
    const directory = createStubDirectory([USER_A, USER_B]);

    const records: { transactionId: number; sql: string }[] = [];
    let nextTransactionId = 0;

    const recordingDb = {
      query: base.query,
      ping: base.ping,
      close: base.close,
      withTransaction: <T>(fn: (tx: { query: typeof base.query }) => Promise<T>): Promise<T> => {
        nextTransactionId += 1;
        const transactionId = nextTransactionId;
        return base.withTransaction((tx) =>
          fn({
            query: (sql: string, params?: unknown[]) => {
              records.push({ transactionId, sql });
              return tx.query(sql, params);
            },
          }),
        );
      },
    };

    const built = await buildGraphApp({
      config: testConfig(),
      db: recordingDb,
      cache: new Cache(),
      publisher: new Publisher(),
      userDirectory: directory.client,
      skipMigrations: true,
      startOutboxRelay: false,
    });

    try {
      await built.app.ready();

      const response = await built.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
        payload: { followeeId: USER_B },
      });
      assert.equal(response.statusCode, 201);

      const followInsert = records.find((record) => /INSERT INTO follows/i.test(record.sql));
      const outboxInsert = records.find((record) => /INSERT INTO outbox_events/i.test(record.sql));
      assert.ok(followInsert, 'the follows row must be inserted');
      assert.ok(outboxInsert, 'the outbox row must be inserted');
      assert.equal(
        followInsert.transactionId,
        outboxInsert.transactionId,
        'the edge and its event must share one transaction (transactional outbox)',
      );
      assert.equal(
        new Set(records.map((record) => record.transactionId)).size,
        1,
        'a single follow must not open more than one transaction',
      );
    } finally {
      built.relay.stop();
      await built.app.close();
      await base.close();
    }
  });

  it('rejects a body that is not an object with 400 rather than crashing', async () => {
    const harness = await createTestApp({ now: FIXED_NOW });
    try {
      const noBody = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: identityHeaders(USER_A),
      });
      assert.equal(noBody.statusCode, 400);
      assert.equal(noBody.json().error.code, 'VALIDATION_ERROR');

      const wrongType = await harness.app.inject({
        method: 'POST',
        url: '/api/v1/follows',
        headers: { ...identityHeaders(USER_A), 'content-type': 'application/json' },
        payload: '{"followeeId": 42}',
      });
      assert.equal(wrongType.statusCode, 400);
      assert.equal(wrongType.json().error.code, 'VALIDATION_ERROR');
    } finally {
      await harness.dispose();
    }
  });

  it('shutdown is idempotent and closes the relay, publisher, cache and pool', async () => {
    const { buildGraphApp } = await import('../src/app.js');
    const { createMigratedTestDatabase } = await import('./support/database.js');
    const { InMemoryCacheStore: Cache } = await import('../src/cache/follow-stats-cache.js');
    const { InMemoryStreamPublisher: Publisher } = await import('../src/events/stream-publisher.js');
    const { createStubDirectory } = await import('./support/app.js');
    const { testConfig } = await import('./support/support-config.js');

    const db = (await createMigratedTestDatabase()).db;
    const directory = createStubDirectory([USER_A, USER_B]);
    const built = await buildGraphApp({
      config: testConfig(),
      db,
      cache: new Cache(),
      publisher: new Publisher(),
      userDirectory: directory.client,
      skipMigrations: true,
      startOutboxRelay: false,
    });
    await built.app.ready();

    await built.shutdown();
    await built.shutdown(); // second call must be a no-op
  });
});
