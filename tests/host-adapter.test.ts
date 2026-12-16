import assert from 'node:assert/strict';
import test from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { Loader } from '@deepseek-ai/cordis-plugin-loader';
import { type LlmAdapter, LlmRuntime, type StreamChunk } from '@deepseek-ai/dsh-llm';
import * as plugin from 'dsh-qwenwork-connect';
import {
  QwenWorkLlmAdapter,
  readPluginConfig,
  SETTINGS_BOUNDS,
  type SiteRuntime,
} from 'dsh-qwenwork-connect';
import type { DriverStreamEvent } from 'dsh-qwenwork-connect/core';

const baseOptions: Parameters<LlmAdapter['stream']>[0] = {
  provider: 'qwenwork',
  model: 'fixture',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
};

function adapterFor(
  events: Iterable<DriverStreamEvent> | AsyncIterable<DriverStreamEvent>,
  attachments?: unknown,
  response = new Response(''),
  disabledModels: readonly string[] = [],
) {
  const entry = {
    id: baseOptions.model,
    shortName: 'Fixture',
    format: 'openai/chat-completions' as const,
    contextWindow: 1_000_000,
    availableContextWindows: [200_000, 400_000, 1_000_000],
    supportsImages: !!attachments,
    billingRate: 1,
  };
  const runtime = {
    siteId: 'cn',
    site: { label: 'cn' },
    config: () => readPluginConfig({ generation: { contextWindowTier: 400_000 } }),
    hasCredential: async () => true,
    hasCatalogLoaded: () => true,
    visibleModels: () => (disabledModels.includes(entry.id) ? [] : [entry]),
    findModel: () => entry,
    disabledModels: () => [...disabledModels],
    openModelStream: async () => ({ response, events }),
    recordPerf() {},
  } as unknown as SiteRuntime;
  return new QwenWorkLlmAdapter({
    runtimes: new Map([['cn', runtime]]),
    getAttachments: () => attachments as never,
  });
}

test('a repeated image is loaded once but charged once per occurrence against the request cap', async () => {
  let reads = 0;
  const adapter = adapterFor([], {
    imageHostPath() {
      return undefined;
    },
    fileHostPath() {
      return undefined;
    },
    async readImageRequest() {
      reads += 1;
      return { data: new Uint8Array(3), mediaType: 'image/png', bytes: 3, width: 1, height: 1 };
    },
  });
  const image = {
    type: 'image' as const,
    attachment: { attachmentId: 'img', mediaType: 'image/png', bytes: 3, width: 1, height: 1 },
  };
  const messages = [{ role: 'user' as const, content: Array(11).fill(image) }];
  await assert.rejects(Array.fromAsync(adapter.stream({ ...baseOptions, messages })), {
    code: 'IMAGE_OFFLOAD_REQUIRED',
  });
  assert.equal(reads, 1);
});

test('disabled models remain routable for existing sessions after leaving the advertised catalog', async () => {
  const adapter = adapterFor(
    [
      { kind: 'text-delta', text: 'ok' },
      { kind: 'finish', reason: 'stop' },
    ],
    undefined,
    new Response(''),
    ['fixture'],
  );
  assert.deepEqual(await adapter.listModels(baseOptions.provider), []);
  const chunks = await Array.fromAsync(adapter.stream(baseOptions));
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'ok'));
});

test('adapter uses the selected context tier consistently and respects pre-cancellation', async () => {
  const adapter = adapterFor([]);
  const [listed] = await adapter.listModels(baseOptions.provider);
  const resolved = await adapter.resolveModel(baseOptions.provider, baseOptions.model);
  assert.equal(resolved.context?.contextWindow, 400_000);
  assert.equal(listed?.description, resolved.description);
  const signal = AbortSignal.abort();
  await assert.rejects(adapter.prepareCall(baseOptions.provider, baseOptions.model, signal), {
    code: 'ABORTED',
  });
  await assert.rejects(Array.fromAsync(adapter.stream({ ...baseOptions, signal })), {
    code: 'ABORTED',
  });
});

test('caller cancellation after a partial delta never becomes a successful finish', async () => {
  const controller = new AbortController();
  async function* partial(): AsyncGenerator<DriverStreamEvent> {
    yield { kind: 'text-delta', text: 'first' };
    controller.abort();
  }
  const chunks = adapterFor(partial()).stream({ ...baseOptions, signal: controller.signal });
  await assert.rejects(Array.fromAsync(chunks), { code: 'ABORTED' });
});

test('interleaved calls retain one ID per slot, including late or absent driver IDs', async () => {
  const adapter = adapterFor([
    { kind: 'reasoning-delta', text: 'plan' },
    { kind: 'text-delta', text: 'next' },
    { kind: 'tool-call-delta', slotIndex: 1, name: 'te', argumentsDelta: '{' },
    { kind: 'tool-call-delta', slotIndex: 0, name: 'second', argumentsDelta: '{}' },
    { kind: 'tool-call-delta', slotIndex: 1, id: 'late', name: 'st', argumentsDelta: '}' },
    { kind: 'finish', reason: 'stop' },
  ]);
  const prepared = await adapter.prepareCall(baseOptions.provider, baseOptions.model);
  const chunks = (await Array.fromAsync(prepared.stream(baseOptions))) as StreamChunk[];
  const ended = chunks.filter((c) => c.type === 'block-end');
  assert.deepEqual(
    ended.map((c) => c.index),
    [0, 1, 2, 3],
  );
  assert.deepEqual(ended[2]?.block, {
    type: 'tool-call',
    id: 'late',
    name: 'test',
    arguments: '{}',
  });
  const fourthBlock = ended[3]?.block as { id: string };
  assert.match(fourthBlock.id, /^call_0_/);
  for (const item of ended.slice(2)) {
    const block = item.block as { id: string };
    const deltas = chunks.filter(
      (c): c is Extract<StreamChunk, { type: 'tool-call-delta' }> =>
        c.type === 'tool-call-delta' && c.index === item.index,
    );
    assert.deepEqual(
      deltas.map((c) => c.id),
      [block.id],
    );
    assert.equal(deltas[0]?.argumentsDelta, '{}');
  }
  const lastChunk = chunks.at(-1) as Extract<StreamChunk, { type: 'finish' }>;
  assert.deepEqual(lastChunk.reason, { kind: 'tool-calls' });
});

test('adapter classifies 429 RPM quota_exceeded and Retry-After: 0 as retryable RATE_LIMIT without invalid providerRetryAfterMs', async () => {
  const rpmBody = JSON.stringify({
    error: {
      code: 'quota_exceeded',
      message: 'llm requests_per_minute quota exceeded at user scope',
    },
  });
  const http429 = new Response(rpmBody, { status: 429, headers: { 'retry-after': '0' } });
  await assert.rejects(
    Array.fromAsync(adapterFor([], undefined, http429).stream(baseOptions)),
    (err: unknown) => {
      const e = err as {
        code?: string;
        failure?: { status?: number; providerRetryAfterMs?: number };
      };
      assert.equal(e.code, 'RATE_LIMIT');
      assert.equal(e.failure?.status, 429);
      assert.equal(e.failure?.providerRetryAfterMs, undefined);
      return true;
    },
  );

  const http429WithRetryAfter = new Response(rpmBody, {
    status: 429,
    headers: { 'retry-after': '5' },
  });
  await assert.rejects(
    Array.fromAsync(adapterFor([], undefined, http429WithRetryAfter).stream(baseOptions)),
    (err: unknown) => {
      const e = err as {
        code?: string;
        failure?: { status?: number; providerRetryAfterMs?: number };
      };
      assert.equal(e.code, 'RATE_LIMIT');
      assert.equal(e.failure?.status, 429);
      assert.equal(e.failure?.providerRetryAfterMs, 5_000);
      return true;
    },
  );

  const sseRpm = adapterFor([
    {
      kind: 'error',
      error: {
        code: 'quota_exceeded',
        message: 'llm requests_per_minute quota exceeded at user scope',
      },
    },
  ]);
  await assert.rejects(Array.fromAsync(sseRpm.stream(baseOptions)), (err: unknown) => {
    const e = err as { code?: string; failure?: { providerRetryAfterMs?: number } };
    assert.equal(e.code, 'RATE_LIMIT');
    assert.equal(e.failure?.providerRetryAfterMs, undefined);
    return true;
  });
});

test('readPluginConfig resolves retry and pacing defaults, clamps bounds, and filters invalid entries', () => {
  const defaults = readPluginConfig({});
  assert.equal(defaults.retry.maxDelayMs, 60_000);
  assert.deepEqual(defaults.pacing, {
    enabled: true,
    minIntervalMs: 0,
    cooldownBufferMs: 500,
    targetIntervalsMs: {},
    targetAliases: {},
  });

  const messy = readPluginConfig({
    retry: { maxDelayMs: 1 },
    pacing: {
      minIntervalMs: 999_999,
      cooldownBufferMs: -50,
      targetIntervalsMs: { 'qwen3.8-flash': 90_000, bad: Number.NaN, ok: 1500 },
      targetAliases: { 'glm-5.2-high': ' glm-5.2 ', empty: '  ', num: 123 },
    },
  });
  assert.equal(messy.retry.maxDelayMs, SETTINGS_BOUNDS.minRetryMaxDelayMs);
  assert.equal(messy.pacing.minIntervalMs, SETTINGS_BOUNDS.maxPacingIntervalMs);
  assert.equal(messy.pacing.cooldownBufferMs, 0);
  assert.deepEqual(messy.pacing.targetIntervalsMs, {
    'qwen3.8-flash': SETTINGS_BOUNDS.maxPacingIntervalMs,
    ok: 1500,
  });
  assert.deepEqual(messy.pacing.targetAliases, { 'glm-5.2-high': 'glm-5.2' });
});

test('Loader volatile updates refresh DSH retry snapshots without remounting the plugin', async (t) => {
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
  });
  const llm = new LlmRuntime(ctx);
  await ctx.plugin(Loader).await();
  // Only suppress background I/O. Use the real schema, loader event and LLM registry.
  const starts = t.mock.method(
    plugin.SiteRuntime.prototype,
    'startBackgroundCatalogSync',
    () => {},
  );
  ctx.loader.builtins.qwenwork = plugin;
  const id = await ctx.loader.root.create({
    name: 'cordis:qwenwork',
    config: { retry: { maxDelayMs: 120_000 } },
  });
  const entry = ctx.loader.store[id]!;
  await entry.fiber!.await();
  const first = llm.providerRetryPolicy('qwenwork');
  assert.equal(first.mode, 'normal');
  assert.equal(first.maxDelayMs, 120_000);
  assert.equal(first.initialDelayMs, 500);
  let replacements = 0;
  ctx.on('llm/adapters-updated', () => {
    replacements++;
  });
  await entry.update({ config: { retry: { maxDelayMs: 120_000 }, pacing: { enabled: false } } });
  assert.equal(replacements, 0);
  await entry.update({ config: { retry: { maxDelayMs: 180_000 } } });
  assert.equal(replacements, 1);
  assert.equal(first.maxDelayMs, 120_000);
  for (const provider of ['qwenwork', 'qwenwork-intl']) {
    assert.equal(llm.providerRetryPolicy(provider).maxDelayMs, 180_000);
  }
  await entry.update({ config: {} });
  assert.equal(llm.providerRetryPolicy('qwenwork').maxDelayMs, 60_000);
  assert.equal(starts.mock.callCount(), 2);
  await entry.update({ disabled: true });
  assert.deepEqual(llm.listProviders(), []);
});

test('adapter paces per target bucket, isolates 429 cooldowns, honors aliases, and maps abort to LlmError ABORTED', async () => {
  let currentRaw: Record<string, unknown> = {
    pacing: {
      enabled: true,
      minIntervalMs: 60,
      cooldownBufferMs: 40,
      targetIntervalsMs: { 'qwen-flash-bucket': 120 },
      targetAliases: { flash: 'qwen-flash-bucket' },
    },
  };

  const stamps: Array<{ model: string; at: number }> = [];
  let flashCalls = 0;
  const makeEntry = (id: string) => ({
    id,
    shortName: id,
    format: 'openai/chat-completions' as const,
    contextWindow: 1_000_000,
    availableContextWindows: [1_000_000],
    supportsImages: false,
    billingRate: 1,
  });
  const models = new Map([
    ['flash', makeEntry('flash')],
    ['qwen-flash-bucket', makeEntry('qwen-flash-bucket')],
    ['qwen4-max', makeEntry('qwen4-max')],
  ]);
  const runtime = {
    siteId: 'cn',
    site: { label: 'cn' },
    config: () => readPluginConfig(currentRaw),
    hasCredential: async () => true,
    hasCatalogLoaded: () => true,
    visibleModels: () => [...models.values()],
    findModel: (id: string) => models.get(id),
    openModelStream: async ({ input }: { input: { model: string } }) => {
      stamps.push({ model: input.model, at: Date.now() });
      if (input.model === 'flash' && ++flashCalls === 1) {
        return {
          response: new Response(
            JSON.stringify({
              error: { code: 'quota_exceeded', message: 'requests_per_minute exceeded' },
            }),
            { status: 429, headers: { 'retry-after': '0.18' } },
          ),
          events: [],
        };
      }
      return {
        response: new Response(''),
        events: [
          { kind: 'text-delta', text: 'ok' } as DriverStreamEvent,
          { kind: 'finish', reason: 'stop' } as DriverStreamEvent,
        ],
      };
    },
    recordPerf() {},
  } as unknown as SiteRuntime;

  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });
  const run = (model: string, signal?: AbortSignal) =>
    Array.fromAsync(adapter.stream({ ...baseOptions, model, signal }));

  // F1 hits 429 with Retry-After 180ms + buffer 40ms = 220ms cooldown on flash bucket.
  await assert.rejects(run('flash'), { code: 'RATE_LIMIT' });
  // Unrelated bucket runs immediately without waiting for flash's 429 cooldown.
  await run('qwen4-max');
  // Same unrelated bucket waits its own minIntervalMs (60ms).
  await run('qwen4-max');
  // Aliased bucket member waits for flash's 220ms cooldown.
  await run('qwen-flash-bucket');

  const [f1, m1, m2, f2] = stamps;
  assert.ok(
    m1!.at - f1!.at < 150,
    `unrelated bucket should not wait for 429 cooldown (${m1!.at - f1!.at}ms)`,
  );
  assert.ok(m2!.at - m1!.at >= 50, `expected minIntervalMs spacing (${m2!.at - m1!.at}ms)`);
  assert.ok(
    f2!.at - f1!.at >= 190,
    `expected aliased bucket to wait cooldown (${f2!.at - f1!.at}ms)`,
  );

  // Abort during pacing wait maps cleanly to DSH LlmError ABORTED.
  currentRaw = { pacing: { enabled: true, minIntervalMs: 5_000, cooldownBufferMs: 0 } };
  const ac = new AbortController();
  setTimeout(() => ac.abort(new Error('stop waiting')), 25);
  await assert.rejects(run('qwen-flash-bucket', ac.signal), { code: 'ABORTED' });

  // Disabling pacing bypasses interval waits immediately.
  currentRaw = { pacing: { enabled: false, minIntervalMs: 60_000 } };
  const t0 = Date.now();
  await run('qwen-flash-bucket');
  await run('qwen-flash-bucket');
  assert.ok(Date.now() - t0 < 200, 'disabled pacing must not wait');
});
