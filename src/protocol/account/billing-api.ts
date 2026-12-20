/**
 * QwenWork per-session credit ledger (web-parity account API, not `/api/v1/adapter`):
 * - GET {siteOrigin}/user/billings/sessions/{billingSessionId}?page_size&cursor
 *
 * The ledger is newest-first and keeps settling: a turn's row amount can grow after
 * the request finished, and its `turn_id` is vendor-issued (it cannot be reproduced
 * client-side — verified 2026-12-20 against the deterministic request-id form).
 * Attribution therefore happens host-side on `turn_time`, never by id guessing.
 *
 * Origin + headers verified 2026-12-20 with the DSH desktop token on qwenwork.cn **only**:
 * the intl preset points the same paths at qwenwork.ai, but no real intl account has
 * exercised them (see CHANGELOG 「验证范围」).
 */

import type { SitePreset } from '../../shared/sites.js';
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
  /** Parsed `turn_time`; NaN when the vendor sent an unreadable stamp. */
  readonly epochMs: number;
  readonly amount: number;
  readonly transactions: number;
  readonly modelTiers: readonly string[];
  readonly prompt?: string;
}

export interface BillingLedger {
  readonly billingSessionId: string;
  /** Vendor `session_amount`: whole-session net spend, ledger sign (negative = spent). */
  readonly sessionAmount: number;
  readonly rows: readonly BillingLedgerRow[];
  readonly pages: number;
  /** True when the walk stopped before the end of the ledger. */
  readonly truncated: boolean;
}

export interface FetchLedgerOptions {
  readonly maxPages?: number;
  readonly pageDelayMs?: number;
  /**
   * Stop once a page contains a row older than this instant. Rows arrive newest-first,
   * so a caller that only needs one turn's span avoids paging the whole history.
   */
  readonly olderThanMs?: number;
}

function platformTitle(): string {
  switch (process.platform) {
    case 'win32':
      return 'Windows';
    case 'darwin':
      return 'macOS';
    default:
      return process.platform.charAt(0).toUpperCase() + process.platform.slice(1);
  }
}

function billingHeaders(site: SitePreset, token: string): Record<string, string> {
  return {
    ...buildGatewayClientHeaders(site, { token }),
    // The site origin gates its account API on the desktop app UA form.
    'User-Agent': `QwenWork/${site.appVersion} (${platformTitle()}; ${process.arch})`,
    'x-client-source': 'desktop',
    'x-mule-language': 'zh-CN',
  };
}

async function billingGet(options: BillingApiOptions, pathWithQuery: string): Promise<unknown> {
  const { origin, site, token, fetchImpl, timeoutMs, signal } = options;
  const { data } = await requestJson({
    label: `GET ${pathWithQuery.split('?')[0]}`,
    operation: `读取账单 ${pathWithQuery.split('?')[0]}`,
    url: `${origin}${pathWithQuery}`,
    init: { method: 'GET', headers: billingHeaders(site, token) },
    fetchImpl,
    timeoutMs,
    signal,
  });
  return data;
}

function parseRow(item: unknown): BillingLedgerRow | undefined {
  if (!isRecord(item)) return undefined;
  const turnId = item.turn_id;
  const turnTime = item.turn_time;
  if (typeof turnId !== 'string' || turnId === '') return undefined;
  if (typeof turnTime !== 'string') return undefined;
  const amount = asFiniteNumber(item.amount);
  if (amount === null) return undefined;

  const details = Array.isArray(item.details) ? item.details : [];
  let transactions = 0;
  const tiers = new Set<string>();
  for (const entry of details) {
    if (!isRecord(entry)) continue;
    transactions += asFiniteNumber(entry.transaction_count ?? entry.transactionCount) ?? 0;
    const entryTiers = Array.isArray(entry.model_tiers)
      ? entry.model_tiers
      : Array.isArray(entry.modelTiers)
        ? entry.modelTiers
        : [];
    for (const tier of entryTiers) if (typeof tier === 'string' && tier !== '') tiers.add(tier);
  }
  if (transactions === 0) transactions = 1;

  const prompt = typeof item.prompt === 'string' && item.prompt !== '' ? item.prompt : undefined;
  return {
    turnId,
    turnTime,
    epochMs: Date.parse(turnTime),
    amount,
    transactions,
    modelTiers: [...tiers],
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

function parseLedgerPage(payload: unknown) {
  const data = unwrapAdapterData(payload, 'billing.sessionTurns');
  const items = Array.isArray(data.items) ? data.items : [];
  const rows = items.map(parseRow).filter((row): row is BillingLedgerRow => row !== undefined);
  return {
    rows,
    sessionAmount: asFiniteNumber(data.session_amount ?? data.sessionAmount) ?? 0,
    nextCursor:
      typeof data.next_cursor === 'string' && data.next_cursor !== ''
        ? data.next_cursor
        : undefined,
    hasMore: data.has_more === true,
    totalPage: asFiniteNumber(data.total_pages) ?? null,
  };
}

/** Walk the newest-first ledger until exhausted, the page guard trips, or `olderThanMs` is met. */
export async function fetchBillingLedger(
  options: BillingApiOptions,
  billingSessionId: string,
  fetchOptions: FetchLedgerOptions = {},
): Promise<BillingLedger> {
  const maxPages = Math.max(1, fetchOptions.maxPages ?? BILLING_MAX_PAGES);
  const delayMs = Math.max(0, fetchOptions.pageDelayMs ?? BILLING_PAGE_DELAY_MS);
  const base = billingSessionPath(billingSessionId);
  const rows: BillingLedgerRow[] = [];
  let sessionAmount = 0;
  let cursor: string | undefined;
  let pages = 0;
  let truncated = false;

  for (let page = 0; page < maxPages; page += 1) {
    const query = new URLSearchParams({ page_size: String(BILLING_PAGE_SIZE) });
    if (cursor !== undefined) query.set('cursor', cursor);
    const parsed = parseLedgerPage(await billingGet(options, `${base}?${query}`));
    sessionAmount = parsed.sessionAmount;
    pages += 1;
    for (const row of parsed.rows) {
      if (!rows.some((seen) => seen.turnId === row.turnId)) rows.push(row);
    }
    if (fetchOptions.olderThanMs !== undefined) {
      const oldest = rows.reduce(
        (min, row) => (Number.isFinite(row.epochMs) ? Math.min(min, row.epochMs) : min),
        Number.POSITIVE_INFINITY,
      );
      if (Number.isFinite(oldest) && oldest < fetchOptions.olderThanMs) {
        truncated = parsed.hasMore || rows.length === 0;
        break;
      }
    }
    if (!parsed.hasMore || parsed.nextCursor === undefined || parsed.nextCursor === cursor) break;
    cursor = parsed.nextCursor;
    if (page + 1 < maxPages && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    options.signal?.throwIfAborted();
  }

  if (pages >= maxPages && truncated !== true) {
    // A guard trip means the ledger may hold more rows than we read.
    truncated = true;
  }
  rows.sort((a, b) => b.epochMs - a.epochMs);
  return { billingSessionId, sessionAmount, rows, pages, truncated };
}
