import assert from 'node:assert/strict';
import test from 'node:test';
import { attributeTurn, mergeTurnSpans, readTurnBilling } from 'dsh-qwenwork-connect';
import type { BillingLedger, BillingLedgerRow } from 'dsh-qwenwork-connect/core';
import { fetchBillingLedger, siteOf } from 'dsh-qwenwork-connect/core';

const T0 = Date.parse('2026-12-20T10:00:00+08:00');

function row(turnId: string, offsetMs: number, amount: number, transactions = 1): BillingLedgerRow {
  return {
    turnId,
    turnTime: new Date(T0 + offsetMs).toISOString(),
    epochMs: T0 + offsetMs,
    amount,
    transactions,
    modelTiers: ['flash'],
  };
}

function ledger(
  billingSessionId: string,
  rows: readonly BillingLedgerRow[],
  options: { sessionAmount?: number; truncated?: boolean } = {},
): BillingLedger {
  return {
    billingSessionId,
    sessionAmount: options.sessionAmount ?? rows.reduce((sum, entry) => sum + entry.amount, 0),
    rows: [...rows].sort((a, b) => b.epochMs - a.epochMs),
    pages: 1,
    truncated: options.truncated === true,
  };
}

test('attributes rows inside the observed span and folds subagent rows in', () => {
  const result = attributeTurn({
    turn: 1,
    spans: [
      { turn: 1, startedAt: T0, endedAt: T0 + 60_000 },
      { turn: 2, startedAt: T0 + 120_000, endedAt: T0 + 180_000 },
    ],
    self: ledger('root', [
      row('r1', 10_000, -0.5, 2),
      row('r2', 40_000, -0.3),
      row('r3', 130_000, -0.2),
    ]),
    subtasks: [
      {
        billingSessionId: 'child-1',
        label: '会话 · reviewer',
        ledger: ledger('child-1', [row('c1', 30_000, -0.1), row('c2', 900_000, -9)]),
      },
    ],
    detail: true,
    mergeMode: 'turn',
    now: T0 + 200_000,
  });

  assert.equal(result.match, 'span');
  assert.equal(Number(result.credits.toFixed(4)), 0.9);
  // Two transactions on r1 + r2 + the subagent row; r3 (next turn) and c2 (far future) stay out.
  assert.equal(result.transactions, 4);
  assert.equal(result.rows?.length, 3);
  assert.deepEqual(
    result.rows?.map((entry) => entry.scope),
    ['self', 'self', 'subtask'],
  );
  assert.equal(result.rows?.[2]?.billingSessionId, 'child-1');
  assert.equal(result.rows?.[2]?.label, '会话 · reviewer');
  // The far-future child row stays out of both turns, and turn 2 gets its own bucket.
  assert.deepEqual(
    result.turns?.map((entry) => [entry.turn, Number(entry.credits.toFixed(4))]),
    [
      [1, 0.9],
      [2, 0.2],
    ],
  );
  assert.equal(result.settling, true);
  assert.equal(Number(result.sessionCredits.toFixed(4)), 1);
  assert.equal(result.sessionRows, 3);
});

test('an open span attributes every later row and reports the turn as still settling', () => {
  const result = attributeTurn({
    turn: 3,
    spans: [{ turn: 3, startedAt: T0 }],
    self: ledger('root', [row('r1', 400_000, -0.4)]),
    mergeMode: 'turn',
    now: T0 + 500_000,
  });
  assert.equal(result.match, 'span');
  assert.equal(result.credits, 0.4);
  assert.equal(result.settling, true);
});

test('falls back to order alignment only when one row bills each turn', () => {
  const rows = [row('r3', 20_000, -0.7), row('r1', 10_000, -0.1), row('r2', 15_000, -0.2)];
  const result = attributeTurn({
    turn: 2,
    spans: [],
    self: ledger('root', rows),
    detail: true,
    mergeMode: 'turn',
    turnCount: 3,
    now: T0 + 900_000,
  });
  assert.equal(result.match, 'index');
  assert.equal(result.credits, 0.2);
  assert.equal(result.rows?.[0]?.turnId, 'r2');
  assert.deepEqual(
    result.turns?.map((entry) => entry.turn),
    [1, 2, 3],
  );
});

test('carries the row breakdown only when the caller asks for detail', () => {
  const base = {
    turn: 1,
    spans: [{ turn: 1, startedAt: T0, endedAt: T0 + 60_000 }],
    self: ledger('root', [row('r1', 10_000, -0.5, 2), row('r2', 40_000, -0.3)]),
    mergeMode: 'turn' as const,
    now: T0 + 200_000,
  };
  const lean = attributeTurn(base);
  assert.equal(Number(lean.credits.toFixed(4)), 0.8);
  assert.equal(lean.rows, undefined);
  assert.equal(lean.turns, undefined);
  const full = attributeTurn({ ...base, detail: true });
  assert.equal(full.rows?.length, 2);
  assert.deepEqual(
    full.turns?.map((entry) => entry.turn),
    [1],
  );
});

test('refuses to invent a turn number when the ledger does not line up', () => {
  const mismatch = attributeTurn({
    turn: 4,
    spans: [],
    self: ledger('root', [row('r1', 10_000, -0.1)], { sessionAmount: -0.6 }),
    mergeMode: 'turn',
    turnCount: 9,
  });
  assert.equal(mismatch.match, 'none');
  assert.equal(mismatch.credits, 0);
  assert.equal(mismatch.sessionCredits, 0.6);
  assert.equal(mismatch.sessionRows, 1);

  const windowMode = attributeTurn({
    turn: 2,
    spans: [],
    self: ledger('root', [row('w1', 10_000, -0.1)]),
    mergeMode: 'window',
    turnCount: 1,
  });
  assert.equal(windowMode.match, 'none');

  const truncated = attributeTurn({
    turn: 1,
    spans: [],
    self: ledger('root', [row('r1', 10_000, -0.1)], { truncated: true }),
    mergeMode: 'turn',
    turnCount: 1,
  });
  assert.equal(truncated.match, 'none');
});

test('readTurnBilling degrades instead of failing the chat stream', async () => {
  const empty = await readTurnBilling(
    {
      runtimes: new Map(),
      turnSpans: () => [],
      turnCount: async () => undefined,
      billingIds: () => ({ subtasks: [] }),
    },
    { sessionId: 's1', turn: 1 },
  );
  assert.equal(empty.match, 'none');
  assert.equal(empty.error?.code, 'NOT_BILLED');

  const invalid = await readTurnBilling(
    {
      runtimes: new Map(),
      turnSpans: () => [],
      turnCount: async () => undefined,
      billingIds: () => ({ root: 'b1', subtasks: [] }),
    },
    { sessionId: 's1', turn: 0 },
  );
  assert.equal(invalid.error?.code, 'SESSION_INVALID');

  const unknownSite = await readTurnBilling(
    {
      runtimes: new Map(),
      turnSpans: () => [],
      turnCount: async () => undefined,
      billingIds: () => ({ siteId: 'intl', root: 'b1', subtasks: [] }),
    },
    { sessionId: 's1', turn: 1 },
  );
  assert.equal(unknownSite.error?.code, 'SITE_UNAVAILABLE');
  assert.equal(unknownSite.siteId, 'intl');
});

test('mergeTurnSpans admits the window the UI reported when the host saw no span', () => {
  // A restart drops the in-memory spans; the Chat location still knows both event times.
  const merged = mergeTurnSpans([{ turn: 1, startedAt: T0, endedAt: T0 + 60_000 }], 2, {
    turn: 2,
    startedAt: T0 + 120_000,
    endedAt: T0 + 150_000,
  });
  assert.deepEqual(merged, [
    { turn: 1, startedAt: T0, endedAt: T0 + 60_000 },
    { turn: 2, startedAt: T0 + 120_000, endedAt: T0 + 150_000 },
  ]);

  // Same turn: the earliest start and the latest end win, so neither side loses rows.
  const widened = mergeTurnSpans([{ turn: 3, startedAt: T0 + 200_000, endedAt: T0 + 240_000 }], 3, {
    turn: 3,
    startedAt: T0 + 190_000,
    endedAt: T0 + 260_000,
  });
  assert.deepEqual(widened, [{ turn: 3, startedAt: T0 + 190_000, endedAt: T0 + 260_000 }]);

  // A client window that ends before the observed start is nonsense: keep the span open-ended.
  const clamped = mergeTurnSpans([{ turn: 4, startedAt: T0 + 300_000 }], 4, {
    turn: 4,
    startedAt: T0 + 310_000,
    endedAt: T0 + 290_000,
  });
  assert.deepEqual(clamped, [{ turn: 4, startedAt: T0 + 300_000 }]);
});

test('readTurnBilling attributes by the UI window when no live span exists', async () => {
  // r2 bills 15 min later, past the 5 minute trailing slack, so it stays out of turn 3.
  const root = ledger('b1', [row('r1', 210_000, -0.7, 3), row('r2', 900_000, -0.9)]);
  const runtime = {
    config: () => ({ billing: { mergeMode: 'turn' } }),
    readBillingLedgers: async () => new Map([['b1', root]]),
    cachedBillingLedger: () => undefined,
  };
  const deps = {
    runtimes: new Map([['cn', runtime]]),
    turnSpans: () => [],
    turnCount: async () => 2,
    billingIds: () => ({ siteId: 'cn', root: 'b1', subtasks: [] }),
  } as unknown as Parameters<typeof readTurnBilling>[0];

  const windowed = await readTurnBilling(deps, {
    sessionId: 's1',
    turn: 3,
    startedAtMs: T0 + 200_000,
    endedAtMs: T0 + 250_000,
  });
  assert.equal(windowed.match, 'span');
  assert.equal(windowed.credits, 0.7);
  assert.equal(windowed.transactions, 3);

  // Without the reported window the same request can only fall back to ordering.
  const blind = await readTurnBilling(deps, { sessionId: 's1', turn: 3 });
  assert.notEqual(blind.match, 'span');
});

test('readTurnBilling rebuilds the turn window from the session log after a restart', async () => {
  const root = ledger('b1', [row('r1', 40_000, -0.7, 3)]);
  const deps = {
    runtimes: new Map([
      [
        'cn',
        {
          config: () => ({ billing: { mergeMode: 'turn' } }),
          readBillingLedgers: async () => new Map([['b1', root]]),
          cachedBillingLedger: (): undefined => undefined,
        },
      ],
    ]),
    // The live span is gone with the previous process; only the log still has it.
    turnSpans: () => [],
    recoverSpans: async () => [{ turn: 3, startedAt: T0, endedAt: T0 + 60_000 }],
    turnCount: async () => 2,
    billingIds: () => ({ root: 'b1', subtasks: [] }),
  } as unknown as Parameters<typeof readTurnBilling>[0];

  const recovered = await readTurnBilling(deps, { sessionId: 's1', turn: 3 });
  assert.equal(recovered.match, 'span');
  assert.equal(recovered.credits, 0.7);
  assert.equal(recovered.error, undefined);

  // Without the log fallback the same ledger can only be ordered, never time-aligned.
  const blind = await readTurnBilling(
    { ...deps, recoverSpans: undefined },
    { sessionId: 's1', turn: 3 },
  );
  assert.notEqual(blind.match, 'span');
});

test('readTurnBilling ships the row breakdown only when detail is requested', async () => {
  const root = ledger('b1', [row('r1', 40_000, -0.7, 3)]);
  const deps = {
    runtimes: new Map([
      [
        'cn',
        {
          config: () => ({ billing: { mergeMode: 'turn' } }),
          readBillingLedgers: async () => new Map([['b1', root]]),
          cachedBillingLedger: (): undefined => undefined,
        },
      ],
    ]),
    turnSpans: () => [{ turn: 3, startedAt: T0, endedAt: T0 + 60_000 }],
    turnCount: async () => 3,
    billingIds: () => ({ siteId: 'cn', root: 'b1', subtasks: [] }),
  } as unknown as Parameters<typeof readTurnBilling>[0];

  const lean = await readTurnBilling(deps, { sessionId: 's1', turn: 3 });
  assert.equal(lean.credits, 0.7);
  assert.equal(lean.rows, undefined);
  assert.equal(lean.turns, undefined);

  const full = await readTurnBilling(deps, { sessionId: 's1', turn: 3, detail: true });
  assert.equal(full.rows?.length, 1);
  assert.equal(full.rows?.[0]?.turnId, 'r1');
  assert.equal(full.turns?.length, 1);
});

test('readTurnBilling probes every configured site when no billing binding survives', async () => {
  function fakeRuntime(rows: Map<string, BillingLedger | undefined>) {
    return {
      config: () => ({ billing: { mergeMode: 'turn' as const } }),
      readBillingLedgers: async () => rows,
      cachedBillingLedger: (): BillingLedger | undefined => undefined,
    };
  }
  const deps = {
    runtimes: new Map([
      ['cn', fakeRuntime(new Map([['b1', undefined]]))],
      ['intl', fakeRuntime(new Map([['b1', ledger('b1', [row('r9', 40_000, -1.5)])]]))],
    ]),
    turnSpans: () => [{ turn: 1, startedAt: T0, endedAt: T0 + 60_000 }],
    turnCount: async () => 1,
    // A restored session was never billed through the gateway, so its site is unknown.
    billingIds: () => ({ root: 'b1', subtasks: [] }),
  } as unknown as Parameters<typeof readTurnBilling>[0];

  const result = await readTurnBilling(deps, { sessionId: 's1', turn: 1 });
  assert.equal(result.siteId, 'intl');
  assert.equal(result.credits, 1.5);
  assert.equal(result.match, 'span');
  assert.equal(result.error, undefined);

  const pinned = await readTurnBilling(deps, { sessionId: 's1', turn: 1, siteId: 'cn' });
  assert.equal(pinned.siteId, 'cn');
  assert.equal(pinned.match, 'none');
});

test('fetchBillingLedger walks newest-first pages and stops once the span is covered', async () => {
  const urls: string[] = [];
  const pages = [
    {
      code: 'ok',
      data: {
        items: [
          {
            turn_id: 'r2',
            turn_time: new Date(T0 + 40_000).toISOString(),
            amount: -0.3,
            details: [{ transaction_count: 2, model_tiers: ['flash', 'pro'] }],
          },
        ],
        next_cursor: 'c2',
        has_more: true,
        session_amount: -0.8,
      },
    },
    {
      code: 'ok',
      data: {
        items: [
          {
            turn_id: 'r1',
            turn_time: new Date(T0 - 60_000).toISOString(),
            amount: -0.5,
            details: [{ transaction_count: 1, model_tiers: ['flash'] }],
          },
        ],
        next_cursor: '',
        has_more: false,
        session_amount: -0.8,
      },
    },
  ];
  const result = await fetchBillingLedger(
    {
      origin: 'https://qwenwork.cn',
      site: siteOf('cn'),
      token: 't-1',
      fetchImpl: async (input: RequestInfo | URL) => {
        urls.push(String(input));
        const body = pages[urls.length - 1] ?? { code: 'ok', data: { items: [] } };
        return new Response(JSON.stringify(body), {
          headers: { 'content-type': 'application/json' },
        });
      },
    },
    'session-uuid-1',
    { olderThanMs: T0, pageDelayMs: 0 },
  );

  assert.equal(urls.length, 2);
  assert.match(urls[0] ?? '', /\/user\/billings\/sessions\/session-uuid-1\?page_size=50$/);
  assert.match(urls[1] ?? '', /cursor=c2/);
  assert.equal(result.sessionAmount, -0.8);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.rows.map((entry) => [entry.turnId, entry.transactions, entry.modelTiers.join('/')]),
    [
      ['r2', 2, 'flash/pro'],
      ['r1', 1, 'flash'],
    ],
  );
});
