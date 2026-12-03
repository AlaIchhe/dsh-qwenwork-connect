import test from 'node:test';
import assert from 'node:assert/strict';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import { encodeBody } from '../dist/core/index.js';
import { QwenWorkLlmAdapter, SiteRuntime } from '../dist/host/index.js';

function credential() {
  return {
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
}

function createFixture({ rawConfig = {}, fetchImpl } = {}) {
  const cred = credential();
  const memStore = {
    read: async () => cred,
    write: async () => undefined,
    update: async (_siteId, fn) => fn(cred),
    clear: async () => false,
  };
  const runtime = new SiteRuntime({ siteId: 'cn', store: memStore, rawConfig, fetchImpl });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });
  return { runtime, adapter };
}

function frameChunk(text, finishReason = null) {
  const inner = JSON.stringify({
    choices: [{ delta: { content: text }, ...(finishReason ? { finish_reason: finishReason } : {}) }],
  });
  const outer = JSON.stringify({ statusCodeValue: 200, body: encodeBody(inner) });
  return `data: ${outer}\n\n`;
}

async function streamWith({ rawConfig, fetchImpl }) {
  const ctx = new Context();
  const fiber = ctx.plugin(LlmRuntime);
  await fiber.ready;
  const { runtime, adapter } = createFixture({ rawConfig, fetchImpl });
  ctx.llm.registerAdapter(['qwenwork'], adapter);

  const chunks = [];
  let failure = null;
  try {
    const prepared = await ctx.llm.prepareCall({ provider: 'qwenwork', model: 'flash' });
    for await (const chunk of prepared.stream({
      ...prepared.config,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'ping' }] })],
    })) {
      chunks.push(chunk);
    }
  } catch (error) {
    failure = error;
  } finally {
    runtime.dispose();
    await fiber.dispose();
  }
  const finish = chunks.find((c) => c.type === 'finish');
  return { chunks, finish, failure };
}

test('keepalive-only queue trips the first-content timeout instead of streaming forever', async () => {
  let timer = null;
  let failsafe = null;
  const fetchImpl = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        // A queued 200 response pings with comment frames while it waits for its turn.
        timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            /* stream already cancelled */
          }
        }, 15);
        // Nothing else ends this stream if the deadline never fires, and a hanging
        // test hides the failure mode. Ending it reports a wrong outcome instead.
        failsafe = setTimeout(() => {
          clearInterval(timer);
          try {
            controller.close();
          } catch {
            /* already closed */
          }
        }, 4_000);
      },
      cancel() {
        clearInterval(timer);
        clearTimeout(failsafe);
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const startedAt = Date.now();
  const { failure, finish } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 200, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  const elapsed = Date.now() - startedAt;
  clearInterval(timer);
  clearTimeout(failsafe);

  const code = failure?.code ?? finish?.reason?.failure?.code;
  assert.equal(code, 'TIMEOUT', `expected TIMEOUT, got ${code} (${failure?.message ?? finish?.reason?.failure?.message})`);
  // Bounded by the configured deadline, not by the client giving up eventually.
  assert.ok(elapsed < 5_000, `timed out after ${elapsed}ms`);
});

test('content followed by keepalives still finishes normally', async () => {
  let timer = null;
  const fetchImpl = async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(frameChunk('活着')));
        timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keepalive\n\n'));
          } catch {
            /* stream already closed */
          }
        }, 15);
        setTimeout(() => {
          if (timer !== null) clearInterval(timer);
          try {
            controller.enqueue(encoder.encode(frameChunk('', 'stop') + 'data: [DONE]\n\n'));
            controller.close();
          } catch {
            /* stream already cancelled */
          }
        }, 250);
      },
      cancel() {
        if (timer !== null) clearInterval(timer);
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const { chunks, failure } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 200, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  if (timer !== null) clearInterval(timer);

  assert.equal(failure, null);
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === '活着'));
  const finish = chunks.find((c) => c.type === 'finish');
  assert.equal(finish?.reason?.kind, 'stop');
});