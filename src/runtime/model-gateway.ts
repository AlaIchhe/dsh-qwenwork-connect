/** MaaS transport. Retry at most once and only invalidate the rejected attempt. */
import {
  deriveIdentityScopeKey,
  resolveGatewayOrigin,
  type StoredCredential,
} from '../protocol/auth/credentials.js';
import {
  type DriverRequestInput,
  type DriverStreamEvent,
  driverForProtocol,
} from '../protocol/drivers/index.js';
import { isQwenError, QwenErrorCode, redactSecrets } from '../protocol/errors.js';
import { buildMaasRequestHeaders } from '../protocol/headers.js';
import { pickResponseIdentity } from '../protocol/http.js';
import { MaasSessionBroker, type MaasSessionCredential } from '../protocol/maas/session-broker.js';
import { withRequestTimeout } from '../protocol/request-timeout.js';
import {
  runMaasWebSearch,
  type WebSearchResponse,
  type WebSearchTimeRange,
} from '../protocol/tools/web-search.js';
import type { ApiProtocol } from '../shared/catalog.js';
import type { PingResponse } from '../shared/contracts.js';
import type { SiteCredentials } from './site-credentials.js';
import {
  DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  iterateDriverEvents,
} from './stream-watchdog.js';
import { pingGatewayEndpoint, type SiteTransport } from './transport.js';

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
    readonly traceId?: string;
    readonly contentType: string | null;
    readonly maasBaseUrl: string;
    readonly path: string;
  }) => void;
}

export interface OpenModelStreamResult {
  readonly response: Response;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly maasBaseUrl: string;
  readonly events: AsyncIterable<DriverStreamEvent>;
}

export interface WebSearchOptions {
  readonly query: string;
  readonly maxResults?: number;
  readonly timeRange?: WebSearchTimeRange;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

export class ModelGateway {
  private readonly sessionBroker: MaasSessionBroker;

  constructor(
    private readonly credentials: SiteCredentials,
    private readonly transport: SiteTransport,
    private readonly requestTimeoutMs?: number,
    captureIdentity?: () => (scope: string, credential: StoredCredential) => void,
  ) {
    this.sessionBroker = new MaasSessionBroker({
      siteId: credentials.siteId,
      getHostToken: async () => {
        const observe = captureIdentity?.();
        const cred = await credentials.getValidCredential();
        const endpoint = resolveGatewayOrigin(cred, credentials.siteId);
        const identityScopeKey = deriveIdentityScopeKey(cred, endpoint);
        observe?.(identityScopeKey, cred);
        return {
          token: cred.token,
          endpoint,
          identityScopeKey,
        };
      },
      fetchForEndpoint: (endpoint) => transport.forEndpoint(endpoint),
      timeoutMs: requestTimeoutMs,
    });
  }

  clear(): void {
    this.sessionBroker.clear();
  }

  get lastBaseUrl(): string | undefined {
    return this.sessionBroker.getLastKnownBaseUrl();
  }

  async openModelStream(options: OpenModelStreamOptions): Promise<OpenModelStreamResult> {
    const driver = driverForProtocol(options.protocol);
    const encoded = driver.encodeRequest(options.input);
    const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
    const firstContentTimeoutMs = options.firstContentTimeoutMs ?? DEFAULT_FIRST_CONTENT_TIMEOUT_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    const executeAttempt = async (rejectedCredentialId?: string) => {
      options.signal?.throwIfAborted();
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
      const fetchImpl = this.transport.forEndpoint(maas.baseUrl);
      const response = await withRequestTimeout(
        { signal: options.signal, timeoutMs: headerTimeoutMs, label: 'response header' },
        (signal) =>
          fetchImpl(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(encoded.body),
            signal: AbortSignal.any([signal, streamAbort.signal]),
          }),
      );

      return { maas, response, streamAbort };
    };

    let attempt = await executeAttempt();
    if (attempt.response.status === 401) {
      void attempt.response.body?.cancel().catch(() => undefined);
      attempt = await executeAttempt(attempt.maas.credentialId);
    }

    const { requestId, traceId } = pickResponseIdentity(attempt.response.headers);
    options.onHeaders?.({
      status: attempt.response.status,
      requestId,
      traceId,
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
      traceId,
      maasBaseUrl: attempt.maas.baseUrl,
      events,
    };
  }

  async runWebSearch(params: WebSearchOptions): Promise<WebSearchResponse> {
    const { sessionId, signal } = params;
    const run = (maas: MaasSessionCredential) =>
      runMaasWebSearch({
        ...params,
        maasBaseUrl: maas.baseUrl,
        accessToken: maas.accessToken,
        sessionId: maas.sessionId,
        fetchImpl: this.transport.forEndpoint(maas.baseUrl),
        timeoutMs: this.requestTimeoutMs,
      });

    const first = await this.sessionBroker.acquire({ sessionId, signal });
    try {
      return await run(first);
    } catch (error) {
      if (!isQwenError(error) || error.code !== QwenErrorCode.API_UNAUTHORIZED) throw error;
      signal?.throwIfAborted();
      return run(
        await this.sessionBroker.acquire({
          sessionId,
          signal,
          rejectedCredentialId: first.credentialId,
        }),
      );
    }
  }

  async ping(signal?: AbortSignal): Promise<PingResponse> {
    const { siteId, site, store } = this.credentials;
    const cred = await store.read(siteId).catch(() => undefined);
    const gateway = cred ? resolveGatewayOrigin(cred, siteId) : site.gateway;
    try {
      const pingResult = await pingGatewayEndpoint({
        endpoint: gateway,
        fetchImpl: this.transport.forEndpoint(gateway),
        signal,
      });

      let maasBaseUrl = this.lastBaseUrl;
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
        siteId,
        gateway,
        gatewayLatencyMs: pingResult.latencyMs,
        ...(maasBaseUrl ? { maasBaseUrl } : {}),
        maasSessionReady,
      };
    } catch (error) {
      return {
        ok: false,
        siteId,
        gateway,
        gatewayLatencyMs: 0,
        maasSessionReady: false,
        error: redactSecrets(error, 200),
      };
    }
  }
}
