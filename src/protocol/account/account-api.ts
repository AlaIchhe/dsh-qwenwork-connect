/**
 * QwenWork account context, 3-bucket wallets, and enterprise quota reset API:
 * - GET /api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing
 * - GET /api/v1/adapter/user/wallets (personal only)
 * - GET /api/v2/quota/usage (enterprise only)
 * - GET /api/v1/adapter/biz/settings/enterprise/quota (enterprise accounts only)
 */

import type {
  DataPolicyMode,
  DataPolicyState,
  EnterpriseQuota,
  WalletBreakdown,
} from '../../shared/contracts.js';
import { type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildOpenApiClientHeaders } from '../headers.js';
import { asFiniteNumber, asNonEmptyString, isRecord, unwrapAdapterData } from '../http.js';
import { type FetchLike, requestJson } from '../request.js';

export const ACCOUNT_CONTEXT_PATH =
  '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing';
export const ACCOUNT_SETTINGS_PATH = '/api/v1/adapter/user/account-settings';
export const USER_WALLETS_PATH = '/api/v1/adapter/user/wallets';
export const ENTERPRISE_SETTINGS_PATH = '/api/v1/adapter/biz/settings/enterprise';
export const ENTERPRISE_QUOTA_PATH = '/api/v1/adapter/biz/settings/enterprise/quota';
export const ENTERPRISE_USAGE_PATH = '/api/v2/quota/usage';
export const ENTERPRISE_DATA_SHARING_MODULE = 'data-sharing-mode';

const ENTERPRISE_PLAN_IDS: ReadonlySet<string> = new Set(['qwen-office-enterprise']);

export interface AccountIdentitySnapshot {
  readonly isBiz: boolean;
  readonly organizationId: string | null;
  readonly teamId: string | null;
}

export interface AccountOverview {
  readonly enterpriseQuota?: EnterpriseQuota;
  readonly user: {
    readonly id: string | null;
    readonly name: string | null;
    readonly username: string | null;
    readonly email: string | null;
    readonly isBiz: boolean;
    readonly organizationId: string | null;
    readonly organizationName: string | null;
    readonly teamId: string | null;
  };
  readonly plan: {
    readonly pid: string | null;
    readonly name: string | null;
    readonly isPersonalVersion: boolean;
    readonly nextDueDate: string | null;
  };
  readonly quota: {
    readonly remaining: number | null;
    readonly total: number | null;
    readonly used: number | null;
    readonly usedPercentage: number | null;
    readonly nextResetAt: string | null;
  };
  readonly wallets: WalletBreakdown;
  readonly dataSharingMode?: DataPolicyMode;
}

function parseDataPolicyMode(value: unknown): DataPolicyMode | undefined {
  return value === 'private' || value === 'shared' ? value : undefined;
}

interface AccountRequestOptions {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly token: string;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

async function adapterRequest(
  options: AccountRequestOptions & {
    readonly pathname: string;
    readonly method: 'GET' | 'PATCH';
    readonly body?: unknown;
  },
): Promise<unknown> {
  const { siteId, endpoint, pathname, method, token, body, fetchImpl, timeoutMs, signal } = options;
  const site = siteOf(siteId);
  const language =
    pathname === ACCOUNT_CONTEXT_PATH ? (site.id === 'intl' ? 'en-US' : 'zh-CN') : undefined;
  const { data } = await requestJson({
    label: `${method} ${pathname}`,
    operation: `请求 ${pathname}`,
    url: `${endpoint}${pathname}`,
    init: {
      method,
      headers: {
        ...buildOpenApiClientHeaders(site, { token, language }),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    },
    fetchImpl,
    timeoutMs,
    signal,
  });
  return data;
}

function adapterGet(options: AccountRequestOptions, pathname: string): Promise<unknown> {
  return adapterRequest({ ...options, pathname, method: 'GET' });
}

export function parseWalletsPayload(payload: unknown): WalletBreakdown {
  const data = unwrapAdapterData(payload, 'account.wallets');
  const readBalance = (key: string): number | null => {
    const bucket = data[key];
    if (!isRecord(bucket)) return null;
    return asFiniteNumber(bucket.total_balance ?? bucket.totalBalance);
  };
  return {
    dailyBalance: readBalance('daily_credits'),
    monthlyBalance: readBalance('monthly_credits'),
    longtermBalance: readBalance('longterm_credits'),
  };
}

function readAccountContext(contextPayload: unknown) {
  const data = unwrapAdapterData(contextPayload, 'account.context');
  const userRec = isRecord(data.user) ? data.user : {};
  const orgRec = [userRec.organization, userRec.biz].find(isRecord) ?? null;
  const organizationId =
    asNonEmptyString(orgRec?.id ?? orgRec?.org_id ?? orgRec?.orgId) ??
    asNonEmptyString(userRec.organization_id ?? userRec.organizationId);
  const teamId =
    asNonEmptyString(orgRec?.team_id ?? orgRec?.teamId) ??
    asNonEmptyString(userRec.team_id ?? userRec.teamId);
  const isBiz = userRec.is_biz === true || userRec.isBiz === true;
  return { data, userRec, orgRec, organizationId, teamId, isBiz };
}

export function parseAccountIdentityPayload(contextPayload: unknown): AccountIdentitySnapshot {
  const { isBiz, organizationId, teamId } = readAccountContext(contextPayload);
  return { isBiz: isBiz || organizationId !== null || teamId !== null, organizationId, teamId };
}

export function parseAccountContextPayload(
  contextPayload: unknown,
  wallets: WalletBreakdown,
  nextResetAt: string | null = null,
): AccountOverview {
  const { data, userRec, orgRec, organizationId, teamId, isBiz } =
    readAccountContext(contextPayload);
  const planRec = isRecord(data.plan) ? data.plan : {};
  const quotaRec = isRecord(data.quota) ? data.quota : {};

  const pid = asNonEmptyString(planRec.pid ?? planRec.id);
  const planFlag = [planRec.is_personal_version, planRec.isPersonalVersion].find(
    (value): value is boolean => typeof value === 'boolean',
  );
  const isPersonalVersion =
    planFlag ?? (pid !== null && ENTERPRISE_PLAN_IDS.has(pid) ? false : !isBiz);

  const total = asFiniteNumber(quotaRec.total);
  const used = asFiniteNumber(quotaRec.used);
  let remaining = asFiniteNumber(quotaRec.remaining);

  const balances = [wallets.dailyBalance, wallets.monthlyBalance, wallets.longtermBalance] as const;
  if (remaining === null && balances.some((value) => value !== null)) {
    remaining = (balances[0] ?? 0) + (balances[1] ?? 0) + (balances[2] ?? 0);
  }

  let usedPercentage = asFiniteNumber(quotaRec.used_percentage ?? quotaRec.usedPercentage);
  if (usedPercentage === null && total !== null && total > 0 && used !== null) {
    usedPercentage = Number(((used / total) * 100).toFixed(2));
  }

  const dataSharingRec = isRecord(data.data_sharing) ? data.data_sharing : null;
  const dataSharingMode = parseDataPolicyMode(dataSharingRec?.mode);

  return {
    user: {
      id: asNonEmptyString(userRec.id),
      name: asNonEmptyString(userRec.name),
      username: asNonEmptyString(userRec.username),
      email: asNonEmptyString(userRec.email),
      isBiz,
      organizationId,
      organizationName: asNonEmptyString(orgRec?.name),
      teamId,
    },
    plan: {
      pid,
      name: asNonEmptyString(planRec.name),
      isPersonalVersion,
      nextDueDate: asNonEmptyString(planRec.next_due_date ?? planRec.nextDueDate),
    },
    quota: {
      remaining,
      total,
      used,
      usedPercentage,
      nextResetAt,
    },
    wallets,
    ...(dataSharingMode !== undefined ? { dataSharingMode } : {}),
  };
}

export async function fetchEnterpriseDataPolicy(
  options: AccountRequestOptions,
): Promise<DataPolicyState | null> {
  const payload = await adapterGet(
    options,
    `${ENTERPRISE_SETTINGS_PATH}?include=${encodeURIComponent(ENTERPRISE_DATA_SHARING_MODULE)}`,
  );
  const data = unwrapAdapterData(payload, 'account.enterpriseDataPolicy');
  const mod = data[ENTERPRISE_DATA_SHARING_MODULE];
  const mode = parseDataPolicyMode(isRecord(mod) ? mod.mode : undefined);
  if (mode === undefined) return null;
  return { mode, modifiable: false, userType: 'enterprise', reason: 'team_managed' };
}

export async function updateDataPolicySetting(
  options: AccountRequestOptions & { readonly mode: DataPolicyMode },
): Promise<DataPolicyState> {
  const payload = await adapterRequest({
    ...options,
    method: 'PATCH',
    pathname: ACCOUNT_SETTINGS_PATH,
    body: { data_sharing_mode: options.mode },
  });
  const data = unwrapAdapterData(payload, 'account.updateDataPolicy');
  const mode = parseDataPolicyMode(data.data_sharing_mode);
  if (mode === undefined) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '数据共享设置响应缺少有效的 mode 字段。');
  }
  return { mode, modifiable: true, userType: 'personal' };
}

export async function fetchAccountIdentity(
  options: AccountRequestOptions,
): Promise<AccountIdentitySnapshot> {
  return parseAccountIdentityPayload(await adapterGet(options, ACCOUNT_CONTEXT_PATH));
}

function enterpriseUsage(payload: unknown, userId: string | null) {
  const data = unwrapAdapterData(payload, 'account.usage');
  const raw = data.user_quota !== undefined ? data.user_quota : data.userQuota;
  if (!userId || (data.user_id ?? data.userId) !== userId || (raw !== null && !isRecord(raw))) {
    throw new QwenError(QwenErrorCode.SCHEMA_INVALID, '企业额度身份不匹配或响应格式无效。');
  }
  const total = asFiniteNumber(raw?.total);
  const used = asFiniteNumber(raw?.used);
  const remaining =
    asFiniteNumber(raw?.remaining) ??
    (total !== null && used !== null ? Math.max(total - used, 0) : null);
  const ratio = total !== null && total > 0 && used !== null ? (used / total) * 100 : null;
  const percent = asFiniteNumber(raw?.percentage);
  const usedPercentage =
    ratio ?? (percent === null ? null : percent <= 1 ? percent * 100 : percent);
  const balance = (pool: unknown) => (isRecord(pool) ? asFiniteNumber(pool.remaining) : null);
  const org = balance(data.org);
  const exceeded = data.is_quota_exceeded ?? data.isQuotaExceeded;
  const shared =
    data.org_resource_package ?? data.orgResourcePackage ?? data.shared_quota ?? data.sharedQuota;
  const enterpriseQuota: EnterpriseQuota = {
    organizationRemaining: org,
    organizationStatus:
      org === null
        ? 'unknown'
        : org <= 0
          ? 'exhausted'
          : remaining === null
            ? 'unknown'
            : org < remaining
              ? 'limited'
              : 'normal',
    addOnRemaining: balance(data.add_on_quota ?? data.addOnQuota),
    sharedRemaining: isRecord(shared) && shared.available === false ? null : balance(shared),
    ...(typeof exceeded === 'boolean' ? { exceeded } : {}),
  };
  return {
    enterpriseQuota,
    quota: {
      total,
      used,
      remaining,
      usedPercentage: usedPercentage === null ? null : Number(usedPercentage.toFixed(2)),
    },
  };
}

async function optionalAccountData<T>(
  options: AccountRequestOptions,
  path: string,
  parse: (payload: unknown) => T,
) {
  try {
    return parse(await adapterGet(options, path));
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!(error instanceof QwenError)) throw error;
    return null;
  }
}

export async function fetchAccountOverview(
  options: AccountRequestOptions,
): Promise<AccountOverview> {
  const contextPayload = await adapterGet(options, ACCOUNT_CONTEXT_PATH);
  const base = parseAccountContextPayload(contextPayload, parseWalletsPayload({}));
  if (base.plan.isPersonalVersion) {
    const wallets = await optionalAccountData(options, USER_WALLETS_PATH, parseWalletsPayload);
    return wallets ? parseAccountContextPayload(contextPayload, wallets) : base;
  }
  const [usage, nextResetAt] = await Promise.all([
    adapterGet(options, ENTERPRISE_USAGE_PATH).then((payload) =>
      enterpriseUsage(payload, base.user.id),
    ),
    optionalAccountData(options, ENTERPRISE_QUOTA_PATH, (payload) => {
      const data = unwrapAdapterData(payload, 'account.enterpriseQuota');
      if (data.user_id !== undefined && data.user_id !== base.user.id) return null;
      return asNonEmptyString(data.next_used_reset_at ?? data.nextUsedResetAt);
    }),
  ]);
  return {
    ...base,
    enterpriseQuota: usage.enterpriseQuota,
    quota: { ...usage.quota, nextResetAt },
  };
}
