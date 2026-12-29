import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildRefreshRequestBody,
  createPkce,
  deriveIdentityScopeKey,
  exchangePersonalAccessToken,
  FileCredentialStore,
  normalizeCredential,
  parseIdentitiesPayload,
  pollDeviceToken,
  QwenError,
  QwenErrorCode,
  SiteRuntime,
  switchAuthIdentity,
} from 'dsh-qwenwork-connect/core';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

test('FileCredentialStore reports a failed mutation once and resumes queued updates', async (t) => {
  const store = new FileCredentialStore({ pathForSite: () => 'memory-only' });
  t.mock.method(store, 'read', async () => undefined);
  const order: string[] = [];
  const failed = store.update('cn', async () => {
    order.push('first');
    throw new Error('mutation failed');
  });
  const next = store.update('cn', async () => {
    order.push('second');
    return undefined;
  });
  await assert.rejects(failed, /mutation failed/);
  assert.equal(await next, undefined);
  assert.deepEqual(order, ['first', 'second']);
  await new Promise((resolve) => setImmediate(resolve));
});

test('FileCredentialStore reads credentials through symlink or hardlink paths', async () => {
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
    assert.equal((await store.read('cn'))?.user.id, 'u1');

    await fs.symlink(target, symlinkPath);
    await fs.link(target, hardlinkPath);
    const symStore = new FileCredentialStore({ pathForSite: () => symlinkPath });
    const hardStore = new FileCredentialStore({ pathForSite: () => hardlinkPath });
    assert.equal((await symStore.read('cn'))?.user.id, 'u1');
    assert.equal((await hardStore.read('cn'))?.user.id, 'u1');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('buildRefreshRequestBody aligns with QwenWork target/team_id/client_id/redirect_uri', () => {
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
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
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

test('personal identity is independent of organization membership and appears only once', () => {
  const current = normalizeCredential({ token: 'fixture', accountTarget: 'c' }, 'cn');
  const personal = { user_id: 'personal-1' };
  for (const identities of [[], [personal]]) {
    const [item, ...rest] = parseIdentitiesPayload({ c_site_user: personal, identities }, current);
    assert.equal(rest.length, 0);
    assert.equal(item?.userId, 'personal-1');
    assert.equal(item?.target, 'c');
    assert.equal(item?.current, true);
    assert.equal(item?.orgId, null);
    assert.equal(item?.teamId, null);
  }
  assert.deepEqual(parseIdentitiesPayload({ c_site_user: null, identities: [] }, current), []);
  assert.equal(parseIdentitiesPayload({ identities: [personal] }, current)[0]?.target, 'c');
  assert.throws(() => parseIdentitiesPayload({ c_site_user: personal }, current), {
    code: QwenErrorCode.SCHEMA_INVALID,
  });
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

  const directory = {
    code: 'ok',
    data: {
      c_site_user: { user_id: 'u2' },
      identities: [{ org_id: 'org-a', team_id: 'team-a', status: 'active' }],
    },
  };
  const list = parseIdentitiesPayload(directory, current);
  assert.equal(list.length, 2);
  assert.equal(list[0]?.target, 'c');
  assert.equal(list[0]?.status, 'active');
  assert.equal(list[0]?.current, false);
  assert.equal(list[1]?.target, 'biz');
  assert.equal(list[1]?.current, true);

  const switchedToken = fakeJwt({ user_id: 'u2', username: 'Alice' });
  const next = await switchAuthIdentity({
    siteId: 'cn',
    endpoint: 'https://gateway.qwenwork.cn',
    credential: current,
    target: { target: list[0]!.target },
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
  assert.deepEqual(
    parseIdentitiesPayload(directory, next).map((item) => item.current),
    [true, false],
  );
});

test('SiteRuntime resolves missing biz teamId via account-context before proactive refresh and persists it', async () => {
  const nowSec = Math.floor(Date.now() / 1000);
  const oldToken = fakeJwt({
    user_id: 'u-biz',
    biz_org_id: 'org-123',
    is_biz: true,
    iat: nowSec - 6 * 86400,
    exp: nowSec + 12 * 3600,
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

  const calls: Array<{ url: string; body: unknown }> = [];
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
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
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

    const cred2 = await runtime.getValidCredential({ now: (nowSec + 10) * 1000 });
    assert.equal(cred2.token, validToken);
    assert.equal(refreshAttempts, 1);

    await assert.rejects(
      () => runtime.getValidCredential({ now: (nowSec + 12 * 3600 - 30) * 1000 }),
      (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.REFRESH_REJECTED,
    );
    assert.equal(refreshAttempts, 2);
  } finally {
    runtime.dispose();
  }
});

test('pollDeviceToken sends QwenWork client headers, retries transient 503 up to 3 times, and stops on terminal flow state', async () => {
  const pkce = createPkce();
  let attempts = 0;
  const seenVersions: Array<string | null> = [];
  const seenRequestIds: Array<string | null> = [];

  const payload = await pollDeviceToken({
    siteId: 'intl',
    nonce: 'nonce-1',
    verifier: pkce.verifier,
    intervalMs: 1,
    timeoutMs: 5_000,
    fetchImpl: async (_url, init) => {
      attempts += 1;
      const headers = new Headers(init?.headers);
      seenVersions.push(headers.get('x-qwenwork-version'));
      seenRequestIds.push(headers.get('x-request-id'));
      if (attempts <= 3) return new Response('gateway busy', { status: 503 });
      return Response.json({
        token: 'ok-token',
        nonce: 'nonce-1',
        code_challenge: pkce.challenge,
        code_challenge_method: 'S256',
      });
    },
  });
  assert.equal(payload.token, 'ok-token');
  assert.equal(attempts, 4);
  assert.ok(seenVersions.every((v) => v === '2.1.0'));
  assert.ok(seenRequestIds.every((id) => typeof id === 'string' && id.length > 0));

  await assert.rejects(
    () =>
      pollDeviceToken({
        siteId: 'cn',
        nonce: 'nonce-2',
        verifier: pkce.verifier,
        intervalMs: 1,
        timeoutMs: 5_000,
        fetchImpl: async () =>
          new Response('denied', {
            status: 403,
            headers: {
              'x-device-flow-state': 'failed',
              'x-device-flow-failure-reason': 'user_denied',
            },
          }),
      }),
    (err: unknown) =>
      err instanceof QwenError &&
      err.retryable === false &&
      err.message.includes('failed') &&
      err.message.includes('user_denied'),
  );
});
