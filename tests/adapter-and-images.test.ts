import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment';
import {
  type LlmAdapter,
  LlmError,
  LlmRuntime,
  type ReasoningEffortId,
  requestImageHandleText,
  type StreamChunk,
  type ToolCallId,
} from '@deepseek-ai/dsh-llm';
import { QwenWorkLlmAdapter, SiteRuntime } from 'dsh-qwenwork-connect';
import { normalizeCredential } from 'dsh-qwenwork-connect/core';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

type StreamOpts = Parameters<LlmAdapter['stream']>[0];
type AttachmentId = Parameters<QwenWorkLlmAdapter['imageRequestTarget']>[2]['attachmentId'];
type SessionId = NonNullable<StreamOpts['sessionId']>;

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
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/desktop/chat-modes')) {
      return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
    }
    if (u.endsWith('/api/desktop-sessions')) {
      mintCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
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
        return new Response('{"error":{"type":"authentication_error","message":"expired"}}', {
          status: 401,
        });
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

    await assert.rejects(
      () => adapter.resolveModel('qwenwork', 'nonexistent-model'),
      (err: unknown) => (err as { code?: string }).code === 'INVALID_REQUEST',
    );

    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen4-max',
      reasoningEffort: 'max' as ReasoningEffortId,
      sessionId: 'sess-e2e' as SessionId,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'hi' },
            {
              type: 'file',
              attachment: {
                attachmentId: 'f1' as AttachmentId,
                bytes: 2048,
                name: 'report.pdf',
              },
            },
          ],
        },
      ],
    })) {
      chunks.push(chunk);
    }

    assert.equal(mintCount, 2);
    assert.equal(anthropicCalls, 2);
    assert.ok(chunks.some((c) => c.type === 'reasoning-delta' && c.text === 'plan'));
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'OK'));
    const usageChunk = chunks.find(
      (c): c is Extract<StreamChunk, { type: 'usage' }> => c.type === 'usage',
    );
    assert.equal(usageChunk?.usage.cacheReadTokens, 10);
    const finishChunk = chunks.find(
      (c): c is Extract<StreamChunk, { type: 'finish' }> => c.type === 'finish',
    );
    assert.deepEqual(finishChunk?.reason, { kind: 'stop' });
    assert.equal(finishChunk?.traceId, 'trace-123');
    assert.equal(finishChunk?.requestId, undefined);

    const imgTarget = adapter.imageRequestTarget('qwenwork', 'qwen4-max', {
      attachmentId: 'a1' as AttachmentId,
      mediaType: 'image/png',
      bytes: 500_000,
      width: 4000,
      height: 4000,
    });
    assert.equal(imgTarget?.width, 2048);
    assert.equal(imgTarget?.height, 2048);
    assert.equal(imgTarget?.maxImageBytes, 4 * 1024 * 1024);
    assert.equal(imgTarget?.imageTargetBytes, 4 * 1024 * 1024);
    assert.equal(imgTarget !== undefined && 'maxBytes' in imgTarget, false);
  } finally {
    runtime.dispose();
  }
});

test('QwenWorkLlmAdapter sends 2.10.2 Windows fingerprint headers, streams Gemini /v1/contents, and preserves thoughtSignature ReplayEnvelope across turns', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u2', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-2',
      loginDeviceId: 'dev-2',
    },
    'cn',
  );

  let seenCatalogHeaders: Headers | null = null;
  const geminiBodies: Array<{
    contents: Array<{
      role: string;
      parts: Array<{
        thoughtSignature?: string;
        functionResponse?: { name: string };
      }>;
    }>;
  }> = [];

  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/desktop/chat-modes')) {
      seenCatalogHeaders = new Headers(init?.headers);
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
      const body = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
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
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as (typeof geminiBodies)[number];
      geminiBodies.push(reqBody);
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('authorization'), 'Bearer t2-gemini-key');
      assert.equal(headers.get('x-goog-api-key'), null);
      assert.equal(headers.get('x-mm-device-type'), 'windows');
      assert.equal(headers.get('x-qwenwork-app-mode'), 'standard');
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
    assert.match(models[0]?.description ?? '', /Gemini/);
    const catalogHeaders = seenCatalogHeaders as Headers | null;
    assert.equal(catalogHeaders?.get('user-agent'), 'qoderwork/2.10.2');
    assert.equal(catalogHeaders?.get('x-qwenwork-version'), '2.10.2');
    assert.equal(catalogHeaders?.get('x-qwenwork-release-version'), '2.10.2-26123102');
    assert.equal(catalogHeaders?.get('x-qwenwork-build'), '26123102');
    assert.equal(catalogHeaders?.get('x-qwenwork-platform'), 'win32');
    assert.equal(catalogHeaders?.get('x-qwenwork-arch'), 'x64');
    assert.equal(catalogHeaders?.get('x-qwenwork-app-mode'), 'standard');

    const turn1: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'gemini-3-pro',
      reasoningEffort: 'high' as ReasoningEffortId,
      sessionId: 'sess-gemini-1' as SessionId,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'call ping' }] }],
      tools: [
        { name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } },
      ],
    })) {
      turn1.push(chunk);
    }

    const finish1 = turn1.find(
      (c): c is Extract<StreamChunk, { type: 'finish' }> => c.type === 'finish',
    );
    assert.deepEqual(finish1?.reason, { kind: 'tool-calls' });
    const replayResp = finish1?.replayState?.response as
      | { protocol?: string; parts?: Array<{ thoughtSignature?: string }> }
      | undefined;
    assert.equal(replayResp?.protocol, 'gemini');
    assert.equal(replayResp?.parts?.[0]?.thoughtSignature, 'sig_turn1');

    const turn2: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'gemini-3-pro',
      reasoningEffort: 'high' as ReasoningEffortId,
      sessionId: 'sess-gemini-1' as SessionId,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'call ping' }] },
        {
          id: 'msg-a1' as never,
          role: 'assistant',
          content: [
            { type: 'tool-call', id: 'g_call_1' as ToolCallId, name: 'ping', arguments: '{}' },
          ],
          source: {
            kind: 'model',
            provider: 'qwenwork',
            model: 'gemini-3-pro',
            replayState: finish1?.replayState,
          },
        },
        {
          id: 'msg-t1' as never,
          role: 'tool',
          toolCallId: 'g_call_1' as ToolCallId,
          content: [{ type: 'text', text: 'ok' }],
          source: { kind: 'tool' } as never,
        },
      ],
    })) {
      turn2.push(chunk);
    }

    assert.equal(geminiBodies.length, 2);
    assert.equal(geminiBodies[1]?.contents[1]?.role, 'model');
    assert.equal(geminiBodies[1]?.contents[1]?.parts[0]?.thoughtSignature, 'sig_turn1');
    assert.equal(geminiBodies[1]?.contents[1]?.parts[1]?.thoughtSignature, 'sig_fc1');
    assert.equal(geminiBodies[1]?.contents[2]?.parts[0]?.functionResponse?.name, 'ping');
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
    {
      status: 529,
      body: { type: 'overloaded_error', message: 'upstream is busy' },
      expectCode: 'SERVER',
    },
    {
      status: 400,
      body: { error: { type: 'invalid_request_error', message: 'prompt is too long' } },
      expectCode: 'CONTEXT_WINDOW_EXCEEDED',
    },
    { status: 503, body: { message: 'service unavailable' }, expectCode: 'SERVER' },
    {
      status: 402,
      body: { error: { code: 'insufficient_quota', message: '账户额度不足' } },
      expectCode: 'QUOTA',
    },
    {
      status: 429,
      body: { error: { type: 'rate_limit_error', message: 'too many requests' } },
      expectCode: 'RATE_LIMIT',
    },
  ];

  for (const { status, body, expectCode } of cases) {
    const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith('/api/desktop/chat-modes')) {
        return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
      }
      if (u.endsWith('/api/desktop-sessions')) {
        const asked = (JSON.parse(String(init?.body ?? '{}')) as { session_id?: string })
          .session_id;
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
        (err: unknown) => {
          const e = err as { code?: string; failure?: { status?: number } };
          assert.equal(e.code, expectCode, `HTTP ${status} should report ${expectCode}`);
          assert.equal(e.failure?.status, status);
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

  let seenTitleRequest: { model?: string; temperature?: number } | null = null;
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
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
      const asked = (JSON.parse(String(init?.body ?? '{}')) as { session_id?: string }).session_id;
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
      seenTitleRequest = JSON.parse(String(init?.body ?? '{}')) as {
        model?: string;
        temperature?: number;
      };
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
    assert.deepEqual(models[0]?.badge, { text: '闲时半价', tone: 'success' });
    assert.deepEqual(models[1]?.badge, { text: { en: 'New', zh: '新' }, tone: 'info' });

    const vlPricing = adapter.imageRequestPricing('qwenwork', 'qwen4-max');
    assert.ok(vlPricing !== undefined);
    const prices = vlPricing.priceImages([
      {
        type: 'image',
        attachment: {
          attachmentId: 'img-1' as AttachmentId,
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
          attachmentId: 'img-2' as AttachmentId,
          mediaType: 'image/png',
          bytes: 50_000,
          width: 1500,
          height: 1000,
        },
      },
    ]);
    assert.equal(prices[0]?.visualTokens, 2000);
    assert.equal(prices[1]?.visualTokens, 0);

    // Tall screenshot stays under pixel budget (3.2MP < 4.19MP) but exceeds 8000px per side.
    const clampedTarget = adapter.imageRequestTarget('qwenwork', 'qwen4-max', {
      attachmentId: 'img-tall' as AttachmentId,
      mediaType: 'image/png',
      bytes: 100_000,
      width: 200,
      height: 16_000,
    });
    assert.equal(clampedTarget.width, 100);
    assert.equal(clampedTarget.height, 8_000);

    const textOnlyPricing = adapter.imageRequestPricing('qwenwork', 'text-only-new');
    assert.ok(textOnlyPricing !== undefined);
    const textPrices = textOnlyPricing.priceImages([
      {
        type: 'image',
        attachment: {
          attachmentId: 'img-3' as AttachmentId,
          mediaType: 'image/png',
          bytes: 10_000,
          width: 800,
          height: 600,
        },
      },
    ]);
    assert.equal(textPrices[0]?.visualTokens, 0);

    const chunks: StreamChunk[] = [];
    for await (const chunk of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen4-max',
      purpose: 'session-title' as never,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Summarize title' }] }],
    })) {
      chunks.push(chunk);
    }
    const titleReq = seenTitleRequest as { model?: string; temperature?: number } | null;
    assert.equal(titleReq?.model, 'qwen-flash-title');
    assert.equal(titleReq?.temperature, 0.1);
    assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'Short Title'));
  } finally {
    runtime.dispose();
  }
});

test('DSH RC1 contract: propagates requestId/traceId on finish and failures, and integrates with LlmRuntime fitOutputCap', async (t) => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-04', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-04',
      loginDeviceId: 'dev-04',
    },
    'cn',
  );

  let callIndex = 0;
  const seenMaxTokens: number[] = [];
  const fetchImpl = async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(url);
    if (u.endsWith('/api/desktop/chat-modes')) {
      return new Response(
        JSON.stringify({
          schema_version: 2,
          catalog: [
            {
              key: 'qwen-04-cap',
              i18n: { display_name: { zh: 'Qwen 0.4 Cap' } },
              enable: true,
              format: 'anthropic/messages',
              is_vl: false,
              is_reasoning: false,
              price_factor: 1,
              max_input_tokens: 16_384,
              max_tokens: 16_000,
            },
          ],
        }),
        { status: 200 },
      );
    }
    if (u.endsWith('/api/desktop-sessions')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
      return new Response(
        JSON.stringify({
          access_token: 't2-04',
          base_url: 'https://api9.qwenwork.cn',
          session_id: body.session_id ?? 'sess-04',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        }),
        { status: 201 },
      );
    }
    if (u === 'https://api9.qwenwork.cn/v1/messages') {
      callIndex += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { max_tokens?: number };
      if (typeof body.max_tokens === 'number') seenMaxTokens.push(body.max_tokens);
      if (callIndex === 1) {
        // 1. Success ending with max_tokens + both requestId and traceId headers.
        const sse = [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":8000,"output_tokens":0}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"capped"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"},"usage":{"output_tokens":12}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            'x-request-id': 'req-04-ok',
            'x-mm-trace-id': 'trace-04-ok',
          },
        });
      }
      if (callIndex === 2) {
        // 2. Non-2xx upstream error with both requestId and traceId.
        return new Response('{"error":{"type":"api_error","message":"boom"}}', {
          status: 500,
          headers: {
            'x-request-id': 'req-04-err',
            'x-mm-trace-id': 'trace-04-err',
          },
        });
      }
      // 3. Truncated stream with traceId only (no requestId).
      return new Response('event: message_start\ndata: {"type":"message_start","message":{}}\n\n', {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          'x-mm-trace-id': 'trace-04-closed',
        },
      });
    }
    throw new Error(`unexpected fetch: ${u}`);
  };

  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const llm = new LlmRuntime(ctx);
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: { generation: { maxOutputTokens: 0 } },
    fetchImpl,
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });
  const release = llm.registerAdapter(['qwenwork'], adapter);

  try {
    // Large user prompt (~8000 est. tokens) inside 16384 context window triggers DSH 0.4 fitOutputCap.
    const chunks: StreamChunk[] = [];
    for await (const chunk of llm.stream({
      provider: 'qwenwork',
      model: 'qwen-04-cap',
      maxTokens: 16_000,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'a'.repeat(32_000) }] }],
    })) {
      chunks.push(chunk);
    }
    assert.equal(seenMaxTokens.length, 1);
    assert.ok(
      seenMaxTokens[0]! < 16_000,
      `expected fitted max_tokens < 16000, got ${seenMaxTokens[0]}`,
    );
    const finish = chunks.find(
      (c): c is Extract<StreamChunk, { type: 'finish' }> => c.type === 'finish',
    );
    assert.deepEqual(finish?.reason, { kind: 'max-tokens', maxTokens: seenMaxTokens[0] });
    assert.equal(finish?.requestId, 'req-04-ok');
    assert.equal(finish?.traceId, 'trace-04-ok');

    // Non-2xx failure preserves both requestId and traceId on LlmError.failure.
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({
          provider: 'qwenwork',
          model: 'qwen-04-cap',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'fail 500' }] }],
        })) {
          // consume
        }
      },
      (err: unknown) =>
        err instanceof LlmError &&
        err.code === 'SERVER' &&
        err.failure.requestId === 'req-04-err' &&
        err.failure.traceId === 'trace-04-err',
    );

    // Stream closed without finish preserves traceId even without requestId.
    await assert.rejects(
      async () => {
        for await (const _ of adapter.stream({
          provider: 'qwenwork',
          model: 'qwen-04-cap',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'fail closed' }] }],
        })) {
          // consume
        }
      },
      (err: unknown) =>
        err instanceof LlmError &&
        err.code === 'STREAM_CLOSED' &&
        err.failure.requestId === undefined &&
        err.failure.traceId === 'trace-04-closed',
    );
  } finally {
    release();
    runtime.dispose();
  }
});

test('DSH RC1 contract: preserves ImageAttachmentRef coordinateSpace in pricing and serialized requests', async () => {
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-042', exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: 'rt-042',
      loginDeviceId: 'dev-042',
    },
    'cn',
  );

  const attachment = {
    attachmentId: 'img-coord-1' as AttachmentId,
    mediaType: 'image/png' as const,
    bytes: 2048,
    width: 960,
    height: 540,
    coordinateSpace: { width: 1920, height: 1080 },
    name: 'screen.png',
  };
  const expectedHandle = requestImageHandleText(attachment, { width: 960, height: 540 });
  assert.match(expectedHandle, /1920/);
  assert.match(expectedHandle, /1080/);

  interface CapturedMessagesBody {
    messages?: Array<{ content?: Array<{ type?: string; text?: string }> }>;
  }
  let capturedBody: CapturedMessagesBody | undefined;

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl: async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/desktop/chat-modes')) {
        return new Response(JSON.stringify(CATALOG_RESPONSE), { status: 200 });
      }
      if (u.endsWith('/api/desktop-sessions')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as { session_id?: string };
        return new Response(
          JSON.stringify({
            access_token: 't2-042',
            base_url: 'https://api9.qwenwork.cn',
            session_id: body.session_id ?? 'sess-042',
            ttl_ms: 3_600_000,
            expires_at_ms: Date.now() + 3_600_000,
          }),
          { status: 201 },
        );
      }
      if (u === 'https://api9.qwenwork.cn/v1/messages') {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as CapturedMessagesBody;
        const sse = [
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10,"output_tokens":0}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ].join('');
        return new Response(sse, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      throw new Error(`unexpected fetch: ${u}`);
    },
  });

  const attachments = {
    async readImageRequest() {
      return {
        variantId: 'var-coord-1' as never,
        attachmentId: attachment.attachmentId,
        attachment,
        mediaType: 'image/png' as const,
        data: new Uint8Array([137, 80, 78, 71]),
        bytes: 4,
        width: 960,
        height: 540,
        depth: 'uchar' as const,
        space: 'srgb' as const,
        hasAlpha: false,
      };
    },
    imageHostPath: () => undefined,
    fileHostPath: () => undefined,
  };

  const adapter = new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    getAttachments: () => attachments as unknown as AttachmentStore,
  });

  try {
    await adapter.listModels('qwenwork');
    const pricing = adapter.imageRequestPricing('qwenwork', 'qwen4-max');
    assert.ok(pricing, 'expected imageRequestPricing for VL model');
    const priced = pricing.priceImages([{ type: 'image', attachment }]);
    assert.equal(priced[0]?.text, expectedHandle);

    for await (const _ of adapter.stream({
      provider: 'qwenwork',
      model: 'qwen4-max',
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', attachment },
            { type: 'text', text: 'click the button' },
          ],
        },
      ],
    })) {
      // consume
    }

    const sent = capturedBody as CapturedMessagesBody | undefined;
    const userTexts = (sent?.messages?.[0]?.content ?? [])
      .filter((part) => part.type === 'text')
      .map((part) => part.text ?? '');
    assert.ok(
      userTexts.includes(expectedHandle),
      `expected serialized handle text with coordinateSpace, got ${JSON.stringify(userTexts)}`,
    );
  } finally {
    runtime.dispose();
  }
});
