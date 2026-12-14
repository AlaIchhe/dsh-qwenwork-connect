import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QwenWorkLlmAdapter,
  SiteRuntime,
  readPluginConfig,
  SETTINGS_BOUNDS,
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
    assert.equal(imgTarget.imageTargetBytes, 4 * 1024 * 1024);
    assert.equal('maxBytes' in imgTarget, false);
  } finally {
    runtime.dispose();
  }
});

test('QwenWorkLlmAdapter sends 2.5.2 fingerprint headers, streams Gemini /v1/contents, and preserves thoughtSignature ReplayEnvelope across turns', async () => {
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
    assert.equal(seenCatalogHeaders['X-QwenWork-Version'], '2.5.2');
    assert.equal(seenCatalogHeaders['X-QwenWork-Release-Version'], '2.5.2-26120904');
    assert.equal(seenCatalogHeaders['X-QwenWork-Build'], '26120904');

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

test('QwenWorkLlmAdapter maps upstream failures to DSH built-in codes (including QUOTA) and preserves status', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-codes', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-codes',
      loginDeviceId: 'dev-codes',
    },
    'cn',
  );

  const cases = [
    { status: 529, body: { type: 'overloaded_error', message: 'upstream is busy' }, expectCode: 'SERVER' },
    { status: 400, body: { error: { type: 'invalid_request_error', message: 'prompt is too long' } }, expectCode: 'CONTEXT_WINDOW_EXCEEDED' },
    { status: 503, body: { message: 'service unavailable' }, expectCode: 'SERVER' },
    { status: 402, body: { error: { code: 'insufficient_quota', message: '账户额度不足' } }, expectCode: 'QUOTA' },
    { status: 429, body: { error: { type: 'rate_limit_error', message: 'too many requests' } }, expectCode: 'RATE_LIMIT' },
  ];

  for (const { status, body, expectCode } of cases) {
    const fetchImpl = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/desktop/chat-modes')) {
        return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
      }
      if (u.endsWith('/api/desktop-sessions')) {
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
      return new Response(JSON.stringify(body), { status });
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
            /* fails before streaming */
          }
        },
        (err) => {
          assert.equal(err.code, expectCode, `HTTP ${status} should report ${expectCode}`);
          assert.equal(err.failure?.status, status);
          return true;
        },
      );
    } finally {
      runtime.dispose();
    }
  }
});

test('QwenWorkLlmAdapter exposes LlmModelInfo.badge, imageRequestPricing, and session-title subtask_routing', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-p1', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-p1',
      loginDeviceId: 'dev-p1',
    },
    'cn',
  );

  let seenTitleRequest = null;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (u.endsWith('/api/desktop/chat-modes')) {
      return new Response(
        JSON.stringify({
          schema_version: 2,
          catalog: [
            {
              key: 'qwen4-max',
              i18n: { display_name: { zh: 'Qwen4 Max' } },
              enable: true,
              format: 'anthropic/messages',
              is_vl: true,
              is_reasoning: true,
              price_factor: 0.5,
              promotion: { active: true, badge: { zh: '闲时半价' } },
            },
            {
              key: 'text-only-new',
              i18n: { display_name: { zh: 'Text New' } },
              enable: true,
              format: 'openai/chat-completions',
              is_vl: false,
              is_reasoning: false,
              is_new: true,
              price_factor: 0.2,
            },
          ],
          subtask_routing: {
            title_generation: {
              key: 'qwen-flash-title',
              format: 'openai/chat-completions',
              request_overrides: { temperature: 0.1 },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (u.endsWith('/api/desktop-sessions')) {
      const asked = JSON.parse(String(init?.body ?? '{}')).session_id;
      return new Response(
        JSON.stringify({
          access_token: 't2-p1',
          base_url: 'https://api9.qwenwork.cn',
          session_id: asked ?? 'sess-p1',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    if (u === 'https://api9.qwenwork.cn/v1/chat/completions') {
      seenTitleRequest = JSON.parse(String(init?.body ?? '{}'));
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"Short Title"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      );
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
    assert.deepEqual(models[0].badge, { text: '闲时半价', tone: 'success' });
    assert.deepEqual(models[1].badge, { text: 'New', tone: 'info' });

    // Synchronous imageRequestPricing for VL vs text-only vs offloaded
    const vlPricing = adapter.imageRequestPricing('qwenwork', 'qwen4-max');
    assert.ok(vlPricing !== undefined);
    const prices = vlPricing.priceImages([
      {
        type: 'image',
        attachment: {
          attachmentId: 'img-1',
          mediaType: 'image/png',
          bytes: 50_000,
          width: 1500,
          height: 1000,
        },
      },
      {
        type: 'image',
        offloaded: true,
        attachment: {
          attachmentId: 'img-2',
          mediaType: 'image/png',
          bytes: 50_000,
          width: 1500,
          height: 1000,
        },
      },
    ]);
    assert.equal(prices[0].visualTokens, 2000);
    assert.equal(prices[1].visualTokens, 0);

    const textOnlyPricing = adapter.imageRequestPricing('qwenwork', 'text-only-new');
    const textPrices = textOnlyPricing.priceImages([
      {
        type: 'image',
        attachment: {
          attachmentId: 'img-3',
          mediaType: 'image/png',
          bytes: 10_000,
          width: 800,
          height: 600,
        },
      },
    ]);
    assert.equal(textPrices[0].visualTokens, 0);

    // session-title purpose routes via subtask_routing.title_generation
    const chunks = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen4-max',
      purpose: 'session-title',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize title' }] }],
    })) {
      chunks.push(chunk);
    }
    assert.equal(seenTitleRequest?.model, 'qwen-flash-title');
    assert.equal(seenTitleRequest?.temperature, 0.1);
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Short Title'));
  } finally {
    runtime.dispose();
  }
});

const drain = async (iterable) => {
  for await (const _chunk of iterable) {
    // Consumed for its side effects only.
  }
};

// Every model request answers with an error status: pacing happens before the request is
// opened, so the timestamps alone prove which bucket was waiting.
function createPacingHarness(rawConfig, onRequest) {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u1', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-1',
      loginDeviceId: 'dev-1',
    },
    'cn',
  );
  let mintCount = 0;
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
          session_id: body.session_id ?? 'sess-pacing',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    const body = JSON.parse(String(init?.body ?? '{}'));
    const at = Date.now();
    const status = onRequest?.(body.model, at) ?? 400;
    if (status === 429) {
      return new Response(
        JSON.stringify({
          error: { code: 'rate_limit_exceeded', message: 'Too Many Requests' },
        }),
        { status: 429, headers: { 'retry-after': '1' } },
      );
    }
    return new Response(
      JSON.stringify({ error: { type: 'invalid_request_error', message: 'pacing probe stop' } }),
      { status: 400 },
    );
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]), rawConfig });
  const call = (model) =>
    drain(
      adapter.stream({
        provider: 'qwenwork',
        model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }],
      }),
    );
  return { runtime, adapter, call };
}

test('readPluginConfig defaults, clamps and filters the retry/pacing groups', () => {
  const base = readPluginConfig({});
  assert.equal(base.retry.maxDelayMs, 60_000);
  assert.deepEqual(base.pacing, {
    enabled: true,
    minIntervalMs: 2_500,
    cooldownBufferMs: 500,
    targetIntervalsMs: {},
    targetAliases: {},
  });

  const messy = readPluginConfig({
    retry: { maxDelayMs: 1 },
    pacing: {
      minIntervalMs: 24 * 60 * 60 * 1000,
      cooldownBufferMs: -5,
      targetIntervalsMs: { 'qwen3.6-flash': 90_000, nan: Number.NaN, blank: 100 },
      targetAliases: { 'glm-5.2-high': ' glm-5.2 ', empty: '   ', numeric: 7 },
    },
  });
  assert.equal(messy.retry.maxDelayMs, SETTINGS_BOUNDS.minRetryMaxDelayMs);
  assert.equal(messy.pacing.minIntervalMs, SETTINGS_BOUNDS.maxPacingIntervalMs);
  assert.equal(messy.pacing.cooldownBufferMs, 0);
  assert.deepEqual(messy.pacing.targetIntervalsMs, {
    'qwen3.6-flash': SETTINGS_BOUNDS.maxPacingIntervalMs,
    blank: 100,
  });
  assert.equal(messy.pacing.targetIntervalsMs.nan, undefined);
  assert.deepEqual(messy.pacing.targetAliases, { 'glm-5.2-high': 'glm-5.2' });
});

test('providerRetryPolicy honours retry.maxDelayMs instead of the built-in 10s ceiling', () => {
  const raised = new QwenWorkLlmAdapter({
    runtimes: new Map(),
    rawConfig: { retry: { maxDelayMs: 180_000 } },
  }).providerRetryPolicy('qwenwork');
  assert.equal(raised.mode, 'normal');
  assert.equal(raised.maxDelayMs, 180_000);
  assert.equal(raised.initialDelayMs, 500);

  const fallback = new QwenWorkLlmAdapter({ runtimes: new Map() }).providerRetryPolicy('qwenwork');
  assert.equal(fallback.maxDelayMs, 60_000);
});

test('pacing spaces each target bucket and freezes only that bucket after a 429', async () => {
  const stamps = [];
  let flashCalls = 0;
  const { runtime, call } = createPacingHarness(
    {
      pacing: {
        minIntervalMs: 400,
        cooldownBufferMs: 100,
        targetIntervalsMs: { flash: 900 },
      },
    },
    (model, at) => {
      stamps.push({ model, at });
      if (model === 'flash' && (flashCalls += 1) === 1) return 429;
      return 400;
    },
  );

  try {
    await assert.rejects(() => call('flash')); // F1: rate limited, bucket blocked for Retry-After + buffer
    await assert.rejects(() => call('qwen4-max')); // M1: other bucket runs immediately
    await assert.rejects(() => call('qwen4-max')); // M2: own interval applies
    await assert.rejects(() => call('flash')); // F2: waits out the cooldown
    await assert.rejects(() => call('flash')); // F3: own per-target interval applies

    const [f1, m1, m2, f2, f3] = stamps;
    assert.deepEqual(stamps.map((s) => s.model), ['flash', 'qwen4-max', 'qwen4-max', 'flash', 'flash']);
    // The flash cooldown must not hold back an unrelated model on the same site.
    assert.ok(m1.at - f1.at < 400, `expected no cross-bucket wait, got ${m1.at - f1.at}ms`);
    assert.ok(m2.at - m1.at >= 350, `expected global interval, got ${m2.at - m1.at}ms`);
    assert.ok(f2.at - f1.at >= 1000, `expected Retry-After cooldown, got ${f2.at - f1.at}ms`);
    assert.ok(f3.at - f2.at >= 850, `expected per-target interval, got ${f3.at - f2.at}ms`);
    assert.ok(f3.at - f2.at < 1000, `per-target interval should not add a cooldown, got ${f3.at - f2.at}ms`);
  } finally {
    runtime.dispose();
  }
});

test('pacing.targetAliases merges models into one bucket and enabled=false parks the state', async () => {
  const merged = createPacingHarness({
    pacing: { minIntervalMs: 0, targetAliases: { flash: 'qwen4-max' } },
  });
  try {
    await assert.rejects(() => merged.call('qwen4-max'));
    await assert.rejects(() => merged.call('flash'));
    assert.deepEqual([...merged.adapter.pacingState.keys()], ['cn::qwen4-max']);
  } finally {
    merged.runtime.dispose();
  }

  const off = createPacingHarness({ pacing: { enabled: false, minIntervalMs: 60_000 } });
  try {
    const started = Date.now();
    await assert.rejects(() => off.call('qwen4-max'));
    await assert.rejects(() => off.call('qwen4-max'));
    assert.ok(Date.now() - started < 500, 'disabled pacing must not wait');
    assert.equal(off.adapter.pacingState.size, 0);
  } finally {
    off.runtime.dispose();
  }
});
