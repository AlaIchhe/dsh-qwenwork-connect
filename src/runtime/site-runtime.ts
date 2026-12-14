/**
 * Per-site encapsulated QwenWork 2.0.2 runtime orchestrator.
 *
 * Owns all mutable state for a single site (`cn` or `intl`):
 * - T1 OAuth credential lifecycle (singleflight proactive refresh)
 * - T2 MaaS SessionCredentialBroker (`/api/desktop-sessions` + `/v1/access-tokens/exchange`)
 * - Strict `chat-modes-v2` dynamic catalog cache (5 min TTL + singleflight, zero hardcoded fallback)
 * - Account overview + 3-bucket wallets + enterprise reset cache (10 s TTL)
 * - Multi-identity directory & hot switch + PAT headless login
 * - Device-flow login state machine with AbortController
 * - Multi-protocol MaaS streaming + web search + `/algo/api/v1/ping` diagnostics
 * - Per-site / per-model latency & throughput ring buffer
 */

import crypto from 'node:crypto';
import type { ResolvedPluginConfig } from '../host/config.js';
import {
  catalogForCard,
  disabledForSite,
  filterEnabledModels,
  readPluginConfig,
  settingsSnapshotOf,
} from '../host/config.js';
import type { LoggerLike } from '../host/dsh-services.js';
import {
  fetchAccountIdentity,
  fetchAccountOverview,
  fetchEnterpriseDataPolicy,
  updateDataPolicySetting,
  type AccountIdentitySnapshot,
  type AccountOverview,
} from '../protocol/account/account-api.js';
import {
  computeRefreshSkewMs,
  deriveIdentityScopeKey,
  getOrCreateMachineId,
  isTokenExpired,
  resolveGatewayOrigin,
  type CredentialStore,
  type StoredCredential,
} from '../protocol/auth/credentials.js';
import {
  buildAuthUrl,
  createPkce,
  credentialFromPollPayload,
  pollDeviceToken,
} from '../protocol/auth/device-flow.js';
import {
  fetchAuthIdentities,
  switchAuthIdentity,
  type SwitchIdentityTarget,
} from '../protocol/auth/identities.js';
import { exchangePersonalAccessToken } from '../protocol/auth/pat-exchange.js';
import { refreshDeviceToken } from '../protocol/auth/token-refresh.js';
import { fetchChatModesV2 } from '../protocol/catalog/chat-modes-v2.js';
import {
  driverForProtocol,
  type DriverRequestInput,
  type DriverStreamEvent,
} from '../protocol/drivers/index.js';
import {
  QwenError,
  QwenErrorCode,
  isAuthQwenError,
  isQwenError,
  redactSecrets,
} from '../protocol/errors.js';
import { buildMaasRequestHeaders } from '../protocol/headers.js';
import { pickRequestId } from '../protocol/http.js';
import { MaasSessionBroker } from '../protocol/maas/session-broker.js';
import {
  runMaasWebSearch,
  type WebSearchResponse,
  type WebSearchTimeRange,
} from '../protocol/tools/web-search.js';
import type {
  ApiProtocol,
  ModelCatalogEntry,
  ModelCatalogSnapshot,
} from '../shared/catalog.js';
import type {
  DataPolicyMode,
  DataPolicyState,
  IdentityItem,
  LoginAccountSummary,
  LoginPhase,
  LoginStartResponse,
  LoginStatusResponse,
  PerfSummary,
  PingResponse,
  SiteStatusResponse,
} from '../shared/contracts.js';
import { siteOf, type SiteId, type SitePreset } from '../shared/sites.js';
import {
  DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  iterateDriverEvents,
} from './stream-watchdog.js';
import {
  createSiteTransport,
  pingGatewayEndpoint,
  type SiteTransport,
  type VpcTlsOptions,
} from './transport.js';

const CATALOG_TTL_MS = 5 * 60 * 1000;
const ACCOUNT_CACHE_TTL_MS = 10_000;
const DATA_POLICY_CACHE_TTL_MS = 60_000;
const PROACTIVE_REFRESH_RETRY_COOLDOWN_MS = 5 * 60 * 1000;
const PERF_WINDOW = 20;
const CREDIT_BASELINE_SEED = 2000;

export interface PerfSample {
  readonly ttftMs: number;
  readonly charsPerSec: number;
  readonly totalMs: number;
  readonly outputChars: number;
}

export interface OpenModelStreamOptions {
  readonly protocol: ApiProtocol;
  readonly input: DriverRequestInput;
  readonly sessionId: string;
  readonly requestId?: string;
  readonly taskType?: string;
  readonly signal?: AbortSignal;
  readonly headerTimeoutMs?: number;
  readonly firstContentTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly onHeaders?: (info: {
    readonly status: number;
    readonly requestId?: string;
    readonly contentType: string | null;
    readonly maasBaseUrl: string;
    readonly path: string;
  }) => void;
}

export interface OpenModelStreamResult {
  readonly response: Response;
  readonly requestId?: string;
  readonly maasBaseUrl: string;
  readonly events: AsyncIterable<DriverStreamEvent>;
}

interface LoginSlot {
  phase: LoginPhase;
  url: string | null;
  error: string | null;
  account: LoginAccountSummary | null;
  startedAt: number | null;
  controller: AbortController | null;
  epoch: number;
}

export interface SiteRuntimeOptions {
  readonly siteId: SiteId;
  readonly store: CredentialStore;
  readonly rawConfig: unknown;
  readonly logger?: LoggerLike;
  readonly fetchImpl?: typeof fetch;
  readonly machineIdPath?: string;
  readonly requestTimeoutMs?: number;
  readonly onCatalogChanged?: (siteId: SiteId) => void;
}

export class SiteRuntime {
  readonly siteId: SiteId;
  readonly site: SitePreset;

  private readonly store: CredentialStore;
  private readonly rawConfig: unknown;
  private readonly logger?: LoggerLike;
  private readonly machineIdPath?: string;
  private readonly requestTimeoutMs?: number;
  private readonly onCatalogChanged?: (siteId: SiteId) => void;

  private readonly transport: SiteTransport;
  private readonly sessionBroker: MaasSessionBroker;
  private refreshInflight: Promise<StoredCredential> | null = null;
  private proactiveRefreshCooldownUntil = 0;

  private catalogSnapshot: ModelCatalogSnapshot | null = null;
  private catalogInflight: Promise<readonly ModelCatalogEntry[]> | null = null;
  private catalogAuthNoticed = false;
  private catalogTimer: ReturnType<typeof setInterval> | null = null;
  private lastAuthenticated: boolean | null = null;
  private disposed = false;

  private accountCache: { overview: AccountOverview; fetchedAt: number } | null = null;
  private accountInflight: Promise<AccountOverview> | null = null;
  private dataPolicyCache: { policy: DataPolicyState | null; fetchedAt: number } | null = null;
  private maxObservedCredits = 0;

  private readonly perfSamples: PerfSample[] = [];
  private readonly perfByModel = new Map<string, PerfSample[]>();

  private loginSlot: LoginSlot = {
    phase: 'idle',
    url: null,
    error: null,
    account: null,
    startedAt: null,
    controller: null,
    epoch: 0,
  };

  constructor(options: SiteRuntimeOptions) {
    this.siteId = options.siteId;
    this.site = siteOf(options.siteId);
    this.store = options.store;
    this.rawConfig = options.rawConfig;
    this.logger = options.logger;
    this.machineIdPath = options.machineIdPath;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.onCatalogChanged = options.onCatalogChanged;

    this.transport = createSiteTransport(
      (): VpcTlsOptions => this.config().vpc,
      // Looked up on every call: the host or another plugin may install a fetch wrapper after
      // this runtime is constructed, and a reference captured here would bypass it permanently.
      options.fetchImpl ?? ((...args) => globalThis.fetch(...args)),
    );

    this.sessionBroker = new MaasSessionBroker({
      siteId: this.siteId,
      getHostToken: async () => {
        const cred = await this.getValidCredential();
        const endpoint = resolveGatewayOrigin(cred, this.siteId);
        return {
          token: cred.token,
          endpoint,
          identityScopeKey: deriveIdentityScopeKey(cred, endpoint),
        };
      },
      fetchImpl: (endpoint, url, init) => this.transport.fetch(endpoint, url, init),
      timeoutMs: this.requestTimeoutMs,
    });
  }

  config(): ResolvedPluginConfig {
    return readPluginConfig(this.rawConfig);
  }

  disabledModels(): string[] {
    return disabledForSite(this.rawConfig, this.siteId);
  }

  allModels(): readonly ModelCatalogEntry[] {
    return this.catalogSnapshot?.models ?? [];
  }

  catalogMetadata(): ModelCatalogSnapshot | null {
    return this.catalogSnapshot;
  }

  visibleModels(): ModelCatalogEntry[] {
    return filterEnabledModels(this.allModels(), this.disabledModels());
  }

  findModel(modelId: string): ModelCatalogEntry | undefined {
    return this.allModels().find((m) => m.id === modelId);
  }

  subtaskRoute(purpose: string) {
    return this.catalogSnapshot?.subtaskRouting[purpose];
  }

  hasCatalogLoaded(): boolean {
    return this.catalogSnapshot !== null;
  }

  async hasCredential(): Promise<boolean> {
    try {
      const cred = await this.store.read(this.siteId);
      return cred !== undefined && cred.token !== '';
    } catch {
      return false;
    }
  }

  async getValidCredential(
    opts: { forceRefresh?: boolean; now?: number } = {},
  ): Promise<StoredCredential> {
    const current = await this.store.read(this.siteId);
    if (current === undefined) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }

    const now = opts.now ?? Date.now();
    const skewMs = computeRefreshSkewMs(current);
    if (!opts.forceRefresh && !isTokenExpired(current, skewMs, now)) {
      return current;
    }
    if (
      !opts.forceRefresh &&
      !isTokenExpired(current, 60_000, now) &&
      now < this.proactiveRefreshCooldownUntil
    ) {
      return current;
    }

    if (this.refreshInflight !== null) {
      return this.refreshInflight;
    }

    const run = this.refreshSerialized(now, opts.forceRefresh === true)
      .then((updated) => {
        this.proactiveRefreshCooldownUntil = 0;
        return updated;
      })
      .catch((error) => {
        if (
          !opts.forceRefresh &&
          !isTokenExpired(current, 60_000, now) &&
          error instanceof QwenError &&
          (error.code === QwenErrorCode.REFRESH_NETWORK ||
            error.code === QwenErrorCode.REFRESH_REJECTED)
        ) {
          this.proactiveRefreshCooldownUntil = now + PROACTIVE_REFRESH_RETRY_COOLDOWN_MS;
          this.logger?.warn?.(
            `dsh-qwenwork-connect: 提前续期失败（${this.siteId}，将暂用尚在有效期内的当前凭据并稍后重试）：${redactSecrets(error)}`,
          );
          return current;
        }
        throw error;
      });
    this.refreshInflight = run;
    const clear = () => {
      if (this.refreshInflight === run) this.refreshInflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  startBackgroundCatalogSync(): void {
    void this.refreshCatalog(false);
    if (this.catalogTimer !== null) return;
    this.catalogTimer = setInterval(() => {
      void this.refreshCatalog(false);
    }, CATALOG_TTL_MS);
    this.catalogTimer.unref?.();
  }

  onCredentialsReady(): void {
    if (this.disposed) return;
    this.invalidateCaches();
    this.catalogAuthNoticed = false;
    const inflight = this.catalogInflight;
    if (inflight !== null) {
      void inflight.finally(() => {
        if (!this.disposed) void this.refreshCatalog(true);
      });
      return;
    }
    void this.refreshCatalog(true);
  }

  async refreshCatalog(force = false): Promise<readonly ModelCatalogEntry[]> {
    if (this.disposed) return this.allModels();
    if (
      !force &&
      this.catalogSnapshot !== null &&
      Date.now() - this.catalogSnapshot.fetchedAt < CATALOG_TTL_MS
    ) {
      return this.catalogSnapshot.models;
    }
    if (this.catalogInflight !== null) return this.catalogInflight;

    const run = (async (): Promise<readonly ModelCatalogEntry[]> => {
      try {
        if (!(await this.hasCredential())) {
          if (this.disposed) return this.allModels();
          this.catalogSnapshot = null;
          this.syncAuthState(false);
          if (!this.catalogAuthNoticed) {
            this.catalogAuthNoticed = true;
            this.logger?.info?.(`dsh-qwenwork-connect: ${this.site.label} 尚未登录`);
          }
          return [];
        }

        const cred = await this.getValidCredential();
        const endpoint = resolveGatewayOrigin(cred, this.siteId);
        const snapshot = await fetchChatModesV2({
          siteId: this.siteId,
          endpoint,
          token: cred.token,
          fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
          timeoutMs: this.requestTimeoutMs,
        });
        if (this.disposed) return this.allModels();

        const prevSig = this.catalogSignature(this.allModels());
        const nextSig = this.catalogSignature(snapshot.models);
        this.catalogSnapshot = snapshot;
        this.catalogAuthNoticed = false;
        this.logger?.info?.(
          `dsh-qwenwork-connect: chat-modes-v2 模型目录已刷新（${this.siteId}，${snapshot.models.length} 个）`,
        );

        const notifiedAuth = this.syncAuthState(true);
        if (!notifiedAuth && prevSig !== nextSig) {
          this.onCatalogChanged?.(this.siteId);
        }
        return snapshot.models;
      } catch (error) {
        if (this.disposed) return this.allModels();
        if (isAuthQwenError(error)) {
          this.catalogSnapshot = null;
          this.syncAuthState(false);
          if (!this.catalogAuthNoticed) {
            this.catalogAuthNoticed = true;
            this.logger?.info?.(`dsh-qwenwork-connect: ${this.site.label} 凭据未就绪或已过期`);
          }
        } else {
          this.logger?.warn?.(
            `dsh-qwenwork-connect: 刷新 chat-modes-v2 目录失败（${this.siteId}）：${redactSecrets(error)}`,
          );
        }
        return this.allModels();
      }
    })();

    this.catalogInflight = run;
    const clear = () => {
      if (this.catalogInflight === run) this.catalogInflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  async openModelStream(options: OpenModelStreamOptions): Promise<OpenModelStreamResult> {
    const driver = driverForProtocol(options.protocol);
    const encoded = driver.encodeRequest(options.input);
    const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
    const firstContentTimeoutMs = options.firstContentTimeoutMs ?? DEFAULT_FIRST_CONTENT_TIMEOUT_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    const executeAttempt = async (rejectedCredentialId?: string) => {
      const maas = await this.sessionBroker.acquire({
        sessionId: options.sessionId,
        rejectedCredentialId,
        signal: options.signal,
      });

      const url = `${maas.baseUrl}${encoded.path}`;
      const headers = buildMaasRequestHeaders({
        token: maas.accessToken,
        sessionId: maas.sessionId,
        requestId: options.requestId,
        taskType: options.taskType,
        accept: 'text/event-stream',
        extraHeaders: { ...encoded.headers, ...options.extraHeaders },
      });

      const streamAbort = new AbortController();
      const headerAbort = new AbortController();
      const headerTimer = setTimeout(
        () =>
          headerAbort.abort(
            new DOMException(`response header timeout after ${headerTimeoutMs}ms`, 'TimeoutError'),
          ),
        headerTimeoutMs,
      );

      const requestSignals = [headerAbort.signal, streamAbort.signal];
      if (options.signal) requestSignals.push(options.signal);

      let response: Response;
      try {
        response = await this.transport.fetch(maas.baseUrl, url, {
          method: 'POST',
          headers,
          body: JSON.stringify(encoded.body),
          signal: AbortSignal.any(requestSignals),
        });
      } finally {
        clearTimeout(headerTimer);
      }

      return { maas, response, streamAbort };
    };

    let attempt = await executeAttempt();
    if (attempt.response.status === 401) {
      await attempt.response.body?.cancel().catch(() => undefined);
      attempt = await executeAttempt(attempt.maas.credentialId);
    }

    const requestId = pickRequestId(attempt.response.headers);
    options.onHeaders?.({
      status: attempt.response.status,
      requestId,
      contentType: attempt.response.headers.get('content-type'),
      maasBaseUrl: attempt.maas.baseUrl,
      path: encoded.path,
    });

    const events = iterateDriverEvents(attempt.response, driver.createStreamParser(), {
      streamAbort: attempt.streamAbort,
      callerSignal: options.signal,
      firstContentTimeoutMs,
      idleTimeoutMs,
    });

    return {
      response: attempt.response,
      requestId,
      maasBaseUrl: attempt.maas.baseUrl,
      events,
    };
  }

  async runWebSearch(params: {
    readonly query: string;
    readonly maxResults?: number;
    readonly timeRange?: WebSearchTimeRange;
    readonly sessionId?: string;
    readonly signal?: AbortSignal;
  }): Promise<WebSearchResponse> {
    const run = async (rejectedCredentialId?: string) => {
      const maas = await this.sessionBroker.acquire({
        sessionId: params.sessionId,
        rejectedCredentialId,
        signal: params.signal,
      });
      return {
        maas,
        result: await runMaasWebSearch({
          maasBaseUrl: maas.baseUrl,
          accessToken: maas.accessToken,
          sessionId: maas.sessionId,
          query: params.query,
          maxResults: params.maxResults,
          timeRange: params.timeRange,
          fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
          timeoutMs: this.requestTimeoutMs,
          signal: params.signal,
        }),
      };
    };

    try {
      return (await run()).result;
    } catch (error) {
      if (isQwenError(error) && error.code === QwenErrorCode.API_UNAUTHORIZED) {
        const maas = await this.sessionBroker.acquire({
          sessionId: params.sessionId,
          signal: params.signal,
        });
        return (await run(maas.credentialId)).result;
      }
      throw error;
    }
  }

  async fetchAccountOverviewCached(force = false): Promise<AccountOverview> {
    if (
      !force &&
      this.accountCache !== null &&
      Date.now() - this.accountCache.fetchedAt < ACCOUNT_CACHE_TTL_MS
    ) {
      return this.accountCache.overview;
    }
    if (!force && this.accountInflight !== null) {
      return this.accountInflight;
    }

    const run = (async () => {
      const cred = await this.getValidCredential();
      const endpoint = resolveGatewayOrigin(cred, this.siteId);
      const overview = await fetchAccountOverview({
        siteId: this.siteId,
        endpoint,
        token: cred.token,
        fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
        timeoutMs: this.requestTimeoutMs,
      });
      await this.persistAccountIdentity(cred.token, overview.user).catch(() => undefined);
      this.accountCache = { overview, fetchedAt: Date.now() };
      const remaining = overview.quota.remaining;
      if (typeof remaining === 'number' && Number.isFinite(remaining) && remaining > this.maxObservedCredits) {
        this.maxObservedCredits = remaining;
      }
      return overview;
    })();

    this.accountInflight = run;
    const clear = () => {
      if (this.accountInflight === run) this.accountInflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  async updateDataPolicy(mode: DataPolicyMode, signal?: AbortSignal): Promise<DataPolicyState> {
    const cred = await this.getValidCredential();
    const endpoint = resolveGatewayOrigin(cred, this.siteId);
    const updated = await updateDataPolicySetting({
      siteId: this.siteId,
      endpoint,
      token: cred.token,
      mode,
      fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
      timeoutMs: this.requestTimeoutMs,
      signal,
    });
    this.dataPolicyCache = { policy: updated, fetchedAt: Date.now() };
    this.accountCache = null;
    return updated;
  }

  private async resolveDataPolicy(
    overview: AccountOverview,
    force = false,
  ): Promise<DataPolicyState | undefined> {
    if (!overview.user.isBiz) {
      return overview.dataSharingMode !== undefined
        ? {
            mode: overview.dataSharingMode,
            modifiable: true,
            userType: 'personal',
          }
        : undefined;
    }

    if (
      !force &&
      this.dataPolicyCache !== null &&
      Date.now() - this.dataPolicyCache.fetchedAt < DATA_POLICY_CACHE_TTL_MS
    ) {
      return this.dataPolicyCache.policy ?? undefined;
    }

    try {
      const cred = await this.getValidCredential();
      const endpoint = resolveGatewayOrigin(cred, this.siteId);
      const policy = await fetchEnterpriseDataPolicy({
        siteId: this.siteId,
        endpoint,
        token: cred.token,
        fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
        timeoutMs: this.requestTimeoutMs,
      });
      this.dataPolicyCache = { policy, fetchedAt: Date.now() };
      return policy ?? undefined;
    } catch {
      return this.dataPolicyCache?.policy ?? undefined;
    }
  }

  async listIdentities(signal?: AbortSignal): Promise<IdentityItem[]> {
    const cred = await this.getValidCredential();
    const endpoint = resolveGatewayOrigin(cred, this.siteId);
    return fetchAuthIdentities({
      siteId: this.siteId,
      endpoint,
      credential: cred,
      fetchImpl: (url, init) => this.transport.fetch(endpoint, String(url), init ?? {}),
      timeoutMs: this.requestTimeoutMs,
      signal,
    });
  }

  async switchIdentity(target: SwitchIdentityTarget, signal?: AbortSignal): Promise<StoredCredential> {
    const cred = await this.getValidCredential();
    const endpoint = resolveGatewayOrigin(cred, this.siteId);
    const next = await switchAuthIdentity({
      siteId: this.siteId,
      endpoint,
      credential: cred,
      target,
      fetchImpl: (url, init) => this.transport.fetch(endpoint, String(url), init ?? {}),
      timeoutMs: this.requestTimeoutMs,
      signal,
    });
    await this.store.write(this.siteId, next);
    this.invalidateCaches();
    await this.refreshCatalog(true);
    return next;
  }

  async loginWithPat(personalToken: string, signal?: AbortSignal): Promise<StoredCredential> {
    const machineId = await getOrCreateMachineId(this.machineIdPath);
    const credential = await exchangePersonalAccessToken({
      siteId: this.siteId,
      personalToken,
      machineId,
      fetchImpl: (url, init) => this.transport.fetch(this.site.gateway, String(url), init ?? {}),
      timeoutMs: this.requestTimeoutMs,
      signal,
    });
    await this.store.write(this.siteId, credential);
    const enriched = await this.backfillCredentialIdentity(credential, signal);
    this.invalidateCaches();
    await this.refreshCatalog(true);
    this.syncAuthState(true, true);
    return enriched;
  }

  async ping(signal?: AbortSignal): Promise<PingResponse> {
    const cred = await this.store.read(this.siteId).catch(() => undefined);
    const gateway = cred ? resolveGatewayOrigin(cred, this.siteId) : this.site.gateway;
    try {
      const pingResult = await pingGatewayEndpoint({
        endpoint: gateway,
        fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
        signal,
      });

      let maasBaseUrl = this.sessionBroker.getLastKnownBaseUrl();
      let maasSessionReady = false;
      if (cred !== undefined) {
        try {
          const maas = await this.sessionBroker.acquire({ signal });
          maasBaseUrl = maas.baseUrl;
          maasSessionReady = true;
        } catch {
          maasSessionReady = false;
        }
      }

      return {
        ok: pingResult.ok,
        siteId: this.siteId,
        gateway,
        gatewayLatencyMs: pingResult.latencyMs,
        ...(maasBaseUrl ? { maasBaseUrl } : {}),
        maasSessionReady,
      };
    } catch (error) {
      return {
        ok: false,
        siteId: this.siteId,
        gateway,
        gatewayLatencyMs: 0,
        maasSessionReady: false,
        error: redactSecrets(error, 200),
      };
    }
  }

  async buildStatusResponse(force = false): Promise<SiteStatusResponse> {
    const base = {
      provider: this.site.provider,
      siteId: this.siteId,
      siteLabel: this.site.label,
      gateway: this.site.gateway,
      settings: settingsSnapshotOf(this.rawConfig),
      ...(this.sessionBroker.getLastKnownBaseUrl()
        ? { maasBaseUrl: this.sessionBroker.getLastKnownBaseUrl() }
        : {}),
    };

    const cred = await this.store.read(this.siteId).catch(() => undefined);
    if (cred === undefined) {
      return { ...base, status: 'signed-out' };
    }

    const gateway = resolveGatewayOrigin(cred, this.siteId);
    if (force || !this.hasCatalogLoaded()) {
      await this.refreshCatalog(force);
    }

    try {
      const overview = await this.fetchAccountOverviewCached(force);
      const dataPolicy = await this.resolveDataPolicy(overview, force);
      const remaining = overview.quota.remaining;
      const total = overview.quota.total;
      const creditBaseline =
        typeof total === 'number' && total > 0
          ? total
          : Math.max(CREDIT_BASELINE_SEED, this.maxObservedCredits, remaining ?? 0);

      const perf = this.perfSummary();
      const contextWindowTier = this.config().generation.contextWindowTier;
      return {
        ...base,
        gateway,
        status: 'signed-in',
        nickname: overview.user.name ?? overview.user.username ?? cred.user.name ?? undefined,
        account: overview.user.email ?? overview.user.username ?? undefined,
        ...(overview.user.organizationName ? { organizationName: overview.user.organizationName } : {}),
        ...(remaining !== null ? { remaining } : {}),
        ...(overview.quota.used !== null ? { used: overview.quota.used } : {}),
        ...(total !== null ? { total } : {}),
        ...(overview.quota.usedPercentage !== null
          ? { usedPercentage: overview.quota.usedPercentage }
          : {}),
        ...(overview.plan.name ? { tierName: overview.plan.name } : {}),
        ...(overview.plan.pid ? { tier: overview.plan.pid } : {}),
        isPersonal: overview.plan.isPersonalVersion,
        ...(overview.plan.nextDueDate ? { nextDueDate: overview.plan.nextDueDate } : {}),
        ...(overview.quota.nextResetAt ? { nextResetAt: overview.quota.nextResetAt } : {}),
        wallets: overview.wallets,
        creditBaseline,
        models: catalogForCard(this.allModels(), this.disabledModels(), contextWindowTier),
        ...(perf !== undefined ? { perf } : {}),
        ...(dataPolicy !== undefined ? { dataPolicy } : {}),
      };
    } catch (error) {
      if (isAuthQwenError(error)) {
        return {
          ...base,
          gateway,
          status: 'signed-out',
          error: isQwenError(error)
            ? error.toJSON()
            : { code: QwenErrorCode.API_UNAUTHORIZED, message: redactSecrets(error, 200) },
        };
      }
      return {
        ...base,
        gateway,
        status: 'unavailable',
        nickname: cred.user.name ?? cred.user.username ?? undefined,
        account: cred.user.email ?? undefined,
        models: catalogForCard(
          this.allModels(),
          this.disabledModels(),
          this.config().generation.contextWindowTier,
        ),
        error: isQwenError(error)
          ? error.toJSON()
          : { code: QwenErrorCode.API_ERROR, message: redactSecrets(error, 200) },
      };
    }
  }

  async startLogin(): Promise<LoginStartResponse> {
    this.cancelLogin();
    const machineId = await getOrCreateMachineId(this.machineIdPath);
    const { verifier, challenge } = createPkce();
    const nonce = crypto.randomUUID();
    const url = buildAuthUrl({
      siteId: this.siteId,
      challenge,
      nonce,
      machineId,
    });

    const controller = new AbortController();
    const epoch = this.loginSlot.epoch + 1;
    this.loginSlot = {
      phase: 'pending',
      url,
      error: null,
      account: null,
      startedAt: Date.now(),
      controller,
      epoch,
    };

    void (async () => {
      try {
        const payload = await pollDeviceToken({
          siteId: this.siteId,
          nonce,
          verifier,
          signal: controller.signal,
          fetchImpl: (u, init) => this.transport.fetch(this.site.gateway, String(u), init ?? {}),
        });
        if (this.disposed || this.loginSlot.epoch !== epoch) return;

        const credential = credentialFromPollPayload(payload, {
          siteId: this.siteId,
          machineId,
        });
        await this.store.write(this.siteId, credential);
        const enriched = await this.backfillCredentialIdentity(credential, controller.signal);
        if (this.disposed || this.loginSlot.epoch !== epoch) return;
        this.invalidateCaches();
        await this.refreshCatalog(true);
        this.syncAuthState(true, true);

        if (this.loginSlot.epoch === epoch) {
          this.loginSlot = {
            ...this.loginSlot,
            phase: 'ready',
            controller: null,
            account: {
              id: enriched.user.id,
              name: enriched.user.name,
              organizationId: enriched.user.organizationId,
              email: enriched.user.email,
            },
          };
        }
      } catch (error) {
        if (this.disposed || this.loginSlot.epoch !== epoch) return;
        this.loginSlot = {
          ...this.loginSlot,
          phase: 'failed',
          controller: null,
          error: redactSecrets(error, 200),
        };
      }
    })();

    return {
      phase: 'pending',
      url,
      siteId: this.siteId,
    };
  }

  getLoginStatus(): LoginStatusResponse {
    return {
      phase: this.loginSlot.phase,
      url: this.loginSlot.url,
      error: this.loginSlot.error,
      account: this.loginSlot.account,
      siteId: this.siteId,
      siteLabel: this.site.label,
    };
  }

  async logout(): Promise<boolean> {
    this.cancelLogin();
    const removed = await this.store.clear(this.siteId);
    this.invalidateCaches();
    this.catalogSnapshot = null;
    this.maxObservedCredits = 0;
    this.syncAuthState(false, true);
    return removed;
  }

  recordPerf(modelId: string, sample: PerfSample): void {
    this.perfSamples.push(sample);
    if (this.perfSamples.length > PERF_WINDOW) this.perfSamples.shift();
    let list = this.perfByModel.get(modelId);
    if (list === undefined) {
      list = [];
      this.perfByModel.set(modelId, list);
    }
    list.push(sample);
    if (list.length > PERF_WINDOW) list.shift();
  }

  perfSummary(modelId?: string): PerfSummary | undefined {
    const samples = modelId !== undefined ? this.perfByModel.get(modelId) : this.perfSamples;
    if (!samples || samples.length === 0) return undefined;
    const count = samples.length;
    const sumTtft = samples.reduce((acc, s) => acc + s.ttftMs, 0);
    const sumSpeed = samples.reduce((acc, s) => acc + s.charsPerSec, 0);
    const sumTotal = samples.reduce((acc, s) => acc + s.totalMs, 0);
    const last = samples[count - 1]!;
    return {
      samples: count,
      ttftMs: Math.round(sumTtft / count),
      charsPerSec: Number((sumSpeed / count).toFixed(1)),
      totalMs: Math.round(sumTotal / count),
      lastTtftMs: Math.round(last.ttftMs),
      lastCharsPerSec: Number(last.charsPerSec.toFixed(1)),
    };
  }

  invalidateCaches(): void {
    this.accountCache = null;
    this.dataPolicyCache = null;
    this.proactiveRefreshCooldownUntil = 0;
    this.sessionBroker.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.cancelLogin();
    if (this.catalogTimer !== null) {
      clearInterval(this.catalogTimer);
      this.catalogTimer = null;
    }
    this.sessionBroker.clear();
    this.transport.dispose();
  }

  private cancelLogin(): void {
    this.loginSlot.epoch += 1;
    this.loginSlot.controller?.abort();
    this.loginSlot = {
      phase: 'idle',
      url: null,
      error: null,
      account: null,
      startedAt: null,
      controller: null,
      epoch: this.loginSlot.epoch,
    };
  }

  private syncAuthState(authenticated: boolean, forceNotify = false): boolean {
    if (this.disposed) return false;
    const changed = this.lastAuthenticated !== null && this.lastAuthenticated !== authenticated;
    this.lastAuthenticated = authenticated;
    if (forceNotify || changed) {
      this.onCatalogChanged?.(this.siteId);
      return true;
    }
    return false;
  }

  private catalogSignature(models: readonly ModelCatalogEntry[]): string {
    return models.map((m) => `${m.id}:${m.format}:${m.billingRate}`).join(',');
  }

  private async resolveMissingTeamId(
    credential: StoredCredential,
    endpoint: string,
    signal?: AbortSignal,
  ): Promise<AccountIdentitySnapshot | null> {
    try {
      const identity = await fetchAccountIdentity({
        siteId: this.siteId,
        endpoint,
        token: credential.token,
        fetchImpl: (ep, url, init) => this.transport.fetch(ep, url, init),
        timeoutMs: this.requestTimeoutMs,
        signal,
      });
      if (identity.teamId !== null || !identity.isBiz) {
        return identity;
      }
    } catch {
      /* fallback to identities directory below */
    }

    try {
      const identities = await fetchAuthIdentities({
        siteId: this.siteId,
        endpoint,
        credential,
        fetchImpl: (url, init) => this.transport.fetch(endpoint, String(url), init ?? {}),
        timeoutMs: this.requestTimeoutMs,
        signal,
      });
      const matched =
        identities.find((item) => item.current && item.teamId !== null) ??
        identities.find(
          (item) =>
            item.target === 'biz' &&
            item.teamId !== null &&
            (credential.user.organizationId === null ||
              item.orgId === credential.user.organizationId) &&
            (credential.user.id === null || item.userId === credential.user.id),
        );
      if (matched !== undefined) {
        return {
          isBiz: matched.target === 'biz',
          organizationId: matched.orgId,
          teamId: matched.teamId,
        };
      }
    } catch {
      /* non-fatal; buildRefreshRequestBody will safely omit target/team_id */
    }
    return null;
  }

  private async persistAccountIdentity(
    expectedToken: string,
    identity: AccountIdentitySnapshot,
  ): Promise<StoredCredential | undefined> {
    return this.store.update(this.siteId, async (stored) => {
      if (stored === undefined || stored.token !== expectedToken) return undefined;
      const nextTarget = identity.isBiz ? 'biz' : 'c';
      const nextOrgId = identity.organizationId ?? stored.user.organizationId;
      const nextTeamId = identity.teamId ?? stored.user.teamId;
      if (
        stored.accountTarget === nextTarget &&
        stored.user.organizationId === nextOrgId &&
        stored.user.teamId === nextTeamId
      ) {
        return undefined;
      }
      return {
        ...stored,
        accountTarget: nextTarget,
        user: {
          ...stored.user,
          organizationId: nextOrgId,
          teamId: nextTeamId,
        },
      };
    });
  }

  private async backfillCredentialIdentity(
    credential: StoredCredential,
    signal?: AbortSignal,
  ): Promise<StoredCredential> {
    if (credential.accountTarget !== 'biz' || credential.user.teamId !== null) {
      return credential;
    }
    const endpoint = resolveGatewayOrigin(credential, this.siteId);
    const resolved = await this.resolveMissingTeamId(credential, endpoint, signal);
    if (resolved === null) return credential;
    const persisted = await this.persistAccountIdentity(credential.token, resolved).catch(
      () => undefined,
    );
    return persisted ?? credential;
  }

  private async refreshSerialized(now: number, force: boolean): Promise<StoredCredential> {
    const updated = await this.store.update(this.siteId, async (current) => {
      if (current === undefined) {
        throw new QwenError(
          QwenErrorCode.CREDENTIALS_MISSING,
          `未找到 ${this.site.label} 登录凭据。`,
        );
      }
      if (!force && !isTokenExpired(current, computeRefreshSkewMs(current), now)) {
        return undefined;
      }
      if (!current.refreshToken) {
        throw new QwenError(
          QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH,
          '登录已过期且凭据中缺少 refresh token。',
        );
      }

      const endpoint = resolveGatewayOrigin(current, this.siteId);
      let effective = current;
      if (
        effective.accountTarget === 'biz' &&
        !effective.user.teamId &&
        !isTokenExpired(effective, 5_000, now)
      ) {
        const resolved = await this.resolveMissingTeamId(effective, endpoint);
        if (resolved !== null) {
          effective = {
            ...effective,
            accountTarget: resolved.isBiz ? 'biz' : 'c',
            user: {
              ...effective.user,
              organizationId: resolved.organizationId ?? effective.user.organizationId,
              teamId: resolved.teamId ?? effective.user.teamId,
            },
          };
        }
      }

      const refreshed = await refreshDeviceToken({
        siteId: this.siteId,
        endpoint,
        credential: effective,
        fetchImpl: (url, init) => this.transport.fetch(endpoint, String(url), init ?? {}),
        timeoutMs: this.requestTimeoutMs,
        now,
      });
      const rotatedRefresh =
        refreshed.refreshToken !== null && refreshed.refreshToken !== effective.refreshToken;
      const nextRefreshExpiresAt =
        refreshed.refreshTokenExpiresAt !== null
          ? refreshed.refreshTokenExpiresAt
          : rotatedRefresh
            ? null
            : effective.refreshTokenExpiresAt;
      return {
        ...effective,
        token: refreshed.token,
        refreshToken: refreshed.refreshToken ?? effective.refreshToken,
        expiresAt: refreshed.expiresAt,
        refreshTokenExpiresAt: nextRefreshExpiresAt,
      };
    });

    if (updated === undefined) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${this.site.label} 登录凭据。`,
      );
    }
    return updated;
  }
}
