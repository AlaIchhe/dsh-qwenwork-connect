/**
 * Per-site, per-target-bucket client request pacing & 429 cooldown tracker.
 *
 * Keeps concurrent bursts (e.g. session-title + first user prompt or rapid tool
 * loops) spaced according to configured per-target intervals, and freezes only
 * the rate-limited bucket for `Retry-After + cooldownBufferMs` on HTTP/SSE 429.
 */

import { LlmError } from '@deepseek-ai/dsh-llm';
import type { ResolvedPluginConfig } from '../runtime/config.js';
import type { SiteId } from '../shared/sites.js';

export type PacingConfig = ResolvedPluginConfig['pacing'];

interface BucketState {
  lastStartAt: number;
  blockedUntil: number;
}

const WAIT_SLICE_MS = 500;

function abortError(signal: AbortSignal | undefined): LlmError {
  return new LlmError('QwenWork request aborted', 'ABORTED', { cause: signal?.reason });
}

function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export class RequestPacer {
  private readonly buckets = new Map<string, BucketState>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  private resolveBucket(model: string, pacing: PacingConfig): string {
    return pacing.targetAliases[model] ?? (model || 'default');
  }

  private resolveIntervalMs(model: string, bucket: string, pacing: PacingConfig): number {
    const perTarget = pacing.targetIntervalsMs;
    if (typeof perTarget[bucket] === 'number') return perTarget[bucket];
    if (typeof perTarget[model] === 'number') return perTarget[model];
    return pacing.minIntervalMs;
  }

  private stateFor(siteId: SiteId, bucket: string): BucketState {
    const key = `${siteId}::${bucket}`;
    const existing = this.buckets.get(key);
    if (existing !== undefined) return existing;
    const created: BucketState = { lastStartAt: 0, blockedUntil: 0 };
    this.buckets.set(key, created);
    return created;
  }

  /**
   * Wait until the target bucket's minimum interval and any active 429 cooldown
   * have elapsed. Re-reads config each slice so `.volatile()` edits apply live.
   */
  async wait(
    siteId: SiteId,
    model: string,
    getConfig: () => PacingConfig,
    signal?: AbortSignal,
  ): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw abortError(signal);
      const pacing = getConfig();
      if (!pacing.enabled) return;

      const bucket = this.resolveBucket(model, pacing);
      const intervalMs = this.resolveIntervalMs(model, bucket, pacing);
      const state = this.stateFor(siteId, bucket);
      const current = this.now();
      const nextAllowedAt = Math.max(state.lastStartAt + intervalMs, state.blockedUntil);

      if (current >= nextAllowedAt) {
        state.lastStartAt = current;
        return;
      }

      await sleepAbortable(Math.min(nextAllowedAt - current, WAIT_SLICE_MS), signal);
    }
  }

  /**
   * Freeze only the rate-limited target bucket after a 429 / RATE_LIMIT failure.
   * No-op when pacing is disabled.
   */
  recordRateLimit(
    siteId: SiteId,
    model: string,
    retryAfterMs: number | undefined,
    getConfig: () => PacingConfig,
  ): void {
    const pacing = getConfig();
    if (!pacing.enabled) return;

    const bucket = this.resolveBucket(model, pacing);
    const intervalMs = this.resolveIntervalMs(model, bucket, pacing);
    const state = this.stateFor(siteId, bucket);
    const delayMs =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs + pacing.cooldownBufferMs
        : Math.max(intervalMs, pacing.cooldownBufferMs);

    state.blockedUntil = Math.max(state.blockedUntil, this.now() + delayMs);
  }
}
