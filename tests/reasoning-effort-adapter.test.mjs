import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import { decodeBody, encodeBody } from '../dist/core/index.js';
import { QwenWorkLlmAdapter, SiteRuntime } from '../dist/host/index.js';

function createFixture({ rawConfig = {}, fetchImpl } = {}) {
  const credential = {
    schemaVersion: 2,
    siteId: 'cn',
    token: 'tok-test',
    refreshToken: 'ref-test',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    loginDeviceId: 'machine-test',
    loginMethod: 'device-flow',
    user: {
      id: 'user-1',
      name: 'Tester',
      username: 'tester',
      email: 'tester@example.com',
      organizationId: null,
      dataPolicyAgreed: true,
    },
  };
  const memStore = {
    read: async () => credential,
    write: async () => undefined,
    update: async (_siteId, fn) => fn(credential),
    clear: async () => false,
  };
  const runtime = new SiteRuntime({ siteId: 'cn', store: memStore, rawConfig, fetchImpl });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });
  return { runtime, adapter };
}

test('resolved metadata advertises selectable thinking levels with defaultEffort high', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(LlmRuntime);
  await fiber.ready;
  const { runtime, adapter } = createFixture();
  ctx.llm.registerAdapter(['qwenwork'], adapter);

  try {
    const info = await ctx.llm.resolveModelInfo('qwenwork', 'deepseek-flash');
    assert.deepEqual(
      info.reasoning?.efforts?.map((effort) => String(effort.id)),
      ['low', 'medium', 'high', 'xhigh'],
    );
    // Declaring defaultEffort: 'high' suppresses DSH's synthetic top-of-list "Default"
    // entry and lands unselected calls cleanly on High.
    assert.equal(String(info.reasoning?.defaultEffort), 'high');
    // Neither `off` nor `none` is advertised because some models still emit reasoning_content.
    assert.equal(
      info.reasoning?.efforts?.some((effort) => String(effort.id) === 'off' || String(effort.id) === 'none'),
      false,
    );
  } finally {
    runtime.dispose();
    await fiber.dispose();
  }
});

test('non-reasoning catalog models omit reasoning metadata', async () => {
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        qwork: [
          {
            key: 'non-reasoning-model',
            display_name: 'Plain Model',
            enable: true,
            is_vl: false,
            is_reasoning: false,
            price_factor: 0.1,
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

  const ctx = new Context();
  const fiber = ctx.plugin(LlmRuntime);
  await fiber.ready;
  const { runtime, adapter } = createFixture({ fetchImpl });
  ctx.llm.registerAdapter(['qwenwork'], adapter);

  try {
    await runtime.refreshCatalog(true);
    const info = await ctx.llm.resolveModelInfo('qwenwork', 'non-reasoning-model');
    assert.equal(info.reasoning, undefined);
  } finally {
    runtime.dispose();
    await fiber.dispose();
  }
});

test('omitted reasoningEffort resolves to defaultEffort high while selected levels reach the wire', async () => {
  const captured = [];
  const fetchImpl = async (_url, init) => {
    if (typeof init?.body === 'string') {
      const parsed = JSON.parse(decodeBody(init.body));
      captured.push(parsed?.parameters ?? null);
    }
    const inner = JSON.stringify({
      choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }],
    });
    const outer = JSON.stringify({ statusCodeValue: 200, body: encodeBody(inner) });
    return new Response(`data: ${outer}\n\ndata: [DONE]\n\n`, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    });
  };

  const ctx = new Context();
  const fiber = ctx.plugin(LlmRuntime);
  await fiber.ready;
  const { runtime, adapter } = createFixture({ fetchImpl });
  ctx.llm.registerAdapter(['qwenwork'], adapter);

  try {
    const defaultPrepared = await ctx.llm.prepareCall({
      provider: 'qwenwork',
      model: 'deepseek-flash',
    });
    assert.equal(String(defaultPrepared.config.reasoningEffort), 'high');
    for await (const _chunk of defaultPrepared.stream({
      ...defaultPrepared.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }] })],
    })) {
      // drain
    }

    for (const level of ['low', 'medium', 'high', 'xhigh']) {
      const prepared = await ctx.llm.prepareCall({
        provider: 'qwenwork',
        model: 'deepseek-flash',
        reasoningEffort: level,
      });
      for await (const _chunk of prepared.stream({
        ...prepared.config,
        messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }] })],
      })) {
        // drain
      }
    }

    assert.equal(captured.length, 5);
    assert.equal(captured[0]?.reasoning_effort, 'high');
    assert.equal(captured[0]?.enable_thinking, true);
    assert.equal(captured[1]?.reasoning_effort, 'low');
    assert.equal(captured[2]?.reasoning_effort, 'medium');
    assert.equal(captured[3]?.reasoning_effort, 'high');
    assert.equal(captured[4]?.reasoning_effort, 'xhigh');
  } finally {
    runtime.dispose();
    await fiber.dispose();
  }
});
