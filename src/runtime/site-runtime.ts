/** Public per-site facade. Owns multi-account lifecycle, login transitions, and active-account coordination. */
import type { AccountOverview } from '../protocol/account/account-api.js';
import type { BillingLedger } from '../protocol/account/billing-api.js';
import {
  activateAccountInVault,
  activeAccountOf,
  asCredentialVaultStore,
  type CredentialStore,
  type CredentialVaultStore,
  findAccountInVault,
  getOrCreateMachineId,
  isCredentialVaultStore,
  isValidAccountId,
  normalizeAccountAlias,
  removeAccountInVault,
  renameAccountInVault,
  resolveGatewayOrigin,
  type SiteCredentialVault,
  type StoredAccountEntry,
  type StoredCredential,
  upsertAccountInVault,
} from '../protocol/auth/credentials.js';
import { createDeviceLoginSession } from '../protocol/auth/device-flow.js';
import type { SwitchIdentityTarget } from '../protocol/auth/identities.js';
import { exchangePersonalAccessToken } from '../protocol/auth/pat-exchange.js';
import {
  isAuthQwenError,
  isQwenError,
  QwenError,
  QwenErrorCode,
  redactSecrets,
} from '../protocol/errors.js';
import type { FetchLike } from '../protocol/request.js';
import type { WebSearchResponse } from '../protocol/tools/web-search.js';
import type { ModelCatalogEntry, ModelCatalogSnapshot } from '../shared/catalog.js';
import type {
  AccountLoginMode,
  AccountsListResponse,
  DataPolicyMode,
  DataPolicyState,
  IdentityItem,
  LoginStartResponse,
  LoginStatusResponse,
  PerfSummary,
  PingResponse,
  SiteAccountItem,
  SiteStatusResponse,
} from '../shared/contracts.js';
import type { LoggerLike } from '../shared/logger.js';
import { type SiteId, type SitePreset, siteOf } from '../shared/sites.js';
import { AccountRuntime } from './account-runtime.js';
import { type ResolvedPluginConfig, readPluginConfig, settingsSnapshotOf } from './config.js';
import type { OpenModelStreamOptions, OpenModelStreamResult } from './model-gateway.js';
import { catalogForCard, disabledForSite, filterEnabledModels } from './model-preferences.js';
import type { PerfSample } from './performance.js';
import type { LedgerRead, LedgerReadResult } from './site-billing.js';
import { createSiteTransport, pingGatewayEndpoint, type SiteTransport } from './transport.js';
import { searchPreflight, type WebSearchOptions } from './web-search-executor.js';

export type { OpenModelStreamOptions, OpenModelStreamResult, PerfSample, WebSearchOptions };
export { AccountRuntime };

export interface SiteRuntimeOptions {
  readonly siteId: SiteId;
  readonly store: CredentialStore;
  /** Plain config object or reactive accessor (e.g. Host Schemastery unwrapper). */
  readonly rawConfig: unknown | (() => unknown);
  readonly logger?: LoggerLike;
  readonly fetchImpl?: FetchLike;
  readonly machineIdPath?: string;
  readonly requestTimeoutMs?: number;
  readonly onCatalogChanged?: (siteId: SiteId) => void;
}

export interface AccountLoginOptions {
  readonly mode?: AccountLoginMode;
  readonly accountId?: string;
  readonly alias?: string;
  readonly signal?: AbortSignal;
}

export interface LoginCommitResult {
  readonly accountId: string;
  readonly alias?: string;
  readonly credential: StoredCredential;
}

type LoginSlot = Omit<LoginStatusResponse, 'siteId' | 'siteLabel'>;
const IDLE: LoginSlot = {
  phase: 'idle',
  url: null,
  error: null,
  account: null,
  mode: undefined,
  accountId: null,
};
const LEGACY_SINGLE_ACCOUNT_ID = 'acc-default';
const CATALOG_POLL_MS = 5 * 60 * 1000;

function createAccountScopedStore(
  vaultStore: CredentialVaultStore,
  accountId: string,
): CredentialStore {
  return {
    async read(siteId) {
      const vault = await vaultStore.readVault(siteId);
      return vault?.accounts.find((entry) => entry.id === accountId)?.credential;
    },
    async write(siteId, credential) {
      await vaultStore.updateVault(siteId, async (current) => {
        if (!current?.accounts.some((entry) => entry.id === accountId)) {
          return undefined;
        }
        return {
          ...current,
          accounts: current.accounts.map((entry) =>
            entry.id === accountId ? { ...entry, credential } : entry,
          ),
        };
      });
    },
    async update(siteId, mutate) {
      let result: StoredCredential | undefined;
      await vaultStore.updateVault(siteId, async (current) => {
        const existing = current?.accounts.find((entry) => entry.id === accountId);
        const next = await mutate(existing?.credential);
        if (next === undefined) {
          result = existing?.credential;
          return undefined;
        }
        if (!current || !existing) {
          result = undefined;
          return undefined;
        }
        result = next;
        return {
          ...current,
          accounts: current.accounts.map((entry) =>
            entry.id === accountId ? { ...entry, credential: next } : entry,
          ),
        };
      });
      return result;
    },
    async clear(siteId) {
      let removed = false;
      await vaultStore.updateVault(siteId, async (current) => {
        const outcome = removeAccountInVault(current, accountId);
        removed = outcome.removed;
        return outcome.removed ? outcome.vault : undefined;
      });
      return removed;
    },
  };
}

function labelForEntry(entry: StoredAccountEntry): string {
  return (
    entry.alias ??
    entry.credential.user.name ??
    entry.credential.user.username ??
    entry.credential.user.email ??
    entry.id
  );
}

export class SiteRuntime {
  readonly siteId: SiteId;
  readonly site: SitePreset;
  private readonly transport: SiteTransport;
  private readonly isMultiAccountStore: boolean;
  private readonly vaultStore: CredentialVaultStore;
  private readonly accountRuntimes = new Map<string, AccountRuntime>();
  private readonly accountMeta = new Map<string, StoredAccountEntry>();
  private currentActiveAccountId: string | null = null;
  private login: LoginSlot = IDLE;
  private loginController?: AbortController;
  private loginTargetAccountId: string | null = null;
  private identityWrites = Promise.resolve();
  private siteEpoch = 0;
  private catalogTimer?: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(private readonly options: SiteRuntimeOptions) {
    const { siteId, store, fetchImpl } = options;
    this.siteId = siteId;
    this.site = siteOf(siteId);
    this.transport = createSiteTransport(() => this.config().vpc, fetchImpl);
    this.isMultiAccountStore = isCredentialVaultStore(store);
    this.vaultStore = asCredentialVaultStore(store);
    if (!this.isMultiAccountStore) {
      this.currentActiveAccountId = LEGACY_SINGLE_ACCOUNT_ID;
      this.ensureAccountRuntime(LEGACY_SINGLE_ACCOUNT_ID);
    }
  }

  private resolveRawConfig(): unknown {
    const raw = this.options.rawConfig;
    return typeof raw === 'function' ? (raw as () => unknown)() : raw;
  }

  config(): ResolvedPluginConfig {
    return readPluginConfig(this.resolveRawConfig());
  }

  disabledModels(): string[] {
    return disabledForSite(this.resolveRawConfig(), this.siteId);
  }

  activeAccountId(): string | null {
    return this.currentActiveAccountId;
  }

  activeAccountLabel(): string | undefined {
    const id = this.currentActiveAccountId;
    return id ? this.accountLabel(id) : undefined;
  }

  accountLabel(accountId: string): string | undefined {
    const entry = this.accountMeta.get(accountId);
    return entry ? labelForEntry(entry) : undefined;
  }

  listAccountIds(): readonly string[] {
    if (!this.isMultiAccountStore) {
      return [LEGACY_SINGLE_ACCOUNT_ID];
    }
    const ids = [...this.accountMeta.keys()];
    if (this.currentActiveAccountId && !ids.includes(this.currentActiveAccountId)) {
      ids.unshift(this.currentActiveAccountId);
    }
    return ids;
  }

  /** Pacing scope isolating user-level 429 cooldowns across accounts on the same site. */
  pacingScopeKey(accountId?: string | null): string {
    const resolved = accountId ?? this.currentActiveAccountId;
    return resolved ? `${this.siteId}:${resolved}` : this.siteId;
  }

  reconfigureScheduling(): void {
    for (const runtime of this.accountRuntimes.values()) {
      runtime.reconfigureScheduling();
    }
  }

  private activeRuntimeSync(): AccountRuntime | undefined {
    if (this.currentActiveAccountId !== null) {
      return this.accountRuntimes.get(this.currentActiveAccountId);
    }
    return undefined;
  }

  private ensureAccountRuntime(accountId: string): AccountRuntime {
    const existing = this.accountRuntimes.get(accountId);
    if (existing && !existing.isDisposed) return existing;
    const scopedStore = this.isMultiAccountStore
      ? createAccountScopedStore(this.vaultStore, accountId)
      : this.options.store;
    const runtime = new AccountRuntime({
      siteId: this.siteId,
      accountId,
      store: scopedStore,
      transport: this.transport,
      getConfig: () => this.config(),
      awaitIdentityWrites: () => this.identityWrites,
      getSiteEpoch: () => this.siteEpoch,
      onExternalCredentialChange: () => {
        this.siteEpoch++;
      },
      onCatalogChanged: (changedAccountId) => {
        if (changedAccountId === this.currentActiveAccountId) {
          this.options.onCatalogChanged?.(this.siteId);
        }
      },
      requestTimeoutMs: this.options.requestTimeoutMs,
      logger: this.options.logger,
    });
    this.accountRuntimes.set(accountId, runtime);
    return runtime;
  }

  private applyVaultSnapshot(vault: SiteCredentialVault | undefined): void {
    if (this.disposed) return;
    if (!this.isMultiAccountStore) {
      this.accountMeta.clear();
      const active = activeAccountOf(vault);
      if (active) {
        this.accountMeta.set(LEGACY_SINGLE_ACCOUNT_ID, {
          ...active,
          id: LEGACY_SINGLE_ACCOUNT_ID,
        });
      }
      this.currentActiveAccountId = LEGACY_SINGLE_ACCOUNT_ID;
      this.ensureAccountRuntime(LEGACY_SINGLE_ACCOUNT_ID);
      return;
    }

    const nextIds = new Set<string>();
    this.accountMeta.clear();
    if (vault) {
      for (const entry of vault.accounts) {
        nextIds.add(entry.id);
        this.accountMeta.set(entry.id, entry);
        this.ensureAccountRuntime(entry.id);
      }
    }

    for (const [id, runtime] of this.accountRuntimes) {
      if (!nextIds.has(id)) {
        runtime.dispose();
        this.accountRuntimes.delete(id);
      }
    }

    const nextActive = activeAccountOf(vault)?.id ?? null;
    if (nextActive !== this.currentActiveAccountId) {
      this.currentActiveAccountId = nextActive;
      this.siteEpoch++;
    }
  }

  private async syncVault(): Promise<SiteCredentialVault | undefined> {
    const vault = await this.vaultStore.readVault(this.siteId);
    this.applyVaultSnapshot(vault);
    return vault;
  }

  private async resolveAccountRuntime(accountId?: string): Promise<AccountRuntime | undefined> {
    await this.syncVault();
    if (!this.isMultiAccountStore) {
      return this.ensureAccountRuntime(LEGACY_SINGLE_ACCOUNT_ID);
    }
    const targetId = accountId ?? this.currentActiveAccountId;
    if (!targetId) return undefined;
    return this.accountRuntimes.get(targetId);
  }

  async captureActiveAccount(): Promise<AccountRuntime | undefined> {
    return this.resolveAccountRuntime();
  }

  async resolveAccountId(selector?: string): Promise<string | undefined> {
    const vault = await this.syncVault();
    if (!this.isMultiAccountStore) {
      return vault && vault.accounts.length > 0 ? LEGACY_SINGLE_ACCOUNT_ID : undefined;
    }
    return findAccountInVault(vault, selector)?.id;
  }

  allModels(): readonly ModelCatalogEntry[] {
    return this.activeRuntimeSync()?.allModels() ?? [];
  }

  catalogMetadata(): ModelCatalogSnapshot | null {
    return this.activeRuntimeSync()?.catalogMetadata() ?? null;
  }

  visibleModels(): ModelCatalogEntry[] {
    return filterEnabledModels(this.allModels(), this.disabledModels());
  }

  findModel(modelId: string): ModelCatalogEntry | undefined {
    return this.allModels().find((m) => m.id === modelId);
  }

  subtaskRoute(purpose: string) {
    return this.activeRuntimeSync()?.catalogMetadata()?.subtaskRouting[purpose];
  }

  hasCatalogLoaded(): boolean {
    return this.activeRuntimeSync()?.hasCatalogLoaded() ?? false;
  }

  async hasCredential(accountId?: string): Promise<boolean> {
    const runtime = await this.resolveAccountRuntime(accountId);
    return runtime ? runtime.hasCredential() : false;
  }

  async getValidCredential(
    opts: { forceRefresh?: boolean; now?: number; accountId?: string } = {},
  ): Promise<StoredCredential> {
    const runtime = await this.resolveAccountRuntime(opts.accountId);
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return runtime.getValidCredential(opts);
  }

  startBackgroundCatalogSync(): void {
    if (this.catalogTimer || this.disposed) return;
    this.refreshCatalogInBackground();
    this.catalogTimer = setInterval(() => this.refreshCatalogInBackground(), CATALOG_POLL_MS);
    this.catalogTimer.unref?.();
  }

  onCredentialsReady(): void {
    if (this.disposed) return;
    this.resetAllAccounts();
    this.refreshCatalogInBackground(true);
  }

  private refreshCatalogInBackground(force = false): void {
    void this.refreshCatalog(force).catch((error) => {
      if (this.disposed) return;
      this.options.logger?.warn?.(
        `dsh-qwenwork-connect: 后台刷新模型目录失败（${this.siteId}）：${redactSecrets(error, 200)}`,
      );
    });
  }

  async refreshCatalog(force = false, accountId?: string): Promise<readonly ModelCatalogEntry[]> {
    if (this.disposed) return this.allModels();
    const runtime = await this.resolveAccountRuntime(accountId);
    if (this.disposed) return this.allModels();
    if (!runtime) return [];
    return runtime.refreshCatalog(force);
  }

  async openModelStream(
    options: OpenModelStreamOptions,
    accountId?: string,
  ): Promise<OpenModelStreamResult> {
    const runtime = await this.resolveAccountRuntime(accountId);
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return runtime.openModelStream(options);
  }

  /** Capture when a model call binds a session; title events must reuse that epoch. */
  get identityEpoch(): number {
    return this.siteEpoch;
  }

  private bumpSiteEpoch(): void {
    this.siteEpoch++;
    for (const runtime of this.accountRuntimes.values()) {
      runtime.invalidateTitleBindings();
    }
  }

  async syncSessionTitle(
    sessionId: string,
    title: string,
    expectedEpoch = this.identityEpoch,
    accountId?: string,
  ): Promise<boolean> {
    if (this.disposed || this.siteEpoch !== expectedEpoch) return false;
    const runtime =
      (accountId ? this.accountRuntimes.get(accountId) : this.activeRuntimeSync()) ??
      (await this.resolveAccountRuntime(accountId));
    if (!runtime) return false;
    return runtime.syncSessionTitle(sessionId, title, expectedEpoch);
  }

  async runWebSearch(params: WebSearchOptions, accountId?: string): Promise<WebSearchResponse> {
    const deadline = Math.min(
      params.deadline ?? Infinity,
      performance.now() + this.config().webSearch.totalTimeoutMs,
    );
    const runtime = await searchPreflight(deadline, params.signal, () =>
      this.resolveAccountRuntime(accountId),
    );
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return runtime.runWebSearch({ ...params, deadline });
  }

  async ping(signal?: AbortSignal, accountId?: string): Promise<PingResponse> {
    const runtime = await this.resolveAccountRuntime(accountId);
    if (runtime) {
      return runtime.ping(signal);
    }
    try {
      const result = await pingGatewayEndpoint({
        endpoint: this.site.gateway,
        fetchImpl: this.transport.forEndpoint(this.site.gateway),
        signal,
      });
      return {
        ok: result.ok,
        siteId: this.siteId,
        gateway: this.site.gateway,
        gatewayLatencyMs: result.latencyMs,
        maasSessionReady: false,
      };
    } catch (error) {
      return {
        ok: false,
        siteId: this.siteId,
        gateway: this.site.gateway,
        gatewayLatencyMs: 0,
        maasSessionReady: false,
        error: redactSecrets(error, 200),
      };
    }
  }

  recordPerf(modelId: string, sample: PerfSample, accountId?: string): void {
    const runtime = accountId ? this.accountRuntimes.get(accountId) : this.activeRuntimeSync();
    runtime?.recordPerf(modelId, sample);
  }

  perfSummary(modelId?: string, accountId?: string): PerfSummary | undefined {
    const runtime = accountId ? this.accountRuntimes.get(accountId) : this.activeRuntimeSync();
    return runtime?.perfSummary(modelId);
  }

  async fetchAccountOverviewCached(force = false, accountId?: string): Promise<AccountOverview> {
    const runtime = await this.resolveAccountRuntime(accountId);
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return runtime.fetchAccountOverviewCached(force);
  }

  async updateDataPolicy(
    mode: DataPolicyMode,
    signal?: AbortSignal,
    accountId?: string,
  ): Promise<DataPolicyState> {
    const runtime = await this.resolveAccountRuntime(accountId);
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return runtime.updateDataPolicy(mode, signal);
  }

  private async buildAccountCardItem(
    entry: StoredAccountEntry,
    active: boolean,
    force: boolean,
    signal?: AbortSignal,
    preloaded?: {
      readonly status: SiteAccountItem['status'];
      readonly overview?: AccountOverview;
      readonly creditBaseline?: number;
      readonly error?: SiteAccountItem['error'];
    },
  ): Promise<SiteAccountItem> {
    const runtime = this.ensureAccountRuntime(entry.id);
    const cred = entry.credential;
    const base = {
      id: entry.id,
      ...(entry.alias !== undefined ? { alias: entry.alias } : {}),
      active,
      accountTarget: cred.accountTarget,
      loginMethod: cred.loginMethod,
      createdAt: entry.createdAt,
    };

    if (preloaded !== undefined) {
      if (preloaded.overview !== undefined) {
        const { user, plan, quota, wallets } = preloaded.overview;
        return {
          ...base,
          status: 'signed-in',
          nickname: user.name ?? user.username ?? cred.user.name ?? undefined,
          account: user.email ?? user.username ?? cred.user.email ?? undefined,
          ...(user.organizationName ? { organizationName: user.organizationName } : {}),
          ...(quota.remaining !== null ? { remaining: quota.remaining } : {}),
          ...(quota.used !== null ? { used: quota.used } : {}),
          ...(quota.total !== null ? { total: quota.total } : {}),
          ...(quota.usedPercentage !== null ? { usedPercentage: quota.usedPercentage } : {}),
          ...(plan.name ? { tierName: plan.name } : {}),
          ...(plan.pid ? { tier: plan.pid } : {}),
          isPersonal: plan.isPersonalVersion,
          ...(plan.nextDueDate ? { nextDueDate: plan.nextDueDate } : {}),
          ...(quota.nextResetAt ? { nextResetAt: quota.nextResetAt } : {}),
          wallets,
          ...(preloaded.creditBaseline !== undefined
            ? { creditBaseline: preloaded.creditBaseline }
            : {}),
        };
      }
      return {
        ...base,
        status: preloaded.status,
        nickname: cred.user.name ?? cred.user.username ?? undefined,
        account: cred.user.email ?? cred.user.username ?? undefined,
        ...(preloaded.error !== undefined ? { error: preloaded.error } : {}),
      };
    }

    try {
      const overview = await runtime.fetchAccountOverviewCached(force);
      signal?.throwIfAborted();
      const { user, plan, quota, wallets } = overview;
      return {
        ...base,
        status: 'signed-in',
        nickname: user.name ?? user.username ?? cred.user.name ?? undefined,
        account: user.email ?? user.username ?? cred.user.email ?? undefined,
        ...(user.organizationName ? { organizationName: user.organizationName } : {}),
        ...(quota.remaining !== null ? { remaining: quota.remaining } : {}),
        ...(quota.used !== null ? { used: quota.used } : {}),
        ...(quota.total !== null ? { total: quota.total } : {}),
        ...(quota.usedPercentage !== null ? { usedPercentage: quota.usedPercentage } : {}),
        ...(plan.name ? { tierName: plan.name } : {}),
        ...(plan.pid ? { tier: plan.pid } : {}),
        isPersonal: plan.isPersonalVersion,
        ...(plan.nextDueDate ? { nextDueDate: plan.nextDueDate } : {}),
        ...(quota.nextResetAt ? { nextResetAt: quota.nextResetAt } : {}),
        wallets,
        creditBaseline: runtime.account.creditBaseline(overview),
      };
    } catch (cause) {
      if (signal?.aborted) throw cause;
      const auth = isAuthQwenError(cause);
      const error = isQwenError(cause)
        ? cause.toJSON()
        : {
            code: auth ? QwenErrorCode.API_UNAUTHORIZED : QwenErrorCode.API_ERROR,
            message: redactSecrets(cause, 200),
          };
      return {
        ...base,
        status: auth ? 'signed-out' : 'unavailable',
        nickname: cred.user.name ?? cred.user.username ?? undefined,
        account: cred.user.email ?? cred.user.username ?? undefined,
        error,
      };
    }
  }

  async listAccounts(
    opts: { readonly force?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<AccountsListResponse> {
    const vault = await this.syncVault();
    opts.signal?.throwIfAborted();
    if (!vault || vault.accounts.length === 0) {
      return { siteId: this.siteId, activeAccountId: null, accounts: [] };
    }
    const activeId = activeAccountOf(vault)?.id ?? null;
    const entries = this.isMultiAccountStore
      ? vault.accounts
      : vault.accounts.map((entry) => ({ ...entry, id: LEGACY_SINGLE_ACCOUNT_ID }));
    const effectiveActiveId = this.isMultiAccountStore ? activeId : LEGACY_SINGLE_ACCOUNT_ID;
    const items = await Promise.all(
      entries.map((entry) =>
        this.buildAccountCardItem(
          entry,
          entry.id === effectiveActiveId,
          opts.force === true,
          opts.signal,
        ),
      ),
    );
    return {
      siteId: this.siteId,
      activeAccountId: effectiveActiveId,
      accounts: items,
    };
  }

  async buildStatusResponse(
    force = false,
    signal?: AbortSignal,
    opts: { readonly accountId?: string; readonly includeAccounts?: boolean } = {},
  ): Promise<SiteStatusResponse> {
    const base = {
      provider: this.site.provider,
      siteId: this.siteId,
      siteLabel: this.site.label,
      gateway: this.site.gateway,
      settings: settingsSnapshotOf(this.resolveRawConfig()),
    };
    const signedOut = { ...base, status: 'signed-out', accounts: [] } as const;

    let vault: SiteCredentialVault | undefined;
    try {
      vault = await this.syncVault();
    } catch (cause) {
      const error = isQwenError(cause)
        ? cause.toJSON()
        : { code: QwenErrorCode.SCHEMA_INVALID, message: redactSecrets(cause, 200) };
      return { ...base, status: 'unavailable', error };
    }

    signal?.throwIfAborted();
    if (!vault || vault.accounts.length === 0) return signedOut;

    const entries: readonly StoredAccountEntry[] = this.isMultiAccountStore
      ? vault.accounts
      : vault.accounts.map((entry) => ({ ...entry, id: LEGACY_SINGLE_ACCOUNT_ID }));
    const activeEntry = this.isMultiAccountStore ? activeAccountOf(vault) : entries[0];
    const targetEntry = opts.accountId
      ? entries.find((entry) => entry.id === opts.accountId)
      : activeEntry;
    if (!targetEntry) {
      return {
        ...signedOut,
        error: { code: QwenErrorCode.CREDENTIALS_MISSING, message: '目标账号不存在或已被移除。' },
      };
    }

    const runtime = this.ensureAccountRuntime(targetEntry.id);
    const account = runtime.account;
    const cred = targetEntry.credential;
    const includeAccounts = opts.includeAccounts !== false && opts.accountId === undefined;

    if (force || !runtime.hasCatalogLoaded()) await runtime.refreshCatalog(force);
    signal?.throwIfAborted();
    if (account !== runtime.account || runtime.isDisposed) return signedOut;

    const maasBaseUrl = runtime.gateway.lastBaseUrl;
    const connected = {
      ...base,
      gateway: resolveGatewayOrigin(cred, this.siteId),
      activeAccountId: targetEntry.id,
      ...(targetEntry.alias !== undefined ? { accountAlias: targetEntry.alias } : {}),
      ...(maasBaseUrl ? { maasBaseUrl } : {}),
    };
    const models = () =>
      catalogForCard(runtime.allModels(), this.disabledModels(), base.settings.contextWindowTier);

    const buildAccountList = async (preloaded: {
      readonly status: SiteAccountItem['status'];
      readonly overview?: AccountOverview;
      readonly creditBaseline?: number;
      readonly error?: SiteAccountItem['error'];
    }) => {
      if (!includeAccounts) return undefined;
      return Promise.all(
        entries.map((entry) =>
          this.buildAccountCardItem(
            entry,
            entry.id === activeEntry?.id,
            force,
            signal,
            entry.id === targetEntry.id ? preloaded : undefined,
          ),
        ),
      );
    };

    try {
      const overview = await account.fetchOverview(force);
      signal?.throwIfAborted();
      const dataPolicy = await account.resolvePolicy(overview, force);
      signal?.throwIfAborted();
      if (account !== runtime.account || runtime.isDisposed) return signedOut;
      const { user, plan, quota, wallets } = overview;
      const perf = runtime.perfSummary();
      const creditBaseline = account.creditBaseline(overview);
      const accounts = await buildAccountList({
        status: 'signed-in',
        overview,
        creditBaseline,
      });
      signal?.throwIfAborted();
      return {
        ...connected,
        status: 'signed-in',
        nickname: user.name ?? user.username ?? cred.user.name ?? undefined,
        account: user.email ?? user.username ?? undefined,
        ...(user.organizationName ? { organizationName: user.organizationName } : {}),
        ...(quota.remaining !== null ? { remaining: quota.remaining } : {}),
        ...(quota.used !== null ? { used: quota.used } : {}),
        ...(quota.total !== null ? { total: quota.total } : {}),
        ...(quota.usedPercentage !== null ? { usedPercentage: quota.usedPercentage } : {}),
        ...(plan.name ? { tierName: plan.name } : {}),
        ...(plan.pid ? { tier: plan.pid } : {}),
        isPersonal: plan.isPersonalVersion,
        ...(plan.nextDueDate ? { nextDueDate: plan.nextDueDate } : {}),
        ...(quota.nextResetAt ? { nextResetAt: quota.nextResetAt } : {}),
        wallets,
        creditBaseline,
        ...(accounts !== undefined ? { accounts } : {}),
        models: models(),
        ...(perf ? { perf } : {}),
        ...(dataPolicy ? { dataPolicy } : {}),
      };
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (account !== runtime.account || runtime.isDisposed) return signedOut;
      const auth = isAuthQwenError(cause);
      const error = isQwenError(cause)
        ? cause.toJSON()
        : {
            code: auth ? QwenErrorCode.API_UNAUTHORIZED : QwenErrorCode.API_ERROR,
            message: redactSecrets(cause, 200),
          };
      const accounts = await buildAccountList({
        status: auth ? 'signed-out' : 'unavailable',
        error,
      }).catch(() => undefined);
      if (auth) {
        return {
          ...connected,
          status: 'signed-out',
          ...(accounts !== undefined ? { accounts } : {}),
          error,
        };
      }
      return {
        ...connected,
        status: 'unavailable',
        nickname: cred.user.name ?? cred.user.username ?? undefined,
        account: cred.user.email ?? undefined,
        ...(accounts !== undefined ? { accounts } : {}),
        models: models(),
        error,
      };
    }
  }

  async listIdentities(signal?: AbortSignal, accountId?: string): Promise<IdentityItem[]> {
    const runtime = await this.resolveAccountRuntime(accountId);
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return runtime.listIdentities(signal);
  }

  async switchIdentity(
    target: SwitchIdentityTarget,
    signal?: AbortSignal,
    accountId?: string,
  ): Promise<StoredCredential> {
    const scope = this.beginLogin(signal);
    const runtime = await this.resolveAccountRuntime(accountId);
    if (!runtime) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    this.bumpSiteEpoch();
    const next = await runtime.switchIdentity(target, scope);
    const committed = await this.commitIdentitySwitch(runtime.accountId, next, scope);
    return committed.credential;
  }

  async activateAccount(accountId: string): Promise<{ readonly activeAccountId: string }> {
    if (!isValidAccountId(accountId)) {
      throw new QwenError(QwenErrorCode.API_ERROR, '账号 ID 格式无效。');
    }
    if (!this.isMultiAccountStore) {
      return { activeAccountId: LEGACY_SINGLE_ACCOUNT_ID };
    }
    let activatedId = accountId;
    let changed = false;
    await this.enqueueIdentityWrite(async () => {
      const prevActive = this.currentActiveAccountId;
      const updated = await this.vaultStore.updateVault(this.siteId, async (current) =>
        activateAccountInVault(current, accountId),
      );
      this.applyVaultSnapshot(updated);
      activatedId = this.currentActiveAccountId ?? accountId;
      changed = prevActive !== activatedId;
      if (changed) this.bumpSiteEpoch();
    });
    if (changed && !this.disposed) {
      this.options.onCatalogChanged?.(this.siteId);
      const nextRuntime = this.activeRuntimeSync();
      if (nextRuntime && !nextRuntime.hasCatalogLoaded()) {
        await nextRuntime.refreshCatalog(false);
      }
    }
    return { activeAccountId: activatedId };
  }

  async renameAccount(
    accountId: string,
    alias: string | undefined,
  ): Promise<{ readonly accountId: string; readonly alias?: string }> {
    if (!isValidAccountId(accountId)) {
      throw new QwenError(QwenErrorCode.API_ERROR, '账号 ID 格式无效。');
    }
    if (!this.isMultiAccountStore) {
      return { accountId: LEGACY_SINGLE_ACCOUNT_ID, alias: normalizeAccountAlias(alias) };
    }
    let savedAlias: string | undefined;
    await this.enqueueIdentityWrite(async () => {
      const updated = await this.vaultStore.updateVault(this.siteId, async (current) => {
        const result = renameAccountInVault(current, accountId, alias);
        savedAlias = result.entry.alias;
        return result.vault;
      });
      this.applyVaultSnapshot(updated);
    });
    return { accountId, ...(savedAlias !== undefined ? { alias: savedAlias } : {}) };
  }

  async removeAccount(accountId?: string): Promise<{
    readonly removed: boolean;
    readonly removedId: string | null;
    readonly activeAccountId: string | null;
  }> {
    if (accountId !== undefined && !isValidAccountId(accountId)) {
      throw new QwenError(QwenErrorCode.API_ERROR, '账号 ID 格式无效。');
    }
    if (!this.isMultiAccountStore) {
      this.cancelLogin();
      const removed = await this.enqueueIdentityWrite(async () => {
        const cleared = await this.options.store.clear(this.siteId);
        if (!this.disposed) this.resetAllAccounts();
        return cleared;
      });
      return {
        removed,
        removedId: removed ? LEGACY_SINGLE_ACCOUNT_ID : null,
        activeAccountId: null,
      };
    }

    if (accountId === undefined || accountId === this.loginTargetAccountId) {
      this.cancelLogin();
    }

    let removed = false;
    let removedId: string | null = null;
    let activeChanged = false;
    await this.enqueueIdentityWrite(async () => {
      const prevActive = this.currentActiveAccountId;
      const updated = await this.vaultStore.updateVault(this.siteId, async (current) => {
        const outcome = removeAccountInVault(current, accountId);
        removed = outcome.removed;
        removedId = outcome.removedId;
        return outcome.removed ? outcome.vault : undefined;
      });
      this.applyVaultSnapshot(updated);
      activeChanged = prevActive !== this.currentActiveAccountId;
      if (removed) {
        this.bumpSiteEpoch();
      }
    });

    if (removed && activeChanged && !this.disposed) {
      this.options.onCatalogChanged?.(this.siteId);
      const nextRuntime = this.activeRuntimeSync();
      if (nextRuntime && !nextRuntime.hasCatalogLoaded()) {
        this.refreshCatalogInBackground();
      }
    }
    return {
      removed,
      removedId,
      activeAccountId: this.currentActiveAccountId,
    };
  }

  async loginWithPat(
    personalToken: string,
    optsOrSignal?: AbortSignal | AccountLoginOptions,
  ): Promise<StoredCredential> {
    const opts = normalizeLoginOptions(optsOrSignal);
    const scope = this.beginLogin(opts.signal, opts.accountId);
    await this.validateReloginTarget(opts);
    const cred = await exchangePersonalAccessToken({
      siteId: this.siteId,
      personalToken,
      machineId: await getOrCreateMachineId(this.options.machineIdPath),
      fetchImpl: this.transport.forEndpoint(this.site.gateway),
      timeoutMs: this.options.requestTimeoutMs,
      signal: scope,
    });
    const committed = await this.commitLogin(cred, scope, true, opts);
    return committed.credential;
  }

  /**
   * Synchronous-await device-flow login for CLI / headless callers, sharing the
   * exact same VPC transport, credential store serialization, and enterprise
   * `teamId` backfill as browser-initiated login.
   */
  async loginWithDeviceFlow(
    opts: {
      readonly onUrl?: (url: string) => void;
      readonly signal?: AbortSignal;
      readonly mode?: AccountLoginMode;
      readonly accountId?: string;
      readonly alias?: string;
    } = {},
  ): Promise<{
    readonly url: string;
    readonly accountId: string;
    readonly alias?: string;
    readonly credential: StoredCredential;
  }> {
    const loginOpts: AccountLoginOptions = {
      mode: opts.mode,
      accountId: opts.accountId,
      alias: opts.alias,
      signal: opts.signal,
    };
    const scope = this.beginLogin(opts.signal, opts.accountId);
    await this.validateReloginTarget(loginOpts);
    const session = await createDeviceLoginSession({
      siteId: this.siteId,
      machineIdPath: this.options.machineIdPath,
      fetchImpl: this.transport.forEndpoint(this.site.gateway),
      signal: scope,
    });
    opts.onUrl?.(session.url);
    const cred = await session.wait(scope);
    const committed = await this.commitLogin(cred, scope, true, loginOpts);
    return {
      url: session.url,
      accountId: committed.accountId,
      ...(committed.alias !== undefined ? { alias: committed.alias } : {}),
      credential: committed.credential,
    };
  }

  async startLogin(opts: Omit<AccountLoginOptions, 'signal'> = {}): Promise<LoginStartResponse> {
    const mode: AccountLoginMode = opts.mode ?? 'add';
    await this.validateReloginTarget({ ...opts, mode });
    const signal = this.beginLogin(undefined, opts.accountId);
    const session = await createDeviceLoginSession({
      siteId: this.siteId,
      machineIdPath: this.options.machineIdPath,
      fetchImpl: this.transport.forEndpoint(this.site.gateway),
      signal,
    });
    this.login = {
      ...IDLE,
      phase: 'pending',
      url: session.url,
      mode,
      accountId: opts.accountId ?? null,
    };
    void session
      .wait(signal)
      .then(async (cred) => {
        const committed = await this.commitLogin(cred, signal, true, { ...opts, mode });
        if (signal.aborted) return;
        const { id, name, organizationId, email } = committed.credential.user;
        this.login = {
          ...this.login,
          phase: 'ready',
          accountId: committed.accountId,
          account: { id, name, organizationId, email },
        };
      })
      .catch((error) => {
        if (!signal.aborted) {
          this.login = { ...this.login, phase: 'failed', error: redactSecrets(error, 200) };
        }
      });
    return {
      phase: 'pending',
      url: session.url,
      mode,
      accountId: opts.accountId ?? null,
      siteId: this.siteId,
    };
  }

  getLoginStatus(): LoginStatusResponse {
    return { ...this.login, siteId: this.siteId, siteLabel: this.site.label };
  }

  cancelLogin(): void {
    this.loginController?.abort();
    this.loginController = undefined;
    this.loginTargetAccountId = null;
    this.login = IDLE;
  }

  async logout(accountId?: string): Promise<boolean> {
    const result = await this.removeAccount(accountId);
    return result.removed;
  }

  async readBillingLedgers(
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
    accountId?: string,
  ): Promise<Map<string, BillingLedger | undefined>> {
    return (await this.readBillingLedgersDetailed(billingSessionIds, read, accountId)).ledgers;
  }

  async readBillingLedgersDetailed(
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
    accountId?: string,
  ): Promise<LedgerReadResult> {
    const runtime = await this.resolveAccountRuntime(accountId);
    if (!runtime) {
      const missing = { status: undefined, denied: false, retryable: false };
      return {
        ledgers: new Map(),
        failures: new Map(billingSessionIds.map((id) => [id, missing])),
      };
    }
    return runtime.readBillingLedgersDetailed(billingSessionIds, read);
  }

  cachedBillingLedger(billingSessionId: string, accountId?: string): BillingLedger | undefined {
    const runtime = accountId ? this.accountRuntimes.get(accountId) : this.activeRuntimeSync();
    return runtime?.cachedBillingLedger(billingSessionId);
  }

  invalidateCaches(): void {
    this.bumpSiteEpoch();
    for (const runtime of this.accountRuntimes.values()) {
      runtime.invalidateCaches();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelLogin();
    clearInterval(this.catalogTimer);
    this.catalogTimer = undefined;
    this.bumpSiteEpoch();
    for (const runtime of this.accountRuntimes.values()) {
      runtime.dispose();
    }
    this.accountRuntimes.clear();
    this.accountMeta.clear();
    this.transport.dispose();
  }

  private resetAllAccounts(): void {
    this.bumpSiteEpoch();
    for (const runtime of this.accountRuntimes.values()) {
      runtime.resetIdentity();
    }
  }

  private async validateReloginTarget(opts: AccountLoginOptions): Promise<void> {
    if (opts.mode !== 'relogin') return;
    if (!opts.accountId || !isValidAccountId(opts.accountId)) {
      throw new QwenError(QwenErrorCode.API_ERROR, '重新登录必须指定有效的目标账号 ID。');
    }
    await this.syncVault();
    if (!this.accountMeta.has(opts.accountId)) {
      throw new QwenError(QwenErrorCode.CREDENTIALS_MISSING, '目标账号不存在或已被移除。');
    }
  }

  private beginLogin(signal?: AbortSignal, targetAccountId?: string): AbortSignal {
    if (this.disposed) throw new DOMException('Site runtime disposed', 'AbortError');
    this.cancelLogin();
    this.loginController = new AbortController();
    this.loginTargetAccountId = targetAccountId ?? null;
    const scope = this.loginController.signal;
    return signal ? AbortSignal.any([scope, signal]) : scope;
  }

  private enqueueIdentityWrite<T>(write: () => Promise<T>): Promise<T> {
    const run = this.identityWrites.then(write);
    this.identityWrites = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async commitIdentitySwitch(
    accountId: string,
    cred: StoredCredential,
    signal: AbortSignal,
  ): Promise<LoginCommitResult> {
    let savedAlias: string | undefined;
    await this.enqueueIdentityWrite(async () => {
      signal.throwIfAborted();
      if (!this.isMultiAccountStore) {
        await this.options.store.write(this.siteId, cred);
        if (!this.disposed) {
          this.bumpSiteEpoch();
          this.ensureAccountRuntime(LEGACY_SINGLE_ACCOUNT_ID).resetIdentity();
        }
        return;
      }
      const updated = await this.vaultStore.updateVault(this.siteId, async (current) => {
        if (!current?.accounts.some((entry) => entry.id === accountId)) {
          throw new QwenError(QwenErrorCode.CREDENTIALS_MISSING, '目标账号不存在或已被移除。');
        }
        return {
          ...current,
          accounts: current.accounts.map((entry) => {
            if (entry.id !== accountId) return entry;
            savedAlias = entry.alias;
            return { ...entry, credential: cred };
          }),
        };
      });
      this.applyVaultSnapshot(updated);
      if (!this.disposed) {
        this.bumpSiteEpoch();
        this.accountRuntimes.get(accountId)?.resetIdentity();
      }
    });
    signal.throwIfAborted();
    const targetRuntime = this.accountRuntimes.get(accountId);
    if (targetRuntime) {
      await targetRuntime.refreshCatalog(true);
    }
    signal.throwIfAborted();
    return {
      accountId,
      ...(savedAlias !== undefined ? { alias: savedAlias } : {}),
      credential: cred,
    };
  }

  private async commitLogin(
    cred: StoredCredential,
    signal: AbortSignal,
    enrich: boolean,
    opts: AccountLoginOptions,
  ): Promise<LoginCommitResult> {
    let committedId = LEGACY_SINGLE_ACCOUNT_ID;
    let committedAlias = normalizeAccountAlias(opts.alias);
    await this.enqueueIdentityWrite(async () => {
      signal.throwIfAborted();
      if (!this.isMultiAccountStore && opts.mode !== 'relogin') {
        await this.options.store.write(this.siteId, cred);
        if (!this.disposed) {
          this.bumpSiteEpoch();
          this.ensureAccountRuntime(LEGACY_SINGLE_ACCOUNT_ID).resetIdentity();
        }
        return;
      }
      const prevActive = this.currentActiveAccountId;
      let savedEntry: StoredAccountEntry | undefined;
      const updated = await this.vaultStore.updateVault(this.siteId, async (current) => {
        const outcome = upsertAccountInVault(current, this.siteId, cred, {
          mode: opts.mode ?? 'add',
          // Legacy stores expose acc-default publicly, but the vault adapter
          // derives its single internal ID from the current credential.
          targetAccountId: this.isMultiAccountStore
            ? opts.accountId
            : (current?.activeAccountId ?? opts.accountId),
          alias: opts.alias,
        });
        savedEntry = outcome.entry;
        return outcome.vault;
      });
      this.applyVaultSnapshot(updated);
      if (savedEntry) {
        committedId = this.isMultiAccountStore ? savedEntry.id : LEGACY_SINGLE_ACCOUNT_ID;
        committedAlias = savedEntry.alias;
      }
      if (!this.disposed) {
        this.bumpSiteEpoch();
        this.accountRuntimes.get(committedId)?.resetIdentity();
        if (prevActive !== this.currentActiveAccountId) {
          this.options.onCatalogChanged?.(this.siteId);
        }
      }
    });
    signal.throwIfAborted();
    const targetRuntime = this.ensureAccountRuntime(committedId);
    const result = enrich
      ? await targetRuntime.credentials.backfillCredentialIdentity(cred, signal)
      : cred;
    signal.throwIfAborted();
    await targetRuntime.refreshCatalog(true);
    signal.throwIfAborted();
    return {
      accountId: committedId,
      ...(committedAlias !== undefined ? { alias: committedAlias } : {}),
      credential: result,
    };
  }
}

function normalizeLoginOptions(
  optsOrSignal: AbortSignal | AccountLoginOptions | undefined,
): AccountLoginOptions {
  if (optsOrSignal === undefined) return {};
  if (optsOrSignal instanceof AbortSignal) return { signal: optsOrSignal };
  return optsOrSignal;
}
