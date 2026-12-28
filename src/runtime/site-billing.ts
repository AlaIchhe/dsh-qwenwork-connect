/**
 * Identity-scoped cache for vendor per-session credit ledgers.
 * Recreated on identity change so rows never cross accounts.
 */

import {
  BILLING_MAX_PAGES,
  type BillingLedger,
  fetchBillingLedger,
  fetchTurnCreditUsage,
  type TurnCreditUsage,
} from '../protocol/account/billing-api.js';
import { QwenError, QwenErrorCode } from '../protocol/errors.js';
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

/** Keep upstream text, tokens and request URLs out of diagnostics. */
export function ledgerFailure(error: unknown) {
  // Errors may cross a bundle boundary, where `instanceof` would lose the class.
  const cause =
    error instanceof QwenError || (typeof error === 'object' && error !== null)
      ? (error as Partial<QwenError>)
      : undefined;
  const status = typeof cause?.status === 'number' ? cause.status : undefined;
  const denied = status === 401 || status === 403 || cause?.code === QwenErrorCode.API_UNAUTHORIZED;
  const retryable =
    !denied &&
    (status === 408 ||
      status === 429 ||
      (status !== undefined && status >= 500) ||
      (cause?.retryable ?? true));
  return { status, denied, retryable };
}

export type LedgerFailure = ReturnType<typeof ledgerFailure>;

export interface LedgerReadResult {
  readonly ledgers: Map<string, BillingLedger | undefined>;
  readonly failures: ReadonlyMap<string, LedgerFailure>;
}

interface Entry {
  fetchedAt: number;
  ledger?: BillingLedger;
  pending?: Promise<BillingLedger>;
  controller?: AbortController;
  blocked?: { until: number; error: QwenError };
}

interface TurnEntry {
  fetchedAt: number;
  value: TurnCreditUsage | null;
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
  private readonly turnEntries = new Map<string, TurnEntry>();
  private readonly turnPending = new Map<string, Promise<TurnCreditUsage | null>>();
  private readonly turnQueue: Array<() => void> = [];
  private turnActive = 0;
  private turnBlocked?: { until: number; error: QwenError };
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
    this.turnEntries.clear();
    this.turnPending.clear();
    for (const wake of this.turnQueue.splice(0)) wake();
    this.turnBlocked = undefined;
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
    if (entry.pending) return entry.pending;
    if (
      entry.blocked &&
      entry.blocked.until > Date.now() &&
      (!read.force || entry.blocked.error.status === 429)
    ) {
      throw entry.blocked.error;
    }
    const cached = entry.ledger;
    if (cached !== undefined && !read.force) {
      if (Date.now() - entry.fetchedAt < this.ttlMs && covers(cached, read.maxPages)) {
        return cached;
      }
    }
    entry.blocked = undefined;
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
    const pending = task
      .catch((error: unknown) => {
        // A failed forced refresh must invalidate even an otherwise fresh TTL hit.
        entry.fetchedAt = 0;
        const failure = ledgerFailure(error);
        if (!failure.retryable) entry.ledger = undefined;
        if (error instanceof QwenError && (failure.denied || failure.status === 429)) {
          entry.blocked = {
            until: Date.now() + Math.max(30_000, error.retryAfterMs ?? 0),
            error: new QwenError(error.code, 'Billing temporarily blocked', {
              status: error.status,
              retryable: failure.retryable,
            }),
          };
        }
        throw error;
      })
      .finally(() => {
        this.scope.signal.removeEventListener('abort', onAbort);
        if (entry.pending === pending) {
          entry.pending = undefined;
          entry.controller = undefined;
        }
      });
    entry.pending = pending;
    const result = await pending;
    if (!controller.signal.aborted) {
      entry.blocked = undefined;
      entry.ledger = result;
      entry.fetchedAt = Date.now();
    }
    return result;
  }

  async ledgers(
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
  ): Promise<Map<string, BillingLedger | undefined>> {
    return (await this.ledgersDetailed(billingSessionIds, read)).ledgers;
  }

  async ledgersDetailed(
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
  ): Promise<LedgerReadResult> {
    const unique = [...new Set(billingSessionIds.filter(Boolean))];
    const failures = new Map<string, LedgerFailure>();
    const entries = await Promise.all(
      unique.map(async (id): Promise<[string, BillingLedger | undefined]> => {
        try {
          return [id, await this.ledger(id, read)];
        } catch (error) {
          const failure = ledgerFailure(error);
          failures.set(id, failure);
          return [id, failure.retryable ? this.last(id) : undefined];
        }
      }),
    );
    return { ledgers: new Map(entries), failures };
  }

  async turnUsage(
    billingSessionId: string,
    turnId: string,
    read: { readonly force?: boolean } = {},
  ): Promise<TurnCreditUsage | null> {
    const vendorId = normalizeDesktopSessionUuid(billingSessionId) ?? billingSessionId;
    const key = `${vendorId}\n${turnId}`;
    const pending = this.turnPending.get(key);
    if (pending) return pending;
    this.checkTurnRead(read.force);
    const entry = this.turnEntries.get(key);
    this.turnEntries.delete(key);
    if (!read.force && entry && Date.now() - entry.fetchedAt < this.ttlMs) {
      this.turnEntries.set(key, entry);
      return entry.value;
    }
    const task = this.loadTurn(key, vendorId, turnId);
    this.turnPending.set(key, task);
    try {
      return await task;
    } finally {
      this.turnPending.delete(key);
    }
  }

  private checkTurnRead(force = false) {
    this.scope.signal.throwIfAborted();
    const block = this.turnBlocked;
    if (!block) return;
    if (block.until > Date.now() && (!force || block.error.status === 429)) throw block.error;
    this.turnBlocked = undefined;
  }

  private async loadTurn(key: string, vendorId: string, turnId: string) {
    // Transfer the slot directly to the oldest waiter; don't race new arrivals.
    if (this.turnActive < 2) this.turnActive++;
    else await new Promise<void>((resolve) => this.turnQueue.push(resolve));
    try {
      this.checkTurnRead();
      const credential = await this.credentials.getValidCredential();
      this.checkTurnRead();
      const value = await fetchTurnCreditUsage(
        {
          origin: this.site.billing,
          site: this.site,
          token: credential.token,
          fetchImpl: this.credentials.fetchAt(this.site.billing),
          signal: this.scope.signal,
        },
        vendorId,
        turnId,
      );
      this.scope.signal.throwIfAborted();
      this.turnEntries.set(key, { value, fetchedAt: Date.now() });
      if (this.turnEntries.size > 100)
        this.turnEntries.delete(this.turnEntries.keys().next().value!);
      return value;
    } catch (error) {
      if (
        !this.scope.signal.aborted &&
        error instanceof QwenError &&
        error !== this.turnBlocked?.error &&
        (ledgerFailure(error).denied || error.status === 429)
      ) {
        this.blockTurnReads(error);
      }
      throw error;
    } finally {
      const wake = this.turnQueue.shift();
      if (wake) wake();
      else if (!this.scope.signal.aborted) this.turnActive--;
    }
  }

  private blockTurnReads(error: QwenError) {
    const current = this.turnBlocked;
    const until = Math.max(
      current?.until ?? 0,
      Date.now() + Math.max(30_000, error.retryAfterMs ?? 0),
    );
    this.turnBlocked = { until, error: current?.error.status === 429 ? current.error : error };
  }
}
