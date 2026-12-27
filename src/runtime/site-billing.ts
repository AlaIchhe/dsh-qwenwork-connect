/**
 * Identity-scoped cache for vendor per-session credit ledgers.
 * Recreated on identity change so rows never cross accounts.
 */

import {
  BILLING_MAX_PAGES,
  type BillingLedger,
  fetchBillingLedger,
} from '../protocol/account/billing-api.js';
import { normalizeDesktopSessionUuid } from '../protocol/maas/session-broker.js';
import { BILLING_CACHE_TTL_MS } from '../shared/contracts.js';
import type { SitePreset } from '../shared/sites.js';
import type { SiteCredentials } from './site-credentials.js';

export interface LedgerRead {
  /** @deprecated Retained for caller compatibility; pagination walks oldest-first via cursor. */
  readonly olderThanMs?: number;
  readonly maxPages?: number;
  readonly force?: boolean;
}

/** Result of reading root + subtask ledgers; failed ids may carry a cached fallback. */
export interface LedgerReadResult {
  readonly ledgers: Map<string, BillingLedger | undefined>;
  readonly failures: ReadonlyMap<string, unknown>;
}

interface Entry {
  fetchedAt: number;
  ledger?: BillingLedger;
  pending?: Promise<BillingLedger>;
  controller?: AbortController;
}

function covers(ledger: BillingLedger, maxPages?: number): boolean {
  if (!ledger.truncated) return true;
  // The vendor returns ledger pages oldest-first, so pagination only stops
  // early when hitting `maxPages`. Re-fetching within TTL at the same or lower
  // `maxPages` ceiling cannot retrieve newer pages, whereas a higher ceiling can.
  const requested = Math.max(1, maxPages ?? BILLING_MAX_PAGES);
  return requested <= ledger.pages;
}

export class SiteBilling {
  private readonly entries = new Map<string, Entry>();
  private readonly scope = new AbortController();

  constructor(
    private readonly site: SitePreset,
    private readonly credentials: SiteCredentials,
    private readonly ttlMs = BILLING_CACHE_TTL_MS,
  ) {}

  dispose(): void {
    this.scope.abort();
    for (const entry of this.entries.values()) entry.controller?.abort();
    this.entries.clear();
  }

  last(billingSessionId: string): BillingLedger | undefined {
    return this.entries.get(billingSessionId)?.ledger;
  }

  async ledger(billingSessionId: string, read: LedgerRead = {}): Promise<BillingLedger> {
    let entry = this.entries.get(billingSessionId);
    if (!entry) {
      entry = { fetchedAt: 0 };
      this.entries.set(billingSessionId, entry);
    }
    const cached = entry.ledger;
    if (cached !== undefined && !read.force) {
      if (Date.now() - entry.fetchedAt < this.ttlMs && covers(cached, read.maxPages)) {
        return cached;
      }
    }
    if (entry.pending) return entry.pending;

    const controller = new AbortController();
    const onAbort = () => controller.abort(this.scope.signal.reason);
    this.scope.signal.addEventListener('abort', onAbort, { once: true });
    entry.controller = controller;
    const task = (async (): Promise<BillingLedger> => {
      const credential = await this.credentials.getValidCredential();
      this.scope.signal.throwIfAborted();
      const vendorId = normalizeDesktopSessionUuid(billingSessionId) ?? billingSessionId;
      const result = await fetchBillingLedger(
        {
          origin: this.site.billing,
          site: this.site,
          token: credential.token,
          fetchImpl: this.credentials.fetchAt(this.site.billing),
          signal: controller.signal,
        },
        vendorId,
        {
          ...(read.olderThanMs === undefined ? {} : { olderThanMs: read.olderThanMs }),
          ...(read.maxPages === undefined ? {} : { maxPages: read.maxPages }),
        },
      );
      return { ...result, billingSessionId };
    })();
    const pending = task.finally(() => {
      this.scope.signal.removeEventListener('abort', onAbort);
      if (entry.pending === pending) {
        entry.pending = undefined;
        entry.controller = undefined;
      }
    });
    entry.pending = pending;
    const result = await pending;
    if (!controller.signal.aborted) {
      entry.ledger = result;
      entry.fetchedAt = Date.now();
    }
    return result;
  }

  /**
   * Read root + subtask ledgers in parallel; each failure falls back to its cached snapshot.
   *
   * A cached snapshot is indistinguishable from a live read by value alone, so failed ids
   * are returned in `failures`: callers must not treat a fallback as proof that this turn's
   * ledger was read.
   */
  async ledgers(
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
  ): Promise<LedgerReadResult> {
    const unique = [...new Set(billingSessionIds.filter(Boolean))];
    const failures = new Map<string, unknown>();
    const entries = await Promise.all(
      unique.map(async (id): Promise<[string, BillingLedger | undefined]> => {
        try {
          return [id, await this.ledger(id, read)];
        } catch (error) {
          failures.set(id, error);
          return [id, this.last(id)];
        }
      }),
    );
    return { ledgers: new Map(entries), failures };
  }
}
