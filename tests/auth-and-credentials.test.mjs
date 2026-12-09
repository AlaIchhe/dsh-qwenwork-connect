import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  FileCredentialStore,
  QwenError,
  QwenErrorCode,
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
