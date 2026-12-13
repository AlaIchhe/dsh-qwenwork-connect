/**
 * Registers QwenWork MaaS managed web search (`POST {maasBase}/v1/tools/web-search`)
 * into DSH's native `ctx.web` search-provider registry (`@deepseek-ai/dsh-web`).
 */

import type { SiteRuntime } from '../runtime/site-runtime.js';
import { siteIdOfProvider, type SiteId } from '../shared/sites.js';
import type {
  HostContext,
  LoggerLike,
  OptionalWebRuntime,
  OptionalWebSearchProvider,
  OptionalWebSearchRequest,
  OptionalWebSearchResult,
} from './dsh-services.js';

export const QWENWORK_WEB_SEARCH_PROVIDER_ID = 'qwenwork-web-search';

async function resolveSearchRuntime(
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
  llmProvider: string | undefined,
): Promise<SiteRuntime | undefined> {
  const preferredSite = siteIdOfProvider(llmProvider);
  if (preferredSite !== undefined) {
    const preferred = runtimes.get(preferredSite);
    if (preferred !== undefined && (await preferred.hasCredential())) {
      return preferred;
    }
  }
  for (const runtime of runtimes.values()) {
    if (await runtime.hasCredential()) {
      return runtime;
    }
  }
  return undefined;
}

export function createQwenWorkWebSearchProvider(
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
): OptionalWebSearchProvider {
  return {
    id: QWENWORK_WEB_SEARCH_PROVIDER_ID,
    title: 'QwenWork Web Search',
    description: {
      en: 'Managed MaaS web search powered by your signed-in QwenWork account.',
      zh: '复用已登录千问办公账号的 MaaS 托管联网搜索服务。',
    },
    available(): boolean {
      return runtimes.size > 0;
    },
    async ready(llmProvider: string | undefined): Promise<boolean> {
      return (await resolveSearchRuntime(runtimes, llmProvider)) !== undefined;
    },
    async search(
      request: OptionalWebSearchRequest,
      signal?: AbortSignal,
    ): Promise<OptionalWebSearchResult> {
      const runtime = await resolveSearchRuntime(runtimes, request.llmProvider);
      if (runtime === undefined) {
        throw new Error('QwenWork Web Search 需要先登录任一千问办公站点（国内版或国际版）。');
      }
      const response = await runtime.runWebSearch({
        query: request.query,
        ...(request.maxResults !== undefined ? { maxResults: request.maxResults } : {}),
        signal,
      });
      return {
        sources: response.results.map((item) => {
          const snippet = item.snippet ?? item.content;
          return {
            url: item.url,
            title: item.title,
            ...(snippet !== undefined ? { snippet } : {}),
            ...(item.publishedAt !== undefined ? { publishedAt: item.publishedAt } : {}),
          };
        }),
        truncated: false,
      };
    },
  };
}

export function registerQwenWorkWebSearch(
  webCtx: HostContext,
  runtimes: ReadonlyMap<SiteId, SiteRuntime>,
  logger?: LoggerLike,
): void {
  const web = webCtx.get?.<OptionalWebRuntime>('web') ?? webCtx.web;
  if (web === undefined || typeof web.registerSearchProvider !== 'function') return;
  try {
    const dispose = web.registerSearchProvider(createQwenWorkWebSearchProvider(runtimes));
    webCtx.effect(() => dispose, 'dsh-qwenwork-connect: web search provider');
  } catch (error) {
    logger?.warn?.('dsh-qwenwork-connect: web search provider registration failed', error);
  }
}
