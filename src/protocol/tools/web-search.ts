/**
 * QwenWork built-in MaaS Web Search endpoint:
 * POST {maasBase}/v1/tools/web-search (using T2 MaaS Bearer token)
 */

import type { AppPlatform } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildMaasRequestHeaders } from '../headers.js';
import { asFiniteNumber, asNonEmptyString, isRecord } from '../http.js';
import { normalizeDesktopSessionUuid, type TurnTransportContext } from '../maas/session-broker.js';
import { type FetchLike, requestJson } from '../request.js';

export const MAAS_WEB_SEARCH_PATH = '/v1/tools/web-search';

export type WebSearchTimeRange = 'day' | 'week' | 'month' | 'year';

// QwenWork 2.8.0 MaaS `/v1/tools/web-search` accepts oneDay | oneWeek | oneMonth.
const RECENCY_BY_RANGE: Readonly<Partial<Record<WebSearchTimeRange, string>>> = Object.freeze({
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
});

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly content?: string;
  readonly snippet?: string;
  readonly mainBody?: string;
  readonly publishedAt?: string;
  readonly siteName?: string;
  readonly score?: number;
  readonly rank: number;
}

export interface WebSearchResponse {
  readonly provider?: string;
  readonly query: string;
  readonly results: readonly WebSearchResultItem[];
}

export async function runMaasWebSearch(options: {
  readonly maasBaseUrl: string;
  readonly accessToken: string;
  readonly sessionId: string;
  readonly turnContext?: TurnTransportContext;
  readonly appModeId?: string;
  readonly platform?: AppPlatform | NodeJS.Platform;
  readonly query: string;
  readonly maxResults?: number;
  readonly timeRange?: WebSearchTimeRange;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<WebSearchResponse> {
  const query = Array.from(options.query.trim()).slice(0, 70).join('');
  const context = options.turnContext;
  if (context && normalizeDesktopSessionUuid(context.billingSessionId) !== options.sessionId) {
    throw new QwenError(QwenErrorCode.API_ERROR, '搜索轮次与计费会话不匹配。');
  }
  if (query === '') {
    throw new QwenError(QwenErrorCode.API_ERROR, '搜索关键词不能为空。');
  }
  const maxResults = Math.max(1, Math.min(50, Math.floor(options.maxResults ?? 5)));
  const count = Math.min(50, Math.max(10, Math.ceil(maxResults / 10) * 10));

  const baseUrl = options.maasBaseUrl.replace(/\/+$/, '');
  const { data: parsed } = await requestJson({
    label: 'web-search',
    operation: 'QwenWork Web Search',
    url: `${baseUrl}${MAAS_WEB_SEARCH_PATH}`,
    init: {
      method: 'POST',
      redirect: 'error',
      headers: buildMaasRequestHeaders({
        token: options.accessToken,
        sessionId: options.sessionId,
        requestId: context?.requestId,
        traceId: context?.traceId,
        requestSetId: context?.requestSetId,
        appModeId: options.appModeId,
        platform: options.platform,
        accept: 'application/json',
        userAgent: 'QwenWork WebSearch',
      }),
      body: JSON.stringify({
        query,
        count,
        ...(options.timeRange && RECENCY_BY_RANGE[options.timeRange] !== undefined
          ? { recency: RECENCY_BY_RANGE[options.timeRange] }
          : {}),
      }),
    },
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs ?? 20_000,
    signal: options.signal,
  });

  const rec = isRecord(parsed) ? parsed : {};
  const rawResults = Array.isArray(rec.results) ? rec.results : [];
  const results: WebSearchResultItem[] = [];

  for (const item of rawResults) {
    if (!isRecord(item)) continue;
    const itemUrl = asNonEmptyString(item.url);
    if (itemUrl === null) continue;
    const content = asNonEmptyString(item.content);
    const mainBody = asNonEmptyString(item.mainBody);
    const snippet = asNonEmptyString(item.snippet) ?? asNonEmptyString(item.summary);
    const publishedAt = asNonEmptyString(item.published_at);
    const siteName = asNonEmptyString(item.media) ?? asNonEmptyString(item.site_name);
    const score = asFiniteNumber(item.score);
    results.push({
      title: asNonEmptyString(item.title) ?? itemUrl,
      url: itemUrl,
      ...(content !== null ? { content } : {}),
      ...(snippet !== null ? { snippet } : {}),
      ...(mainBody !== null ? { mainBody } : {}),
      ...(publishedAt !== null ? { publishedAt } : {}),
      ...(siteName !== null ? { siteName } : {}),
      ...(score !== null ? { score } : {}),
      rank: results.length,
    });
    if (results.length >= maxResults) break;
  }

  const provider = asNonEmptyString(rec.provider);
  return {
    ...(provider !== null ? { provider } : {}),
    query: asNonEmptyString(rec.query) ?? query,
    results,
  };
}
