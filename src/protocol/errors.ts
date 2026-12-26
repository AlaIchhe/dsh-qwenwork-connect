/**
 * QwenWork error taxonomy, secret redaction, and upstream failure classification.
 * Only the LLM mapping at the boundary uses DSH failure codes.
 */

import type { StatusErrorPayload } from '../shared/contracts.js';

/** Canonical DSH built-in `LlmError` failure codes emitted by this plugin. */
export type DshFailureCode =
  | 'AUTH'
  | 'QUOTA'
  | 'RATE_LIMIT'
  | 'SERVER'
  | 'CONTEXT_WINDOW_EXCEEDED'
  | 'INVALID_REQUEST'
  | 'CONTENT_REFUSED'
  | 'STREAM_CLOSED';

export const QwenErrorCode = Object.freeze({
  CREDENTIALS_MISSING: 'CREDENTIALS_MISSING',
  TOKEN_EXPIRED_NO_REFRESH: 'TOKEN_EXPIRED_NO_REFRESH',
  REFRESH_REJECTED: 'REFRESH_REJECTED',
  REFRESH_NETWORK: 'REFRESH_NETWORK',
  MAAS_MINT_FAILED: 'MAAS_MINT_FAILED',
  MAAS_EXCHANGE_FAILED: 'MAAS_EXCHANGE_FAILED',
  PAT_INVALID: 'PAT_INVALID',
  API_UNAUTHORIZED: 'API_UNAUTHORIZED',
  API_ERROR: 'API_ERROR',
  CATALOG_SCHEMA_INVALID: 'CATALOG_SCHEMA_INVALID',
  SCHEMA_INVALID: 'SCHEMA_INVALID',
  TLS_CERTIFICATE: 'TLS_CERTIFICATE',
  SSE_OVERFLOW: 'SSE_OVERFLOW',
  LOGIN_TIMEOUT: 'LOGIN_TIMEOUT',
} as const);

export type QwenErrorCodeValue = (typeof QwenErrorCode)[keyof typeof QwenErrorCode];

/** Private transport metadata: never expand the public StatusErrorPayload with these fields. */
interface UpstreamMetadata {
  readonly status?: number;
  readonly kind?: UpstreamFailureKind;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly traceId?: string;
}

export interface QwenErrorOptions extends UpstreamMetadata {
  readonly cause?: unknown;
  readonly retryable?: boolean;
  readonly recovery?: string;
}

export class QwenError extends Error {
  readonly code: QwenErrorCodeValue;
  readonly status?: number;
  readonly kind?: UpstreamFailureKind;
  readonly retryAfterMs?: number;
  readonly requestId?: string;
  readonly traceId?: string;
  readonly retryable: boolean;
  readonly recovery: string;

  constructor(code: QwenErrorCodeValue, message: string, options: QwenErrorOptions = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'QwenError';
    this.code = code;
    this.status = options.status;
    this.kind = options.kind;
    this.retryAfterMs = options.retryAfterMs;
    this.requestId = options.requestId;
    this.traceId = options.traceId;
    this.retryable = options.retryable ?? false;
    this.recovery = options.recovery ?? defaultRecovery(code);
  }

  toJSON(): StatusErrorPayload {
    return {
      code: this.code,
      message: this.message,
      recovery: this.recovery,
      retryable: this.retryable,
    };
  }
}

function defaultRecovery(code: QwenErrorCodeValue): string {
  switch (code) {
    case QwenErrorCode.CREDENTIALS_MISSING:
      return '请在 DSH「设置 → 千问办公」中点击登录，或使用 PAT / CLI 登录。';
    case QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH:
    case QwenErrorCode.REFRESH_REJECTED:
    case QwenErrorCode.API_UNAUTHORIZED:
      return '登录态已失效，请重新登录。';
    case QwenErrorCode.REFRESH_NETWORK:
      return '请检查网络连接或代理设置后重试。';
    case QwenErrorCode.MAAS_MINT_FAILED:
      return '无法从 /api/desktop-sessions 签发 MaaS 会话令牌，请确认账号权限与网络连通性。';
    case QwenErrorCode.MAAS_EXCHANGE_FAILED:
      return 'MaaS 会话令牌续签失败，系统将在下次请求时重新签发。';
    case QwenErrorCode.PAT_INVALID:
      return 'Personal Access Token 无效或已过期，请重新生成后再试。';
    case QwenErrorCode.CATALOG_SCHEMA_INVALID:
      return '模型目录响应不符合 chat-modes-v2 契约，请检查网关版本或网络代理。';
    case QwenErrorCode.TLS_CERTIFICATE:
      return '请配置 vpc.caCertPath 指定企业根证书，或在受控内网显式开启 vpc.insecureTls。';
    case QwenErrorCode.SSE_OVERFLOW:
      return '上游单个 SSE 事件超过 8 MiB 上限，请减少单次图片体积或拆分请求。';
    case QwenErrorCode.LOGIN_TIMEOUT:
      return '浏览器授权已超时，请重新发起登录。';
    default:
      return '请稍后重试；若持续出现，请检查网络或重新登录。';
  }
}

export function isQwenError(error: unknown): error is QwenError {
  return error instanceof QwenError;
}

export function isAuthQwenError(error: unknown): boolean {
  if (!isQwenError(error)) return false;
  return (
    error.code === QwenErrorCode.CREDENTIALS_MISSING ||
    error.code === QwenErrorCode.TOKEN_EXPIRED_NO_REFRESH ||
    error.code === QwenErrorCode.REFRESH_REJECTED ||
    error.code === QwenErrorCode.API_UNAUTHORIZED
  );
}

const TLS_ERROR_CODES = new Set([
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

export function isTlsCertError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === 'object') {
      const rec = current as Record<string, unknown>;
      if (typeof rec.code === 'string' && TLS_ERROR_CODES.has(rec.code)) return true;
      current = rec.cause;
    } else {
      break;
    }
  }
  return false;
}

/**
 * Unwrap an Error's `.cause` chain (and AggregateError members) so wrappers like
 * undici's `TypeError: fetch failed` preserve their root cause in diagnostics.
 */
export function formatErrorChain(input: unknown, maxDepth = 6): string {
  if (typeof input === 'string') return input;
  if (!(input instanceof Error)) return String(input ?? '');

  const parts: string[] = [];
  let current: unknown = input;
  for (let depth = 0; depth < maxDepth && current !== undefined && current !== null; depth += 1) {
    if (current instanceof Error) {
      const label = current.message || current.name;
      if (label !== '' && parts[parts.length - 1] !== label) {
        parts.push(label);
      }
      if (current instanceof AggregateError && current.errors.length > 0) {
        const inner = current.errors
          .map((item) => formatErrorChain(item, maxDepth - depth - 1))
          .filter(Boolean);
        if (inner.length > 0) {
          parts.push(`[${inner.join('; ')}]`);
        }
        break;
      }
      current = current.cause;
    } else {
      const text = String(current);
      if (text !== '' && parts[parts.length - 1] !== text) {
        parts.push(text);
      }
      break;
    }
  }
  return parts.join(': ');
}

export function redactSecrets(input: unknown, maxLength?: number): string {
  const raw = formatErrorChain(input);
  let clean = raw
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<REDACTED>')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<REDACTED_JWT>')
    .replace(
      /("(?:access_token|refresh_token|device_token|personal_token|token|api_key|apiKey|authorization|x-api-key)"\s*:\s*")[^"]*"/gi,
      '$1<REDACTED>"',
    )
    .replace(
      /([?&](?:access_token|refresh_token|personal_token|token|verifier|nonce|api_key)=)[^&\s]+/gi,
      '$1<REDACTED>',
    )
    .replace(/\b(sk-[A-Za-z0-9_-]{12,})\b/g, '<REDACTED_KEY>');

  if (typeof maxLength === 'number' && maxLength > 0 && clean.length > maxLength) {
    clean = `${clean.slice(0, maxLength)}…`;
  }
  return clean;
}

export interface ParsedUpstreamFailure {
  readonly status?: number;
  readonly code?: string;
  readonly type?: string;
  readonly message: string;
  readonly retryAfterMs?: number;
}

export interface ClassifiedUpstreamFailure {
  readonly llmCode: DshFailureCode;
  readonly message: string;
  readonly status?: number;
  readonly retryAfterMs?: number;
}

export function parseRetryAfterHeader(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const ms = Math.ceil(Number(trimmed) * 1000);
    return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined;
  }
  // Date.parse also accepts invalid delta-seconds like "-2099" as a year.
  if (!/^[a-z]{3,9},?\s+.*\d{2}:\d{2}:\d{2}/i.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const deltaMs = dateMs - Date.now();
    return deltaMs > 0 ? deltaMs : undefined;
  }
  return undefined;
}

/** Internal only: inspect the complete envelope before producing a bounded, safe diagnostic. */
function decodeUpstreamError(text: string): ParsedUpstreamFailure {
  const trimmed = text.trim();
  if (trimmed === '') {
    return { message: '上游返回了空错误响应' };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const nested =
        typeof rec.error === 'object' && rec.error !== null && !Array.isArray(rec.error)
          ? (rec.error as Record<string, unknown>)
          : rec;
      const message =
        (typeof nested.message === 'string' && nested.message.trim()) ||
        (typeof rec.message === 'string' && rec.message.trim()) ||
        (typeof rec.error === 'string' && rec.error.trim()) ||
        trimmed;
      const code =
        typeof nested.code === 'string' && nested.code !== ''
          ? nested.code
          : typeof nested.status === 'string' && nested.status !== ''
            ? nested.status
            : typeof rec.code === 'string' && rec.code !== ''
              ? rec.code
              : undefined;
      const type =
        typeof nested.type === 'string' && nested.type !== ''
          ? nested.type
          : typeof rec.type === 'string' && rec.type !== ''
            ? rec.type
            : undefined;
      const status =
        typeof nested.code === 'number' && Number.isInteger(nested.code) && nested.code >= 400
          ? nested.code
          : undefined;
      return {
        ...(status !== undefined ? { status } : {}),
        ...(code !== undefined ? { code } : {}),
        ...(type !== undefined ? { type } : {}),
        message,
      };
    }
  } catch {
    /* plain text error body */
  }
  return { message: trimmed };
}

/** Parse a model or SSE error, which may carry its only status inside the envelope. */
export function parseUpstreamErrorText(text: string): ParsedUpstreamFailure {
  const failure = decodeUpstreamError(text);
  return { ...failure, message: redactSecrets(failure.message, 400) };
}

/** A JSON body's numeric code never overrides the HTTP status for request recovery. */
export function parseHttpFailure(text: string, status: number) {
  const failure = { ...decodeUpstreamError(text), status };
  return {
    kind: classifyUpstreamKind(failure),
    message: redactSecrets(failure.message, 200),
  };
}

const AUTH_PATTERN =
  /authentication_error|permission_error|unauthorized|invalid_api_key|unauthenticated|permission_denied/;
const RATE_LIMIT_PATTERN =
  /requests_per_minute|requests_per_second|tokens_per_minute|tokens_per_second|per_minute|per_second|\brpm\b|\brps\b|\btpm\b|rpm_limit_exceeded|tpm_limit_exceeded|concurrent_limit_exceeded|rate_limit|too_many_requests|速率|每分钟|频繁/;
const QUOTA_PATTERN =
  /insufficient_quota|insufficient[\s_-]+(?:balance|credits?)|balance[\s_-]+(?:is\s+)?insufficient|billing[\s_-]+error|monthly_limit_exceeded|please recharge|额度不足|余额不足|点数不足/;
const CONTENT_REFUSED_PATTERN =
  /content_filter|content_policy|prohibited_content|safety_violation|data_inspection_failed|inappropriate content/;
const OVERLOADED_PATTERN =
  /overloaded_error|overloaded|capacity|busy|unavailable|deadline_exceeded|服务繁忙/;
const CONTEXT_OVERFLOW_PATTERN =
  /context_length_exceeded|prompt is too long|maximum context length|too many tokens|input length.*exceed|request entity too large|payload too large/;

export type UpstreamFailureKind =
  | 'auth'
  | 'forbidden'
  | 'rate-limit'
  | 'quota'
  | 'server'
  | 'context-window-exceeded'
  | 'content-refused'
  | 'invalid-request'
  | 'stream-closed';

export function classifyUpstreamKind(
  failure: ParsedUpstreamFailure,
  opts: { readonly afterOutput?: boolean } = {},
): UpstreamFailureKind {
  const status = failure.status;
  if (status === 401) return 'auth';
  if (status === 403) return 'forbidden';
  if (status === 402) return 'quota';
  const combined = `${failure.type ?? ''} ${failure.code ?? ''} ${failure.message}`.toLowerCase();
  if (AUTH_PATTERN.test(combined)) return 'auth';

  // Check explicit rate-limit / throttling semantics before quota matching:
  // MaaS gateways may emit HTTP 429 (or SSE error events) with a generic
  // `quota_exceeded` / `insufficient_quota` code for per-minute/second/concurrency limits.
  if (RATE_LIMIT_PATTERN.test(combined)) return 'rate-limit';
  // Keep matching linear even on a long body containing thousands of "quota" tokens.
  const exhaustedAt = combined.lastIndexOf('exhaust');
  if (
    QUOTA_PATTERN.test(combined) ||
    (exhaustedAt > 0 && /credit|quota/.test(combined.slice(0, exhaustedAt)))
  ) {
    return 'quota';
  }
  if (status === 429 || /\bresource_exhausted\b/.test(combined)) return 'rate-limit';
  if (status === 529 || status === 503 || OVERLOADED_PATTERN.test(combined)) return 'server';
  if (status === 413 || CONTEXT_OVERFLOW_PATTERN.test(combined)) return 'context-window-exceeded';
  if (CONTENT_REFUSED_PATTERN.test(combined)) return 'content-refused';
  if (
    (status !== undefined && status >= 400 && status < 500) ||
    /\binvalid_argument\b/.test(combined)
  ) {
    return 'invalid-request';
  }
  return opts.afterOutput ? 'stream-closed' : 'server';
}

const LLM_CODE_BY_KIND: Record<UpstreamFailureKind, DshFailureCode> = {
  auth: 'AUTH',
  forbidden: 'AUTH',
  quota: 'QUOTA',
  'rate-limit': 'RATE_LIMIT',
  server: 'SERVER',
  'context-window-exceeded': 'CONTEXT_WINDOW_EXCEEDED',
  'invalid-request': 'INVALID_REQUEST',
  'content-refused': 'CONTENT_REFUSED',
  'stream-closed': 'STREAM_CLOSED',
};

export function classifyUpstreamFailure(
  failure: ParsedUpstreamFailure,
  opts: { readonly afterOutput?: boolean } = {},
): ClassifiedUpstreamFailure {
  const llmCode = LLM_CODE_BY_KIND[classifyUpstreamKind(failure, opts)];
  return {
    llmCode,
    message: failure.message,
    status: failure.status,
    ...(llmCode === 'RATE_LIMIT' || llmCode === 'SERVER' || llmCode === 'STREAM_CLOSED'
      ? { retryAfterMs: failure.retryAfterMs }
      : {}),
  };
}
