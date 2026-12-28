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
import { ledgerFailure } from '../runtime/site-billing.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import {
  BILLING_SETTLE_WINDOW_MS,
  type PluginSettingsSnapshot,
  type TurnBillingMatch,
  type TurnBillingResponse,
} from '../shared/contracts.js';
import type { LoggerLike } from '../shared/logger.js';
import { SITE_CN, type SiteId } from '../shared/sites.js';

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
  /** Real DSH session IDs used by the native per-turn request IDs. */
  readonly native?: {
    readonly rootSessionId: string;
    readonly subtasks: readonly {
      readonly billingId: string;
      readonly siteId: SiteId;
      readonly sessionId: string;
      readonly turn: number;
      readonly rootTurn: number;
    }[];
  };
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

function totalsOf(rows: readonly BillingLedgerRow[]): {
  readonly credits: number;
  readonly transactions: number;
} {
  let credits = 0;
  let transactions = 0;
  for (const row of rows) {
    credits -= row.amount;
    transactions += row.transactions;
  }
  return { credits, transactions };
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
  const slackEnd = rawEnd + SLACK_AFTER_MS;
  const end = nextStart === undefined ? slackEnd : Math.min(slackEnd, nextStart - SLACK_BEFORE_MS);
  return row.epochMs >= span.startedAt - SLACK_BEFORE_MS && row.epochMs <= end;
}

export function attributeTurn(input: AttributionInput): Attribution {
  return attributeWithRows(input).attribution;
}

function attributeWithRows(input: AttributionInput) {
  const now = input.now ?? Date.now();
  const selfRows = input.self?.rows ?? [];
  const subtaskLedgers = (input.subtasks ?? []).filter(
    (ledger): ledger is BillingLedger => ledger !== undefined,
  );
  const subtaskRows = subtaskLedgers.flatMap((ledger) => ledger.rows);
  const allLedgers = input.self === undefined ? subtaskLedgers : [input.self, ...subtaskLedgers];
  const sessionCredits = allLedgers.reduce((sum, ledger) => sum - ledger.sessionAmount, 0);
  const sessionRows = allLedgers.reduce((sum, ledger) => sum + ledger.rows.length, 0);
  const result = (match: TurnBillingMatch, rows: BillingLedgerRow[], settling = false) => ({
    rows,
    attribution: {
      match,
      ...totalsOf(rows),
      settling,
      sessionCredits,
      sessionRows,
    },
  });

  const span = input.spans.find((entry) => entry.turn === input.turn);
  const nextStart = span === undefined ? undefined : nextSpanStart(input.spans, span);
  const spanEnd = span?.endedAt ?? nextStart;
  const spanSettling =
    span !== undefined && (spanEnd === undefined || now - spanEnd < BILLING_SETTLE_WINDOW_MS);

  if (input.mergeMode === 'turn') {
    const expectedSubtasks = input.expectedSubtaskTurnIds;
    const exactSelf =
      input.expectedTurnId === undefined
        ? []
        : selfRows.filter((row) => row.turnId === input.expectedTurnId);
    const exactSubtasks = expectedSubtasks?.size
      ? subtaskRows.filter((row) => expectedSubtasks.has(row.turnId))
      : [];
    if (exactSelf.length > 0 || exactSubtasks.length > 0) {
      const seenSubtaskRows = new Set(exactSubtasks);
      const spanSubtasks =
        span === undefined
          ? []
          : subtaskRows.filter(
              (row) => !seenSubtaskRows.has(row) && inSpan(row, span, nextStart, now),
            );
      return result('exact', [...exactSelf, ...exactSubtasks, ...spanSubtasks], spanSettling);
    }
  }

  if (span !== undefined) {
    const matchedSelf = selfRows.filter(
      (row) => !input.otherTurnIds?.has(row.turnId) && inSpan(row, span, nextStart, now),
    );
    const matchedSubtasks = subtaskRows.filter((row) => inSpan(row, span, nextStart, now));
    return result('span', [...matchedSelf, ...matchedSubtasks], spanSettling);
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
      if (hit !== undefined) return result('index', [hit]);
    }
  }

  return result('none', []);
}

export interface BillingLedgerDeps {
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly turnHistory: (sessionId: string) => Promise<TurnHistory | undefined>;
  readonly billingIds: (sessionId: string) => Promise<BillingIds> | BillingIds;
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
  LEDGER_UNAVAILABLE: '部分或全部账单读取失败。',
  LEDGER_DENIED: '账单访问被拒绝，请确认账号身份和权限后手动刷新。',
} as const;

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
  const ids = await deps.billingIds(params.sessionId);
  if (ids.root === undefined) return failure('NOT_BILLED');

  const history = await deps.turnHistory(params.sessionId).catch(() => undefined);
  const turnSites = history?.turnSites?.get(params.turn);
  // When the session's own log metadata is available, require this exact turn to belong
  // to QwenWork. This blocks third-party sessions, mixed-provider turns, and inherited
  // parent turns inside side/rewind forks from querying this session's ledger.
  if (history?.turnSites !== undefined && !turnSites?.length) {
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
  const candidates = turnSites?.length
    ? params.siteId !== undefined && turnSites.includes(params.siteId)
      ? [params.siteId]
      : [...turnSites]
    : boundSite === undefined
      ? [preferred, ...[...deps.runtimes.keys()].filter((site) => site !== preferred)]
      : [preferred];

  const root = ids.root;
  const now = Date.now();
  const spanEnd = span?.endedAt ?? (span === undefined ? undefined : nextSpanStart(spans, span));
  const spanSettling =
    span === undefined || spanEnd === undefined || now - spanEnd < BILLING_SETTLE_WINDOW_MS;
  let best: TurnBillingResponse | undefined;
  let bestRank = -1;
  let attempted = false;
  for (const siteId of candidates) {
    const runtime = deps.runtimes.get(siteId);
    if (runtime === undefined) continue;
    const mergeMode = runtime.config().billing.mergeMode;
    const rootTurnId = deterministicTurnRequestId(
      siteId,
      root,
      ids.native?.rootSessionId ?? params.sessionId,
      params.turn,
    );
    const subtasks = ids.native
      ? ids.native.subtasks
          .filter((row) => row.siteId === siteId && row.rootTurn === params.turn)
          .map(({ billingId, sessionId, turn }) => ({
            billingId,
            turnId: deterministicTurnRequestId(siteId, billingId, sessionId, turn),
          }))
      : [...new Set(ids.subtasks)]
          .filter((id) => id !== root)
          .map((billingId) => ({
            billingId,
            turnId: deterministicTurnRequestId(siteId, billingId, params.sessionId, params.turn),
          }));
    const targets = [
      { billingId: root, turnId: rootTurnId, scope: 'root' },
      ...subtasks.map((row) => ({ ...row, scope: 'subtask' })),
    ];
    attempted = true;
    // Sync the vault once before enumerating saved accounts. The current
    // binding alone cannot identify every request made earlier in this turn.
    await runtime.hasCredential?.().catch(() => false);
    const accounts = runtime.listAccountIds?.() ?? [];
    const boundAccount = ids.siteId === siteId ? ids.accountId : undefined;
    const accountIds = accounts.length
      ? accounts
      : [boundAccount ?? runtime.activeAccountId?.() ?? undefined];
    const snapshots = await Promise.all(
      accountIds.map(async (accountId) => {
        const outcomes = await Promise.all(
          targets.map(async (target) => {
            const { turnId } = target;
            if (turnId === undefined) {
              return { target, usage: null, failure: undefined };
            }
            try {
              const usage = await runtime.readTurnCreditUsage(
                target.billingId,
                turnId,
                accountId,
                params.force === true,
              );
              return { target, usage, failure: undefined };
            } catch (error) {
              return { target, usage: null, failure: ledgerFailure(error) };
            }
          }),
        );
        for (const outcome of outcomes) {
          if (outcome.failure === undefined) continue;
          deps.logger?.warn?.('dsh-qwenwork-connect: 账单实时读取失败', {
            siteId,
            scope: outcome.target.scope,
            status: outcome.failure.status,
            retryable: outcome.failure.retryable,
          });
        }
        return {
          accountId,
          outcomes,
          failures: outcomes
            .map((outcome) => outcome.failure)
            .filter((failure): failure is NonNullable<typeof failure> => failure !== undefined),
        };
      }),
    );
    const accounted = snapshots.flatMap((snapshot) =>
      snapshot.outcomes.flatMap((outcome) =>
        outcome.usage === null ? [] : [{ accountId: snapshot.accountId, usage: outcome.usage }],
      ),
    );
    const gaps = snapshots.flatMap((snapshot) => snapshot.failures);
    const denied = gaps.some((gap) => gap.denied);
    const retryable = gaps.some((gap) => gap.retryable);
    const errorCode = denied ? 'LEDGER_DENIED' : 'LEDGER_UNAVAILABLE';
    const complete = gaps.length === 0;
    const hasUsage = accounted.length > 0;
    const confirmed = accounted.some((entry) => !entry.usage.pending);
    const rank = (confirmed ? 8 : hasUsage ? 4 : 0) + (complete ? 2 : 0);
    const missingTarget =
      mergeMode === 'turn' &&
      targets.some(
        (target) =>
          target.turnId !== undefined &&
          !accounted.some((entry) => entry.usage.turnId === target.turnId),
      );
    const waiting = missingTarget && span !== undefined && spanSettling;
    // An owned turn with no upstream record is still unknown after polling stops.
    if (complete && !hasUsage && !waiting && !(missingTarget && turnSites?.includes(siteId))) {
      if (rank > bestRank) {
        bestRank = rank;
        best = failure('NOT_BILLED', { siteId, mergeMode });
      }
      continue;
    }
    const credits = accounted.reduce((sum, entry) => sum + entry.usage.credits, 0);
    const transactions = accounted.reduce((sum, entry) => sum + entry.usage.transactions, 0);
    const pending = accounted.some((entry) => entry.usage.pending);
    if (rank <= bestRank) continue;
    bestRank = rank;
    const owners = snapshots.filter((snapshot) =>
      snapshot.outcomes.some(
        (outcome) =>
          outcome.usage !== null && (outcome.usage.credits > 0 || outcome.usage.transactions > 0),
      ),
    );
    const accountId = owners.length === 1 ? owners[0]?.accountId : undefined;
    const accountLabel = owners
      .map((s) => s.accountId && (runtime.accountLabel?.(s.accountId) ?? s.accountId))
      .filter(Boolean)
      .join(' + ');
    // Do not present a partial sum as final if an account could not be read.
    best = {
      ok: true,
      siteId,
      ...(accountId !== undefined ? { accountId } : {}),
      ...(accountLabel ? { accountLabel } : {}),
      sessionId: params.sessionId,
      turn: params.turn,
      mergeMode,
      match: hasUsage ? 'exact' : 'none',
      credits,
      transactions,
      transactionsAvailable:
        hasUsage && accounted.every((entry) => entry.usage.transactionsAvailable),
      unconfirmed: pending || (complete && missingTarget),
      subtaskCount: subtasks.length,
      settling: complete && (waiting || (pending && spanSettling)),
      session: { credits: 0, rows: 0 },
      sessionTotalAvailable: false,
      fetchedAt: Date.now(),
      ...(!complete
        ? {
            incomplete: true,
            error: {
              code: errorCode,
              message: ERROR_TEXT[errorCode],
              retryable,
            },
          }
        : {}),
    };
    if (confirmed && complete) break;
  }
  if (best !== undefined) return best;
  return attempted
    ? failure('NOT_BILLED', { siteId: preferred })
    : failure('SITE_UNAVAILABLE', { siteId: preferred });
}
