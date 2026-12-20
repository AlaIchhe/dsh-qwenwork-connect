/**
 * Cached reads of the vendor per-session credit ledger for one site identity.
 *
 * Rows settle after the fact and the endpoint is paginated, so the cache records how
 * deep a walk went: a later request that needs an older boundary re-reads instead of
 * attributing a turn against a truncated page set. An empty answer is held longer than
 * the normal TTL (a site that does not hold this session keeps not holding it), while
 * `force` bypasses both windows so a manual refresh really re-reads. One instance per
 * identity; a switched identity gets a fresh instance (no cross-account rows).
 */

import {
  type BillingLedger,
  type BillingLedgerRow,
  fetchBillingLedger,
} from '../protocol/account/billing-api.js';
import { normalizeDesktopSessionUuid } from '../protocol/maas/session-broker.js';
import { BILLING_CACHE_TTL_MS } from '../shared/contracts.js';
import type { SitePreset } from '../shared/sites.js';
import type { SiteCredentials } from './site-credentials.js';

export interface LedgerRead {
  /** Stop paging once a row older than this instant is seen (rows arrive newest-first). */
  readonly olderThanMs?: number;
  readonly maxPages?: number;
  readonly force?: boolean;
}

interface Entry {
  fetchedAt: number;
  /** Instant of the last read that came back with no rows at all. */
  emptyAt?: number;
  ledger?: BillingLedger;
  pending?: Promise<BillingLedger>;
  controller?: AbortController;
}

/** How long a zero-row answer is reused when the caller did not force a re-read. */
const EMPTY_REUSE_MS = 2 * 60_000;

function oldestRowMs(rows: readonly BillingLedgerRow[]): number {
  let oldest = Number.POSITIVE_INFINITY;
  for (const row of rows) {
    if (Number.isFinite(row.epochMs) && row.epochMs < oldest) oldest = row.epochMs;
  }
  return oldest;
}

function covered(ledger: BillingLedger, olderThanMs?: number): boolean {
  if (olderThanMs === undefined) return true;
  if (!ledger.truncated) return true;
  return oldestRowMs(ledger.rows) <= olderThanMs;
}

export class SiteBilling {
  private readonly entries = new Map<string, Entry>();
  private readonly scope = new AbortController();
  private readonly ttlMs: number;

  constructor(
    private readonly site: SitePreset,
    private readonly credentials: SiteCredentials,
    ttlMs = BILLING_CACHE_TTL_MS,
  ) {
    this.ttlMs = ttlMs;
  }

  dispose(): void {
    this.scope.abort();
    for (const entry of this.entries.values()) entry.controller?.abort();
    this.entries.clear();
  }

  entryOf(billingSessionId: string): Entry {
    let entry = this.entries.get(billingSessionId);
    if (!entry) {
      entry = { fetchedAt: 0 };
      this.entries.set(billingSessionId, entry);
    }
    return entry;
  }

  /** Last successful read, for degradation when the live call fails. */
  last(billingSessionId: string): BillingLedger | undefined {
    return this.entries.get(billingSessionId)?.ledger;
  }

  async ledger(billingSessionId: string, read: LedgerRead = {}): Promise<BillingLedger> {
    const entry = this.entryOf(billingSessionId);
    const now = Date.now();
    const cached = entry.ledger;
    if (cached !== undefined && !read.force) {
      const empty = cached.rows.length === 0;
      const within =
        now - entry.fetchedAt < (empty ? Math.max(this.ttlMs, EMPTY_REUSE_MS) : this.ttlMs);
      if (within && covered(cached, read.olderThanMs)) return cached;
    }
    if (entry.pending) return entry.pending;

    const controller = new AbortController();
    const onScopeAbort = () => controller.abort(this.scope.signal.reason);
    this.scope.signal.addEventListener('abort', onScopeAbort, { once: true });
    entry.controller = controller;
    const task = (async (): Promise<BillingLedger> => {
      const credential = await this.credentials.getValidCredential();
      this.scope.signal.throwIfAborted();
      // Rows are keyed by the vendor session uuid the MaaS broker created, never by
      // the DSH-side billing id; the same mapping the gateway used has to be applied
      // here or the read lands on an empty session (see normalizeDesktopSessionUuid).
      const vendorId = normalizeDesktopSessionUuid(billingSessionId) ?? billingSessionId;
      const ledger = await fetchBillingLedger(
        {
          origin: this.site.billing,
          site: this.site,
          token: credential.token,
          fetchImpl: this.credentials.fetchAt(this.site.billing),
          signal: controller.signal,
        },
        vendorId,
        {
          ...(read.olderThanMs !== undefined ? { olderThanMs: read.olderThanMs } : {}),
          ...(read.maxPages !== undefined ? { maxPages: read.maxPages } : {}),
        },
      );
      return { ...ledger, billingSessionId };
    })();
    const pending = task.finally(() => {
      this.scope.signal.removeEventListener('abort', onScopeAbort);
      if (entry.pending === pending) {
        entry.pending = undefined;
        entry.controller = undefined;
      }
    });
    entry.pending = pending;
    const ledger = await pending;
    // A dispose() during the walk must not repopulate the cache.
    if (!controller.signal.aborted) {
      entry.ledger = ledger;
      entry.fetchedAt = Date.now();
      entry.emptyAt = ledger.rows.length === 0 ? entry.fetchedAt : undefined;
    }
    return ledger;
  }

  /**
   * Parallel read across the root session and its delegated children. A failing id
   * degrades to its cached rows, and the caller sees `undefined` only when neither exists.
   */
  async ledgers(
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
  ): Promise<Map<string, BillingLedger | undefined>> {
    const unique = [...new Set(billingSessionIds.filter((id) => id !== ''))];
    const settled = await Promise.all(
      unique.map(async (id): Promise<[string, BillingLedger | undefined]> => {
        try {
          return [id, await this.ledger(id, read)];
        } catch {
          return [id, this.last(id)];
        }
      }),
    );
    return new Map(settled);
  }
}
