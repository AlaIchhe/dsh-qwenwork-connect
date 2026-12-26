/**
 * Account-scoped web search executor with FIFO scheduling, total budget enforcement,
 * 401 single-remint recovery, and bounded 429 rate-limit retries.
 */

import { isQwenError, QwenError, QwenErrorCode } from '../protocol/errors.js';
import type { MaasSessionCredential } from '../protocol/maas/session-broker.js';
import {
  runMaasWebSearch,
  type WebSearchResponse,
  type WebSearchTimeRange,
} from '../protocol/tools/web-search.js';
import { waitFor } from '../protocol/wait-for.js';
import type { ResolvedPluginConfig } from './config.js';
import { WEB_SEARCH_BUCKET } from './scheduling/policies.js';
import { type RequestScheduler, ScheduleError } from './scheduling/request-scheduler.js';
import type { SiteTransport } from './transport.js';

export const WEB_SEARCH_SINGLE_ATTEMPT_TIMEOUT_MS = 20_000;
const MAX_TOTAL_SEARCH_ATTEMPTS = 3;
const HEADERLESS_BACKOFF_INITIAL_MS = 2_000;
const HEADERLESS_BACKOFF_MAX_MS = 16_000;

export interface WebSearchOptions {
  readonly query: string;
  /** Absolute performance.now() deadline shared with account/credential lookup. */
  readonly deadline?: number;
  readonly maxResults?: number;
  readonly timeRange?: WebSearchTimeRange;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

export interface WebSearchExecutorOptions {
  readonly scheduler: RequestScheduler;
  readonly getConfig: () => ResolvedPluginConfig;
  readonly acquireSession: (params: {
    readonly sessionId?: string;
    readonly signal?: AbortSignal;
  }) => Promise<MaasSessionCredential>;
  readonly invalidateSession: (sessionId: string | undefined, credentialId: string) => void;
  readonly transport: SiteTransport;
  readonly getIdentitySignal: () => AbortSignal;
  readonly requestTimeoutMs?: number;
  readonly now?: () => number;
  readonly random?: () => number;
}

async function withBudgetSignal<T>(
  baseSignal: AbortSignal | undefined,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  baseSignal?.throwIfAborted();
  const controller = new AbortController();
  const onBaseAbort = () => controller.abort(baseSignal?.reason);
  baseSignal?.addEventListener('abort', onBaseAbort, { once: true });
  const timer = setTimeout(
    () => {
      controller.abort(
        new DOMException(`web-search budget exhausted after ${timeoutMs}ms`, 'TimeoutError'),
      );
    },
    Math.max(1, Math.ceil(timeoutMs)),
  );
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
    baseSignal?.removeEventListener('abort', onBaseAbort);
  }
}

/** Vault reads have no signal parameter. Bound the wait, not the shared store operation. */
export async function searchPreflight<T>(
  deadline: number,
  signal: AbortSignal | undefined,
  resolve: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  signal?.throwIfAborted();
  const remaining = deadline - performance.now();
  if (remaining <= 0) throw budgetExceededError(undefined, undefined, undefined);
  return withBudgetSignal(signal, remaining, async (stepSignal) => {
    try {
      const result = await waitFor(resolve(stepSignal), stepSignal);
      if (performance.now() >= deadline) throw budgetExceededError(undefined, undefined, undefined);
      return result;
    } catch (error) {
      signal?.throwIfAborted();
      if (stepSignal.aborted) throw budgetExceededError(undefined, undefined, error);
      throw error;
    }
  });
}

function formatWaitSeconds(ms: number): string {
  return `${Math.max(1, Math.ceil(ms / 1000))} 秒`;
}

function budgetExceededError(
  waitMs: number | undefined,
  lastRateLimit: QwenError | undefined,
  cause: unknown,
): QwenError {
  const retryAfterMs = waitMs ?? lastRateLimit?.retryAfterMs;
  if (retryAfterMs !== undefined && retryAfterMs > 0) {
    return new QwenError(
      QwenErrorCode.API_ERROR,
      `QwenWork Web Search 触发速率限制，需等待约 ${formatWaitSeconds(retryAfterMs)}，已超出本次搜索预算。`,
      {
        status: 429,
        kind: 'rate-limit',
        retryAfterMs,
        requestId: lastRateLimit?.requestId,
        traceId: lastRateLimit?.traceId,
        retryable: true,
        cause: lastRateLimit ?? cause,
      },
    );
  }
  return new QwenError(
    QwenErrorCode.API_ERROR,
    'QwenWork Web Search 等待超时，已超出本次搜索预算。',
    {
      retryable: true,
      cause: lastRateLimit ?? cause,
    },
  );
}

export class WebSearchExecutor {
  private readonly scheduler: RequestScheduler;
  private readonly getConfig: () => ResolvedPluginConfig;
  private readonly acquireSession: WebSearchExecutorOptions['acquireSession'];
  private readonly invalidateSession: WebSearchExecutorOptions['invalidateSession'];
  private readonly transport: SiteTransport;
  private readonly getIdentitySignal: () => AbortSignal;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly random: () => number;
  private headerlessRateLimitStreak = 0;

  constructor(options: WebSearchExecutorOptions) {
    this.scheduler = options.scheduler;
    this.getConfig = options.getConfig;
    this.acquireSession = options.acquireSession;
    this.invalidateSession = options.invalidateSession;
    this.transport = options.transport;
    this.getIdentitySignal = options.getIdentitySignal;
    this.requestTimeoutMs = options.requestTimeoutMs ?? WEB_SEARCH_SINGLE_ATTEMPT_TIMEOUT_MS;
    this.now = options.now ?? (() => performance.now());
    this.random = options.random ?? Math.random;
  }

  async execute(params: WebSearchOptions): Promise<WebSearchResponse> {
    params.signal?.throwIfAborted();
    const identitySignal = this.getIdentitySignal();
    if (identitySignal.aborted) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        '当前账号已注销或切换身份，搜索已取消。',
        { cause: identitySignal.reason },
      );
    }

    const baseSignal = params.signal
      ? AbortSignal.any([params.signal, identitySignal])
      : identitySignal;
    const deadline = Math.min(
      params.deadline ?? Infinity,
      this.now() + this.getConfig().webSearch.totalTimeoutMs,
    );

    let authRetried = false;
    let rateLimitRetries = 0;
    let totalAttempts = 0;
    let lastRateLimitError: QwenError | undefined;

    while (true) {
      this.throwIfCancelled(params.signal, identitySignal);

      let permit: Awaited<ReturnType<RequestScheduler['acquire']>>;
      try {
        permit = await this.scheduler.acquire(WEB_SEARCH_BUCKET, {
          signal: baseSignal,
          deadline,
          deferStart: true,
        });
      } catch (error) {
        this.throwIfCancelled(params.signal, identitySignal);
        if (error instanceof ScheduleError) {
          if (error.reason === 'queue-full') {
            throw new QwenError(
              QwenErrorCode.API_ERROR,
              'QwenWork Web Search 等待队列已满，请减少并发搜索数量后重试。',
              {
                status: 429,
                kind: 'rate-limit',
                retryAfterMs: error.retryAfterMs,
                retryable: true,
                cause: error,
              },
            );
          }
          throw budgetExceededError(error.retryAfterMs, lastRateLimitError, error);
        }
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw new QwenError(
            QwenErrorCode.CREDENTIALS_MISSING,
            '当前账号已注销或已卸载，搜索已取消。',
            { cause: error },
          );
        }
        throw error;
      }

      let retryAction: 'none' | 'auth' | 'rate-limit' = 'none';
      let searchPhase = false;
      let currentCredentialId: string | undefined;

      try {
        const sessionRemaining = Math.floor(deadline - this.now());
        if (sessionRemaining <= 0) {
          throw budgetExceededError(undefined, lastRateLimitError, undefined);
        }

        const { maas, fetchImpl } = await withBudgetSignal(
          baseSignal,
          sessionRemaining,
          async (stepSignal) => {
            const maas = await this.acquireSession({
              sessionId: params.sessionId,
              signal: stepSignal,
            });
            stepSignal.throwIfAborted();
            const fetchImpl = this.transport.prepareEndpoint
              ? await waitFor(this.transport.prepareEndpoint(maas.baseUrl), stepSignal)
              : this.transport.forEndpoint(maas.baseUrl);
            return { maas, fetchImpl };
          },
        );
        currentCredentialId = maas.credentialId;

        const sendRemaining = Math.floor(deadline - this.now());
        if (sendRemaining <= 0) {
          throw budgetExceededError(undefined, lastRateLimitError, undefined);
        }

        // Rejoin admission on a conflict, without spending an HTTP attempt or
        // holding capacity during cooldown. Reacquire T2 in case it was revoked.
        this.throwIfCancelled(params.signal, identitySignal);
        if (!permit.tryStart()) continue;
        searchPhase = true;
        totalAttempts += 1;
        const response = await withBudgetSignal(baseSignal, sendRemaining, (stepSignal) =>
          runMaasWebSearch({
            ...params,
            maasBaseUrl: maas.baseUrl,
            accessToken: maas.accessToken,
            sessionId: maas.sessionId,
            fetchImpl,
            timeoutMs: Math.min(this.requestTimeoutMs, sendRemaining),
            signal: stepSignal,
          }),
        );
        this.headerlessRateLimitStreak = 0;
        return response;
      } catch (error) {
        this.throwIfCancelled(params.signal, identitySignal);

        if (searchPhase && isQwenError(error)) {
          if (error.status === 401 && currentCredentialId !== undefined) {
            // Invalidate before releasing the slot, even if this caller cannot retry.
            this.invalidateSession(params.sessionId, currentCredentialId);
            if (!authRetried && totalAttempts < MAX_TOTAL_SEARCH_ATTEMPTS) {
              authRetried = true;
              retryAction = 'auth';
            }
          } else if (error.status === 429 && error.kind === 'rate-limit') {
            // Record shared cooldown BEFORE permit.release() runs in finally.
            if (error.retryAfterMs !== undefined && error.retryAfterMs > 0) {
              this.headerlessRateLimitStreak = 0;
              this.scheduler.recordRateLimit(WEB_SEARCH_BUCKET, error.retryAfterMs);
            } else {
              this.headerlessRateLimitStreak += 1;
              const fallbackMs = this.computeHeaderlessBackoffMs(this.headerlessRateLimitStreak);
              this.scheduler.recordRateLimit(WEB_SEARCH_BUCKET, undefined, fallbackMs);
            }
            lastRateLimitError = error;
            const maxRetries = this.getConfig().webSearch.maxRetries;
            if (rateLimitRetries < maxRetries && totalAttempts < MAX_TOTAL_SEARCH_ATTEMPTS) {
              rateLimitRetries += 1;
              retryAction = 'rate-limit';
            }
          }
        }

        if (retryAction === 'none') {
          throw error;
        }
      } finally {
        permit.release();
      }
    }
  }

  private throwIfCancelled(
    callerSignal: AbortSignal | undefined,
    identitySignal: AbortSignal,
  ): void {
    if (callerSignal?.aborted) {
      throw callerSignal.reason;
    }
    if (identitySignal.aborted) {
      throw new QwenError(
        QwenErrorCode.CREDENTIALS_MISSING,
        '当前账号已注销或切换身份，搜索已取消。',
        { cause: identitySignal.reason },
      );
    }
  }

  private computeHeaderlessBackoffMs(streak: number): number {
    const exp = Math.min(
      HEADERLESS_BACKOFF_MAX_MS,
      HEADERLESS_BACKOFF_INITIAL_MS * 2 ** Math.max(0, streak - 1),
    );
    const jitterFactor = 0.85 + this.random() * 0.3;
    return Math.max(1, Math.round(exp * jitterFactor));
  }
}
