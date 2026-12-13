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
  DATA_POLICY_PATH,
  MODELS_TOGGLE_PATH,
  PING_PATH,
  SETTINGS_PATH,
  STATUS_PATH,
  normalizeCredential,
  resolveModelContextWindow,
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

test('routes strictly rely on DSH 0.2.3+ WebServer peer authorization (owner only)', async () => {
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
    let legacyAdmitCalled = false;
    const handler = createPluginRoutesHandler({
      rootCtx: {
        get: (name) =>
          name === 'connection'
            ? {
                admit() {
                  legacyAdmitCalled = true;
                  return { peer: { principal: { kind: 'owner' } } };
                },
              }
            : undefined,
      },
      rawConfig: {},
      runtimes: new Map([['cn', runtime]]),
    });

    // Without WebServer peer, returns 403 forbidden and never falls back to ctx.connection.admit
    const resMissingPeer = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resMissingPeer, undefined);
    assert.equal(resMissingPeer.result().status, 403);
    assert.deepEqual(resMissingPeer.result().json, { error: 'forbidden' });
    assert.equal(legacyAdmitCalled, false);

    // Non-owner peer gets 403 forbidden
    const resGuest = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resGuest, { principal: { kind: 'guest' } });
    assert.equal(resGuest.result().status, 403);
    assert.deepEqual(resGuest.result().json, { error: 'forbidden' });

    // Peer without principal.kind is allowed
    const resNoPrincipal = mockRes();
    await handler(mockReq('GET', STATUS_PATH), resNoPrincipal, {});
    assert.equal(resNoPrincipal.result().status, 200);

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

test('settings align with QwenWork 2.5.2 image limits, context tier, VPC TLS, and trace path', () => {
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
  const next = nextSettingsRawConfig({}, ok.patch);
  assert.equal(next.generation.contextWindowTier, 400_000);
  assert.equal(next.images.pixelBudget, 32_000_000);
  assert.equal(next.vpc.caCertPath, '/etc/ssl/corp.pem');
  assert.equal(next.vpc.insecureTls, true);
  assert.equal(next.debugTrace.logPath, '/tmp/qw.jsonl');

  const badPath = validateSettingsPatch({ vpcCaCertPath: '/tmp/bad\npath.pem' }, defaults);
  assert.equal(badPath.ok, false);

  const model = { contextWindow: 1_000_000, availableContextWindows: [200_000, 400_000, 1_000_000] };
  assert.equal(resolveModelContextWindow(model, 0), 1_000_000);
  assert.equal(resolveModelContextWindow(model, 400_000), 400_000);
  assert.equal(resolveModelContextWindow(model, 300_000), 200_000);
  assert.equal(
    resolveModelContextWindow({ contextWindow: 500_000, availableContextWindows: [500_000] }, 400_000),
    500_000,
  );
});

test('data-policy route updates personal account data_sharing_mode and status exposes enterprise read-only policy', async () => {
  const futureExp = Math.floor(Date.now() / 1000) + 7 * 86400;
  const fakeJwt = (payload) =>
    `${Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url')}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`;

  const cred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u-p', exp: futureExp }),
      refreshToken: 'rt-1',
      expiresAt: new Date(futureExp * 1000).toISOString(),
      accountTarget: 'c',
    },
    'cn',
  );

  const store = {
    async read() { return cred; },
    async write() {},
    async update(_s, m) { return m(cred); },
    async clear() { return false; },
  };

  let patchedBody = null;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: async (input, init) => {
      const url = String(input);
      if (url.includes('/api/v1/adapter/user/account-settings')) {
        assert.equal(init?.method, 'PATCH');
        patchedBody = JSON.parse(String(init?.body));
        return new Response(
          JSON.stringify({ code: 'ok', data: { data_sharing_mode: patchedBody.data_sharing_mode } }),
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
      rootCtx: { get: () => undefined },
      rawConfig: {},
      runtimes: new Map([['cn', runtime]]),
    });

    const statusRes = mockRes();
    await handler(mockReq('GET', STATUS_PATH), statusRes, { principal: { kind: 'owner' } });
    assert.equal(statusRes.result().status, 200);
    assert.deepEqual(statusRes.result().json.dataPolicy, {
      mode: 'private',
      modifiable: true,
      userType: 'personal',
    });

    const patchRes = mockRes();
    await handler(
      mockReq('POST', DATA_POLICY_PATH, { mode: 'shared' }),
      patchRes,
      { principal: { kind: 'owner' } },
    );
    assert.equal(patchRes.result().status, 200);
    assert.deepEqual(patchedBody, { data_sharing_mode: 'shared' });
    assert.deepEqual(patchRes.result().json.dataPolicy, {
      mode: 'shared',
      modifiable: true,
      userType: 'personal',
    });
  } finally {
    runtime.dispose();
  }
});
