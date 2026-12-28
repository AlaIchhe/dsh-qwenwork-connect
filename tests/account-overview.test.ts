import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchAccountOverview,
  parseAccountContextPayload,
  parseAccountIdentityPayload,
  parseWalletsPayload,
  QwenError,
  QwenErrorCode,
} from 'dsh-qwenwork-connect/core';

test('legacy organization fields infer identity without changing plan or wallet defaults', () => {
  const context = { data: { user: { biz: { orgId: 'org', teamId: 'team' } } } };
  assert.deepEqual(parseAccountIdentityPayload(context), {
    isBiz: true,
    organizationId: 'org',
    teamId: 'team',
  });
  const empty = parseAccountContextPayload(context, parseWalletsPayload({}));
  assert.equal(empty.user.isBiz, false);
  assert.equal(empty.user.organizationId, 'org');
  assert.equal(empty.user.teamId, 'team');
  assert.equal(empty.plan.isPersonalVersion, true);
  assert.equal(empty.quota.remaining, null);
  const zero = parseWalletsPayload({ daily_credits: { totalBalance: 0 } });
  assert.equal(parseAccountContextPayload(context, zero).quota.remaining, 0);
});

test('enterprise uses dedicated usage, not context or personal wallets', async () => {
  const seenPaths: string[] = [];
  const overview = await fetchAccountOverview({
    siteId: 'cn',
    endpoint: 'https://gateway.qwenwork.cn',
    token: 't1-token',
    fetchImpl: async (url) => {
      const parsed = new URL(String(url));
      seenPaths.push(parsed.pathname);
      if (parsed.pathname === '/api/v1/adapter/user/account-context') {
        return new Response(
          JSON.stringify({
            code: 'ok',
            data: {
              user: {
                id: 'u1',
                name: 'Tester',
                username: 'tester',
                email: 't@example.com',
                is_biz: true,
                organization: { id: 'org1', team_id: 'team1', name: 'HDU' },
              },
              plan: {
                pid: 'qwen-office-enterprise',
                name: '企业基础版',
                is_personal_version: false,
                next_due_date: '2027-10-28T14:32:44Z',
              },
              quota: { total: 99, used: 99, remaining: 0 },
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/api/v2/quota/usage') {
        return Response.json({
          code: 'ok',
          data: {
            user_id: 'u1',
            user_quota: { total: 2000, used: 500, remaining: 1500, percentage: 0.25 },
            org: { remaining: 50 },
            add_on_quota: { remaining: 20 },
            org_resource_package: { remaining: 100 },
            is_quota_exceeded: false,
          },
        });
      }
      if (parsed.pathname === '/api/v1/adapter/biz/settings/enterprise/quota') {
        return new Response(
          JSON.stringify({
            next_used_reset_at: '2026-12-27T16:00:00Z',
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected path: ${parsed.pathname}`);
    },
  });

  assert.deepEqual(seenPaths.sort(), [
    '/api/v1/adapter/biz/settings/enterprise/quota',
    '/api/v1/adapter/user/account-context',
    '/api/v2/quota/usage',
  ]);
  assert.equal(overview.user.organizationName, 'HDU');
  assert.equal(overview.plan.isPersonalVersion, false);
  assert.equal(overview.quota.remaining, 1500);
  assert.equal(overview.quota.usedPercentage, 25);
  assert.equal(overview.quota.nextResetAt, '2026-12-27T16:00:00Z');
  assert.deepEqual(overview.wallets, parseWalletsPayload({}));
  assert.deepEqual(overview.enterpriseQuota, {
    organizationStatus: 'limited',
    organizationRemaining: 50,
    addOnRemaining: 20,
    sharedRemaining: 100,
    exceeded: false,
  });
});

test('optional wallet and reset failures do not mask usage; enterprise identities must match', async () => {
  const read = (biz: boolean, usage: unknown) =>
    fetchAccountOverview({
      siteId: 'cn',
      endpoint: 'https://gateway.qwenwork.cn',
      token: 'test',
      fetchImpl: async (url) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith('/account-context'))
          return Response.json({ user: { id: 'u', is_biz: biz }, quota: { remaining: 123 } });
        if (path.endsWith('/quota/usage')) return Response.json(usage);
        return new Response(null, { status: 503 });
      },
    });
  assert.equal((await read(false, null)).quota.remaining, 123);
  const empty = await read(true, { user_id: 'u', user_quota: null, org: { remaining: 0 } });
  assert.equal(empty.enterpriseQuota?.organizationStatus, 'exhausted');
  assert.equal(empty.quota.remaining, null);
  assert.equal(empty.quota.nextResetAt, null);
  for (const percentage of [0.25, 25]) {
    const result = await read(true, { user_id: 'u', user_quota: { remaining: 50, percentage } });
    assert.equal(result.quota.usedPercentage, 25);
    assert.equal(result.quota.remaining, 50);
  }
  await assert.rejects(read(true, { user_id: 'other', user_quota: { remaining: 100 } }), {
    code: 'SCHEMA_INVALID',
  });
  await assert.rejects(read(true, { user_id: 'u' }), { code: 'SCHEMA_INVALID' });
});

test('fetchAccountOverview does not query usage before identifying the account', async () => {
  const seenPaths: string[] = [];
  await assert.rejects(
    () =>
      fetchAccountOverview({
        siteId: 'cn',
        endpoint: 'https://gateway.qwenwork.cn',
        token: 't1-token',
        fetchImpl: async (url) => {
          const parsed = new URL(String(url));
          seenPaths.push(parsed.pathname);
          return new Response('{"error":"service_unavailable"}', { status: 503 });
        },
      }),
    (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.API_ERROR,
  );
  assert.equal(
    seenPaths.some((p) => p.startsWith('/api/v2/')),
    false,
  );
});
