/**
 * Gateway/MaaS HTTP transport with VPC TLS support (custom CA or explicit insecureTls)
 * and `/algo/api/v1/ping` health probe.
 */

import fs from 'node:fs';
import { QwenError, QwenErrorCode, isTlsCertError, redactSecrets } from '../protocol/errors.js';

export const GATEWAY_PING_PATH = '/algo/api/v1/ping';

export interface VpcTlsOptions {
  readonly caCertPath?: string;
  readonly insecureTls?: boolean;
}

export interface SiteTransport {
  fetch(endpoint: string, url: string, init: RequestInit): Promise<Response>;
  dispose(): void;
}

interface UndiciAgentLike {
  close(): Promise<void>;
}

export function isVpcEndpoint(origin: string): boolean {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host.endsWith('.vpc.qwenwork.cn') || host.endsWith('.vpc.qwenwork.ai');
  } catch {
    return false;
  }
}

export function createSiteTransport(
  getTlsOptions: () => VpcTlsOptions,
  // Defaulted to a live lookup: a reference to globalThis.fetch taken here would be frozen at
  // module-load time and would ignore any wrapper the host installs later.
  baseFetch: typeof fetch = (...args) => globalThis.fetch(...args),
): SiteTransport {
  let cachedKey = '';
  let cachedDispatcher: UndiciAgentLike | null = null;

  const disposeDispatcher = () => {
    if (cachedDispatcher !== null) {
      void cachedDispatcher.close().catch(() => undefined);
      cachedDispatcher = null;
    }
    cachedKey = '';
  };

  const resolveDispatcher = async (endpoint: string): Promise<UndiciAgentLike | undefined> => {
    if (!isVpcEndpoint(endpoint)) return undefined;
    const tls = getTlsOptions();
    const caPath = tls.caCertPath?.trim() ?? '';
    const insecure = tls.insecureTls === true;
    if (caPath === '' && !insecure) return undefined;

    const key = `${endpoint}|${caPath}|${insecure ? '1' : '0'}`;
    if (cachedDispatcher !== null && cachedKey === key) {
      return cachedDispatcher;
    }
    disposeDispatcher();

    let ca: string | undefined;
    if (caPath !== '') {
      ca = fs.readFileSync(caPath, 'utf8');
    }

    const undiciModName = 'undici';
    const undici = (await import(undiciModName)) as {
      Agent: new (opts: { connect: { ca?: string; rejectUnauthorized?: boolean } }) => UndiciAgentLike;
    };
    const agent = new undici.Agent({
      connect: {
        ...(ca !== undefined ? { ca } : {}),
        ...(insecure ? { rejectUnauthorized: false } : {}),
      },
    });
    cachedKey = key;
    cachedDispatcher = agent;
    return agent;
  };

  return {
    async fetch(endpoint: string, url: string, init: RequestInit): Promise<Response> {
      const dispatcher = await resolveDispatcher(endpoint);
      try {
        const requestInit =
          dispatcher !== undefined
            ? ({ ...init, dispatcher } as RequestInit)
            : init;
        return await baseFetch(url, requestInit);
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
    },
    dispose: disposeDispatcher,
  };
}

export async function pingGatewayEndpoint(options: {
  readonly endpoint: string;
  readonly fetchImpl: (endpoint: string, url: string, init: RequestInit) => Promise<Response>;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<{ readonly ok: boolean; readonly status: number; readonly latencyMs: number }> {
  const { endpoint, fetchImpl, timeoutMs = 8_000 } = options;
  const startedAt = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(
    () => ac.abort(new DOMException(`ping timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  const signal = options.signal ? AbortSignal.any([options.signal, ac.signal]) : ac.signal;

  try {
    const response = await fetchImpl(endpoint, `${endpoint}${GATEWAY_PING_PATH}`, {
      method: 'GET',
      signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return {
      ok: response.ok,
      status: response.status,
      latencyMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
