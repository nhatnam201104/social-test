import { Writable } from 'node:stream';

import type { FastifyInstance } from 'fastify';

import { buildGraphApp } from '../../src/app.js';
import { InMemoryCacheStore } from '../../src/cache/follow-stats-cache.js';
import type { GraphServiceConfig } from '../../src/config.js';
import { createUserDirectoryClient, type FetchLike, type UserDirectoryClient } from '../../src/clients/user-directory-client.js';
import type { Database } from '../../src/db/pool.js';
import { InMemoryStreamPublisher } from '../../src/events/stream-publisher.js';
import { createMigratedTestDatabase, type TestDatabase } from './database.js';
import { testConfig } from './support-config.js';

export const USER_A = '11111111-1111-4111-8111-111111111111';
export const USER_B = '22222222-2222-4222-8222-222222222222';
export const USER_C = '33333333-3333-4333-8333-333333333333';
export const UNKNOWN_USER = '99999999-9999-4999-8999-999999999999';

export const FIXED_NOW = new Date('2026-12-09T03:00:00.000Z');

export { testConfig };

/** Capture pino JSON lines so specs can assert redaction and request-id propagation. */
export interface LogCapture {
  stream: Writable;
  rawLines: string[];
  records: () => Record<string, unknown>[];
  rawText: () => string;
}

export function createLogCapture(): LogCapture {
  const rawLines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim().length > 0) {
          rawLines.push(line);
        }
      }
      callback();
    },
  });

  return {
    stream,
    rawLines,
    records: () => rawLines.map((line) => JSON.parse(line) as Record<string, unknown>),
    rawText: () => rawLines.join('\n'),
  };
}

/** Captured `auth-user-service` probe. */
export interface CapturedDirectoryRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

export interface StubDirectory {
  requests: CapturedDirectoryRequest[];
  /** Ids the directory pretends to know; everything else answers 404. */
  knownUserIds: Set<string>;
  /** Force a network failure (upstream down). */
  setOffline: (offline: boolean) => void;
  /** Force a specific status for the next calls (`null` = restore normal behaviour). */
  setStatus: (status: number | null) => void;
  fetchImpl: FetchLike;
  client: UserDirectoryClient;
  reset: () => void;
}

/** In-process stand-in for `auth-user-service` `GET /api/v1/users/:id`. */
export function createStubDirectory(knownUserIds: Iterable<string> = []): StubDirectory {
  const requests: CapturedDirectoryRequest[] = [];
  const known = new Set(knownUserIds);
  let offline = false;
  let forcedStatus: number | null = null;

  const fetchImpl: FetchLike = async (input, init) => {
    const parsedUrl = new URL(
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
    );
    const headersMap: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headersMap[key.toLowerCase()] = value;
    });

    requests.push({
      url: parsedUrl.toString(),
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: headersMap,
    });

    if (offline) {
      throw new TypeError('fetch failed: connect ECONNREFUSED 127.0.0.1:3001');
    }
    if (forcedStatus !== null) {
      return new Response('{}', {
        status: forcedStatus,
        headers: { 'content-type': 'application/json' },
      });
    }

    const match = /^\/api\/v1\/users\/([^/]+)$/.exec(parsedUrl.pathname);
    const userId = match?.[1] ? decodeURIComponent(match[1]) : undefined;
    if (!userId || !known.has(userId)) {
      return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'User not found' } }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      });
    }

    return new Response(
      JSON.stringify({ id: userId, username: 'alice', displayName: null, createdAt: FIXED_NOW.toISOString() }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const client = createUserDirectoryClient({
    baseUrl: 'http://auth-upstream.local:3001',
    timeoutMs: 500,
    fetchImpl,
  });

  return {
    requests,
    knownUserIds: known,
    setOffline: (value) => {
      offline = value;
    },
    setStatus: (status) => {
      forcedStatus = status;
    },
    fetchImpl,
    client,
    reset: () => {
      requests.length = 0;
      offline = false;
      forcedStatus = null;
    },
  };
}

export interface GraphTestApp {
  app: FastifyInstance;
  db: TestDatabase;
  cache: InMemoryCacheStore;
  publisher: InMemoryStreamPublisher;
  directory: StubDirectory;
  config: GraphServiceConfig;
  logs: LogCapture;
  /** Run the outbox relay once (what the production poller does every OUTBOX_POLL_INTERVAL_MS). */
  relayTick: () => Promise<{ claimed: number; published: number; failed: number }>;
  dispose: () => Promise<void>;
}

export interface CreateTestAppOptions {
  config?: Partial<GraphServiceConfig>;
  db?: TestDatabase;
  directory?: StubDirectory;
  /** Pre-seed users the fake directory knows about. */
  knownUserIds?: Iterable<string>;
  now?: Date;
  startOutboxRelay?: boolean;
  cacheTtlSeconds?: number;
}

/**
 * Build the real service (routes + handlers + relay) on top of an in-memory graph_db, an in-memory
 * cache and an in-memory stream publisher, with a stubbed `auth-user-service`.
 */
export async function createTestApp(options: CreateTestAppOptions = {}): Promise<GraphTestApp> {
  const db = options.db ?? (await createMigratedTestDatabase()).db;
  const config = testConfig({
    ...(options.cacheTtlSeconds !== undefined
      ? { GRAPH_FOLLOW_STATS_CACHE_TTL_SECONDS: options.cacheTtlSeconds }
      : {}),
    ...options.config,
  });

  const directory =
    options.directory ??
    createStubDirectory(options.knownUserIds ?? [USER_A, USER_B, USER_C]);
  const cache = new InMemoryCacheStore();
  const publisher = new InMemoryStreamPublisher();
  const logs = createLogCapture();

  const built = await buildGraphApp({
    config,
    db: db as unknown as Database,
    cache,
    publisher,
    userDirectory: directory.client,
    skipMigrations: true,
    startOutboxRelay: options.startOutboxRelay ?? false,
    loggerDestination: logs.stream,
    ...(options.now ? { now: () => options.now as Date } : {}),
  });

  await built.app.ready();

  return {
    app: built.app,
    db,
    cache,
    publisher,
    directory,
    config,
    logs,
    relayTick: () => built.relay.tick(),
    dispose: async () => {
      await built.shutdown();
      await db.close();
    },
  };
}

/** `x-user-*` headers as the gateway would attach them for `userId`. */
export function identityHeaders(userId: string, roles = 'user'): Record<string, string> {
  return {
    'x-user-id': userId,
    'x-user-roles': roles,
    'x-internal-request': 'true',
  };
}
