/**
 * Bounded Web Fetch response reading, timestamp/expiry helpers, and adapter envelope unwrapping.
 */

import { QwenError, QwenErrorCode, redactSecrets } from './errors.js';
import { withRequestTimeout } from './request-timeout.js';

export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export interface ReadResponseTextOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

export async function readResponseText(
  response: Response,
  options: ReadResponseTextOptions = {},
): Promise<string> {
  const { body } = response;
  if (!body) return '';
  const { signal, timeoutMs } = options;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    return withRequestTimeout({ label: 'response body', signal, timeoutMs }, (deadline) =>
      readBody(body, maxBytes, deadline),
    );
  }
  return readBody(body, maxBytes, signal);
}

async function readBody(
  body: ReadableStream<Uint8Array>,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let out = '';

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      // cancel() resolves a pending read with done=true, not a rejection.
      signal?.throwIfAborted();
      if (done) break;
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          const error = new QwenError(
            QwenErrorCode.API_ERROR,
            `响应体超过 ${maxBytes} 字节上限，已中止读取。`,
          );
          void reader.cancel(error).catch(() => undefined);
          throw error;
        }
        out += decoder.decode(value, { stream: true });
      }
    }
    out += decoder.decode();
    return out;
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

export function asFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function parsePositiveSeconds(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return null;
}

export function numericTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isFinite(num) && num > 0) {
        return num > 1e12 ? num : num * 1000;
      }
    }
  }
  return null;
}

export function normalizeTimestampIso(value: unknown): string | null {
  const ms = numericTimestampMs(value);
  if (ms !== null) return new Date(ms).toISOString();
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return null;
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return null;
}

export function futureIsoOrNull(iso: string | null, now = Date.now()): string | null {
  if (iso === null) return null;
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts > now ? iso : null;
}

export interface TokenExpiries {
  readonly expiresAt: string | null;
  readonly refreshTokenExpiresAt: string | null;
}

/**
 * Resolve access-token and refresh-token ISO expiry timestamps from snake/camel
 * gateway payloads plus optional JWT `exp` claim fallback.
 */
export function resolveTokenExpiries(
  sources: readonly Record<string, unknown>[],
  jwtExp: unknown,
  now = Date.now(),
): TokenExpiries {
  const pick = (...keys: string[]): unknown => {
    for (const src of sources) {
      for (const key of keys) {
        if (src[key] !== undefined && src[key] !== null) return src[key];
      }
    }
    return undefined;
  };

  const explicitExpiresAt = normalizeTimestampIso(pick('expires_at', 'expiresAt'));
  const expiresInSec = parsePositiveSeconds(pick('expires_in', 'expiresIn'));
  const relativeExpiresAt =
    expiresInSec !== null ? new Date(now + expiresInSec * 1000).toISOString() : null;
  const jwtExpiresAt = normalizeTimestampIso(jwtExp);

  const expiresAt =
    futureIsoOrNull(explicitExpiresAt, now) ??
    futureIsoOrNull(relativeExpiresAt, now) ??
    futureIsoOrNull(jwtExpiresAt, now);

  const explicitRefreshAt = normalizeTimestampIso(
    pick('refresh_token_expires_at', 'refreshTokenExpiresAt'),
  );
  const refreshInSec = parsePositiveSeconds(
    pick('refresh_token_expires_in', 'refreshTokenExpiresIn'),
  );
  const relativeRefreshAt =
    refreshInSec !== null ? new Date(now + refreshInSec * 1000).toISOString() : null;

  const refreshTokenExpiresAt =
    futureIsoOrNull(explicitRefreshAt, now) ?? futureIsoOrNull(relativeRefreshAt, now);

  return { expiresAt, refreshTokenExpiresAt };
}

/**
 * Unwrap standard QwenWork `/api/v1/adapter/*` `{ code: "ok", data: { ... } }` envelope.
 */
export function unwrapAdapterData(payload: unknown, operation: string): Record<string, unknown> {
  if (!isRecord(payload)) {
    throw new QwenError(QwenErrorCode.API_ERROR, `${operation}: 响应不是 JSON 对象。`);
  }
  if (typeof payload.code === 'string' && payload.code !== 'ok') {
    const msg = asNonEmptyString(payload.message) ?? payload.code;
    throw new QwenError(
      QwenErrorCode.API_ERROR,
      `${operation} 返回错误状态 ${payload.code}: ${redactSecrets(msg, 200)}`,
    );
  }
  if (isRecord(payload.data)) {
    return payload.data;
  }
  return payload;
}

export interface UpstreamResponseIdentity {
  readonly requestId?: string;
  readonly traceId?: string;
}

const REQUEST_ID_HEADERS = [
  'x-request-id',
  'x-qoder-request-id',
  'request-id',
  'x-dashscope-request-id',
] as const;

const TRACE_ID_HEADERS = ['x-mm-trace-id', 'x-trace-id', 'eagleeye-traceid'] as const;

function firstHeader(headers: Headers, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null && value.trim() !== '') return value.trim();
  }
  return undefined;
}

export function pickResponseIdentity(headers: Headers): UpstreamResponseIdentity {
  const requestId = firstHeader(headers, REQUEST_ID_HEADERS);
  const traceId = firstHeader(headers, TRACE_ID_HEADERS);
  return {
    ...(requestId !== undefined ? { requestId } : {}),
    ...(traceId !== undefined ? { traceId } : {}),
  };
}

export function pickRequestId(headers: Headers): string | undefined {
  const identity = pickResponseIdentity(headers);
  return identity.requestId ?? identity.traceId;
}
