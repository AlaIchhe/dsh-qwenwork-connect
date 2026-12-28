/**
 * QwenWork per-session credit ledger (web-parity account API on the site origin):
 * - GET {siteOrigin}/user/billings/sessions/{sessionUuid}?page_size&cursor
 *
 * Rows arrive oldest-first (chronological), capped at 10 rows per page, with
 * `turn_id` (matching the request's `x-mm-client-request-id`) and `turn_time`
 * timestamps, and are sorted newest-first after pagination.
 * Amounts use the ledger sign convention (negative = spent).
 *
 * Verified live against qwenwork.cn only; qwenwork.ai shares the preset path but
 * has not yet been exercised with a real intl account.
 */

import type { SitePreset } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asFiniteNumber, isRecord, unwrapAdapterData } from '../http.js';
import { type FetchLike, requestJson } from '../request.js';

export const BILLING_SESSIONS_PATH = '/user/billings/sessions';
export const BILLING_PAGE_SIZE = 50;
export const BILLING_MAX_PAGES = 20;
const BILLING_PAGE_DELAY_MS = 120;

export const billingSessionPath = (billingSessionId: string): string =>
  `${BILLING_SESSIONS_PATH}/${encodeURIComponent(billingSessionId)}`;

export interface BillingApiOptions {
  readonly origin: string;
  readonly site: SitePreset;
  readonly token: string;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface BillingLedgerRow {
  readonly turnId: string;
  readonly turnTime: string;
  readonly epochMs: number;
  readonly amount: number;
  readonly transactions: number;
}

export interface BillingLedger {
  readonly billingSessionId: string;
  /** Whole-session net spend in ledger sign convention (negative = spent). */
  readonly sessionAmount: number;
  readonly rows: readonly BillingLedgerRow[];
  readonly pages: number;
  readonly truncated: boolean;
}

export interface TurnCreditUsage {
  readonly billingSessionId: string;
  readonly turnId: string;
  /** Net credits consumed by this vendor turn (positive = spent). */
  readonly credits: number;
  readonly transactions: number;
  readonly transactionsAvailable: boolean;
  /** True while upstream still reports a zero/non-negative placeholder amount. */
  readonly pending: boolean;
}

export interface FetchLedgerOptions {
  readonly maxPages?: number;
  readonly pageDelayMs?: number;
  /** @deprecated Retained for caller compatibility; pagination walks oldest-first via cursor. */
  readonly olderThanMs?: number;
}

function platformTitle(): string {
  if (process.platform === 'win32') return 'Windows';
  if (process.platform === 'darwin') return 'macOS';
  return process.platform.charAt(0).toUpperCase() + process.platform.slice(1);
}

function billingHeaders(site: SitePreset, token: string): Record<string, string> {
  return {
    ...buildGatewayClientHeaders(site, { token }),
    'User-Agent': `QwenWork/${site.appVersion} (${platformTitle()}; ${process.arch})`,
    'x-client-source': 'desktop',
    'x-mule-language': site.id === 'intl' ? 'en-US' : 'zh-CN',
  };
}

function parseRow(item: unknown): BillingLedgerRow | undefined {
  if (!isRecord(item)) return undefined;
  const { turn_id: turnId, turn_time: turnTime } = item;
  const amount = asFiniteNumber(item.amount);
  if (typeof turnId !== 'string' || !turnId || typeof turnTime !== 'string' || amount === null) {
    return undefined;
  }
  const details = Array.isArray(item.details) ? item.details : [];
  let transactions = 0;
  for (const entry of details) {
    if (!isRecord(entry)) continue;
    transactions += asFiniteNumber(entry.transaction_count ?? entry.transactionCount) ?? 0;
  }
  const pagination = [item.details_pagination, item.detailsPagination].find(isRecord);
  const totalTransactions = asFiniteNumber(
    pagination?.total_transactions ?? pagination?.totalTransactions,
  );
  const transactionCount =
    totalTransactions !== null && totalTransactions >= 0 ? totalTransactions : transactions;
  return {
    turnId,
    turnTime,
    epochMs: Date.parse(turnTime),
    amount,
    transactions: transactionCount > 0 ? transactionCount : 1,
  };
}

function parseLedgerPage(payload: unknown) {
  const data = unwrapAdapterData(payload, 'billing.sessionTurns');
  const items = Array.isArray(data.items) ? data.items : [];
  const rows = items.map(parseRow).filter((row): row is BillingLedgerRow => row !== undefined);
  return {
    rows,
    sessionAmount: asFiniteNumber(data.session_amount ?? data.sessionAmount) ?? undefined,
    nextCursor:
      typeof data.next_cursor === 'string' && data.next_cursor !== ''
        ? data.next_cursor
        : undefined,
    hasMore: data.has_more === true,
  };
}

/**
 * Walk the session ledger until exhausted, bounded by `maxPages`.
 *
 * The vendor API returns rows oldest-first (chronological), and caps each
 * page to 10 rows regardless of `page_size`. Never stop early based on row
 * timestamps: the requested turn usually lives in a later page, not page 1.
 */
export async function fetchBillingLedger(
  options: BillingApiOptions,
  billingSessionId: string,
  fetchOptions: FetchLedgerOptions = {},
): Promise<BillingLedger> {
  const maxPages = Math.max(1, fetchOptions.maxPages ?? BILLING_MAX_PAGES);
  const delayMs = Math.max(0, fetchOptions.pageDelayMs ?? BILLING_PAGE_DELAY_MS);
  const base = billingSessionPath(billingSessionId);
  const rows: BillingLedgerRow[] = [];
  const seen = new Set<string>();
  let sessionAmount = 0;
  let cursor: string | undefined;
  let pages = 0;
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({ page_size: String(BILLING_PAGE_SIZE) });
    if (cursor !== undefined) query.set('cursor', cursor);
    const { data } = await requestJson({
      label: `GET ${base}`,
      operation: `读取账单 ${base}`,
      url: `${options.origin}${base}?${query}`,
      init: { method: 'GET', headers: billingHeaders(options.site, options.token) },
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
    const parsed = parseLedgerPage(data);
    if (parsed.sessionAmount !== undefined) sessionAmount = parsed.sessionAmount;
    pages += 1;
    for (const row of parsed.rows) {
      if (seen.has(row.turnId)) continue;
      seen.add(row.turnId);
      rows.push(row);
    }
    if (!parsed.hasMore || parsed.nextCursor === undefined || parsed.nextCursor === cursor) {
      break;
    }
    if (page + 1 >= maxPages) {
      truncated = true;
      break;
    }
    cursor = parsed.nextCursor;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    options.signal?.throwIfAborted();
  }

  rows.sort((a, b) => b.epochMs - a.epochMs);
  return { billingSessionId, sessionAmount, rows, pages, truncated };
}

/**
 * Native QwenWork per-turn credit contract:
 * GET {siteOrigin}/user/billings/sessions/{sessionUuid}/turns/{turnId}/details
 *
 * `transaction_amount` is a signed decimal string; negative with a non-zero
 * absolute value means settled spend, while 404/zero/positive means pending.
 */
export async function fetchTurnCreditUsage(
  options: BillingApiOptions,
  billingSessionId: string,
  turnId: string,
): Promise<TurnCreditUsage | null> {
  const path = `${billingSessionPath(billingSessionId)}/turns/${encodeURIComponent(turnId)}/details`;
  let data: unknown;
  try {
    ({ data } = await requestJson({
      label: `GET ${path}`,
      operation: `读取按轮积分 ${path}`,
      url: `${options.origin}${path}`,
      init: {
        method: 'GET',
        headers: billingHeaders(options.site, options.token),
        redirect: 'error',
      },
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs ?? 10_000,
      signal: options.signal,
    }));
  } catch (error) {
    if (error instanceof QwenError && error.status === 404) return null;
    throw error;
  }
  if (!isRecord(data) || data.code !== 'ok' || !isRecord(data.data)) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '按轮积分响应格式无效。');
  }
  const payload = data.data;
  if (payload.session_id !== billingSessionId || payload.turn_id !== turnId) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '按轮积分响应身份不匹配。');
  }
  const raw = payload.transaction_amount;
  if (
    (typeof raw !== 'string' && typeof raw !== 'number') ||
    String(raw).length > 64 ||
    !/^-?\d+(?:\.\d+)?$/.test(String(raw))
  ) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '按轮积分交易金额格式无效。');
  }
  const amount = Number(raw);
  const settled = String(raw).startsWith('-') && /[1-9]/.test(String(raw));
  const credits = settled ? -amount : 0;
  let transactions = 0;
  let transactionsAvailable = false;
  if (Array.isArray(payload.details) && payload.details.length > 0) {
    transactionsAvailable = true;
    for (const entry of payload.details) {
      const count = isRecord(entry)
        ? asFiniteNumber(entry.transaction_count ?? entry.transactionCount)
        : null;
      if (count === null || !Number.isSafeInteger(count) || count < 0) {
        transactionsAvailable = false;
        break;
      }
      transactions += count;
    }
  }
  const pagination = isRecord(payload.details_pagination)
    ? payload.details_pagination
    : isRecord(payload.detailsPagination)
      ? payload.detailsPagination
      : null;
  const totalTransactions =
    pagination === null
      ? null
      : asFiniteNumber(pagination.total_transactions ?? pagination.totalTransactions);
  if (
    totalTransactions !== null &&
    Number.isSafeInteger(totalTransactions) &&
    totalTransactions >= 0
  ) {
    transactions = totalTransactions;
    transactionsAvailable = true;
  } else if (
    pagination?.has_more === true ||
    pagination?.hasMore === true ||
    !Number.isSafeInteger(transactions)
  ) {
    transactionsAvailable = false;
  }
  return {
    billingSessionId,
    turnId,
    credits,
    transactions: transactionsAvailable ? transactions : 0,
    transactionsAvailable,
    pending: !settled,
  };
}
