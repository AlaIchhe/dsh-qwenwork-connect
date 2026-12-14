/** ModelGateway times the response headers; this reader times progress in the SSE body. */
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

export async function* iterateDriverEvents(
  response: Response,
  driverParser: DriverStreamParser,
  opts: StreamWatchdogOptions,
): AsyncIterable<DriverStreamEvent> {
  if (!response.body) return;
  const { callerSignal, streamAbort, idleTimeoutMs, firstContentTimeoutMs } = opts;
  const sse = new SseParser();
  const reader = response.body.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timeout: DOMException | undefined;
  let eof = false;

  const cancel = () => {
    void reader.cancel(timeout ?? callerSignal?.reason).catch(() => undefined);
  };
  const arm = (ms: number, stage: string) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timeout = new DOMException(`${stage} timeout after ${ms}ms`, 'TimeoutError');
      streamAbort.abort(timeout);
      cancel();
    }, ms);
  };

  callerSignal?.addEventListener('abort', cancel, { once: true });
  arm(firstContentTimeoutMs, 'first content');
  try {
    while (!sse.done && !callerSignal?.aborted) {
      const { value, done } = await reader.read();
      if (timeout) throw timeout;
      if (callerSignal?.aborted) return;
      if (done) {
        eof = true;
        break;
      }
      for (const frame of sse.push(value)) {
        const events = driverParser.push(frame);
        // Heartbeats, byte fragments and ignored frames are not model progress.
        if (events.length) arm(idleTimeoutMs, 'stream idle');
        for (const event of events) {
          if (callerSignal?.aborted) return;
          yield event;
          if (timeout) throw timeout;
        }
      }
    }
    clearTimeout(timer);
    if (callerSignal?.aborted) return;
    for (const frame of sse.flush()) yield* driverParser.push(frame);
    if (!callerSignal?.aborted) yield* driverParser.finish();
  } catch (error) {
    // Some fetch implementations reject a pending read with a generic AbortError.
    throw timeout ?? error;
  } finally {
    clearTimeout(timer);
    callerSignal?.removeEventListener('abort', cancel);
    // [DONE], early consumer return, parse failure and abort may all precede TCP EOF.
    if (!eof) cancel();
    reader.releaseLock();
  }
}
