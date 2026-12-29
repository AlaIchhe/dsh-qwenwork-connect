/** Per-account runtime container isolating credentials, MaaS sessions, catalog, overview, billing, perf, and title sync. */
import { createHash } from 'node:crypto';
import type { BillingLedger, TurnCreditUsage } from '../protocol/account/billing-api.js';
import {
  type CredentialStore,
  deriveIdentityScopeKey,
  resolveGatewayOrigin,
  type StoredCredential,
} from '../protocol/auth/credentials.js';
import type { SwitchIdentityTarget } from '../protocol/auth/identities.js';
import { buildGatewayClientHeaders } from '../protocol/headers.js';
import { isRecord } from '../protocol/http.js';
import { normalizeDesktopSessionUuid } from '../protocol/maas/session-broker.js';
import { requestText } from '../protocol/request.js';
import type { ModelCatalogEntry, ModelCatalogSnapshot } from '../shared/catalog.js';
import type {
  DataPolicyMode,
  DataPolicyState,
  PerfSummary,
  PingResponse,
} from '../shared/contracts.js';
import type { LoggerLike } from '../shared/logger.js';
import { type SiteId, type SitePreset, siteOf } from '../shared/sites.js';
import type { ResolvedPluginConfig } from './config.js';
import { ModelGateway, type OpenModelStreamOptions } from './model-gateway.js';
import { type PerfSample, SitePerformance } from './performance.js';
import { createAccountSchedulingPolicy } from './scheduling/policies.js';
import { RequestScheduler } from './scheduling/request-scheduler.js';
import { SiteAccount } from './site-account.js';
import { type LedgerRead, type LedgerReadResult, SiteBilling } from './site-billing.js';
import { SiteCatalog } from './site-catalog.js';
import { SiteCredentials } from './site-credentials.js';
import type { SiteTransport } from './transport.js';
import { WebSearchExecutor, type WebSearchOptions } from './web-search-executor.js';

const MAX_SESSION_TITLE_CODE_POINTS = 50;
const MAX_SESSION_TITLE_ROWS = 512;

function normalizeQwenSessionTitle(raw: string): string {
  const withoutControlCharacters = Array.from(raw, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f ? ' ' : character;
  }).join('');
  const cleaned = withoutControlCharacters.replace(/\s+/g, ' ').trim();
  return Array.from(cleaned).slice(0, MAX_SESSION_TITLE_CODE_POINTS).join('');
}

export interface AccountRuntimeOptions {
  readonly siteId: SiteId;
  readonly accountId: string;
  readonly store: CredentialStore;
  readonly transport: SiteTransport;
  readonly getConfig: () => ResolvedPluginConfig;
  readonly awaitIdentityWrites: () => Promise<void>;
  readonly getSiteEpoch: () => number;
  readonly onExternalCredentialChange: () => void;
  readonly onCatalogChanged?: (accountId: string) => void;
  readonly requestTimeoutMs?: number;
  readonly logger?: LoggerLike;
}

export class AccountRuntime {
  readonly siteId: SiteId;
  readonly site: SitePreset;
  readonly accountId: string;
  readonly credentials: SiteCredentials;
  readonly scheduler: RequestScheduler;
  readonly gateway: ModelGateway;
  readonly webSearch: WebSearchExecutor;
  readonly catalog: SiteCatalog;
  readonly performance = new SitePerformance();
  account: SiteAccount;
  billing: SiteBilling;

  private identityController = new AbortController();
  private titleController = new AbortController();
  private titleOwner?: string;
  private readonly sessionTitleSynced = new Map<string, string>();
  private readonly sessionTitleSyncs = new Map<string, { name: string; task: Promise<boolean> }>();
  private disposed = false;

  constructor(private readonly options: AccountRuntimeOptions) {
    const {
      siteId,
      accountId,
      store,
      transport,
      getConfig,
      requestTimeoutMs,
      logger,
      onCatalogChanged,
      getSiteEpoch,
    } = options;
    this.siteId = siteId;
    this.site = siteOf(siteId);
    this.accountId = accountId;
    this.credentials = new SiteCredentials(siteId, store, transport, requestTimeoutMs, logger);
    this.scheduler = new RequestScheduler(createAccountSchedulingPolicy(getConfig));
    this.gateway = new ModelGateway(this.credentials, transport, requestTimeoutMs, () => {
      const epoch = getSiteEpoch();
      return (scope, credential) => this.observeTitleOwner(epoch, scope, credential);
    });
    this.webSearch = new WebSearchExecutor({
      scheduler: this.scheduler,
      getConfig,
      appModeId: this.site.appMode,
      acquireSession: (params) => this.gateway.acquireSession(params),
      invalidateSession: (sessionId, credentialId) =>
        this.gateway.invalidateSession(sessionId, credentialId),
      transport,
      getIdentitySignal: () => this.identityController.signal,
      requestTimeoutMs,
    });
    this.catalog = new SiteCatalog(
      this.credentials,
      onCatalogChanged ? () => onCatalogChanged(accountId) : undefined,
      logger,
    );
    this.account = new SiteAccount(this.credentials);
    this.billing = new SiteBilling(this.site, this.credentials);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  allModels = (): readonly ModelCatalogEntry[] => this.catalog.models;

  catalogMetadata = (): ModelCatalogSnapshot | null => this.catalog.snapshot;

  hasCatalogLoaded = (): boolean => this.catalog.snapshot !== null;

  hasCredential = (): Promise<boolean> => this.credentials.hasCredential();

  getValidCredential = (opts: { forceRefresh?: boolean; now?: number } = {}) =>
    this.credentials.getValidCredential(opts);

  refreshCatalog = (force = false) => this.catalog.refresh(force);

  openModelStream = (options: OpenModelStreamOptions) => this.gateway.openModelStream(options);

  runWebSearch = (params: WebSearchOptions) => {
    const context = params.turnContext;
    if (!context) return this.webSearch.execute(params);
    if (
      context.accountId !== this.accountId ||
      context.siteId !== this.siteId ||
      (params.sessionId !== undefined && params.sessionId !== context.billingSessionId)
    ) {
      return Promise.reject(new Error('搜索轮次与当前账号、站点或会话不匹配。'));
    }
    return this.webSearch.execute({ ...params, sessionId: context.billingSessionId });
  };

  reconfigureScheduling = (): void => this.scheduler.reconfigure();

  async ping(signal?: AbortSignal): Promise<PingResponse> {
    const result = await this.gateway.ping(signal);
    return { ...result, accountId: this.accountId };
  }

  recordPerf = (modelId: string, sample: PerfSample) => this.performance.record(modelId, sample);

  perfSummary = (modelId?: string): PerfSummary | undefined => this.performance.summary(modelId);

  fetchAccountOverviewCached = (force = false) => this.account.fetchOverview(force);

  updateDataPolicy = (mode: DataPolicyMode, signal?: AbortSignal): Promise<DataPolicyState> =>
    this.account.updatePolicy(mode, signal);

  listIdentities = (signal?: AbortSignal) => this.credentials.listIdentities(signal);

  switchIdentity = (target: SwitchIdentityTarget, signal?: AbortSignal) =>
    this.credentials.switchIdentity(target, signal);

  readBillingLedgers = (
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
  ): Promise<Map<string, BillingLedger | undefined>> =>
    this.billing.ledgers(billingSessionIds, read);

  readBillingLedgersDetailed = (
    billingSessionIds: readonly string[],
    read: LedgerRead = {},
  ): Promise<LedgerReadResult> => this.billing.ledgersDetailed(billingSessionIds, read);

  cachedBillingLedger = (billingSessionId: string) => this.billing.last(billingSessionId);

  turnCreditUsage = (
    billingSessionId: string,
    turnId: string,
    force = false,
  ): Promise<TurnCreditUsage | null> => this.billing.turnUsage(billingSessionId, turnId, { force });

  invalidateTitleBindings(): void {
    const previous = this.titleController;
    this.titleController = new AbortController();
    this.titleOwner = undefined;
    this.sessionTitleSynced.clear();
    this.sessionTitleSyncs.clear();
    previous.abort();
  }

  private canSyncTitle(epoch: number): boolean {
    return (
      !this.disposed &&
      this.options.getSiteEpoch() === epoch &&
      this.options.getConfig().billing.syncSessionTitle
    );
  }

  private observeTitleOwner(epoch: number, scope: string, credential: StoredCredential): boolean {
    if (this.disposed || this.options.getSiteEpoch() !== epoch) return false;
    const fallback = credential.user.id
      ? null
      : createHash('sha256').update(credential.token).digest('hex');
    const owner = JSON.stringify([scope, credential.user.teamId, fallback]);
    this.titleOwner ??= owner;
    if (this.titleOwner === owner) return true;
    this.invalidateTitleBindings();
    this.options.onExternalCredentialChange();
    return false;
  }

  async syncSessionTitle(
    sessionId: string,
    title: string,
    expectedEpoch = this.options.getSiteEpoch(),
  ): Promise<boolean> {
    if (!this.canSyncTitle(expectedEpoch)) return false;
    const uuid = normalizeDesktopSessionUuid(sessionId);
    const name = normalizeQwenSessionTitle(title);
    if (uuid === undefined || name === '') return false;
    const pending = this.sessionTitleSyncs.get(uuid);
    if (pending?.name === name) return pending.task;
    if (!pending && this.sessionTitleSyncs.size >= MAX_SESSION_TITLE_ROWS) return false;
    const previous = pending?.task ?? Promise.resolve(true);
    const task = previous
      .then(() => this.sendSessionTitle(uuid, name, expectedEpoch))
      .catch(() => {
        this.options.logger?.debug?.('dsh-qwenwork-connect: 会话标题同步失败');
        return false;
      })
      .finally(() => {
        if (this.sessionTitleSyncs.get(uuid)?.task === task) this.sessionTitleSyncs.delete(uuid);
      });
    this.sessionTitleSyncs.set(uuid, { name, task });
    return task;
  }

  private async sendSessionTitle(uuid: string, name: string, epoch: number): Promise<boolean> {
    await this.options.awaitIdentityWrites();
    if (!this.canSyncTitle(epoch)) return false;
    const path = `/api/chat-sessions/${uuid}`;
    const request = async (method: 'GET' | 'PATCH' | 'POST', body?: object) => {
      if (!this.canSyncTitle(epoch)) return;
      const credential = await this.credentials.getValidCredential();
      if (!this.canSyncTitle(epoch)) return;
      const endpoint = resolveGatewayOrigin(credential, this.siteId);
      const owner = deriveIdentityScopeKey(credential, endpoint);
      if (!this.observeTitleOwner(epoch, owner, credential)) return;
      const url = endpoint + (method === 'POST' ? '/api/desktop-sessions/report' : path);
      const fetchImpl = this.options.transport.forEndpoint(endpoint);
      const result = await requestText(
        {
          label: 'syncSessionTitle',
          timeoutMs: this.options.requestTimeoutMs ?? 15_000,
          signal: this.titleController.signal,
        },
        (signal) =>
          fetchImpl(url, {
            method,
            signal,
            headers: {
              ...buildGatewayClientHeaders(this.site, { token: credential.token }),
              'Content-Type': 'application/json',
              'x-client-source': 'desktop',
            },
            ...(body && { body: JSON.stringify(body) }),
          }),
      );
      return this.canSyncTitle(epoch) ? result : undefined;
    };

    const previous = this.sessionTitleSynced.get(uuid);
    if (previous === name) return true;
    let result = previous ? await request('PATCH', { name }) : undefined;
    if (result?.response.status === 404) {
      const error: unknown = JSON.parse(result.text);
      if (
        !isRecord(error) ||
        error.code !== 'NOT_FOUND' ||
        !isRecord(error.detail) ||
        error.detail.resource_type !== 'Session' ||
        error.detail.resource_id !== uuid
      )
        return false;
    }
    if (!previous || result?.response.status === 404) {
      const register = (createdAt: string) =>
        request('POST', {
          session_id: uuid,
          session_name: name,
          created_at: createdAt,
          updated_at: new Date().toISOString(),
        });
      const createdAt = new Date().toISOString();
      result = await register(createdAt);
      if (result?.response.status === 409) {
        const existing = await request('GET');
        if (!existing?.response.ok) return false;
        const record: unknown = JSON.parse(existing.text);
        if (
          !isRecord(record) ||
          record.id !== uuid ||
          typeof record.created_at !== 'string' ||
          !Number.isFinite(Date.parse(record.created_at)) ||
          record.created_at === createdAt
        )
          return false;
        result = await register(record.created_at);
      }
    }
    if (!result?.response.ok || !this.canSyncTitle(epoch)) return false;
    this.sessionTitleSynced.delete(uuid);
    this.sessionTitleSynced.set(uuid, name);
    if (this.sessionTitleSynced.size > MAX_SESSION_TITLE_ROWS) {
      const oldest = this.sessionTitleSynced.keys().next();
      if (!oldest.done) this.sessionTitleSynced.delete(oldest.value);
    }
    return true;
  }

  invalidateCaches(): void {
    this.invalidateTitleBindings();
    this.account.dispose();
    this.account = new SiteAccount(this.credentials);
    this.billing.dispose();
    this.billing = new SiteBilling(this.site, this.credentials);
    this.credentials.reset();
    this.gateway.clear();
  }

  resetIdentity(): void {
    this.identityController.abort(new DOMException('Account identity reset', 'AbortError'));
    this.identityController = new AbortController();
    this.invalidateCaches();
    this.catalog.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.identityController.abort(new DOMException('Account runtime disposed', 'AbortError'));
    this.scheduler.dispose();
    this.catalog.dispose();
    this.account.dispose();
    this.billing.dispose();
    this.gateway.clear();
    this.invalidateTitleBindings();
  }
}
