import { isDeepStrictEqual } from 'node:util';
import { fetchChatModesV2 } from '../protocol/catalog/chat-modes-v2.js';
import { isAuthQwenError, redactSecrets } from '../protocol/errors.js';
import type { ModelCatalogEntry, ModelCatalogSnapshot } from '../shared/catalog.js';
import type { LoggerLike } from '../shared/logger.js';
import type { SiteId } from '../shared/sites.js';
import type { SiteCredentials } from './site-credentials.js';

const CATALOG_TTL_MS = 5 * 60 * 1000;

/** One snapshot and one in-flight refresh per active identity, never across identities. */
export class SiteCatalog {
  private current: ModelCatalogSnapshot | null = null;
  private inflight: Promise<readonly ModelCatalogEntry[]> | null = null;
  private timer?: ReturnType<typeof setInterval>;
  private scope = new AbortController();
  private authenticated: boolean | null = null;

  constructor(
    private readonly credentials: SiteCredentials,
    private readonly onChanged?: (siteId: SiteId) => void,
    private readonly logger?: LoggerLike,
  ) {}

  get snapshot(): ModelCatalogSnapshot | null {
    return this.current;
  }

  get models(): readonly ModelCatalogEntry[] {
    return this.current?.models ?? [];
  }

  start(): void {
    if (this.timer || this.scope.signal.aborted) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), CATALOG_TTL_MS);
    this.timer.unref?.();
  }

  reset(): void {
    if (this.scope.signal.aborted) return;
    this.scope.abort();
    this.scope = new AbortController();
    this.inflight = null;
    this.current = null;
    if (this.authenticated === true) this.onChanged?.(this.credentials.siteId);
    this.authenticated = null;
  }

  dispose(): void {
    this.scope.abort();
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async refresh(force = false): Promise<readonly ModelCatalogEntry[]> {
    const { signal } = this.scope;
    if (signal.aborted) return this.models;
    if (!force && this.current && Date.now() - this.current.fetchedAt < CATALOG_TTL_MS) {
      return this.current.models;
    }
    if (this.inflight) return this.inflight;
    const run = this.load(signal);
    this.inflight = run;
    try {
      return await run;
    } finally {
      if (this.inflight === run) this.inflight = null;
    }
  }

  private async load(signal: AbortSignal): Promise<readonly ModelCatalogEntry[]> {
    const { site, siteId } = this.credentials;
    try {
      const signedIn = await this.credentials.hasCredential();
      if (signal.aborted) return this.models;
      if (!signedIn) return this.signedOut('尚未登录');

      const cred = await this.credentials.getValidCredential();
      if (signal.aborted) return this.models;
      const next = await fetchChatModesV2({ ...this.credentials.gateway(cred), signal });
      if (signal.aborted) return this.models;

      // Ignore fetch timestamps and ETags, but not changes to capabilities, labels or routing.
      const changed =
        !isDeepStrictEqual(this.current?.models, next.models) ||
        !isDeepStrictEqual(this.current?.subtaskRouting, next.subtaskRouting);
      this.current = next;
      this.authenticated = true;
      this.logger?.info?.(
        `dsh-qwenwork-connect: chat-modes-v2 模型目录已刷新（${siteId}，${next.models.length} 个）`,
      );
      if (changed) this.onChanged?.(siteId);
      return next.models;
    } catch (error) {
      if (signal.aborted) return this.models;
      if (isAuthQwenError(error)) return this.signedOut('凭据未就绪或已过期');
      this.logger?.warn?.(
        `dsh-qwenwork-connect: 刷新 chat-modes-v2 目录失败（${site.id}）：${redactSecrets(error)}`,
      );
      return this.models;
    }
  }

  private signedOut(reason: string): readonly ModelCatalogEntry[] {
    const previous = this.authenticated;
    this.current = null;
    this.authenticated = false;
    if (previous !== false) {
      this.logger?.info?.(`dsh-qwenwork-connect: ${this.credentials.site.label} ${reason}`);
    }
    if (previous === true) this.onChanged?.(this.credentials.siteId);
    return [];
  }
}
