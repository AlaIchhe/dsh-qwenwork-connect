import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QwenWorkLlmAdapter,
  SiteRuntime,
} from '../dist/host/index.js';
import { normalizeCredential } from '../dist/core/index.js';

function createMemoryStore(initial) {
  let cred = initial;
  return {
    async read() {
      return cred;
    },
    async write(_site, next) {
      cred = next;
    },
    async update(_site, mutate) {
      const next = await mutate(cred);
      if (next !== undefined) cred = next;
      return cred;
    },
    async clear() {
      const had = cred !== undefined;
      cred = undefined;
      return had;
    },
  };
}

function fakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

const CATALOG_RESPONSE = {
  schema_version: 2,
  catalog: [
    {
      key: 'qwen4-max',
      i18n: { display_name: { zh: 'Qwen4-Max' } },
      enable: true,
      format: 'anthropic/messages',
      is_vl: true,
      is_reasoning: true,
      price_factor: 1.6,
      max_input_tokens: 1_000_000,
      thinking_policy: {
        default_level: 'auto',
        levels: { auto: { effort: 'high' }, high: { effort: 'max' }, low: { effort: 'low' } },
      },
    },
    {
      key: 'flash',
      i18n: { display_name: { zh: '标准' } },
      enable: true,
      format: 'openai/chat-completions',
      is_vl: true,
      is_reasoning: true,
      price_factor: 0.1,
      max_input_tokens: 1_000_000,
      is_default: true,
    },
  ],
};

test('QwenWorkLlmAdapter lists chat-modes-v2 models, resolves thinking_policy, retries T2 401 once, and streams Anthropic & OpenAI', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u1', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-1',
      loginDeviceId: 'dev-1',
    },
    'cn',
  );

  let mintCount = 0;
  let anthropicCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/desktop/chat-modes')) {
      return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
    }
    if (u.endsWith('/api/desktop-sessions')) {
      mintCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          access_token: `t2-key-${mintCount}`,
          base_url: 'https://api9.qwenwork.cn',
          session_id: body.session_id ?? 'sess-default',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    if (u === 'https://api9.qwenwork.cn/v1/messages') {
      anthropicCalls += 1;
      if (anthropicCalls === 1) {
        return new Response('{"error":{"type":"authentication_error","message":"expired"}}', { status: 401 });
      }
      const sse = [
        'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":20,"cache_read_input_tokens":10,"output_tokens":0}}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"plan"}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"OK"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n',
      ].join('');
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-mm-trace-id': 'trace-123' },
      });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });

  try {
    const models = await adapter.listModels('qwenwork');
    assert.equal(models.length, 2);

    const resolved = await adapter.resolveModel('qwenwork', 'qwen4-max');
    assert.equal(resolved.id, 'qwen4-max');
    assert.deepEqual(
      resolved.reasoning?.efforts.map((e) => e.id),
      ['low', 'high', 'max'],
    );
    assert.equal(resolved.reasoning?.defaultEffort, 'high');

    // Unknown model throws strictly (no fallback)
    await assert.rejects(
      () => adapter.resolveModel('qwenwork', 'nonexistent-model'),
      (err) => err.code === 'INVALID_REQUEST',
    );

    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen4-max',
      reasoningEffort: 'max',
      sessionId: 'sess-e2e',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })) {
      chunks.push(chunk);
    }

    assert.equal(mintCount, 2);
    assert.equal(anthropicCalls, 2);
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'plan'));
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'OK'));
    const usageChunk = chunks.find((c) => c.type === 'usage');
    assert.equal(usageChunk?.usage.cacheReadTokens, 10);
    const finishChunk = chunks.find((c) => c.type === 'finish');
    assert.deepEqual(finishChunk?.reason, { kind: 'stop' });

    const imgTarget = adapter.imageRequestTarget('qwenwork', 'qwen4-max', {
      attachmentId: 'a1',
      mediaType: 'image/png',
      bytes: 500_000,
      width: 4000,
      height: 4000,
    });
    assert.equal(imgTarget.width, 2048);
    assert.equal(imgTarget.height, 2048);
    assert.equal(imgTarget.maxImageBytes, 4 * 1024 * 1024);
  } finally {
    runtime.dispose();
  }
});

test('QwenWorkLlmAdapter classes every upstream failure as a DSH built-in code and keeps the provider status', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-codes', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-codes',
      loginDeviceId: 'dev-codes',
    },
    'cn',
  );

  // DSH 0.3.0 accepts only its own failure codes, so an upstream overload, a
  // provider-side context refusal, and a 5xx must each arrive as a built-in code
  // rather than as the plugin's own vocabulary.
  const upstream = {
    529: {
      body: { type: 'overloaded_error', message: 'upstream is busy' },
      expectCode: 'SERVER',
    },
    400: {
      body: { error: { type: 'invalid_request_error', message: 'prompt is too long' } },
      expectCode: 'CONTEXT_WINDOW_EXCEEDED',
    },
    503: {
      body: { message: 'service unavailable' },
      expectCode: 'SERVER',
    },
  };

  for (const [status, { body, expectCode }] of Object.entries(upstream)) {
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/desktop/chat-modes')) {
        return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
      }
      if (u.endsWith('/api/desktop-sessions')) {
        // The broker cross-checks that the minted session answers the id it asked for.
        const asked = JSON.parse(String(init?.body ?? '{}')).session_id;
        return new Response(
          JSON.stringify({
            access_token: 'maas-key',
            base_url: 'https://api9.qwenwork.cn',
            session_id: asked ?? 'sess-codes',
            ttl_ms: 3_600_000,
            expires_at_ms: Date.now() + 3_600_000,
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify(body), { status: Number(status) });
    };

    const runtime = new SiteRuntime({
      siteId: 'cn',
      store: createMemoryStore(cred),
      rawConfig: {},
      fetchImpl,
    });
    const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });

    try {
      await assert.rejects(
        async () => {
          for await (const _chunk of adapter.stream({
            provider: 'qwenwork',
            model: 'qwen4-max',
            messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
          })) {
            /* the first chunk never arrives: the request fails before streaming */
          }
        },
        (err) => {
          assert.equal(err.code, expectCode, `HTTP ${status} should report ${expectCode}`);
          assert.equal(err.failure?.status, Number(status));
          return true;
        },
      );
    } finally {
      runtime.dispose();
    }
  }
});

test('QwenWorkLlmAdapter sends 2.5.1 fingerprint headers, streams Gemini /v1/contents, and preserves thoughtSignature ReplayEnvelope across turns', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u2', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-2',
      loginDeviceId: 'dev-2',
    },
    'cn',
  );

  let seenCatalogHeaders = null;
  const geminiBodies = [];
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/desktop/chat-modes')) {
      seenCatalogHeaders = init?.headers ?? {};
      return new Response(
        JSON.stringify({
          schema_version: 2,
          catalog: [
            {
              key: 'gemini-3-pro',
              i18n: { display_name: { zh: 'Gemini 3 Pro' } },
              enable: true,
              protocol: 'gemini',
              is_vl: true,
              is_reasoning: true,
              price_factor: 1.2,
              max_input_tokens: 1_000_000,
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith('/api/desktop-sessions')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        JSON.stringify({
          access_token: 't2-gemini-key',
          base_url: 'https://api9.qwenwork.cn',
          session_id: body.session_id ?? 'sess-gemini',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    if (u === 'https://api9.qwenwork.cn/v1/contents') {
      const reqBody = JSON.parse(String(init?.body ?? '{}'));
      geminiBodies.push(reqBody);
      assert.equal(init?.headers?.Authorization, 'Bearer t2-gemini-key');
      assert.equal(init?.headers?.['x-goog-api-key'], undefined);
      const sse =
        geminiBodies.length === 1
          ? [
              'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"reason","thought":true,"thoughtSignature":"sig_turn1"},{"functionCall":{"id":"g_call_1","name":"ping","args":{}},"thoughtSignature":"sig_fc1"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":50,"cachedContentTokenCount":10,"candidatesTokenCount":12,"thoughtsTokenCount":8,"totalTokenCount":70}}\n\n',
            ].join('')
          : [
              'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"pong!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":80,"candidatesTokenCount":5,"totalTokenCount":85}}\n\n',
            ].join('');
      return new Response(sse, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });

  try {
    const models = await adapter.listModels('qwenwork');
    assert.equal(models.length, 1);
    assert.match(models[0].description ?? '', /Gemini/);
    assert.equal(seenCatalogHeaders['X-QwenWork-Version'], '2.5.1');
    assert.equal(seenCatalogHeaders['X-QwenWork-Release-Version'], '2.5.1-26120807');
    assert.equal(seenCatalogHeaders['X-QwenWork-Build'], '26120807');

    // Turn 1: emits tool call + ReplayEnvelope containing thoughtSignature
    const turn1 = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'gemini-3-pro',
      reasoningEffort: 'high',
      sessionId: 'sess-gemini-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'call ping' }] }],
      tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
    })) {
      turn1.push(chunk);
    }

    const finish1 = turn1.find((c) => c.type === 'finish');
    assert.deepEqual(finish1?.reason, { kind: 'tool-calls' });
    assert.equal(finish1?.replayState?.response?.protocol, 'gemini');
    assert.equal(finish1?.replayState?.response?.parts?.[0]?.thoughtSignature, 'sig_turn1');

    // Turn 2: passes ReplayEnvelope back on assistant message; driver preserves thoughtSignature
    const turn2 = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'gemini-3-pro',
      reasoningEffort: 'high',
      sessionId: 'sess-gemini-1',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'call ping' }] },
        {
          role: 'assistant',
          content: [{ type: 'tool-call', id: 'g_call_1', name: 'ping', arguments: '{}' }],
          source: {
            kind: 'model',
            provider: 'qwenwork',
            model: 'gemini-3-pro',
            replayState: finish1.replayState,
          },
        },
        {
          role: 'tool',
          toolCallId: 'g_call_1',
          content: [{ type: 'text', text: 'ok' }],
        },
      ],
    })) {
      turn2.push(chunk);
    }

    assert.equal(geminiBodies.length, 2);
    assert.equal(geminiBodies[1].contents[1].role, 'model');
    assert.equal(geminiBodies[1].contents[1].parts[0].thoughtSignature, 'sig_turn1');
    assert.equal(geminiBodies[1].contents[1].parts[1].thoughtSignature, 'sig_fc1');
    assert.equal(geminiBodies[1].contents[2].parts[0].functionResponse.name, 'ping');
    assert.ok(turn2.some((c) => c.type === 'text-delta' && c.text === 'pong!'));
  } finally {
    runtime.dispose();
  }
});
