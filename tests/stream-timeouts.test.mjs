import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough, Readable } from 'node:stream';
import { Context } from '@deepseek-ai/cordis';
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm';
import {
  GatewayClient,
  MAX_SSE_BUFFER_BYTES,
  encodeBody,
  pollDeviceToken,
} from '../dist/core/index.js';
import { QwenWorkLlmAdapter, SiteRuntime } from '../dist/host/index.js';

function credential({ expired = false } = {}) {
  return {
    schemaVersion: 2,
    siteId: 'cn',
    token: 'dt-test-token',
    refreshToken: 'rt-live-SECRET-9876543210',
    expiresAt: new Date(Date.now() + (expired ? -60_000 : 3_600_000)).toISOString(),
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

function frameChunk(text, finishReason = null) {
  const inner = JSON.stringify({
    choices: [{ delta: { content: text }, ...(finishReason ? { finish_reason: finishReason } : {}) }],
  });
  const outer = JSON.stringify({ statusCodeValue: 200, body: encodeBody(inner) });
  return `data: ${outer}\n\n`;
}

function sseResponse(setup) {
  const pass = new PassThrough();
  const cleanup = setup(pass);
  pass.once('close', () => cleanup?.());
  return new Response(Readable.toWeb(pass), {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

async function streamWith({ rawConfig = {}, fetchImpl, expired = false, tracer } = {}) {
  const cred = credential({ expired });
  const memStore = {
    read: async () => cred,
    write: async () => undefined,
    update: async (_siteId, fn) => fn(cred),
    clear: async () => false,
  };
  const runtime = new SiteRuntime({ siteId: 'cn', store: memStore, rawConfig, fetchImpl });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]), tracer });

  const ctx = new Context();
  const fiber = ctx.plugin(LlmRuntime);
  await fiber.ready;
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

test('keepalive-only queue trips the first-content timeout instead of hanging forever', async () => {
  let timer = null;
  let failsafe = null;
  const fetchImpl = async () =>
    sseResponse((pass) => {
      timer = setInterval(() => {
        if (!pass.destroyed) pass.write(': keepalive\n\n');
      }, 20);
      failsafe = setTimeout(() => {
        clearInterval(timer);
        if (!pass.destroyed) pass.end();
      }, 3_000);
      return () => {
        clearInterval(timer);
        clearTimeout(failsafe);
      };
    });

  const startedAt = Date.now();
  const { failure, finish } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 200, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  const elapsed = Date.now() - startedAt;
  clearInterval(timer);
  clearTimeout(failsafe);

  const code = failure?.code ?? finish?.reason?.failure?.code;
  assert.equal(code, 'TIMEOUT');
  assert.ok(elapsed < 1_500, `expected timeout near 200ms, got ${elapsed}ms`);
});

test('skip-only data frames (e.g. data: {}) also keep the first-content timeout armed', async () => {
  let timer = null;
  let failsafe = null;
  const fetchImpl = async () =>
    sseResponse((pass) => {
      timer = setInterval(() => {
        if (!pass.destroyed) pass.write('data: {}\n\n');
      }, 20);
      failsafe = setTimeout(() => {
        clearInterval(timer);
        if (!pass.destroyed) pass.end();
      }, 3_000);
      return () => {
        clearInterval(timer);
        clearTimeout(failsafe);
      };
    });

  const startedAt = Date.now();
  const { failure, finish } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 200, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  const elapsed = Date.now() - startedAt;
  clearInterval(timer);
  clearTimeout(failsafe);

  const code = failure?.code ?? finish?.reason?.failure?.code;
  assert.equal(code, 'TIMEOUT');
  assert.ok(elapsed < 1_500, `expected timeout near 200ms, got ${elapsed}ms`);
});

test('content followed by keepalives still finishes normally', async () => {
  let timer = null;
  let endTimer = null;
  const fetchImpl = async () =>
    sseResponse((pass) => {
      pass.write(frameChunk('活着'));
      timer = setInterval(() => {
        if (!pass.destroyed) pass.write(': keepalive\n\n');
      }, 20);
      endTimer = setTimeout(() => {
        clearInterval(timer);
        if (!pass.destroyed) {
          pass.write(frameChunk('', 'stop') + 'data: [DONE]\n\n');
          pass.end();
        }
      }, 260);
      return () => {
        clearInterval(timer);
        clearTimeout(endTimer);
      };
    });

  const { chunks, failure, finish } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 200, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  clearInterval(timer);
  clearTimeout(endTimer);

  assert.equal(failure, null);
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === '活着'));
  assert.equal(finish?.reason?.kind, 'stop');
});

test('silence after first content trips the idle timeout', async () => {
  let failsafe = null;
  const fetchImpl = async () =>
    sseResponse((pass) => {
      pass.write(frameChunk('首帧'));
      failsafe = setTimeout(() => {
        if (!pass.destroyed) pass.end();
      }, 3_000);
      return () => clearTimeout(failsafe);
    });

  const startedAt = Date.now();
  const { failure, finish } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 5_000, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  const elapsed = Date.now() - startedAt;
  clearTimeout(failsafe);

  const code = failure?.code ?? finish?.reason?.failure?.code;
  assert.equal(code, 'TIMEOUT');
  assert.ok(elapsed < 1_500, `expected idle timeout near 200ms, got ${elapsed}ms`);
});

test('refresh rejection redacts echoed refresh_token across LlmError and debugTrace', async () => {
  const traceEvents = [];
  const tracer = { record: (event, data) => traceEvents.push({ event, data }) };
  const { failure, finish } = await streamWith({
    expired: true,
    tracer,
    fetchImpl: async () =>
      new Response(
        JSON.stringify({
          code: '400',
          error: 'invalid_grant',
          refresh_token: 'rt-live-SECRET-9876543210',
        }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
  });

  const code = failure?.code ?? finish?.reason?.failure?.code;
  const message = failure?.message ?? finish?.reason?.failure?.message ?? '';
  assert.equal(code, 'AUTH');
  assert.equal(message.includes('rt-live-SECRET-9876543210'), false);
  assert.equal(message.includes('"refresh_token":"[redacted]"'), true);
  assert.equal(message.includes('"code":"400"'), true);
  assert.equal(JSON.stringify(traceEvents).includes('rt-live-SECRET-9876543210'), false);
});

test('end-to-end >8 MiB burst of valid SSE frames preserves all text without silent drop', async () => {
  const unit = frameChunk('A'.repeat(200));
  const repeatCount = Math.ceil((MAX_SSE_BUFFER_BYTES + 200_000) / unit.length);
  const bigBurst = unit.repeat(repeatCount);
  assert.ok(Buffer.byteLength(bigBurst, 'utf8') > MAX_SSE_BUFFER_BYTES);

  const { chunks, failure, finish } = await streamWith({
    fetchImpl: async () =>
      sseResponse((pass) => {
        pass.write(bigBurst);
        pass.write(frameChunk('【结尾】', 'stop') + 'data: [DONE]\n\n');
        pass.end();
      }),
  });

  assert.equal(failure, null);
  assert.equal(finish?.reason?.kind, 'stop');
  const fullText = chunks
    .filter((c) => c.type === 'text-delta')
    .map((c) => c.text)
    .join('');
  assert.equal(fullText.length, repeatCount * 200 + '【结尾】'.length);
  assert.equal(fullText.endsWith('【结尾】'), true);
});

test('oversized single SSE event maps to non-retryable INVALID_RESPONSE with recovery hint', async () => {
  const { failure, finish } = await streamWith({
    fetchImpl: async () =>
      sseResponse((pass) => {
        pass.write(`data: ${'x'.repeat(MAX_SSE_BUFFER_BYTES + 128)}`);
        pass.end();
      }),
  });

  const code = failure?.code ?? finish?.reason?.failure?.code;
  const message = failure?.message ?? finish?.reason?.failure?.message ?? '';
  assert.equal(code, 'INVALID_RESPONSE');
  assert.match(message, /8 MiB/);
});

test('role-only empty delta frame followed by keepalives still trips first-content timeout', async () => {
  let timer = null;
  let failsafe = null;
  const roleOnlyFrame = () => {
    const inner = JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] });
    return `data: ${JSON.stringify({ statusCodeValue: 200, body: encodeBody(inner) })}\n\n`;
  };
  const fetchImpl = async () =>
    sseResponse((pass) => {
      pass.write(roleOnlyFrame());
      timer = setInterval(() => {
        if (!pass.destroyed) pass.write(': keepalive\n\n');
      }, 20);
      failsafe = setTimeout(() => {
        clearInterval(timer);
        if (!pass.destroyed) pass.end();
      }, 3_000);
      return () => {
        clearInterval(timer);
        clearTimeout(failsafe);
      };
    });

  const startedAt = Date.now();
  const { failure, finish } = await streamWith({
    rawConfig: { timeouts: { firstContentMs: 200, idleMs: 200, headerMs: 5_000 } },
    fetchImpl,
  });
  const elapsed = Date.now() - startedAt;
  clearInterval(timer);
  clearTimeout(failsafe);

  const code = failure?.code ?? finish?.reason?.failure?.code;
  assert.equal(code, 'TIMEOUT');
  assert.ok(elapsed < 1_500, `expected timeout near 200ms, got ${elapsed}ms`);
});

test('non-2xx response with stalled body times out cleanly and still reports upstream error', async () => {
  let failsafe = null;
  const fetchImpl = async () => {
    const pass = new PassThrough();
    failsafe = setTimeout(() => {
      if (!pass.destroyed) pass.end();
    }, 3_000);
    pass.once('close', () => clearTimeout(failsafe));
    return new Response(Readable.toWeb(pass), { status: 502 });
  };

  const startedAt = Date.now();
  const { failure, finish } = await streamWith({
    rawConfig: { timeouts: { headerMs: 180, firstContentMs: 5_000, idleMs: 5_000 } },
    fetchImpl,
  });
  const elapsed = Date.now() - startedAt;
  clearTimeout(failsafe);

  const code = failure?.code ?? finish?.reason?.failure?.code;
  assert.equal(code, 'SERVER');
  assert.ok(elapsed < 1_500, `expected stalled 502 body to abort near 180ms, got ${elapsed}ms`);
});

test('GatewayClient aborts stalled response bodies on refresh and model catalog requests', async () => {
  const cred = credential({ expired: true });
  const memStore = {
    read: async () => cred,
    write: async () => undefined,
    update: async (_siteId, fn) => fn(cred),
    clear: async () => false,
  };

  const stalledBodyResponse = () => {
    const pass = new PassThrough();
    const timer = setTimeout(() => {
      if (!pass.destroyed) pass.end();
    }, 3_000);
    pass.once('close', () => clearTimeout(timer));
    return new Response(Readable.toWeb(pass), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };

  const refreshClient = new GatewayClient({
    siteId: 'cn',
    store: memStore,
    requestTimeoutMs: 150,
    fetchImpl: async () => stalledBodyResponse(),
  });
  const t0 = Date.now();
  await assert.rejects(
    () => refreshClient.getValidCredential(),
    (error) => error?.code === 'REFRESH_NETWORK' && error?.retryable === true,
  );
  assert.ok(Date.now() - t0 < 1_500, 'refresh stalled body should timeout quickly');
  refreshClient.dispose();

  const validCred = credential({ expired: false });
  const catalogClient = new GatewayClient({
    siteId: 'cn',
    store: {
      read: async () => validCred,
      write: async () => undefined,
      update: async (_siteId, fn) => fn(validCred),
      clear: async () => false,
    },
    requestTimeoutMs: 150,
    fetchImpl: async () => stalledBodyResponse(),
  });
  const t1 = Date.now();
  await assert.rejects(
    () => catalogClient.fetchModelCatalog(),
    (error) => error?.code === 'API_ERROR' && error?.retryable === true,
  );
  assert.ok(Date.now() - t1 < 1_500, 'model catalog stalled body should timeout quickly');
  catalogClient.dispose();
});

test('pollDeviceToken honors deadline across hanging fetches and redacts echoed secrets on error', async () => {
  // 1. Hanging fetch must be aborted by remaining deadline rather than hanging forever
  const t0 = Date.now();
  await assert.rejects(
    () =>
      pollDeviceToken({
        siteId: 'cn',
        nonce: 'nonce-1',
        verifier: 'pkce-verifier-secret',
        intervalMs: 30,
        timeoutMs: 180,
        perRequestTimeoutMs: 120,
        fetchImpl: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason ?? new Error('aborted')),
              { once: true },
            );
          }),
      }),
    /login timed out/,
  );
  assert.ok(Date.now() - t0 < 1_500, 'pollDeviceToken should not hang past deadline');

  // 2. Non-200/404 response body must redact echoed secrets/verifiers
  await assert.rejects(
    () =>
      pollDeviceToken({
        siteId: 'cn',
        nonce: 'nonce-2',
        verifier: 'pkce-verifier-secret',
        timeoutMs: 1_000,
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              error: 'invalid_request',
              verifier: 'pkce-verifier-secret',
              refresh_token: 'rt-poll-secret',
            }),
            { status: 400, headers: { 'content-type': 'application/json' } },
          ),
      }),
    (error) => {
      assert.equal(error.message.includes('pkce-verifier-secret'), false);
      assert.equal(error.message.includes('rt-poll-secret'), false);
      assert.equal(error.message.includes('[redacted]'), true);
      return true;
    },
  );
});
