import assert from 'node:assert/strict';
import test from 'node:test';
import { HarnessError } from '@deepseek-ai/dsh-llm';
import {
  createQwenWorkWebSearchProvider,
  QWENWORK_WEB_SEARCH_PROVIDER_ID,
  SiteRuntime,
} from 'dsh-qwenwork-connect';
import { normalizeCredential } from 'dsh-qwenwork-connect/core';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

test('DSH web search provider wraps QwenWork MaaS /v1/tools/web-search with credential readiness & structured errors', async () => {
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
    assert.equal(await provider.ready?.('qwenwork'), false);
    await assert.rejects(
      () => provider.search({ query: 'hello', llmProvider: 'qwenwork' }),
      (err: unknown) =>
        err instanceof HarnessError && err.code === 'WEB_PROVIDER_CREDENTIAL_MISSING',
    );
    await assert.rejects(
      () => provider.search({ query: 'hello', llmProvider: 'qwenwork' }, AbortSignal.abort()),
      (err: unknown) => err instanceof HarnessError && err.code === 'WEB_ABORTED',
    );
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

  let seenBody: { query?: string; count?: number } | null = null;
  const signedInRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/desktop-sessions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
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
        seenBody = JSON.parse(String(init?.body ?? '{}')) as { query?: string; count?: number };
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('authorization'), 'Bearer t2-ws-token');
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
    assert.equal(await provider.ready?.('qwenwork'), true);
    const result = await provider.search({
      query: 'DeepSeek Harness 0.3',
      maxResults: 5,
      llmProvider: 'qwenwork',
    });
    assert.equal((seenBody as { query?: string } | null)?.query, 'DeepSeek Harness 0.3');
    assert.equal((seenBody as { count?: number } | null)?.count, 10);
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
