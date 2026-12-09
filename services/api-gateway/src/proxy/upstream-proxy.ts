import { REQUEST_ID_HEADER, serviceUnavailable } from '@social/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import {
  buildTrustedIdentityHeaders,
  isUntrustedIdentityHeader,
} from '../security/trusted-headers.js';

export type FetchLike = typeof fetch;

/** RFC 7230 hop-by-hop headers that a proxy must never forward. */
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
]);

/** Safe client request headers allowed to pass through to upstream microservices. */
const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'user-agent',
]);

/** Safe upstream response headers forwarded back to the client (never overriding gateway headers). */
const FORWARDED_RESPONSE_HEADERS = new Set([
  'content-type',
  'cache-control',
  'etag',
  'location',
  'vary',
]);

export interface UpstreamProxyOptions {
  /** Upstream base URL (e.g. `http://localhost:3001`). */
  upstreamBaseUrl: string;
  /** Logical upstream name for structured logs. */
  upstreamName: string;
  /** Request timeout in milliseconds. */
  timeoutMs: number;
  /** Injectable fetch implementation (tests inject an in-process stub). */
  fetchImpl?: FetchLike;
}

export interface ProxyRequestOptions {
  /** Whether the route was authenticated by the gateway JWT guard. */
  authenticated: boolean;
}

function firstHeaderString(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  return Array.isArray(value) ? value[0] : undefined;
}

/**
 * Safely resolve `requestUrl` against `upstreamBaseUrl` while guaranteeing the target stays on
 * the exact same origin (prevents SSRF / scheme-relative `//evil.test` hijacking).
 */
export function buildUpstreamTargetUrl(upstreamBaseUrl: string, requestUrl: string): URL {
  const base = new URL(upstreamBaseUrl);
  if (!requestUrl.startsWith('/') || requestUrl.startsWith('//')) {
    throw new Error(`Invalid upstream request path: ${requestUrl}`);
  }
  const target = new URL(requestUrl, base);
  if (target.origin !== base.origin) {
    throw new Error('Upstream URL origin mismatch');
  }
  return target;
}

/**
 * Build the sanitized outbound headers sent from `api-gateway` to an internal microservice.
 *
 * Defense-in-depth: even though the `onRequest` hook already stripped `x-user-*` and
 * `x-internal-*`, this builder uses an explicit allow-list and attaches trusted identity headers
 * ONLY from `request.authUser` when `authenticated === true`.
 */
export function buildUpstreamHeaders(
  request: FastifyRequest,
  options: ProxyRequestOptions,
): Headers {
  const headers = new Headers();

  for (const [name, rawValue] of Object.entries(request.headers)) {
    const lowered = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lowered) || isUntrustedIdentityHeader(lowered)) {
      continue;
    }
    if (!FORWARDED_REQUEST_HEADERS.has(lowered)) {
      continue;
    }
    const value = firstHeaderString(rawValue);
    if (value !== undefined && value.length > 0) {
      headers.set(lowered, value);
    }
  }

  // Always propagate the validated end-to-end request id (ADR-0002 & contracts §1.1).
  headers.set(REQUEST_ID_HEADER, request.requestId || String(request.id));

  // Standard forwarding metadata.
  const priorForwardedFor = firstHeaderString(request.headers['x-forwarded-for']);
  headers.set(
    'x-forwarded-for',
    priorForwardedFor ? `${priorForwardedFor}, ${request.ip}` : request.ip,
  );
  headers.set('x-forwarded-proto', request.protocol);
  const originalHost = firstHeaderString(request.headers.host);
  if (originalHost) {
    headers.set('x-forwarded-host', originalHost);
  }

  if (options.authenticated && request.authUser) {
    const trusted = buildTrustedIdentityHeaders(request.authUser);
    for (const [key, value] of Object.entries(trusted)) {
      headers.set(key, value);
    }
    // Forward verified Bearer token so auth-user-service's own guard succeeds during Đợt 1b.
    const authorization = firstHeaderString(request.headers.authorization);
    if (authorization) {
      headers.set('authorization', authorization);
    }
  }

  return headers;
}

function serializeRequestBody(
  request: FastifyRequest,
  headers: Headers,
): string | Uint8Array | undefined {
  if (request.method === 'GET' || request.method === 'HEAD') {
    return undefined;
  }
  if (request.body === undefined || request.body === null) {
    return undefined;
  }
  if (typeof request.body === 'string') {
    const contentType = firstHeaderString(request.headers['content-type']);
    if (contentType) {
      headers.set('content-type', contentType);
    }
    return request.body;
  }
  if (Buffer.isBuffer(request.body)) {
    const contentType = firstHeaderString(request.headers['content-type']);
    if (contentType) {
      headers.set('content-type', contentType);
    }
    return new Uint8Array(request.body);
  }

  headers.set('content-type', 'application/json; charset=utf-8');
  return JSON.stringify(request.body);
}

/**
 * Reverse-proxy handler backed by Node's built-in `fetch` (zero extra runtime dependencies).
 */
export class UpstreamProxy {
  readonly #upstreamBaseUrl: string;
  readonly #upstreamName: string;
  readonly #timeoutMs: number;
  readonly #fetchImpl: FetchLike;

  constructor(options: UpstreamProxyOptions) {
    this.#upstreamBaseUrl = options.upstreamBaseUrl.replace(/\/+$/, '');
    this.#upstreamName = options.upstreamName;
    this.#timeoutMs = options.timeoutMs;
    this.#fetchImpl = options.fetchImpl ?? fetch;
  }

  /** Probe upstream `/ready` for gateway readiness checks. */
  async checkReadiness(timeoutMs: number): Promise<void> {
    const targetUrl = buildUpstreamTargetUrl(this.#upstreamBaseUrl, '/ready');
    const response = await this.#fetchImpl(targetUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain/cancel body so underlying keep-alive sockets are released cleanly.
    await response.body?.cancel();
    if (!response.ok) {
      throw new Error(`${this.#upstreamName} readiness returned HTTP ${response.status}`);
    }
  }

  async forward(
    request: FastifyRequest,
    reply: FastifyReply,
    options: ProxyRequestOptions,
  ): Promise<void> {
    const targetUrl = buildUpstreamTargetUrl(this.#upstreamBaseUrl, request.url);
    const headers = buildUpstreamHeaders(request, options);
    const body = serializeRequestBody(request, headers);

    let upstreamResponse: Response;
    try {
      upstreamResponse = await this.#fetchImpl(targetUrl, {
        method: request.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        redirect: 'manual',
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err: unknown) {
      request.log.error(
        {
          err: err instanceof Error ? { name: err.name, message: err.message } : { message: String(err) },
          upstream: this.#upstreamName,
          method: request.method,
          targetPath: targetUrl.pathname,
        },
        'upstream request failed',
      );
      throw serviceUnavailable(`Upstream ${this.#upstreamName} is temporarily unavailable`);
    }

    reply.code(upstreamResponse.status);

    upstreamResponse.headers.forEach((value, key) => {
      const lowered = key.toLowerCase();
      if (FORWARDED_RESPONSE_HEADERS.has(lowered)) {
        reply.header(lowered, value);
      }
    });

    if (upstreamResponse.status === 204 || upstreamResponse.status === 304) {
      await upstreamResponse.body?.cancel();
      reply.send();
      return;
    }

    const payload = Buffer.from(await upstreamResponse.arrayBuffer());
    if (payload.length === 0) {
      reply.send();
      return;
    }

    reply.send(payload);
  }
}
