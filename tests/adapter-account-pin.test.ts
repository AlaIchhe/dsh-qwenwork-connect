import assert from 'node:assert/strict';
import test from 'node:test';
import type { GenerateOptions } from '@deepseek-ai/dsh-llm';
import { QwenWorkLlmAdapter, SiteRuntime } from 'dsh-qwenwork-connect';
import { type CredentialVaultStore, normalizeSiteVault } from 'dsh-qwenwork-connect/core';
import { createMemoryStore } from './helpers/fixtures.ts';

const options: GenerateOptions = {
  provider: 'qwenwork',
  model: 'only-a',
  sessionId: 'pin-test' as GenerateOptions['sessionId'],
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
};

function fixture() {
  let vault = normalizeSiteVault(
    {
      schemaVersion: 4,
      activeAccountId: 'acc-a',
      accounts: ['a', 'b'].map((id) => ({
        id: `acc-${id}`,
        credential: { token: `token-${id}`, user: { id } },
      })),
    },
    'cn',
  );
  const store: CredentialVaultStore = {
    ...createMemoryStore(),
    async readVault() {
      return vault;
    },
    async writeVault(_site, next) {
      vault = next;
    },
    async updateVault(_site, mutate) {
      vault = (await mutate(vault)) ?? vault;
      return vault;
    },
  };
  const sent: string[] = [];
  const billed: (string | undefined)[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: { pacing: { enabled: false }, billing: { mergeMode: 'turn' } },
    fetchImpl: async (url, init) => {
      const auth = new Headers(init?.headers).get('authorization');
      const id = auth?.slice(-1);
      const format = 'openai/chat-completions';
      if (String(url).endsWith('/api/desktop/chat-modes')) {
        return Response.json({
          schema_version: 2,
          catalog: [{ key: `only-${id}`, enable: true, format, max_input_tokens: 200000 }],
          subtask_routing: { title_generation: { key: `title-${id}`, format } },
        });
      }
      const body = JSON.parse(String(init?.body));
      if (String(url).endsWith('/api/desktop-sessions')) {
        return Response.json({
          session_id: body.session_id,
          access_token: `maas-${id}`,
          base_url: 'https://maas.example.test',
          expires_in: 3600,
        });
      }
      assert.equal(String(url), 'https://maas.example.test/v1/chat/completions');
      sent.push(`${auth}:${body.model}`);
      return new Response(
        'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    },
  });
  const adapter = new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    async getActiveTurn() {
      await runtime.activateAccount('acc-b');
      return 1;
    },
    async onSessionUsed(_site, session, _purpose, accountId) {
      billed.push(accountId);
      return session;
    },
  });
  return { adapter, runtime, store, sent, billed };
}

test('switch during turn lookup cannot reroute the prompt or its billing', async (t) => {
  const { adapter, runtime, sent, billed } = fixture();
  t.after(() => runtime.dispose());
  await Array.fromAsync(adapter.stream(options));
  assert.equal(runtime.activeAccountId(), 'acc-b');
  assert.deepEqual(sent, ['Bearer maas-a:only-a']);
  assert.deepEqual(billed, ['acc-a']);
  assert.equal(runtime.perfSummary('only-a', 'acc-a')?.samples, 1);
  assert.equal(runtime.perfSummary('only-a', 'acc-b'), undefined);
});

test('prepared title calls and retries retain the original account and title route', async (t) => {
  const { adapter, runtime, sent, billed } = fixture();
  t.after(() => runtime.dispose());
  const prepared = await adapter.prepareCall(options.provider, options.model);
  await runtime.activateAccount('acc-b');
  // The host registers this purpose outside the standalone LLM package's type map.
  const run = () =>
    Array.fromAsync(prepared.stream({ ...options, purpose: 'session-title' as never }));
  await run();
  await run();
  assert.deepEqual(sent, ['Bearer maas-a:title-a', 'Bearer maas-a:title-a']);
  assert.deepEqual(billed, ['acc-a', 'acc-a']);
  await runtime.removeAccount('acc-a');
  await assert.rejects(run(), { code: 'MISSING_CREDENTIAL' });
  assert.equal(sent.length, 2);
  assert.equal(billed.length, 2);
});

test('a stale site catalog cannot override an externally changed or empty vault', async (t) => {
  const { adapter, runtime, store } = fixture();
  t.after(() => runtime.dispose());
  await runtime.refreshCatalog();
  await store.updateVault('cn', async (v) => ({ ...v!, activeAccountId: 'acc-b' }));
  assert.equal((await adapter.resolveModel(options.provider, 'only-b')).id, 'only-b');
  await store.updateVault('cn', async (v) => ({ ...v!, activeAccountId: null, accounts: [] }));
  await assert.rejects(adapter.prepareCall(options.provider, 'only-b'), {
    code: 'MISSING_CREDENTIAL',
  });
});
