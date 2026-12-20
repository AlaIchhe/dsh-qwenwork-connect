import assert from 'node:assert/strict';
import test from 'node:test';
import { QwenWorkLlmAdapter, SiteRuntime } from 'dsh-qwenwork-connect';
import { normalizeCredential, normalizeDesktopSessionUuid } from 'dsh-qwenwork-connect/core';
import type { HostContext } from '../src/host/dsh-services.ts';
import { installSessionTitleSync } from '../src/host/session-title-sync.ts';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

function credential() {
  return normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u1', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-1',
      loginDeviceId: 'dev-1',
    },
    'cn',
  );
}

const CATALOG_RESPONSE = {
  schema_version: 2,
  catalog: [
    {
      key: 'flash',
      i18n: { display_name: { zh: '标准' } },
      enable: true,
      format: 'openai/chat-completions',
      is_vl: false,
      is_reasoning: false,
      price_factor: 0.1,
      is_default: true,
    },
  ],
};

test('billing ledger reads address the vendor by the normalized session uuid', async () => {
  const urls: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          code: 'ok',
          data: {
            items: [
              {
                turn_id: 't1',
                turn_time: '2026-12-20T07:00:00.000+08:00',
                amount: -5.94,
                details: [{ transaction_count: 31 }],
              },
            ],
            next_cursor: '',
            has_more: false,
            session_amount: -5.94,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  try {
    const sessionId = 'session-c27a1a12-694e-4b95-9dd7-965bb664410e';
    const ledgers = await runtime.readBillingLedgers([sessionId]);
    assert.equal(urls.length, 1);
    // Ledger rows are keyed by the uuid the gateway sends, not by the DSH session id.
    assert.match(
      urls[0] ?? '',
      new RegExp(`/user/billings/sessions/${normalizeDesktopSessionUuid(sessionId)}\\?`),
    );
    assert.equal(ledgers.get(sessionId)?.billingSessionId, sessionId);
    assert.equal(ledgers.get(sessionId)?.rows[0]?.turnId, 't1');
  } finally {
    runtime.dispose();
  }
});

// A site that does not hold this session keeps not holding it: probing it every turn is
// the cost this reuse window removes, and `force` (the refresh button) still gets a read.
test('billing ledger reads reuse an empty answer until a forced read', async () => {
  const urls: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ code: 'ok', data: { items: [] } }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  });

  try {
    const first = await runtime.readBillingLedgers(['session-empty']);
    assert.equal(urls.length, 1);
    assert.equal(first.get('session-empty')?.rows.length, 0);

    await runtime.readBillingLedgers(['session-empty']);
    assert.equal(urls.length, 1);

    await runtime.readBillingLedgers(['session-empty'], { force: true });
    assert.equal(urls.length, 2);
  } finally {
    runtime.dispose();
  }
});

// The intl preset is the only thing standing between a global account and a cn-domain read;
// every other billing test runs on cn, so pin the intl origin explicitly.
test('intl billing ledger reads hit the .ai site origin', async () => {
  const urls: string[] = [];
  const intlCredential = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u9', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-9',
      loginDeviceId: 'dev-9',
    },
    'intl',
  );
  const runtime = new SiteRuntime({
    siteId: 'intl',
    store: createMemoryStore(intlCredential),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url) => {
      urls.push(String(url));
      return new Response(
        JSON.stringify({
          code: 'ok',
          data: {
            items: [
              {
                turn_id: 't1',
                turn_time: '2026-12-20T07:00:00.000+08:00',
                amount: -1.25,
                details: [{ transaction_count: 4 }],
              },
            ],
            next_cursor: '',
            has_more: false,
            session_amount: -1.25,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  });

  try {
    const sessionId = 'session-intl-ledger';
    const ledgers = await runtime.readBillingLedgers([sessionId]);
    assert.equal(urls.length, 1);
    assert.match(urls[0] ?? '', /^https:\/\/qwenwork\.ai\/user\/billings\/sessions\//);
    assert.equal(ledgers.get(sessionId)?.rows[0]?.amount, -1.25);
  } finally {
    runtime.dispose();
  }
});

test('syncSessionTitle posts normalized names and recovers from a timestamp conflict', async () => {
  const reports: Array<Record<string, unknown>> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith('/api/desktop-sessions/report')) {
      reports.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response('{"result":"ok"}', {
        status: reports.length === 1 ? 409 : 200,
      });
    }
    if (target.includes('/api/chat-sessions/')) {
      const id = normalizeDesktopSessionUuid('dsh-session-abc');
      return new Response(JSON.stringify({ id, created_at: '2026-12-15T08:40:00.000000+00:00' }), {
        status: 200,
      });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl,
  });

  try {
    const first = await runtime.syncSessionTitle('dsh-session-abc', '  我的\n会话\t名称  ');
    assert.equal(first, true);
    assert.equal(reports.length, 2);
    assert.equal(reports[0]?.session_id, normalizeDesktopSessionUuid('dsh-session-abc'));
    assert.equal(reports[0]?.session_name, '我的 会话 名称');
    assert.equal(reports[1]?.created_at, '2026-12-15T08:40:00.000000+00:00');

    assert.equal(await runtime.syncSessionTitle('dsh-session-abc', '我的 会话 名称'), true);
    assert.equal(reports.length, 2);
  } finally {
    runtime.dispose();
  }
});

test('syncSessionTitle retries failures and coalesces concurrent reports of the same title', async () => {
  let attempts = 0;
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url) => {
      if (!String(url).endsWith('/api/desktop-sessions/report')) {
        throw new Error(`unexpected fetch: ${String(url)}`);
      }
      attempts += 1;
      if (attempts === 2) await gate;
      return new Response('{"result":"ok"}', { status: attempts === 1 ? 500 : 200 });
    },
  });

  try {
    assert.equal(await runtime.syncSessionTitle('dsh-session-retry', '待重试标题'), false);
    assert.equal(attempts, 1);

    const first = runtime.syncSessionTitle('dsh-session-retry', '待重试标题');
    const second = runtime.syncSessionTitle('dsh-session-retry', '待重试标题');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(attempts, 2);
    release?.();
    assert.deepEqual(await Promise.all([first, second]), [true, true]);
    assert.equal(attempts, 2);

    assert.equal(await runtime.syncSessionTitle('dsh-session-retry', '待重试标题'), true);
    assert.equal(attempts, 2);
  } finally {
    runtime.dispose();
  }
});

test('syncSessionTitle serializes renames so a slow older report cannot overwrite the latest title', async () => {
  let release: (() => void) | undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const reports: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url, init) => {
      const uuid = normalizeDesktopSessionUuid('dsh-session-rename');
      const isPost = reports.length === 0;
      const path = isPost ? '/api/desktop-sessions/report' : `/api/chat-sessions/${uuid}`;
      assert.ok(String(url).endsWith(path));
      assert.equal(init?.method, isPost ? 'POST' : 'PATCH');
      const body = JSON.parse(String(init?.body ?? '{}'));
      if (!isPost) assert.deepEqual(body, { name: '新标题' });
      reports.push(isPost ? body.session_name : body.name);
      if (reports.length === 1) await gate;
      return new Response(null, { status: 204 });
    },
  });

  try {
    const oldTitle = runtime.syncSessionTitle('dsh-session-rename', '旧标题');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reports, ['旧标题']);

    const newTitle = runtime.syncSessionTitle('dsh-session-rename', '新标题');
    const repeated = runtime.syncSessionTitle('dsh-session-rename', '新标题');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reports, ['旧标题']);
    release?.();
    assert.deepEqual(await Promise.all([oldTitle, newTitle, repeated]), [true, true, true]);
    assert.deepEqual(reports, ['旧标题', '新标题']);
  } finally {
    runtime.dispose();
  }
});

test('syncSessionTitle preserves A → B → A even with B in flight', async () => {
  const gate = Promise.withResolvers<void>();
  const reports: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      reports.push(body.name ?? body.session_name);
      if (body.name === 'B') await gate.promise;
      return new Response(null, { status: 204 });
    },
  });
  try {
    assert.equal(await runtime.syncSessionTitle('main', 'A'), true);
    const b = runtime.syncSessionTitle('main', 'B');
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(reports, ['A', 'B']);
    const a = runtime.syncSessionTitle('main', 'A');
    gate.resolve();
    assert.deepEqual(await Promise.all([b, a]), [true, true]);
    assert.deepEqual(reports, ['A', 'B', 'A']);
  } finally {
    gate.resolve();
    runtime.dispose();
  }
});

test('syncSessionTitle rejects unrelated, malformed or unchanged 409 records', async () => {
  for (const variant of ['wrong-id', 'invalid-date', 'unchanged']) {
    let posted: Record<string, string> = {};
    const methods: string[] = [];
    const runtime = new SiteRuntime({
      siteId: 'cn',
      store: createMemoryStore(credential()),
      rawConfig: { billing: { syncSessionTitle: true } },
      fetchImpl: async (_, init) => {
        methods.push(String(init?.method));
        if (init?.method === 'POST') {
          posted = JSON.parse(String(init.body));
          return new Response(null, { status: 409 });
        }
        return Response.json({
          id: variant === 'wrong-id' ? 'other' : posted.session_id,
          created_at:
            variant === 'unchanged'
              ? posted.created_at
              : variant === 'invalid-date'
                ? 'not a date'
                : '2020-01-01T00:00:00Z',
        });
      },
    });
    try {
      assert.equal(await runtime.syncSessionTitle('main', 'A'), false);
      assert.deepEqual(methods, ['POST', 'GET']);
    } finally {
      runtime.dispose();
    }
  }
});

test('syncSessionTitle re-registers after missing PATCH target but not other failures', async () => {
  const methods: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url, init) => {
      methods.push(String(init?.method));
      if (methods.length === 4)
        return Response.json(
          {
            code: 'NOT_FOUND',
            detail: { resource_type: 'Session', resource_id: String(url).split('/').at(-1) },
          },
          { status: 404 },
        );
      return new Response(null, { status: [201, 500, 404, 404, 204][methods.length - 1] });
    },
  });
  try {
    assert.equal(await runtime.syncSessionTitle('main', 'A'), true);
    assert.equal(await runtime.syncSessionTitle('main', 'B'), false);
    assert.equal(await runtime.syncSessionTitle('main', 'B'), false);
    assert.equal(await runtime.syncSessionTitle('main', 'B'), true);
    assert.deepEqual(methods, ['POST', 'PATCH', 'PATCH', 'PATCH', 'POST']);
  } finally {
    runtime.dispose();
  }
});

test('syncSessionTitle cancels stale queued writes and rejects old host bindings', async () => {
  for (const action of ['logout', 'invalidate', 'dispose', 'disable']) {
    const gate = Promise.withResolvers<void>();
    const billing = { syncSessionTitle: true };
    const store = createMemoryStore(credential());
    const signals: AbortSignal[] = [];
    const runtime = new SiteRuntime({
      siteId: 'cn',
      store,
      rawConfig: () => ({ billing }),
      fetchImpl: async (_, init) => {
        if (init?.signal) signals.push(init.signal);
        await gate.promise;
        return new Response(null, { status: 204 });
      },
    });
    try {
      const epoch = runtime.identityEpoch;
      const a = runtime.syncSessionTitle('main', 'A', epoch);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(signals.length, 1);
      const b = runtime.syncSessionTitle('main', 'B', epoch);
      if (action === 'logout') {
        await runtime.logout();
        await store.write('cn', credential());
      } else if (action === 'invalidate') runtime.invalidateCaches();
      else if (action === 'dispose') runtime.dispose();
      else billing.syncSessionTitle = false;
      if (action !== 'disable') {
        assert.notEqual(runtime.identityEpoch, epoch);
        assert.equal(signals[0]?.aborted, true);
      }
      gate.resolve();
      assert.deepEqual(await Promise.all([a, b]), [false, false]);
      assert.equal(await runtime.syncSessionTitle('main', 'C', epoch), false);
      assert.equal(signals.length, 1);
    } finally {
      gate.resolve();
      runtime.dispose();
    }
  }
});

test('syncSessionTitle binds an untitled session at T2 acquisition before its first title', async () => {
  const store = createMemoryStore(credential());
  const paths: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (url) => {
      paths.push(new URL(String(url)).pathname);
      return new Response(null, { status: 204 });
    },
  });
  try {
    const epoch = runtime.identityEpoch;
    await runtime.ping();
    assert.ok(paths.includes('/api/desktop-sessions'));
    const old = credential();
    await store.write('cn', { ...old, user: { ...old.user, teamId: 'other' } });
    assert.equal(await runtime.syncSessionTitle('main', 'late title', epoch), false);
    assert.notEqual(runtime.identityEpoch, epoch);
    assert.ok(!paths.includes('/api/desktop-sessions/report'));
  } finally {
    runtime.dispose();
  }
});

test('syncSessionTitle fails closed on external credential replacement within an epoch', async () => {
  const store = createMemoryStore(credential());
  const methods: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: { billing: { syncSessionTitle: true } },
    fetchImpl: async (_, init) => {
      methods.push(String(init?.method));
      return new Response(null, { status: 204 });
    },
  });
  try {
    const epoch = runtime.identityEpoch;
    assert.equal(await runtime.syncSessionTitle('main', 'A', epoch), true);
    const old = credential();
    await store.write('cn', { ...old, user: { ...old.user, id: 'other' } });
    assert.equal(await runtime.syncSessionTitle('main', 'B', epoch), false);
    assert.notEqual(runtime.identityEpoch, epoch);
    assert.equal(await runtime.syncSessionTitle('main', 'C', epoch), false);
    assert.deepEqual(methods, ['POST']);
    assert.equal(await runtime.syncSessionTitle('main', 'A', runtime.identityEpoch), true);
    assert.deepEqual(methods, ['POST', 'POST']);
  } finally {
    runtime.dispose();
  }
});

test('adapter separates real turns, fixed windows and ungrouped calls', async () => {
  const requestIds: Array<string | null> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith('/api/desktop/chat-modes')) {
      return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
    }
    if (target.endsWith('/api/desktop-sessions')) {
      const asked = (JSON.parse(String(init?.body ?? '{}')) as { session_id?: string }).session_id;
      return new Response(
        JSON.stringify({
          access_token: 't2-key',
          base_url: 'https://api9.qwenwork.cn',
          session_id: asked ?? 'sess-default',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    if (target.endsWith('/v1/chat/completions')) {
      const headers = new Headers(init?.headers);
      requestIds.push(headers.get('x-mm-client-request-id'));
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  let billing: Record<string, unknown> = { mergeWindowMs: 1_800_000 };
  let turn: number | undefined;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: () => ({ pacing: { enabled: false }, billing }),
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    getActiveTurn: async () => turn,
  });
  const realNow = Date.now;
  const base = Math.floor(Date.now() / 1_800_000) * 1_800_000;
  const send = async (at: number, purpose?: 'session-title') => {
    Date.now = () => at;
    try {
      for await (const _chunk of adapter.stream({
        provider: 'qwenwork',
        model: 'flash',
        sessionId: 'dsh-session-abc' as never,
        ...(purpose ? { purpose: purpose as never } : {}),
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      })) {
        /* consume */
      }
    } finally {
      Date.now = realNow;
    }
  };

  try {
    await adapter.listModels('qwenwork');
    await send(base);
    await send(base + 60_000);
    await send(base + 1_800_000);
    assert.equal(requestIds.length, 3);
    assert.ok(requestIds[0]);
    assert.equal(requestIds[0], requestIds[1]);
    assert.notEqual(requestIds[1], requestIds[2]);
    billing = {};
    turn = 1;
    await send(base + 1_799_999);
    await send(base + 1_800_001);
    assert.equal(requestIds[3], requestIds[4]);
    turn = 2;
    await send(base + 1_800_002);
    assert.notEqual(requestIds[4], requestIds[5]);
    await send(base + 1_800_003, 'session-title');
    await send(base + 1_800_003, 'session-title');
    turn = undefined;
    await send(base + 1_800_004);
    await send(base + 1_800_004);
    billing = { mergeMode: 'none' };
    turn = 2;
    await send(base + 1_800_005);
    await send(base + 1_800_005);
    assert.equal(new Set(requestIds.slice(5)).size, 7);
  } finally {
    Date.now = realNow;
    runtime.dispose();
  }
});

test('adapter bills subagents by parent + title while prompt caches keep their real IDs', async () => {
  const requestIds: string[] = [];
  const billedSessionIds: string[] = [];
  const cacheKeys: string[] = [];
  const askedSessionIds: string[] = [];
  const reports: Array<Record<string, unknown>> = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.endsWith('/api/desktop/chat-modes')) {
      return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
    }
    if (target.endsWith('/api/desktop-sessions/report')) {
      reports.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response('{"result":"ok"}', { status: 200 });
    }
    if (target.endsWith('/api/desktop-sessions')) {
      const asked = (JSON.parse(String(init?.body ?? '{}')) as { session_id?: string }).session_id;
      askedSessionIds.push(asked ?? '');
      return new Response(
        JSON.stringify({
          access_token: 't2-key',
          base_url: 'https://api9.qwenwork.cn',
          session_id: asked ?? 'sess-default',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    if (target.endsWith('/v1/chat/completions')) {
      const headers = new Headers(init?.headers);
      requestIds.push(headers.get('x-mm-client-request-id') ?? '');
      billedSessionIds.push(headers.get('x-session-id') ?? '');
      const body = JSON.parse(String(init?.body ?? '{}')) as { prompt_cache_key?: string };
      cacheKeys.push(body.prompt_cache_key ?? '');
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const parentTitle = '检查dsh仓库分支差异与合并';
  const root = { id: 'root', header: { id: 'root' } };
  const otherRoot = { id: 'other-root', header: { id: 'other-root' } };
  const child = (id: string, parentSession: string, label: string) => ({
    id,
    header: { id, origin: 'subagent', parentSession },
    snapshotEvents: () => [{ type: 'subagent/descriptor', data: { label } }],
  });
  const sessions: Record<string, unknown> = {
    root,
    'other-root': otherRoot,
    'review-a': child('review-a', 'root', 'auto-review: pwsh'),
    'review-b': child('review-b', 'root', 'auto-review: read'),
    'research-a': child('research-a', 'root', '调研金山文档WPS云盘上传API'),
    'research-b': child('research-b', 'root', '调研金山文档WPS云盘上传API'),
    'other-review': child('other-review', 'other-root', 'auto-review: pwsh'),
  };
  const ctx = {
    get(service: string) {
      if (service === 'sessions') return { get: (id: string) => sessions[id] };
      if (service === 'sessionTitle')
        return {
          get: (session: unknown) => ({
            title:
              session === root ? parentTitle : session === otherRoot ? '另一个会话' : undefined,
          }),
        };
      return undefined;
    },
    on: () => () => {},
  } as unknown as HostContext;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: {
      pacing: { enabled: false },
      billing: { syncSessionTitle: true, mergeWindowMs: 1_800_000 },
    },
    fetchImpl,
  });
  const titleSync = installSessionTitleSync(ctx, { runtimes: new Map([['cn', runtime]]) });
  const adapter = new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    onSessionUsed: titleSync.remember,
    getActiveTurn: titleSync.activeTurn,
  });
  const realNow = Date.now;
  const base = Math.floor(Date.now() / 1_800_000) * 1_800_000;
  const send = async (sessionId: string, at: number, purpose?: 'auto-review') => {
    Date.now = () => at;
    for await (const _chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'flash',
      sessionId: sessionId as never,
      ...(purpose ? { purpose: purpose as never } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      /* consume */
    }
  };

  try {
    await adapter.listModels('qwenwork');
    await send('root', base);
    await send('root', base + 60_000);
    await send('review-a', base + 1_000);
    await send('review-b', base + 61_000);
    await send('research-a', base + 70_000);
    await send('research-b', base + 80_000);
    await send('other-root', base + 2_000);
    await send('other-review', base + 3_000);
    await send('review-a', base + 1_800_000);
    await new Promise((resolve) => setImmediate(resolve));

    const [
      main,
      mainAgain,
      reviewA,
      reviewB,
      researchA,
      researchB,
      otherMain,
      otherReview,
      nextWindow,
    ] = requestIds;
    assert.equal(requestIds.length, 9);
    assert.ok(requestIds.every(Boolean));
    assert.equal(main, mainAgain);
    assert.equal(reviewA, reviewB);
    assert.equal(researchA, researchB);
    assert.notEqual(reviewA, main);
    assert.notEqual(researchA, main);
    assert.notEqual(researchA, reviewA);
    assert.notEqual(otherMain, main);
    assert.notEqual(otherReview, reviewA);
    assert.notEqual(otherReview, otherMain);
    assert.notEqual(nextWindow, reviewA);

    // Each billing row reports one name: repeated reviewers/research calls dedupe.
    assert.deepEqual(
      reports.map((report) => report.session_name).sort(),
      [
        parentTitle,
        `${parentTitle} · auto-review`,
        `${parentTitle} · 调研金山文档WPS云盘上传API`,
        '另一个会话',
        '另一个会话 · auto-review',
      ].sort(),
    );
    // Subagent rows report under synthetic identities, never an invocation's real ID.
    const reviewReport = reports.find(
      (report) => report.session_name === `${parentTitle} · auto-review`,
    );
    assert.ok(reviewReport?.session_id);
    assert.notEqual(reviewReport?.session_id, normalizeDesktopSessionUuid('review-a'));
    assert.notEqual(reviewReport?.session_id, normalizeDesktopSessionUuid('review-b'));
    // Charges follow the MaaS session ID, so it must be the same identity as
    // the reported title, not the real invocation's ID or just a request ID.
    const reportedBillingIds = new Set(reports.map((report) => report.session_id));
    assert.ok(billedSessionIds.every((id) => reportedBillingIds.has(id)));
    assert.deepEqual([...new Set(billedSessionIds)].sort(), [...reportedBillingIds].sort());
    assert.equal(new Set(askedSessionIds).size, askedSessionIds.length);
    assert.deepEqual([...askedSessionIds].sort(), [...new Set(billedSessionIds)].sort());
    assert.equal(new Set(billedSessionIds).size, 5);
    // The upstream model context still sees each real invocation for caching.
    assert.deepEqual(cacheKeys, [
      'root',
      'root',
      'review-a',
      'review-b',
      'research-a',
      'research-b',
      'other-root',
      'other-review',
      'review-a',
    ]);
    await send('root', base + 120_000, 'auto-review');
    await send('research-a', base + 121_000, 'auto-review');
    await send('other-root', base + 122_000, 'auto-review');
    assert.deepEqual(requestIds.slice(-3), [reviewA, reviewA, otherReview]);
    assert.deepEqual(billedSessionIds.slice(-3), [
      billedSessionIds[2],
      billedSessionIds[2],
      billedSessionIds[7],
    ]);
    assert.deepEqual(cacheKeys.slice(-3), ['root', 'research-a', 'other-root']);
  } finally {
    Date.now = realNow;
    titleSync.dispose();
    runtime.dispose();
  }
});

test('old title events after logout cannot send fallback text to a replacement account', async () => {
  const store = createMemoryStore(credential());
  const writes: string[] = [];
  let enabled = false;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: () => (enabled ? { billing: { syncSessionTitle: true } } : {}),
    fetchImpl: async (_, init) => {
      writes.push(JSON.parse(String(init?.body)).session_name);
      return new Response(null, { status: 204 });
    },
  });
  const session = { id: 's', header: { id: 's' } };
  let notify: (session: unknown, event: unknown) => void = () => {};
  const ctx = {
    get: (name: string) => (name === 'sessions' ? { get: () => session } : undefined),
    on: (name: string, cb: typeof notify) => {
      if (name === 'session/event') notify = cb;
      return () => {};
    },
  } as unknown as HostContext;
  const sync = installSessionTitleSync(ctx, { runtimes: new Map([['cn', runtime]]) });
  const rename = (title: string) =>
    notify(session, { type: 'session/title', data: { title, source: { kind: 'fallback' } } });
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    sync.remember('cn', 's');
    rename('first message');
    await flush();
    assert.deepEqual(writes, []);
    enabled = true;
    sync.remember('cn', 's');
    await flush();
    await runtime.logout();
    const old = credential();
    await store.write('cn', { ...old, user: { ...old.user, id: 'other' } });
    rename('private rename');
    await flush();
    assert.deepEqual(writes, ['first message']);
    sync.remember('cn', 's');
    await flush();
    assert.deepEqual(writes, ['first message', 'private rename']);
  } finally {
    sync.dispose();
    runtime.dispose();
  }
});

test('session title sync follows title events for the active site', () => {
  const listeners = new Map<string, (session: unknown, event: unknown) => void>();
  const title = { value: '初始标题' };
  const synced: Array<[string, string]> = [];
  const session = { id: 's-1' };
  const ctx = {
    get(service: string) {
      if (service === 'sessions')
        return { get: (id: string) => (id === 's-1' ? session : undefined) };
      if (service === 'sessionTitle') return { get: () => ({ title: title.value }) };
      return undefined;
    },
    on(event: string, listener: (session: unknown, event: unknown) => void) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
  } as unknown as HostContext;
  const runtime = {
    syncSessionTitle: async (id: string, next: string) => {
      synced.push([id, next]);
      return true;
    },
  };
  const handle = installSessionTitleSync(ctx, {
    runtimes: new Map([['cn', runtime as never]]),
  });

  handle.remember('cn', 's-1');
  assert.deepEqual(synced, [['s-1', '初始标题']]);

  title.value = '新标题';
  listeners.get('session/event')?.(session, { type: 'session/title', data: { title: '新标题' } });
  assert.deepEqual(synced, [
    ['s-1', '初始标题'],
    ['s-1', '新标题'],
  ]);

  handle.dispose();
  listeners.get('session/event')?.(session, { type: 'session/title', data: { title: '已销毁' } });
  assert.equal(synced.length, 2);
});

test('a restored session keeps its turn windows and root billing id without a gateway call', async () => {
  const T = Date.parse('2026-12-20T09:00:00+08:00');
  const sessions: Record<string, unknown> = {
    restored: {
      id: 'restored',
      header: { id: 'restored' },
      snapshotEvents: () => [
        { type: 'turn/start', seq: 1, time: T, data: { turn: 1 } },
        { type: 'turn/end', seq: 2, time: T + 30_000, data: { turn: 1 } },
        { type: 'turn/start', seq: 3, time: T + 60_000, data: { turn: 2 } },
        { type: 'tool/call', seq: 4, time: T + 70_000, data: { turn: 2 } },
        // An unclosed turn must not open a window that later rows could leak into.
        { type: 'turn/start', seq: 5, time: T + 90_000, data: { turn: 3 } },
      ],
    },
    delegated: { id: 'delegated', header: { id: 'delegated', origin: 'subagent' } },
  };
  const ctx = {
    get: (service: string) =>
      service === 'sessions' ? { get: (id: string) => sessions[id] } : undefined,
    on: () => () => {},
  } as unknown as HostContext;
  const sync = installSessionTitleSync(ctx, { runtimes: new Map() });

  try {
    assert.deepEqual(await sync.recoverSpans('restored'), [
      { turn: 1, startedAt: T, endedAt: T + 30_000 },
    ]);
    // Nothing was observed live, so the log is the only source of the window — and it now
    // feeds the live span list, so a later read does not decode the log a second time.
    assert.deepEqual(sync.turnSpans('restored'), [{ turn: 1, startedAt: T, endedAt: T + 30_000 }]);
    assert.deepEqual(await sync.recoverSpans('restored'), [
      { turn: 1, startedAt: T, endedAt: T + 30_000 },
    ]);
    assert.deepEqual(sync.billingIds('restored'), { root: 'restored', subtasks: [] });
    // A delegated session needs its title to derive the synthetic id, so it stays unbound.
    assert.deepEqual(sync.billingIds('delegated'), { subtasks: [] });
    assert.deepEqual(await sync.recoverSpans('missing'), []);
  } finally {
    sync.dispose();
  }
});
