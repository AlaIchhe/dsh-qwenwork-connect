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

test('resolved metadata advertises the thinking levels the gateway implements', async () => {
  const ctx = new Context();
  const fiber = ctx.plugin(LlmRuntime);
  await fiber.ready;
  const { runtime, adapter } = createFixture();
  ctx.llm.registerAdapter(['qwenwork'], adapter);

  try {
    const info = await ctx.llm.resolveModelInfo('qwenwork', 'deepseek-flash');
    assert.equal(info.reasoning?.efforts?.length, 3);
    assert.deepEqual(
      info.reasoning?.efforts?.map((effort) => String(effort.id)),
      ['low', 'medium', 'xhigh'],
    );
    assert.equal(String(info.reasoning?.defaultEffort), 'medium');
    // The gateway always returns reasoning_content, so no level means "no thinking".
    assert.equal(
      info.reasoning?.efforts?.some((effort) => String(effort.id) === 'off'),
      false,
    );
  } finally {
    runtime.dispose();
    await fiber.dispose();
  }
});

test('the selected level reaches parameters.reasoning_effort on the wire', async () => {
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
    for (const level of ['low', 'xhigh']) {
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

    assert.equal(captured.length, 2);
    assert.equal(captured[0]?.reasoning_effort, 'low');
    assert.equal(captured[1]?.reasoning_effort, 'xhigh');
    assert.equal(captured[0]?.enable_thinking, true);
  } finally {
    runtime.dispose();
    await fiber.dispose();
  }
});
