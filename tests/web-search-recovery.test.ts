import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay, setImmediate as flush } from 'node:timers/promises';
import type { CredentialRecord } from '@deepseek-ai/dsh-credentials';
import {
  createQwenWorkWebSearchProvider,
  DshCredentialStore,
  QwenWorkLlmAdapter,
  SiteRuntime,
} from 'dsh-qwenwork-connect';
import {
  CHAT_MODES_V2_PATH,
  CREDENTIAL_VAULT_SCHEMA_VERSION,
  DESKTOP_SESSIONS_PATH,
  MAAS_WEB_SEARCH_PATH,
  normalizeCredential,
} from 'dsh-qwenwork-connect/core';
import { fakeJwt } from './helpers/fixtures.ts';

const A = 'acc-aaaa1111';
const B = 'acc-bbbb2222';
const providerError = { code: 'WEB_PROVIDER_ERROR' };

function ok() {
  return Response.json({ results: [{ url: 'https://example.test/result', title: 'Found' }] });
}

function limited(seconds: string) {
  return Response.json(
    { error: { code: 'quota_exceeded', message: 'requests_per_minute quota exceeded' } },
    { status: 429, headers: { 'Retry-After': seconds } },
  );
}

interface Dispatch {
  query: string;
  auth: string;
  at: number;
  redirect?: RequestRedirect;
  signal?: AbortSignal | null;
}

// Only the credentials backend and network are fake. All routing, T2 management,
// scheduling, HTTP classification and provider error mapping run through the public API.
async function fixture(
  t: test.TestContext,
  reply: (call: Dispatch, attempt: number) => Response | Promise<Response>,
  options: {
    failFirstMint?: boolean;
    webSearch?: Record<string, number>;
    beforeRead?: () => Promise<void>;
    beforeMint?: (session?: string) => Promise<void>;
  } = {},
) {
  let record: CredentialRecord | undefined;
  const store = new DshCredentialStore(() => ({
    async readRecord() {
      await options.beforeRead?.();
      return record;
    },
    async modifyRecord(_key, mutate) {
      record = (await mutate(record)) ?? record;
      return record;
    },
    async deleteRecord() {
      record = undefined;
    },
  }));
  const accounts = [A, B].map((id, i) => ({
    id,
    createdAt: i + 1,
    credential: normalizeCredential(
      {
        token: fakeJwt({ user_id: id, exp: Math.floor(Date.now() / 1000) + 7200 }),
        refreshToken: `refresh-${id}`,
        loginDeviceId: `device-${id}`,
      },
      'cn',
    ),
  }));
  await store.writeVault('cn', {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId: 'cn',
    activeAccountId: A,
    accounts,
  });

  const mints: string[] = [];
  const calls: Dispatch[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: { pacing: { cooldownBufferMs: 0 }, webSearch: options.webSearch },
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      const auth = new Headers(init?.headers).get('authorization') ?? '';
      if (path === CHAT_MODES_V2_PATH) return Response.json({ schema_version: 2, catalog: [] });
      if (path === DESKTOP_SESSIONS_PATH) {
        const account = accounts.find((a) => auth === `Bearer ${a.credential.token}`);
        assert.ok(account, 'unexpected mint credential');
        mints.push(account.id);
        if (options.failFirstMint && mints.length === 1) return limited('120');
        const session = JSON.parse(String(init?.body)).session_id;
        await options.beforeMint?.(session);
        return Response.json({
          session_id: session ?? '11111111-1111-4111-8111-111111111111',
          access_token: `t2-${account.id}-${mints.length}`,
          base_url: 'https://maas.invalid',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        });
      }
      assert.equal(path, MAAS_WEB_SEARCH_PATH);
      const { query } = JSON.parse(String(init?.body)) as { query: string };
      const call = {
        query,
        auth,
        at: performance.now(),
        signal: init?.signal,
        redirect: init?.redirect,
      };
      calls.push(call);
      return reply(call, calls.length);
    },
  });
  t.after(() => runtime.dispose());
  const provider = createQwenWorkWebSearchProvider(new Map([['cn', runtime]]));
  const search = (query: string, signal?: AbortSignal) =>
    provider.search({ query, llmProvider: 'qwenwork' }, signal);
  return { runtime, search, calls, mints };
}

test('slow T2 mint does not consume the minimum interval between actual HTTP sends', async (t) => {
  for (const maxConcurrency of [1, 2]) {
    const { search, calls } = await fixture(t, ok, {
      webSearch: { minIntervalMs: 80, maxConcurrency },
      beforeMint: () => delay(120),
    });
    const queries = ['one', 'two', 'three'];
    await Promise.all(queries.map((q) => search(q)));
    assert.deepEqual(
      calls.map((c) => c.query),
      queries,
    );
    for (let i = 1; i < calls.length; i++) {
      assert.ok(calls[i]!.at - calls[i - 1]!.at >= 75, 'requests sent too close together');
    }
  }
});

test('a search preparing its T2 rechecks a new shared cooldown before sending', async (t) => {
  const pending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const { runtime, calls } = await fixture(
    t,
    async () => {
      await pending.promise;
      return limited('120');
    },
    {
      webSearch: { maxConcurrency: 2, maxRetries: 0 },
      beforeMint: async (session) => {
        if (!session) return;
        pending.resolve();
        await release.promise;
      },
    },
  );
  const account = (await runtime.captureActiveAccount())!;
  const first = account.runWebSearch({ query: 'first' });
  const second = account.runWebSearch({ query: 'second', sessionId: 'another-session' });
  await assert.rejects(first, { status: 429 });
  release.resolve();
  await assert.rejects(second, { status: 429 });
  assert.deepEqual(
    calls.map((c) => c.query),
    ['first'],
  );
});

test('a rejected T2 is invalidated before the next queued search can reuse it', async (t) => {
  const { search, calls, mints } = await fixture(t, (call) =>
    call.auth === `Bearer t2-${A}-1` ? new Response(null, { status: 401 }) : ok(),
  );
  await Promise.all(Array.from({ length: 5 }, (_, i) => search(`q-${i}`)));
  assert.deepEqual(mints, [A, A]);
  assert.deepEqual(
    calls.map((c) => c.auth),
    [`Bearer t2-${A}-1`, ...Array(5).fill(`Bearer t2-${A}-2`)],
  );
});

test('a message-only balance rejection neither retries nor blocks another search', async (t) => {
  const { runtime, search, calls } = await fixture(t, (_, n) =>
    n === 1
      ? Response.json(
          { error: { message: 'Insufficient Balance' } },
          { status: 429, headers: { 'Retry-After': '0.01' } },
        )
      : ok(),
  );
  await assert.rejects(runtime.runWebSearch({ query: 'balance' }), {
    kind: 'quota',
    retryable: false,
  });
  await search('next');
  assert.deepEqual(
    calls.map((c) => c.query),
    ['balance', 'next'],
  );
});

test('a broken 429 body still blocks siblings using the received Retry-After header', async (t) => {
  const { runtime, search, calls } = await fixture(
    t,
    () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error('connection reset'));
          },
        }),
        { status: 429, headers: { 'Retry-After': '120', 'x-request-id': 'test-id' } },
      ),
  );
  await assert.rejects(runtime.runWebSearch({ query: 'broken' }), {
    status: 429,
    requestId: 'test-id',
  });
  await assert.rejects(search('sibling'), providerError);
  assert.equal(calls.length, 1);
});

test('search budget and caller cancellation both interrupt stalled vault reads without late sends', async (t) => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  let pause = false;
  const { runtime, search, calls, mints } = await fixture(t, ok, {
    webSearch: { totalTimeoutMs: 1000 },
    beforeRead: async () => {
      if (!pause) return;
      started.resolve();
      await gate.promise;
    },
  });
  pause = true;
  const controller = new AbortController();
  const cancelled = search('abort', controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(cancelled, { code: 'WEB_ABORTED' });
  const guard = AbortSignal.timeout(4000);
  await Promise.all([
    assert.rejects(search('budget', guard), { code: 'WEB_PROVIDER_ERROR', message: /预算/ }),
    assert.rejects(runtime.runWebSearch({ query: 'core', signal: guard }), /预算/),
  ]);
  pause = false;
  gate.resolve();
  await flush();
  assert.deepEqual(calls, []);
  assert.deepEqual(mints, []);
  await search('fresh');
  assert.equal(calls.length, 1);
});

test('search honors fractional Retry-After on 429 and reuses its T2', async (t) => {
  const { search, calls, mints } = await fixture(t, (_, n) => (n === 1 ? limited('0.05') : ok()));
  const result = await search('fractional');
  assert.equal(result.sources[0]?.title, 'Found');
  assert.deepEqual(mints, [A]);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['fractional', 'fractional'],
  );
  assert.equal(calls[0]!.auth, calls[1]!.auth);
  // Lower bound only: scheduler latency under CI load must not cause failures.
  assert.ok(calls[1]!.at - calls[0]!.at >= 45, 'retry did not respect 50ms cooldown');
});

test('401 → 429 → 200 spends one credential recovery and one search retry', async (t) => {
  const { search, calls, mints } = await fixture(t, (_, n) => {
    if (n === 1) return new Response(null, { status: 401 });
    return n === 2 ? limited('0.01') : ok();
  });
  assert.equal((await search('recover')).sources.length, 1);
  assert.deepEqual(mints, [A, A]);
  assert.deepEqual(
    calls.map((c) => c.auth),
    [`Bearer t2-${A}-1`, `Bearer t2-${A}-2`, `Bearer t2-${A}-2`],
  );
});

test('repeated 429 stops after one retry without refreshing credentials', async (t) => {
  const { search, calls, mints } = await fixture(t, () => limited('0.01'));
  await assert.rejects(search('bounded'), providerError);
  assert.equal(calls.length, 2);
  assert.deepEqual(mints, [A]);
});

test('search forbids redirects and never remints on permission denied', async (t) => {
  const { search, calls, mints } = await fixture(t, () => new Response(null, { status: 403 }));
  await assert.rejects(search('forbidden'), providerError);
  assert.deepEqual(mints, [A]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.redirect, 'error');
});

test('429 with exhausted balance neither retries nor cools down the next search', async (t) => {
  const { search, calls } = await fixture(t, (_, n) =>
    n === 1
      ? Response.json(
          { error: { code: 'insufficient_balance', message: '余额不足' } },
          { status: 429, headers: { 'Retry-After': '120' } },
        )
      : ok(),
  );
  await assert.rejects(search('balance'), providerError);
  await search('next', AbortSignal.timeout(5000));
  assert.deepEqual(
    calls.map((c) => c.query),
    ['balance', 'next'],
  );
});

test('429 while minting T2 is not a search attempt or search cooldown', async (t) => {
  const { search, calls, mints } = await fixture(t, ok, { failFirstMint: true });
  await assert.rejects(search('mint'), providerError);
  assert.deepEqual(mints, [A]);
  assert.equal(calls.length, 0);
  await search('next', AbortSignal.timeout(5000));
  assert.deepEqual(mints, [A, A]);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['next'],
  );
});

test('over-budget Retry-After rejects immediately, stays shared on A and does not block B', async (t) => {
  const { runtime, search, calls } = await fixture(t, (_, n) => (n === 1 ? limited('120') : ok()));
  // The guard would produce WEB_ABORTED if the provider slept until its 25s budget expired.
  const guard = AbortSignal.timeout(5000);
  await assert.rejects(search('limit A', guard), providerError);
  await runtime.activateAccount(B);
  await search('use B', guard);
  await runtime.activateAccount(A);
  await assert.rejects(search('still blocked A', guard), providerError);
  assert.deepEqual(
    calls.map((c) => [c.query, c.auth]),
    [
      ['limit A', `Bearer t2-${A}-1`],
      ['use B', `Bearer t2-${B}-2`],
    ],
  );
});

// Hold exactly one upstream request open. All setup is in memory, so a turn of the
// event loop drains credential lookups without releasing this barrier.
async function paused(t: test.TestContext) {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const f = await fixture(t, async (call) => {
    if (call.query === 'hold') {
      started.resolve();
      await gate.promise;
      call.signal?.throwIfAborted();
    }
    return ok();
  });
  t.after(() => gate.resolve());
  const batch = new AbortController();
  const holding = f.search('hold', batch.signal);
  await Promise.race([started.promise, holding]);
  return { ...f, batch, holding, release: gate.resolve };
}

test('queued searches stay on A across activation of B; B can run independently', async (t) => {
  const { search, runtime, calls, holding, release } = await paused(t);
  const queued = search('queued A');
  await flush();
  await runtime.activateAccount(B);
  await search('run B', AbortSignal.timeout(5000));
  release();
  await Promise.all([holding, queued]);
  assert.deepEqual(
    calls.map((c) => [c.query, c.auth]),
    [
      ['hold', `Bearer t2-${A}-1`],
      ['run B', `Bearer t2-${B}-2`],
      ['queued A', `Bearer t2-${A}-1`],
    ],
  );
});

test('logout invalidates queued searches rather than replaying them on the next account', async (t) => {
  const { search, runtime, calls, holding, release } = await paused(t);
  const completed = Promise.allSettled([holding, search('queued A')]);
  await flush();
  assert.equal(await runtime.logout(A), true);
  release();
  const [, queued] = await completed;
  assert.equal(queued.status, 'rejected');
  await search('after logout');
  assert.deepEqual(
    calls.map((c) => [c.query, c.auth]),
    [
      ['hold', `Bearer t2-${A}-1`],
      ['after logout', `Bearer t2-${B}-2`],
    ],
  );
});

test('aborting a batch removes all queued calls and leaves the account usable', async (t) => {
  const { search, batch, calls, holding, release } = await paused(t);
  const completed = Promise.allSettled([
    holding,
    ...Array.from({ length: 9 }, (_, i) => search(`sibling-${i}`, batch.signal)),
  ]);
  await flush();
  batch.abort();
  release();
  for (const result of await completed) {
    assert.equal(result.status, 'rejected');
    assert.equal(result.reason.code, 'WEB_ABORTED');
  }
  await search('fresh');
  assert.deepEqual(
    calls.map((c) => c.query),
    ['hold', 'fresh'],
  );
});

test('10 concurrent searches on the same account serialize in FIFO order with maxInFlight=1', async (t) => {
  let inFlight = 0;
  let maxInFlight = 0;
  const { search, calls } = await fixture(t, async () => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await flush();
    inFlight -= 1;
    return ok();
  });
  const queries = Array.from({ length: 10 }, (_, i) => `q-${i}`);
  const results = await Promise.all(queries.map((q) => search(q)));
  assert.equal(results.length, 10);
  assert.equal(maxInFlight, 1);
  assert.deepEqual(
    calls.map((c) => c.query),
    queries,
  );
});

test('queued sibling cannot race past a 429 cooldown recorded before permit release', async (t) => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const { search, calls } = await fixture(t, async (call) => {
    if (call.query === 'first') {
      started.resolve();
      await gate.promise;
      return limited('120');
    }
    return ok();
  });
  t.after(() => gate.resolve());

  const first = search('first');
  await started.promise;
  const sibling = search('sibling');
  await flush();
  gate.resolve();

  await assert.rejects(first, providerError);
  await assert.rejects(sibling, providerError);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['first'],
  );
});

test('maxRetries: 0 skips 429 retry while still recording shared cooldown', async (t) => {
  const { search, calls } = await fixture(t, () => limited('120'), {
    webSearch: { maxRetries: 0 },
  });
  await assert.rejects(search('no-retry'), providerError);
  await assert.rejects(search('blocked-by-cooldown', AbortSignal.timeout(5000)), providerError);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['no-retry'],
  );
});

test('search 429 cooldown on account A does not block LLM streaming on account A', async (t) => {
  let llmRequests = 0;
  let record: CredentialRecord | undefined;
  const store = new DshCredentialStore(() => ({
    async readRecord() {
      return record;
    },
    async modifyRecord(_key, mutate) {
      record = (await mutate(record)) ?? record;
      return record;
    },
    async deleteRecord() {
      record = undefined;
    },
  }));
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: A, exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: `refresh-${A}`,
      loginDeviceId: `device-${A}`,
    },
    'cn',
  );
  await store.writeVault('cn', {
    schemaVersion: CREDENTIAL_VAULT_SCHEMA_VERSION,
    siteId: 'cn',
    activeAccountId: A,
    accounts: [{ id: A, createdAt: 1, credential: cred }],
  });

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: { pacing: { cooldownBufferMs: 0 } },
    fetchImpl: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === CHAT_MODES_V2_PATH) {
        return Response.json({
          schema_version: 2,
          catalog: [
            {
              key: 'qwen-test',
              display_name: 'Qwen Test',
              api_protocol: 'openai/chat-completions',
              context_window: 128_000,
              billing_rate: 1,
            },
          ],
        });
      }
      if (path === DESKTOP_SESSIONS_PATH) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
        return Response.json({
          session_id: body.session_id ?? '11111111-1111-4111-8111-111111111111',
          access_token: 't2-shared',
          base_url: 'https://maas.invalid',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        });
      }
      if (path === MAAS_WEB_SEARCH_PATH) {
        return limited('120');
      }
      llmRequests += 1;
      const body = [
        'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}',
        '',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
        '',
        'data: [DONE]',
        '',
      ].join('\n');
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  });
  t.after(() => runtime.dispose());

  const provider = createQwenWorkWebSearchProvider(new Map([['cn', runtime]]));
  await assert.rejects(
    provider.search({ query: 'trigger-limit', llmProvider: 'qwenwork' }),
    providerError,
  );

  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });
  const chunks = await Array.fromAsync(
    adapter.stream({
      provider: 'qwenwork',
      model: 'qwen-test',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      signal: AbortSignal.timeout(5000),
    }),
  );
  assert.equal(llmRequests, 1);
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'hello'));
});

test('runtime disposal cancels queued searches cleanly', async (t) => {
  const { search, runtime, calls, holding, release } = await paused(t);
  const queued = search('queued-on-dispose');
  await flush();
  runtime.dispose();
  release();
  await Promise.allSettled([holding]);
  await assert.rejects(queued, providerError);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['hold'],
  );
});

test('headerless 429 records ~2s fallback cooldown shared across subsequent searches', async (t) => {
  const { search, calls } = await fixture(
    t,
    () =>
      Response.json(
        { error: { code: 'quota_exceeded', message: 'requests_per_minute exceeded' } },
        { status: 429 },
      ),
    { webSearch: { totalTimeoutMs: 1_500 } },
  );
  // With a 1.5s budget and ~2s initial headerless backoff (1.7s–2.3s), retry rejects immediately
  // without sleeping and shares the cooldown with the following query.
  const guard = AbortSignal.timeout(1_000);
  await assert.rejects(search('headerless-1', guard), providerError);
  await assert.rejects(search('headerless-2', guard), providerError);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['headerless-1'],
  );
});

test('reconfigureScheduling preserves active cooldowns while re-evaluating live config', async (t) => {
  const { runtime, search, calls } = await fixture(t, () => limited('120'));
  const guard = AbortSignal.timeout(5_000);
  await assert.rejects(search('limit-first', guard), providerError);
  runtime.reconfigureScheduling();
  await assert.rejects(search('still-cooling', guard), providerError);
  assert.deepEqual(
    calls.map((c) => c.query),
    ['limit-first'],
  );
});
