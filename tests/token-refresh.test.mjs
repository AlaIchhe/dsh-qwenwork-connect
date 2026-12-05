import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeRefreshSkewMs,
  credentialFromPollPayload,
  GatewayClient,
  parseRefreshResponse,
  QwenError,
  QwenErrorCode,
} from '../dist/core/index.js';

function makeJwt(payload) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.sig`;
}

function makeExpiredCred(overrides = {}) {
  return {
    schemaVersion: 2,
    siteId: 'cn',
    token: makeJwt({ exp: Math.floor((Date.now() - 3600_000) / 1000), user_id: 'u1' }),
    refreshToken: 'ory_rt_old',
    expiresAt: new Date(Date.now() - 3600_000).toISOString(),
    refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    loginDeviceId: 'dev-1',
    loginMethod: 'device-flow',
    user: {
      id: 'u1',
      name: 'User',
      username: 'user',
      email: 'u@example.com',
      organizationId: null,
      dataPolicyAgreed: true,
    },
    ...overrides,
  };
}

test('parseRefreshResponse supports data envelope, access_token, expires_in, and refresh_token_expires_in', () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  const parsed = parseRefreshResponse(
    {
      data: {
        access_token: 'dt-new-wrapped',
        refresh_token: 'ory_rt_new',
        expires_in: 7200,
        refresh_token_expires_in: '86400',
      },
    },
    now,
  );
  assert.equal(parsed.token, 'dt-new-wrapped');
  assert.equal(parsed.refreshToken, 'ory_rt_new');
  assert.equal(parsed.expiresAt, '2026-12-05T12:00:00.000Z');
  assert.equal(parsed.refreshTokenExpiresAt, '2026-12-06T10:00:00.000Z');
});

test('parseRefreshResponse falls back to JWT exp and ignores zero/past expires_at values', () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  const jwtExpSec = Math.floor(Date.parse('2026-12-12T10:00:00.000Z') / 1000);
  const jwt = makeJwt({ exp: jwtExpSec, user_id: 'u1' });

  const parsed = parseRefreshResponse(
    {
      token: jwt,
      refresh_token: 'ory_rt_jwt',
      expires_at: '0001-01-01T00:00:00Z',
    },
    now,
  );
  assert.equal(parsed.token, jwt);
  assert.equal(parsed.refreshToken, 'ory_rt_jwt');
  assert.equal(parsed.expiresAt, '2026-12-12T10:00:00.000Z');
});

test('parseRefreshResponse parses numeric timestamp strings and throws REFRESH_REJECTED when token is absent', () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  const futureSec = Math.floor(Date.parse('2026-12-06T10:00:00.000Z') / 1000);
  const parsed = parseRefreshResponse(
    {
      device_token: 'dt-num-str',
      expires_at: String(futureSec),
    },
    now,
  );
  assert.equal(parsed.expiresAt, '2026-12-06T10:00:00.000Z');

  assert.throws(
    () => parseRefreshResponse({ data: { refresh_token: 'only-rt' } }, now),
    (err) => err instanceof QwenError && err.code === QwenErrorCode.REFRESH_REJECTED,
  );
});

test('GatewayClient.getValidCredential derives expiresAt from rotated JWT exp and avoids re-rotating on next call', async () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  const futureExpSec = Math.floor((now + 7 * 86_400_000) / 1000);
  const newJwt = makeJwt({ exp: futureExpSec, user_id: 'u1' });

  let current = makeExpiredCred({
    expiresAt: new Date(now - 3600_000).toISOString(),
    refreshTokenExpiresAt: new Date(now + 86_400_000).toISOString(),
  });
  let refreshCalls = 0;

  const store = {
    read: async () => current,
    write: async (_s, next) => {
      current = next;
    },
    update: async (_s, mutate) => {
      const next = await mutate(current);
      if (next !== undefined) current = next;
      return current;
    },
    clear: async () => false,
  };

  const client = new GatewayClient({
    siteId: 'cn',
    store,
    fetchImpl: async () => {
      refreshCalls += 1;
      return new Response(
        JSON.stringify({
          data: {
            token: newJwt,
            refresh_token: 'ory_rt_rotated',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  try {
    const first = await client.getValidCredential({ now });
    assert.equal(refreshCalls, 1);
    assert.equal(first.token, newJwt);
    assert.equal(first.refreshToken, 'ory_rt_rotated');
    assert.equal(first.expiresAt, new Date(futureExpSec * 1000).toISOString());
    // Old refreshTokenExpiresAt must be cleared when refresh token rotated without a new expiry
    assert.equal(first.refreshTokenExpiresAt, null);

    // Subsequent call must reuse refreshed credential without re-rotating the single-use refresh token
    const second = await client.getValidCredential({ now: now + 10_000 });
    assert.equal(refreshCalls, 1);
    assert.equal(second.token, newJwt);
  } finally {
    client.dispose();
  }
});

test('GatewayClient.getValidCredential never retains stale expired expiresAt for opaque tokens without expiry', async () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  let current = makeExpiredCred({
    expiresAt: new Date(now - 3600_000).toISOString(),
  });
  let refreshCalls = 0;

  const store = {
    read: async () => current,
    write: async (_s, next) => {
      current = next;
    },
    update: async (_s, mutate) => {
      const next = await mutate(current);
      if (next !== undefined) current = next;
      return current;
    },
    clear: async () => false,
  };

  const client = new GatewayClient({
    siteId: 'cn',
    store,
    fetchImpl: async () => {
      refreshCalls += 1;
      return new Response(
        JSON.stringify({
          access_token: 'opaque-non-jwt-token',
          refresh_token: 'ory_rt_2',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  try {
    const first = await client.getValidCredential({ now });
    assert.equal(refreshCalls, 1);
    assert.equal(first.token, 'opaque-non-jwt-token');
    assert.equal(first.expiresAt, null);

    // Must not loop-refresh on the next call because stale expiresAt was NOT kept
    const second = await client.getValidCredential({ now: now + 5_000 });
    assert.equal(refreshCalls, 1);
    assert.equal(second.token, 'opaque-non-jwt-token');
  } finally {
    client.dispose();
  }
});

test('credentialFromPollPayload supports expires_in and refresh_token_expires_in', () => {
  const now = Date.parse('2026-12-05T10:00:00.000Z');
  const cred = credentialFromPollPayload(
    {
      token: 'opaque-poll-token',
      refresh_token: 'ory_rt_poll',
      expires_in: 3600,
      refresh_token_expires_in: 604800,
      user_id: 'u-poll',
      user_name: 'Poll User',
    },
    { siteId: 'cn', machineId: 'm-1', now },
  );
  assert.equal(cred.expiresAt, '2026-12-05T11:00:00.000Z');
  assert.equal(cred.refreshTokenExpiresAt, '2026-12-12T10:00:00.000Z');
});

test('computeRefreshSkewMs enables 48h proactive lead for 7-day JWTs while keeping 60s default for opaque tokens', () => {
  const iatSec = Math.floor(Date.parse('2026-12-05T00:00:00.000Z') / 1000);
  const exp7dSec = iatSec + 7 * 86_400;
  const jwt7d = makeJwt({ iat: iatSec, exp: exp7dSec });
  assert.equal(
    computeRefreshSkewMs({ token: jwt7d, expiresAt: new Date(exp7dSec * 1000).toISOString() }),
    48 * 3600_000,
  );

  const exp1hSec = iatSec + 3600;
  const jwt1h = makeJwt({ iat: iatSec, exp: exp1hSec });
  assert.equal(
    computeRefreshSkewMs({ token: jwt1h, expiresAt: new Date(exp1hSec * 1000).toISOString() }),
    Math.floor(3600_000 * 0.3),
  );

  assert.equal(
    computeRefreshSkewMs({ token: 'opaque-token', expiresAt: new Date(exp7dSec * 1000).toISOString() }),
    60_000,
  );
});

test('proactive early refresh runs 48h before expiry and falls back to still-valid token on transient network error', async () => {
  const iatMs = Date.parse('2026-12-05T00:00:00.000Z');
  const expMs = iatMs + 7 * 86_400_000;
  const jwt7d = makeJwt({ iat: Math.floor(iatMs / 1000), exp: Math.floor(expMs / 1000) });

  let current = makeExpiredCred({
    token: jwt7d,
    expiresAt: new Date(expMs).toISOString(),
  });
  let mode = '503';
  let refreshCalls = 0;

  const store = {
    read: async () => current,
    write: async (_s, next) => {
      current = next;
    },
    update: async (_s, mutate) => {
      const next = await mutate(current);
      if (next !== undefined) current = next;
      return current;
    },
    clear: async () => false,
  };

  const nextIatMs = iatMs + 6 * 86_400_000;
  const nextExpMs = nextIatMs + 7 * 86_400_000;
  const nextJwt = makeJwt({ iat: Math.floor(nextIatMs / 1000), exp: Math.floor(nextExpMs / 1000) });

  const client = new GatewayClient({
    siteId: 'cn',
    store,
    fetchImpl: async () => {
      refreshCalls += 1;
      if (mode === '503') {
        return new Response('upstream busy', { status: 503 });
      }
      if (mode === '401') {
        return new Response('{"errorCode":"INVALID_REFRESH_TOKEN"}', { status: 401 });
      }
      return new Response(
        JSON.stringify({
          device_token: nextJwt,
          refresh_token: 'ory_rt_proactive',
          expires_at: new Date(nextExpMs).toISOString(),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  try {
    // Day 3 (4 days left > 48h lead): does NOT trigger refresh
    const day3 = await client.getValidCredential({ now: iatMs + 3 * 86_400_000 });
    assert.equal(refreshCalls, 0);
    assert.equal(day3.token, jwt7d);

    // Day 6 (24h left <= 48h lead) with transient 503: falls back to still-valid jwt7d
    const day6Transient = await client.getValidCredential({ now: iatMs + 6 * 86_400_000 });
    assert.equal(refreshCalls, 1);
    assert.equal(day6Transient.token, jwt7d);

    // Day 6 with 401 REFRESH_REJECTED: surfaces error rather than swallowing revoked token
    mode = '401';
    await assert.rejects(
      () => client.getValidCredential({ now: iatMs + 6 * 86_400_000 }),
      (err) => err instanceof QwenError && err.code === QwenErrorCode.REFRESH_REJECTED,
    );
    assert.equal(refreshCalls, 2);

    // Day 6 with 200 OK: rotates proactively and persists new 7d token
    mode = '200';
    const day6Ok = await client.getValidCredential({ now: iatMs + 6 * 86_400_000 });
    assert.equal(refreshCalls, 3);
    assert.equal(day6Ok.token, nextJwt);
    assert.equal(day6Ok.refreshToken, 'ory_rt_proactive');
  } finally {
    client.dispose();
  }
});
