import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '@deepseek-ai/dsh-session';
import type { PeerScope } from '@deepseek-ai/dsh-typert-protocol';
import { attributeTurn, readTurnBilling, SiteRuntime } from 'dsh-qwenwork-connect';
import {
  type BillingLedger,
  deterministicTurnRequestId,
  fetchBillingLedger,
  normalizeCredential,
  normalizeDesktopSessionUuid,
  siteOf,
} from 'dsh-qwenwork-connect/core';
import { checkTurnCredit } from '../scripts/check-turn-credit.ts';
import type { HostContext } from '../src/host/dsh-services.ts';
import { installSessionTitleSync } from '../src/host/session-title-sync.ts';
import { createMemoryStore, fakeJwt } from './helpers/fixtures.ts';

const T0 = Date.parse('2026-12-20T14:40:00.000+08:00');
const min = (n: number) => n * 60_000;

test('historical credit diagnostic only reads the requested CN identity and redacts results', async () => {
  const session = '11111111-2222-4333-8444-555555555555';
  const turn = '22222222-2222-4333-8444-555555555555';
  const env = {
    QWENWORK_BILLING_SESSION: session,
    QWENWORK_BILLING_TURN: turn,
    QWENWORK_BILLING_TOKEN: 'test-only',
  };
  let calls = 0;
  const run = async (
    status: number,
    amount: unknown,
    expected: string,
    id = turn,
    mode = 'standard',
  ) => {
    const before = calls;
    const result = await checkTurnCredit(
      { ...env, QWENWORK_BILLING_MODE: mode },
      async (url, init) => {
        calls++;
        assert.equal(
          String(url),
          `https://qwenwork.cn/user/billings/sessions/${session}/turns/${turn}/details`,
        );
        assert.equal(init?.method, 'GET');
        assert.equal(init?.redirect, 'error');
        const headers = new Headers(init?.headers);
        assert.equal(headers.get('authorization'), 'Bearer test-only');
        assert.equal(headers.get('x-qwenwork-app-mode'), mode);
        assert.equal(headers.has('x-mule-language'), false);
        assert.equal(headers.has('x-client-source'), false);
        return Response.json(
          { code: 'ok', data: { session_id: session, turn_id: id, transaction_amount: amount } },
          { status },
        );
      },
    );
    assert.equal(calls, before + 1);
    assert.deepEqual(result, { mode, status, state: expected });
  };
  await run(200, '-0.0025', 'ready');
  await run(200, 0, 'pending', turn, 'general');
  await run(200, '-2', 'identity-mismatch', session);
  await run(200, '1e5', 'invalid-amount');
  await run(403, null, 'denied');
  await run(404, null, 'pending');
  await run(429, null, 'unavailable');
  assert.deepEqual(
    await checkTurnCredit({}, async () => {
      throw Error('unexpected fetch');
    }),
    { state: 'invalid-input' },
  );
});

function credFor(siteId: 'cn' | 'intl') {
  return normalizeCredential(
    {
      token: fakeJwt({ user_id: `u-${siteId}`, exp: Math.floor(Date.now() / 1000) + 7200 }),
      refreshToken: `rt-${siteId}`,
      loginDeviceId: `dev-${siteId}`,
    },
    siteId,
  );
}

function ledgerResponse(
  items: unknown[],
  opts: { sessionAmount?: number; hasMore?: boolean; nextCursor?: string } = {},
) {
  return new Response(
    JSON.stringify({
      code: 'ok',
      data: {
        items,
        session_amount: opts.sessionAmount ?? 0,
        has_more: opts.hasMore ?? false,
        next_cursor: opts.nextCursor ?? '',
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function turnCreditResponse(
  sessionId: string,
  turnId: string,
  amount: string | number,
  transactions = 0,
) {
  return Response.json({
    code: 'ok',
    data: {
      session_id: sessionId,
      turn_id: turnId,
      transaction_amount: amount,
      ...(transactions > 0
        ? {
            details: [{ transaction_count: transactions }],
            details_pagination: {
              transaction_count: transactions,
              total_transactions: transactions,
              has_more: false,
            },
          }
        : {}),
    },
  });
}

test('fetchBillingLedger paginates, deduplicates, respects olderThanMs, and avoids false truncation', async () => {
  const urls: string[] = [];
  const headersSeen: Record<string, string>[] = [];
  const pages = [
    ledgerResponse(
      [
        {
          turn_id: 'r2',
          turn_time: new Date(T0 + min(2)).toISOString(),
          amount: -0.5,
          details: [{ transaction_count: 2 }],
        },
        {
          turn_id: 'r1',
          turn_time: new Date(T0).toISOString(),
          amount: -0.3,
          details: [{ transaction_count: 1 }],
        },
      ],
      { sessionAmount: -0.8, hasMore: true, nextCursor: 'c2' },
    ),
    ledgerResponse(
      [
        {
          turn_id: 'r1',
          turn_time: new Date(T0).toISOString(),
          amount: -0.3,
          details: [{ transaction_count: 1 }],
        },
        {
          turn_id: 'r0',
          turn_time: new Date(T0 - min(1)).toISOString(),
          amount: -0.1,
          details: [],
        },
      ],
      { sessionAmount: -0.9, hasMore: false },
    ),
  ];

  const result = await fetchBillingLedger(
    {
      origin: siteOf('intl').billing,
      site: siteOf('intl'),
      token: 'tok',
      fetchImpl: async (url, init) => {
        urls.push(String(url));
        headersSeen.push((init?.headers ?? {}) as Record<string, string>);
        return pages[urls.length - 1] ?? ledgerResponse([]);
      },
    },
    'session-uuid-1',
    { maxPages: 2, pageDelayMs: 0 },
  );

  assert.equal(urls.length, 2);
  assert.ok(urls[0]?.startsWith('https://qwenwork.ai/user/billings/sessions/session-uuid-1?'));
  assert.match(urls[1] ?? '', /cursor=c2/);
  assert.equal(headersSeen[0]?.['x-mule-language'], 'en-US');
  assert.equal(headersSeen[0]?.['User-Agent'], 'qoderwork/2.1.0');
  assert.equal(headersSeen[0]?.['X-QwenWork-Platform'], 'win32');
  assert.equal(headersSeen[0]?.['X-QwenWork-Arch'], 'x64');
  assert.equal('x-client-source' in (headersSeen[0] ?? {}), false);
  // Reached maxPages with has_more=false -> complete, NOT truncated.
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.rows.map((row) => [row.turnId, row.transactions]),
    [
      ['r2', 2],
      ['r1', 1],
      ['r0', 1],
    ],
  );

  // Vendor rows are oldest-first: olderThanMs must NOT stop page 1 before the
  // requested newer turn on page 2 is reached.
  const ascending = [
    ledgerResponse(
      [
        {
          turn_id: 'old',
          turn_time: new Date(T0).toISOString(),
          amount: -0.1,
          details: [{ transaction_count: 1 }],
        },
      ],
      { sessionAmount: -1, hasMore: true, nextCursor: 'next' },
    ),
    ledgerResponse(
      [
        {
          turn_id: 'new',
          turn_time: new Date(T0 + min(30)).toISOString(),
          amount: -0.9,
          details: [{ transaction_count: 9 }],
        },
      ],
      { sessionAmount: -1, hasMore: false },
    ),
  ];
  let ascendingPages = 0;
  const combined = await fetchBillingLedger(
    {
      origin: siteOf('cn').billing,
      site: siteOf('cn'),
      token: 'tok',
      fetchImpl: async (_url, init) => {
        assert.equal(((init?.headers ?? {}) as Record<string, string>)['x-mule-language'], 'zh-CN');
        return ascending[ascendingPages++] ?? ledgerResponse([]);
      },
    },
    'session-uuid-ascending',
    { olderThanMs: T0 + min(29), pageDelayMs: 0 },
  );
  assert.equal(ascendingPages, 2);
  assert.equal(combined.truncated, false);
  assert.deepEqual(
    combined.rows.map((row) => row.turnId),
    ['new', 'old'],
  );

  // Hitting maxPages while the server still reports more marks the read truncated.
  const capped = await fetchBillingLedger(
    {
      origin: siteOf('cn').billing,
      site: siteOf('cn'),
      token: 'tok',
      fetchImpl: async () =>
        ledgerResponse(
          [
            {
              turn_id: 'r1',
              turn_time: new Date(T0).toISOString(),
              amount: -0.3,
              details: [{ transaction_count: 1 }],
            },
          ],
          { hasMore: true, nextCursor: 'more' },
        ),
    },
    'session-uuid-cn',
    { maxPages: 1, pageDelayMs: 0 },
  );
  assert.equal(capped.truncated, true);
});

test('fetchBillingLedger uses details_pagination.total_transactions when details are capped', async () => {
  const rows = await fetchBillingLedger(
    {
      origin: siteOf('cn').billing,
      site: siteOf('cn'),
      token: 'tok',
      fetchImpl: async () =>
        ledgerResponse([
          {
            turn_id: 'capped-snake',
            turn_time: new Date(T0).toISOString(),
            amount: -13.5,
            details: [{ transaction_count: 200 }],
            details_pagination: {
              transaction_count: 200,
              total_transactions: 224,
              has_more: true,
            },
          },
          {
            turn_id: 'capped-camel',
            turn_time: new Date(T0 - min(1)).toISOString(),
            amount: -19.2,
            details: [{ transaction_count: 200 }],
            detailsPagination: { transactionCount: 200, totalTransactions: 316, hasMore: true },
          },
          {
            turn_id: 'summed-fallback',
            turn_time: new Date(T0 - min(2)).toISOString(),
            amount: -0.5,
            details: [{ transaction_count: 13 }],
          },
        ]),
    },
    'session-uuid-1',
    { maxPages: 1, pageDelayMs: 0 },
  );

  assert.deepEqual(
    rows.rows.map((row) => [row.turnId, row.transactions]),
    [
      ['capped-snake', 224],
      ['capped-camel', 316],
      ['summed-fallback', 13],
    ],
  );
});

test('attributeTurn clamps trailing slack, folds subtasks, supports free turns and honest fallbacks', () => {
  const row = (turnId: string, at: number, amount: number, transactions = 1) => ({
    turnId,
    turnTime: new Date(at).toISOString(),
    epochMs: at,
    amount,
    transactions,
  });
  const self: BillingLedger = {
    billingSessionId: 'root',
    sessionAmount: -10,
    pages: 1,
    truncated: false,
    rows: [row('a', T0 + 10_000, -4, 3), row('b', T0 + 40_000, -6, 2)],
  };
  const subtask: BillingLedger = {
    billingSessionId: 'sub',
    sessionAmount: -1.5,
    pages: 1,
    truncated: false,
    rows: [row('s1', T0 + 15_000, -1.5, 4)],
  };

  // Turn 1 ends at T0+20s and turn 2 starts at T0+35s; row `b` at T0+40s must NOT leak into turn 1.
  const turn1 = attributeTurn({
    turn: 1,
    spans: [
      { turn: 1, startedAt: T0, endedAt: T0 + 20_000 },
      { turn: 2, startedAt: T0 + 35_000, endedAt: T0 + 50_000 },
    ],
    self,
    subtasks: [subtask],
    mergeMode: 'turn',
    now: T0 + min(10),
  });
  assert.equal(turn1.match, 'span');
  assert.equal(turn1.credits, 5.5);
  assert.equal(turn1.transactions, 7);
  assert.equal(turn1.sessionCredits, 11.5);
  assert.equal(turn1.sessionRows, 3);
  assert.equal(turn1.settling, false);

  // Free (flash) turn inside a known span reports 0 rather than missing.
  const freeTurn = attributeTurn({
    turn: 3,
    spans: [{ turn: 3, startedAt: T0 + min(2), endedAt: T0 + min(2) + 5_000 }],
    self: { billingSessionId: 'root', sessionAmount: 0, pages: 1, truncated: false, rows: [] },
    mergeMode: 'turn',
    now: T0 + min(3),
  });
  assert.equal(freeTurn.match, 'span');
  assert.equal(freeTurn.credits, 0);
  assert.equal(freeTurn.transactions, 0);

  // No spans: 1:1 complete turn-mode ledger aligns by order; truncated or mismatched reports none.
  const byOrder = attributeTurn({
    turn: 2,
    spans: [],
    self,
    mergeMode: 'turn',
    turnCount: 2,
  });
  assert.equal(byOrder.match, 'index');
  assert.equal(byOrder.credits, 6);

  const mismatched = attributeTurn({
    turn: 2,
    spans: [],
    self,
    mergeMode: 'turn',
    turnCount: 3,
  });
  assert.equal(mismatched.match, 'none');
  assert.equal(mismatched.sessionCredits, 10);
  assert.equal(mismatched.sessionRows, 2);

  // Mixed-provider session: align strictly within QwenWork turns (`siteTurns`), never total turn count.
  const mixedAligned = attributeTurn({
    turn: 3,
    spans: [],
    self,
    mergeMode: 'turn',
    turnCount: 3,
    siteTurns: [2, 3],
  });
  assert.equal(mixedAligned.match, 'index');
  assert.equal(mixedAligned.credits, 6);

  const nonQwInMixed = attributeTurn({
    turn: 1,
    spans: [],
    self,
    mergeMode: 'turn',
    turnCount: 3,
    siteTurns: [2, 3],
  });
  assert.equal(nonQwInMixed.match, 'none');
});

test('a complete native turn beats partial failures, and an empty site cannot mask known charges', async () => {
  const sessionId = 'cross-site-coverage';
  const subtask = '11111111-2222-4333-8444-555555555555';
  const vendorRoot = normalizeDesktopSessionUuid(sessionId)!;
  const vendorSub = normalizeDesktopSessionUuid(subtask)!;
  let empty = false;
  const runtimeFor = (siteId: 'cn' | 'intl') =>
    new SiteRuntime({
      siteId,
      store: createMemoryStore(credFor(siteId)),
      rawConfig: {},
      fetchImpl: async (url) => {
        const target = String(url);
        const rootTurn = deterministicTurnRequestId(siteId, sessionId, sessionId, 1)!;
        const subtaskTurn = deterministicTurnRequestId(siteId, subtask, sessionId, 1)!;
        if (target.includes(`/sessions/${vendorSub}/turns/${subtaskTurn}/details`)) {
          return new Response(null, { status: siteId === 'cn' ? 503 : 404 });
        }
        if (target.includes(`/sessions/${vendorRoot}/turns/${rootTurn}/details`)) {
          if (siteId === 'intl' && empty) return new Response(null, { status: 404 });
          return turnCreditResponse(vendorRoot, rootTurn, siteId === 'cn' ? '-1' : '-2', 1);
        }
        return new Response(null, { status: 404 });
      },
    });
  const cn = runtimeFor('cn');
  const intl = runtimeFor('intl');
  const read = () =>
    readTurnBilling(
      {
        runtimes: new Map([
          ['cn', cn],
          ['intl', intl],
        ]),
        billingIds: () => ({ root: sessionId, subtasks: [subtask] }),
        turnHistory: async () => ({
          turnCount: 1,
          spans: [{ turn: 1, startedAt: T0, endedAt: T0 + 10000 }],
        }),
      },
      { sessionId, turn: 1, force: true },
    );
  try {
    const complete = await read();
    assert.equal(complete.siteId, 'intl');
    assert.equal(complete.match, 'exact');
    assert.equal(complete.credits, 2);
    assert.equal(complete.sessionTotalAvailable, false);
    assert.equal(complete.incomplete, undefined);
    empty = true;
    const partial = await read();
    assert.equal(partial.siteId, 'cn');
    assert.equal(partial.match, 'exact');
    assert.equal(partial.credits, 1);
    assert.equal(partial.incomplete, true);
    assert.equal(partial.error?.code, 'LEDGER_UNAVAILABLE');
  } finally {
    cn.dispose();
    intl.dispose();
  }
});

test('child turn 1 is charged once to parent turn 6, never parent turn 1', async () => {
  const parent = {
    id: 'parent',
    header: { origin: 'root' },
    inheritedEventCount: 0,
    readEvents: async () => [{ type: 'turn/start', data: { turn: 6 } }],
  };
  const child = {
    id: 'child',
    header: { origin: 'subagent', parentSession: 'parent' },
    inheritedEventCount: 0,
    readEvents: async () => [{ type: 'subagent/descriptor', data: { label: 'research' } }],
  };
  const ctx = {
    get: (name: string) =>
      name === 'sessions' ? { get: (id: string) => (id === 'parent' ? parent : child) } : undefined,
    on: () => () => undefined,
  } as unknown as HostContext;
  let childUrl = '';
  const urls: string[] = [];
  const runtime = new SiteRuntime({
    siteId: 'cn',
    rawConfig: {},
    store: createMemoryStore(credFor('cn')),
    fetchImpl: async (url) => {
      urls.push(String(url));
      const [, session, turn] = String(url).match(/sessions\/([^/]+)\/turns\/([^/]+)/)!;
      return turnCreditResponse(session!, turn!, String(url) === childUrl ? '-3' : '-1', 1);
    },
  });
  const runtimes = new Map([['cn' as const, runtime]]);
  const sync = installSessionTitleSync(ctx, { runtimes });
  try {
    await sync.remember('cn', 'parent');
    const billingId = await sync.remember('cn', 'child', undefined, undefined, undefined, 1);
    await sync.remember('cn', 'child', undefined, undefined, undefined, 1);
    childUrl = `${siteOf('cn').billing}/user/billings/sessions/${normalizeDesktopSessionUuid(billingId)}/turns/${deterministicTurnRequestId('cn', billingId, 'child', 1)}/details`;
    const read = (turn: number) =>
      readTurnBilling(
        {
          runtimes,
          billingIds: sync.billingIds,
          turnHistory: async () => ({ spans: [], turnCount: 6 }),
        },
        { sessionId: 'parent', turn },
      );
    assert.equal((await read(1)).credits, 1);
    assert.equal(urls.length, 1);
    const result = await read(6);
    assert.equal(result.credits, 4);
    assert.equal(result.subtaskCount, 1);
    assert.equal(urls.filter((url) => url === childUrl).length, 1);
  } finally {
    sync.dispose();
    runtime.dispose();
  }
});

test('a recent native 404 keeps polling until settlement, but an old missing turn stops', async () => {
  const sessionId = 'recent-turn';
  let ready = false;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    rawConfig: {},
    store: createMemoryStore(credFor('cn')),
    fetchImpl: async () =>
      ready
        ? turnCreditResponse(
            normalizeDesktopSessionUuid(sessionId)!,
            deterministicTurnRequestId('cn', sessionId, sessionId, 1)!,
            '-2',
            1,
          )
        : new Response(null, { status: 404 }),
  });
  const read = (age: number, owned = false) =>
    readTurnBilling(
      {
        runtimes: new Map([['cn', runtime]]),
        billingIds: () => ({ root: sessionId, subtasks: [] }),
        turnHistory: async () => ({
          turnCount: 1,
          ...(owned ? { turnSites: new Map([[1, ['cn' as const]]]) } : {}),
          spans: [{ turn: 1, startedAt: Date.now() - age - 1000, endedAt: Date.now() - age }],
        }),
      },
      { sessionId, turn: 1, force: true },
    );
  try {
    assert.equal((await read(200000)).error?.code, 'NOT_BILLED');
    const expired = await read(200000, true);
    assert.equal(expired.error, undefined);
    assert.equal(expired.settling, false);
    assert.equal(expired.unconfirmed, true);
    const pending = await read(1000);
    assert.equal(pending.error, undefined);
    assert.equal(pending.settling, true);
    assert.equal(pending.match, 'none');
    ready = true;
    const settled = await read(31000);
    assert.equal(settled.credits, 2);
    assert.equal(settled.settling, false);
  } finally {
    runtime.dispose();
  }
});

test('disposing the account cancels queued turn reads without late sends', async () => {
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async (_url, init) => {
      if (++calls === 2) started.resolve();
      return new Promise<Response>((_, reject) =>
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }),
      );
    },
  });
  const results = Promise.allSettled(
    ['a', 'b', 'c', 'd'].map((id) => runtime.readTurnCreditUsage('root', id)),
  );
  await started.promise;
  runtime.dispose();
  assert.ok((await results).every((row) => row.status === 'rejected'));
  assert.equal(calls, 2);
});

test('a late sibling response cannot cancel an account-wide Retry-After', async () => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    rawConfig: {},
    store: createMemoryStore(credFor('cn')),
    fetchImpl: async (url) => {
      calls++;
      if (String(url).endsWith('/slow/details')) {
        started.resolve();
        await gate.promise;
        return new Response(null, { status: 404 });
      }
      return new Response('rate limit', { status: 429, headers: { 'Retry-After': '60' } });
    },
  });
  try {
    const slow = runtime.readTurnCreditUsage('root', 'slow');
    await started.promise;
    await assert.rejects(runtime.readTurnCreditUsage('root', 'limited'), { status: 429 });
    gate.resolve();
    await slow;
    await assert.rejects(runtime.readTurnCreditUsage('root', 'next', undefined, true), {
      status: 429,
    });
    assert.equal(calls, 2);
  } finally {
    gate.resolve();
    runtime.dispose();
  }
});

test('turn queue deduplicates, caps concurrency and checks cooldown before dispatch', async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async () => {
      if (++calls === 2) started.resolve();
      await gate.promise;
      return new Response('rate limit', { status: 429 });
    },
  });
  try {
    const all = Promise.allSettled(
      ['a', 'a', 'b', 'c', 'd'].map((id) => runtime.readTurnCreditUsage('root', id)),
    );
    await started.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(calls, 2);
    gate.resolve();
    const results = await all;
    assert.ok(results.every((r) => r.status === 'rejected' && r.reason.status === 429));
    assert.equal(calls, 2);
  } finally {
    gate.resolve();
    runtime.dispose();
  }
});

test('native LRU evicts the least recently read turn without inventing counts', async () => {
  let calls = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async (url) => {
      calls++;
      const turn = String(url).split('/').at(-2)!;
      return turnCreditResponse(normalizeDesktopSessionUuid('root')!, turn, '-1');
    },
  });
  const read = (n: number) => runtime.readTurnCreditUsage('root', String(n));
  try {
    for (let i = 0; i < 100; i++) await read(i);
    assert.equal((await read(0))?.transactionsAvailable, false);
    await read(100);
    await read(0);
    assert.equal(calls, 101);
    await read(1);
    assert.equal(calls, 102);
  } finally {
    runtime.dispose();
  }
});

test('native transaction total takes precedence over page subtotal', async () => {
  const runtime = new SiteRuntime({
    siteId: 'cn',
    rawConfig: {},
    store: createMemoryStore(credFor('cn')),
    fetchImpl: async () =>
      Response.json({
        code: 'ok',
        data: {
          session_id: normalizeDesktopSessionUuid('root'),
          turn_id: 'turn',
          transaction_amount: '-3',
          details: [{ transaction_count: 10 }],
          details_pagination: { has_more: true, total_transactions: 34 },
        },
      }),
  });
  try {
    assert.equal((await runtime.readTurnCreditUsage('root', 'turn'))?.transactions, 34);
  } finally {
    runtime.dispose();
  }
});

test('readTurnBilling keeps a valid empty cn turn instead of letting signed-out intl overwrite it', async () => {
  const cnUrls: string[] = [];
  const cnRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async (url) => {
      cnUrls.push(String(url));
      return new Response(null, { status: 404 });
    },
  });
  const intlRuntime = new SiteRuntime({
    siteId: 'intl',
    store: createMemoryStore(),
    rawConfig: {},
    fetchImpl: async () => {
      throw new Error('intl should fail with missing credentials');
    },
  });

  try {
    const sessionId = 'session-c27a1a12-694e-4b95-9dd7-965bb664410e';
    const deps = {
      runtimes: new Map([
        ['cn' as const, cnRuntime],
        ['intl' as const, intlRuntime],
      ]),
      billingIds: () => ({ root: sessionId, subtasks: [] }),
      turnHistory: async () => ({
        spans: [{ turn: 1, startedAt: T0, endedAt: T0 + 10_000 }],
        turnCount: 1,
      }),
    };
    const result = await readTurnBilling(deps, { sessionId, turn: 1 });
    const turnId = deterministicTurnRequestId('cn', sessionId, sessionId, 1)!;
    assert.equal(cnUrls.length, 1);
    assert.equal(
      cnUrls[0],
      `${siteOf('cn').billing}/user/billings/sessions/${normalizeDesktopSessionUuid(sessionId)}/turns/${turnId}/details`,
    );
    assert.equal(result.siteId, 'cn');
    assert.equal(result.match, 'none');
    assert.equal(result.error?.code, 'NOT_BILLED');

    // Calling again inside TTL reuses the cached empty result; force=true bypasses it.
    await readTurnBilling(deps, { sessionId, turn: 1 });
    assert.equal(cnUrls.length, 1);
    await readTurnBilling(deps, { sessionId, turn: 1, force: true });
    assert.equal(cnUrls.length, 2);
  } finally {
    cnRuntime.dispose();
    intlRuntime.dispose();
  }
});

test('readTurnBilling blocks third-party, mixed-provider, and fork-inherited turns with zero upstream calls', async () => {
  let calls = 0;
  const cnRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async () => {
      calls += 1;
      return ledgerResponse([], { sessionAmount: 0 });
    },
  });
  try {
    const sessionId = 'session-mixed-1';
    const blocked = await readTurnBilling(
      {
        runtimes: new Map([['cn', cnRuntime]]),
        billingIds: () => ({ siteId: 'cn', root: sessionId, subtasks: [] }),
        turnHistory: async () => ({
          spans: [
            { turn: 1, startedAt: T0, endedAt: T0 + 5_000 },
            { turn: 2, startedAt: T0 + 10_000, endedAt: T0 + 15_000 },
          ],
          turnCount: 2,
          turnSites: new Map([[2, ['cn']]]),
        }),
      },
      // Even when caller passes siteId: 'cn' (e.g. inherited fork turn), host refuses turn 1.
      { sessionId, turn: 1, siteId: 'cn' },
    );
    assert.equal(blocked.error?.code, 'NOT_BILLED');
    assert.equal(blocked.error?.retryable, false);
    assert.equal(calls, 0);
  } finally {
    cnRuntime.dispose();
  }
});

test('fetchBillingLedger preserves page 1 session_amount when later pages omit it', async () => {
  const responses = [
    ledgerResponse(
      [{ turn_id: 'r2', turn_time: new Date(T0 + 1_000).toISOString(), amount: -2, details: [] }],
      { sessionAmount: -5, hasMore: true, nextCursor: 'p2' },
    ),
    new Response(
      JSON.stringify({
        code: 'ok',
        data: {
          items: [
            { turn_id: 'r1', turn_time: new Date(T0).toISOString(), amount: -3, details: [] },
          ],
          has_more: false,
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  ];
  let index = 0;
  const ledger = await fetchBillingLedger(
    {
      origin: siteOf('cn').billing,
      site: siteOf('cn'),
      token: 'tok',
      fetchImpl: async () => responses[index++] ?? ledgerResponse([]),
    },
    'session-uuid-amt',
    { pageDelayMs: 0 },
  );
  assert.equal(ledger.sessionAmount, -5);
  assert.equal(ledger.rows.length, 2);
});

test('installSessionTitleSync prefers readEvents, tracks per-turn QwenWork sites, and memoizes by seq', async () => {
  let readCalls = 0;
  const events: Array<{ type: string; data?: Record<string, unknown>; time?: number }> = [
    { type: 'turn/start', data: { turn: 1 }, time: T0 },
    { type: 'request/context', data: { provider: 'qwenwork', model: 'pro' } },
    {
      type: 'assistant/message',
      data: { turn: 1, message: { source: { provider: 'qwenwork', model: 'pro' } } },
    },
    { type: 'turn/end', data: { turn: 1 }, time: T0 + 5_000 },
    { type: 'turn/start', data: { turn: 2 }, time: T0 + 10_000 },
    // Switching to another provider must NOT pollute turn 2 on step/start.
    { type: 'step/start', data: { turn: 2 } },
    { type: 'request/context', data: { provider: 'antigravity', model: 'gemini' } },
    {
      type: 'assistant/message',
      data: { turn: 2, message: { source: { provider: 'antigravity', model: 'gemini' } } },
    },
  ];
  const rootSession = {
    id: 'root-1',
    inheritedEventCount: 0,
    header: { id: 'root-1', origin: 'user' },
    get seq() {
      return events.length;
    },
    async readEvents(from = 0) {
      readCalls += 1;
      return events.slice(from);
    },
  } as unknown as Session;
  const subSession = {
    id: 'sub-1',
    inheritedEventCount: 0,
    seq: 0,
    readEvents: async () => [],
    header: { id: 'sub-1', origin: 'subagent', parentSession: 'root-1' },
  } as unknown as Session;
  const sessions = new Map<string, Session>([
    ['root-1', rootSession],
    ['sub-1', subSession],
  ]);
  const ctx = {
    get: (name: string) =>
      name === 'sessions' ? { get: (id: string) => sessions.get(id) } : undefined,
    on: () => () => undefined,
  } as unknown as HostContext;

  const sync = installSessionTitleSync(ctx, { runtimes: new Map() });
  try {
    // Restored top-level session resolves lazily; delegated session stays unbound.
    assert.deepEqual(await sync.billingIds('root-1'), {
      root: 'root-1',
      subtasks: [],
      native: { rootSessionId: 'root-1', subtasks: [] },
    });
    assert.deepEqual(await sync.billingIds('sub-1'), {
      subtasks: [],
      native: { rootSessionId: 'sub-1', subtasks: [] },
    });

    const first = await sync.turnHistory('root-1');
    assert.equal(readCalls, 1);
    assert.deepEqual(first?.spans, [{ turn: 1, startedAt: T0, endedAt: T0 + 5_000 }]);
    assert.equal(first?.turnCount, 2);
    assert.deepEqual([...(first?.turnSites?.entries() ?? [])], [[1, ['cn']]]);

    // Unchanged seq hits WeakMap memo without re-reading events.
    const second = await sync.turnHistory('root-1');
    assert.equal(readCalls, 1);
    assert.deepEqual(second, first);

    // Closing turn 2 advances seq and updates the memo cleanly without tagging turn 2 as QwenWork.
    events.push({ type: 'turn/end', data: { turn: 2 }, time: T0 + 18_000 });
    const third = await sync.turnHistory('root-1');
    assert.equal(readCalls, 2);
    assert.deepEqual(third?.spans, [
      { turn: 1, startedAt: T0, endedAt: T0 + 5_000 },
      { turn: 2, startedAt: T0 + 10_000, endedAt: T0 + 18_000 },
    ]);
    assert.deepEqual([...(third?.turnSites?.entries() ?? [])], [[1, ['cn']]]);
  } finally {
    sync.dispose();
  }
});

test('installSessionTitleSync resolves cold historical sessions through sessionQuery with single-read cache and in-flight dedupe', async () => {
  const coldEvents = [
    { type: 'turn/start', data: { turn: 1 }, time: T0, seq: 0 },
    { type: 'request/context', data: { provider: 'qwenwork', model: 'pro' }, seq: 1 },
    {
      type: 'assistant/message',
      data: { turn: 1, message: { source: { provider: 'qwenwork', model: 'pro' } } },
      seq: 2,
    },
    { type: 'turn/end', data: { turn: 1 }, time: T0 + 5_000, seq: 3 },
  ];
  const snapshots = new Map([
    [
      'cold-1',
      {
        session: { id: 'cold-1' },
        inheritedEventCount: 0,
        events: coldEvents,
      },
    ],
    [
      'cold-concurrent',
      {
        session: { id: 'cold-concurrent' },
        inheritedEventCount: 0,
        events: coldEvents,
      },
    ],
    [
      'cold-sub',
      {
        session: { id: 'cold-sub', origin: 'subagent', parentSession: 'cold-1' },
        inheritedEventCount: 0,
        events: [],
      },
    ],
  ]);
  const readCounts = new Map<string, number>();
  const listeners = new Map<string, (...args: unknown[]) => void>();
  const ctx = {
    get: (name: string) => {
      if (name === 'sessions') return { get: () => undefined };
      if (name === 'sessionQuery') {
        return {
          async readSession(id: string) {
            readCounts.set(id, (readCounts.get(id) ?? 0) + 1);
            await new Promise((r) => setTimeout(r, 5));
            const snapshot = snapshots.get(id);
            if (snapshot === undefined) throw new Error('session/not-found');
            return snapshot;
          },
        };
      }
      return undefined;
    },
    on: (event: string, fn: (...args: unknown[]) => void) => {
      listeners.set(event, fn);
      return () => {
        listeners.delete(event);
      };
    },
  } as unknown as HostContext;

  const sync = installSessionTitleSync(ctx, { runtimes: new Map() });
  try {
    // Sequential billingIds + turnHistory + repeats share ONE readSession call.
    assert.deepEqual(await sync.billingIds('cold-1'), {
      root: 'cold-1',
      subtasks: [],
      native: { rootSessionId: 'cold-1', subtasks: [] },
    });
    const history = await sync.turnHistory('cold-1');
    assert.equal(readCounts.get('cold-1'), 1);
    assert.deepEqual(history?.spans, [{ turn: 1, startedAt: T0, endedAt: T0 + 5_000 }]);
    assert.deepEqual([...(history?.turnSites?.entries() ?? [])], [[1, ['cn']]]);

    assert.deepEqual(await sync.billingIds('cold-1'), {
      root: 'cold-1',
      subtasks: [],
      native: { rootSessionId: 'cold-1', subtasks: [] },
    });
    const cached = await sync.turnHistory('cold-1');
    assert.equal(readCounts.get('cold-1'), 1);
    assert.deepEqual(cached, history);

    // Concurrent lookups on the same cold session coalesce onto a single in-flight read.
    const [concurrentIds, concurrentHistory] = await Promise.all([
      sync.billingIds('cold-concurrent'),
      sync.turnHistory('cold-concurrent'),
    ]);
    assert.deepEqual(concurrentIds, {
      root: 'cold-concurrent',
      subtasks: [],
      native: { rootSessionId: 'cold-concurrent', subtasks: [] },
    });
    assert.deepEqual(concurrentHistory?.spans, [{ turn: 1, startedAt: T0, endedAt: T0 + 5_000 }]);
    assert.equal(readCounts.get('cold-concurrent'), 1);

    // Live session events invalidate the cold cache so subsequent cold reads reload fresh data.
    listeners.get('session/event')?.(
      { id: 'cold-1' },
      { type: 'turn/start', data: { turn: 2 }, time: T0 + 10_000 },
    );
    await sync.turnHistory('cold-1');
    assert.equal(readCounts.get('cold-1'), 2);

    assert.deepEqual(await sync.billingIds('cold-sub'), {
      subtasks: [],
      native: { rootSessionId: 'cold-sub', subtasks: [] },
    });
    assert.equal(await sync.turnHistory('missing'), undefined);
  } finally {
    sync.dispose();
  }
});

test('SiteBilling reuses same-ceiling truncated cache within TTL but digs deeper when maxPages grows', async () => {
  let fetches = 0;
  const runtime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async (url) => {
      fetches += 1;
      const u = new URL(String(url));
      const cursor = u.searchParams.get('cursor');
      if (!cursor) {
        return ledgerResponse(
          [{ turn_id: 'r1', turn_time: new Date(T0).toISOString(), amount: -1 }],
          { sessionAmount: -3, hasMore: true, nextCursor: 'c2' },
        );
      }
      if (cursor === 'c2') {
        return ledgerResponse(
          [{ turn_id: 'r2', turn_time: new Date(T0 + min(1)).toISOString(), amount: -1 }],
          { sessionAmount: -3, hasMore: true, nextCursor: 'c3' },
        );
      }
      return ledgerResponse(
        [{ turn_id: 'r3', turn_time: new Date(T0 + min(2)).toISOString(), amount: -1 }],
        { sessionAmount: -3, hasMore: false },
      );
    },
  });
  try {
    // Cap at 1 page -> truncated at pages=1.
    const first = (await runtime.readBillingLedgers(['sess-cap'], { maxPages: 1 })).get('sess-cap');
    assert.equal(first?.truncated, true);
    assert.equal(first?.pages, 1);
    assert.equal(fetches, 1);

    // Same maxPages ceiling within TTL reuses cache (prevents TTL-bypass storms on >200-turn sessions).
    const sameCap = (
      await runtime.readBillingLedgers(['sess-cap'], { maxPages: 1, olderThanMs: T0 })
    ).get('sess-cap');
    assert.equal(sameCap?.pages, 1);
    assert.equal(fetches, 1);

    // Higher maxPages ceiling bypasses the shallow truncated cache and fetches deeper pages.
    const deeper = (await runtime.readBillingLedgers(['sess-cap'], { maxPages: 2 })).get(
      'sess-cap',
    );
    assert.equal(deeper?.truncated, true);
    assert.equal(deeper?.pages, 2);
    assert.equal(fetches, 3);

    // Same 2-page ceiling reuses cache again; force bypasses it and reads all 3 pages at default cap.
    await runtime.readBillingLedgers(['sess-cap'], { maxPages: 2 });
    assert.equal(fetches, 3);

    const full = (await runtime.readBillingLedgers(['sess-cap'], { force: true })).get('sess-cap');
    assert.equal(full?.truncated, false);
    assert.equal(full?.pages, 3);
    assert.equal(full?.rows.length, 3);
    assert.equal(fetches, 6);
  } finally {
    runtime.dispose();
  }
});

test('routes /billing/turn stays silent when billing.perTurn is disabled', async () => {
  let calls = 0;
  const cnRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async () => {
      calls += 1;
      return ledgerResponse([]);
    },
  });
  try {
    const { createPluginRoutesHandler } = await import('dsh-qwenwork-connect');
    const { EventEmitter } = await import('node:events');
    const handler = createPluginRoutesHandler({
      rootCtx: { get: () => undefined } as unknown as HostContext,
      rawConfig: { billing: { perTurn: false } },
      runtimes: new Map([['cn', cnRuntime]]),
      billing: {
        billingIds: () => ({ siteId: 'cn', root: 's1', subtasks: [] }),
        turnHistory: async () => ({
          spans: [{ turn: 1, startedAt: T0, endedAt: T0 + 5_000 }],
          turnCount: 1,
          turnSites: new Map([[1, ['cn']]]),
        }),
      },
    });
    const req = Object.assign(new EventEmitter(), {
      method: 'GET',
      url: '/plugins/dsh-qwenwork-connect/billing/turn?sessionId=s1&turn=1',
    });
    let body = '';
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writeHead: () => res,
      end: (chunk: string) => {
        body += chunk;
        res.writableEnded = true;
      },
    });
    await handler(
      req as never,
      res as never,
      { principal: { kind: 'owner' } } as unknown as PeerScope,
    );
    const payload = JSON.parse(body) as { error?: { code?: string; retryable?: boolean } };
    assert.equal(payload.error?.code, 'NOT_BILLED');
    assert.equal(payload.error?.retryable, false);
    assert.equal(calls, 0);
  } finally {
    cnRuntime.dispose();
  }
});

test('attributeTurn and readTurnBilling match deterministic turn_id exactly and block late neighbor leaks', async () => {
  const sessionId = 'session-c27a1a12-694e-4b95-9dd7-965bb664410e';
  const turn1Id = deterministicTurnRequestId('cn', sessionId, sessionId, 1);
  const turn2Id = deterministicTurnRequestId('cn', sessionId, sessionId, 2);
  // Verified against live qwenwork.cn ledger rows for session-c27a1a12.
  assert.equal(turn1Id, '67045ca6-abb2-443d-88e0-4ab113fcb44a');
  assert.equal(turn2Id, 'c4e4daf4-4655-491d-8cb9-2afe87505aaf');

  const reviewBillingId = `dsh-qwenwork-subagent:${JSON.stringify([sessionId, 'auto-review'])}`;
  const reviewTurn1Id = deterministicTurnRequestId('cn', reviewBillingId, sessionId, 1)!;

  const row = (turnId: string, at: number, amount: number, transactions = 1) => ({
    turnId,
    turnTime: new Date(at).toISOString(),
    epochMs: at,
    amount,
    transactions,
  });

  // 1. Exact turn_id succeeds even when settlement timestamp drifts past SLACK_AFTER_MS and spans are absent.
  const exactNoSpan = attributeTurn({
    turn: 1,
    spans: [],
    self: {
      billingSessionId: sessionId,
      sessionAmount: -10.0872,
      pages: 1,
      truncated: false,
      rows: [row(turn2Id!, T0 + min(50), -4.1467, 16), row(turn1Id!, T0 + min(20), -5.9405, 31)],
    },
    subtasks: [
      {
        billingSessionId: reviewBillingId,
        sessionAmount: -0.25,
        pages: 1,
        truncated: false,
        rows: [row(reviewTurn1Id, T0 + min(22), -0.25, 1)],
      },
    ],
    mergeMode: 'turn',
    expectedTurnId: turn1Id,
    expectedSubtaskTurnIds: new Set([reviewTurn1Id]),
    now: T0 + min(60),
  });
  assert.equal(exactNoSpan.match, 'exact');
  assert.equal(Number(exactNoSpan.credits.toFixed(4)), 6.1905);
  assert.equal(exactNoSpan.transactions, 32);
  assert.equal(exactNoSpan.settling, false);

  // 2. When span is present, exact self row also folds delegated subagent rows inside the span without double-counting exact subtask rows.
  const delegatedRow = row('subagent-own-turn-id', T0 + 12_000, -1.2, 2);
  const exactWithSpan = attributeTurn({
    turn: 1,
    spans: [{ turn: 1, startedAt: T0, endedAt: T0 + 30_000 }],
    self: {
      billingSessionId: sessionId,
      sessionAmount: -5.9405,
      pages: 1,
      truncated: false,
      rows: [row(turn1Id!, T0 + min(10), -5.9405, 31)],
    },
    subtasks: [
      {
        billingSessionId: reviewBillingId,
        sessionAmount: -0.25,
        pages: 1,
        truncated: false,
        rows: [row(reviewTurn1Id, T0 + 20_000, -0.25, 1)],
      },
      {
        billingSessionId: 'subagent-group',
        sessionAmount: -1.2,
        pages: 1,
        truncated: false,
        rows: [delegatedRow],
      },
    ],
    mergeMode: 'turn',
    expectedTurnId: turn1Id,
    expectedSubtaskTurnIds: new Set([reviewTurn1Id]),
    now: T0 + min(15),
  });
  assert.equal(exactWithSpan.match, 'exact');
  assert.equal(Number(exactWithSpan.credits.toFixed(4)), 7.3905);
  assert.equal(exactWithSpan.transactions, 34);

  // 3. Free/unsettled turn 2 falls back to span and excludes late-settling turn 1 row via otherTurnIds.
  const turn2Free = attributeTurn({
    turn: 2,
    spans: [
      { turn: 1, startedAt: T0, endedAt: T0 + 20_000 },
      { turn: 2, startedAt: T0 + 25_000, endedAt: T0 + 40_000 },
    ],
    self: {
      billingSessionId: sessionId,
      sessionAmount: -5.9405,
      pages: 1,
      truncated: false,
      // Turn 1 settled late inside turn 2's window
      rows: [row(turn1Id!, T0 + 30_000, -5.9405, 31)],
    },
    mergeMode: 'turn',
    expectedTurnId: turn2Id,
    otherTurnIds: new Set([turn1Id!]),
    now: T0 + min(10),
  });
  assert.equal(turn2Free.match, 'span');
  assert.equal(turn2Free.credits, 0);
  assert.equal(turn2Free.transactions, 0);

  // 4. End-to-end readTurnBilling resolves exact match without needing spans.
  const cnRuntime = new SiteRuntime({
    siteId: 'cn',
    store: createMemoryStore(credFor('cn')),
    rawConfig: {},
    fetchImpl: async (url) => {
      const target = String(url);
      const vendorId = normalizeDesktopSessionUuid(sessionId)!;
      if (target.endsWith(`/sessions/${vendorId}/turns/${turn1Id}/details`)) {
        return turnCreditResponse(vendorId, turn1Id!, '-5.9405', 31);
      }
      return new Response(null, { status: 404 });
    },
  });
  try {
    const res = await readTurnBilling(
      {
        runtimes: new Map([['cn', cnRuntime]]),
        billingIds: () => ({ siteId: 'cn', root: sessionId, subtasks: [] }),
        turnHistory: async () => ({
          spans: [],
          turnCount: 2,
          turnSites: new Map([
            [1, ['cn']],
            [2, ['cn']],
          ]),
        }),
      },
      { sessionId, turn: 1 },
    );
    assert.equal(res.match, 'exact');
    assert.equal(Number(res.credits.toFixed(4)), 5.9405);
    assert.equal(res.transactions, 31);
    assert.equal(res.sessionTotalAvailable, false);
    assert.deepEqual(res.session, { credits: 0, rows: 0 });
  } finally {
    cnRuntime.dispose();
  }
});
