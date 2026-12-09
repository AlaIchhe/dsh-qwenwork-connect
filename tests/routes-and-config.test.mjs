import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
  SiteRuntime,
  createPluginRoutesHandler,
  defaultSettingsSnapshot,
  nextSettingsRawConfig,
  readPluginConfig,
  settingsSnapshotOf,
  validateSettingsPatch,
} from '../dist/host/index.js';
import {
  MODELS_TOGGLE_PATH,
  PING_PATH,
  SETTINGS_PATH,
  STATUS_PATH,
} from '../dist/core/index.js';

function mockReq(method, url, body) {
  const stream = Readable.from(body !== undefined ? [JSON.stringify(body)] : []);
  stream.method = method;
  stream.url = url;
  stream.headers = { host: '127.0.0.1:3000' };
  return stream;
}

function mockRes() {
  let status = 200;
  let headers = {};
  let raw = '';
  return {
    writeHead(s, h) {
      status = s;
      headers = h ?? {};
    },
    end(chunk) {
      if (chunk) raw += String(chunk);
    },
    result() {
      return { status, headers, json: raw ? JSON.parse(raw) : null };
    },
  };
}

test('routes strictly require DSH host admission (zero trustedHosts fallback)', async () => {
  const store = {
    async read() { return undefined; },
    async write() {},
    async update(_s, m) { return m(undefined); },
    async clear() { return false; },
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });

  try {
    const handler = createPluginRoutesHandler({
      rootCtx: { get: () => undefined },
      rawConfig: {},
      runtimes: new Map([['cn', runtime]]),
    });

    // Without peer or ctx.connection, returns 503
    const resDenied = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resDenied, undefined);
    assert.equal(resDenied.result().status, 503);

    // Non-owner peer gets 403
    const resGuest = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resGuest, { principal: { kind: 'guest' } });
    assert.equal(resGuest.result().status, 403);

    // Owner peer succeeds
    const resOk = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resOk, { principal: { kind: 'owner' } });
    assert.equal(resOk.result().status, 200);
    assert.equal(resOk.result().json.status, 'signed-out');

    // Ping endpoint works
    const resPing = mockRes();
    await handler(mockReq('GET', PING_PATH), resPing, { principal: { kind: 'owner' } });
    assert.equal(resPing.result().status, 200);
    assert.equal(resPing.result().json.ok, true);

    // Settings GET returns defaults
    const resSettings = mockRes();
    await handler(mockReq('GET', SETTINGS_PATH), resSettings, { principal: { kind: 'owner' } });
    assert.equal(resSettings.result().status, 200);
    assert.deepEqual(resSettings.result().json.settings, defaultSettingsSnapshot());
  } finally {
    runtime.dispose();
  }
});

test('validateSettingsPatch validates bounds and cross-field image limits', () => {
  const defaults = defaultSettingsSnapshot();
  const ok = validateSettingsPatch({ maxOutputTokens: 0, headerTimeoutSec: 120 }, defaults);
  assert.equal(ok.ok, true);

  const next = nextSettingsRawConfig({}, ok.patch);
  assert.equal(next.generation.maxOutputTokens, 0);
  assert.equal(next.timeouts.headerMs, 120_000);

  const badImg = validateSettingsPatch({ imageMaxPerImageMiB: 10, imageMaxTotalMiB: 4 }, defaults);
  assert.equal(badImg.ok, false);
});

test('readPluginConfig and routes unwrap Schemastery .volatile() { get() } references', async () => {
  const volatileRef = (initial) => {
    let val = initial;
    return {
      get: () => val,
      set: (next) => { val = next; },
    };
  };

  const disabledRef = volatileRef({ cn: ['pro'] });
  const generationRef = volatileRef({ maxOutputTokens: 65_536 });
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
  assert.deepEqual(parsed.disabledModels, { cn: ['pro'] });
  assert.equal(parsed.generation.maxOutputTokens, 65_536);
  assert.equal(parsed.timeouts.headerMs, 120_000);
  assert.equal(parsed.stallGuard.enabled, false);
  assert.equal(parsed.stallGuard.maxContinues, 4);
  assert.equal(parsed.debugTrace.enabled, true);

  let persistedRaw = {
    disabledModels: { cn: ['pro'] },
    generation: { maxOutputTokens: 65_536 },
  };
  let notifiedSite = null;
  const fakeEntry = { options: { id: 'llm-qwenwork' } };
  const fakeEditor = {
    async edit(_entry, change) {
      persistedRaw = change(persistedRaw, {});
      disabledRef.set(persistedRaw.disabledModels ?? {});
      if (persistedRaw.generation) generationRef.set(persistedRaw.generation);
    },
  };

  const store = {
    async read() { return undefined; },
    async write() {},
    async update(_s, m) { return m(undefined); },
    async clear() { return false; },
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: liveConfig,
    fetchImpl: async () => new Response('ok', { status: 200 }),
  });

  try {
    assert.deepEqual(runtime.disabledModels(), ['pro']);

    const handler = createPluginRoutesHandler({
      rootCtx: {
        get: (name) => (name === 'configEditor' ? fakeEditor : undefined),
        fiber: { entry: fakeEntry },
      },
      rawConfig: liveConfig,
      runtimes: new Map([['cn', runtime]]),
      onModelsChanged: (siteId) => { notifiedSite = siteId; },
    });

    // Disable flash via route -> volatile ref updates immediately
    const resOff = mockRes();
    await handler(
      mockReq('POST', `${MODELS_TOGGLE_PATH}?site=cn`, { model: 'flash', enabled: false }),
      resOff,
      { principal: { kind: 'owner' } },
    );
    assert.equal(resOff.result().status, 200);
    assert.equal(notifiedSite, 'cn');
    assert.deepEqual(runtime.disabledModels().sort(), ['flash', 'pro']);

    // Re-enable both -> disabledModels cleanly pruned
    const resOn1 = mockRes();
    await handler(
      mockReq('POST', `${MODELS_TOGGLE_PATH}?site=cn`, { model: 'flash', enabled: true }),
      resOn1,
      { principal: { kind: 'owner' } },
    );
    assert.equal(resOn1.result().status, 200);
    assert.deepEqual(runtime.disabledModels(), ['pro']);

    const resOn2 = mockRes();
    await handler(
      mockReq('POST', `${MODELS_TOGGLE_PATH}?site=cn`, { model: 'pro', enabled: true }),
      resOn2,
      { principal: { kind: 'owner' } },
    );
    assert.equal(resOn2.result().status, 200);
    assert.deepEqual(runtime.disabledModels(), []);
    assert.equal('disabledModels' in persistedRaw, false);

    // Save settings via route -> volatile ref updates immediately
    const resSettings = mockRes();
    await handler(
      mockReq('POST', SETTINGS_PATH, { maxOutputTokens: 262_144 }),
      resSettings,
      { principal: { kind: 'owner' } },
    );
    assert.equal(resSettings.result().status, 200);
    assert.equal(resSettings.result().json.settings.maxOutputTokens, 262_144);
    assert.equal(settingsSnapshotOf(liveConfig).maxOutputTokens, 262_144);
  } finally {
    runtime.dispose();
  }
});
