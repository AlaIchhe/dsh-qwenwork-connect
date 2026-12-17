/**
 * QwenWork multi-identity directory and hot identity switch:
 * - GET  /api/v1/adapter/auth/identities
 * - POST /api/v1/adapter/auth/switch
 */

import type { IdentityItem } from '../../shared/contracts.js';
import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asNonEmptyString, isRecord, resolveTokenExpiries, unwrapAdapterData } from '../http.js';
import { type FetchLike, requestJson } from '../request.js';
import {
  type AccountTarget,
  CREDENTIAL_SCHEMA_VERSION,
  decodeJwtPayload,
  normalizeCredential,
  type StoredCredential,
} from './credentials.js';

export const AUTH_IDENTITIES_PATH = '/api/v1/adapter/auth/identities';
export const AUTH_SWITCH_PATH = '/api/v1/adapter/auth/switch';

export function parseIdentitiesPayload(
  payload: unknown,
  currentCredential: StoredCredential,
): IdentityItem[] {
  const data = unwrapAdapterData(payload, 'auth.identities');
  if (!Array.isArray(data.identities)) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '身份目录响应缺少 identities 数组。');
  }

  const out: IdentityItem[] = [];
  // QwenWork 2.7.1 fetchOAuthIdentities: the personal target is a sibling
  // of the organization list. Switching to it needs only { target: 'c' }.
  const personal = isRecord(data.c_site_user) ? data.c_site_user : null;
  if (personal) {
    const userId = asNonEmptyString(personal.user_id) ?? '';
    out.push({
      target: 'c',
      userId,
      username: asNonEmptyString(personal.username) ?? asNonEmptyString(personal.name) ?? userId,
      orgId: null,
      orgName: null,
      teamId: null,
      teamName: null,
      role: null,
      status: 'active',
      hasActivePlan: personal.has_active_plan === true,
      current: currentCredential.accountTarget === 'c',
    });
  }
  for (const raw of data.identities) {
    if (!isRecord(raw)) continue;
    const userId = asNonEmptyString(raw.user_id) ?? asNonEmptyString(raw.userId);
    const orgId = asNonEmptyString(raw.org_id) ?? asNonEmptyString(raw.orgId);
    const teamId = asNonEmptyString(raw.team_id) ?? asNonEmptyString(raw.teamId);
    const orgType = asNonEmptyString(raw.org_type) ?? asNonEmptyString(raw.orgType);
    const target: AccountTarget =
      raw.target === 'c' || orgType === 'personal' || (orgId === null && teamId === null)
        ? 'c'
        : 'biz';

    if (target === 'c' && (personal || !userId)) continue;
    if (target === 'biz' && (!orgId || !teamId)) continue;

    const current =
      (userId === null || currentCredential.user.id === userId) &&
      currentCredential.accountTarget === target &&
      (target === 'c' ||
        (currentCredential.user.teamId !== null
          ? currentCredential.user.teamId === teamId
          : currentCredential.user.organizationId === orgId));

    out.push({
      target,
      userId: userId ?? '',
      username: asNonEmptyString(raw.username) ?? asNonEmptyString(raw.name) ?? userId ?? '',
      orgId,
      orgName:
        asNonEmptyString(raw.org_name) ??
        asNonEmptyString(raw.orgName) ??
        asNonEmptyString(raw.team_name),
      teamId,
      teamName: asNonEmptyString(raw.team_name) ?? asNonEmptyString(raw.teamName),
      role: asNonEmptyString(raw.role),
      status: asNonEmptyString(raw.status) ?? 'active',
      hasActivePlan: raw.has_active_plan === true || raw.hasActivePlan === true,
      current,
    });
  }
  return out;
}

export async function fetchAuthIdentities(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly credential: StoredCredential;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<IdentityItem[]> {
  const { siteId, endpoint, credential, fetchImpl, timeoutMs, signal } = options;
  const site = siteOf(siteId);

  const { data } = await requestJson({
    label: 'auth/identities',
    operation: '查询账号身份列表',
    url: `${endpoint}${AUTH_IDENTITIES_PATH}`,
    init: {
      method: 'GET',
      headers: buildGatewayClientHeaders(site, { token: credential.token }),
    },
    fetchImpl,
    timeoutMs,
    maxBytes: 512 * 1024,
    signal,
  });

  return parseIdentitiesPayload(data, credential);
}

export interface SwitchIdentityTarget {
  readonly target: AccountTarget;
  readonly teamId?: string;
  readonly orgId?: string;
}

export async function switchAuthIdentity(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly credential: StoredCredential;
  readonly target: SwitchIdentityTarget;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly now?: number;
}): Promise<StoredCredential> {
  const {
    siteId,
    endpoint,
    credential,
    target,
    fetchImpl,
    timeoutMs,
    signal,
    now = Date.now(),
  } = options;
  if (target.target === 'biz' && (!target.teamId || target.teamId.trim() === '')) {
    throw new QwenError(QwenErrorCode.API_ERROR, '切换企业身份必须提供 teamId。');
  }

  const site = siteOf(siteId);
  const body =
    target.target === 'c' ? { target: 'c' } : { target: 'biz', team_id: target.teamId!.trim() };

  const { data: parsed } = await requestJson({
    label: 'auth/switch',
    operation: '切换身份',
    url: `${endpoint}${AUTH_SWITCH_PATH}`,
    init: {
      method: 'POST',
      headers: {
        ...buildGatewayClientHeaders(site, { token: credential.token }),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    fetchImpl,
    timeoutMs,
    maxBytes: 256 * 1024,
    signal,
  });

  const data = unwrapAdapterData(parsed, 'auth.switch');
  const nextToken = asNonEmptyString(data.access_token) ?? asNonEmptyString(data.token);
  if (nextToken === null) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '切换身份响应缺少 access_token。');
  }

  const identityRec = isRecord(data.identity) ? data.identity : null;
  const claims = decodeJwtPayload(nextToken) ?? {};
  const { expiresAt } = resolveTokenExpiries([data], claims.exp, now);

  const nextRefreshToken =
    asNonEmptyString(data.refresh_token) ??
    asNonEmptyString(data.refreshToken) ??
    credential.refreshToken;

  const orgId =
    target.target === 'c'
      ? null
      : (asNonEmptyString(identityRec?.org_id) ??
        asNonEmptyString(claims.biz_org_id) ??
        target.orgId ??
        null);
  const teamId =
    target.target === 'c'
      ? null
      : (asNonEmptyString(identityRec?.team_id) ??
        asNonEmptyString(claims.team_id) ??
        target.teamId ??
        null);

  return normalizeCredential(
    {
      schemaVersion: CREDENTIAL_SCHEMA_VERSION,
      token: nextToken,
      refreshToken: nextRefreshToken,
      expiresAt,
      refreshTokenExpiresAt: credential.refreshTokenExpiresAt,
      loginDeviceId: credential.loginDeviceId,
      loginMethod: 'identity-switch',
      accountTarget: target.target,
      gatewayOrigin: credential.gatewayOrigin,
      user: {
        id: asNonEmptyString(claims.user_id) ?? asNonEmptyString(claims.sub) ?? credential.user.id,
        name: asNonEmptyString(claims.username) ?? credential.user.name,
        username: asNonEmptyString(claims.username) ?? credential.user.username,
        email: asNonEmptyString(claims.email) ?? credential.user.email,
        organizationId: orgId,
        teamId,
        dataPolicyAgreed: credential.user.dataPolicyAgreed,
      },
    },
    siteId,
  );
}
