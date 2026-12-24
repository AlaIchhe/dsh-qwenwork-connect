import { pathForSite } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface RequestOptions {
  siteId?: SiteId;
  /** Bind to the displayed account, not the host's potentially newer active account. */
  accountId?: string;
  method?: 'POST';
  body?: object;
  signal?: AbortSignal;
  force?: boolean;
}

/** Host routes return JSON objects, including { hint?, error } on HTTP errors. */
export async function requestJson<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { siteId, accountId, signal, force } = options;
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  let url = siteId === undefined ? path : pathForSite(path, siteId);
  let body = options.body;
  if (accountId !== undefined) {
    if (method === 'GET') {
      url += `${url.includes('?') ? '&' : '?'}accountId=${encodeURIComponent(accountId)}`;
    } else {
      body = { ...body, accountId };
    }
  }
  if (force) url += `${url.includes('?') ? '&' : '?'}force=1`;
  const response = await fetch(url, {
    method,
    headers: {
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const json: unknown = await response.json().catch(() => null);
  const payload =
    json && typeof json === 'object' && !Array.isArray(json)
      ? (json as Record<string, unknown>)
      : null;
  if (!response.ok) {
    const detail = payload?.hint ?? payload?.error;
    throw new Error(typeof detail === 'string' && detail ? detail : `HTTP ${response.status}`);
  }
  if (
    !payload ||
    (siteId && payload.siteId !== undefined && payload.siteId !== siteId) ||
    (accountId !== undefined && payload.accountId !== undefined && payload.accountId !== accountId)
  ) {
    throw new Error(`HTTP ${response.status}: invalid response`);
  }
  return payload as T;
}
