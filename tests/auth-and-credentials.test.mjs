import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  FileCredentialStore,
  QwenError,
  QwenErrorCode,
  SiteRuntime,
  buildRefreshRequestBody,
  deriveIdentityScopeKey,
  exchangePersonalAccessToken,
  normalizeCredential,
  parseIdentitiesPayload,
  switchAuthIdentity,
} from '../dist/core/index.js';

function fakeJwt(payload) {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

test('FileCredentialStore rejects symlink and hardlink credential files', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qw-cred-test-'));
  try {
    const target = path.join(dir, 'real.json');
    const symlinkPath = path.join(dir, 'link.json');
    const hardlinkPath = path.join(dir, 'hard.json');

    const store = new FileCredentialStore({ pathForSite: () => target });
    const cred = normalizeCredential(
      {
        token: fakeJwt({ user_id: 'u1', exp: Math.floor(Date.now() / 1000) + 3600 }),
        refreshToken: 'rt-1',
        loginDeviceId: 'dev-1',
      },
      'cn',
    );
    await store.write('cn', cred);
    const loaded = await store.read('cn');
    assert.equal(loaded?.user.id, 'u1');

    // Symlink check
    await fs.symlink(target, symlinkPath);
    const symStore = new FileCredentialStore({ pathForSite: () => symlinkPath });
    await assert.rejects(
      () => symStore.read('cn'),
      (err) => err instanceof QwenError && err.code === QwenErrorCode.CREDENTIAL_UNSAFE_FILE,
    );

    // Hardlink check (nlink === 2)
    await fs.link(target, hardlinkPath);
    await assert.rejects(
      () => store.read('cn'),
      (err) => err instanceof QwenError && err.code === QwenErrorCode.CREDENTIAL_UNSAFE_FILE,
    );
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildRefreshRequestBody aligns with QwenWork 2.0.2 target/team_id/client_id/redirect_uri', () => {
  const bizCred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u1', biz_org_id: 'org-1', team_id: 'team-9' }),
      refreshToken: 'rt-biz',
      accountTarget: 'biz',
    },
    'cn',
  );
  const bizBody = buildRefreshRequestBody(bizCred, 'cn');
  assert.equal(bizBody.target, 'biz');
  assert.equal(bizBody.team_id, 'team-9');
  assert.equal(bizBody.refresh_token, 'rt-biz');
  assert.equal(bizBody.client_id, 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb');
  assert.equal(bizBody.redirect_uri, 'qwenwork-cn://');

  const legacyBizNoTeam = normalizeCredential(
    {
      schemaVersion: 2,
      token: fakeJwt({ user_id: 'u1', biz_org_id: 'org-1', is_biz: true }),
      refreshToken: 'rt-legacy',
      user: { id: 'u1', organizationId: 'org-1' },
    },
    'cn',
  );
  assert.equal(legacyBizNoTeam.accountTarget, 'biz');
  assert.equal(legacyBizNoTeam.user.teamId, null);
  const fallbackBody = buildRefreshRequestBody(legacyBizNoTeam, 'cn');
  assert.equal(fallbackBody.refresh_token, 'rt-legacy');
  assert.equal('target' in fallbackBody, false);
  assert.equal('team_id' in fallbackBody, false);
  assert.equal(fallbackBody.client_id, 'e883ade2-e6e3-4d6d-adf7-f92ceff5fdcb');
  assert.equal(fallbackBody.redirect_uri, 'qwenwork-cn://');

  const personalCred = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u2' }),
      refreshToken: 'rt-c',
      accountTarget: 'c',
    },
    'cn',
  );
  const personalBody = buildRefreshRequestBody(personalCred, 'cn');
  assert.equal(personalBody.target, 'c');
  assert.equal('team_id' in personalBody, false);

  const scope = deriveIdentityScopeKey(bizCred, 'https://gateway.qwenwork.cn');
  assert.equal(scope, 'v2:["https://gateway.qwenwork.cn","biz","u1","org-1"]');
});

test('exchangePersonalAccessToken calls /api/v1/jobToken/exchange and normalizes credential', async () => {
  const jwt = fakeJwt({
    user_id: 'pat-user',
    username: 'ci-bot',
    exp: Math.floor(Date.now() / 1000) + 7200,
  });

  const cred = await exchangePersonalAccessToken({
    siteId: 'cn',
    personalToken: 'pat-secret-value',
    machineId: 'machine-1',
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://gateway.qwenwork.cn/api/v1/jobToken/exchange');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.personal_token, 'pat-secret-value');
      return new Response(
        JSON.stringify({ token: jwt, refresh_token: 'rt-pat', expires_in: 7200 }),
        { status: 200 },
      );
    },
  });

  assert.equal(cred.loginMethod, 'pat');
  assert.equal(cred.user.id, 'pat-user');
  assert.equal(cred.refreshToken, 'rt-pat');
});

test('parseIdentitiesPayload and switchAuthIdentity handle multi-org switching', async () => {
  const current = normalizeCredential(
    {
      token: fakeJwt({ user_id: 'u1', biz_org_id: 'org-a', team_id: 'team-a' }),
      refreshToken: 'rt-1',
      accountTarget: 'biz',
    },
    'cn',
  );

  const list = parseIdentitiesPayload(
    {
      identities: [
        {
          user_id: 'u1',
          username: 'Alice',
          org_id: 'org-a',
          org_name: 'Org A',
          team_id: 'team-a',
          org_type: 'enterprise',
          status: 'active',
          has_active_plan: true,
        },
        {
          user_id: 'u2',
          username: 'Alice',
          org_id: null,
          team_id: null,
          org_type: 'personal',
          status: 'active',
          has_active_plan: true,
        },
      ],
    },
    current,
  );
  assert.equal(list.length, 2);
  assert.equal(list[0].current, true);
  assert.equal(list[1].target, 'c');

  const switchedToken = fakeJwt({ user_id: 'u2', username: 'Alice' });
  const next = await switchAuthIdentity({
    siteId: 'cn',
    endpoint: 'https://gateway.qwenwork.cn',
    credential: current,
    target: { target: 'c' },
    fetchImpl: async (url, init) => {
      assert.equal(url, 'https://gateway.qwenwork.cn/api/v1/adapter/auth/switch');
      assert.deepEqual(JSON.parse(String(init?.body)), { target: 'c' });
      return new Response(
        JSON.stringify({ code: 'ok', data: { access_token: switchedToken, expires_in: 3600 } }),
        { status: 200 },
      );
    },
  });
  assert.equal(next.accountTarget, 'c');
  assert.equal(next.user.organizationId, null);
  assert.equal(next.user.id, 'u2');
});

function createMemoryStore(initial) {
  let current = initial;
  return {
    get value() {
      return current;
    },
    async read() {
      return current;
    },
    async write(_siteId, cred) {
      current = cred;
    },
    async update(_siteId, mutate) {
      const next = await mutate(current);
      if (next !== undefined) current = next;
      return current;
    },
    async clear() {
      const had = current !== undefined;
      current = undefined;
      return had;
    },
  };
}

test('SiteRuntime resolves missing biz teamId via account-context before proactive refresh and persists it', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const oldToken = fakeJwt({
    user_id: 'u-biz',
    biz_org_id: 'org-123',
    is_biz: true,
    iat: nowSec - 6 * 86400,
    exp: nowSec + 12 * 3600, // inside 48h proactive window, still valid
  });
  const newToken = fakeJwt({
    user_id: 'u-biz',
    biz_org_id: 'org-123',
    is_biz: true,
    iat: nowSec,
    exp: nowSec + 7 * 86400,
  });

  const store = createMemoryStore(
    normalizeCredential(
      {
        schemaVersion: 2,
        token: oldToken,
        refreshToken: 'rt-old',
        expiresAt: new Date((nowSec + 12 * 3600) * 1000).toISOString(),
        user: { id: 'u-biz', organizationId: 'org-123' },
      },
      'cn',
    ),
  );

  const calls = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: () => ({}),
    requestTimeoutMs: 5_000,
    fetchImpl: async (input, init) => {
      const url = String(input);
      calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.includes('/api/v1/adapter/user/account-context')) {
        return new Response(
          JSON.stringify({
            code: 'ok',
            data: {
              user: {
                id: 'u-biz',
                is_biz: true,
                organization: { id: 'org-123', team_id: 'team-resolved-77' },
              },
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes('/api/v1/deviceToken/refresh')) {
        const body = JSON.parse(String(init?.body));
        assert.equal(body.target, 'biz');
        assert.equal(body.team_id, 'team-resolved-77');
        assert.equal(body.refresh_token, 'rt-old');
        return new Response(
          JSON.stringify({
            device_token: newToken,
            refresh_token: 'rt-new',
            expires_in: 7 * 86400,
          }),
          { status: 200 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  try {
    const refreshed = await runtime.getValidCredential({ now: nowSec * 1000 });
    assert.equal(refreshed.token, newToken);
    assert.equal(refreshed.refreshToken, 'rt-new');
    assert.equal(refreshed.user.teamId, 'team-resolved-77');
    assert.equal(store.value?.user.teamId, 'team-resolved-77');
    assert.equal(calls.length, 2);
  } finally {
    runtime.dispose();
  }
});

test('SiteRuntime falls back to still-valid token with cooldown on proactive refresh rejection, but throws when near expiry', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const validToken = fakeJwt({
    user_id: 'u-1',
    biz_org_id: 'org-1',
    is_biz: true,
    iat: nowSec - 6 * 86400,
    exp: nowSec + 12 * 3600,
  });

  const store = createMemoryStore(
    normalizeCredential(
      {
        token: validToken,
        refreshToken: 'rt-bad',
        expiresAt: new Date((nowSec + 12 * 3600) * 1000).toISOString(),
        user: { id: 'u-1', organizationId: 'org-1', teamId: 'team-1' },
      },
      'cn',
    ),
  );

  let refreshAttempts = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store,
    rawConfig: () => ({}),
    requestTimeoutMs: 5_000,
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes('/api/v1/deviceToken/refresh')) {
        refreshAttempts += 1;
        return new Response(
          JSON.stringify({ errorCode: 'INVALID_REFRESH_REQUEST', errorMessage: 'bad request' }),
          { status: 400 },
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  try {
    const cred1 = await runtime.getValidCredential({ now: nowSec * 1000 });
    assert.equal(cred1.token, validToken);
    assert.equal(refreshAttempts, 1);

    // Within cooldown window, should reuse current token without hitting refresh endpoint again
    const cred2 = await runtime.getValidCredential({ now: (nowSec + 10) * 1000 });
    assert.equal(cred2.token, validToken);
    assert.equal(refreshAttempts, 1);

    // Near actual expiry (within 60s), must fail with REFRESH_REJECTED
    await assert.rejects(
      () => runtime.getValidCredential({ now: (nowSec + 12 * 3600 - 30) * 1000 }),
      (err) => err instanceof QwenError && err.code === QwenErrorCode.REFRESH_REJECTED,
    );
    assert.equal(refreshAttempts, 2);
  } finally {
    runtime.dispose();
  }
});

test('SiteRuntime resolves globalThis.fetch per request, so a wrapper installed after construction still applies', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const token = fakeJwt({ user_id: 'u-1', iat: nowSec - 60, exp: nowSec + 12 * 3600 });
  const store = createMemoryStore(
    normalizeCredential({ token, refreshToken: 'rt-1', loginDeviceId: 'dev-1' }, 'cn'),
  );
  const seen = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    seen.push('construction-time');
    return new Response('{}', { status: 500 });
  };

  let runtime;
  try {
    runtime = new SiteRuntime({
      siteId: 'cn',
      store,
      rawConfig: () => ({}),
      requestTimeoutMs: 5_000,
    });
    // Hosts may install their fetch wrapper after the plugin runtime already exists.
    globalThis.fetch = async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.includes('/api/desktop/chat-modes')) {
        return new Response(JSON.stringify({ schema_version: 2, catalog: [] }), { status: 200 });
      }
      return new Response(JSON.stringify({ errorCode: 'UNEXPECTED' }), { status: 404 });
    };

    await runtime.refreshCatalog(true);

    assert.ok(
      seen.some((entry) => entry.includes('/api/desktop/chat-modes')),
      'expected the post-construction fetch wrapper to serve the catalog request',
    );
    assert.ok(
      !seen.includes('construction-time'),
      'expected no request to bypass the current globalThis.fetch',
    );
  } finally {
    globalThis.fetch = originalFetch;
    runtime?.dispose();
  }
});
