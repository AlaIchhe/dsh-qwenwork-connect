/**
 * Unified bounded HTTP text/JSON request helpers with consistent QwenError mapping.
 */

import {
  parseHttpFailure,
  parseRetryAfterHeader,
  QwenError,
  QwenErrorCode,
  type QwenErrorCodeValue,
  redactSecrets,
} from './errors.js';
import { pickResponseIdentity, readResponseText } from './http.js';
import { type RequestDeadline, withRequestTimeout } from './request-timeout.js';

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Keep the deadline active while reading the body, not just until headers arrive. */
export function requestText(
  options: RequestDeadline & { readonly maxBytes?: number },
  send: (signal: AbortSignal) => Promise<Response>,
): Promise<{ response: Response; text: string }> {
  return withRequestTimeout(options, async (signal) => {
    const response = await send(signal);
    const text = await readResponseText(response, { signal, maxBytes: options.maxBytes });
    return { response, text };
  });
}

export interface JsonRequestOptions {
  readonly label: string;
  readonly operation: string;
  readonly url: string;
  readonly init: Omit<RequestInit, 'signal'>;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /** Error code thrown when network/transport/timeout fails. Defaults to `API_ERROR`. */
  readonly networkErrorCode?: QwenErrorCodeValue;
  /** Error code thrown on HTTP 401/403 (when `clientErrorCode` is unset). Defaults to `API_UNAUTHORIZED`. */
  readonly unauthorizedCode?: QwenErrorCodeValue;
  /** Optional override for HTTP 4xx status codes (e.g. `PAT_INVALID`, `REFRESH_REJECTED`). */
  readonly clientErrorCode?: QwenErrorCodeValue;
  /** Specific HTTP 4xx statuses routed to `clientErrorCode`; defaults to all 400..499. */
  readonly clientErrorStatuses?: readonly number[];
  /** Error code thrown for non-OK responses not matched above. Defaults to `API_ERROR`. */
  readonly httpErrorCode?: QwenErrorCodeValue;
  /** Error code thrown when response body is invalid JSON. Defaults to `SCHEMA_INVALID`. */
  readonly schemaErrorCode?: QwenErrorCodeValue;
}

export async function requestJson(
  options: JsonRequestOptions,
): Promise<{ readonly response: Response; readonly data: unknown }> {
  const {
    label,
    operation,
    url,
    init,
    fetchImpl,
    timeoutMs = 15_000,
    maxBytes,
    signal,
    networkErrorCode = QwenErrorCode.API_ERROR,
    unauthorizedCode = QwenErrorCode.API_UNAUTHORIZED,
    clientErrorCode,
    clientErrorStatuses,
    httpErrorCode = QwenErrorCode.API_ERROR,
    schemaErrorCode = QwenErrorCode.SCHEMA_INVALID,
  } = options;

  let response: Response;
  let text: string;
  try {
    ({ response, text } = await withRequestTimeout(
      { label, timeoutMs, signal },
      async (reqSignal) => {
        const response = await (fetchImpl ?? globalThis.fetch)(url, { ...init, signal: reqSignal });
        // Non-2xx bodies are diagnostic only. A reset or truncated body must not
        // discard the HTTP status, Retry-After, or upstream correlation headers.
        const text = await readResponseText(response, { signal: reqSignal, maxBytes }).catch(
          (error) => {
            if (response.ok || signal?.aborted) throw error;
            return '';
          },
        );
        return { response, text };
      },
    ));
  } catch (error) {
    if (error instanceof QwenError) throw error;
    throw new QwenError(networkErrorCode, `${operation}失败（网络错误）：${redactSecrets(error)}`, {
      cause: error,
      retryable: true,
    });
  }

  if (!response.ok) {
    const status = response.status;
    const { kind, message: snippet } = parseHttpFailure(text, status);
    const retryAfterMs = parseRetryAfterHeader(response.headers.get('retry-after'));
    const { requestId, traceId } = pickResponseIdentity(response.headers);
    const meta = {
      status,
      kind,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(requestId !== undefined ? { requestId } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
    };
    if (clientErrorCode !== undefined) {
      const matched =
        clientErrorStatuses !== undefined
          ? clientErrorStatuses.includes(status)
          : status >= 400 && status < 500;
      if (matched) {
        throw new QwenError(clientErrorCode, `${operation}失败（HTTP ${status}）：${snippet}`, {
          ...meta,
          retryable: false,
        });
      }
    } else if (status === 401 || status === 403) {
      throw new QwenError(unauthorizedCode, `${operation}鉴权失败（HTTP ${status}）：${snippet}`, {
        ...meta,
        retryable: false,
      });
    }

    throw new QwenError(httpErrorCode, `${operation}失败（HTTP ${status}）：${snippet}`, {
      ...meta,
      retryable: status >= 500 || (status === 429 && kind === 'rate-limit'),
    });
  }

  try {
    return { response, data: JSON.parse(text) as unknown };
  } catch (error) {
    throw new QwenError(schemaErrorCode, `${operation}响应不是合法 JSON。`, { cause: error });
  }
}
