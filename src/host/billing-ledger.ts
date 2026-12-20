/**
 * Turn attribution: fold vendor ledger rows (which are per-request or per-window, and whose
 * `turn_id` is vendor-issued) onto DSH turn numbers using wall-clock spans recorded while the
 * harness ran. Pure and injected — no services, no fetch — so the rules are unit-testable.
 *
 * Confidence ladder (surfaced to the UI as `match`):
 *  - `span`  — this turn's start (and usually end) were observed live; rows inside the span win.
 *  - `index` — no span for this turn, but the ledger holds exactly one row per turn in the
 *              session, so rank alignment is safe. Only with `mergeMode: 'turn'`.
 *  - `none`  — nothing trustworthy: show the session total, never a fabricated turn number.
 */

import type { BillingLedger, BillingLedgerRow } from '../protocol/account/billing-api.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import type {
  BillingRowDto,
  PluginSettingsSnapshot,
  TurnBillingMatch,
  TurnBillingResponse,
  TurnBillingSummary,
} from '../shared/contracts.js';
import { BILLING_SETTLE_WINDOW_MS } from '../shared/contracts.js';
import { SITE_CN, type SiteId } from '../shared/sites.js';
import type { LoggerLike } from './dsh-services.js';

/** A turn observed while this process ran. `endedAt` is absent while the turn is still open. */
export interface TurnSpan {
  readonly turn: number;
  readonly startedAt: number;
  readonly endedAt?: number;
}

export interface SubtaskSource {
  readonly billingSessionId: string;
  readonly label?: string;
  readonly ledger?: BillingLedger;
}

export interface AttributionInput {
  readonly turn: number;
  readonly spans: readonly TurnSpan[];
  readonly self?: BillingLedger;
  readonly subtasks?: readonly SubtaskSource[];
  readonly mergeMode: PluginSettingsSnapshot['billingMergeMode'];
  /** Number of `turn/start` events the session holds (spans may be unknown for old sessions). */
  readonly turnCount?: number;
  readonly now?: number;
  /** Build the row list and the per-turn breakdown. Off unless the caller needs the detail. */
  readonly detail?: boolean;
}

export interface Attribution {
  readonly match: TurnBillingMatch;
  readonly credits: number;
  readonly transactions: number;
  /** Ledger rows and per-turn totals; only present when `detail` was requested. */
  readonly rows?: readonly BillingRowDto[];
  readonly turns?: readonly TurnBillingSummary[];
  readonly settling: boolean;
  readonly sessionCredits: number;
  readonly sessionRows: number;
}

/** The vendor stamps rows after settlement; allow a little slop on both edges. */
const SLACK_BEFORE_MS = 2_000;
const SLACK_AFTER_MS = 5 * 60_000;

function spendOf(rows: readonly BillingLedgerRow[]): number {
  let credits = 0;
  for (const row of rows) credits -= row.amount;
  return credits;
}

function countTransactions(rows: readonly BillingLedgerRow[]): number {
  return rows.reduce((sum, row) => sum + row.transactions, 0);
}

function toDto(
  row: BillingLedgerRow,
  billingSessionId: string,
  scope: 'self' | 'subtask',
  label?: string,
): BillingRowDto {
  return {
    turnId: row.turnId,
    turnTime: row.turnTime,
    amount: row.amount,
    transactions: row.transactions,
    modelTiers: row.modelTiers,
    ...(row.prompt !== undefined ? { prompt: row.prompt } : {}),
    billingSessionId,
    scope,
    ...(label !== undefined ? { label } : {}),
  };
}

function spansOrdered(spans: readonly TurnSpan[]): TurnSpan[] {
  return [...spans].sort((a, b) => a.turn - b.turn);
}

/**
 * Row belongs to this span if it landed between start-slack and end-slack. The trailing
 * slack is clamped at the next observed span so a following turn's rows cannot leak back.
 */
function inSpan(row: BillingLedgerRow, span: TurnSpan, nextStart: number | undefined, now: number) {
  if (!Number.isFinite(row.epochMs)) return false;
  const rawEnd = span.endedAt ?? now;
  const end =
    nextStart === undefined
      ? rawEnd + SLACK_AFTER_MS
      : Math.min(rawEnd + SLACK_AFTER_MS, nextStart - SLACK_BEFORE_MS);
  return row.epochMs >= span.startedAt - SLACK_BEFORE_MS && row.epochMs <= end;
}

/** Start of the next known span after this one, if the log already observed one. */
function nextSpanStart(spans: readonly TurnSpan[], span: TurnSpan): number | undefined {
  let best: number | undefined;
  for (const other of spans) {
    if (other.turn === span.turn || other.startedAt <= span.startedAt) continue;
    if (best === undefined || other.startedAt < best) best = other.startedAt;
  }
  return best;
}

/** Assign every row whose timestamp is at or after a known span start; later spans win ties. */
function partition(spans: readonly TurnSpan[], rows: readonly BillingLedgerRow[]) {
  const byTurn = new Map<number, BillingLedgerRow[]>();
  const ordered = spansOrdered(spans);
  const firstStart = ordered[0]?.startedAt;
  for (const row of rows) {
    if (firstStart === undefined) break;
    if (!Number.isFinite(row.epochMs) || row.epochMs < firstStart - SLACK_BEFORE_MS) continue;
    let owner: TurnSpan | undefined;
    for (const span of ordered) {
      if (span.startedAt - SLACK_BEFORE_MS <= row.epochMs) {
        owner = span;
        continue;
      }
      break;
    }
    // A row newer than the last known span end still counts for that span only while open.
    if (owner === undefined) continue;
    if (owner.endedAt !== undefined && row.epochMs > owner.endedAt + SLACK_AFTER_MS) continue;
    const bucket = byTurn.get(owner.turn);
    if (bucket) bucket.push(row);
    else byTurn.set(owner.turn, [row]);
  }
  return byTurn;
}

function summarizeTurns(
  byTurn: ReadonlyMap<number, readonly BillingLedgerRow[]>,
): TurnBillingSummary[] {
  return [...byTurn.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([turn, rows]) => ({
      turn,
      credits: spendOf(rows),
      transactions: countTransactions(rows),
    }));
}

export function attributeTurn(input: AttributionInput): Attribution {
  const now = input.now ?? Date.now();
  const selfRows = input.self?.rows ?? [];
  const selfId = input.self?.billingSessionId ?? '';
  const selfAmount = input.self?.sessionAmount ?? 0;
  const subtasks = input.subtasks ?? [];
  const subtaskRows = subtasks.flatMap((entry) =>
    (entry.ledger?.rows ?? []).map((row) => ({ row, entry })),
  );

  const span = input.spans.find((entry) => entry.turn === input.turn);
  const detail = input.detail === true;
  const base: Attribution = {
    match: 'none',
    credits: 0,
    transactions: 0,
    settling: false,
    sessionCredits: -selfAmount,
    sessionRows: selfRows.length,
  };

  if (span !== undefined) {
    const nextStart = nextSpanStart(input.spans, span);
    const own = selfRows.filter((row) => inSpan(row, span, nextStart, now));
    const folded = subtaskRows.filter(({ row }) => inSpan(row, span, nextStart, now));
    const closedAt = span.endedAt ?? nextStart;
    return {
      ...base,
      match: 'span',
      credits: spendOf([...own, ...folded.map(({ row }) => row)]),
      transactions: countTransactions(own) + countTransactions(folded.map(({ row }) => row)),
      ...(detail
        ? {
            rows: [
              ...own.map((row) => toDto(row, selfId, 'self')),
              ...folded.map(({ row, entry }) =>
                toDto(row, entry.billingSessionId, 'subtask', entry.label),
              ),
            ],
            turns: summarizeTurns(
              partition(input.spans, [...selfRows, ...subtaskRows.map(({ row }) => row)]),
            ),
          }
        : {}),
      settling: closedAt === undefined || now - closedAt < BILLING_SETTLE_WINDOW_MS,
    };
  }

  // No span for this turn: order alignment is only honest one row per turn, complete ledger.
  const total = input.turnCount ?? 0;
  const complete = input.self !== undefined && !input.self.truncated;
  const alignable =
    input.mergeMode === 'turn' && complete && total > 0 && selfRows.length === total;
  if (alignable) {
    const ascending = [...selfRows].sort((a, b) => a.epochMs - b.epochMs);
    const hit = ascending[input.turn - 1];
    return {
      ...base,
      match: 'index',
      credits: hit !== undefined ? spendOf([hit]) : 0,
      transactions: hit?.transactions ?? 0,
      ...(detail
        ? {
            rows: hit !== undefined ? [toDto(hit, selfId, 'self')] : [],
            turns: ascending.map((row, index) => ({
              turn: index + 1,
              credits: spendOf([row]),
              transactions: row.transactions,
            })),
          }
        : {}),
      settling: false,
    };
  }

  return base;
}

/**
 * Orchestration for the host route: resolve the DSH session's billing ids, read the
 * ledger through the runtime cache, and attribute it. Every failure degrades to a
 * `match: 'none'` response carrying `error` — the chat stream must never break on billing.
 */
export interface BillingLedgerDeps {
  readonly runtimes: ReadonlyMap<SiteId, SiteRuntime>;
  readonly turnSpans: (sessionId: string) => TurnSpan[];
  /**
   * Spans for turns this process never observed (before a restart or a hot reload),
   * recovered from the session log. Called only when the live span list misses the turn.
   */
  readonly recoverSpans?: (sessionId: string) => Promise<readonly TurnSpan[]>;
  readonly turnCount: (sessionId: string) => Promise<number | undefined>;
  readonly billingIds: (sessionId: string) => {
    readonly siteId?: SiteId;
    readonly root?: string;
    readonly subtasks: readonly { readonly billingId: string; readonly label?: string }[];
  };
  readonly logger?: LoggerLike;
}

export interface TurnBillingParams {
  /** Defaults to the site the session actually billed against. */
  readonly siteId?: SiteId;
  readonly sessionId: string;
  readonly turn: number;
  readonly force?: boolean;
  /**
   * Turn window as the UI saw it (`TurnLocation.start/end` event times, epoch ms).
   * Merged into the host's observed spans: it covers turns the host never saw a span for.
   */
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  /** Ask for the row list and per-turn breakdown (`?detail=1`); omitted from normal reads. */
  readonly detail?: boolean;
}

/**
 * Merge the UI-reported window for `turn` into the observed spans. The host's own start wins
 * when it has one; the client window fills the gap and is clamped so time stays monotonic.
 */
export function mergeTurnSpans(
  observed: readonly TurnSpan[],
  turn: number,
  client: TurnSpan | undefined,
): readonly TurnSpan[] {
  if (client === undefined) return observed;
  const own = observed.find((entry) => entry.turn === turn);
  if (own === undefined) return [...observed, client];
  const startedAt = Math.min(own.startedAt, client.startedAt);
  const ends = [own.endedAt, client.endedAt].filter(
    (value): value is number => value !== undefined,
  );
  const rawEnd = ends.length === 0 ? undefined : Math.max(...ends);
  const endedAt = rawEnd !== undefined && rawEnd >= startedAt ? rawEnd : undefined;
  return observed.map((entry) =>
    entry.turn === turn
      ? { ...entry, startedAt, ...(endedAt === undefined ? {} : { endedAt }) }
      : entry,
  );
}

/**
 * Union of two span lists by turn: earliest start, latest known end. Folds log-recovered
 * history under the spans observed live, so a restart cannot erase attribution windows.
 */
export function unionTurnSpans(
  observed: readonly TurnSpan[],
  recovered: readonly TurnSpan[],
): TurnSpan[] {
  if (recovered.length === 0) return [...observed];
  const byTurn = new Map<number, TurnSpan>();
  for (const entry of observed) byTurn.set(entry.turn, { ...entry });
  for (const entry of recovered) {
    const own = byTurn.get(entry.turn);
    if (own === undefined) {
      byTurn.set(entry.turn, { ...entry });
      continue;
    }
    const ends = [own.endedAt, entry.endedAt].filter(
      (value): value is number => value !== undefined,
    );
    byTurn.set(entry.turn, {
      turn: entry.turn,
      startedAt: Math.min(own.startedAt, entry.startedAt),
      ...(ends.length === 0 ? {} : { endedAt: Math.max(...ends) }),
    });
  }
  return [...byTurn.values()].sort((a, b) => a.turn - b.turn);
}

const ERROR_TEXT = {
  SITE_UNAVAILABLE: '该站点的运行时不可用。',
  SESSION_INVALID: '缺少有效的会话或轮次参数。',
  NOT_BILLED: '该会话还没有计费记录。',
  LEDGER_UNAVAILABLE: '账单读取失败，稍后自动重试。',
};

/**
 * The UI-reported turn window, or nothing usable. A start without an end would open a span
 * that later rows leak into, so both ends are required; the merge keeps the host's own start.
 */
function clientSpanOf(params: TurnBillingParams): TurnSpan | undefined {
  const start = params.startedAtMs;
  const end = params.endedAtMs;
  if (start === undefined || !Number.isFinite(start) || start < 1e11) return undefined;
  if (end === undefined || !Number.isFinite(end) || end < start) return undefined;
  return { turn: params.turn, startedAt: start, endedAt: end };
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

  if (params.sessionId === '' || !Number.isSafeInteger(params.turn) || params.turn <= 0) {
    return failure('SESSION_INVALID');
  }
  const ids = deps.billingIds(params.sessionId);
  if (ids.root === undefined) return failure('NOT_BILLED');

  const clientSpan = clientSpanOf(params);
  const observed = deps.turnSpans(params.sessionId);
  let spans = mergeTurnSpans(observed, params.turn, clientSpan);
  if (
    spans.some((entry) => entry.turn === params.turn) === false &&
    deps.recoverSpans !== undefined
  ) {
    // A session restored after a restart has no live spans, but its log still carries
    // the turn events with their timestamps, so attribution can be rebuilt on demand.
    const recovered = await deps.recoverSpans(params.sessionId).catch(() => [] as TurnSpan[]);
    spans = mergeTurnSpans(unionTurnSpans(observed, recovered), params.turn, clientSpan);
  }
  const span = spans.find((entry) => entry.turn === params.turn);
  const turnCount = span === undefined ? await deps.turnCount(params.sessionId) : undefined;
  const subtaskIds = ids.subtasks.map((entry) => entry.billingId);

  // A live binding names the site that billed. Without one the site is unknown, so
  // every configured runtime is tried until a ledger turns up with rows.
  const boundSite = params.siteId ?? ids.siteId;
  const preferred = boundSite ?? SITE_CN;
  const candidates =
    boundSite === undefined
      ? [preferred, ...[...deps.runtimes.keys()].filter((site) => site !== preferred)]
      : [preferred];

  let attempt:
    | {
        readonly siteId: SiteId;
        readonly runtime: SiteRuntime;
        readonly self: BillingLedger | undefined;
        readonly subtasks: SubtaskSource[];
        readonly fetched: boolean;
      }
    | undefined;

  for (const siteId of candidates) {
    const runtime = deps.runtimes.get(siteId);
    if (runtime === undefined) continue;
    let ledgers: Map<string, BillingLedger | undefined>;
    try {
      ledgers = await runtime.readBillingLedgers([ids.root, ...subtaskIds], {
        force: params.force === true,
        ...(span !== undefined && Number.isFinite(span.startedAt)
          ? { olderThanMs: span.startedAt - SLACK_BEFORE_MS }
          : {}),
      });
    } catch (error) {
      deps.logger?.warn?.('dsh-qwenwork-connect: 读取会话账单失败', error);
      ledgers = new Map();
    }
    const self = ledgers.get(ids.root) ?? runtime.cachedBillingLedger(ids.root);
    const subtasks: SubtaskSource[] = ids.subtasks.map((entry) => {
      const ledger = ledgers.get(entry.billingId) ?? runtime.cachedBillingLedger(entry.billingId);
      return {
        billingSessionId: entry.billingId,
        ...(entry.label === undefined ? {} : { label: entry.label }),
        ...(ledger === undefined ? {} : { ledger }),
      };
    });
    const rows =
      (self?.rows.length ?? 0) +
      subtasks.reduce((total, entry) => total + (entry.ledger?.rows.length ?? 0), 0);
    attempt = {
      siteId,
      runtime,
      self,
      subtasks,
      fetched: ledgers.get(ids.root) !== undefined,
    };
    if (rows > 0) break;
  }

  if (attempt === undefined) return failure('SITE_UNAVAILABLE', { siteId: preferred });
  const { siteId, runtime, self, subtasks, fetched } = attempt;
  const mergeMode = runtime.config().billing.mergeMode;

  if (self === undefined) {
    return failure('LEDGER_UNAVAILABLE', { mergeMode, subtaskCount: subtasks.length, siteId });
  }

  const attribution = attributeTurn({
    turn: params.turn,
    spans,
    self,
    subtasks,
    mergeMode,
    detail: params.detail === true,
    ...(turnCount === undefined ? {} : { turnCount }),
  });
  const failed = subtasks.some((entry) => entry.ledger === undefined) || !fetched;

  return {
    ok: true,
    siteId,
    sessionId: params.sessionId,
    turn: params.turn,
    mergeMode,
    match: attribution.match,
    credits: attribution.credits,
    transactions: attribution.transactions,
    ...(attribution.rows === undefined ? {} : { rows: attribution.rows }),
    ...(attribution.turns === undefined ? {} : { turns: attribution.turns }),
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
}
