import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GatewayClient,
  QwenErrorCode,
  UNSUPPORTED_COMPAT_MAPPING_REASON,
  extractAccountContext,
  extractV2QuotaUsage,
  extractWalletsQuota,
  parseUpstreamRestError,
} from '../dist/core/index.js';
import { SiteRuntime } from '../dist/host/index.js';

function makeCredential(overrides = {}) {
  return {
    schemaVersion: 1,
    siteId: 'cn',
    token: overrides.token ?? 'header.eyJleHAiOjQxMDI0NDQ4MDB9.sig',
    refreshToken: 'refresh-tok',
    expiresAt: '2099-01-01T00:00:00.000Z',
    refreshTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    loginDeviceId: 'dev-1',
    loginMethod: 'device-flow',
    user: {
      id: 'user-1',
      name: 'Kevin',
      username: '6652uu2',
      email: null,
      organizationId: null,
      dataPolicyAgreed: true,
      ...(overrides.user ?? {}),
    },
    ...overrides,
  };
}

function makeStore(cred) {
  return {
    read: async () => cred,
    write: async () => undefined,
    update: async (_siteId, fn) => fn(cred),
    clear: async () => false,
  };
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const UNSUPPORTED_QUOTA_503 = {
  errorCode: 'QUOTA_UNAVAILABLE',
  errorMessage: 'quota usage is temporarily unavailable',
  details: {
    stage: 'response',
    field: 'plan.pid',
    reason: UNSUPPORTED_COMPAT_MAPPING_REASON,
    value: 'qwen-office-basic',
  },
};

const UNSUPPORTED_PLAN_503 = {
  errorCode: 'PLAN_UNAVAILABLE',
  errorMessage: 'user plan is temporarily unavailable',
  details: {
    stage: 'response',
    field: 'plan.pid',
    reason: UNSUPPORTED_COMPAT_MAPPING_REASON,
    value: 'qwen-office-basic',
  },
};

test('parseUpstreamRestError extracts compatibility-mapping details cleanly', () => {
  const detail = parseUpstreamRestError(JSON.stringify(UNSUPPORTED_QUOTA_503));
  assert.deepEqual(detail, {
    errorCode: 'QUOTA_UNAVAILABLE',
    errorMessage: 'quota usage is temporarily unavailable',
    stage: 'response',
    field: 'plan.pid',
    reason: 'unsupported_for_compatibility_mapping',
    value: 'qwen-office-basic',
  });
  assert.equal(parseUpstreamRestError('not json'), null);
});

test('extractAccountContext handles new personal plan payload and rejects empty error envelopes', () => {
  const parsed = extractAccountContext({
    code: 'ok',
    data: {
      user: { id: 'u1', name: 'Kevin', username: '6652uu2' },
      plan: {
        pid: 'qwen-office-basic',
        name: '个人基础版',
        user_type: 'personal',
        is_subscribed: true,
        period: 'monthly',
        next_due_date: '2026-12-30T04:52:36Z',
      },
      quota: { total: null, used: null, remaining: 494.8234, exceeded: false },
    },
  });

  assert.ok(parsed !== null);
  assert.equal(parsed.degraded, false);
  assert.equal(parsed.user?.name, 'Kevin');
  assert.equal(parsed.plan?.pid, 'qwen-office-basic');
  assert.equal(parsed.plan?.name, '个人基础版');
  assert.equal(parsed.plan?.isPersonalVersion, true);
  assert.equal(parsed.plan?.nextDueDate, '2026-12-30T04:52:36.000Z');
  assert.equal(parsed.quota.remaining, 494.8234);

  // Non-ok empty error envelope must not be treated as a valid empty overview
  assert.equal(extractAccountContext({ code: 'error', message: 'service unavailable' }), null);
  assert.equal(extractAccountContext({}), null);
});

test('extractWalletsQuota and extractV2QuotaUsage parse official 2.0.2 shapes', () => {
  const wallets = extractWalletsQuota({
    code: 'ok',
    data: {
      daily_credits: { total_balance: 100.5 },
      monthly_credits: { total_balance: 394.3234 },
      longterm_credits: { total_balance: 0 },
    },
  });
  assert.equal(wallets?.remaining, 494.8234);

  const entQuota = extractV2QuotaUsage({
    user_id: 'u-ent',
    user_quota: { total: 5000, used: 1200, remaining: 3800, percentage: 0.24, unit: 'credits' },
    total_usage_percentage: 24,
  });
  assert.deepEqual(entQuota, {
    remaining: 3800,
    total: 5000,
    used: 1200,
    usedPercentage: 24,
    unit: 'credits',
  });
});

test('personal plan with partial account-context enriches via /api/v1/adapter/user/wallets and never calls /api/v2/*', async () => {
  const calls = [];
  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    fetchImpl: async (url) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(pathname);
      if (pathname === '/api/v1/adapter/user/account-context') {
        return jsonResponse({
          code: 'ok',
          data: {
            user: { id: 'u1', name: 'Kevin', username: '6652uu2' },
            plan: { pid: 'qwen-office-basic', name: '个人基础版', user_type: 'personal' },
          },
        });
      }
      if (pathname === '/api/v1/adapter/user/wallets') {
        return jsonResponse({
          code: 'ok',
          data: {
            daily_credits: { total_balance: 50 },
            monthly_credits: { total_balance: 444.82 },
          },
        });
      }
      throw new Error(`Unexpected request to ${pathname}`);
    },
  });

  try {
    const overview = await client.fetchAccountOverview();
    assert.equal(overview.degraded, false);
    assert.equal(overview.user?.name, 'Kevin');
    assert.equal(overview.plan?.pid, 'qwen-office-basic');
    assert.equal(overview.plan?.isPersonalVersion, true);
    assert.equal(overview.quota.remaining, 494.82);
    assert.deepEqual(calls, [
      '/api/v1/adapter/user/account-context',
      '/api/v1/adapter/user/wallets',
    ]);
  } finally {
    client.dispose();
  }
});

test('personal plan with partial account-context preserves user/plan and attaches warning when wallets fails', async () => {
  const calls = [];
  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    fetchImpl: async (url) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(pathname);
      if (pathname === '/api/v1/adapter/user/account-context') {
        return jsonResponse({
          code: 'ok',
          data: {
            user: { id: 'u1', name: 'Kevin' },
            plan: { pid: 'qwen-office-basic', name: '个人基础版', user_type: 'personal' },
          },
        });
      }
      if (pathname === '/api/v1/adapter/user/wallets') {
        return jsonResponse({ errorCode: 'WALLETS_DOWN', errorMessage: 'wallets unavailable' }, 503);
      }
      throw new Error(`Unexpected request to ${pathname}`);
    },
  });

  try {
    const overview = await client.fetchAccountOverview();
    assert.equal(overview.degraded, true);
    assert.equal(overview.user?.name, 'Kevin');
    assert.equal(overview.plan?.name, '个人基础版');
    assert.equal(overview.quota.remaining, null);
    assert.match(overview.warning?.message ?? '', /WALLETS_DOWN/);
    assert.deepEqual(calls, [
      '/api/v1/adapter/user/account-context',
      '/api/v1/adapter/user/wallets',
    ]);
  } finally {
    client.dispose();
  }
});

test('enterprise plan with partial account-context enriches full user_quota via /api/v2/quota/usage', async () => {
  const calls = [];
  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    fetchImpl: async (url) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(pathname);
      if (pathname === '/api/v1/adapter/user/account-context') {
        return jsonResponse({
          code: 'ok',
          data: {
            user: { id: 'u-ent', name: 'Alice', is_biz: true },
            plan: { pid: 'qwen-office-enterprise', name: '企业版' },
          },
        });
      }
      if (pathname === '/api/v2/quota/usage') {
        return jsonResponse({
          user_id: 'u-ent',
          user_quota: { total: 10000, used: 2500, remaining: 7500, unit: 'credits' },
          total_usage_percentage: 25,
        });
      }
      throw new Error(`Unexpected request to ${pathname}`);
    },
  });

  try {
    const overview = await client.fetchAccountOverview();
    assert.equal(overview.degraded, false);
    assert.equal(overview.plan?.isPersonalVersion, false);
    assert.equal(overview.quota.remaining, 7500);
    assert.equal(overview.quota.total, 10000);
    assert.equal(overview.quota.used, 2500);
    assert.equal(overview.quota.usedPercentage, 25);
    assert.deepEqual(calls, ['/api/v1/adapter/user/account-context', '/api/v2/quota/usage']);
  } finally {
    client.dispose();
  }
});

test('account-context failure falls back to /api/v1/adapter/user/wallets before legacy /api/v2/*', async () => {
  const calls = [];
  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    fetchImpl: async (url) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(pathname);
      if (pathname === '/api/v1/adapter/user/account-context') {
        return jsonResponse({ errorMessage: 'upstream timeout' }, 503);
      }
      if (pathname === '/api/v1/adapter/user/wallets') {
        return jsonResponse({
          code: 'ok',
          data: { monthly_credits: { total_balance: 320.5 } },
        });
      }
      throw new Error(`Unexpected request to ${pathname}`);
    },
  });

  try {
    const overview = await client.fetchAccountOverview();
    assert.equal(overview.degraded, true);
    assert.equal(overview.user?.name, 'Kevin');
    assert.equal(overview.quota.remaining, 320.5);
    assert.deepEqual(calls, [
      '/api/v1/adapter/user/account-context',
      '/api/v1/adapter/user/wallets',
    ]);
  } finally {
    client.dispose();
  }
});

test('unsupported_for_compatibility_mapping on /api/v2/* surfaces informative error and negative-caches subsequent polls', async () => {
  const calls = [];
  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    fetchImpl: async (url) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(pathname);
      if (pathname === '/api/v1/adapter/user/account-context') {
        return jsonResponse({ errorCode: 'CONTEXT_TEMP_FAIL', errorMessage: 'context down' }, 503);
      }
      if (pathname === '/api/v1/adapter/user/wallets') {
        return jsonResponse({ errorCode: 'WALLETS_TEMP_FAIL', errorMessage: 'wallets down' }, 503);
      }
      if (pathname === '/api/v2/quota/usage') {
        return jsonResponse(UNSUPPORTED_QUOTA_503, 503);
      }
      if (pathname === '/api/v2/user/plan') {
        return jsonResponse(UNSUPPORTED_PLAN_503, 503);
      }
      throw new Error(`Unexpected request to ${pathname}`);
    },
  });

  try {
    await assert.rejects(
      () => client.fetchAccountOverview(),
      (err) => {
        assert.equal(err.code, QwenErrorCode.API_ERROR);
        assert.equal(err.upstreamDetail?.reason, UNSUPPORTED_COMPAT_MAPPING_REASON);
        assert.equal(err.upstreamDetail?.value, 'qwen-office-basic');
        assert.match(err.message, /qwen-office-basic/);
        assert.match(err.message, /unsupported_for_compatibility_mapping/);
        assert.match(err.recovery, /account-context/);
        return true;
      },
    );

    const firstCallCount = calls.length;
    assert.deepEqual(calls, [
      '/api/v1/adapter/user/account-context',
      '/api/v1/adapter/user/wallets',
      '/api/v2/quota/usage',
      '/api/v2/user/plan',
    ]);

    // Second call must skip /api/v2/* via negative cache and still surface the compatibility reason
    await assert.rejects(
      () => client.fetchAccountOverview(),
      (err) =>
        err.code === QwenErrorCode.API_ERROR &&
        err.upstreamDetail?.reason === UNSUPPORTED_COMPAT_MAPPING_REASON &&
        /qwen-office-basic/.test(err.message),
    );
    assert.deepEqual(calls.slice(firstCallCount), [
      '/api/v1/adapter/user/account-context',
      '/api/v1/adapter/user/wallets',
    ]);
  } finally {
    client.dispose();
  }
});

test('401/403 from account-context short-circuits immediately without hitting fallback endpoints', async () => {
  const calls = [];
  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    fetchImpl: async (url) => {
      const pathname = new URL(String(url)).pathname;
      calls.push(pathname);
      return jsonResponse({ errorMessage: 'token expired' }, 401);
    },
  });

  try {
    await assert.rejects(
      () => client.fetchAccountOverview(),
      (err) => err.code === QwenErrorCode.API_UNAUTHORIZED,
    );
    assert.deepEqual(calls, ['/api/v1/adapter/user/account-context']);
  } finally {
    client.dispose();
  }
});

test('SiteRuntime.buildStatusResponse keeps signed-in degraded state on non-retryable compat error and signs out on 401', async () => {
  let mode = 'compat-503';
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: makeStore(makeCredential()),
    rawConfig: {},
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes('/algo/api/v2/model/list')) {
        return jsonResponse({ models: [] });
      }
      if (mode === 'auth-401') {
        return jsonResponse({ errorMessage: 'unauthorized' }, 401);
      }
      if (href.includes('/api/v1/adapter/user/account-context')) {
        return jsonResponse({ code: 'error', message: 'empty' }, 200);
      }
      if (href.includes('/api/v1/adapter/user/wallets')) {
        return jsonResponse({ errorMessage: 'unavailable' }, 503);
      }
      if (href.includes('/api/v2/quota/usage')) {
        return jsonResponse(UNSUPPORTED_QUOTA_503, 503);
      }
      if (href.includes('/api/v2/user/plan')) {
        return jsonResponse(UNSUPPORTED_PLAN_503, 503);
      }
      throw new Error(`Unexpected URL: ${href}`);
    },
  });

  try {
    // Non-retryable compatibility error MUST keep status = 'signed-in' with degraded + informative error
    const degradedStatus = await runtime.buildStatusResponse(true);
    assert.equal(degradedStatus.status, 'signed-in');
    assert.equal(degradedStatus.degraded, true);
    assert.equal(degradedStatus.error?.retryable, false);
    assert.match(degradedStatus.error?.message ?? '', /qwen-office-basic/);
    assert.match(degradedStatus.error?.message ?? '', /unsupported_for_compatibility_mapping/);

    // 401 MUST sign out
    mode = 'auth-401';
    const signedOutStatus = await runtime.buildStatusResponse(true);
    assert.equal(signedOutStatus.status, 'signed-out');
    assert.equal(signedOutStatus.error?.code, QwenErrorCode.API_UNAUTHORIZED);
  } finally {
    runtime.dispose();
  }
});

test('SiteRuntime.buildStatusResponse forwards usedPercentage when v2 fallback returns percentage only', async () => {
  const runtime = new SiteRuntime({
    siteId: 'intl',
    store: makeStore(makeCredential({ siteId: 'intl' })),
    rawConfig: {},
    fetchImpl: async (url) => {
      const href = String(url);
      if (href.includes('/algo/api/v2/model/list')) {
        return jsonResponse({ models: [] });
      }
      if (href.includes('/api/v1/adapter/user/account-context')) {
        return jsonResponse({ errorMessage: 'not supported' }, 404);
      }
      if (href.includes('/api/v1/adapter/user/wallets')) {
        return jsonResponse({ errorMessage: 'not supported' }, 404);
      }
      if (href.includes('/api/v2/quota/usage')) {
        return jsonResponse({ total_usage_percentage: 37.5 });
      }
      if (href.includes('/api/v2/user/plan')) {
        return jsonResponse({ plan_tier: 'pro', plan_tier_name: 'Pro', is_personal_version: true });
      }
      throw new Error(`Unexpected URL: ${href}`);
    },
  });

  try {
    const status = await runtime.buildStatusResponse(true);
    assert.equal(status.status, 'signed-in');
    assert.equal(status.degraded, true);
    assert.equal(status.tierName, 'Pro');
    assert.equal(status.usedPercentage, 37.5);
  } finally {
    runtime.dispose();
  }
});

test('VPC gateway retries bare /api/v1/adapter/user/account-context when ?include query fails', async () => {
  const vpcPayload = Buffer.from(
    JSON.stringify({ iss: 'https://tenant.vpc.qwenwork.cn', exp: 4102444800 }),
  ).toString('base64url');
  const vpcToken = `hdr.${vpcPayload}.sig`;
  const requestedUrls = [];

  const client = new GatewayClient({
    siteId: 'cn',
    store: makeStore(makeCredential({ token: vpcToken })),
    fetchImpl: async (url) => {
      const parsed = new URL(String(url));
      requestedUrls.push(`${parsed.pathname}${parsed.search}`);
      if (parsed.search !== '') {
        return jsonResponse({ errorMessage: 'unsupported include query' }, 400);
      }
      return jsonResponse({
        code: 'ok',
        data: {
          user: { id: 'vpc-u1', name: 'Enterprise User', is_biz: true },
          plan: { pid: 'qwen-office-enterprise', name: '企业专享版' },
          quota: { remaining: 9999 },
        },
      });
    },
  });

  try {
    const overview = await client.fetchAccountOverview();
    assert.equal(overview.degraded, false);
    assert.equal(overview.user?.name, 'Enterprise User');
    assert.equal(overview.quota.remaining, 9999);
    assert.deepEqual(requestedUrls, [
      '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing',
      '/api/v1/adapter/user/account-context',
    ]);
  } finally {
    client.dispose();
  }
});
