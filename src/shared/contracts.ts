/**
 * Shared HTTP route paths and DTO contracts between host routes and browser client.
 */

import type { ApiProtocol } from './catalog.js';
import { normalizeSiteId, SITE_CN, type SiteId } from './sites.js';

export const PLUGIN_PACKAGE_NAME = 'dsh-qwenwork-connect';
export const PLUGIN_CORDIS_NAME = 'llm-qwenwork';

export const ROUTE_PREFIX = '/plugins/dsh-qwenwork-connect';
export const STATUS_PATH = `${ROUTE_PREFIX}/status`;
export const LOGIN_START_PATH = `${ROUTE_PREFIX}/login/start`;
export const LOGIN_STATUS_PATH = `${ROUTE_PREFIX}/login/status`;
export const LOGIN_PAT_PATH = `${ROUTE_PREFIX}/login/pat`;
export const LOGOUT_PATH = `${ROUTE_PREFIX}/logout`;
export const IDENTITIES_PATH = `${ROUTE_PREFIX}/identities`;
export const IDENTITIES_SWITCH_PATH = `${ROUTE_PREFIX}/identities/switch`;
export const MODELS_TOGGLE_PATH = `${ROUTE_PREFIX}/models/toggle`;
export const SETTINGS_PATH = `${ROUTE_PREFIX}/settings`;
export const DATA_POLICY_PATH = `${ROUTE_PREFIX}/data-policy`;
export const PING_PATH = `${ROUTE_PREFIX}/ping`;
export const BILLING_TURN_PATH = `${ROUTE_PREFIX}/billing/turn`;

export const STATUS_POLL_INTERVAL_MS = 60_000;
export const LOGIN_POLL_INTERVAL_MS = 2_000;
export const LOGIN_WAIT_TIMEOUT_MS = 180_000;
/** Host-side reuse window for one session's billing rows (the vendor ledger settles late). */
export const BILLING_CACHE_TTL_MS = 20_000;
/** Client re-check cadence while a freshly finished turn may still gain transactions. */
export const BILLING_SETTLE_INTERVAL_MS = 30_000;
export const BILLING_SETTLE_WINDOW_MS = 180_000;

export function pathForSite(basePath: string, siteId: SiteId): string {
  return siteId === SITE_CN ? basePath : `${basePath}?site=${encodeURIComponent(siteId)}`;
}

export function siteFromRequestUrl(rawUrl: string | undefined): SiteId {
  if (typeof rawUrl !== 'string' || rawUrl === '') return SITE_CN;
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    return normalizeSiteId(parsed.searchParams.get('site'), SITE_CN);
  } catch {
    return SITE_CN;
  }
}

export interface StatusErrorPayload {
  readonly code: string;
  readonly message: string;
  readonly recovery?: string;
  readonly retryable?: boolean;
}

export interface WalletBreakdown {
  readonly dailyBalance: number | null;
  readonly monthlyBalance: number | null;
  readonly longtermBalance: number | null;
}

export interface IdentityItem {
  readonly target: 'c' | 'biz';
  readonly userId: string;
  readonly username: string;
  readonly orgId: string | null;
  readonly orgName: string | null;
  readonly teamId: string | null;
  readonly teamName: string | null;
  readonly role: string | null;
  readonly status: string;
  readonly hasActivePlan: boolean;
  readonly current: boolean;
}

export interface CardModelItem {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly format: ApiProtocol;
  readonly contextWindow: number;
  readonly supportsImages: boolean;
  readonly rate: number | null;
  readonly originalRate?: number | null;
  readonly promotionBadge?: string;
  readonly enabled: boolean;
  readonly isDefault?: boolean;
  readonly isFrontier?: boolean;
  readonly isNew?: boolean;
}

export interface PerfSummary {
  readonly samples: number;
  readonly ttftMs: number;
  readonly charsPerSec: number;
  readonly totalMs: number;
  readonly lastTtftMs: number;
  readonly lastCharsPerSec: number;
}

export type DataPolicyMode = 'private' | 'shared';

export interface DataPolicyState {
  readonly mode: DataPolicyMode;
  readonly modifiable: boolean;
  readonly userType: 'personal' | 'enterprise';
  readonly reason?: 'team_managed';
}

export interface DataPolicyResponse {
  readonly ok: true;
  readonly siteId: SiteId;
  readonly dataPolicy: DataPolicyState;
}

export interface PluginSettingsSnapshot {
  /** 0 = omit output token limit and defer to upstream model default. */
  readonly maxOutputTokens: number;
  /** 0 = use each model's default context window; otherwise select/cap matching tier (e.g. 200000, 400000, 1000000). */
  readonly contextWindowTier: number;
  readonly stallGuardEnabled: boolean;
  readonly stallGuardMaxContinues: number;
  readonly headerTimeoutSec: number;
  readonly firstContentTimeoutSec: number;
  readonly idleTimeoutSec: number;
  readonly imageMaxTotalMiB: number;
  readonly imageMaxPerImageMiB: number;
  readonly imageMaxCount: number;
  readonly imageMaxPixels: number;
  readonly vpcCaCertPath: string;
  readonly vpcInsecureTls: boolean;
  readonly debugTraceEnabled: boolean;
  readonly debugTraceLogPath: string;
  readonly billingSyncSessionTitle: boolean;
  readonly billingMergeMode: 'turn' | 'window' | 'none';
  /** Fixed window in minutes; legacy clients used 0 to disable merging. */
  readonly billingMergeWindowMin: number;
  /** Show each finished turn's credit cost in the chat stream. */
  readonly billingPerTurn: boolean;
}

export type PluginSettingsPatch = Partial<PluginSettingsSnapshot>;

export interface SettingsResponse {
  readonly ok: true;
  readonly settings: PluginSettingsSnapshot;
}

export interface SiteStatusResponse {
  readonly status: 'signed-in' | 'signed-out' | 'unavailable';
  readonly provider: string;
  readonly siteId: SiteId;
  readonly siteLabel: string;
  readonly gateway: string;
  readonly maasBaseUrl?: string;
  readonly nickname?: string;
  readonly account?: string;
  readonly organizationName?: string;
  readonly remaining?: number;
  readonly used?: number;
  readonly total?: number;
  readonly usedPercentage?: number;
  readonly tierName?: string;
  readonly tier?: string;
  readonly isPersonal?: boolean;
  readonly nextDueDate?: string;
  readonly nextResetAt?: string;
  readonly wallets?: WalletBreakdown;
  readonly creditBaseline?: number;
  readonly models?: readonly CardModelItem[];
  readonly perf?: PerfSummary;
  readonly dataPolicy?: DataPolicyState;
  readonly settings?: PluginSettingsSnapshot;
  readonly error?: StatusErrorPayload;
}

export interface IdentitiesResponse {
  readonly siteId: SiteId;
  readonly identities: readonly IdentityItem[];
}

export interface PingResponse {
  readonly ok: boolean;
  readonly siteId: SiteId;
  readonly gateway: string;
  readonly gatewayLatencyMs: number;
  readonly maasBaseUrl?: string;
  readonly maasSessionReady: boolean;
  readonly error?: string;
}

export type LoginPhase = 'idle' | 'pending' | 'ready' | 'failed';

export interface LoginAccountSummary {
  readonly id: string | null;
  readonly name: string | null;
  readonly organizationId: string | null;
  readonly email: string | null;
}

export interface LoginStatusResponse {
  readonly phase: LoginPhase;
  readonly url: string | null;
  readonly error: string | null;
  readonly account: LoginAccountSummary | null;
  readonly siteId: SiteId;
  readonly siteLabel: string;
}

export interface LoginStartResponse {
  readonly phase: LoginPhase;
  readonly url: string;
  readonly siteId: SiteId;
}

/**
 * One row of the vendor session ledger, attributed to a DSH turn by the host.
 * Amounts keep the vendor's sign convention: negative spends credits.
 */
export interface BillingRowDto {
  readonly turnId: string;
  /** Vendor ISO timestamp with local offset (millisecond precision). */
  readonly turnTime: string;
  readonly amount: number;
  readonly transactions: number;
  readonly modelTiers: readonly string[];
  readonly prompt?: string;
  readonly billingSessionId: string;
  /** `self` bills under this DSH session; `subtask` is a delegated session folded in. */
  readonly scope: 'self' | 'subtask';
  /** Display title of the delegated session (`parent · child` form). */
  readonly label?: string;
}

/**
 * `span` — the turn's start/end were observed live, so rows are time-aligned.
 * `index` — spans unknown: one ledger row per turn, aligned by order (approximate).
 * `none` — attribution impossible; only the session total is shown.
 */
export type TurnBillingMatch = 'span' | 'index' | 'none';

export interface TurnBillingSummary {
  readonly turn: number;
  readonly credits: number;
  readonly transactions: number;
}

export interface TurnBillingResponse {
  readonly ok: true;
  readonly siteId: SiteId;
  readonly sessionId: string;
  readonly turn: number;
  readonly mergeMode: PluginSettingsSnapshot['billingMergeMode'];
  readonly match: TurnBillingMatch;
  /** Net credits consumed by this turn, positive = spent (sign flipped from the ledger). */
  readonly credits: number;
  readonly transactions: number;
  /**
   * Ledger rows behind this turn, and the per-turn breakdown of the whole session. Only present
   * when the caller asked for `?detail=1`: the chat row shows scalars, so the default response
   * stays small even for long sessions.
   */
  readonly rows?: readonly BillingRowDto[];
  readonly turns?: readonly TurnBillingSummary[];
  readonly subtaskCount: number;
  /** The vendor ledger can still append transactions to a finished turn. */
  readonly settling: boolean;
  readonly session: {
    readonly credits: number;
    readonly rows: number;
  };
  readonly fetchedAt: number;
  readonly error?: StatusErrorPayload;
}
