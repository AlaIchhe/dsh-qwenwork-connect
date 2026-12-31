import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// The client bundle is a DSH registration envelope. Exercise its framework-free
// modules in memory without a DOM, a profile or new public package exports.
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
    contents: `
      export * from './client/status-store';
      export * from './client/login-poll';
      export * from './client/request';
      export * from './client/display';
      export * from './client/i18n';
      export * from './shared/sites';
      export * from './shared/catalog';
      export * from './shared/contracts';
    `,
  },
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
});

const clientModUrl = `data:text/javascript;base64,${Buffer.from(outputFiles[0]!.contents).toString('base64')}`;
// biome-ignore lint/suspicious/noExplicitAny: dynamic in-memory esbuild module
const clientMod = (await import(clientModUrl)) as Record<string, any>;

const {
  createStatusStore,
  pollLogin,
  requestJson,
  quotaView,
  modelMeta,
  buildUiMessages,
  en,
  zh,
  describeModel,
  resolveModelReasoningOptions,
  parseSiteId,
  siteOf,
  siteIdOfProvider,
  LOGIN_POLL_INTERVAL_MS,
  LOGIN_WAIT_TIMEOUT_MS,
  STATUS_POLL_INTERVAL_MS,
  LOGIN_STATUS_PATH,
  STATUS_PATH,
  SETTINGS_PATH,
  LOGOUT_PATH,
  PING_PATH,
} = clientMod;

interface PendingCall {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly reply: (body: unknown, status?: number) => void;
  readonly reject: (err: unknown) => void;
}

function pendingRequests(t: test.TestContext): PendingCall[] {
  const calls: PendingCall[] = [];
  t.mock.method(globalThis, 'fetch', (url: string | URL | Request, init?: RequestInit) => {
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    calls.push({
      url: String(url),
      init,
      reply: (body, status = 200) => resolve(Response.json(body, { status })),
      reject,
    });
    return promise;
  });
  return calls;
}

const signedIn = { siteId: 'cn', status: 'signed-in', remaining: 10 };

test('status separates sites, deduplicates reads and ignores stale successes and failures', async (t) => {
  const calls = pendingRequests(t);
  const store = createStatusStore();
  assert.equal(store.snapshot('intl', signedIn), null);
  assert.equal(store.snapshot('cn', signedIn), signedIn);
  const old = store.refresh('cn');
  assert.equal(store.refresh('cn'), old);
  const intl = store.refresh('intl', { force: true });
  const next = store.refresh('cn', { force: true });
  assert.deepEqual(
    calls.map((c) => c.url),
    [STATUS_PATH, `${STATUS_PATH}?site=intl&force=1`, `${STATUS_PATH}?force=1`],
  );
  assert.equal(calls[0]?.init?.signal?.aborted, true);
  assert.equal(calls[1]?.init?.signal?.aborted, false);
  calls[1]?.reply({ siteId: 'intl', status: 'signed-out' });
  calls[2]?.reply(signedIn);
  await Promise.all([intl, next]);
  calls[0]?.reply({ siteId: 'cn', status: 'signed-out' });
  await old;
  assert.deepEqual(store.snapshot('cn'), signedIn);
  assert.equal(store.snapshot('intl').status, 'signed-out');

  const prior = store.refresh('cn');
  store.patch('cn', (prev: Record<string, unknown>) => ({ ...prev, remaining: 5 }));
  const fresh = store.refresh('cn');
  calls[3]?.reject(new Error('late failure'));
  await prior;
  assert.equal(store.snapshot('cn').remaining, 5);
  assert.equal(store.refresh('cn'), fresh);
  calls[4]?.reply({ ...signedIn, remaining: 3 });
  assert.equal((await fresh).remaining, 3);
});

test('one status timer per site, live error policy and cleanup on last unsubscribe', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const calls = pendingRequests(t);
  const store = createStatusStore();
  const removePill = store.subscribe('cn', () => {}, { silentError: true });
  const removePanel = store.subscribe('cn', () => {}, { errorPrefix: 'Panel' });
  assert.equal(calls.length, 1);
  calls[0]?.reply({ error: 'site-disabled' }, 404);
  await flush();
  assert.equal(store.snapshot('cn').error.message, 'Panel: site-disabled');
  t.mock.timers.tick(STATUS_POLL_INTERVAL_MS);
  calls[1]?.reply(signedIn);
  await flush();
  t.mock.timers.tick(STATUS_POLL_INTERVAL_MS);
  removePanel();
  calls[2]?.reject(new Error('offline'));
  await flush();
  assert.deepEqual(store.snapshot('cn'), signedIn);
  t.mock.timers.tick(STATUS_POLL_INTERVAL_MS);
  removePill();
  assert.equal(calls[3]?.init?.signal?.aborted, true);
  calls[3]?.reply({ siteId: 'cn', status: 'signed-out' });
  await flush();
  t.mock.timers.tick(STATUS_POLL_INTERVAL_MS);
  assert.equal(calls.length, 4);
  assert.deepEqual(store.snapshot('cn'), signedIn);
});

test('a global settings patch during the first status read cannot leave a site stuck loading', async (t) => {
  const calls = pendingRequests(t);
  const store = createStatusStore();
  const remove = store.subscribe('cn', () => {});
  t.after(remove);
  store.patch('cn', (prev: Record<string, unknown> | null) => prev && { ...prev, settings: {} });
  calls[1]?.reply(signedIn);
  calls[0]?.reply({ siteId: 'cn', status: 'signed-out' });
  await flush();
  assert.deepEqual(store.snapshot('cn'), signedIn);
});

test('patches only revalidate subscribed sites and replace an interrupted account refresh', async (t) => {
  const calls = pendingRequests(t);
  const store = createStatusStore();
  const remove = store.subscribe('cn', () => {});
  t.after(remove);
  calls[0]?.reply(signedIn);
  await flush();
  store.patch('intl', (prev: unknown) => prev, 'normal');
  assert.equal(calls.length, 1);
  store.patch('cn', (prev: Record<string, unknown>) => ({ ...prev, remaining: 4 }), 'force');
  assert.equal(calls[1]?.url, `${STATUS_PATH}?force=1`);
  store.patch('cn', (prev: Record<string, unknown>) => ({
    ...prev,
    settings: { stallGuardEnabled: false },
  }));
  assert.equal(calls[1]?.init?.signal?.aborted, true);
  assert.equal(store.snapshot('cn').remaining, 4);
  calls[2]?.reply({ siteId: 'cn', status: 'signed-out' });
  await flush();
  calls[1]?.reply(signedIn);
  await flush();
  assert.equal(store.snapshot('cn').status, 'signed-out');
});

test('login polling is single-flight, stops when ready and ignores late results on timeout or switch', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const calls = pendingRequests(t);
  const results: string[] = [];
  const finish = (result: { phase?: string } | null) => results.push(result?.phase ?? 'timeout');
  pollLogin('intl', finish);
  t.mock.timers.tick(LOGIN_POLL_INTERVAL_MS * 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.url, `${LOGIN_STATUS_PATH}?site=intl`);
  calls[0]?.reply({ phase: 'ready', siteId: 'intl' });
  await flush();
  const stop = pollLogin('cn', finish);
  t.mock.timers.tick(LOGIN_POLL_INTERVAL_MS);
  stop();
  calls[1]?.reply({ phase: 'ready', siteId: 'cn' });
  await flush();
  pollLogin('cn', finish);
  t.mock.timers.tick(LOGIN_WAIT_TIMEOUT_MS);
  assert.equal(calls[2]?.init?.signal?.aborted, true);
  calls[2]?.reply({ phase: 'failed', siteId: 'cn' });
  await flush();
  assert.deepEqual(results, ['ready', 'timeout']);
  assert.equal(calls.length, 3);
});

test('JSON requests preserve global settings, bodyless POST and error hints', async (t) => {
  const calls = pendingRequests(t);
  const settings = requestJson(SETTINGS_PATH, { body: { stallGuardEnabled: false } });
  assert.equal(calls[0]?.url, SETTINGS_PATH);
  assert.equal(calls[0]?.init?.method, 'POST');
  assert.equal(calls[0]?.init?.credentials, 'same-origin');
  assert.equal(
    (calls[0]?.init?.headers as Record<string, string>)?.['content-type'],
    'application/json',
  );
  assert.deepEqual(JSON.parse(String(calls[0]?.init?.body)), { stallGuardEnabled: false });
  calls[0]?.reply({ hint: 'details', error: 'failed' }, 400);
  await assert.rejects(settings, /details/);
  const logout = requestJson(LOGOUT_PATH, { method: 'POST', siteId: 'cn' });
  assert.equal(calls[1]?.init?.method, 'POST');
  assert.equal(calls[1]?.init?.body, undefined);
  assert.equal((calls[1]?.init?.headers as Record<string, string>)?.['content-type'], undefined);
  calls[1]?.reply({ siteId: 'intl' });
  await assert.rejects(logout, /invalid response/);
  const ping = requestJson(PING_PATH, { siteId: 'intl' });
  calls[2]?.reply({ ok: false, error: 'unreachable' }, 502);
  await assert.rejects(ping, /unreachable/);
});

test('buildUiMessages overrides only plugin-specific UI message keys', () => {
  const messages = buildUiMessages((key: string) => zh[key] ?? key);
  assert.deepEqual(messages, {
    searchModels: '搜索模型…',
    noMatches: '未找到匹配的模型',
    unavailable: '积分暂不可用',
  });
});

test('quota handles real totals, observed peaks, missing numbers and bounds consistently', () => {
  assert.equal(quotaView({ remaining: 50, total: 200, creditBaseline: 100 }).percent, 25);
  assert.equal(quotaView({ remaining: 50, total: 0, creditBaseline: 100 }).percent, 50);
  assert.equal(quotaView({ remaining: 0, total: 1 }).percent, 0);
  assert.equal(quotaView({ remaining: 101, total: 100 }).percent, 100);
  assert.equal(quotaView({ remaining: Number.NaN, usedPercentage: 12.6 }).percent, 87);
  assert.equal(quotaView({ usedPercentage: 120 }).percent, 0);
  assert.equal(quotaView({ remaining: 1, total: Number.POSITIVE_INFINITY }).percent, undefined);
});

test('localized model metadata omits only the host fallback; client translation keys match', () => {
  const model = { format: 'gemini', supportsImages: true, contextWindow: 200000, rate: 0 };
  const description = describeModel({ ...model, billingRate: 0 });
  assert.equal(
    modelMeta({ ...model, description }, (key: string) => en[key]),
    '200K · VL · Free',
  );
  assert.equal(
    modelMeta({ ...model, description: 'Demo' }, (key: string) => zh[key]),
    '200K · VL · 免费 · Demo',
  );
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zh).sort());
});

test('site aliases are own keys only and reasoning tiers retain canonical order', () => {
  assert.equal(parseSiteId(' QWENWORK-GLOBAL '), 'intl');
  assert.equal(parseSiteId('constructor'), undefined);
  assert.equal(siteIdOfProvider(siteOf('intl').provider), 'intl');
  assert.equal(siteOf('cn').appReleaseVersion, '2.10.2-26123102');
  assert.equal(siteOf('intl').appReleaseVersion, '2.1.0-26120204');
  assert.equal(siteOf('cn').appMode, 'standard');
  assert.equal(siteOf('intl').appMode, 'standard');
  assert.equal(siteOf('cn').appPlatform, 'win32');
  assert.equal(siteOf('cn').appArch, 'x64');
  assert.equal(siteOf('intl').appPlatform, 'win32');
  assert.equal(siteOf('intl').appArch, 'x64');
  assert.deepEqual(
    resolveModelReasoningOptions({ isReasoning: true, defaultReasoningEffort: 'none' }),
    {
      efforts: ['none', 'low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'none',
    },
  );
});
