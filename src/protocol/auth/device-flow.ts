/**
 * OAuth2 PKCE Device Flow for QwenWork (.cn and .ai).
 */

import crypto from 'node:crypto';
import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode, redactSecrets } from '../errors.js';
import { readResponseText, resolveTokenExpiries } from '../http.js';
import type { FetchLike } from '../request.js';
import { withRequestTimeout } from '../request-timeout.js';
import {
  CREDENTIAL_SCHEMA_VERSION,
  type CredentialStore,
  decodeJwtPayload,
  getOrCreateMachineId,
  normalizeCredential,
  type StoredCredential,
} from './credentials.js';

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url');
}

export function createPkce(): PkcePair {
  const verifier = crypto.randomBytes(48).toString('base64url');
  return { verifier, challenge: pkceChallenge(verifier) };
}

export function buildAuthUrl(params: {
  readonly siteId: SiteId;
  readonly challenge: string;
  readonly nonce: string;
  readonly machineId: string;
  readonly base?: string;
}): string {
  const site = siteOf(params.siteId);
  const qs = new URLSearchParams({
    challenge: params.challenge,
    challenge_method: 'S256',
    nonce: params.nonce,
    machine_id: params.machineId,
    client_id: site.clientId,
    redirect_uri: site.redirectUri,
  });
  return `${params.base ?? site.gateway}/device/selectAccounts?${qs.toString()}`;
}

export interface DevicePollPayload {
  readonly token: string;
  readonly nonce: string;
  readonly code_challenge: string;
  readonly code_challenge_method: 'S256';
  readonly refresh_token?: string;
  readonly refreshToken?: string;
  readonly expires_at?: string | number;
  readonly expiresAt?: string | number;
  readonly expires_in?: string | number;
  readonly expiresIn?: string | number;
  readonly refresh_token_expires_at?: string | number;
  readonly refreshTokenExpiresAt?: string | number;
  readonly refresh_token_expires_in?: string | number;
  readonly refreshTokenExpiresIn?: string | number;
  readonly user_id?: string;
  readonly user_name?: string;
}

function abortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException('login aborted', 'AbortError');
}

export async function pollDeviceToken(options: {
  readonly siteId: SiteId;
  readonly nonce: string;
  readonly verifier: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly perRequestTimeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly base?: string;
  readonly signal?: AbortSignal;
}): Promise<DevicePollPayload> {
  const {
    siteId,
    nonce,
    verifier,
    intervalMs = 2_000,
    timeoutMs = 5 * 60 * 1000,
    perRequestTimeoutMs = 15_000,
    fetchImpl,
    base = siteOf(siteId).gateway,
    signal,
  } = options;

  const challenge = pkceChallenge(verifier);
  const qs = new URLSearchParams({ nonce, verifier, challenge_method: 'S256' });
  const url = `${base}/api/v1/deviceToken/poll?${qs.toString()}`;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    if (signal?.aborted) throw abortError(signal);
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) break;

    const attemptTimeoutMs = Math.min(perRequestTimeoutMs, remainingMs);
    let response: Response;
    let bodyText: string;
    try {
      ({ response, bodyText } = await withRequestTimeout(
        { label: 'deviceToken/poll', timeoutMs: attemptTimeoutMs, signal },
        async (reqSignal) => {
          const activeFetch = fetchImpl ?? globalThis.fetch;
          const res = await activeFetch(url, { signal: reqSignal });
          if (res.status === 404) {
            void res.body?.cancel().catch(() => undefined);
            return { response: res, bodyText: '' };
          }
          const text = await readResponseText(res, { signal: reqSignal, maxBytes: 64 * 1024 });
          return { response: res, bodyText: text };
        },
      ));
    } catch {
      if (signal?.aborted) throw abortError(signal);
      const leftAfterErr = deadline - Date.now();
      if (leftAfterErr <= 0) break;
      await cancellableSleep(Math.min(intervalMs, leftAfterErr), signal);
      continue;
    }

    if (response.status === 200) {
      let body: Partial<DevicePollPayload> = {};
      try {
        body = JSON.parse(bodyText) as Partial<DevicePollPayload>;
      } catch {
        /* pending non-JSON payload */
      }
      if (typeof body?.token === 'string' && body.token.length > 0) {
        // A token for a different login is a terminal error, not a pending poll.
        if (
          body.nonce !== nonce ||
          body.code_challenge !== challenge ||
          body.code_challenge_method !== 'S256'
        ) {
          throw new QwenError(
            QwenErrorCode.SCHEMA_INVALID,
            '设备登录响应与本次授权不匹配，请重新登录。',
          );
        }
        return body as DevicePollPayload;
      }
    } else if (response.status !== 404) {
      const safe = redactSecrets(bodyText, 200);
      throw new QwenError(
        QwenErrorCode.API_ERROR,
        `deviceToken/poll HTTP ${response.status}${safe ? `: ${safe}` : ''}`,
        { status: response.status, retryable: response.status >= 500 || response.status === 429 },
      );
    }

    const leftAfterAttempt = deadline - Date.now();
    if (leftAfterAttempt <= 0) break;
    await cancellableSleep(Math.min(intervalMs, leftAfterAttempt), signal);
  }

  throw new QwenError(
    QwenErrorCode.LOGIN_TIMEOUT,
    `登录超时（${Math.round(timeoutMs / 1000)} 秒内未完成浏览器授权）。`,
    { retryable: true },
  );
}

export function credentialFromPollPayload(
  payload: DevicePollPayload,
  params: { readonly siteId: SiteId; readonly machineId: string; readonly now?: number },
): StoredCredential {
  const now = params.now ?? Date.now();
  const claims = decodeJwtPayload(payload.token) ?? {};
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries(
    [payload as unknown as Record<string, unknown>],
    claims.exp,
    now,
  );

  return normalizeCredential(
    {
      schemaVersion: CREDENTIAL_SCHEMA_VERSION,
      token: payload.token,
      refreshToken: payload.refresh_token ?? payload.refreshToken ?? '',
      expiresAt,
      refreshTokenExpiresAt,
      loginDeviceId: params.machineId,
      loginMethod: 'device-flow',
      user: {
        id: payload.user_id ?? claims.user_id ?? claims.sub ?? null,
        name: payload.user_name ?? claims.username ?? null,
        username: claims.username ?? null,
        email: claims.email ?? null,
        organizationId: claims.biz_org_id ?? claims.org_id ?? null,
        teamId: claims.team_id ?? null,
        dataPolicyAgreed: true,
      },
    },
    params.siteId,
  );
}

export interface DeviceLoginSession {
  readonly siteId: SiteId;
  readonly url: string;
  readonly machineId: string;
  readonly wait: (signal?: AbortSignal) => Promise<StoredCredential>;
}

/**
 * Shared PKCE session factory used by both `SiteRuntime` and standalone CLI flows.
 */
export async function createDeviceLoginSession(options: {
  readonly siteId: SiteId;
  readonly machineIdPath?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly base?: string;
  readonly signal?: AbortSignal;
}): Promise<DeviceLoginSession> {
  const machineId = await getOrCreateMachineId(options.machineIdPath);
  options.signal?.throwIfAborted();
  const { verifier, challenge } = createPkce();
  const nonce = crypto.randomUUID();
  const url = buildAuthUrl({
    siteId: options.siteId,
    challenge,
    nonce,
    machineId,
    base: options.base,
  });

  return {
    siteId: options.siteId,
    url,
    machineId,
    async wait(waitSignal?: AbortSignal): Promise<StoredCredential> {
      const effectiveSignal =
        options.signal && waitSignal
          ? AbortSignal.any([options.signal, waitSignal])
          : (waitSignal ?? options.signal);
      const payload = await pollDeviceToken({
        siteId: options.siteId,
        nonce,
        verifier,
        intervalMs: options.intervalMs,
        timeoutMs: options.timeoutMs,
        fetchImpl: options.fetchImpl,
        base: options.base,
        signal: effectiveSignal,
      });
      return credentialFromPollPayload(payload, { siteId: options.siteId, machineId });
    },
  };
}

export async function startDeviceLogin(options: {
  readonly siteId: SiteId;
  readonly store: CredentialStore;
  readonly machineIdPath?: string;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly fetchImpl?: FetchLike;
  readonly base?: string;
  readonly signal?: AbortSignal;
  readonly onUrl?: (url: string) => void;
}): Promise<{
  readonly siteId: SiteId;
  readonly url: string;
  readonly machineId: string;
  readonly credential: StoredCredential;
}> {
  const session = await createDeviceLoginSession(options);
  options.onUrl?.(session.url);
  const credential = await session.wait(options.signal);
  await options.store.write(options.siteId, credential);

  return {
    siteId: session.siteId,
    url: session.url,
    machineId: session.machineId,
    credential,
  };
}

function cancellableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
