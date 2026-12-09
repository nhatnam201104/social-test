import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildTrustedIdentityHeaders,
  isUntrustedIdentityHeader,
  stripUntrustedHeaders,
} from '../src/security/trusted-headers.js';
import { createGatewayTestHarness, mintTestJwt } from './support/gateway-test-helpers.js';

describe('trusted-headers sanitization (ADR-0002)', () => {
  it('detects x-user-* and x-internal-* headers case-insensitively', () => {
    assert.equal(isUntrustedIdentityHeader('x-user-id'), true);
    assert.equal(isUntrustedIdentityHeader('X-User-Id'), true);
    assert.equal(isUntrustedIdentityHeader('X-USER-ROLES'), true);
    assert.equal(isUntrustedIdentityHeader('x-user-email'), true);
    assert.equal(isUntrustedIdentityHeader('x-internal-request'), true);
    assert.equal(isUntrustedIdentityHeader('X-Internal-Signature'), true);
    assert.equal(isUntrustedIdentityHeader('X-INTERNAL-TOKEN'), true);

    assert.equal(isUntrustedIdentityHeader('x-request-id'), false);
    assert.equal(isUntrustedIdentityHeader('authorization'), false);
    assert.equal(isUntrustedIdentityHeader('content-type'), false);
  });

  it('strips all untrusted identity headers in place while keeping benign headers', () => {
    const headers: Record<string, unknown> = {
      'X-User-Id': '00000000-0000-0000-0000-000000000001',
      'x-user-role': 'admin',
      'X-INTERNAL-REQUEST': 'true',
      'x-internal-signature': 'placeholder-forged-signature',
      'x-request-id': 'req-123',
      accept: 'application/json',
    };

    const stripped = stripUntrustedHeaders(headers);

    assert.deepEqual(stripped, [
      'x-internal-request',
      'x-internal-signature',
      'x-user-id',
      'x-user-role',
    ]);
    assert.deepEqual(headers, {
      'x-request-id': 'req-123',
      accept: 'application/json',
    });
  });

  it('builds exact authoritative identity headers from verified JWT claims', () => {
    const trusted = buildTrustedIdentityHeaders({
      userId: '11111111-2222-3333-4444-555555555555',
      roles: 'user,admin',
    });

    assert.deepEqual(trusted, {
      'x-user-id': '11111111-2222-3333-4444-555555555555',
      'x-user-roles': 'user,admin',
      'x-internal-request': 'true',
    });
  });

  it('strips spoofed x-user-* and x-internal-* headers on public routes before proxying', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const spoofedId = '99999999-9999-9999-9999-999999999999';
      const spoofedSecretMarker = 'spoofed-value-should-never-log';
      const response = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/alice',
        headers: {
          'X-User-Id': spoofedId,
          'X-User-Roles': 'superadmin',
          'X-Internal-Request': 'true',
          'X-Internal-Token': spoofedSecretMarker,
        },
      });

      assert.equal(response.statusCode, 200);
      assert.equal(harness.upstream.requests.length, 1);

      const upstreamHeaders = harness.upstream.requests[0]!.headers;
      assert.equal(upstreamHeaders['x-user-id'], undefined);
      assert.equal(upstreamHeaders['x-user-roles'], undefined);
      assert.equal(upstreamHeaders['x-internal-request'], undefined);
      assert.equal(upstreamHeaders['x-internal-token'], undefined);

      // Warning log must record only stripped header names, never attacker-controlled values.
      const rawLogs = harness.logs.rawText();
      assert.equal(rawLogs.includes('stripped untrusted client identity headers'), true);
      assert.equal(rawLogs.includes(spoofedSecretMarker), false);
      assert.equal(rawLogs.includes(spoofedId), false);
    } finally {
      await harness.close();
    }
  });

  it('replaces spoofed client x-user-* headers with verified JWT subject on protected routes', async () => {
    const harness = await createGatewayTestHarness();
    try {
      const realUserId = '11111111-2222-4333-8444-555555555555';
      const spoofedUserId = '99999999-9999-4999-8999-999999999999';
      const accessToken = await mintTestJwt({
        sub: realUserId,
        roles: ['Admin', 'User'],
        now: new Date('2026-12-09T03:00:00.000Z'),
      });

      const response = await harness.built.app.inject({
        method: 'GET',
        url: '/api/v1/users/me',
        headers: {
          authorization: `Bearer ${accessToken}`,
          'X-User-Id': spoofedUserId,
          'X-User-Roles': 'root',
          'X-User-Email': 'forged@example.com',
          'X-Internal-Request': 'false',
          'X-Internal-Signature': 'forged',
        },
      });

      assert.equal(response.statusCode, 200);
      assert.equal(harness.upstream.requests.length, 1);

      const upstreamHeaders = harness.upstream.requests[0]!.headers;
      assert.equal(upstreamHeaders['x-user-id'], realUserId);
      assert.equal(upstreamHeaders['x-user-roles'], 'admin,user');
      assert.equal(upstreamHeaders['x-internal-request'], 'true');
      assert.equal(upstreamHeaders['x-user-email'], undefined);
      assert.equal(upstreamHeaders['x-internal-signature'], undefined);
    } finally {
      await harness.close();
    }
  });
});
