/**
 * Per-site QwenWork Gateway client:
 * - Singleflight + atomic-update token refresh
 * - REST account context / quota / plan queries
 * - COSY-signed model catalog sync
 * - COSY-signed 1.2.0 agent_chat_generation streaming
 */

import crypto from 'node:crypto';
import {
  MAX_INPUT_TOKENS,
  MAX_OUTPUT_TOKENS,
  siteOf,
  type ModelCatalogEntry,
  type SiteId,
} from '../shared/sites.js';
import type { StatusErrorPayload } from '../shared/contracts.js';
import { buildCosyHeaders, encodeBody } from './cosy.js';
import {
  computeRefreshSkewMs,
  decodeJwtPayload,
  isTokenExpired,
  type CredentialStore,
  type StoredCredential,
} from './credentials.js';
import {
  QwenError,
  QwenErrorCode,
  UNSUPPORTED_COMPAT_MAPPING_REASON,
  isAuthQwenError,
  isQwenError,
  isTlsCertError,
  parseUpstreamRestError,
  redactSecrets,
} from './errors.js';
import {
  SseParser,
  parseQwenWorkFrame,
  type QwenWorkFrame,
} from './sse.js';
import {
  createGatewayTransport,
  isVpcEndpoint,
  readResponseText,
  resolveGatewayEndpoint,
  type GatewayTransport,
  type VpcTlsOptions,
} from './transport.js';

const REFRESH_PATH = '/api/v1/deviceToken/refresh';
const CATALOG_PATH = '/algo/api/v2/model/list?Encode=1';
const INFER_PATH =
  '/algo/api/v2/service/pro/sse/agent_chat_generation?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1';

const REST_ENDPOINTS = Object.freeze({
  accountContext:
    '/api/v1/adapter/user/account-context?include=user,plan,quota,page,data_sharing',
  premiumAccountContext: '/api/v1/adapter/user/account-context',
  userWallets: '/api/v1/adapter/user/wallets',
  quotaUsage: '/api/v2/quota/usage',
  userPlan: '/api/v2/user/plan',
});

/** Plan IDs treated as enterprise by the official QwenWork 2.0.2 client. */
const ENTERPRISE_PLAN_IDS: ReadonlySet<string> = new Set(['qwen-office-enterprise']);

export const DEFAULT_HEADER_TIMEOUT_MS = 180_000;
export const DEFAULT_FIRST_CONTENT_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export interface QwenWireMessage {
  readonly role: string;
  readonly content: string | Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }>;
  readonly tool_call_id?: string;
  readonly name?: string;
  readonly tool_calls?: Array<{
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
}

export interface OpenAiToolSpec {
  readonly type: 'function';
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

export interface InferBodyParams {
  readonly messages: readonly QwenWireMessage[];
  readonly modelKey: string;
  readonly sessionId: string;
  readonly requestId?: string;
  readonly isVl?: boolean;
  readonly isReasoning?: boolean;
  readonly tools?: readonly OpenAiToolSpec[];
  readonly maxInputTokens?: number;
  /**
   * Output token limit sent as `parameters.max_tokens`.
   * - Positive integer: forwarded verbatim to upstream.
   * - `null` or `0`: omit `parameters.max_tokens` so upstream applies its own default.
   * - `undefined`: defaults to `MAX_OUTPUT_TOKENS` (131,072).
   */
  readonly maxOutputTokens?: number | null;
  /**
   * Wire spelling of the thinking level forwarded as `parameters.reasoning_effort`.
   *
   * The gateway accepts the 7-value OpenAI-style enum (`QWEN_GATEWAY_REASONING_EFFORTS`)
   * and rejects any unknown string with an SSE 400 error frame. Invalid or absent
   * values are omitted so upstream applies each model's own default.
   */
  readonly reasoningEffort?: string;
  readonly sessionType?: string;
}

/**
 * Full wire vocabulary accepted by the QwenWork gateway for `parameters.reasoning_effort`.
 *
 * Verified live across OpenAI-pool and Claude-pool models: all 7 values are accepted
 * with HTTP 200, whereas strings outside this set (such as `off` or `auto`) trigger
 * an upstream 400 error frame.
 */
export const QWEN_GATEWAY_REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type QwenGatewayReasoningEffort = (typeof QWEN_GATEWAY_REASONING_EFFORTS)[number];

/**
 * Ordered selectable thinking levels advertised to DSH (least to greatest).
 *
 * `none` / `off` is intentionally omitted: catalog `thinking_config` is currently
 * `null` across all models, and while `flash` / `qwen3.8-flash` / `qwen4-max` disable
 * thinking under `none`, models like `deepseek-flash` and `glm-5.3-flash` still emit
 * `reasoning_content`. Advertising `off` globally would therefore be a false promise.
 */
export const QWEN_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const;

export type QwenReasoningEffort = (typeof QWEN_REASONING_EFFORTS)[number];

const VALID_GATEWAY_REASONING_EFFORTS: ReadonlySet<string> = new Set(QWEN_GATEWAY_REASONING_EFFORTS);

/**
 * Validate and normalize a thinking level against the gateway's wire vocabulary.
 *
 * Preserves valid gateway values verbatim (trimmed and lowercased) without silent
 * remapping, and returns `undefined` for empty or unsupported values so the caller
 * omits `parameters.reasoning_effort` instead of triggering an upstream 400 error.
 */
export function normalizeReasoningEffort(
  level: string | undefined,
): QwenGatewayReasoningEffort | undefined {
  if (typeof level !== 'string') return undefined;
  const normalized = level.trim().toLowerCase();
  return VALID_GATEWAY_REASONING_EFFORTS.has(normalized)
    ? (normalized as QwenGatewayReasoningEffort)
    : undefined;
}

export function buildInferBody(params: InferBodyParams): string {
  const requestId = params.requestId ?? crypto.randomUUID();
  const maxInput = params.maxInputTokens ?? MAX_INPUT_TOKENS;
  const maxOutput =
    params.maxOutputTokens === null
      ? undefined
      : params.maxOutputTokens === undefined
        ? MAX_OUTPUT_TOKENS
        : params.maxOutputTokens > 0
          ? Math.floor(params.maxOutputTokens)
          : undefined;
  const isVl = params.isVl === true;
  const isReasoning = params.isReasoning !== false;
  const lastUserText = extractLastUserText(params.messages);

  const reasoningEffort = normalizeReasoningEffort(params.reasoningEffort);
  const parameters: Record<string, unknown> = {
    enable_thinking: isReasoning,
    context_length: maxInput,
    ...(maxOutput !== undefined ? { max_tokens: maxOutput } : {}),
    // Same slot and spelling as the official client. Level only matters while
    // thinking is on, so a disabled call never carries one.
    ...(isReasoning && reasoningEffort !== undefined ? { reasoning_effort: reasoningEffort } : {}),
  };

  const body = {
    request_id: requestId,
    request_set_id: requestId,
    chat_record_id: requestId,
    session_id: params.sessionId,
    stream: true,
    chat_task: 'FREE_INPUT',
    chat_context: {
      text: lastUserText,
      features: [],
      extra: {
        context: [],
        modelConfig: {
          key: params.modelKey,
          source: 'system',
          is_reasoning: isReasoning,
        },
        originalContent: lastUserText,
      },
      chatPrompt: '',
      imageUrls: null,
    },
    is_reply: true,
    is_retry: false,
    source: 1,
    version: '3',
    agent_id: 'agent_common',
    task_id: 'common',
    session_type: params.sessionType ?? process.env.QODERCN_SESSION_TYPE ?? 'qoder_work',
    aliyun_user_type: '',
    model_config: {
      key: params.modelKey,
      display_name: params.modelKey,
      model: '',
      format: 'openai',
      is_vl: isVl,
      is_reasoning: isReasoning,
      api_key: '',
      url: '',
      source: 'system',
      max_input_tokens: maxInput,
    },
    system: [],
    messages: params.messages,
    tools: params.tools ? [...params.tools] : [],
    parameters,
    business: {
      product: 'qoder_work',
      type: 'agent',
      stage: 'init',
    },
  };

  return JSON.stringify(body);
}

export interface AccountOverview {
  readonly degraded: boolean;
  /** Non-fatal diagnostic when account metadata succeeded but quota enrichment degraded. */
  readonly warning?: StatusErrorPayload;
  readonly user: {
    readonly id: string | null;
    readonly name: string | null;
    readonly username: string | null;
    readonly email: string | null;
  } | null;
  readonly plan: {
    readonly pid: string | null;
    readonly name: string | null;
    readonly isPersonalVersion: boolean | null;
    readonly nextDueDate: string | null;
  } | null;
  readonly quota: {
    readonly remaining: number | null;
    readonly total: number | null;
    readonly used: number | null;
    readonly usedPercentage: number | null;
    readonly unit: string;
  };
}

export interface StreamChatOptions {
  readonly bodyJson: string;
  readonly modelKey: string;
  readonly signal?: AbortSignal;
  readonly headerTimeoutMs?: number;
  readonly firstContentTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
  readonly attributionHeaders?: Readonly<Record<string, string>>;
  readonly onHeaders?: (info: {
    readonly status: number;
    readonly requestId?: string;
    readonly contentType: string | null;
  }) => void;
}

export interface StreamChatResult {
  readonly response: Response;
  readonly requestId?: string;
  readonly frames: AsyncIterable<QwenWorkFrame>;
}

export interface GatewayClientOptions {
  readonly siteId: SiteId;
  readonly store: CredentialStore;
  readonly getTlsOptions?: () => VpcTlsOptions;
  readonly fetchImpl?: typeof fetch;
  readonly cosyVersionOverride?: () => string | undefined;
  readonly requestTimeoutMs?: number;
}

export class GatewayClient {
  readonly siteId: SiteId;
  private readonly store: CredentialStore;
  private readonly getTlsOptions: () => VpcTlsOptions;
  private readonly baseFetch: typeof fetch;
  private readonly cosyVersionOverride?: () => string | undefined;
  private readonly requestTimeoutMs?: number;

  private refreshInflight: Promise<StoredCredential> | null = null;
  private transportCache: { key: string; transport: GatewayTransport } | null = null;
  /**
   * Per-(endpoint, user) negative cache when legacy `/api/v2/*` compatibility
   * endpoints deterministically reject a new plan ID with
   * `details.reason === "unsupported_for_compatibility_mapping"`.
   */
  private readonly v2CompatUnsupported = new Map<string, QwenError>();

  constructor(options: GatewayClientOptions) {
    this.siteId = options.siteId;
    this.store = options.store;
    this.getTlsOptions = options.getTlsOptions ?? (() => ({}));
    this.baseFetch = options.fetchImpl ?? globalThis.fetch;
    this.cosyVersionOverride = options.cosyVersionOverride;
    this.requestTimeoutMs = options.requestTimeoutMs;
  }

  dispose(): void {
    this.transportCache?.transport.dispose();
    this.transportCache = null;
    this.v2CompatUnsupported.clear();
  }

  async hasCredential(): Promise<boolean> {
    try {
      const cred = await this.store.read(this.siteId);
      return cred !== undefined && cred.token !== '';
    } catch {
      return false;
    }
  }

  /**
   * Return a valid (non-expired) credential, refreshing with singleflight +
   * serialized store `update()` when near expiry.
   */
  async getValidCredential(opts: { forceRefresh?: boolean; now?: number } = {}): Promise<StoredCredential> {
    const current = await this.store.read(this.siteId);
    if (current === undefined) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${siteOf(this.siteId).label} 登录凭据。`,
      );
    }

    const now = opts.now ?? Date.now();
    const refreshSkewMs = computeRefreshSkewMs(current);
    if (!opts.forceRefresh && !isTokenExpired(current, refreshSkewMs, now)) {
      return current;
    }

    if (this.refreshInflight !== null) {
      return this.refreshInflight;
    }

    const run = this.refreshSerialized(now, opts.forceRefresh === true).catch((error) => {
      // If this was only a proactive early refresh (access token still has >60s left)
      // and the refresh failed due to a transient network/5xx error, fall back to the
      // still-valid access token instead of interrupting active requests.
      if (
        !opts.forceRefresh &&
        !isTokenExpired(current, 60_000, now) &&
        error instanceof QwenError &&
        error.code === QwenErrorCode.REFRESH_NETWORK
      ) {
        return current;
      }
      throw error;
    });
    this.refreshInflight = run;
    const clear = () => {
      if (this.refreshInflight === run) this.refreshInflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  async fetchAccountOverview(signal?: AbortSignal): Promise<AccountOverview> {
    const cred = await this.getValidCredential();
    const endpoint = resolveGatewayEndpoint(cred, this.siteId);
    const vpc = isVpcEndpoint(endpoint);
    const compatCacheKey = `${endpoint}|${cred.user.id ?? ''}`;

    let contextError: unknown;
    let parsedContext: AccountOverview | null = null;
    try {
      const payload = await this.restGet(endpoint, REST_ENDPOINTS.accountContext, cred.token, signal);
      parsedContext = extractAccountContext(payload);
    } catch (error) {
      contextError = error;
      // Official VPC / Premium IAM sessions use bare `/api/v1/adapter/user/account-context`
      // without `?include=...`; retry once on VPC gateways for non-auth failures.
      if (vpc && !isAuthQwenError(error)) {
        try {
          const payload = await this.restGet(
            endpoint,
            REST_ENDPOINTS.premiumAccountContext,
            cred.token,
            signal,
          );
          parsedContext = extractAccountContext(payload);
          if (parsedContext !== null) contextError = undefined;
        } catch (vpcError) {
          if (isAuthQwenError(vpcError)) throw vpcError;
          contextError = vpcError;
        }
      }
    }

    if (isAuthQwenError(contextError)) {
      throw contextError;
    }

    // Main path succeeded with complete quota.
    if (parsedContext !== null && parsedContext.quota.remaining !== null) {
      return parsedContext;
    }

    // Partial `account-context` (user/plan available, quota omitted):
    // preserve user/plan and enrich quota using the official role-specific endpoint.
    if (parsedContext !== null) {
      if (vpc) return parsedContext;

      if (parsedContext.plan?.isPersonalVersion === false) {
        const cachedCompat = this.v2CompatUnsupported.get(compatCacheKey);
        if (cachedCompat !== undefined) {
          return { ...parsedContext, degraded: true, warning: cachedCompat.toJSON() };
        }
        try {
          const usagePayload = await this.restGet(
            endpoint,
            REST_ENDPOINTS.quotaUsage,
            cred.token,
            signal,
          );
          const v2Quota = extractV2QuotaUsage(usagePayload);
          if (v2Quota !== null) {
            return {
              ...parsedContext,
              degraded: v2Quota.remaining === null,
              quota: mergeQuota(parsedContext.quota, v2Quota),
            };
          }
          return { ...parsedContext, degraded: true };
        } catch (error) {
          if (isAuthQwenError(error)) throw error;
          if (isUnsupportedCompatError(error)) {
            this.v2CompatUnsupported.set(compatCacheKey, error);
          }
          return { ...parsedContext, degraded: true, warning: toWarningPayload(error) };
        }
      }

      // Personal plans (including new plans like `qwen-office-basic`) never use
      // `/api/v2/quota/usage`; fall back to `/api/v1/adapter/user/wallets`.
      try {
        const walletsPayload = await this.restGet(
          endpoint,
          REST_ENDPOINTS.userWallets,
          cred.token,
          signal,
        );
        const walletsQuota = extractWalletsQuota(walletsPayload);
        if (walletsQuota !== null) {
          return {
            ...parsedContext,
            degraded: false,
            quota: mergeQuota(parsedContext.quota, walletsQuota),
          };
        }
        return { ...parsedContext, degraded: true };
      } catch (error) {
        if (isAuthQwenError(error)) throw error;
        return { ...parsedContext, degraded: true, warning: toWarningPayload(error) };
      }
    }

    // `account-context` itself failed or returned an invalid payload.
    // 1. Try `/api/v1/adapter/user/wallets` first on public gateways (works for new personal plans).
    let walletsError: unknown;
    if (!vpc) {
      try {
        const walletsPayload = await this.restGet(
          endpoint,
          REST_ENDPOINTS.userWallets,
          cred.token,
          signal,
        );
        const walletsQuota = extractWalletsQuota(walletsPayload);
        if (walletsQuota !== null) {
          return {
            degraded: true,
            user: fallbackUserFromCredential(cred),
            plan: null,
            quota: walletsQuota,
          };
        }
      } catch (error) {
        if (isAuthQwenError(error)) throw error;
        walletsError = error;
      }
    }

    // 2. Legacy `/api/v2/*` fallback for enterprise / older gateways, unless already
    //    known to reject this account's plan ID via `unsupported_for_compatibility_mapping`.
    const cachedCompat = this.v2CompatUnsupported.get(compatCacheKey);
    if (cachedCompat !== undefined) {
      throw buildAccountFallbackError(contextError, cachedCompat, walletsError);
    }

    const [usageRes, planRes] = await Promise.allSettled([
      this.restGet(endpoint, REST_ENDPOINTS.quotaUsage, cred.token, signal),
      this.restGet(endpoint, REST_ENDPOINTS.userPlan, cred.token, signal),
    ]);

    const usageErr = usageRes.status === 'rejected' ? usageRes.reason : undefined;
    const planErr = planRes.status === 'rejected' ? planRes.reason : undefined;
    if (isAuthQwenError(usageErr)) throw usageErr;
    if (isAuthQwenError(planErr)) throw planErr;

    const compatErr = isUnsupportedCompatError(usageErr)
      ? usageErr
      : isUnsupportedCompatError(planErr)
        ? planErr
        : undefined;
    if (compatErr !== undefined) {
      this.v2CompatUnsupported.set(compatCacheKey, compatErr);
    }

    const usagePayload = usageRes.status === 'fulfilled' ? usageRes.value : null;
    const planPayload = planRes.status === 'fulfilled' ? planRes.value : null;
    const parsedV2Quota = usagePayload !== null ? extractV2QuotaUsage(usagePayload) : null;
    const parsedV2Plan = planPayload !== null ? extractV2UserPlan(planPayload) : null;

    if (parsedV2Quota === null && parsedV2Plan === null) {
      throw buildAccountFallbackError(contextError, compatErr, usageErr ?? planErr ?? walletsError);
    }

    return {
      degraded: true,
      ...(compatErr !== undefined ? { warning: compatErr.toJSON() } : {}),
      user: fallbackUserFromCredential(cred),
      plan: parsedV2Plan,
      quota: parsedV2Quota ?? {
        remaining: null,
        total: null,
        used: null,
        usedPercentage: null,
        unit: 'credits',
      },
    };
  }

  async fetchModelCatalog(signal?: AbortSignal): Promise<ModelCatalogEntry[]> {
    const cred = await this.getValidCredential();
    const endpoint = resolveGatewayEndpoint(cred, this.siteId);
    const url = `${endpoint}${CATALOG_PATH}`;
    const cosyVersion = this.resolveCosyVersion();
    const { headers } = buildCosyHeaders({
      url,
      credential: cred,
      machineId: cred.loginDeviceId,
      cosyVersion,
      body: '',
      mode: 'json',
    });

    const ac = new AbortController();
    const timeoutMs = this.requestTimeoutMs ?? 20_000;
    const timer = setTimeout(
      () => ac.abort(new DOMException(`model list timeout after ${timeoutMs}ms`, 'TimeoutError')),
      timeoutMs,
    );
    const signals = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

    let response: Response;
    let text: string;
    try {
      response = await this.doFetch(endpoint, url, {
        method: 'GET',
        headers,
        signal: signals,
      });
      text = await readResponseText(response, { signal: signals });
    } catch (error) {
      if (error instanceof QwenError) throw error;
      throw new QwenError(
        QwenErrorCode.API_ERROR,
        `拉取模型目录失败（网络错误）：${redactSecrets(error)}`,
        { cause: error, retryable: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new QwenError(
        response.status === 401 || response.status === 403
          ? QwenErrorCode.API_UNAUTHORIZED
          : QwenErrorCode.API_ERROR,
        `model list HTTP ${response.status}${text ? `: ${redactSecrets(text, 200)}` : ''}`,
        { status: response.status, retryable: response.status >= 500 || response.status === 429 },
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch (error) {
      throw new QwenError(QwenErrorCode.API_ERROR, 'model list response is not valid JSON', { cause: error });
    }
    const parsed = parseCatalogPayload(payload);
    if (parsed.length === 0) {
      throw new QwenError(QwenErrorCode.API_ERROR, 'model list returned no usable models');
    }
    return parsed;
  }

  /**
   * Perform a signed streaming chat request and yield parsed QwenWork frames.
   * Handles distinct cancellable timeouts:
   * - header timeout (clears as soon as headers arrive — never kills long streams)
   * - first-content timeout (aborts silent 200 queues early)
   * - per-chunk idle timeout
   */
  async openChatStream(options: StreamChatOptions): Promise<StreamChatResult> {
    const cred = await this.getValidCredential();
    if (!cred.loginDeviceId) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        '凭据缺少 loginDeviceId，无法完成 COSY 签名。',
      );
    }

    const endpoint = resolveGatewayEndpoint(cred, this.siteId);
    const url = `${endpoint}${INFER_PATH}`;
    const wireBody = encodeBody(options.bodyJson);
    const { headers } = buildCosyHeaders({
      url,
      credential: cred,
      machineId: cred.loginDeviceId,
      cosyVersion: this.resolveCosyVersion(),
      body: wireBody,
      mode: 'chat',
      modelKey: options.modelKey,
      extraHeaders: options.attributionHeaders,
    });

    const headerTimeoutMs = options.headerTimeoutMs ?? DEFAULT_HEADER_TIMEOUT_MS;
    const firstContentTimeoutMs = options.firstContentTimeoutMs ?? DEFAULT_FIRST_CONTENT_TIMEOUT_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    const headerAbort = new AbortController();
    const streamAbort = new AbortController();
    const headerTimer = setTimeout(() => {
      headerAbort.abort(new DOMException('Upstream response header timeout', 'TimeoutError'));
    }, headerTimeoutMs);

    const requestSignals: AbortSignal[] = [headerAbort.signal, streamAbort.signal];
    if (options.signal) requestSignals.push(options.signal);

    let response: Response;
    try {
      response = await this.doFetch(endpoint, url, {
        method: 'POST',
        headers,
        body: wireBody,
        signal: AbortSignal.any(requestSignals),
      });
    } finally {
      clearTimeout(headerTimer);
    }

    const requestId = pickRequestId(response.headers);
    options.onHeaders?.({
      status: response.status,
      requestId,
      contentType: response.headers.get('content-type'),
    });

    const frames = iterateFrames(response, {
      streamAbort,
      callerSignal: options.signal,
      firstContentTimeoutMs,
      idleTimeoutMs,
    });

    return { response, requestId, frames };
  }

  private async refreshSerialized(now: number, force: boolean): Promise<StoredCredential> {
    const updated = await this.store.update(this.siteId, async (current) => {
      if (current === undefined) {
        throw new QwenError(
          QwenErrorCode.CREDENTIALS_MISSING,
          `未找到 ${siteOf(this.siteId).label} 登录凭据。`,
        );
      }
      // Another process or caller may have refreshed while we waited for the lock.
      if (!force && !isTokenExpired(current, computeRefreshSkewMs(current), now)) {
        return undefined;
      }
      if (!current.refreshToken) {
        throw new QwenError(
          QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH,
          '登录已过期且凭据中缺少 refresh token。',
        );
      }

      const endpoint = resolveGatewayEndpoint(current, this.siteId);
      const refreshed = await this.requestRefresh(endpoint, current.refreshToken, now);
      const rotatedRefresh =
        refreshed.refreshToken !== null && refreshed.refreshToken !== current.refreshToken;
      const nextRefreshExpiresAt =
        refreshed.refreshTokenExpiresAt !== null
          ? refreshed.refreshTokenExpiresAt
          : rotatedRefresh
            ? null
            : current.refreshTokenExpiresAt;
      return {
        ...current,
        token: refreshed.token,
        refreshToken: refreshed.refreshToken ?? current.refreshToken,
        // Never keep a stale/expired `current.expiresAt` when the refresh response
        // omitted an explicit expiry and the new token carries no JWT `exp`:
        // retaining an expired timestamp would re-rotate a single-use refresh token
        // on every subsequent request.
        expiresAt: refreshed.expiresAt,
        refreshTokenExpiresAt: nextRefreshExpiresAt,
      };
    });

    if (updated === undefined) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        `未找到 ${siteOf(this.siteId).label} 登录凭据。`,
      );
    }
    return updated;
  }

  private async requestRefresh(
    endpoint: string,
    refreshToken: string,
    now = Date.now(),
  ): Promise<ParsedRefreshResponse> {
    const ac = new AbortController();
    const timeoutMs = this.requestTimeoutMs ?? 15_000;
    const timer = setTimeout(
      () => ac.abort(new DOMException(`refresh timeout after ${timeoutMs}ms`, 'TimeoutError')),
      timeoutMs,
    );
    let response: Response;
    let text: string;
    try {
      response = await this.doFetch(endpoint, `${endpoint}${REFRESH_PATH}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ refresh_token: refreshToken }),
        signal: ac.signal,
      });
      text = await readResponseText(response, { signal: ac.signal, maxBytes: 256 * 1024 });
    } catch (error) {
      if (error instanceof QwenError) throw error;
      throw new QwenError(
        QwenErrorCode.REFRESH_NETWORK,
        `Token 续期网络失败：${redactSecrets(error)}`,
        { cause: error, retryable: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      const rejected = response.status === 400 || response.status === 401 || response.status === 403;
      throw new QwenError(
        rejected ? QwenErrorCode.REFRESH_REJECTED : QwenErrorCode.REFRESH_NETWORK,
        `Token 续期失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
        { status: response.status, retryable: !rejected },
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new QwenError(QwenErrorCode.REFRESH_REJECTED, 'Token 续期响应不是合法 JSON。', { cause: error });
    }
    return parseRefreshResponse(json, now);
  }

  private async restGet(
    endpoint: string,
    pathname: string,
    token: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const site = siteOf(this.siteId);
    const ac = new AbortController();
    const timeoutMs = this.requestTimeoutMs ?? 20_000;
    const timer = setTimeout(
      () => ac.abort(new DOMException(`REST ${pathname} timeout after ${timeoutMs}ms`, 'TimeoutError')),
      timeoutMs,
    );
    const signals = signal ? AbortSignal.any([signal, ac.signal]) : ac.signal;

    let response: Response;
    let text: string;
    try {
      response = await this.doFetch(endpoint, `${endpoint}${pathname}`, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${token}`,
          'user-agent': `qoderwork/${site.appVersion}`,
          'x-qwenwork-version': site.appVersion,
          'x-qwenwork-release-version': site.appReleaseVersion,
          'x-qwenwork-build': site.appBuild,
          'x-qwenwork-platform': process.platform,
          'x-qwenwork-arch': process.arch,
          'x-qwenwork-channel': 'stable',
          accept: 'application/json',
        },
        signal: signals,
      });
      text = await readResponseText(response, { signal: signals });
    } catch (error) {
      if (error instanceof QwenError) throw error;
      throw new QwenError(
        QwenErrorCode.API_ERROR,
        `请求 ${pathname} 失败（网络错误）：${redactSecrets(error)}`,
        { cause: error, retryable: true },
      );
    } finally {
      clearTimeout(timer);
    }

    if (response.status === 401 || response.status === 403) {
      throw new QwenError(
        QwenErrorCode.API_UNAUTHORIZED,
        `请求 ${pathname} 鉴权失败（HTTP ${response.status}）：${redactSecrets(text, 200)}`,
        { status: response.status, retryable: false },
      );
    }
    if (!response.ok) {
      const detail = parseUpstreamRestError(text);
      if (detail?.reason === UNSUPPORTED_COMPAT_MAPPING_REASON) {
        const planPart = detail.value ? ` ${detail.value}` : '';
        const codePart = detail.errorCode ? `，${detail.errorCode}` : '';
        throw new QwenError(
          QwenErrorCode.API_ERROR,
          `网关兼容接口 ${pathname} 暂不支持当前套餐${planPart}（${detail.reason}${codePart}）。`,
          {
            status: response.status,
            retryable: false,
            recovery:
              '这是网关旧兼容端点尚未收录该套餐 ID 导致的预期返回，并非登录失效或本地故障；常规额度以 /api/v1/adapter/user/account-context 为准。',
            upstreamDetail: detail,
          },
        );
      }
      const detailSummary = detail?.errorMessage
        ? detail.errorCode
          ? `${detail.errorCode}: ${detail.errorMessage}`
          : detail.errorMessage
        : text;
      throw new QwenError(
        QwenErrorCode.API_ERROR,
        `请求 ${pathname} 失败（HTTP ${response.status}）：${redactSecrets(detailSummary, 200)}`,
        {
          status: response.status,
          retryable: response.status >= 500 || response.status === 429,
          ...(detail !== null ? { upstreamDetail: detail } : {}),
        },
      );
    }

    try {
      return JSON.parse(text);
    } catch (error) {
      throw new QwenError(QwenErrorCode.API_ERROR, `响应 ${pathname} 不是合法 JSON。`, { cause: error });
    }
  }

  private async doFetch(endpoint: string, url: string, init: RequestInit): Promise<Response> {
    const tls = this.getTlsOptions();
    const cacheKey = `${endpoint}|${tls.caCertPath ?? ''}|${tls.insecureTls === true ? '1' : '0'}`;
    if (this.transportCache === null || this.transportCache.key !== cacheKey) {
      this.transportCache?.transport.dispose();
      this.transportCache = {
        key: cacheKey,
        transport: createGatewayTransport(endpoint, tls, this.baseFetch),
      };
    }

    try {
      return await this.transportCache.transport.fetch(url, init);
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
  }

  private resolveCosyVersion(): string {
    const override = this.cosyVersionOverride?.();
    if (typeof override === 'string' && override.trim() !== '') return override.trim();
    return siteOf(this.siteId).cosyVersion;
  }
}

async function* iterateFrames(
  response: Response,
  opts: {
    readonly streamAbort: AbortController;
    readonly callerSignal?: AbortSignal;
    readonly firstContentTimeoutMs: number;
    readonly idleTimeoutMs: number;
  },
): AsyncIterable<QwenWorkFrame> {
  if (!response.body) return;
  const parser = new SseParser();
  const reader = response.body.getReader();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOutReason: string | null = null;

  const arm = (ms: number, reason: string) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOutReason = reason;
      try {
        opts.streamAbort.abort(new DOMException(reason, 'TimeoutError'));
      } catch {
        /* already aborted */
      }
      void reader.cancel(reason).catch(() => undefined);
    }, ms);
  };

  // Keep the first-content deadline armed across keepalive-only comments and
  // empty/heartbeat `skip` frames until an effective content or error frame arrives.
  let sawEffectiveFrame = false;
  arm(opts.firstContentTimeoutMs, `first content timeout after ${opts.firstContentTimeoutMs}ms`);

  try {
    while (true) {
      if (opts.callerSignal?.aborted) break;
      const { value, done } = await reader.read();
      if (timedOutReason !== null) {
        throw new DOMException(timedOutReason, 'TimeoutError');
      }
      if (done) break;
      if (sawEffectiveFrame) {
        arm(opts.idleTimeoutMs, `stream idle timeout after ${opts.idleTimeoutMs}ms`);
      }
      for (const payload of parser.push(value)) {
        const frame = parseQwenWorkFrame(payload);
        if (!sawEffectiveFrame && isProgressFrame(frame)) {
          sawEffectiveFrame = true;
          arm(opts.idleTimeoutMs, `stream idle timeout after ${opts.idleTimeoutMs}ms`);
        }
        yield frame;
      }
    }

    if (!opts.callerSignal?.aborted && !parser.done) {
      for (const payload of parser.flush()) {
        yield parseQwenWorkFrame(payload);
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}

function isProgressFrame(frame: QwenWorkFrame): boolean {
  if (frame.kind === 'error') return true;
  if (frame.kind !== 'chunk') return false;
  return (
    frame.delta.content !== undefined ||
    frame.delta.reasoning !== undefined ||
    (frame.delta.toolCalls !== undefined && frame.delta.toolCalls.length > 0) ||
    frame.finishReason !== null ||
    frame.usage !== undefined
  );
}

// ── Parsers ──────────────────────────────────────────────────────────────────

const CATALOG_SCENES = ['qwork', 'app', 'chat'] as const;

export function parseCatalogPayload(payload: unknown): ModelCatalogEntry[] {
  if (!isRecord(payload)) return [];
  for (const scene of CATALOG_SCENES) {
    const list = payload[scene];
    if (!Array.isArray(list)) continue;
    const out: ModelCatalogEntry[] = [];
    const seen = new Set<string>();
    for (const item of list) {
      const entry = toCatalogEntry(item);
      if (entry === null || seen.has(entry.id)) continue;
      seen.add(entry.id);
      out.push(entry);
    }
    if (out.length > 0) return out;
  }
  return [];
}

function toCatalogEntry(item: unknown): ModelCatalogEntry | null {
  if (!isRecord(item)) return null;
  const id = typeof item.key === 'string' ? item.key.trim() : '';
  if (id === '' || item.enable === false) return null;

  const fromConfig = defaultContextConfigWindow(item.context_config);
  const fromField = positiveNumber(item.max_input_tokens);
  const contextWindow = fromConfig ?? fromField ?? MAX_INPUT_TOKENS;
  const upstreamMaxOutput =
    positiveNumber(item.max_output_tokens) ?? positiveNumber(item.max_tokens);

  const shortName = asString(item.display_name) ?? id;
  const description = asString(item.description) ?? undefined;
  const billingRate = nonNegativeNumber(item.price_factor) ?? 1;

  return {
    id,
    shortName,
    ...(description === undefined ? {} : { description }),
    billingRate,
    supportsImages: item.is_vl === true,
    isReasoning: item.is_reasoning !== false,
    contextWindow,
    ...(upstreamMaxOutput !== undefined ? { maxTokens: upstreamMaxOutput } : {}),
    ...(item.is_default === true ? { isDefault: true } : {}),
    ...(item.is_new === true ? { isNew: true } : {}),
  };
}

function defaultContextConfigWindow(config: unknown): number | undefined {
  if (!isRecord(config)) return undefined;
  let defaultTokens: number | undefined;
  let max: number | undefined;
  for (const value of Object.values(config)) {
    if (!isRecord(value)) continue;
    const tokens = positiveNumber(value.token_count);
    if (tokens === undefined) continue;
    if (value.is_default === true) {
      defaultTokens = tokens;
    }
    if (max === undefined || tokens > max) {
      max = tokens;
    }
  }
  return defaultTokens ?? max;
}

export function extractAccountContext(payload: unknown): AccountOverview | null {
  if (!isRecord(payload)) return null;
  const envelopeCode = asString(payload.code)?.toLowerCase();
  if (
    envelopeCode !== undefined &&
    envelopeCode !== 'ok' &&
    envelopeCode !== 'success' &&
    !isRecord(payload.data)
  ) {
    return null;
  }
  const root = isRecord(payload.data) ? payload.data : payload;
  const user = isRecord(root.user) ? root.user : {};
  const plan = isRecord(root.plan) ? root.plan : {};
  const quota = isRecord(root.quota) ? root.quota : {};
  const nestedQuota = isRecord(quota.user_quota)
    ? quota.user_quota
    : isRecord(quota.userQuota)
      ? quota.userQuota
      : null;

  const total = firstFiniteNumber(
    quota.total,
    quota.total_credits,
    quota.limit,
    nestedQuota?.total,
    nestedQuota?.total_credits,
    nestedQuota?.limit,
  );
  const directRemaining = firstFiniteNumber(
    quota.remaining,
    quota.remaining_credits,
    quota.left,
    nestedQuota?.remaining,
    nestedQuota?.remaining_credits,
    nestedQuota?.left,
  );
  const directUsed = firstFiniteNumber(
    quota.used,
    quota.used_credits,
    nestedQuota?.used,
    nestedQuota?.used_credits,
  );
  const remaining =
    directRemaining ??
    (total !== null && directUsed !== null ? Math.max(0, total - directUsed) : null);
  const used =
    directUsed ??
    (total !== null && remaining !== null ? Math.max(0, total - remaining) : null);
  const usedPercentage =
    normalizeUsagePercentage(
      firstFiniteNumber(
        quota.used_percentage,
        quota.total_usage_percentage,
        quota.totalUsagePercentage,
        nestedQuota?.percentage,
      ),
    ) ?? (total !== null && total > 0 && used !== null ? Math.round((used / total) * 100) : null);

  const userId = asString(user.id) ?? asString(user.uid) ?? asString(root.id) ?? asString(root.uid);
  const userName =
    asString(user.name) ??
    asString(user.nickname) ??
    asString(user.display_name) ??
    asString(root.name);
  const username = asString(user.username) ?? asString(user.account) ?? asString(root.username);
  const email = asString(user.email) ?? asString(root.email);

  const pid = asString(plan.pid) ?? asString(plan.plan_tier) ?? asString(plan.tier);
  const planName = asString(plan.name) ?? asString(plan.plan_tier_name) ?? asString(plan.tier_name);
  const isPersonalVersion = inferIsPersonalVersion(root, user, plan, quota, pid);
  const nextDueDate = normalizeDateIso(plan.next_deduct_date ?? plan.next_due_date ?? plan.nextDueDate);

  const hasAnySignal =
    userId !== null ||
    userName !== null ||
    username !== null ||
    email !== null ||
    pid !== null ||
    planName !== null ||
    remaining !== null ||
    total !== null ||
    used !== null ||
    usedPercentage !== null;
  if (!hasAnySignal) return null;

  return {
    degraded: false,
    user: {
      id: userId,
      name: userName,
      username,
      email,
    },
    plan: {
      pid,
      name: planName,
      isPersonalVersion,
      nextDueDate,
    },
    quota: {
      remaining,
      total,
      used,
      unit: asString(quota.unit) ?? asString(nestedQuota?.unit) ?? 'credits',
      usedPercentage,
    },
  };
}

/**
 * Parse `/api/v1/adapter/user/wallets` personal credit buckets
 * (`daily_credits`, `monthly_credits`, `longterm_credits`).
 */
export function extractWalletsQuota(payload: unknown): AccountOverview['quota'] | null {
  if (!isRecord(payload)) return null;
  const root = isRecord(payload.data) ? payload.data : payload;
  const buckets = ['daily_credits', 'monthly_credits', 'longterm_credits'] as const;
  let sum = 0;
  let found = 0;
  for (const key of buckets) {
    const bucket = root[key];
    if (!isRecord(bucket)) continue;
    const balance = firstFiniteNumber(bucket.total_balance, bucket.totalBalance);
    if (balance !== null && balance >= 0) {
      sum += balance;
      found += 1;
    }
  }
  if (found === 0) return null;
  return {
    remaining: Math.round(sum * 10_000) / 10_000,
    total: null,
    used: null,
    usedPercentage: null,
    unit: 'credits',
  };
}

/**
 * Parse `/api/v2/quota/usage` (official enterprise quota endpoint).
 * Supports both nested `user_quota` (`{ total, used, remaining, percentage, unit }`)
 * and legacy flat `total_usage_percentage` payloads.
 */
export function extractV2QuotaUsage(payload: unknown): AccountOverview['quota'] | null {
  if (!isRecord(payload)) return null;
  const root = isRecord(payload.data) ? payload.data : payload;
  const userQuota = isRecord(root.user_quota)
    ? root.user_quota
    : isRecord(root.userQuota)
      ? root.userQuota
      : null;

  const total = firstFiniteNumber(userQuota?.total, root.total, root.total_credits);
  const directUsed = firstFiniteNumber(userQuota?.used, root.used, root.used_credits);
  const directRemaining = firstFiniteNumber(
    userQuota?.remaining,
    root.remaining,
    root.remaining_credits,
  );
  const remaining =
    directRemaining ??
    (total !== null && directUsed !== null ? Math.max(0, total - directUsed) : null);
  const used =
    directUsed ??
    (total !== null && remaining !== null ? Math.max(0, total - remaining) : null);
  const usedPercentage =
    normalizeUsagePercentage(
      firstFiniteNumber(
        root.total_usage_percentage,
        root.totalUsagePercentage,
        userQuota?.percentage,
      ),
    ) ?? (total !== null && total > 0 && used !== null ? Math.round((used / total) * 100) : null);

  if (remaining === null && total === null && used === null && usedPercentage === null) {
    return null;
  }

  return {
    remaining,
    total,
    used,
    usedPercentage,
    unit: asString(userQuota?.unit) ?? asString(root.unit) ?? 'credits',
  };
}

function extractV2UserPlan(payload: unknown): AccountOverview['plan'] {
  if (!isRecord(payload)) return null;
  const root = isRecord(payload.data) ? payload.data : payload;
  const pid = asString(root.plan_tier) ?? asString(root.pid);
  const name = asString(root.plan_tier_name) ?? asString(root.name);
  const isPersonalVersion =
    typeof root.is_personal_version === 'boolean'
      ? root.is_personal_version
      : typeof root.isPersonalVersion === 'boolean'
        ? root.isPersonalVersion
        : null;
  const nextDueDate = normalizeDateIso(root.next_due_date ?? root.nextDueDate);
  if (pid === null && name === null && isPersonalVersion === null && nextDueDate === null) {
    return null;
  }
  return { pid, name, isPersonalVersion, nextDueDate };
}

function inferIsPersonalVersion(
  root: Record<string, unknown>,
  user: Record<string, unknown>,
  plan: Record<string, unknown>,
  quota: Record<string, unknown>,
  pid: string | null,
): boolean | null {
  if (typeof plan.is_personal_version === 'boolean') return plan.is_personal_version;
  if (typeof plan.isPersonalVersion === 'boolean') return plan.isPersonalVersion;

  const isBiz =
    typeof user.is_biz === 'boolean'
      ? user.is_biz
      : typeof user.isBiz === 'boolean'
        ? user.isBiz
        : typeof root.is_biz === 'boolean'
          ? root.is_biz
          : typeof root.isBiz === 'boolean'
            ? root.isBiz
            : null;
  if (isBiz !== null) return !isBiz;

  const userType = (
    asString(plan.user_type) ??
    asString(plan.userType) ??
    asString(quota.user_type) ??
    asString(quota.userType)
  )?.toLowerCase();
  if (userType === 'personal') return true;
  if (userType === 'enterprise') return false;

  const org = isRecord(root.organization)
    ? root.organization
    : isRecord(user.organization)
      ? user.organization
      : null;
  const orgType = (
    asString(user.org_type) ??
    asString(user.orgType) ??
    asString(root.org_type) ??
    asString(root.orgType) ??
    asString(org?.org_type) ??
    asString(org?.type)
  )?.toLowerCase();
  if (orgType === 'enterprise') return false;

  if (pid !== null) {
    return !ENTERPRISE_PLAN_IDS.has(pid);
  }
  return null;
}

function normalizeUsagePercentage(value: number | null): number | null {
  if (value === null) return null;
  const pct = value > 0 && value <= 1 ? value * 100 : value;
  return Math.round(pct * 100) / 100;
}

function mergeQuota(
  base: AccountOverview['quota'],
  extra: AccountOverview['quota'],
): AccountOverview['quota'] {
  return {
    remaining: base.remaining ?? extra.remaining,
    total: base.total ?? extra.total,
    used: base.used ?? extra.used,
    usedPercentage: base.usedPercentage ?? extra.usedPercentage,
    unit: base.unit || extra.unit || 'credits',
  };
}

function fallbackUserFromCredential(cred: StoredCredential): AccountOverview['user'] {
  const { id, name, username, email } = cred.user;
  if (id === null && name === null && username === null && email === null) return null;
  return { id, name, username, email };
}

function isUnsupportedCompatError(error: unknown): error is QwenError {
  return (
    isQwenError(error) &&
    error.upstreamDetail?.reason === UNSUPPORTED_COMPAT_MAPPING_REASON
  );
}

function toWarningPayload(error: unknown): StatusErrorPayload {
  return isQwenError(error)
    ? error.toJSON()
    : { code: QwenErrorCode.API_ERROR, message: redactSecrets(error, 300), retryable: true };
}

function buildAccountFallbackError(
  contextError: unknown,
  compatError: QwenError | undefined,
  fallbackError: unknown,
): Error {
  if (compatError !== undefined) {
    if (contextError === undefined) return compatError;
    const primaryMsg = redactSecrets(contextError, 240);
    const retryable = isQwenError(contextError) ? contextError.retryable : true;
    return new QwenError(
      QwenErrorCode.API_ERROR,
      `主接口查询失败（${primaryMsg}）；${compatError.message}`,
      {
        cause: contextError,
        status: compatError.status ?? (isQwenError(contextError) ? contextError.status : undefined),
        retryable,
        recovery: compatError.recovery,
        upstreamDetail: compatError.upstreamDetail,
      },
    );
  }
  if (contextError instanceof Error) return contextError;
  if (fallbackError instanceof Error) return fallbackError;
  return new QwenError(QwenErrorCode.API_ERROR, '账号信息查询失败。', { retryable: true });
}

function extractLastUserText(messages: readonly QwenWireMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter((p): p is { type: 'text'; text: string } => p.type === 'text')
        .map((p) => p.text)
        .join('');
    }
  }
  return '';
}

function pickRequestId(headers: Headers): string | undefined {
  for (const name of ['x-request-id', 'x-acs-request-id', 'request-id', 'x-trace-id']) {
    const v = headers.get(name);
    if (v !== null && v.trim() !== '') return v.trim();
  }
  return undefined;
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function firstFiniteNumber(...values: unknown[]): number | null {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export interface ParsedRefreshResponse {
  readonly token: string;
  readonly refreshToken: string | null;
  readonly expiresAt: string | null;
  readonly refreshTokenExpiresAt: string | null;
}

/**
 * Parse a `/api/v1/deviceToken/refresh` JSON payload across all observed shapes:
 * - Optional `{ data: { ... } }` envelope
 * - Access token field aliases: `device_token`, `deviceToken`, `token`, `access_token`, `accessToken`
 * - Refresh token field aliases: `refresh_token`, `refreshToken`
 * - Access token expiry via `expires_at`/`expiresAt`, relative `expires_in`/`expiresIn` seconds,
 *   or fallback to the returned JWT's `exp` claim (ignoring past/zero timestamps)
 * - Optional refresh token expiry via `refresh_token_expires_at`/`in` (snake or camelCase)
 */
export function parseRefreshResponse(json: unknown, now = Date.now()): ParsedRefreshResponse {
  const root = isRecord(json) ? json : {};
  const inner = isRecord(root.data) ? root.data : null;

  const pickString = (...keys: string[]): string | null => {
    for (const src of inner ? [inner, root] : [root]) {
      for (const k of keys) {
        const v = asString(src[k]);
        if (v !== null) return v;
      }
    }
    return null;
  };

  const pickRaw = (...keys: string[]): unknown => {
    for (const src of inner ? [inner, root] : [root]) {
      for (const k of keys) {
        if (src[k] !== undefined && src[k] !== null) return src[k];
      }
    }
    return undefined;
  };

  const token = pickString('device_token', 'deviceToken', 'token', 'access_token', 'accessToken');
  if (token === null) {
    throw new QwenError(QwenErrorCode.REFRESH_REJECTED, 'Token 续期响应未包含有效访问令牌。');
  }

  const refreshToken = pickString('refresh_token', 'refreshToken');

  const explicitExpiresAt = normalizeDateIso(pickRaw('expires_at', 'expiresAt'));
  const expiresInSec = parsePositiveSeconds(pickRaw('expires_in', 'expiresIn'));
  const relativeExpiresAt =
    expiresInSec !== null ? new Date(now + expiresInSec * 1000).toISOString() : null;
  const jwtClaims = decodeJwtPayload(token);
  const jwtExpiresAt = normalizeDateIso(jwtClaims?.exp);

  const expiresAt =
    futureIsoOrNull(explicitExpiresAt, now) ??
    futureIsoOrNull(relativeExpiresAt, now) ??
    futureIsoOrNull(jwtExpiresAt, now);

  const explicitRefreshExpiresAt = normalizeDateIso(
    pickRaw('refresh_token_expires_at', 'refreshTokenExpiresAt'),
  );
  const refreshExpiresInSec = parsePositiveSeconds(
    pickRaw('refresh_token_expires_in', 'refreshTokenExpiresIn'),
  );
  const relativeRefreshExpiresAt =
    refreshExpiresInSec !== null ? new Date(now + refreshExpiresInSec * 1000).toISOString() : null;
  const refreshTokenExpiresAt =
    futureIsoOrNull(explicitRefreshExpiresAt, now) ??
    futureIsoOrNull(relativeRefreshExpiresAt, now);

  return { token, refreshToken, expiresAt, refreshTokenExpiresAt };
}

function futureIsoOrNull(iso: string | null, now: number): string | null {
  if (iso === null) return null;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts > now ? iso : null;
}

function parsePositiveSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) return num;
    }
  }
  return null;
}

function normalizeDateIso(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const d = new Date(value > 1e12 ? value : value * 1000);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '' || trimmed.startsWith('0001-01-01')) return null;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        const d = new Date(num > 1e12 ? num : num * 1000);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
      }
      return null;
    }
    const d = new Date(trimmed);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
