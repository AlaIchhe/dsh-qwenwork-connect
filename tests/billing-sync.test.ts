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
