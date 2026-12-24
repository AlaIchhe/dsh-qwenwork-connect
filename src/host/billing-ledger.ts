/**
 * Pure turn attribution and host-route orchestration for per-turn credit reads.
 *
 * Confidence ladder (`match`):
 * - `exact`: matched directly by deterministic `x-mm-client-request-id` (`turn_id`)
 * - `span`:  rows landed inside this turn's `[startedAt, endedAt]` window
 * - `index`: no span; complete `turn`-mode ledger holds 1 row per turn (rank-aligned)
 * - `none`:  attribution impossible; only session totals are trustworthy
 */

import type { BillingLedger, BillingLedgerRow } from '../protocol/account/billing-api.js';
import { deterministicTurnRequestId } from '../protocol/maas/session-broker.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import {
  BILLING_SETTLE_WINDOW_MS,
  type PluginSettingsSnapshot,
  type TurnBillingMatch,
  type TurnBillingResponse,
} from '../shared/contracts.js';
import { SITE_CN, type SiteId } from '../shared/sites.js';
import type { LoggerLike } from './dsh-services.js';

export interface TurnSpan {
  readonly turn: number;
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface TurnHistory {
  readonly spans: readonly TurnSpan[];
  readonly turnCount: number;
  /** Per-turn QwenWork site attribution derived from the session's own events (`inheritedEventCount` onward). */
  readonly turnSites?: ReadonlyMap<number, readonly SiteId[]>;
}

export interface BillingIds {
  readonly siteId?: SiteId;
  readonly accountId?: string;
  readonly root?: string;
  readonly subtasks: readonly string[];
}

export interface AttributionInput {
  readonly turn: number;
  readonly spans: readonly TurnSpan[];
  readonly self?: BillingLedger;
  readonly subtasks?: readonly (BillingLedger | undefined)[];
  readonly mergeMode: PluginSettingsSnapshot['billingMergeMode'];
  readonly turnCount?: number;
  /** Sorted turn numbers belonging to this site (prevents cross-provider index misalignment). */
  readonly siteTurns?: readonly number[];
  /** Expected deterministic `x-mm-client-request-id` for this turn (when `mergeMode === 'turn'`). */
  readonly expectedTurnId?: string;
  /** Deterministic `turn_id` values belonging to other turns of this session (prevents late-settling leaks in span fallback). */
  readonly otherTurnIds?: ReadonlySet<string>;
  /** Expected deterministic `turn_id` values for subtask ledgers sharing this session and turn (e.g. auto-review). */
  readonly expectedSubtaskTurnIds?: ReadonlySet<string>;
  readonly now?: number;
}

export interface Attribution {
  readonly match: TurnBillingMatch;
  readonly credits: number;
  readonly transactions: number;
  readonly settling: boolean;
  readonly sessionCredits: number;
  readonly sessionRows: number;
}

/** Vendor timestamps reflect settlement time; allow slight slack without leaking across turns. */
const SLACK_BEFORE_MS = 2_000;
const SLACK_AFTER_MS = 5 * 60_000;

function spendOf(rows: readonly BillingLedgerRow[]): number {
  let credits = 0;
  for (const row of rows) credits -= row.amount;
  return credits;
}

function transactionsOf(rows: readonly BillingLedgerRow[]): number {
  let count = 0;
  for (const row of rows) count += row.transactions;
  return count;
}

function nextSpanStart(spans: readonly TurnSpan[], span: TurnSpan): number | undefined {
  let best: number | undefined;
  for (const other of spans) {
    if (other.turn === span.turn || other.startedAt <= span.startedAt) continue;
    if (best === undefined || other.startedAt < best) best = other.startedAt;
  }
  return best;
}

function inSpan(row: BillingLedgerRow, span: TurnSpan, nextStart: number | undefined, now: number) {
  if (!Number.isFinite(row.epochMs)) return false;
  const rawEnd = span.endedAt ?? now;
  const end =
    nextStart === undefined
      ? rawEnd + SLACK_AFTER_MS
      : Math.min(rawEnd + SLACK_AFTER_MS, nextStart - SLACK_BEFORE_MS);
  return row.epochMs >= span.startedAt - SLACK_BEFORE_MS && row.epochMs <= end;
}

export function attributeTurn(input: AttributionInput): Attribution {
  const now = input.now ?? Date.now();
  const selfRows = input.self?.rows ?? [];
  const subtaskLedgers = (input.subtasks ?? []).filter(
    (ledger): ledger is BillingLedger => ledger !== undefined,
  );
  const subtaskRows = subtaskLedgers.flatMap((ledger) => ledger.rows);
  const allLedgers = input.self === undefined ? subtaskLedgers : [input.self, ...subtaskLedgers];
  const sessionCredits = allLedgers.reduce((sum, ledger) => sum - ledger.sessionAmount, 0);
  const sessionRows = allLedgers.reduce((sum, ledger) => sum + ledger.rows.length, 0);
  const base: Attribution = {
    match: 'none',
    credits: 0,
    transactions: 0,
    settling: false,
    sessionCredits,
    sessionRows,
  };

  const span = input.spans.find((entry) => entry.turn === input.turn);
  const nextStart = span === undefined ? undefined : nextSpanStart(input.spans, span);
  const spanSettling =
    span === undefined
      ? false
      : (span.endedAt ?? nextStart) === undefined ||
        now - (span.endedAt ?? nextStart)! < BILLING_SETTLE_WINDOW_MS;

  if (input.mergeMode === 'turn') {
    const exactSelf =
      input.expectedTurnId !== undefined
        ? selfRows.filter((row) => row.turnId === input.expectedTurnId)
        : [];
    const exactSubtasks =
      input.expectedSubtaskTurnIds !== undefined && input.expectedSubtaskTurnIds.size > 0
        ? subtaskRows.filter((row) => input.expectedSubtaskTurnIds!.has(row.turnId))
        : [];
    if (exactSelf.length > 0 || exactSubtasks.length > 0) {
      const seenSubtaskRows = new Set(exactSubtasks);
      const spanSubtasks =
        span === undefined
          ? []
          : subtaskRows.filter(
              (row) => !seenSubtaskRows.has(row) && inSpan(row, span, nextStart, now),
            );
      const matched = [...exactSelf, ...exactSubtasks, ...spanSubtasks];
      return {
        ...base,
        match: 'exact',
        credits: spendOf(matched),
        transactions: transactionsOf(matched),
        settling: spanSettling,
      };
    }
  }

  if (span !== undefined) {
    const matchedSelf = selfRows.filter(
      (row) => !input.otherTurnIds?.has(row.turnId) && inSpan(row, span, nextStart, now),
    );
    const matchedSubtasks = subtaskRows.filter((row) => inSpan(row, span, nextStart, now));
    const matched = [...matchedSelf, ...matchedSubtasks];
    return {
      ...base,
      match: 'span',
      credits: spendOf(matched),
      transactions: transactionsOf(matched),
      settling: spanSettling,
    };
  }

  if (input.mergeMode === 'turn' && input.self !== undefined && !input.self.truncated) {
    const rank =
      input.siteTurns !== undefined
        ? selfRows.length === input.siteTurns.length
          ? input.siteTurns.indexOf(input.turn)
          : -1
        : (input.turnCount ?? 0) > 0 && selfRows.length === input.turnCount
          ? input.turn - 1
          : -1;
    if (rank >= 0) {
      const ascending = [...selfRows].sort((a, b) => a.epochMs - b.epochMs);
      const hit = ascending[rank];
      return {
        ...base,
        match: 'index',
        credits: hit === undefined ? 0 : spendOf([hit]),
        transactions: hit?.transactions ?? 0,
      };
    }
  }

  return base;
}

export interface BillingLedgerDeps {
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly turnHistory: (sessionId: string) => Promise<TurnHistory | undefined>;
  readonly billingIds: (sessionId: string) => BillingIds;
  readonly logger?: LoggerLike;
}

export interface TurnBillingParams {
  readonly siteId?: SiteId;
  readonly sessionId: string;
  readonly turn: number;
  readonly force?: boolean;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
}

const ERROR_TEXT = {
  SITE_UNAVAILABLE: '该站点的运行时不可用。',
  SESSION_INVALID: '缺少有效的会话或轮次参数。',
  NOT_BILLED: '该会话还没有计费记录。',
  LEDGER_UNAVAILABLE: '账单读取失败，稍后自动重试。',
} as const;

interface CandidateResult {
  readonly siteId: SiteId;
  readonly accountId?: string;
  readonly accountLabel?: string;
  readonly runtime: SiteRuntime;
  readonly self?: BillingLedger;
  readonly subtasks: readonly (BillingLedger | undefined)[];
  readonly fetched: boolean;
  /** 3 = matched this exact turn/span, 2 = has ledger rows, 1 = valid empty ledger (free model), 0 = read failed. */
  readonly rank: 0 | 1 | 2 | 3;
}

export async function readTurnBilling(
  deps: BillingLedgerDeps,
  params: TurnBillingParams,
): Promise<TurnBillingResponse> {
  const failure = (code: keyof typeof ERROR_TEXT, extra?: Partial<TurnBillingResponse>) => ({
    ok: true as const,
    siteId: params.siteId ?? SITE_CN,
    sessionId: params.sessionId,
    turn: params.turn,
    mergeMode: 'turn' as const,
    match: 'none' as const,
    credits: 0,
    transactions: 0,
    subtaskCount: 0,
    settling: false,
    session: { credits: 0, rows: 0 },
    fetchedAt: Date.now(),
    error: { code, message: ERROR_TEXT[code], retryable: code === 'LEDGER_UNAVAILABLE' },
    ...extra,
  });

  if (!params.sessionId || !Number.isSafeInteger(params.turn) || params.turn <= 0) {
    return failure('SESSION_INVALID');
  }
  const ids = deps.billingIds(params.sessionId);
  if (ids.root === undefined) return failure('NOT_BILLED');

  const history = await deps.turnHistory(params.sessionId).catch(() => undefined);
  const turnSites = history?.turnSites?.get(params.turn);
  // When the session's own log metadata is available, require this exact turn to belong
  // to QwenWork. This blocks third-party sessions, mixed-provider turns, and inherited
  // parent turns inside side/rewind forks from querying this session's ledger.
  if (history?.turnSites !== undefined && (turnSites === undefined || turnSites.length === 0)) {
    return failure('NOT_BILLED');
  }
  const baseSpans = history?.spans ?? [];
  const hasClientWindow =
    params.startedAtMs !== undefined &&
    params.endedAtMs !== undefined &&
    Number.isFinite(params.startedAtMs) &&
    Number.isFinite(params.endedAtMs) &&
    params.startedAtMs >= 1e11 &&
    params.endedAtMs >= params.startedAtMs;
  const spans =
    baseSpans.some((entry) => entry.turn === params.turn) || !hasClientWindow
      ? baseSpans
      : [
          ...baseSpans,
          { turn: params.turn, startedAt: params.startedAtMs!, endedAt: params.endedAtMs! },
        ].sort((a, b) => a.turn - b.turn);

  const span = spans.find((entry) => entry.turn === params.turn);
  const boundSite = params.siteId ?? ids.siteId;
  const preferred = boundSite ?? SITE_CN;
  const candidates =
    turnSites !== undefined && turnSites.length > 0
      ? params.siteId !== undefined && turnSites.includes(params.siteId)
        ? [params.siteId]
        : [...turnSites]
      : boundSite === undefined
        ? [preferred, ...[...deps.runtimes.keys()].filter((site) => site !== preferred)]
        : [preferred];

  let best: CandidateResult | undefined;
  for (const siteId of candidates) {
    const runtime = deps.runtimes.get(siteId);
    if (runtime === undefined) continue;
    const siteMergeMode = runtime.config().billing.mergeMode;
    const siteExpectedTurnId =
      siteMergeMode === 'turn'
        ? deterministicTurnRequestId(siteId, ids.root, params.sessionId, params.turn)
        : undefined;
    const siteExpectedSubtaskTurnIds =
      siteMergeMode === 'turn' && ids.subtasks.length > 0
        ? new Set(
            ids.subtasks
              .map((subId) =>
                deterministicTurnRequestId(siteId, subId, params.sessionId, params.turn),
              )
              .filter((value): value is string => value !== undefined),
          )
        : undefined;

    // Ensure the runtime has synced saved accounts before enumerating candidates.
    if (typeof runtime.hasCredential === 'function') {
      await runtime.hasCredential().catch(() => false);
    }
    const knownAccountIds =
      typeof runtime.listAccountIds === 'function' ? runtime.listAccountIds() : [];
    const activeId =
      typeof runtime.activeAccountId === 'function'
        ? (runtime.activeAccountId() ?? undefined)
        : undefined;
    const preferredAccountId = ids.siteId === siteId ? ids.accountId : undefined;
    const accountCandidates: (string | undefined)[] = [];
    const pushAccount = (id: string | undefined) => {
      if (id !== undefined && !accountCandidates.includes(id)) accountCandidates.push(id);
    };
    pushAccount(preferredAccountId);
    pushAccount(activeId);
    for (const id of knownAccountIds) pushAccount(id);
    if (accountCandidates.length === 0) accountCandidates.push(undefined);

    for (const accountId of accountCandidates) {
      let ledgers: Map<string, BillingLedger | undefined>;
      try {
        ledgers = await runtime.readBillingLedgers(
          [ids.root, ...ids.subtasks],
          {
            force: params.force === true,
            ...(span !== undefined && Number.isFinite(span.startedAt)
              ? { olderThanMs: span.startedAt - SLACK_BEFORE_MS }
              : {}),
          },
          accountId,
        );
      } catch (error) {
        deps.logger?.warn?.('dsh-qwenwork-connect: 读取会话账单失败', error);
        ledgers = new Map();
      }
      const self = ledgers.get(ids.root) ?? runtime.cachedBillingLedger(ids.root, accountId);
      const subtasks = ids.subtasks.map(
        (id) => ledgers.get(id) ?? runtime.cachedBillingLedger(id, accountId),
      );
      const allRows = [...(self?.rows ?? []), ...subtasks.flatMap((ledger) => ledger?.rows ?? [])];
      const rowCount = allRows.length;
      const matchesExactTurn =
        (siteExpectedTurnId !== undefined &&
          (self?.rows ?? []).some((row) => row.turnId === siteExpectedTurnId)) ||
        (siteExpectedSubtaskTurnIds !== undefined &&
          subtasks.some((ledger) =>
            (ledger?.rows ?? []).some((row) => siteExpectedSubtaskTurnIds.has(row.turnId)),
          ));
      const matchesSpan =
        span !== undefined &&
        allRows.some((row) => inSpan(row, span, nextSpanStart(spans, span), Date.now()));
      const rank: 0 | 1 | 2 | 3 =
        matchesExactTurn || matchesSpan ? 3 : rowCount > 0 ? 2 : self !== undefined ? 1 : 0;
      const resolvedAccountId =
        accountId ??
        (typeof runtime.activeAccountId === 'function'
          ? (runtime.activeAccountId() ?? undefined)
          : undefined);
      const accountLabel =
        resolvedAccountId !== undefined && typeof runtime.accountLabel === 'function'
          ? runtime.accountLabel(resolvedAccountId)
          : undefined;
      const current: CandidateResult = {
        siteId,
        ...(resolvedAccountId !== undefined ? { accountId: resolvedAccountId } : {}),
        ...(accountLabel !== undefined ? { accountLabel } : {}),
        runtime,
        self,
        subtasks,
        fetched: ledgers.get(ids.root) !== undefined,
        rank,
      };
      // Keep the highest-quality result; a valid empty cn ledger must never be replaced by an unauth intl error.
      if (best === undefined || current.rank > best.rank) best = current;
      if (rank === 3) break;
    }
    if (best?.rank === 3) break;
  }

  if (best === undefined) return failure('SITE_UNAVAILABLE', { siteId: preferred });
  const mergeMode = best.runtime.config().billing.mergeMode;
  if (best.self === undefined) {
    return failure('LEDGER_UNAVAILABLE', {
      siteId: best.siteId,
      mergeMode,
      subtaskCount: best.subtasks.length,
    });
  }

  const siteTurns =
    history?.turnSites === undefined
      ? undefined
      : [...history.turnSites.entries()]
          .filter(([, sites]) => sites.includes(best.siteId))
          .map(([turn]) => turn)
          .sort((a, b) => a - b);
  let expectedTurnId: string | undefined;
  let otherTurnIds: Set<string> | undefined;
  let expectedSubtaskTurnIds: Set<string> | undefined;
  if (mergeMode === 'turn') {
    expectedTurnId = deterministicTurnRequestId(
      best.siteId,
      ids.root,
      params.sessionId,
      params.turn,
    );
    const neighborTurns = new Set<number>();
    for (const entry of spans) {
      if (entry.turn !== params.turn) neighborTurns.add(entry.turn);
    }
    if (siteTurns !== undefined) {
      for (const turn of siteTurns) {
        if (turn !== params.turn) neighborTurns.add(turn);
      }
    }
    if (params.turn > 1) neighborTurns.add(params.turn - 1);
    neighborTurns.add(params.turn + 1);
    const others = new Set<string>();
    for (const otherTurn of neighborTurns) {
      const id = deterministicTurnRequestId(best.siteId, ids.root, params.sessionId, otherTurn);
      if (id !== undefined && id !== expectedTurnId) others.add(id);
    }
    if (others.size > 0) otherTurnIds = others;
    if (ids.subtasks.length > 0) {
      const subIds = new Set<string>();
      for (const subBillingId of ids.subtasks) {
        const id = deterministicTurnRequestId(
          best.siteId,
          subBillingId,
          params.sessionId,
          params.turn,
        );
        if (id !== undefined) subIds.add(id);
      }
      if (subIds.size > 0) expectedSubtaskTurnIds = subIds;
    }
  }
  const attribution = attributeTurn({
    turn: params.turn,
    spans,
    self: best.self,
    subtasks: best.subtasks,
    mergeMode,
    turnCount: history?.turnCount,
    ...(siteTurns === undefined ? {} : { siteTurns }),
    ...(expectedTurnId === undefined ? {} : { expectedTurnId }),
    ...(otherTurnIds === undefined ? {} : { otherTurnIds }),
    ...(expectedSubtaskTurnIds === undefined ? {} : { expectedSubtaskTurnIds }),
  });
  const failed = !best.fetched || best.subtasks.some((ledger) => ledger === undefined);

  return {
    ok: true,
    siteId: best.siteId,
    ...(best.accountId !== undefined ? { accountId: best.accountId } : {}),
    ...(best.accountLabel !== undefined ? { accountLabel: best.accountLabel } : {}),
    sessionId: params.sessionId,
    turn: params.turn,
    mergeMode,
    match: attribution.match,
    credits: attribution.credits,
    transactions: attribution.transactions,
    subtaskCount: best.subtasks.length,
    settling: attribution.settling,
    session: { credits: attribution.sessionCredits, rows: attribution.sessionRows },
    fetchedAt: Date.now(),
    ...(failed
      ? {
          error: {
            code: 'LEDGER_UNAVAILABLE',
            message: ERROR_TEXT.LEDGER_UNAVAILABLE,
            retryable: true,
          },
        }
      : {}),
  };
}
