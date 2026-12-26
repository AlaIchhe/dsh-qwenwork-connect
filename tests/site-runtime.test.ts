import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { rootCertificates } from 'node:tls';
import {
  ACCOUNT_CONTEXT_PATH,
  CHAT_MODES_V2_PATH,
  createSiteTransport,
  DESKTOP_SESSIONS_PATH,
  FileCredentialStore,
  MAAS_WEB_SEARCH_PATH,
  normalizeCredential,
  pollDeviceToken,
  QwenError,
  QwenErrorCode,
  type SiteId,
  SiteRuntime,
  USER_WALLETS_PATH,
} from 'dsh-qwenwork-connect/core';
import { createMemoryStore } from './helpers/fixtures.ts';

function makeRuntime(
  t: test.TestContext,
  fetchImpl: (path: string, init?: RequestInit) => Response | Promise<Response>,
  onCatalogChanged?: (siteId: SiteId) => void,
) {
  const store = createMemoryStore(normalizeCredential({ token: 'test-only' }, 'cn'));
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    onCatalogChanged,
    fetchImpl: async (url, init) => {
      const { pathname, search } = new URL(String(url));
      return fetchImpl(pathname + search, init);
    },
  });
  t.after(() => runtime.dispose());
  return runtime;
}

function catalog(images = false) {
  return Response.json({
    schema_version: 2,
    catalog: [{ key: 'model', enable: true, is_vl: images, format: 'openai/chat-completions' }],
  });
}

test('catalog coalesces concurrent refresh, ignores timestamps, notifies on capabilities and retains transient fallback', async (t) => {
  const changes: SiteId[] = [];
  let calls = 0;
  const runtime = makeRuntime(
    t,
    (path) => {
      assert.equal(path, CHAT_MODES_V2_PATH);
      calls += 1;
      if (calls === 4) return new Response('unavailable', { status: 503 });
      if (calls === 5) return new Response('signed out', { status: 401 });
      return catalog(calls === 3);
    },
    (id) => changes.push(id),
  );
  await Promise.all([runtime.refreshCatalog(), runtime.refreshCatalog(true)]);
  await runtime.refreshCatalog();
  assert.equal(calls, 1);
  assert.equal(runtime.findModel('model')?.supportsImages, false);
  await runtime.refreshCatalog(true);
  assert.deepEqual(changes, ['cn']);
  await runtime.refreshCatalog(true);
  assert.deepEqual(changes, ['cn', 'cn']);
  assert.equal(runtime.findModel('model')?.supportsImages, true);
  await runtime.refreshCatalog(true);
  assert.equal(runtime.findModel('model')?.supportsImages, true);
  await runtime.refreshCatalog(true);
  assert.equal(runtime.catalogMetadata(), null);
  assert.deepEqual(changes, ['cn', 'cn', 'cn']);
});

test('a late catalog response cannot repopulate a signed-out or disposed site', async (t) => {
  for (const action of ['logout', 'dispose'] as const) {
    const started = Promise.withResolvers<AbortSignal | null | undefined>();
    const late = Promise.withResolvers<Response>();
    const runtime = makeRuntime(t, (_path, init) => {
      started.resolve(init?.signal);
      return late.promise;
    });
    const pending = runtime.refreshCatalog();
    const signal = await started.promise;
    await runtime[action]();
    assert.ok(signal?.aborted);
    late.resolve(catalog());
    assert.deepEqual(await pending, []);
    assert.equal(runtime.hasCatalogLoaded(), false);
  }
});

test('logout waits for a pending local login write, not a later catalog request', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qwc-machine-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createMemoryStore();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const write = store.write.bind(store);
  store.write = async (...args) => {
    started.resolve();
    await release.promise;
    await write(...args);
  };
  const calls: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    rawConfig: {},
    store,
    machineIdPath: join(dir, 'id'),
    fetchImpl: async (url) => {
      const { pathname, searchParams } = new URL(String(url));
      calls.push(pathname);
      return Response.json({
        token: 'fixture-only',
        nonce: searchParams.get('nonce'),
        code_challenge: createHash('sha256')
          .update(searchParams.get('verifier')!)
          .digest('base64url'),
        code_challenge_method: 'S256',
      });
    },
  });
  t.after(() => runtime.dispose());
  await runtime.startLogin();
  await started.promise;
  const logout = runtime.logout();
  release.resolve();
  assert.equal(await logout, true);
  assert.equal(store.value, undefined);
  assert.equal(runtime.getLoginStatus().phase, 'idle');
  assert.deepEqual(calls, ['/api/v1/deviceToken/poll']);
});

test('old account responses cannot overwrite a forced refresh or its credit baseline', async (t) => {
  const started = Promise.withResolvers<void>();
  const late = Promise.withResolvers<Response>();
  let calls = 0;
  const account = (remaining: number) =>
    Response.json({ user: { name: 'Tester' }, quota: { remaining } });
  const runtime = makeRuntime(t, (path) => {
    if (path === CHAT_MODES_V2_PATH) return catalog();
    if (path === USER_WALLETS_PATH) return Response.json({});
    assert.equal(path, ACCOUNT_CONTEXT_PATH);
    if (++calls > 1) return account(100);
    started.resolve();
    return late.promise;
  });
  const first = runtime.fetchAccountOverviewCached();
  const concurrent = runtime.fetchAccountOverviewCached();
  await started.promise;
  const newer = await runtime.fetchAccountOverviewCached(true);
  late.resolve(account(9900));
  assert.equal((await first).quota.remaining, 9900);
  assert.equal(await concurrent, await first);
  assert.equal(await runtime.fetchAccountOverviewCached(), newer);
  const status = await runtime.buildStatusResponse();
  assert.equal(status.remaining, 100);
  assert.equal(status.creditBaseline, 2000);
  assert.equal(calls, 2);
});

test('default-session search retries only the rejected request, once', async (t) => {
  let mints = 0;
  let searches = 0;
  const runtime = makeRuntime(t, (path) => {
    if (path === DESKTOP_SESSIONS_PATH) {
      return Response.json(
        {
          access_token: `fake-${++mints}`,
          base_url: 'https://maas.invalid',
          session_id: 'test',
          ttl_ms: 3_600_000,
          expires_at_ms: Date.now() + 3_600_000,
        },
        { status: 201 },
      );
    }
    assert.equal(path, MAAS_WEB_SEARCH_PATH);
    searches += 1;
    return new Response('', { status: 401 });
  });
  await assert.rejects(runtime.runWebSearch({ query: 'test' }), { code: 'API_UNAUTHORIZED' });
  assert.deepEqual({ searches, mints }, { searches: 2, mints: 2 });
});

test('performance windows retain 20 samples independently per site and model', (t) => {
  const runtime = makeRuntime(t, () => assert.fail('unexpected request'));
  assert.equal(runtime.perfSummary(), undefined);
  for (let i = 0; i <= 20; i += 1) {
    runtime.recordPerf(i ? 'A' : 'B', {
      ttftMs: i,
      charsPerSec: i,
      totalMs: i * 2,
      outputChars: i,
    });
  }
  assert.deepEqual(runtime.perfSummary(), {
    samples: 20,
    ttftMs: 11,
    charsPerSec: 10.5,
    totalMs: 21,
    lastTtftMs: 20,
    lastCharsPerSec: 20,
  });
  assert.deepEqual(runtime.perfSummary('A'), runtime.perfSummary());
  assert.equal(runtime.perfSummary('B')?.samples, 1);
});

test('VPC transport shares one undici Agent across multiple VPC hosts without thrashing', async (t) => {
  const seen: Array<{ dispatch?: unknown } | undefined> = [];
  let tls: { caCertPath?: string; insecureTls?: boolean } = {};
  const transport = createSiteTransport(
    () => tls,
    async (_url, init) => {
      seen.push((init as { dispatcher?: { dispatch?: unknown } } | undefined)?.dispatcher);
      return new Response();
    },
  );
  t.after(() => transport.dispose());
  const request = (origin = 'https://gateway.vpc.qwenwork.cn') =>
    transport.forEndpoint(origin)(origin, {});
  await request();

  const dir = await mkdtemp(join(tmpdir(), 'qwc-ca-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  tls = { caCertPath: join(dir, 'root.crt') };
  await writeFile(tls.caCertPath!, rootCertificates[0]!);

  // Non-VPC host skips custom dispatcher
  await request('https://example.invalid');
  // Concurrent & alternating VPC hosts reuse the exact same Agent dispatcher without closing/rebuilding
  await Promise.all([
    request('https://gateway.vpc.qwenwork.cn'),
    request('https://maas.vpc.qwenwork.cn'),
  ]);
  const prepared = await transport.prepareEndpoint!('https://maas.vpc.qwenwork.cn');
  const sending = prepared('https://maas.vpc.qwenwork.cn', {});
  assert.equal(seen.length, 5, 'prepared transport must invoke fetch without another async gap');
  await sending;

  tls = {};
  await request('https://gateway.vpc.qwenwork.cn');

  assert.deepEqual([seen[0], seen[1], seen[5]], [undefined, undefined, undefined]);
  assert.equal(typeof seen[2]?.dispatch, 'function');
  assert.equal(seen[2], seen[3]);
  assert.equal(seen[2], seen[4]);
});

test('SiteRuntime surfaces corrupt credential file explicitly instead of silently reporting signed-out', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qwc-corrupt-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const credPath = join(dir, 'credential.json');
  await writeFile(credPath, '{not valid json', 'utf8');

  const store = new FileCredentialStore({ pathForSite: () => credPath });
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: {},
    fetchImpl: async () => new Response('unexpected', { status: 500 }),
  });
  t.after(() => runtime.dispose());

  await assert.rejects(
    () => runtime.getValidCredential(),
    (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.SCHEMA_INVALID,
  );
  await assert.rejects(
    () => runtime.hasCredential(),
    (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.SCHEMA_INVALID,
  );
  const status = await runtime.buildStatusResponse();
  assert.equal(status.status, 'unavailable');
  assert.equal(status.error?.code, QwenErrorCode.SCHEMA_INVALID);
});

test('createSiteTransport and SiteRuntime resolve globalThis.fetch dynamically after late monkey-patching', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  const initialCalls: string[] = [];
  const patchedCalls: string[] = [];
  globalThis.fetch = (async (url: string | URL | Request) => {
    initialCalls.push(String(url));
    return new Response('initial', { status: 200 });
  }) as typeof globalThis.fetch;

  const transport = createSiteTransport(() => ({}));
  t.after(() => transport.dispose());
  const store = createMemoryStore(normalizeCredential({ token: 'test-only' }, 'cn'));
  const runtime = new SiteRuntime({ siteId: 'cn', store, rawConfig: {} });
  t.after(() => runtime.dispose());

  globalThis.fetch = (async (url: string | URL | Request) => {
    patchedCalls.push(String(url));
    if (String(url).includes(CHAT_MODES_V2_PATH)) return catalog();
    return new Response('patched', { status: 200 });
  }) as typeof globalThis.fetch;

  const res = await transport.forEndpoint('https://example.invalid')(
    'https://example.invalid/ping',
    {},
  );
  assert.equal(await res.text(), 'patched');
  const models = await runtime.refreshCatalog(true);
  assert.equal(models.length, 1);
  assert.deepEqual(initialCalls, []);
  assert.equal(patchedCalls.length, 2);
});

test('device login rejects missing or mismatched poll bindings before storing a credential', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'qwc-binding-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createMemoryStore();
  let reply: Record<string, unknown> = {};
  let attempts = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    rawConfig: {},
    store,
    machineIdPath: join(dir, 'id'),
    fetchImpl: async () => {
      attempts++;
      return Response.json(reply);
    },
  });
  t.after(() => runtime.dispose());
  for (const field of ['nonce', 'code_challenge', 'code_challenge_method']) {
    for (const invalid of [undefined, 'wrong']) {
      attempts = 0;
      await assert.rejects(
        runtime.loginWithDeviceFlow({
          onUrl(url) {
            const { searchParams } = new URL(url);
            reply = {
              token: 'not-for-this-login',
              nonce: searchParams.get('nonce'),
              code_challenge: searchParams.get('challenge'),
              code_challenge_method: 'S256',
              [field]: invalid,
            };
          },
        }),
        { code: QwenErrorCode.SCHEMA_INVALID, retryable: false },
      );
      assert.equal(attempts, 1);
      assert.equal(store.value, undefined);
    }
  }
});

test('pollDeviceToken resolves globalThis.fetch dynamically on each polling attempt', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });

  let firstCalls = 0;
  let secondCalls = 0;
  globalThis.fetch = (async () => {
    firstCalls += 1;
    globalThis.fetch = (async () => {
      secondCalls += 1;
      // RFC 7636 Appendix B: independent S256 test vector.
      return Response.json({
        token: 'late-patched-token',
        nonce: 'nonce-1',
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
      });
    }) as typeof globalThis.fetch;
    return new Response('', { status: 404 });
  }) as typeof globalThis.fetch;

  const payload = await pollDeviceToken({
    siteId: 'cn',
    nonce: 'nonce-1',
    verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
    intervalMs: 1,
    timeoutMs: 5_000,
    base: 'https://example.invalid',
  });
  assert.equal(payload.token, 'late-patched-token');
  assert.deepEqual({ firstCalls, secondCalls }, { firstCalls: 1, secondCalls: 1 });
});
