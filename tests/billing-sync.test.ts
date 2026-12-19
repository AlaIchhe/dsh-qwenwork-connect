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
      return new Response(JSON.stringify({ created_at: '2026-12-15T08:40:00.000000+00:00' }), {
        status: 200,
      });
    }
    throw new Error(`unexpected fetch: ${target}`);
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: {},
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
    rawConfig: {},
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
    rawConfig: {},
    fetchImpl: async (url, init) => {
      if (!String(url).endsWith('/api/desktop-sessions/report')) {
        throw new Error(`unexpected fetch: ${String(url)}`);
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as { session_name?: string };
      reports.push(body.session_name ?? '');
      if (reports.length === 1) await gate;
      return new Response('{"result":"ok"}', { status: 200 });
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

test('adapter reuses one billing request id per session within the merge window', async () => {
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
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credential()),
    rawConfig: { pacing: { enabled: false }, billing: { mergeWindowMs: 1_800_000 } },
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });
  const realNow = Date.now;
  const base = Math.floor(Date.now() / 1_800_000) * 1_800_000;
  const send = async (at: number) => {
    Date.now = () => at;
    try {
      for await (const _chunk of adapter.stream({
        provider: 'qwenwork',
        model: 'flash',
        sessionId: 'dsh-session-abc' as never,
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
    rawConfig: { pacing: { enabled: false }, billing: { mergeWindowMs: 1_800_000 } },
    fetchImpl,
  });
  const titleSync = installSessionTitleSync(ctx, { runtimes: new Map([['cn', runtime]]) });
  const adapter = new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    onSessionUsed: (siteId, sessionId) => titleSync.remember(siteId, sessionId),
  });
  const realNow = Date.now;
  const base = Math.floor(Date.now() / 1_800_000) * 1_800_000;
  const send = async (sessionId: string, at: number) => {
    Date.now = () => at;
    for await (const _chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'flash',
      sessionId: sessionId as never,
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
  } finally {
    Date.now = realNow;
    titleSync.dispose();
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
