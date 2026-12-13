import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QWENWORK_COMMAND_NAME,
  QWENWORK_WEB_SEARCH_PROVIDER_ID,
  SiteRuntime,
  createQwenWorkCommand,
  createQwenWorkWebSearchProvider,
} from '../dist/host/index.js';
import { normalizeCredential } from '../dist/core/index.js';

function fakeJwt(payload) {
  const enc = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
  return `${enc({ alg: 'RS256', typ: 'JWT' })}.${enc(payload)}.sig`;
}

function createMemoryStore(initial) {
  let current = initial;
  return {
    async read() { return current; },
    async write(_s, next) { current = next; },
    async update(_s, mutate) {
      current = await mutate(current);
      return current;
    },
    async clear() {
      const had = current !== undefined;
      current = undefined;
      return had;
    },
  };
}

test('DSH web search provider wraps QwenWork MaaS /v1/tools/web-search with credential readiness', async () => {
  const signedOutRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(undefined),
    rawConfig: {},
    fetchImpl: async () => new Response('unexpected', { status: 500 }),
  });

  try {
    const provider = createQwenWorkWebSearchProvider(new Map([['cn', signedOutRuntime]]));
    assert.equal(provider.id, QWENWORK_WEB_SEARCH_PROVIDER_ID);
    assert.equal(provider.available(), true);
    assert.equal(await provider.ready('qwenwork'), false);
  } finally {
    signedOutRuntime.dispose();
  }

  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-ws', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-ws',
      loginDeviceId: 'dev-ws',
    },
    'cn',
  );

  let seenBody = null;
  const signedInRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/desktop-sessions')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        return new Response(
          JSON.stringify({
            access_token: 't2-ws-token',
            base_url: 'https://api9.qwenwork.cn',
            session_id: body.session_id ?? 'sess-ws',
            ttl_ms: 3_600_000,
            expires_at_ms: Date.now() + 3_600_000,
          }),
          { status: 201 },
        );
      }
      if (u === 'https://api9.qwenwork.cn/v1/tools/web-search') {
        seenBody = JSON.parse(String(init?.body ?? '{}'));
        assert.equal(init?.headers?.Authorization, 'Bearer t2-ws-token');
        return new Response(
          JSON.stringify({
            provider: 'qwenwork',
            query: seenBody.query,
            results: [
              {
                title: 'DSH Release',
                url: 'https://example.com/dsh',
                mainBody: 'DSH 0.3.0 release notes',
                published_at: '2026-12-13',
                score: 0.98,
              },
            ],
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${u}`);
    },
  });

  try {
    const provider = createQwenWorkWebSearchProvider(new Map([['cn', signedInRuntime]]));
    assert.equal(await provider.ready('qwenwork'), true);
    const result = await provider.search({
      query: 'DeepSeek Harness 0.3',
      maxResults: 5,
      llmProvider: 'qwenwork',
    });
    assert.equal(seenBody?.query, 'DeepSeek Harness 0.3');
    assert.equal(seenBody?.count, 10);
    assert.equal(result.truncated, false);
    assert.deepEqual(result.sources, [
      {
        url: 'https://example.com/dsh',
        title: 'DSH Release',
        snippet: 'DSH 0.3.0 release notes',
        publishedAt: '2026-12-13',
      },
    ]);
  } finally {
    signedInRuntime.dispose();
  }
});

test('/qwenwork slash command handles help, status, refresh, ping, and unknown actions', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-cmd', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-cmd',
      loginDeviceId: 'dev-cmd',
    },
    'cn',
  );

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl: async (url) => {
      const u = String(url);
      if (u.endsWith('/algo/api/v1/ping')) {
        return new Response('ok', { status: 200 });
      }
      if (u.endsWith('/api/desktop-sessions')) {
        return new Response(
          JSON.stringify({
            access_token: 't2-cmd',
            base_url: 'https://api9.qwenwork.cn',
            session_id: '00000000-0000-4000-8000-000000000001',
            ttl_ms: 3_600_000,
            expires_at_ms: Date.now() + 3_600_000,
          }),
          { status: 201 },
        );
      }
      if (u.endsWith('/api/desktop/chat-modes')) {
        return new Response(
          JSON.stringify({
            schema_version: 2,
            catalog: [
              { key: 'qwen4-max', format: 'anthropic/messages', enable: true, is_vl: true, is_reasoning: true },
            ],
          }),
          { status: 200 },
        );
      }
      if (u.includes('/api/v1/adapter/user/account-context')) {
        return new Response(
          JSON.stringify({
            code: 'ok',
            data: {
              user: { id: 'u-cmd', name: 'Alice', is_biz: false },
              plan: { pid: 'pro', name: 'Pro', is_personal_version: true },
              quota: { total: 1000, used: 200, remaining: 800 },
            },
          }),
          { status: 200 },
        );
      }
      if (u.includes('/api/v1/adapter/user/wallets')) {
        return new Response(
          JSON.stringify({ code: 'ok', data: { daily_balance: 100, monthly_balance: 500, longterm_balance: 200 } }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected fetch: ${u}`);
    },
  });

  let refreshNotified = 0;
  const cmd = createQwenWorkCommand({
    runtimes: new Map([['cn', runtime]]),
    onModelsChanged: () => { refreshNotified += 1; },
  });

  try {
    assert.equal(cmd.name, QWENWORK_COMMAND_NAME);
    const ac = new AbortController();

    const help = await cmd.handler({ rawInput: 'help', signal: ac.signal });
    assert.equal(help.kind, 'success');
    assert.match(help.text ?? '', /\/qwenwork/);

    const status = await cmd.handler({ rawInput: '', signal: ac.signal });
    assert.equal(status.kind, 'success');
    assert.match(status.text ?? '', /Alice/);
    assert.match(status.text ?? '', /800/);
    assert.match(status.text ?? '', /模型 1\/1/);

    const refresh = await cmd.handler({ rawInput: 'refresh cn', signal: ac.signal });
    assert.equal(refresh.kind, 'success');
    assert.equal(refreshNotified, 1);

    const ping = await cmd.handler({ rawInput: 'ping', signal: ac.signal });
    assert.equal(ping.kind, 'success');
    assert.match(ping.text ?? '', /OK/);

    const bad = await cmd.handler({ rawInput: 'bogus', signal: ac.signal });
    assert.equal(bad.kind, 'error');
  } finally {
    runtime.dispose();
  }
});
