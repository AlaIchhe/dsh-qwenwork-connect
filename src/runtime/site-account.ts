import {
  type AccountOverview,
  fetchAccountOverview,
  fetchEnterpriseDataPolicy,
  updateDataPolicySetting,
} from '../protocol/account/account-api.js';
import type { DataPolicyMode, DataPolicyState } from '../shared/contracts.js';
import type { SiteCredentials } from './site-credentials.js';

const CREDIT_BASELINE_SEED = 2000;

/** Normal reads share work. A forced read supersedes older writers, not their callers. */
class TimedValue<T> {
  private expiresAt = 0;
  private pending?: Promise<T>;
  private cached?: T;

  constructor(private readonly ttlMs: number) {}

  get last(): T | undefined {
    return this.cached;
  }

  replace(value?: T): void {
    this.pending = undefined;
    this.cached = value;
    this.expiresAt = Date.now() + this.ttlMs;
  }

  async read(force: boolean, load: (isCurrent: () => boolean) => Promise<T>): Promise<T> {
    if (!force) {
      if (this.pending) return this.pending;
      if (this.cached !== undefined && Date.now() < this.expiresAt) return this.cached;
    }
    // Publish the pending promise before a loader can call isCurrent().
    const run: Promise<T> = Promise.resolve().then(() => load(() => this.pending === run));
    this.pending = run;
    try {
      const value = await run;
      if (this.pending === run) this.replace(value);
      return value;
    } finally {
      if (this.pending === run) this.pending = undefined;
    }
  }
}

/** A new instance is created for each identity. No shared balances or policy fallback. */
export class SiteAccount {
  private readonly overview = new TimedValue<AccountOverview>(10_000);
  private readonly policy = new TimedValue<DataPolicyState | null>(60_000);
  private readonly scope = new AbortController();
  private maxObservedCredits = 0;

  constructor(private readonly credentials: SiteCredentials) {}

  dispose(): void {
    this.scope.abort();
    this.overview.replace();
    this.policy.replace();
  }

  creditBaseline({ quota }: AccountOverview): number {
    return quota.total !== null && quota.total > 0
      ? quota.total
      : Math.max(CREDIT_BASELINE_SEED, this.maxObservedCredits, quota.remaining ?? 0);
  }

  fetchOverview(force: boolean): Promise<AccountOverview> {
    const { signal } = this.scope;
    return this.overview.read(force, async (isCurrent) => {
      const cred = await this.credentials.getValidCredential();
      signal.throwIfAborted();
      const overview = await fetchAccountOverview({ ...this.credentials.gateway(cred), signal });
      if (isCurrent()) {
        await this.credentials
          .persistAccountIdentity(cred.token, overview.user)
          .catch(() => undefined);
      }
      if (isCurrent()) {
        this.maxObservedCredits = Math.max(this.maxObservedCredits, overview.quota.remaining ?? 0);
      }
      return overview;
    });
  }

  async updatePolicy(mode: DataPolicyMode, signal?: AbortSignal): Promise<DataPolicyState> {
    const cred = await this.credentials.getValidCredential();
    const scope = this.scope.signal;
    scope.throwIfAborted();
    const updated = await updateDataPolicySetting({
      ...this.credentials.gateway(cred),
      mode,
      signal: signal ? AbortSignal.any([scope, signal]) : scope,
    });
    scope.throwIfAborted();
    this.policy.replace(updated);
    this.overview.replace();
    return updated;
  }

  async resolvePolicy(
    overview: AccountOverview,
    force: boolean,
  ): Promise<DataPolicyState | undefined> {
    if (!overview.user.isBiz) {
      return overview.dataSharingMode === undefined
        ? undefined
        : {
            mode: overview.dataSharingMode,
            modifiable: true,
            userType: 'personal',
          };
    }
    try {
      const policy = await this.policy.read(force, async () => {
        const cred = await this.credentials.getValidCredential();
        const { signal } = this.scope;
        signal.throwIfAborted();
        return fetchEnterpriseDataPolicy({ ...this.credentials.gateway(cred), signal });
      });
      return policy ?? undefined;
    } catch {
      return this.policy.last ?? undefined;
    }
  }
}
