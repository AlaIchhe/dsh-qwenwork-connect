export interface RequestDeadline {
  readonly label: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/** The caller decides which stages share the deadline and how to classify errors. */
export async function withRequestTimeout<T>(
  { label, timeoutMs, signal }: RequestDeadline,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(
    () =>
      controller.abort(new DOMException(`${label} timeout after ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  try {
    return await run(signal ? AbortSignal.any([signal, controller.signal]) : controller.signal);
  } finally {
    clearTimeout(timer);
  }
}
