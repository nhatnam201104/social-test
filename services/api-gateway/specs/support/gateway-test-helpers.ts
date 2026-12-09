import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { SignJWT } from 'jose';

import { buildGatewayApp, type BuildGatewayAppOptions, type BuiltGatewayApp } from '../../src/app.js';
import { loadGatewayConfig, type GatewayConfig } from '../../src/config.js';
import type { FetchLike } from '../../src/proxy/upstream-proxy.js';
import { InMemoryRateLimitStore } from '../../src/rate-limit/redis-rate-limiter.js';

export const TEST_ACCESS_SECRET = 'placeholder-gateway-access-secret-0123456789abcdef';
export const TEST_REFRESH_SECRET = 'placeholder-gateway-refresh-secret-0123456789abcdef';
export const TEST_ISSUER = 'social-test';
export const TEST_AUDIENCE = 'social-test-api';

export function createTestGatewayConfig(
  overrides: Record<string, string | undefined> = {},
): GatewayConfig {
  return loadGatewayConfig({
    NODE_ENV: 'test',
    LOG_LEVEL: 'info',
    API_GATEWAY_PORT: '3000',
    AUTH_SERVICE_URL: 'http://auth-upstream.local:3001',
    GRAPH_SERVICE_URL: 'http://graph-upstream.local:3002',
    REDIS_URL: 'redis://localhost:6379',
    JWT_ACCESS_SECRET: TEST_ACCESS_SECRET,
    JWT_ISSUER: TEST_ISSUER,
    JWT_AUDIENCE: TEST_AUDIENCE,
    RATE_LIMIT_WINDOW_MS: '60000',
    RATE_LIMIT_MAX: '20',
    RATE_LIMIT_FAILURE_MODE: 'fail-open',
    UPSTREAM_TIMEOUT_MS: '2000',
    READINESS_TIMEOUT_MS: '1000',
    ...overrides,
  });
}

export interface MintJwtOptions {
  sub?: string;
  jti?: string;
  scope?: string;
  roles?: string[] | string;
  secret?: string;
  issuer?: string;
  audience?: string;
  expiresInSeconds?: number;
  now?: Date;
}

export async function mintTestJwt(options: MintJwtOptions = {}): Promise<string> {
  const issuedAt = options.now ?? new Date();
  const ttl = options.expiresInSeconds ?? 900;
  const expiresAt = new Date(issuedAt.getTime() + ttl * 1000);
  const payload: Record<string, unknown> = {};

  if (options.scope !== undefined) {
    payload.scope = options.scope;
  } else {
    payload.scope = 'access';
  }
  if (options.roles !== undefined) {
    payload.roles = options.roles;
  }

  const builder = new SignJWT(payload)
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(options.issuer ?? TEST_ISSUER)
    .setAudience(options.audience ?? TEST_AUDIENCE)
    .setIssuedAt(Math.floor(issuedAt.getTime() / 1000))
    .setExpirationTime(Math.floor(expiresAt.getTime() / 1000));

  if (options.sub !== '') {
    builder.setSubject(options.sub ?? randomUUID());
  }
  if (options.jti !== '') {
    builder.setJti(options.jti ?? randomUUID());
  }

  return builder.sign(new TextEncoder().encode(options.secret ?? TEST_ACCESS_SECRET));
}

export interface CapturedUpstreamRequest {
  method: string;
  url: string;
  /** Upstream origin (`http://host:port`) — distinguishes auth-user-service from social-graph-service. */
  origin: string;
  pathname: string;
  search: string;
  headers: Record<string, string>;
  body: string | undefined;
}

export type StubRouteHandler = (
  request: CapturedUpstreamRequest,
) => Promise<Response> | Response;

export interface StubUpstream {
  requests: CapturedUpstreamRequest[];
  fetchImpl: FetchLike;
  setHandler: (handler: StubRouteHandler) => void;
  setReadyStatus: (status: number) => void;
  setReadyError: (err: Error | null) => void;
  reset: () => void;
}

/** In-process `fetch` stub recording every proxied request without opening a real socket. */
export function createStubUpstream(): StubUpstream {
  const requests: CapturedUpstreamRequest[] = [];
  let readyStatus = 200;
  let readyError: Error | null = null;
  let handler: StubRouteHandler = (req) =>
    new Response(
      JSON.stringify({
        ok: true,
        echoedPath: req.pathname,
        echoedUserId: req.headers['x-user-id'] ?? null,
        echoedUserRoles: req.headers['x-user-roles'] ?? null,
        echoedInternal: req.headers['x-internal-request'] ?? null,
        echoedRequestId: req.headers['x-request-id'] ?? null,
      }),
      {
        status: 200,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      },
    );

  const fetchImpl: FetchLike = async (input, init) => {
    const parsedUrl = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const headersMap: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headersMap[key.toLowerCase()] = value;
    });

    let body: string | undefined;
    if (typeof init?.body === 'string') {
      body = init.body;
    } else if (init?.body instanceof Uint8Array) {
      body = Buffer.from(init.body).toString('utf8');
    }

    if (parsedUrl.pathname === '/ready' && method === 'GET') {
      if (readyError) {
        throw readyError;
      }
      return new Response(
        JSON.stringify({ service: 'auth-user-service', status: readyStatus === 200 ? 'ok' : 'degraded' }),
        { status: readyStatus, headers: { 'content-type': 'application/json' } },
      );
    }

    const captured: CapturedUpstreamRequest = {
      method,
      url: parsedUrl.toString(),
      origin: parsedUrl.origin,
      pathname: parsedUrl.pathname,
      search: parsedUrl.search,
      headers: headersMap,
      body,
    };
    requests.push(captured);

    return handler(captured);
  };

  return {
    requests,
    fetchImpl,
    setHandler: (next) => {
      handler = next;
    },
    setReadyStatus: (status) => {
      readyStatus = status;
    },
    setReadyError: (err) => {
      readyError = err;
    },
    reset: () => {
      requests.length = 0;
      readyStatus = 200;
      readyError = null;
    },
  };
}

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
    records: () =>
      rawLines.map((line) => JSON.parse(line) as Record<string, unknown>),
    rawText: () => rawLines.join('\n'),
  };
}

export interface GatewayTestHarness {
  built: BuiltGatewayApp;
  store: InMemoryRateLimitStore;
  upstream: StubUpstream;
  logs: LogCapture;
  advanceTimeMs: (ms: number) => void;
  close: () => Promise<void>;
}

export async function createGatewayTestHarness(
  options: {
    env?: Record<string, string | undefined>;
    now?: Date;
    appOptions?: Partial<BuildGatewayAppOptions>;
  } = {},
): Promise<GatewayTestHarness> {
  let currentTimeMs = (options.now ?? new Date('2026-12-09T03:00:00.000Z')).getTime();
  const clock = () => new Date(currentTimeMs);

  const config = createTestGatewayConfig(options.env);
  const store = new InMemoryRateLimitStore({ now: clock });
  const upstream = createStubUpstream();
  const logs = createLogCapture();

  const built = await buildGatewayApp({
    config,
    rateLimitStore: store,
    fetchImpl: upstream.fetchImpl,
    now: clock,
    loggerDestination: logs.stream,
    ...options.appOptions,
  });

  return {
    built,
    store,
    upstream,
    logs,
    advanceTimeMs: (ms: number) => {
      currentTimeMs += ms;
    },
    close: async () => {
      await built.shutdown();
    },
  };
}
