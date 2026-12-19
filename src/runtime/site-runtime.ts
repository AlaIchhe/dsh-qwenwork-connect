/** Public per-site facade. Owns login transitions and the lifetime of identity-bound state. */
import type { AccountOverview } from '../protocol/account/account-api.js';
import {
  type CredentialStore,
  deriveIdentityScopeKey,
  resolveGatewayOrigin,
  type StoredCredential,
} from '../protocol/auth/credentials.js';
import { createDeviceLoginSession } from '../protocol/auth/device-flow.js';
import type { SwitchIdentityTarget } from '../protocol/auth/identities.js';
import { isAuthQwenError, isQwenError, QwenErrorCode, redactSecrets } from '../protocol/errors.js';
import { buildGatewayClientHeaders } from '../protocol/headers.js';
import { isRecord } from '../protocol/http.js';
import { normalizeDesktopSessionUuid } from '../protocol/maas/session-broker.js';
import { type FetchLike, requestJson } from '../protocol/request.js';
import type { WebSearchResponse } from '../protocol/tools/web-search.js';
import type { ModelCatalogEntry, ModelCatalogSnapshot } from '../shared/catalog.js';
import type {
  DataPolicyMode,
  DataPolicyState,
  IdentityItem,
  LoginStartResponse,
  LoginStatusResponse,
  PerfSummary,
  PingResponse,
  SiteStatusResponse,
} from '../shared/contracts.js';
import type { LoggerLike } from '../shared/logger.js';
import { type SiteId, type SitePreset, siteOf } from '../shared/sites.js';
import { type ResolvedPluginConfig, readPluginConfig, settingsSnapshotOf } from './config.js';
import {
  ModelGateway,
  type OpenModelStreamOptions,
  type OpenModelStreamResult,
  type WebSearchOptions,
} from './model-gateway.js';
import { catalogForCard, disabledForSite, filterEnabledModels } from './model-preferences.js';
import { type PerfSample, SitePerformance } from './performance.js';
import { SiteAccount } from './site-account.js';
import { SiteCatalog } from './site-catalog.js';
import { SiteCredentials } from './site-credentials.js';
import { createSiteTransport, type SiteTransport } from './transport.js';

export type { OpenModelStreamOptions, OpenModelStreamResult, PerfSample };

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

type LoginSlot = Omit<LoginStatusResponse, 'siteId' | 'siteLabel'>;
const IDLE: LoginSlot = { phase: 'idle', url: null, error: null, account: null };
const MAX_SESSION_TITLE_CODE_POINTS = 50;

function normalizeQwenSessionTitle(raw: string): string {
  const withoutControlCharacters = Array.from(raw, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f ? ' ' : character;
  }).join('');
  const cleaned = withoutControlCharacters.replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, MAX_SESSION_TITLE_CODE_POINTS).join('');
}

export class SiteRuntime {
  readonly siteId: SiteId;
  readonly site: SitePreset;
  private readonly transport: SiteTransport;
  private readonly credentials: SiteCredentials;
  private readonly gateway: ModelGateway;
  private readonly catalog: SiteCatalog;
  private readonly performance = new SitePerformance();
  private account: SiteAccount;
  private login: LoginSlot = IDLE;
  private loginController?: AbortController;
  private identityWrites = Promise.resolve();
  private readonly sessionCreatedAt = new Map<string, string>();
  private readonly sessionTitleSynced = new Map<string, string>();
  private readonly sessionTitleSyncs = new Map<string, { name: string; task: Promise<boolean> }>();
  private disposed = false;

  constructor(private readonly options: SiteRuntimeOptions) {
    const { siteId, store, fetchImpl, requestTimeoutMs, logger, onCatalogChanged } = options;
    this.siteId = siteId;
    this.site = siteOf(siteId);
    this.transport = createSiteTransport(() => this.config().vpc, fetchImpl);
    this.credentials = new SiteCredentials(siteId, store, this.transport, requestTimeoutMs, logger);
    this.gateway = new ModelGateway(this.credentials, this.transport, requestTimeoutMs);
    this.catalog = new SiteCatalog(this.credentials, onCatalogChanged, logger);
    this.account = new SiteAccount(this.credentials);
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

  allModels(): readonly ModelCatalogEntry[] {
    return this.catalog.models;
  }

  catalogMetadata(): ModelCatalogSnapshot | null {
    return this.catalog.snapshot;
  }

  visibleModels(): ModelCatalogEntry[] {
    return filterEnabledModels(this.allModels(), this.disabledModels());
  }

  findModel(modelId: string): ModelCatalogEntry | undefined {
    return this.allModels().find((m) => m.id === modelId);
  }

  subtaskRoute(purpose: string) {
    return this.catalog.snapshot?.subtaskRouting[purpose];
  }

  hasCatalogLoaded(): boolean {
    return this.catalog.snapshot !== null;
  }

  hasCredential(): Promise<boolean> {
    return this.credentials.hasCredential();
  }

  getValidCredential(
    opts: { forceRefresh?: boolean; now?: number } = {},
  ): Promise<StoredCredential> {
    return this.credentials.getValidCredential(opts);
  }

  startBackgroundCatalogSync(): void {
    this.catalog.start();
  }

  onCredentialsReady(): void {
    if (this.disposed) return;
    this.resetIdentity();
    void this.refreshCatalog(true);
  }

  refreshCatalog(force = false): Promise<readonly ModelCatalogEntry[]> {
    return this.catalog.refresh(force);
  }

  openModelStream(options: OpenModelStreamOptions): Promise<OpenModelStreamResult> {
    return this.gateway.openModelStream(options);
  }

  /**
   * Mirror a DSH session title to the QwenWork desktop session record so the
   * billing page can display the real conversation name instead of its
   * fallback label. Best-effort: failures never affect the chat request.
   */
  async syncSessionTitle(sessionId: string, title: string): Promise<boolean> {
    if (!this.config().billing.syncSessionTitle) return false;
    const uuid = normalizeDesktopSessionUuid(sessionId);
    const name = normalizeQwenSessionTitle(title);
    if (uuid === undefined || name === '') return false;

    let credential: StoredCredential;
    let endpoint: string;
    let cacheKey: string;
    try {
      credential = await this.credentials.getValidCredential();
      endpoint = resolveGatewayOrigin(credential, this.siteId);
      const identityKey = deriveIdentityScopeKey(credential, endpoint);
      cacheKey = `${identityKey}:${uuid}`;
      if (this.sessionTitleSynced.get(cacheKey) === name) return true;
    } catch (error) {
      this.options.logger?.debug?.('dsh-qwenwork-connect: 会话标题同步失败', error);
      return false;
    }

    const pending = this.sessionTitleSyncs.get(cacheKey);
    if (pending?.name === name) return pending.task;
    // Serialize renames for one row: a slow older report must not overwrite the latest title.
    const previous = pending?.task ?? Promise.resolve(true);
    const send = () => this.sendSessionTitle(cacheKey, uuid, name, endpoint, credential);
    const task = previous.then(send, send).finally(() => {
      if (this.sessionTitleSyncs.get(cacheKey)?.task === task)
        this.sessionTitleSyncs.delete(cacheKey);
    });
    this.sessionTitleSyncs.set(cacheKey, { name, task });
    return task;
  }

  private async sendSessionTitle(
    cacheKey: string,
    uuid: string,
    name: string,
    endpoint: string,
    credential: StoredCredential,
  ): Promise<boolean> {
    const headers = {
      ...buildGatewayClientHeaders(this.site, { token: credential.token }),
      'Content-Type': 'application/json',
      'x-client-source': 'desktop',
    };
    const fetchImpl = this.transport.forEndpoint(endpoint);
    const report = (createdAt: string) =>
      requestJson({
        label: 'syncSessionTitle',
        operation: '同步千问办公会话标题',
        url: `${endpoint}/api/desktop-sessions/report`,
        init: {
          method: 'POST',
          headers,
          body: JSON.stringify({
            session_id: uuid,
            session_name: name,
            created_at: createdAt,
            updated_at: new Date().toISOString(),
          }),
        },
        fetchImpl,
      });
    try {
      const nowIso = new Date().toISOString();
      const createdAt = this.sessionCreatedAt.get(cacheKey) ?? nowIso;
      try {
        await report(createdAt);
        this.sessionCreatedAt.set(cacheKey, createdAt);
        this.sessionTitleSynced.set(cacheKey, name);
        return true;
      } catch (error) {
        if (!isQwenError(error) || error.status !== 409) throw error;
      }

      // `desktop-sessions/report` is create-or-update keyed by session_id plus
      // created_at. Read the server's timestamp, then update the existing row.
      const existing = await requestJson({
        label: 'readSessionTitle',
        operation: '读取千问办公会话记录',
        url: `${endpoint}/api/chat-sessions/${uuid}`,
        init: { method: 'GET', headers },
        fetchImpl,
      });
      const record = isRecord(existing.data) ? existing.data : undefined;
      const serverCreatedAt =
        typeof record?.created_at === 'string' && record.created_at.trim() !== ''
          ? record.created_at
          : nowIso;
      await report(serverCreatedAt);
      this.sessionCreatedAt.set(cacheKey, serverCreatedAt);
      this.sessionTitleSynced.set(cacheKey, name);
      return true;
    } catch (error) {
      this.options.logger?.debug?.('dsh-qwenwork-connect: 会话标题同步失败', error);
      return false;
    }
  }

  runWebSearch(params: WebSearchOptions): Promise<WebSearchResponse> {
    return this.gateway.runWebSearch(params);
  }

  ping(signal?: AbortSignal): Promise<PingResponse> {
    return this.gateway.ping(signal);
  }

  recordPerf(modelId: string, sample: PerfSample): void {
    this.performance.record(modelId, sample);
  }

  perfSummary(modelId?: string): PerfSummary | undefined {
    return this.performance.summary(modelId);
  }

  fetchAccountOverviewCached(force = false): Promise<AccountOverview> {
    return this.account.fetchOverview(force);
  }

  updateDataPolicy(mode: DataPolicyMode, signal?: AbortSignal): Promise<DataPolicyState> {
    return this.account.updatePolicy(mode, signal);
  }

  async buildStatusResponse(force = false, signal?: AbortSignal): Promise<SiteStatusResponse> {
    const account = this.account;
    const base = {
      provider: this.site.provider,
      siteId: this.siteId,
      siteLabel: this.site.label,
      gateway: this.site.gateway,
      settings: settingsSnapshotOf(this.resolveRawConfig()),
    };
    const signedOut = { ...base, status: 'signed-out' } as const;

    let cred: StoredCredential | undefined;
    try {
      cred = await this.options.store.read(this.siteId);
    } catch (cause) {
      const error = isQwenError(cause)
        ? cause.toJSON()
        : { code: QwenErrorCode.SCHEMA_INVALID, message: redactSecrets(cause, 200) };
      return { ...base, status: 'unavailable', error };
    }

    signal?.throwIfAborted();
    if (!cred || account !== this.account) return signedOut;
    if (force || !this.hasCatalogLoaded()) await this.refreshCatalog(force);
    signal?.throwIfAborted();
    if (account !== this.account) return signedOut;

    const maasBaseUrl = this.gateway.lastBaseUrl;
    const connected = {
      ...base,
      gateway: resolveGatewayOrigin(cred, this.siteId),
      ...(maasBaseUrl ? { maasBaseUrl } : {}),
    };
    const models = () =>
      catalogForCard(this.allModels(), this.disabledModels(), base.settings.contextWindowTier);
    try {
      const overview = await account.fetchOverview(force);
      signal?.throwIfAborted();
      const dataPolicy = await account.resolvePolicy(overview, force);
      signal?.throwIfAborted();
      if (account !== this.account) return signedOut;
      const { user, plan, quota, wallets } = overview;
      const perf = this.perfSummary();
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
        creditBaseline: account.creditBaseline(overview),
        models: models(),
        ...(perf ? { perf } : {}),
        ...(dataPolicy ? { dataPolicy } : {}),
      };
    } catch (cause) {
      if (signal?.aborted) throw cause;
      if (account !== this.account) return signedOut;
      const auth = isAuthQwenError(cause);
      const error = isQwenError(cause)
        ? cause.toJSON()
        : {
            code: auth ? QwenErrorCode.API_UNAUTHORIZED : QwenErrorCode.API_ERROR,
            message: redactSecrets(cause, 200),
          };
      if (auth) return { ...connected, status: 'signed-out', error };
      return {
        ...connected,
        status: 'unavailable',
        nickname: cred.user.name ?? cred.user.username ?? undefined,
        account: cred.user.email ?? undefined,
        models: models(),
        error,
      };
    }
  }

  listIdentities(signal?: AbortSignal): Promise<IdentityItem[]> {
    return this.credentials.listIdentities(signal);
  }

  async switchIdentity(
    target: SwitchIdentityTarget,
    signal?: AbortSignal,
  ): Promise<StoredCredential> {
    const scope = this.beginLogin(signal);
    const next = await this.credentials.switchIdentity(target, scope);
    return this.commitLogin(next, scope, false);
  }

  async loginWithPat(personalToken: string, signal?: AbortSignal): Promise<StoredCredential> {
    const scope = this.beginLogin(signal);
    const cred = await this.credentials.exchangePat(
      personalToken,
      this.options.machineIdPath,
      scope,
    );
    return this.commitLogin(cred, scope, true);
  }

  /**
   * Synchronous-await device-flow login for CLI / headless callers, sharing the
   * exact same VPC transport, credential store serialization, and enterprise
   * `teamId` backfill as browser-initiated login.
   */
  async loginWithDeviceFlow(
    opts: { readonly onUrl?: (url: string) => void; readonly signal?: AbortSignal } = {},
  ): Promise<{ readonly url: string; readonly credential: StoredCredential }> {
    const scope = this.beginLogin(opts.signal);
    const session = await createDeviceLoginSession({
      siteId: this.siteId,
      machineIdPath: this.options.machineIdPath,
      fetchImpl: this.credentials.fetchAt(this.site.gateway),
      signal: scope,
    });
    opts.onUrl?.(session.url);
    const cred = await session.wait(scope);
    const committed = await this.commitLogin(cred, scope, true);
    return { url: session.url, credential: committed };
  }

  async startLogin(): Promise<LoginStartResponse> {
    const signal = this.beginLogin();
    const session = await createDeviceLoginSession({
      siteId: this.siteId,
      machineIdPath: this.options.machineIdPath,
      fetchImpl: this.credentials.fetchAt(this.site.gateway),
      signal,
    });
    this.login = { ...IDLE, phase: 'pending', url: session.url };
    void session
      .wait(signal)
      .then(async (cred) => {
        const { user } = await this.commitLogin(cred, signal, true);
        if (signal.aborted) return;
        const { id, name, organizationId, email } = user;
        this.login = {
          ...this.login,
          phase: 'ready',
          account: { id, name, organizationId, email },
        };
      })
      .catch((error) => {
        if (!signal.aborted) {
          this.login = { ...this.login, phase: 'failed', error: redactSecrets(error, 200) };
        }
      });
    return { phase: 'pending', url: session.url, siteId: this.siteId };
  }

  getLoginStatus(): LoginStatusResponse {
    return { ...this.login, siteId: this.siteId, siteLabel: this.site.label };
  }

  logout(): Promise<boolean> {
    this.cancelLogin();
    return this.changeIdentity(() => this.options.store.clear(this.siteId));
  }

  invalidateCaches(): void {
    this.account.dispose();
    this.account = new SiteAccount(this.credentials);
    this.credentials.reset();
    this.gateway.clear();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancelLogin();
    this.catalog.dispose();
    this.account.dispose();
    this.gateway.clear();
    this.sessionTitleSyncs.clear();
    this.transport.dispose();
  }

  private resetIdentity(): void {
    this.invalidateCaches();
    this.catalog.reset();
  }

  private cancelLogin(): void {
    this.loginController?.abort();
    this.loginController = undefined;
    this.login = IDLE;
  }

  private beginLogin(signal?: AbortSignal): AbortSignal {
    if (this.disposed) throw new DOMException('Site runtime disposed', 'AbortError');
    this.cancelLogin();
    this.loginController = new AbortController();
    const scope = this.loginController.signal;
    return signal ? AbortSignal.any([scope, signal]) : scope;
  }

  // A store write already in progress cannot be aborted. Order clear after it,
  // without making logout wait for a remote login or a catalog refresh.
  private changeIdentity<T>(write: () => Promise<T>): Promise<T> {
    const run = this.identityWrites.then(async () => {
      const result = await write();
      if (!this.disposed) this.resetIdentity();
      return result;
    });
    this.identityWrites = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async commitLogin(cred: StoredCredential, signal: AbortSignal, enrich: boolean) {
    await this.changeIdentity(() => {
      signal.throwIfAborted();
      return this.options.store.write(this.siteId, cred);
    });
    signal.throwIfAborted();
    const result = enrich ? await this.credentials.backfillCredentialIdentity(cred, signal) : cred;
    signal.throwIfAborted();
    await this.refreshCatalog(true);
    signal.throwIfAborted();
    return result;
  }
}
