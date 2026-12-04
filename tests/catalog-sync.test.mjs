import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { Context, Service } from '@deepseek-ai/cordis';
import LlmRuntime from '@deepseek-ai/dsh-llm';
import { MODELS_TOGGLE_PATH } from '../dist/core/index.js';
import * as plugin from '../dist/host/index.js';
import {
  createPluginRoutesHandler,
  HybridCredentialStore,
  QwenWorkLlmAdapter,
  SiteRuntime,
} from '../dist/host/index.js';

function makeValidCredential(overrides = {}) {
  return {
    schemaVersion: 2,
    siteId: 'cn',
    token: 'tok-valid',
    refreshToken: 'ref-valid',
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    refreshTokenExpiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    loginDeviceId: 'machine-sync-test',
    loginMethod: 'device-flow',
    user: {
      id: 'user-sync',
      name: 'Sync Tester',
      username: 'synctester',
      email: 'sync@example.com',
      organizationId: null,
      dataPolicyAgreed: true,
    },
    ...overrides,
  };
}

function makeExpiredCredential() {
  return makeValidCredential({
    token: 'tok-expired',
    refreshToken: 'ref-expired',
    expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
  });
}

function makeCatalogResponse(models) {
  return new Response(
    JSON.stringify({
      qwork: models.map((m, idx) => ({
        key: m.id,
        display_name: m.name ?? m.id,
        enable: true,
        is_vl: true,
        price_factor: m.rate ?? 0.5,
        is_default: idx === 0,
      })),
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

function makeAccountContextResponse() {
  return new Response(
    JSON.stringify({
      user: { id: 'user-sync', name: 'Sync Tester', username: 'synctester' },
      plan: { pid: 'pro', name: '个人专业版', is_personal_version: true },
      quota: { remaining: 1200, total: 2000, unit: 'credits' },
    }),
    {
      status: 200,
      headers: { 'content-type': 'application/json' },
    },
  );
}

function makeGatewayFetch({ getModels, onCatalogFetch, onRefreshFetch } = {}) {
  return async (url, init) => {
    const href = String(url);
    if (href.includes('/algo/api/v2/model/list')) {
      if (onCatalogFetch) {
        const custom = await onCatalogFetch(href, init);
        if (custom) return custom;
      }
      const list = getModels
        ? getModels()
        : [
            { id: 'flash', name: '标准', rate: 0.1 },
            { id: 'minimax-m4', name: 'MiniMax-M4', rate: 0.64 },
            { id: 'glm-5.4', name: 'GLM-5.4', rate: 1.2 },
          ];
      return makeCatalogResponse(list);
    }
    if (href.includes('/api/v1/account/context')) {
      return makeAccountContextResponse();
    }
    if (href.includes('/api/v1/auth/refresh') || href.includes('/oauth/token') || href.includes('/refresh')) {
      if (onRefreshFetch) return onRefreshFetch(href, init);
      return new Response(
        JSON.stringify({ errorCode: 'INVALID_REFRESH_TOKEN', errorMessage: 'expired' }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    }
    throw new Error(`Unexpected fetch URL: ${href}`);
  };
}

test('buildStatusResponse fetches remote catalog when unloaded and on force=true', async () => {
  let catalogHits = 0;
  let remoteModels = [
    { id: 'flash', name: '标准', rate: 0.1 },
    { id: 'minimax-m4', name: 'MiniMax-M4', rate: 0.64 },
    { id: 'glm-5.4', name: 'GLM-5.4', rate: 1.2 },
  ];

  const cred = makeValidCredential();
  const store = {
    read: async () => cred,
    write: async () => undefined,
    update: async (_s, fn) => fn(cred),
    clear: async () => false,
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: { disabledModels: { cn: ['flash', 'glm-5.4'] } },
    fetchImpl: makeGatewayFetch({
      getModels: () => remoteModels,
      onCatalogFetch: () => {
        catalogHits += 1;
      },
    }),
  });

  try {
    assert.equal(runtime.hasCatalogLoaded(), false);

    // 1. Initial status call (force=false) backfills catalog because it has not loaded yet
    const first = await runtime.buildStatusResponse(false);
    assert.equal(first.status, 'signed-in');
    assert.equal(catalogHits, 1);
    assert.equal(runtime.hasCatalogLoaded(), true);
    assert.deepEqual(
      first.models?.map((m) => ({ id: m.id, enabled: m.enabled })),
      [
        { id: 'flash', enabled: false },
        { id: 'minimax-m4', enabled: true },
        { id: 'glm-5.4', enabled: false },
      ],
    );

    // 2. Subsequent non-force status call reuses loaded catalog without re-fetching
    const second = await runtime.buildStatusResponse(false);
    assert.equal(second.status, 'signed-in');
    assert.equal(catalogHits, 1);

    // 3. Force status refresh re-fetches remote catalog and reflects newly added models
    remoteModels = [...remoteModels, { id: 'step-5', name: 'Step-5', rate: 0.7 }];
    const forced = await runtime.buildStatusResponse(true);
    assert.equal(forced.status, 'signed-in');
    assert.equal(catalogHits, 2);
    assert.deepEqual(
      forced.models?.map((m) => m.id),
      ['flash', 'minimax-m4', 'glm-5.4', 'step-5'],
    );
  } finally {
    runtime.dispose();
  }
});

test('QwenWorkLlmAdapter.listModels backfills unloaded remote catalog', async () => {
  let catalogHits = 0;
  const cred = makeValidCredential();
  const store = {
    read: async () => cred,
    write: async () => undefined,
    update: async (_s, fn) => fn(cred),
    clear: async () => false,
  };

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {
      disabledModels: {
        cn: ['flash', 'pro', 'deepseek-flash', 'deepseek-v4-pro', 'qwen4-max', 'qwen3.8-max-preview'],
      },
    },
    fetchImpl: makeGatewayFetch({
      getModels: () => [
        { id: 'flash', name: '标准', rate: 0.1 },
        { id: 'minimax-m4', name: 'MiniMax-M4', rate: 0.64 },
      ],
      onCatalogFetch: () => {
        catalogHits += 1;
      },
    }),
  });
  const adapter = new QwenWorkLlmAdapter({ runtimes: new Map([['cn', runtime]]) });

  try {
    const models = await adapter.listModels('qwenwork');
    assert.equal(catalogHits, 1);
    assert.deepEqual(
      models.map((m) => m.id),
      ['minimax-m4'],
    );
  } finally {
    runtime.dispose();
  }
});

test('onCredentialsReady recovers from pre-credentials stale fallback failure and notifies with fresh catalog', async () => {
  let dshCredsMounted = false;
  const staleCred = makeExpiredCredential();
  const freshCred = makeValidCredential();

  const fileFallback = {
    read: async () => staleCred,
    write: async () => undefined,
    update: async (_s, fn) => fn(staleCred),
    clear: async () => false,
  };
  const dshCredService = {
    readRecord: async () => ({ kind: 'grant', payload: freshCred }),
    modifyRecord: async (_k, mutate) => mutate({ kind: 'grant', payload: freshCred }),
    deleteRecord: async () => undefined,
  };

  const hybridStore = new HybridCredentialStore(
    () => (dshCredsMounted ? dshCredService : undefined),
    fileFallback,
  );

  const notifications = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: hybridStore,
    rawConfig: {},
    onCatalogChanged: () => {
      notifications.push(runtime.allModels().map((m) => m.id));
    },
    fetchImpl: makeGatewayFetch({
      getModels: () => [
        { id: 'flash', name: '标准', rate: 0.1 },
        { id: 'minimax-m4', name: 'MiniMax-M4', rate: 0.64 },
        { id: 'kimi-k3.1-pro', name: 'Kimi-K3.1-Pro', rate: 2.4 },
      ],
    }),
  });

  try {
    // Initial sync runs before credentials service mounts -> hits stale file cred -> 401 refresh rejected
    await runtime.refreshCatalog(false);
    assert.equal(runtime.hasCatalogLoaded(), false);
    assert.equal(runtime.allModels().length, 6);

    // Credentials service mounts -> onCredentialsReady() triggers immediate re-sync
    dshCredsMounted = true;
    runtime.onCredentialsReady();

    // Wait for async refresh kicked off by onCredentialsReady()
    for (let i = 0; i < 40 && !runtime.hasCatalogLoaded(); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(runtime.hasCatalogLoaded(), true);
    assert.deepEqual(
      runtime.allModels().map((m) => m.id),
      ['flash', 'minimax-m4', 'kimi-k3.1-pro'],
    );
    // Notification fired AFTER catalog was updated (never with the stale 6-model fallback)
    assert.equal(notifications.length, 1);
    assert.deepEqual(notifications[0], ['flash', 'minimax-m4', 'kimi-k3.1-pro']);
  } finally {
    runtime.dispose();
  }
});

test('onCredentialsReady waits for in-flight pre-credentials refresh and then re-syncs', async () => {
  let dshCredsMounted = false;
  let releaseStaleRefresh;
  const staleRefreshGate = new Promise((resolve) => {
    releaseStaleRefresh = resolve;
  });

  const staleCred = makeExpiredCredential();
  const freshCred = makeValidCredential();
  const hybridStore = new HybridCredentialStore(
    () =>
      dshCredsMounted
        ? {
            readRecord: async () => ({ kind: 'grant', payload: freshCred }),
            modifyRecord: async (_k, mutate) => mutate({ kind: 'grant', payload: freshCred }),
            deleteRecord: async () => undefined,
          }
        : undefined,
    {
      read: async () => staleCred,
      write: async () => undefined,
      update: async (_s, fn) => fn(staleCred),
      clear: async () => false,
    },
  );

  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: hybridStore,
    rawConfig: {},
    fetchImpl: makeGatewayFetch({
      getModels: () => [
        { id: 'flash', name: '标准', rate: 0.1 },
        { id: 'minimax-m4', name: 'MiniMax-M4', rate: 0.64 },
      ],
      onRefreshFetch: async () => {
        await staleRefreshGate;
        return new Response(
          JSON.stringify({ errorCode: 'INVALID_REFRESH_TOKEN', errorMessage: 'expired' }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        );
      },
    }),
  });

  try {
    const initialRun = runtime.refreshCatalog(false);
    // Give initialRun a tick to enter the stale refresh request
    await new Promise((r) => setTimeout(r, 15));

    // Credentials mounts while initialRun is still in flight
    dshCredsMounted = true;
    runtime.onCredentialsReady();

    // Now let the stale refresh fail
    releaseStaleRefresh();
    await initialRun;

    for (let i = 0; i < 40 && !runtime.hasCatalogLoaded(); i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }

    assert.equal(runtime.hasCatalogLoaded(), true);
    assert.deepEqual(
      runtime.allModels().map((m) => m.id),
      ['flash', 'minimax-m4'],
    );
  } finally {
    runtime.dispose();
  }
});

test('POST /models backfills remote catalog before validating non-fallback model id', async () => {
  const cred = makeValidCredential();
  const store = {
    read: async () => cred,
    write: async () => undefined,
    update: async (_s, fn) => fn(cred),
    clear: async () => false,
  };
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: makeGatewayFetch({
      getModels: () => [
        { id: 'flash', name: '标准', rate: 0.1 },
        { id: 'minimax-m4', name: 'MiniMax-M4', rate: 0.64 },
      ],
    }),
  });

  let edited = null;
  const handler = createPluginRoutesHandler({
    rootCtx: {
      get: (name) =>
        name === 'configEditor'
          ? {
              edit: async (_entry, mutate) => {
                edited = mutate({});
              },
            }
          : undefined,
      fiber: { entry: { options: { id: 'llm-qwenwork' } } },
    },
    rawConfig: {},
    runtimes: new Map([['cn', runtime]]),
  });

  try {
    const body = JSON.stringify({ model: 'minimax-m4', enabled: false });
    const req = Object.assign(Readable.from([Buffer.from(body, 'utf8')]), {
      method: 'POST',
      url: `${MODELS_TOGGLE_PATH}?site=cn`,
      headers: { host: '127.0.0.1:3080', 'content-type': 'application/json' },
    });
    let status = 0;
    let out = '';
    const res = {
      writeHead(code) {
        status = code;
      },
      end(chunk = '') {
        out += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      },
    };

    await handler(req, res, { principal: { kind: 'owner' } });
    assert.equal(status, 200);
    assert.equal(JSON.parse(out).ok, true);
    assert.deepEqual(edited?.disabledModels?.cn, ['minimax-m4']);
  } finally {
    runtime.dispose();
  }
});

test('host plugin apply() re-syncs when optional credentials service mounts after llm', async () => {
  const ctx = new Context();
  const fLlm = ctx.plugin(LlmRuntime);
  await fLlm.ready;

  // Provide a real plugin mount with delayed credentials injection
  const fPlugin = ctx.plugin(plugin, { enabledSites: ['cn'] });
  await fPlugin.ready;

  // Verify credentials service mounts after plugin apply and triggers re-sync
  let readCount = 0;
  class LateCredentials extends Service {
    constructor(c) {
      super(c, 'credentials', true);
    }
    async readRecord(key) {
      if (key === 'llm-qwenwork/cn') {
        readCount += 1;
      }
      return undefined;
    }
    async modifyRecord() {
      return undefined;
    }
    async deleteRecord() {}
  }

  const fCreds = ctx.plugin(LateCredentials);
  await fCreds.ready;

  try {
    for (let i = 0; i < 40 && readCount === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(readCount >= 1, 'late-mounted credentials service should trigger catalog re-sync');
  } finally {
    await fCreds.dispose();
    await fPlugin.dispose();
    await fLlm.dispose();
  }
});
