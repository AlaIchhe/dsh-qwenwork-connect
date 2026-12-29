/**
 * QwenWork T1 -> T2 MaaS Session Credential Broker:
 * - Mints per-session short-lived MaaS Bearer keys via `POST /api/desktop-sessions`
 * - Rotates near-expiry T2 keys via `POST {maasBase}/v1/access-tokens/exchange` at ttl/2
 * - Singleflight per session, identity-scope isolated, targeted 401 invalidation
 */

import crypto from 'node:crypto';
import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asFiniteNumber, asNonEmptyString, isRecord } from '../http.js';
import { type FetchLike, requestJson, requestText } from '../request.js';
import { waitFor } from '../wait-for.js';

export const DESKTOP_SESSIONS_PATH = '/api/desktop-sessions';
export const ACCESS_TOKEN_EXCHANGE_PATH = '/v1/access-tokens/exchange';

const DEFAULT_SESSION_SCOPE = '__default__';
const DEFAULT_REFRESH_LEAD_MS = 600_000;
const ROTATION_RETRY_DELAY_MS = 30_000;

export interface MaasSessionCredential {
  readonly credentialId: string;
  readonly accessToken: string;
  readonly baseUrl: string;
  readonly sessionId: string;
  readonly expiresAtMs: number;
  readonly ttlMs: number;
}

export interface MaasSessionBrokerOptions {
  readonly siteId: SiteId;
  readonly getHostToken: () => Promise<{
    readonly token: string;
    readonly endpoint: string;
    readonly identityScopeKey: string;
  }>;
  readonly fetchForEndpoint?: (endpoint: string) => FetchLike;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

function fingerprintToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
}

function normalizeMaasBaseUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  return trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `/api/desktop-sessions` validates `session_id` strictly as a UUID.
 * - Valid UUIDs are preserved verbatim (lowercased).
 * - Non-UUID session IDs (such as DSH `session-<uuid>` or arbitrary IDs) are
 *   deterministically mapped to a stable RFC-4122 v5-shaped UUID so all turns
 *   in the same conversation share one MaaS session & prompt cache.
 */
export function normalizeDesktopSessionUuid(sessionId: string | undefined): string | undefined {
  const trimmed = sessionId?.trim();
  if (!trimmed) return undefined;
  if (UUID_RE.test(trimmed)) return trimmed.toLowerCase();

  const digest = crypto.createHash('sha256').update(`dsh-qwenwork-session:${trimmed}`).digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Deterministic UUID-v4-shaped request ID (`x-mm-client-request-id`) used to
 * group MaaS requests into a single QwenWork billing row (`turn_id`).
 */
export function deterministicRequestId(key: string): string {
  const hex = crypto.createHash('sha256').update(key).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

export function deterministicTurnRequestId(
  siteId: SiteId,
  billingSessionId: string,
  sessionId: string,
  turn: number,
): string | undefined {
  const normalized = normalizeDesktopSessionUuid(billingSessionId);
  if (normalized === undefined) return undefined;
  return deterministicRequestId(
    JSON.stringify(['dsh-qwenwork', siteId, normalized, 'turn', sessionId, turn]),
  );
}

/** Stable across retries and tools in one turn, distinct from the billing row ID. */
export function turnTransportContext(
  siteId: SiteId,
  billingSessionId: string,
  sessionId: string,
  turn: number,
  accountId?: string,
) {
  if (!Number.isSafeInteger(turn) || turn <= 0 || !sessionId.trim()) return undefined;
  const requestId = deterministicTurnRequestId(siteId, billingSessionId, sessionId, turn);
  if (!requestId) return undefined;
  return Object.freeze({
    siteId,
    accountId,
    billingSessionId,
    requestId,
    traceId: crypto
      .createHash('sha256')
      .update(`dsh-qwenwork:trace:${requestId}`)
      .digest('hex')
      .slice(0, 32),
    requestSetId: deterministicRequestId(`dsh-qwenwork:request-set:${requestId}`),
  });
}

export type TurnTransportContext = NonNullable<ReturnType<typeof turnTransportContext>>;

export function deterministicWindowRequestId(
  siteId: SiteId,
  billingSessionId: string,
  mergeWindowMs: number,
  bucket: number,
): string | undefined {
  const normalized = normalizeDesktopSessionUuid(billingSessionId);
  if (normalized === undefined) return undefined;
  return deterministicRequestId(
    JSON.stringify(['dsh-qwenwork', siteId, normalized, 'window', mergeWindowMs, bucket]),
  );
}

function normalizeSessionKey(sessionId: string | undefined): string {
  return normalizeDesktopSessionUuid(sessionId) ?? DEFAULT_SESSION_SCOPE;
}

function computeRefreshLeadMs(ttlMs: number): number {
  return ttlMs > 0 ? Math.floor(ttlMs / 2) : DEFAULT_REFRESH_LEAD_MS;
}

interface CachedSession {
  readonly credential: MaasSessionCredential;
  readonly retryAfter?: number;
}

interface SessionFlight {
  readonly controller: AbortController;
  readonly promise: Promise<MaasSessionCredential>;
  waiters: number;
}

class SessionCache {
  readonly entries = new Map<string, CachedSession>();
  readonly inflight = new Map<string, SessionFlight>();
  lastKnownBaseUrl?: string;
  private identityScope?: string;
  private latestLookup = 0;

  forIdentity(scope: string, lookup: number): SessionCache {
    if (this.identityScope !== scope) {
      // A delayed host lookup must not switch the active cache back to an older identity.
      if (lookup < this.latestLookup) return new SessionCache();
      this.entries.clear();
      this.inflight.clear();
      this.lastKnownBaseUrl = undefined;
      this.identityScope = scope;
    }
    this.latestLookup = Math.max(this.latestLookup, lookup);
    return this;
  }

  invalidate(scope: string, credentialId?: string): void {
    if (
      credentialId === undefined ||
      this.entries.get(scope)?.credential.credentialId === credentialId
    ) {
      this.entries.delete(scope);
    }
  }
}

export class MaasSessionBroker {
  private readonly siteId: SiteId;
  private readonly getHostToken: MaasSessionBrokerOptions['getHostToken'];
  private readonly resolveFetch: (endpoint: string) => FetchLike;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  private cache = new SessionCache();
  private lookupSequence = 0;

  constructor(options: MaasSessionBrokerOptions) {
    this.siteId = options.siteId;
    this.getHostToken = options.getHostToken;
    this.resolveFetch = options.fetchForEndpoint ?? (() => options.fetchImpl ?? globalThis.fetch);
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.now = options.now ?? Date.now;
  }

  getLastKnownBaseUrl(): string | undefined {
    return this.cache.lastKnownBaseUrl;
  }

  async acquire(
    params: {
      readonly sessionId?: string;
      readonly rejectedCredentialId?: string;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<MaasSessionCredential> {
    const { signal } = params;
    signal?.throwIfAborted();
    // Capture before the first await: clear() detaches even a pending host lookup.
    const initialCache = this.cache;
    const lookup = ++this.lookupSequence;
    const host = await waitFor(this.getHostToken(), signal);
    signal?.throwIfAborted();
    const cache = initialCache.forIdentity(host.identityScopeKey, lookup);

    const scope = normalizeSessionKey(params.sessionId);
    if (params.rejectedCredentialId !== undefined) {
      cache.invalidate(scope, params.rejectedCredentialId);
    }

    const cached = cache.entries.get(scope);
    if (cached !== undefined && this.isUsable(cached)) {
      return cached.credential;
    }

    let pending = cache.inflight.get(scope);
    if (!pending) {
      const controller = new AbortController();
      const promise = this.resolveFresh(
        params.sessionId,
        cached?.credential,
        host,
        controller.signal,
      )
        .then((next) => {
          if (cache.inflight.get(scope)?.controller === controller) {
            cache.entries.set(scope, next);
            cache.lastKnownBaseUrl = next.credential.baseUrl;
          }
          return next.credential;
        })
        .finally(() => {
          if (cache.inflight.get(scope)?.controller === controller) cache.inflight.delete(scope);
        });
      pending = { controller, promise, waiters: 0 };
      cache.inflight.set(scope, pending);
    }

    // The transport belongs to the flight, never to its first caller. Unsignalled
    // callers also count: they remain interested until the shared task settles.
    const flight = pending;
    flight.waiters++;
    return waitFor(flight.promise, signal, () => {
      if (--flight.waiters !== 0) return;
      // Detach synchronously so new callers cannot join a doomed flight.
      if (cache.inflight.get(scope) === flight) cache.inflight.delete(scope);
      flight.controller.abort(signal?.reason);
    });
  }

  invalidate(sessionId: string | undefined, credentialId?: string): void {
    this.cache.invalidate(normalizeSessionKey(sessionId), credentialId);
  }

  clear(): void {
    this.cache = new SessionCache();
  }

  private isExpired(cred: MaasSessionCredential): boolean {
    return cred.expiresAtMs > 0 && cred.expiresAtMs <= this.now();
  }

  private isUsable({ credential: cred, retryAfter = 0 }: CachedSession): boolean {
    if (cred.expiresAtMs === 0) return true;
    if (this.isExpired(cred)) return false;
    if (retryAfter > this.now()) return true;
    return cred.expiresAtMs - this.now() > computeRefreshLeadMs(cred.ttlMs);
  }

  private async resolveFresh(
    requestedSessionId: string | undefined,
    existing: MaasSessionCredential | undefined,
    host: { readonly token: string; readonly endpoint: string },
    signal?: AbortSignal,
  ): Promise<CachedSession> {
    if (existing !== undefined && !this.isExpired(existing) && existing.ttlMs > 0) {
      const exchanged = await this.exchange(existing, signal);
      signal?.throwIfAborted();
      if (exchanged.status === 'success') {
        return { credential: exchanged.credential };
      }
      if (exchanged.status === 'unavailable') {
        return { credential: existing, retryAfter: this.now() + ROTATION_RETRY_DELAY_MS };
      }
    }

    return { credential: await this.mint(host.endpoint, host.token, requestedSessionId, signal) };
  }

  private async mint(
    gatewayOrigin: string,
    hostToken: string,
    requestedSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<MaasSessionCredential> {
    const site = siteOf(this.siteId);
    const sessionUuid = normalizeDesktopSessionUuid(requestedSessionId);
    const requestBody = sessionUuid ? { session_id: sessionUuid } : {};

    const { data: parsed } = await requestJson({
      label: 'desktop-sessions',
      operation: '签发 MaaS 会话令牌',
      url: `${gatewayOrigin}${DESKTOP_SESSIONS_PATH}`,
      init: {
        method: 'POST',
        headers: {
          ...buildGatewayClientHeaders(site, { token: hostToken }),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(requestBody),
      },
      fetchImpl: this.resolveFetch(gatewayOrigin),
      timeoutMs: this.timeoutMs,
      maxBytes: 128 * 1024,
      signal,
      networkErrorCode: QwenErrorCode.MAAS_MINT_FAILED,
      httpErrorCode: QwenErrorCode.MAAS_MINT_FAILED,
      schemaErrorCode: QwenErrorCode.MAAS_MINT_FAILED,
    });

    if (!isRecord(parsed)) {
      throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, 'MaaS 签发响应格式无效。');
    }

    const required = (value: string | null, field: string): string => {
      if (value === null) {
        throw new QwenError(QwenErrorCode.MAAS_MINT_FAILED, `MaaS 签发响应缺少 ${field}。`);
      }
      return value;
    };
    const accessToken = required(asNonEmptyString(parsed.access_token), 'access_token');
    const sessionId = required(asNonEmptyString(parsed.session_id), 'session_id');
    if (sessionUuid && sessionUuid !== sessionId.toLowerCase()) {
      throw new QwenError(
        QwenErrorCode.MAAS_MINT_FAILED,
        'MaaS 签发响应返回的 session_id 与请求不一致。',
      );
    }
    const baseUrlRaw = required(asNonEmptyString(parsed.base_url), 'base_url');

    const expiresAtMs = asFiniteNumber(parsed.expires_at_ms) ?? 0;
    const ttlMs = asFiniteNumber(parsed.ttl_ms) ?? 0;

    return {
      credentialId: fingerprintToken(accessToken),
      accessToken,
      baseUrl: normalizeMaasBaseUrl(baseUrlRaw),
      sessionId,
      expiresAtMs,
      ttlMs,
    };
  }

  private async exchange(
    current: MaasSessionCredential,
    signal?: AbortSignal,
  ): Promise<
    | { readonly status: 'success'; readonly credential: MaasSessionCredential }
    | { readonly status: 'rejected' }
    | { readonly status: 'unavailable' }
  > {
    const url = `${current.baseUrl}${ACCESS_TOKEN_EXCHANGE_PATH}`;
    const fetchImpl = this.resolveFetch(current.baseUrl);
    try {
      const { response, text } = await requestText(
        { label: 'access-tokens/exchange', timeoutMs: this.timeoutMs, signal, maxBytes: 64 * 1024 },
        (reqSignal) =>
          fetchImpl(url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${current.accessToken}`,
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({ ttl_ms: current.ttlMs }),
            signal: reqSignal,
          }),
      );
      if (!response.ok) {
        return { status: response.status === 401 ? 'rejected' : 'unavailable' };
      }
      const parsed: unknown = JSON.parse(text);
      if (!isRecord(parsed)) return { status: 'unavailable' };
      const accessToken = asNonEmptyString(parsed.access_token);
      const expiresAtMs = asFiniteNumber(parsed.expires_at) ?? 0;
      if (accessToken === null || expiresAtMs <= 0) {
        return { status: 'unavailable' };
      }
      return {
        status: 'success',
        credential: {
          ...current,
          credentialId: fingerprintToken(accessToken),
          accessToken,
          expiresAtMs,
        },
      };
    } catch {
      return { status: 'unavailable' };
    }
  }
}
