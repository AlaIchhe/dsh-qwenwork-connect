import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MaasSessionBroker,
  normalizeDesktopSessionUuid,
  QwenError,
  QwenErrorCode,
} from 'dsh-qwenwork-connect/core';

const host = {
  token: 'fixture',
  endpoint: 'https://gateway.invalid',
  identityScopeKey: 'fixture',
};

function defaultSession(label: string, now = 0) {
  return Response.json({
    access_token: label,
    base_url: `https://${label}.invalid/v1`,
    session_id: '00000000-0000-4000-8000-000000000001',
    ttl_ms: 100_000,
    expires_at_ms: now + 100_000,
  });
}

test('default session invalidation normalizes a missing/blank session ID only once', async () => {
  let calls = 0;
  const broker = new MaasSessionBroker({
    siteId: 'cn',
    now: () => 0,
    getHostToken: async () => host,
    fetchImpl: async (_url, init) => {
      assert.deepEqual(JSON.parse(String(init?.body)), {});
      return defaultSession(`default-${++calls}`);
    },
  });
  const first = await broker.acquire();
  const next = await broker.acquire({ sessionId: '  ', rejectedCredentialId: first.credentialId });
  assert.notEqual(first.credentialId, next.credentialId);
  assert.equal(await broker.acquire({ rejectedCredentialId: first.credentialId }), next);
  broker.invalidate(undefined, next.credentialId);
  assert.notEqual(await broker.acquire(), next);
  assert.equal(calls, 3);
});

test('clear detaches pending host lookups and mints even when the identity does not change', async () => {
  for (const stage of ['lookup', 'mint'] as const) {
    const blocked = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let calls = 0;
    let lookups = 0;
    const broker = new MaasSessionBroker({
      siteId: 'cn',
      now: () => 0,
      getHostToken: async () => {
        if (++lookups === 1 && stage === 'lookup') {
          started.resolve();
          await blocked.promise;
        }
        return host;
      },
      fetchImpl: async () => {
        const label = ++calls === 1 ? 'old' : 'new';
        if (label === 'old' && stage === 'mint') {
          started.resolve();
          await blocked.promise;
        }
        return defaultSession(label);
      },
    });
    const old = broker.acquire();
    await started.promise;
    broker.clear();
    if (stage === 'lookup') {
      blocked.resolve();
      await old;
      assert.equal(broker.getLastKnownBaseUrl(), undefined);
    }
    const fresh = await broker.acquire();
    blocked.resolve();
    await old;
    assert.equal(broker.getLastKnownBaseUrl(), 'https://new.invalid');
    assert.equal(await broker.acquire(), fresh);
    assert.equal(calls, 2);
  }
});

test('a late rotation failure cannot apply its cooldown to a fresh cache after clear', async () => {
  let now = 0;
  let mints = 0;
  let rotations = 0;
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<Response>();
  const broker = new MaasSessionBroker({
    siteId: 'cn',
    now: () => now,
    getHostToken: async () => host,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/api/desktop-sessions')) {
        return defaultSession(`mint-${++mints}`, now);
      }
      if (++rotations === 1) {
        started.resolve();
        return delayed.promise;
      }
      return new Response('', { status: 503 });
    },
  });
  const original = await broker.acquire();
  now = 50_000;
  const stale = broker.acquire();
  await started.promise;
  broker.clear();
  const fresh = await broker.acquire();
  now = 100_000;
  delayed.resolve(new Response('', { status: 503 }));
  assert.equal(await stale, original);
  assert.equal(await broker.acquire(), fresh);
  assert.equal(rotations, 2);
  now += 29_999;
  assert.equal(await broker.acquire(), fresh);
  assert.equal(rotations, 2);
  now += 1;
  assert.equal(await broker.acquire(), fresh);
  assert.equal(rotations, 3);
});

test('normalizeDesktopSessionUuid keeps valid UUIDs and deterministically maps non-UUID DSH session IDs', () => {
  const rawUuid = '920715A8-18A8-481F-AB70-8D6BB5FDA6E3';
  assert.equal(normalizeDesktopSessionUuid(rawUuid), rawUuid.toLowerCase());

  const mapped1 = normalizeDesktopSessionUuid('session-85402943-1cb5-45d9-97b3-681b9d914685');
  const mapped2 = normalizeDesktopSessionUuid('session-85402943-1cb5-45d9-97b3-681b9d914685');
  assert.equal(mapped1, mapped2);
  assert.match(mapped1!, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(normalizeDesktopSessionUuid('  '), undefined);
});

test('MaasSessionBroker mints T2 via /api/desktop-sessions, deduplicates singleflight, and rotates via exchange at ttl/2', async () => {
  let now = 1_000_000;
  let mintCalls = 0;
  let exchangeCalls = 0;

  const broker = new MaasSessionBroker({
    siteId: 'cn',
    now: () => now,
    getHostToken: async () => ({
      token: 't1-token',
      endpoint: 'https://gateway.qwenwork.cn',
      identityScopeKey: 'v2:["https://gateway.qwenwork.cn","biz","u1","org1"]',
    }),
    fetchImpl: async (url, init) => {
      const target = String(url);
      if (target.endsWith('/api/desktop-sessions')) {
        mintCalls += 1;
        const body = JSON.parse(String(init?.body)) as { session_id?: string };
        return new Response(
          JSON.stringify({
            access_token: `t2-mint-${mintCalls}`,
            base_url: 'https://api9.qwenwork.cn',
            session_id: body.session_id,
            ttl_ms: 100_000,
            expires_at_ms: now + 100_000,
          }),
          { status: 201 },
        );
      }
      if (target.endsWith('/v1/access-tokens/exchange')) {
        exchangeCalls += 1;
        return new Response(
          JSON.stringify({
            access_token: `t2-exchanged-${exchangeCalls}`,
            expires_at: now + 100_000,
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected url: ${target}`);
    },
  });

  const [a, b] = await Promise.all([
    broker.acquire({ sessionId: 'sess-1' }),
    broker.acquire({ sessionId: 'sess-1' }),
  ]);
  assert.equal(mintCalls, 1);
  assert.equal(a.accessToken, 't2-mint-1');
  assert.equal(b.accessToken, 't2-mint-1');
  assert.equal(a.baseUrl, 'https://api9.qwenwork.cn');

  now += 40_000;
  const cached = await broker.acquire({ sessionId: 'sess-1' });
  assert.equal(cached.accessToken, 't2-mint-1');
  assert.equal(exchangeCalls, 0);

  now += 20_000;
  const rotated = await broker.acquire({ sessionId: 'sess-1' });
  assert.equal(exchangeCalls, 1);
  assert.equal(mintCalls, 1);
  assert.equal(rotated.accessToken, 't2-exchanged-1');

  const reminted = await broker.acquire({
    sessionId: 'sess-1',
    rejectedCredentialId: rotated.credentialId,
  });
  assert.equal(mintCalls, 2);
  assert.equal(reminted.accessToken, 't2-mint-2');
});

test('MaasSessionBroker clears cache on identity scope change and rejects mismatched session_id', async () => {
  let scope = 'v2:["https://gateway.qwenwork.cn","biz","u1","org1"]';
  let mintCalls = 0;
  let badNext = false;

  const broker = new MaasSessionBroker({
    siteId: 'cn',
    getHostToken: async () => ({
      token: 't1-token',
      endpoint: 'https://gateway.qwenwork.cn',
      identityScopeKey: scope,
    }),
    fetchImpl: async (_url, init) => {
      mintCalls += 1;
      const body = JSON.parse(String(init?.body)) as { session_id?: string };
      if (badNext) {
        return new Response(
          JSON.stringify({
            access_token: 'tok',
            base_url: 'https://api9.qwenwork.cn',
            session_id: '00000000-0000-4000-8000-000000000000',
            ttl_ms: 60_000,
            expires_at_ms: Date.now() + 60_000,
          }),
          { status: 201 },
        );
      }
      return new Response(
        JSON.stringify({
          access_token: `tok-${mintCalls}`,
          base_url: 'https://api9.qwenwork.cn',
          session_id: body.session_id,
          ttl_ms: 60_000,
          expires_at_ms: Date.now() + 60_000,
        }),
        { status: 201 },
      );
    },
  });

  const first = await broker.acquire({ sessionId: 's1' });
  assert.equal(first.accessToken, 'tok-1');

  scope = 'v2:["https://gateway.qwenwork.cn","c","u1",""]';
  const second = await broker.acquire({ sessionId: 's1' });
  assert.equal(second.accessToken, 'tok-2');
  assert.equal(mintCalls, 2);

  badNext = true;
  await assert.rejects(
    () => broker.acquire({ sessionId: 'bad-session' }),
    (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.MAAS_MINT_FAILED,
  );
});
