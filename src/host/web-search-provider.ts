/**
 * Registers QwenWork MaaS managed web search (`POST {maasBase}/v1/tools/web-search`)
 * into DSH's native `ctx.web` search-provider registry (`@deepseek-ai/dsh-web`).
 */

import { HarnessError } from '@deepseek-ai/dsh-llm';
import type { WebSearchProvider, WebSearchRequest, WebSearchResult } from '@deepseek-ai/dsh-web';
import { redactSecrets } from '../protocol/errors.js';
import type { AccountRuntime } from '../runtime/account-runtime.js';
import type { SiteRuntime } from '../runtime/site-runtime.js';
import { searchPreflight } from '../runtime/web-search-executor.js';
import type { LoggerLike } from '../shared/logger.js';
import { type SiteId, siteIdOfProvider } from '../shared/sites.js';
import type { HostContext } from './dsh-services.js';

export const QWENWORK_WEB_SEARCH_PROVIDER_ID = 'qwenwork-web-search';

interface ResolvedSearchTarget {
  readonly runtime: SiteRuntime;
  readonly account?: AccountRuntime;
}

async function resolveTargetForSite(
  runtime: SiteRuntime,
  signal?: AbortSignal,
): Promise<ResolvedSearchTarget | undefined> {
  signal?.throwIfAborted();
  if (typeof runtime.captureActiveAccount !== 'function') {
    return (await runtime.hasCredential()) ? { runtime } : undefined;
  }
  const account = await runtime.captureActiveAccount();
  signal?.throwIfAborted();
  return account !== undefined && (await account.hasCredential())
    ? { runtime, account }
    : undefined;
}

async function resolveSearchTarget(
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
  llmProvider: string | undefined,
  signal?: AbortSignal,
): Promise<ResolvedSearchTarget | undefined> {
  const preferredSite = siteIdOfProvider(llmProvider);
  const preferred = preferredSite === undefined ? undefined : runtimes.get(preferredSite);
  const preferredTarget =
    preferred === undefined ? undefined : await resolveTargetForSite(preferred, signal);
  if (preferredTarget !== undefined) return preferredTarget;
  for (const runtime of runtimes.values()) {
    if (runtime.siteId === preferredSite) continue;
    const target = await resolveTargetForSite(runtime, signal);
    if (target !== undefined) return target;
  }
  return undefined;
}

export function createQwenWorkWebSearchProvider(
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
): WebSearchProvider {
  return {
    id: QWENWORK_WEB_SEARCH_PROVIDER_ID,
    title: 'QwenWork Web Search',
    description: {
      en: 'Managed MaaS web search powered by your signed-in QwenWork account.',
      zh: '复用已登录千问办公账号的 MaaS 托管联网搜索服务。',
    },
    available: () => runtimes.size > 0,
    ready: async (llmProvider) => (await resolveSearchTarget(runtimes, llmProvider)) !== undefined,
    async search(request: WebSearchRequest, signal?: AbortSignal): Promise<WebSearchResult> {
      try {
        signal?.throwIfAborted();
        // Both sites share the plugin's webSearch configuration. Start the clock
        // before the first vault read and never restart it during site fallback.
        const first = runtimes.values().next().value;
        const deadline = first && performance.now() + first.config().webSearch.totalTimeoutMs;
        const target =
          deadline === undefined
            ? undefined
            : await searchPreflight(deadline, signal, (stepSignal) =>
                resolveSearchTarget(runtimes, request.llmProvider, stepSignal),
              );
        if (target === undefined)
          throw new HarnessError(
            'QwenWork Web Search 需要先登录任一千问办公站点（国内版或国际版）。',
            'WEB_PROVIDER_CREDENTIAL_MISSING',
          );
        const response = await (target.account ?? target.runtime).runWebSearch({
          query: request.query,
          deadline,
          ...(request.maxResults !== undefined ? { maxResults: request.maxResults } : {}),
          signal,
        });
        return {
          sources: response.results.map((item) => {
            const snippet = item.snippet ?? item.content ?? item.mainBody;
            const body =
              item.mainBody !== undefined &&
              item.content !== undefined &&
              item.mainBody !== item.content
                ? `${item.content}\n\n${item.mainBody}`
                : (item.mainBody ?? item.content);
            const summary = body !== undefined && body !== snippet ? body : undefined;
            return {
              url: item.url,
              title: item.title,
              ...(snippet !== undefined ? { snippet } : {}),
              ...(summary !== undefined ? { summary } : {}),
              ...(item.publishedAt !== undefined ? { publishedAt: item.publishedAt } : {}),
            };
          }),
          truncated: false,
        };
      } catch (error) {
        if (signal?.aborted) {
          throw new HarnessError('QwenWork web search aborted', 'WEB_ABORTED', { cause: error });
        }
        if (error instanceof HarnessError) throw error;
        throw new HarnessError(
          `QwenWork Web Search 失败：${redactSecrets(error, 200)}`,
          'WEB_PROVIDER_ERROR',
          { cause: error },
        );
      }
    },
  };
}

export function registerQwenWorkWebSearch(
  webCtx: HostContext,
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
  logger?: LoggerLike,
): void {
  try {
    const dispose = webCtx.web.registerSearchProvider(createQwenWorkWebSearchProvider(runtimes));
    webCtx.effect(() => dispose, 'dsh-qwenwork-connect: web search provider');
  } catch (error) {
    logger?.warn?.('dsh-qwenwork-connect: web search provider registration failed', error);
  }
}
