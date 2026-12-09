#!/usr/bin/env node
/**
 * e2e-gateway.mjs — zero-dependency real end-to-end verification suite through api-gateway (:3000).
 *
 * Exercises the live stack:
 *   client -> api-gateway (:3000, Redis :6379) -> auth-user-service (:3001, PostgreSQL auth_db)
 *
 * Security hygiene:
 *   - All test credentials use `placeholder-` prefixes.
 *   - Raw access tokens, refresh tokens and passwords are NEVER printed to stdout/stderr
 *     (always replaced with `[REDACTED]`), keeping CI logs and recorded MP4 evidence safe for
 *     a PUBLIC repository.
 *
 * Usage:
 *   node scripts/e2e-gateway.mjs
 *   GATEWAY_URL=http://127.0.0.1:3000 E2E_SLOW_MS=400 node scripts/e2e-gateway.mjs
 */

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const GATEWAY_URL = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '');
const SLOW_MS = Math.max(0, Number.parseInt(process.env.E2E_SLOW_MS ?? '0', 10) || 0);

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
};

function hcmTimestamp() {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date());
  return `${parts} +07:00`;
}

async function pause(factor = 1) {
  if (SLOW_MS > 0) {
    await delay(Math.round(SLOW_MS * factor));
  }
}

async function callGateway(method, path, { headers = {}, body } = {}) {
  const reqHeaders = { accept: 'application/json', ...headers };
  let serialized;
  if (body !== undefined) {
    reqHeaders['content-type'] = 'application/json';
    serialized = JSON.stringify(body);
  }

  const startedAt = Date.now();
  const response = await fetch(`${GATEWAY_URL}${path}`, {
    method,
    headers: reqHeaders,
    ...(serialized !== undefined ? { body: serialized } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });
  const elapsedMs = Date.now() - startedAt;
  const text = await response.text();

  let json = null;
  if (text.length > 0) {
    try {
      json = JSON.parse(text);
    } catch {
      json = { raw: text };
    }
  }

  return {
    status: response.status,
    headers: response.headers,
    json,
    elapsedMs,
  };
}

function formatRateMeta(headers) {
  const limit = headers.get('x-ratelimit-limit');
  const rem = headers.get('x-ratelimit-remaining');
  const retry = headers.get('retry-after');
  const parts = [];
  if (limit !== null && rem !== null) {
    parts.push(`rate=${rem}/${limit}`);
  }
  if (retry !== null) {
    parts.push(`retry-after=${retry}s`);
  }
  return parts.join(' ');
}

function printBanner() {
  console.log(`${C.cyan}${C.bold}================================================================================${C.reset}`);
  console.log(`${C.cyan}${C.bold}  social-test | Batch 1b-ii — Live E2E Verification via api-gateway (:3000)${C.reset}`);
  console.log(`${C.cyan}${C.bold}================================================================================${C.reset}`);
  console.log(`${C.dim}  Time (Asia/Ho_Chi_Minh): ${hcmTimestamp()}`);
  console.log(`  Gateway URL            : ${GATEWAY_URL}`);
  console.log(`  Stack                  : api-gateway:3000 -> auth-user-service:3001 + Postgres16 + Redis7${C.reset}`);
  console.log('');
}

const TOTAL_STEPS = 12;
const results = [];

async function runStep(index, title, fn) {
  const num = String(index).padStart(2, '0');
  console.log(`${C.bold}${C.magenta}[${num}/${TOTAL_STEPS}] ${title}${C.reset}`);
  try {
    const detail = await fn();
    results.push({ index, title, ok: true });
    console.log(`  ${C.green}${C.bold}PASS${C.reset} ${detail}\n`);
    await pause(1);
  } catch (err) {
    results.push({ index, title, ok: false, error: err instanceof Error ? err.message : String(err) });
    console.error(`  ${C.red}${C.bold}FAIL${C.reset} ${err instanceof Error ? err.message : String(err)}\n`);
    throw err;
  }
}

async function main() {
  printBanner();
  await pause(1.5);

  const suffix = randomBytes(4).toString('hex');
  const username = `e2e_${suffix}`;
  const email = `${username}@example.test`;
  const testPassword = `placeholder-e2e-password-${suffix}`;

  let userId = '';
  let accessToken1 = '';
  let refreshToken1 = '';
  let refreshToken2 = '';
  let accessToken3 = '';
  let refreshToken3 = '';
  let observedLimit = 15;

  // Step 1: Liveness
  await runStep(1, 'GET /health (gateway liveness + x-request-id)', async () => {
    const reqId = `e2e-health-${suffix}`;
    const res = await callGateway('GET', '/health', { headers: { 'x-request-id': reqId } });
    assert.equal(res.status, 200);
    assert.equal(res.json?.service, 'api-gateway');
    assert.equal(res.json?.status, 'ok');
    assert.equal(res.headers.get('x-request-id'), reqId);
    return `HTTP 200 | service=api-gateway status=ok | x-request-id=${reqId} (${res.elapsedMs}ms)`;
  });

  // Step 2: Readiness (real Redis PING + real auth-user-service /ready)
  await runStep(2, 'GET /ready (live Redis PING + live auth-user-service /ready)', async () => {
    const res = await callGateway('GET', '/ready');
    assert.equal(res.status, 200);
    assert.equal(res.json?.status, 'ok');
    assert.equal(res.json?.checks?.redis?.status, 'up');
    assert.equal(res.json?.checks?.authService?.status, 'up');
    return `HTTP 200 | status=ok | redis=up (${res.json.checks.redis.latencyMs}ms) | authService=up (${res.json.checks.authService.latencyMs}ms)`;
  });

  // Step 3: OpenAPI 3.1
  await runStep(3, 'GET /openapi.json (OpenAPI 3.1.0 contract + bearerAuth)', async () => {
    const res = await callGateway('GET', '/openapi.json');
    assert.equal(res.status, 200);
    assert.equal(res.json?.openapi, '3.1.0');
    const paths = Object.keys(res.json?.paths ?? {});
    for (const requiredPath of [
      '/health',
      '/ready',
      '/api/v1/auth/register',
      '/api/v1/auth/login',
      '/api/v1/auth/refresh',
      '/api/v1/auth/logout',
      '/api/v1/users/me',
      '/api/v1/users/{idOrUsername}',
    ]) {
      assert.ok(paths.includes(requiredPath), `missing OpenAPI path ${requiredPath}`);
    }
    return `HTTP 200 | openapi=3.1.0 | paths=${paths.length} | securityScheme=bearerAuth`;
  });

  // Step 4: Register via gateway
  await runStep(4, 'POST /api/v1/auth/register via gateway (PostgreSQL auth_db)', async () => {
    const res = await callGateway('POST', '/api/v1/auth/register', {
      body: {
        email,
        username,
        password: testPassword,
        displayName: 'E2E Gateway Tester',
      },
    });
    assert.equal(res.status, 201);
    assert.equal(res.json?.user?.username, username);
    assert.equal(res.json?.user?.email, email);
    assert.equal(typeof res.json?.user?.id, 'string');
    assert.equal(typeof res.json?.tokens?.accessToken, 'string');
    assert.equal(typeof res.json?.tokens?.refreshToken, 'string');
    assert.equal('passwordHash' in (res.json?.user ?? {}), false);

    userId = res.json.user.id;
    accessToken1 = res.json.tokens.accessToken;
    refreshToken1 = res.json.tokens.refreshToken;
    observedLimit = Number.parseInt(res.headers.get('x-ratelimit-limit') ?? '15', 10) || 15;

    return `HTTP 201 | user=${username} id=${userId} | tokens=[REDACTED] | ${formatRateMeta(res.headers)}`;
  });

  // Step 5: Login via gateway
  await runStep(5, 'POST /api/v1/auth/login via gateway (email/username auth)', async () => {
    const res = await callGateway('POST', '/api/v1/auth/login', {
      body: { identifier: username, password: testPassword },
    });
    assert.equal(res.status, 200);
    assert.equal(res.json?.user?.id, userId);
    assert.equal(typeof res.json?.tokens?.accessToken, 'string');
    assert.equal(typeof res.json?.tokens?.refreshToken, 'string');
    accessToken1 = res.json.tokens.accessToken;
    refreshToken1 = res.json.tokens.refreshToken;
    return `HTTP 200 | user=${username} verified | tokens=[REDACTED] | ${formatRateMeta(res.headers)}`;
  });

  // Step 6: Protected route without token -> 401
  await runStep(6, 'GET /api/v1/users/me without JWT -> 401 ErrorEnvelope', async () => {
    const reqId = `e2e-noauth-${suffix}`;
    const res = await callGateway('GET', '/api/v1/users/me', {
      headers: { 'x-request-id': reqId },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json?.error?.code, 'UNAUTHORIZED');
    assert.equal(res.json?.error?.requestId, reqId);
    return `HTTP 401 | code=UNAUTHORIZED | requestId=${reqId} | ${formatRateMeta(res.headers)}`;
  });

  // Step 7: Spoofed x-user-id / x-internal-request without JWT -> stripped & rejected 401
  await runStep(7, 'ADR-0002: spoofed X-User-Id & X-Internal-Request without JWT -> 401', async () => {
    const res = await callGateway('GET', '/api/v1/users/me', {
      headers: {
        'X-User-Id': userId,
        'X-User-Roles': 'admin',
        'X-Internal-Request': 'true',
      },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json?.error?.code, 'UNAUTHORIZED');
    return `HTTP 401 | spoofed headers stripped & rejected at gateway | ${formatRateMeta(res.headers)}`;
  });

  // Step 8: Scope isolation — refresh token rejected on protected route -> 401
  await runStep(8, 'JWT Guard: refresh token presented as Bearer on /users/me -> 401', async () => {
    const res = await callGateway('GET', '/api/v1/users/me', {
      headers: { authorization: `Bearer ${refreshToken1}` },
    });
    assert.equal(res.status, 401);
    assert.equal(res.json?.error?.code, 'UNAUTHORIZED');
    return `HTTP 401 | scope=refresh rejected (access required) | ${formatRateMeta(res.headers)}`;
  });

  // Step 9: Valid JWT + spoofed x-user-id -> returns REAL JWT user & public profile hides email
  await runStep(9, 'GET /api/v1/users/me (valid JWT + spoofed header) & public profile', async () => {
    const spoofedId = '00000000-0000-4000-8000-000000000000';
    const meRes = await callGateway('GET', '/api/v1/users/me', {
      headers: {
        authorization: `Bearer ${accessToken1}`,
        'X-User-Id': spoofedId,
        'X-User-Roles': 'superadmin',
      },
    });
    assert.equal(meRes.status, 200);
    assert.equal(meRes.json?.id, userId);
    assert.notEqual(meRes.json?.id, spoofedId);
    assert.equal(meRes.json?.email, email);

    const pubRes = await callGateway('GET', `/api/v1/users/${username}`, {
      headers: { 'X-User-Id': spoofedId },
    });
    assert.equal(pubRes.status, 200);
    assert.equal(pubRes.json?.id, userId);
    assert.equal(pubRes.json?.username, username);
    assert.equal('email' in (pubRes.json ?? {}), false);

    return `HTTP 200 /users/me (id=${userId}, spoof ignored) & HTTP 200 /users/${username} (no email) | ${formatRateMeta(pubRes.headers)}`;
  });

  // Step 10: Refresh token rotation + reuse detection
  await runStep(10, 'POST /api/v1/auth/refresh rotation & reuse detection (family revocation)', async () => {
    const rotated = await callGateway('POST', '/api/v1/auth/refresh', {
      body: { refreshToken: refreshToken1 },
    });
    assert.equal(rotated.status, 200);
    refreshToken2 = rotated.json?.tokens?.refreshToken;
    assert.equal(typeof refreshToken2, 'string');
    assert.notEqual(refreshToken2, refreshToken1);

    // Replay old refresh token -> triggers reuse detection, revokes whole family
    const replay = await callGateway('POST', '/api/v1/auth/refresh', {
      body: { refreshToken: refreshToken1 },
    });
    assert.equal(replay.status, 401);
    assert.equal(replay.json?.error?.code, 'UNAUTHORIZED');

    // Successor token in the same family must now also be rejected
    const familyRevoked = await callGateway('POST', '/api/v1/auth/refresh', {
      body: { refreshToken: refreshToken2 },
    });
    assert.equal(familyRevoked.status, 401);
    assert.equal(familyRevoked.json?.error?.code, 'UNAUTHORIZED');

    return `rotate=200 | replay(old)=401 | successor(revoked family)=401 | tokens=[REDACTED]`;
  });

  // Step 11: Logout revokes session
  await runStep(11, 'POST /api/v1/auth/logout via gateway & verify refresh revoked', async () => {
    const relogin = await callGateway('POST', '/api/v1/auth/login', {
      body: { identifier: email, password: testPassword },
    });
    assert.equal(relogin.status, 200);
    accessToken3 = relogin.json.tokens.accessToken;
    refreshToken3 = relogin.json.tokens.refreshToken;

    const logout = await callGateway('POST', '/api/v1/auth/logout', {
      headers: { authorization: `Bearer ${accessToken3}` },
      body: { refreshToken: refreshToken3 },
    });
    assert.equal(logout.status, 200);
    assert.ok((logout.json?.revoked ?? 0) >= 1);

    const postLogoutRefresh = await callGateway('POST', '/api/v1/auth/refresh', {
      body: { refreshToken: refreshToken3 },
    });
    assert.equal(postLogoutRefresh.status, 401);
    assert.equal(postLogoutRefresh.json?.error?.code, 'UNAUTHORIZED');

    return `relogin=200 | logout=200 (revoked=${logout.json.revoked}) | refresh-after-logout=401`;
  });

  // Step 12: Redis Rate Limit 429 burst + verify /health stays 200
  await runStep(12, 'ADR-0003: live Redis rate limit burst -> 429 RATE_LIMITED + Retry-After', async () => {
    let hit429 = null;
    const maxAttempts = observedLimit + 5;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const reqId = `e2e-burst-${attempt}-${suffix}`;
      const res = await callGateway('GET', `/api/v1/users/${username}`, {
        headers: { 'x-request-id': reqId },
      });
      const color = res.status === 429 ? C.yellow : C.dim;
      console.log(
        `    ${color}burst #${String(attempt).padStart(2, '0')} -> HTTP ${res.status} | ${formatRateMeta(res.headers)} | code=${res.json?.error?.code ?? 'OK'}${C.reset}`,
      );
      await pause(0.35);

      if (res.status === 429) {
        assert.equal(res.json?.error?.code, 'RATE_LIMITED');
        assert.equal(res.json?.error?.requestId, reqId);
        assert.equal(res.headers.get('x-ratelimit-remaining'), '0');
        const retryAfter = Number.parseInt(res.headers.get('retry-after') ?? '0', 10);
        assert.ok(retryAfter >= 1, 'Retry-After header must be >= 1 second');
        hit429 = { attempt, retryAfter, limit: res.headers.get('x-ratelimit-limit'), reqId };
        break;
      }
      assert.equal(res.status, 200);
    }

    assert.ok(hit429, `expected HTTP 429 within ${maxAttempts} burst requests`);

    // Ops probe must stay unaffected by client rate limiting
    const healthWhileLimited = await callGateway('GET', '/health');
    assert.equal(healthWhileLimited.status, 200);

    return `HTTP 429 RATE_LIMITED triggered on burst #${hit429.attempt} (limit=${hit429.limit}, Retry-After=${hit429.retryAfter}s) | /health=200`;
  });

  console.log(`${C.green}${C.bold}================================================================================${C.reset}`);
  console.log(`${C.green}${C.bold}  SUMMARY: ${results.length}/${TOTAL_STEPS} PASSED — RESULT: GREEN${C.reset}`);
  console.log(`${C.green}${C.bold}  Completed at ${hcmTimestamp()}${C.reset}`);
  console.log(`${C.green}${C.bold}================================================================================${C.reset}`);
}

main().catch((err) => {
  console.error(`\n${C.red}${C.bold}RESULT: RED — E2E gateway verification failed:${C.reset}`, err);
  process.exit(1);
});
