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

test('fetchAccountOverview fetches account-context, wallets, and enterprise reset timestamp', async () => {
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
              quota: { total: 2000, used: 500, remaining: 1500 },
            },
          }),
          { status: 200 },
        );
      }
      if (parsed.pathname === '/api/v1/adapter/user/wallets') {
        return new Response(
          JSON.stringify({
            code: 'ok',
            data: {
              daily_credits: { total_balance: 50 },
              monthly_credits: { total_balance: 400 },
              longterm_credits: { total_balance: 1050 },
            },
          }),
          { status: 200 },
        );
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
    '/api/v1/adapter/user/wallets',
  ]);
  assert.equal(overview.user.organizationName, 'HDU');
  assert.equal(overview.plan.isPersonalVersion, false);
  assert.equal(overview.quota.remaining, 1500);
  assert.equal(overview.quota.usedPercentage, 25);
  assert.equal(overview.quota.nextResetAt, '2026-12-27T16:00:00Z');
  assert.deepEqual(overview.wallets, {
    dailyBalance: 50,
    monthlyBalance: 400,
    longtermBalance: 1050,
  });
});

test('fetchAccountOverview does NOT call legacy /api/v2/ endpoints on failure', async () => {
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
