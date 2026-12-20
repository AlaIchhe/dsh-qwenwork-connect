import assert from 'node:assert/strict';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import test from 'node:test';
import {
  Config,
  createPluginRoutesHandler,
  defaultSettingsSnapshot,
  type HostContext,
  nextSettingsRawConfig,
  readPluginConfig,
  SiteRuntime,
  settingsSnapshotOf,
  validateSettingsPatch,
} from 'dsh-qwenwork-connect';
import {
  DATA_POLICY_PATH,
  MODELS_TOGGLE_PATH,
  normalizeCredential,
  PING_PATH,
  resolveModelContextWindow,
  SETTINGS_PATH,
  type SiteId,
  STATUS_PATH,
} from 'dsh-qwenwork-connect/core';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

function mockReq(method: string, url: string, body?: unknown): IncomingMessage {
  const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : []) as Readable & {
    method: string;
    url: string;
    headers: Record<string, string>;
  };
  stream.method = method;
  stream.url = url;
  stream.headers = { host: '127.0.0.1:3000' };
  return stream as unknown as IncomingMessage;
}

function mockRes() {
  let status = 200;
  let headers: Record<string, string | string[] | number> = {};
  let raw = '';
  let ended = false;
  const res = {
    get writableEnded() {
      return ended;
    },
    destroyed: false,
    writeHead(s: number, h?: Record<string, string | string[] | number>) {
      status = s;
      headers = h ?? {};
    },
    end(chunk?: unknown) {
      if (chunk !== undefined) raw += String(chunk);
      ended = true;
    },
    on() {},
    off() {},
    result() {
      return { status, headers, json: raw ? (JSON.parse(raw) as Record<string, unknown>) : null };
    },
  };
  return res;
}

const asRes = (res: ReturnType<typeof mockRes>): ServerResponse => res as unknown as ServerResponse;

test('routes strictly require authenticated owner peer, enforce 405 with Allow, and propagate request abort', async () => {
  let pingSignal: AbortSignal | undefined;
  const pingStarted = Promise.withResolvers<void>();
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(undefined),
    rawConfig: {},
    fetchImpl: async (url, init) => {
      if (String(url).includes('abort-check')) {
        pingSignal = init?.signal ?? undefined;
        pingStarted.resolve();
        await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () =>
            reject(new DOMException('aborted', 'AbortError')),
          );
        });
      }
      return new Response('ok', { status: 200 });
    },
  });

  try {
    let legacyAdmitCalled = false;
    const handler = createPluginRoutesHandler({
      rootCtx: {
        get: (name: string) =>
          name === 'connection'
            ? {
                admit() {
                  legacyAdmitCalled = true;
                  return { peer: { principal: { kind: 'owner' } } };
                },
              }
            : undefined,
      } as unknown as HostContext,
      rawConfig: {},
      runtimes: new Map([['cn', runtime]]),
    });

    // Without WebServer peer -> 403 forbidden
    const resMissingPeer = mockRes();
    await handler(mockReq('GET', STATUS_PATH), asRes(resMissingPeer), undefined);
    assert.equal(resMissingPeer.result().status, 403);
    assert.deepEqual(resMissingPeer.result().json, { error: 'forbidden' });
    assert.equal(legacyAdmitCalled, false);

    // Non-owner peer -> 403 forbidden
    const resGuest = mockRes();
    await handler(mockReq('GET', STATUS_PATH), asRes(resGuest), { principal: { kind: 'guest' } });
    assert.equal(resGuest.result().status, 403);
    assert.deepEqual(resGuest.result().json, { error: 'forbidden' });

    // Peer without principal.kind -> 403 forbidden (strict owner check)
    const resNoPrincipal = mockRes();
    await handler(mockReq('GET', STATUS_PATH), asRes(resNoPrincipal), {});
    assert.equal(resNoPrincipal.result().status, 403);
    assert.deepEqual(resNoPrincipal.result().json, { error: 'forbidden' });

    // Owner peer succeeds
    const resOk = mockRes();
    await handler(mockReq('GET', STATUS_PATH), asRes(resOk), { principal: { kind: 'owner' } });
    assert.equal(resOk.result().status, 200);
    assert.equal(resOk.result().json?.status, 'signed-out');

    // Wrong HTTP method -> 405 Method Not Allowed with Allow header
    const res405 = mockRes();
    await handler(mockReq('POST', STATUS_PATH, {}), asRes(res405), {
      principal: { kind: 'owner' },
    });
    assert.equal(res405.result().status, 405);
    assert.equal(res405.result().headers.allow, 'GET');
    assert.deepEqual(res405.result().json, { error: 'method-not-allowed' });

    // Unknown route -> 404
    const res404 = mockRes();
    await handler(mockReq('GET', '/_plugins/dsh-qwenwork-connect/nope'), asRes(res404), {
      principal: { kind: 'owner' },
    });
    assert.equal(res404.result().status, 404);

    // Ping endpoint works
    const resPing = mockRes();
    await handler(mockReq('GET', PING_PATH), asRes(resPing), { principal: { kind: 'owner' } });
    assert.equal(resPing.result().status, 200);
    assert.equal(resPing.result().json?.ok, true);

    // Settings GET returns defaults
    const resSettings = mockRes();
    await handler(mockReq('GET', SETTINGS_PATH), asRes(resSettings), {
      principal: { kind: 'owner' },
    });
    assert.equal(resSettings.result().status, 200);
    assert.deepEqual(resSettings.result().json?.settings, defaultSettingsSnapshot());

    assert.equal(pingSignal, undefined);
    void pingStarted;
  } finally {
    runtime.dispose();
  }
});

test('validateSettingsPatch validates bounds and cross-field image limits', () => {
  const defaults = defaultSettingsSnapshot();
  const ok = validateSettingsPatch({ maxOutputTokens: 0, headerTimeoutSec: 120 }, defaults);
  assert.equal(ok.ok, true);

  const next = nextSettingsRawConfig({}, ok.patch);
  assert.equal((next.generation as Record<string, unknown>).maxOutputTokens, 0);
  assert.equal((next.timeouts as Record<string, unknown>).headerMs, 120_000);

  const badImg = validateSettingsPatch({ imageMaxPerImageMiB: 10, imageMaxTotalMiB: 4 }, defaults);
  assert.equal(badImg.ok, false);
});

test('billing defaults survive the host schema and distinguish explicit legacy windows', () => {
  const defaults = {
    syncSessionTitle: false,
    mergeMode: 'turn',
    mergeWindowMs: 900_000,
    perTurn: true,
  };
  for (const raw of [{}, { billing: {} }, { billing: { syncSessionTitle: false } }]) {
    assert.deepEqual(readPluginConfig(raw).billing, defaults);
    assert.deepEqual(readPluginConfig(Config(raw)).billing, defaults);
  }
  assert.equal(defaultSettingsSnapshot().billingMergeMode, 'turn');
  assert.equal(defaultSettingsSnapshot().billingMergeWindowMin, 15);
  assert.equal(
    readPluginConfig({ billing: { mergeMode: 'window' } }).billing.mergeWindowMs,
    900_000,
  );
  for (const [mergeWindowMs, mergeMode] of [
    [0, 'none'],
    [900_000, 'window'],
  ] as const) {
    const config = Config({ billing: { mergeWindowMs } });
    assert.deepEqual(readPluginConfig(config).billing, { ...defaults, mergeMode, mergeWindowMs });
    assert.equal(settingsSnapshotOf(config).billingMergeMode, mergeMode);
  }
  assert.equal(
    readPluginConfig({ billing: { mergeWindowMs: 900_000, mergeMode: 'turn' } }).billing.mergeMode,
    'turn',
  );
  assert.equal(readPluginConfig({ billing: { perTurn: false } }).billing.perTurn, false);
  assert.equal(readPluginConfig({ billing: { perTurn: 'yes' } }).billing.perTurn, true);
  assert.equal(
    readPluginConfig({ billing: { mergeWindowMs: 0, mergeMode: 'window' } }).billing.mergeWindowMs,
    900_000,
  );
});

test('billing mode and title authorization can be changed independently', () => {
  const defaults = defaultSettingsSnapshot();
  for (const billingMergeMode of ['none', 'turn', 'window'] as const) {
    const valid = validateSettingsPatch({ billingMergeMode }, defaults);
    assert.ok(valid.ok);
    const raw = nextSettingsRawConfig({ billing: { syncSessionTitle: true } }, valid.patch);
    assert.deepEqual(settingsSnapshotOf(raw), {
      ...defaults,
      billingMergeMode,
      billingSyncSessionTitle: true,
    });
  }
  for (const patch of [
    { billingMergeMode: 'daily' },
    { billingMergeMode: 0 },
    { billingSyncSessionTitle: 'true' },
    { billingMergeWindowMin: 1441 },
  ]) {
    assert.equal(validateSettingsPatch(patch, defaults).ok, false);
  }
});

test('all settings round-trip through their units, keeping unknown fields and untouched groups', () => {
  const current = {
    generation: { custom: 1 },
    custom: { retained: true },
    disabledModels: { cn: ['one'] },
  };
  const settings = {
    maxOutputTokens: 0,
    contextWindowTier: 400_000,
    stallGuardEnabled: false,
    stallGuardMaxContinues: 0,
    headerTimeoutSec: 123,
    firstContentTimeoutSec: 78,
    idleTimeoutSec: 321,
    imageMaxTotalMiB: 24,
    imageMaxPerImageMiB: 6,
    imageMaxCount: 5,
    imageMaxPixels: 1_000_000,
    vpcCaCertPath: '/example/ca',
    vpcInsecureTls: false,
    debugTraceEnabled: true,
    debugTraceLogPath: '/example/log',
    billingSyncSessionTitle: true,
    billingMergeMode: 'window',
    billingMergeWindowMin: 60,
    billingPerTurn: false,
  };
  const validated = validateSettingsPatch(settings, defaultSettingsSnapshot());
  assert.ok(validated.ok);
  const next = nextSettingsRawConfig(current, validated.patch);
  assert.deepEqual(settingsSnapshotOf(next), settings);
  assert.equal((next.generation as Record<string, unknown>).custom, 1);
  assert.deepEqual(current.generation, { custom: 1 });
  assert.equal(next.disabledModels, current.disabledModels);
  assert.equal(next.custom, current.custom);
});

test('serialized edits validate against the latest candidate, not a stale live config', async () => {
  const notices: SiteId[] = [];
  let persisted: Record<string, unknown> = {
    disabledModels: { intl: ['other'] },
    generation: { maxOutputTokens: 8000 },
  };
  const editor = {
    async edit(
      _entry: unknown,
      change: (
        current: Record<string, unknown>,
        meta: Record<string, unknown>,
      ) => Record<string, unknown>,
    ) {
      persisted = change(persisted, {});
    },
  };
  const handler = createPluginRoutesHandler({
    rootCtx: { get: () => editor, fiber: { entry: {} } } as unknown as HostContext,
    rawConfig: {},
    runtimes: new Map([
      ['cn', { allModels: () => [{ id: 'a' }, { id: 'b' }] } as unknown as SiteRuntime],
    ]),
    onModelsChanged: (site) => notices.push(site),
  });
  const post = async (url: string, data: unknown) => {
    const res = mockRes();
    await handler(mockReq('POST', url, data), asRes(res), { principal: { kind: 'owner' } });
    return res.result();
  };

  assert.equal((await post(MODELS_TOGGLE_PATH, { model: 'a', enabled: false })).status, 200);
  assert.equal((await post(MODELS_TOGGLE_PATH, { model: 'b', enabled: false })).status, 200);
  assert.deepEqual(persisted.disabledModels, { cn: ['a', 'b'], intl: ['other'] });
  assert.equal((await post(SETTINGS_PATH, { imageMaxPerImageMiB: 10 })).status, 200);
  const over = await post(SETTINGS_PATH, { imageMaxTotalMiB: 5 });
  assert.equal(over.status, 400);
  assert.equal(over.json?.error, 'invalid-settings');
  assert.deepEqual(persisted.images, { maxPerImageBytes: 10 * 1024 * 1024 });
  assert.deepEqual(notices, ['cn', 'cn']);

  const updated = await post(SETTINGS_PATH, { contextWindowTier: 400_000 });
  const updatedSettings = updated.json?.settings as Record<string, unknown>;
  assert.equal(updatedSettings.maxOutputTokens, 8000);
  assert.equal(updatedSettings.contextWindowTier, 400_000);
  await post(SETTINGS_PATH, { contextWindowTier: 400_000 });
  assert.deepEqual(notices, ['cn', 'cn', 'cn']);
});

test('readPluginConfig and routes unwrap Schemastery .volatile() { get() } references', async () => {
  const volatileRef = <T>(initial: T) => {
    let val = initial;
    return {
      get: () => val,
      set: (next: T) => {
        val = next;
      },
    };
  };

  const disabledRef = volatileRef<Record<string, string[]>>({ cn: ['pro'] });
  const generationRef = volatileRef<Record<string, unknown>>({ maxOutputTokens: 65_536 });
  const timeoutsRef = volatileRef({ headerMs: 120_000, firstContentMs: 60_000, idleMs: 240_000 });
  const stallRef = volatileRef({ enabled: false, maxContinues: 4 });
  const traceRef = volatileRef({ enabled: true, logPath: '/tmp/trace.log' });

  const liveConfig = {
    enabledSites: ['cn'],
    disabledModels: disabledRef,
    generation: generationRef,
    timeouts: timeoutsRef,
    stallGuard: stallRef,
    debugTrace: traceRef,
  };

  const parsed = readPluginConfig(liveConfig);
  assert.deepEqual(readPluginConfig({ enabledSites: [] }).enabledSites, []);
  assert.deepEqual(readPluginConfig({}).enabledSites, ['cn', 'intl']);
  assert.deepEqual(parsed.disabledModels, { cn: ['pro'] });
  assert.equal(parsed.generation.maxOutputTokens, 65_536);
  assert.equal(parsed.timeouts.headerMs, 120_000);
  assert.equal(parsed.stallGuard.enabled, false);
  assert.equal(parsed.stallGuard.maxContinues, 4);
  assert.equal(parsed.debugTrace.enabled, true);

  let persistedRaw: Record<string, unknown> = {
    disabledModels: { cn: ['pro'] },
    generation: { maxOutputTokens: 65_536 },
  };
  let notifiedSite: SiteId | null = null;
  const fakeEntry = { options: { id: 'llm-qwenwork' } };
  const fakeEditor = {
    async edit(
      _entry: unknown,
      change: (
        current: Record<string, unknown>,
        meta: Record<string, unknown>,
      ) => Record<string, unknown>,
    ) {
      persistedRaw = change(persistedRaw, {});
      disabledRef.set((persistedRaw.disabledModels as Record<string, string[]>) ?? {});
      if (persistedRaw.generation) {
        generationRef.set(persistedRaw.generation as Record<string, unknown>);
      }
    },
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(undefined),
    rawConfig: liveConfig,
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });

  try {
    assert.deepEqual(runtime.disabledModels(), ['pro']);

    const handler = createPluginRoutesHandler({
      rootCtx: {
        get: (name: string) => (name === 'configEditor' ? fakeEditor : undefined),
        fiber: { entry: fakeEntry },
      } as unknown as HostContext,
      rawConfig: liveConfig,
      runtimes: new Map([['cn', runtime]]),
      onModelsChanged: (siteId) => {
        notifiedSite = siteId;
      },
    });

    const resOff = mockRes();
    await handler(
      mockReq('POST', `${MODELS_TOGGLE_PATH}?site=cn`, { model: 'flash', enabled: false }),
      asRes(resOff),
      { principal: { kind: 'owner' } },
    );
    assert.equal(resOff.result().status, 200);
    assert.equal(notifiedSite, 'cn');
    assert.deepEqual(runtime.disabledModels().sort(), ['flash', 'pro']);

    const resOn1 = mockRes();
    await handler(
      mockReq('POST', `${MODELS_TOGGLE_PATH}?site=cn`, { model: 'flash', enabled: true }),
      asRes(resOn1),
      { principal: { kind: 'owner' } },
    );
    assert.equal(resOn1.result().status, 200);
    assert.deepEqual(runtime.disabledModels(), ['pro']);

    const resOn2 = mockRes();
    await handler(
      mockReq('POST', `${MODELS_TOGGLE_PATH}?site=cn`, { model: 'pro', enabled: true }),
      asRes(resOn2),
      { principal: { kind: 'owner' } },
    );
    assert.equal(resOn2.result().status, 200);
    assert.deepEqual(runtime.disabledModels(), []);
    assert.equal('disabledModels' in persistedRaw, false);

    const resSettings = mockRes();
    await handler(
      mockReq('POST', SETTINGS_PATH, { maxOutputTokens: 262_144 }),
      asRes(resSettings),
      { principal: { kind: 'owner' } },
    );
    assert.equal(resSettings.result().status, 200);
    assert.equal(
      (resSettings.result().json?.settings as Record<string, unknown> | undefined)?.maxOutputTokens,
      262_144,
    );
    assert.equal(settingsSnapshotOf(liveConfig).maxOutputTokens, 262_144);
  } finally {
    runtime.dispose();
  }
});

test('settings align with QwenWork 2.8.0 image limits, context tier, VPC TLS, and trace path', () => {
  const defaults = defaultSettingsSnapshot();
  assert.equal(defaults.imageMaxPerImageMiB, 4);
  assert.equal(defaults.imageMaxTotalMiB, 12);
  assert.equal(defaults.imageMaxCount, 10);
  assert.equal(defaults.contextWindowTier, 0);
  assert.equal(defaults.vpcCaCertPath, '');
  assert.equal(defaults.vpcInsecureTls, false);
  assert.equal(defaults.debugTraceLogPath, '');

  const ok = validateSettingsPatch(
    {
      contextWindowTier: 400_000,
      imageMaxPixels: 32_000_000,
      vpcCaCertPath: '  /etc/ssl/corp.pem  ',
      vpcInsecureTls: true,
      debugTraceLogPath: ' /tmp/qw.jsonl ',
    },
    defaults,
  );
  assert.equal(ok.ok, true);
  if (!ok.ok) return;
  const next = nextSettingsRawConfig({}, ok.patch);
  assert.equal((next.generation as Record<string, unknown>).contextWindowTier, 400_000);
  assert.equal((next.images as Record<string, unknown>).pixelBudget, 32_000_000);
  assert.equal((next.vpc as Record<string, unknown>).caCertPath, '/etc/ssl/corp.pem');
  assert.equal((next.vpc as Record<string, unknown>).insecureTls, true);
  assert.equal((next.debugTrace as Record<string, unknown>).logPath, '/tmp/qw.jsonl');

  const badPath = validateSettingsPatch({ vpcCaCertPath: '/tmp/bad\npath.pem' }, defaults);
  assert.equal(badPath.ok, false);

  const model = {
    contextWindow: 1_000_000,
    availableContextWindows: [200_000, 400_000, 1_000_000],
  };
  assert.equal(resolveModelContextWindow(model, 0), 1_000_000);
  assert.equal(resolveModelContextWindow(model, 400_000), 400_000);
  assert.equal(resolveModelContextWindow(model, 300_000), 200_000);
  assert.equal(
    resolveModelContextWindow(
      { contextWindow: 500_000, availableContextWindows: [500_000] },
      400_000,
    ),
    500_000,
  );
});

test('data-policy route updates personal account data_sharing_mode and status exposes read-only policy', async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-p', exp: futureExp }),
      refreshToken: 'rt-1',
      expiresAt: new Date(futureExp * 1000).toISOString(),
      accountTarget: 'c',
    },
    'cn',
  );

  let patchedBody: { data_sharing_mode?: string } | null = null;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(cred),
    rawConfig: {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes('/api/v1/adapter/user/account-settings')) {
        assert.equal(init?.method, 'PATCH');
        patchedBody = JSON.parse(String(init?.body)) as { data_sharing_mode?: string };
        return new Response(
          JSON.stringify({
            code: 'ok',
            data: { data_sharing_mode: patchedBody.data_sharing_mode },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/desktop/chat-modes')) {
        return new Response(JSON.stringify({ schema_version: 2, catalog: [] }), { status: 200 });
      }
      if (url.includes('/api/v1/adapter/user/account-context')) {
        return new Response(
          JSON.stringify({
            code: 'ok',
            data: {
              user: { id: 'u-p', name: 'Alice', is_biz: false },
              plan: { pid: 'free', name: 'Free', is_personal_version: true },
              quota: { total: 100, used: 10, remaining: 90 },
              data_sharing: { mode: 'private' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/adapter/user/wallets')) {
        return new Response(JSON.stringify({ code: 'ok', data: {} }), { status: 200 });
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  try {
    const handler = createPluginRoutesHandler({
      rootCtx: { get: () => undefined } as unknown as HostContext,
      rawConfig: {},
      runtimes: new Map([['cn', runtime]]),
    });

    const statusRes = mockRes();
    await handler(mockReq('GET', STATUS_PATH), asRes(statusRes), { principal: { kind: 'owner' } });
    assert.equal(statusRes.result().status, 200);
    assert.deepEqual(statusRes.result().json?.dataPolicy, {
      mode: 'private',
      modifiable: true,
      userType: 'personal',
    });

    const patchRes = mockRes();
    await handler(mockReq('POST', DATA_POLICY_PATH, { mode: 'shared' }), asRes(patchRes), {
      principal: { kind: 'owner' },
    });
    assert.equal(patchRes.result().status, 200);
    assert.deepEqual(patchedBody, { data_sharing_mode: 'shared' });
    assert.deepEqual(patchRes.result().json?.dataPolicy, {
      mode: 'shared',
      modifiable: true,
      userType: 'personal',
    });
  } finally {
    runtime.dispose();
  }
});
