/**
 * Headless Personal Access Token (PAT) exchange for QwenWork:
 * POST /api/v1/jobToken/exchange { personal_token }
 */

import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asNonEmptyString, isRecord, resolveTokenExpiries } from '../http.js';
import { type FetchLike, requestJson } from '../request.js';
import {
  CREDENTIAL_SCHEMA_VERSION,
  decodeJwtPayload,
  getOrCreateMachineId,
  normalizeCredential,
  type StoredCredential,
} from './credentials.js';

export const PAT_EXCHANGE_PATH = '/api/v1/jobToken/exchange';

export interface ExchangePatOptions {
  readonly siteId: SiteId;
  readonly personalToken: string;
  readonly gatewayOrigin?: string;
  readonly machineId?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}

export async function exchangePersonalAccessToken(
  options: ExchangePatOptions,
): Promise<StoredCredential> {
  const pat = options.personalToken.trim();
  if (pat === '') {
    throw new QwenError(QwenErrorCode.PAT_INVALID, 'Personal Access Token 不能为空。');
  }

  const site = siteOf(options.siteId);
  const endpoint = (options.gatewayOrigin ?? site.gateway).replace(/\/+$/, '');
  const now = options.now ?? Date.now();

  const { data: parsed } = await requestJson({
    label: 'jobToken/exchange',
    operation: 'PAT 换取登录态',
    url: `${endpoint}${PAT_EXCHANGE_PATH}`,
    init: {
      method: 'POST',
      headers: {
        ...buildGatewayClientHeaders(site),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ personal_token: pat }),
    },
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    maxBytes: 256 * 1024,
    signal: options.signal,
    clientErrorCode: QwenErrorCode.PAT_INVALID,
  });

  const root = isRecord(parsed) ? parsed : {};
  const data = isRecord(root.data) ? root.data : root;
  const token = asNonEmptyString(data.token) ?? asNonEmptyString(data.access_token);
  if (token === null) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, 'PAT 响应缺少有效的 token。');
  }

  const refreshToken = asNonEmptyString(data.refresh_token) ?? '';
  const claims = decodeJwtPayload(token) ?? {};
  const { expiresAt, refreshTokenExpiresAt } = resolveTokenExpiries([data, root], claims.exp, now);

  const machineId = options.machineId ?? (await getOrCreateMachineId());
  return normalizeCredential(
    {
      schemaVersion: CREDENTIAL_SCHEMA_VERSION,
      token,
      refreshToken,
      expiresAt,
      refreshTokenExpiresAt,
      loginDeviceId: machineId,
      loginMethod: 'pat',
      gatewayOrigin: options.gatewayOrigin,
      user: {
        id: asNonEmptyString(claims.user_id) ?? asNonEmptyString(claims.sub),
        name: asNonEmptyString(claims.username),
        username: asNonEmptyString(claims.username),
        email: asNonEmptyString(claims.email),
        organizationId: asNonEmptyString(claims.biz_org_id) ?? asNonEmptyString(claims.org_id),
        teamId: asNonEmptyString(claims.team_id),
        dataPolicyAgreed: true,
      },
    },
    options.siteId,
  );
}
