/**
 * QwenWork T1 device token refresh:
 * POST /api/v1/deviceToken/refresh
 * Sends { refresh_token, target: "c" | "biz", team_id?, client_id, redirect_uri }.
 */

import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asNonEmptyString, isRecord, resolveTokenExpiries } from '../http.js';
import { type FetchLike, requestJson } from '../request.js';
import { decodeJwtPayload, type StoredCredential } from './credentials.js';

export const REFRESH_PATH = '/api/v1/deviceToken/refresh';

export interface ParsedRefreshResponse {
  readonly token: string;
  readonly refreshToken: string | null;
  readonly expiresAt: string | null;
  readonly refreshTokenExpiresAt: string | null;
}

export function buildRefreshRequestBody(
  credential: Pick<StoredCredential, 'refreshToken' | 'accountTarget' | 'user'>,
  siteId: SiteId,
): Record<string, unknown> {
  const site = siteOf(siteId);
  const teamId = credential.user.teamId?.trim() || null;
  let base: Record<string, unknown>;
  if (credential.accountTarget === 'biz') {
    base =
      teamId !== null
        ? { refresh_token: credential.refreshToken, target: 'biz', team_id: teamId }
        : {
            // Never emit target="biz" without team_id — gateway rejects it with
            // HTTP 400 INVALID_REFRESH_REQUEST (field: team_id, missing_required_field).
            refresh_token: credential.refreshToken,
          };
  } else {
    base = { refresh_token: credential.refreshToken, target: 'c' };
  }

  return {
    ...base,
    client_id: site.clientId,
    redirect_uri: site.redirectUri,
  };
}

export function parseRefreshResponse(json: unknown, now = Date.now()): ParsedRefreshResponse {
  const root = isRecord(json) ? json : {};
  const inner = isRecord(root.data) ? root.data : null;
  const sources = inner ? [inner, root] : [root];

  const pickString = (...keys: string[]): string | null => {
    for (const src of sources) {
      for (const key of keys) {
        const value = asNonEmptyString(src[key]);
        if (value !== null) return value;
      }
    }
    return null;
  };

  const token = pickString('device_token', 'deviceToken', 'token', 'access_token', 'accessToken');
  if (token === null) {
    throw new QwenError(QwenErrorCode.REFRESH_REJECTED, 'Token 续期响应缺少有效访问令牌。');
  }

  const refreshToken = pickString('refresh_token', 'refreshToken');
  const jwtClaims = decodeJwtPayload(token);
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries(sources, jwtClaims?.exp, now);

  return { token, refreshToken, expiresAt, refreshTokenExpiresAt };
}

export async function refreshDeviceToken(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly credential: StoredCredential;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}): Promise<ParsedRefreshResponse> {
  const { siteId, endpoint, credential, fetchImpl, timeoutMs, signal, now = Date.now() } = options;
  const site = siteOf(siteId);

  const { data } = await requestJson({
    label: 'refresh',
    operation: 'Token 续期',
    url: `${endpoint}${REFRESH_PATH}`,
    init: {
      method: 'POST',
      headers: {
        ...buildGatewayClientHeaders(site),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(buildRefreshRequestBody(credential, siteId)),
    },
    fetchImpl,
    timeoutMs,
    maxBytes: 256 * 1024,
    signal,
    networkErrorCode: QwenErrorCode.REFRESH_NETWORK,
    clientErrorCode: QwenErrorCode.REFRESH_REJECTED,
    clientErrorStatuses: [400, 401, 403],
    httpErrorCode: QwenErrorCode.REFRESH_NETWORK,
    schemaErrorCode: QwenErrorCode.REFRESH_REJECTED,
  });

  return parseRefreshResponse(data, now);
}
