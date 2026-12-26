/**
 * Gateway/MaaS HTTP transport with VPC TLS support (custom CA or explicit insecureTls)
 * and `/algo/api/v1/ping` health probe.
 */

import { readFile } from 'node:fs/promises';
import type { Agent } from 'undici';
import { isTlsCertError, QwenError, QwenErrorCode, redactSecrets } from '../protocol/errors.js';
import type { FetchLike } from '../protocol/request.js';
import { withRequestTimeout } from '../protocol/request-timeout.js';

export const GATEWAY_PING_PATH = '/algo/api/v1/ping';

export interface VpcTlsOptions {
  readonly caCertPath?: string;
  readonly insecureTls?: boolean;
}

export interface SiteTransport {
  forEndpoint(endpoint: string): FetchLike;
  /** Resolve asynchronous VPC TLS setup before committing a paced send. */
  prepareEndpoint?(endpoint: string): Promise<FetchLike>;
  dispose(): void;
}

async function createDispatcher(caPath: string, insecure: boolean): Promise<Agent> {
  const [{ Agent }, ca] = await Promise.all([
    import('undici'),
    caPath ? readFile(caPath, 'utf8') : undefined,
  ]);
  return new Agent({ connect: { ca, rejectUnauthorized: !insecure } });
}

export function isVpcEndpoint(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host.endsWith('.vpc.qwenwork.cn') || host.endsWith('.vpc.qwenwork.ai');
  } catch {
    return false;
  }
}

/**
 * Create a site transport that lazily constructs one shared `undici.Agent` per
 * VPC TLS configuration (`caCertPath` + `insecureTls`), safely serving concurrent
 * requests to both gateway and MaaS VPC origins without thrashing connection pools.
 */
export function createSiteTransport(
  getTlsOptions: () => VpcTlsOptions,
  baseFetch?: FetchLike,
): SiteTransport {
  let cached: { key: string; dispatcher: Promise<Agent> } | undefined;

  const disposeDispatcher = () => {
    if (!cached) return;
    const pending = cached.dispatcher;
    cached = undefined;
    void pending.then((agent) => agent.close()).catch(() => undefined);
  };

  const resolveDispatcher = (endpoint: string): Promise<Agent> | undefined => {
    if (!isVpcEndpoint(endpoint)) return undefined;
    const tls = getTlsOptions();
    const caPath = tls.caCertPath?.trim() ?? '';
    const insecure = tls.insecureTls === true;
    if (caPath === '' && !insecure) {
      disposeDispatcher();
      return undefined;
    }

    // Key by TLS config, not endpoint origin: undici.Agent pools per origin internally.
    const key = `${caPath}|${insecure ? '1' : '0'}`;
    if (cached?.key === key) return cached.dispatcher;
    disposeDispatcher();
    const dispatcher = createDispatcher(caPath, insecure).catch((error) => {
      if (cached?.dispatcher === dispatcher) cached = undefined;
      throw error;
    });
    cached = { key, dispatcher };
    return dispatcher;
  };

  const send = async (
    endpoint: string,
    dispatcher: Agent | undefined,
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    try {
      const requestInit =
        dispatcher !== undefined ? ({ ...init, dispatcher } as RequestInit) : init;
      const activeFetch = baseFetch ?? globalThis.fetch;
      return await activeFetch(input, requestInit);
    } catch (error) {
      if (isVpcEndpoint(endpoint) && isTlsCertError(error)) {
        throw new QwenError(
          QwenErrorCode.TLS_CERTIFICATE,
          `VPC 网关 ${endpoint} 证书校验失败：${redactSecrets(error)}`,
          { cause: error, retryable: false },
        );
      }
      throw error;
    }
  };

  return {
    forEndpoint(endpoint: string): FetchLike {
      return async (input, init) => send(endpoint, await resolveDispatcher(endpoint), input, init);
    },
    async prepareEndpoint(endpoint: string): Promise<FetchLike> {
      const dispatcher = await resolveDispatcher(endpoint);
      return (input, init) => send(endpoint, dispatcher, input, init);
    },
    dispose: disposeDispatcher,
  };
}

export async function pingGatewayEndpoint(options: {
  readonly endpoint: string;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<{ readonly ok: boolean; readonly status: number; readonly latencyMs: number }> {
  const { endpoint, fetchImpl, timeoutMs = 8_000 } = options;
  const startedAt = Date.now();
  return withRequestTimeout(
    { signal: options.signal, timeoutMs, label: 'ping' },
    async (signal) => {
      const response = await fetchImpl(`${endpoint}${GATEWAY_PING_PATH}`, {
        method: 'GET',
        signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return {
        ok: response.ok,
        status: response.status,
        latencyMs: Date.now() - startedAt,
      };
    },
  );
}
