/**
 * Three-stage streaming timeout watchdog shared across all ProtocolDrivers:
 * 1. Header timeout (cleared as soon as HTTP response headers arrive)
 * 2. First-content timeout (aborts silent HTTP 200 queues before any progress event)
 * 3. Per-chunk idle timeout (resets on every progress frame)
 */

import type { DriverStreamEvent, DriverStreamParser } from '../protocol/drivers/types.js';
import { SseParser } from '../protocol/sse.js';

export const DEFAULT_HEADER_TIMEOUT_MS = 180_000;
export const DEFAULT_FIRST_CONTENT_TIMEOUT_MS = 90_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;

export interface StreamWatchdogOptions {
  readonly streamAbort: AbortController;
  readonly callerSignal?: AbortSignal;
  readonly firstContentTimeoutMs: number;
  readonly idleTimeoutMs: number;
}

function isProgressEvent(event: DriverStreamEvent): boolean {
  return (
    event.kind === 'error' ||
    event.kind === 'reasoning-delta' ||
    event.kind === 'text-delta' ||
    event.kind === 'tool-call-delta' ||
    event.kind === 'finish' ||
    event.kind === 'usage'
  );
}

export async function* iterateDriverEvents(
  response: Response,
  driverParser: DriverStreamParser,
  opts: StreamWatchdogOptions,
): AsyncIterable<DriverStreamEvent> {
  if (!response.body) return;
  const sse = new SseParser();
  const reader = response.body.getReader();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOutReason: string | null = null;
  let sawProgress = false;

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

  arm(opts.firstContentTimeoutMs, `first content timeout after ${opts.firstContentTimeoutMs}ms`);

  try {
    while (true) {
      if (opts.callerSignal?.aborted) break;
      const { value, done } = await reader.read();
      if (timedOutReason !== null) {
        throw new DOMException(timedOutReason, 'TimeoutError');
      }
      if (done) break;
      if (sawProgress) {
        arm(opts.idleTimeoutMs, `stream idle timeout after ${opts.idleTimeoutMs}ms`);
      }

      for (const sseEvent of sse.push(value)) {
        for (const driverEvent of driverParser.push(sseEvent)) {
          if (!sawProgress && isProgressEvent(driverEvent)) {
            sawProgress = true;
            arm(opts.idleTimeoutMs, `stream idle timeout after ${opts.idleTimeoutMs}ms`);
          }
          yield driverEvent;
        }
      }
    }

    if (!opts.callerSignal?.aborted && !sse.done) {
      for (const sseEvent of sse.flush()) {
        for (const driverEvent of driverParser.push(sseEvent)) {
          yield driverEvent;
        }
      }
    }

    if (!opts.callerSignal?.aborted) {
      for (const trailing of driverParser.finish()) {
        yield trailing;
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    reader.releaseLock();
  }
}
