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
      credits: spendOf(rows),
      transactions: transactionsOf(rows),
      settling,
      sessionCredits,
      sessionRows,
    },
  });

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
  LEDGER_UNAVAILABLE: '账单读取失败，稍后自动重试。',
} as const;

// Combine only snapshots for the same site and billing session. A turn ID is
// deterministic across accounts, so identical IDs here represent distinct costs.
function mergeLedgers(parts: readonly (BillingLedger | undefined)[]): BillingLedger | undefined {
  const ledgers = parts.filter((ledger) => ledger !== undefined);
  if (ledgers.length <= 1) return ledgers[0];
  return {
    billingSessionId: ledgers[0]!.billingSessionId,
    rows: ledgers.flatMap((ledger) => ledger.rows),
    sessionAmount: ledgers.reduce((sum, ledger) => sum + ledger.sessionAmount, 0),
    pages: ledgers.reduce((sum, ledger) => sum + ledger.pages, 0),
    truncated: ledgers.some((ledger) => ledger.truncated),
  };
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
  const ids = await deps.billingIds(params.sessionId);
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

  const root = ids.root;
  const subtaskIds = [...new Set(ids.subtasks)].filter((id) => id !== root);
  const read = {
    force: params.force === true,
    ...(span !== undefined && Number.isFinite(span.startedAt)
      ? { olderThanMs: span.startedAt - SLACK_BEFORE_MS }
      : {}),
  };
  let best: TurnBillingResponse | undefined;
  let bestRank = -1;
  for (const siteId of candidates) {
    const runtime = deps.runtimes.get(siteId);
    if (runtime === undefined) continue;
    const mergeMode = runtime.config().billing.mergeMode;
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
        const result = await runtime
          .readBillingLedgers([root, ...subtaskIds], read, accountId)
          .catch((error) => {
            deps.logger?.warn?.('dsh-qwenwork-connect: 读取会话账单失败', error);
            return {
              ledgers: new Map<string, BillingLedger | undefined>(),
              failures: new Map<string, unknown>([[root, error]]),
            };
          });
        for (const [id, error] of result.failures) {
          const fellBack = result.ledgers.get(id) !== undefined;
          deps.logger?.warn?.(
            fellBack
              ? 'dsh-qwenwork-connect: 账单实时读取失败，已回退到缓存快照'
              : 'dsh-qwenwork-connect: 账单实时读取失败，且没有可用的缓存快照',
            { siteId, accountId, billingSessionId: id, fallback: fellBack },
            error,
          );
        }
        const get = (id: string) =>
          result.ledgers.get(id) ?? runtime.cachedBillingLedger(id, accountId);
        const self = get(root);
        const subtasks = subtaskIds.map(get);
        const complete =
          !result.failures.has(root) &&
          self !== undefined &&
          subtaskIds.every(
            (id, index) => !result.failures.has(id) && subtasks[index] !== undefined,
          );
        return { accountId, self, subtasks, complete };
      }),
    );
    const self = mergeLedgers(snapshots.map((s) => s.self));
    if (!self) {
      best ??= failure('LEDGER_UNAVAILABLE', {
        siteId,
        mergeMode,
        subtaskCount: subtaskIds.length,
      });
      continue;
    }
    const subtasks = subtaskIds.map((_, i) => mergeLedgers(snapshots.map((s) => s.subtasks[i])));
    const { attribution, rows } = attributeWithRows({
      turn: params.turn,
      spans,
      self,
      subtasks,
      mergeMode,
      turnCount: history?.turnCount,
      ...turnKeys(siteId, root, subtaskIds, params, history, spans, mergeMode),
    });
    const complete = snapshots.every((s) => s.complete);
    const rank =
      (attribution.match === 'exact' ? 3 : rows.length ? 2 : attribution.sessionRows ? 1 : 0) * 2 +
      (complete ? 1 : 0);
    if (rank <= bestRank) continue;
    bestRank = rank;
    const matched = new Set(rows);
    const owners = snapshots.filter((s) =>
      [s.self, ...s.subtasks].some((ledger) => ledger?.rows.some((row) => matched.has(row))),
    );
    const accountId = owners.length === 1 ? owners[0]?.accountId : undefined;
    const accountLabel = owners
      .map((s) => s.accountId && (runtime.accountLabel?.(s.accountId) ?? s.accountId))
      .filter(Boolean)
      .join(' + ');
    // Any account ledger that was not read live (including a cached fallback) may hide
    // spend or inflate totals, so this turn is unconfirmed even when some rows matched.
    const failed = !complete;
    const incomplete = failed;
    best = {
      ok: true,
      siteId,
      ...(accountId !== undefined ? { accountId } : {}),
      ...(accountLabel ? { accountLabel } : {}),
      sessionId: params.sessionId,
      turn: params.turn,
      mergeMode,
      match: attribution.match,
      ...(incomplete ? { incomplete: true } : {}),
      credits: attribution.credits,
      transactions: attribution.transactions,
      subtaskCount: subtasks.length,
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
    if (attribution.match === 'exact' && complete) break;
  }
  return best ?? failure('SITE_UNAVAILABLE', { siteId: preferred });
}

function turnKeys(
  siteId: SiteId,
  root: string,
  subtasks: readonly string[],
  params: TurnBillingParams,
  history: TurnHistory | undefined,
  spans: readonly TurnSpan[],
  mergeMode: AttributionInput['mergeMode'],
) {
  if (mergeMode !== 'turn') return {};
  const siteTurns =
    history?.turnSites === undefined
      ? undefined
      : [...history.turnSites.entries()]
          .filter(([, sites]) => sites.includes(siteId))
          .map(([turn]) => turn)
          .sort((a, b) => a - b);
  const expectedTurnId = deterministicTurnRequestId(siteId, root, params.sessionId, params.turn);
  const neighborTurns = new Set(siteTurns);
  for (const entry of spans) neighborTurns.add(entry.turn);
  if (params.turn > 1) neighborTurns.add(params.turn - 1);
  neighborTurns.add(params.turn + 1);
  neighborTurns.delete(params.turn);
  const otherTurnIds = new Set<string>();
  for (const turn of neighborTurns) {
    const id = deterministicTurnRequestId(siteId, root, params.sessionId, turn);
    if (id !== undefined && id !== expectedTurnId) otherTurnIds.add(id);
  }
  const expectedSubtaskTurnIds = new Set<string>();
  for (const subtask of subtasks) {
    const id = deterministicTurnRequestId(siteId, subtask, params.sessionId, params.turn);
    if (id !== undefined) expectedSubtaskTurnIds.add(id);
  }
  return { siteTurns, expectedTurnId, otherTurnIds, expectedSubtaskTurnIds };
}
