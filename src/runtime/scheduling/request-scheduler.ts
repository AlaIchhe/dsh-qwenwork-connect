/** One scheduler per account. Buckets share neither permits nor cooldowns. */
export interface SchedulingPolicy {
  readonly maxConcurrency: number;
  readonly minIntervalMs: number;
  readonly cooldownBufferMs: number;
  readonly maxQueue?: number;
  /** Bypass pacing without losing the previously recorded cooldown. */
  readonly disabled?: boolean;
}

interface AcquireOptions {
  readonly signal?: AbortSignal;
  /** Reserve capacity for asynchronous preparation; commit spacing with tryStart just before I/O. */
  readonly deferStart?: boolean;
  /** Exclusive absolute deadline in performance.now() milliseconds. */
  readonly deadline?: number;
  /** Models sharing a bucket can have different, hot-reloaded intervals. */
  readonly minIntervalMs?: () => number;
}

interface Permit {
  /** Commit a deferred start, or return false if a peer imposed a new wait. */
  tryStart(): boolean;
  release(): void;
}

interface Waiter extends AcquireOptions {
  resolve(permit: Permit): void;
  reject(reason: unknown): void;
  onAbort(): void;
}

interface Bucket {
  active: number;
  preparing: number;
  lastStartAt: number;
  blockedUntil: number;
  readonly queue: Set<Waiter>;
  cancelWake?: () => void;
}

interface SchedulerClock {
  now(): number;
  schedule(callback: () => void, delayMs: number): () => void;
}

const systemClock: SchedulerClock = {
  now: () => performance.now(),
  schedule(callback, delayMs) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export class ScheduleError extends Error {
  readonly reason: 'budget' | 'queue-full';
  readonly retryAfterMs?: number;

  constructor(reason: 'budget' | 'queue-full', waitMs = 0) {
    super(reason === 'budget' ? 'Request scheduling budget exhausted' : 'Request queue full');
    this.name = 'ScheduleError';
    this.reason = reason;
    if (waitMs > 0) this.retryAfterMs = Math.ceil(waitMs);
  }
}

function removeWaiter(state: Bucket, waiter: Waiter): void {
  state.queue.delete(waiter);
  waiter.signal?.removeEventListener('abort', waiter.onAbort);
}

export class RequestScheduler {
  private readonly buckets = new Map<string, Bucket>();
  private readonly policy: (bucket: string) => SchedulingPolicy;
  private readonly clock: SchedulerClock;
  private disposed?: DOMException;

  constructor(policy: (bucket: string) => SchedulingPolicy, clock: SchedulerClock = systemClock) {
    this.policy = policy;
    this.clock = clock;
  }

  private stateFor(bucket: string): Bucket {
    let state = this.buckets.get(bucket);
    if (!state) {
      state = {
        active: 0,
        preparing: 0,
        lastStartAt: -Infinity,
        blockedUntil: 0,
        queue: new Set(),
      };
      this.buckets.set(bucket, state);
    }
    return state;
  }

  acquire(bucket: string, options: AcquireOptions = {}): Promise<Permit> {
    if (this.disposed) return Promise.reject(this.disposed);
    const { signal } = options;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const state = this.stateFor(bucket);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        ...options,
        resolve,
        reject,
        onAbort: () => {
          removeWaiter(state, waiter);
          reject(signal?.reason);
          this.drain(bucket, state);
        },
      };
      signal?.addEventListener('abort', waiter.onAbort, { once: true });
      state.queue.add(waiter);
      this.drain(bucket, state, waiter);
    });
  }

  recordRateLimit(bucket: string, retryAfterMs?: number, minIntervalMs?: number): void {
    if (this.disposed) return;
    const policy = this.policy(bucket);
    if (policy.disabled) return;
    const delay =
      retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0
        ? retryAfterMs + policy.cooldownBufferMs
        : Math.max(minIntervalMs ?? policy.minIntervalMs, policy.cooldownBufferMs);
    const state = this.stateFor(bucket);
    state.blockedUntil = Math.max(state.blockedUntil, this.clock.now() + delay);
    this.drain(bucket, state);
  }

  reconfigure(): void {
    for (const [bucket, state] of this.buckets) this.drain(bucket, state);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = new DOMException('Request scheduler disposed', 'AbortError');
    for (const state of this.buckets.values()) {
      state.cancelWake?.();
      state.cancelWake = undefined;
      for (const waiter of state.queue) {
        removeWaiter(state, waiter);
        waiter.reject(this.disposed);
      }
    }
    this.buckets.clear();
  }

  private grant(bucket: string, state: Bucket, waiter: Waiter): Permit {
    state.active++;
    let preparing = waiter.deferStart === true;
    if (preparing) state.preparing++;
    let released = false;
    return {
      tryStart: () => {
        if (this.disposed) throw this.disposed;
        if (released || !preparing) return false;
        const policy = this.policy(bucket);
        const interval = waiter.minIntervalMs?.() ?? policy.minIntervalMs;
        const now = this.clock.now();
        if (!policy.disabled && now < Math.max(state.lastStartAt + interval, state.blockedUntil))
          return false;
        preparing = false;
        state.preparing--;
        if (!policy.disabled) state.lastStartAt = now;
        this.drain(bucket, state);
        return true;
      },
      release: () => {
        if (released) return;
        released = true;
        if (preparing) state.preparing--;
        state.active--;
        this.drain(bucket, state);
      },
    };
  }

  /** Only the FIFO head can start, but a later waiter may have the earliest deadline. */
  private drain(bucket: string, state: Bucket, incoming?: Waiter): void {
    state.cancelWake?.();
    state.cancelWake = undefined;
    if (this.disposed || !state.queue.size) return;
    const policy = this.policy(bucket);
    const now = this.clock.now();
    let wakeAt = Infinity;
    let waiting = false;
    for (const waiter of state.queue) {
      const interval = waiter.minIntervalMs?.() ?? policy.minIntervalMs;
      // With spacing enabled, keep the next start reserved for the FIFO head
      // until it sends or gives up. Already dispatched HTTP calls may overlap.
      const canPrepare =
        state.active < policy.maxConcurrency &&
        (policy.disabled || interval === 0 || state.preparing === 0);
      const readyAt = policy.disabled
        ? now
        : Math.max(now, state.lastStartAt + interval, state.blockedUntil);
      const deadline = waiter.deadline ?? Infinity;
      if (readyAt >= deadline) {
        removeWaiter(state, waiter);
        waiter.reject(new ScheduleError('budget', readyAt - now));
      } else if (!waiting && canPrepare && readyAt <= now) {
        removeWaiter(state, waiter);
        if (!policy.disabled && !waiter.deferStart) state.lastStartAt = now;
        waiter.resolve(this.grant(bucket, state, waiter));
      } else if (waiter === incoming && state.queue.size > (policy.maxQueue ?? Infinity)) {
        removeWaiter(state, waiter);
        waiter.reject(new ScheduleError('queue-full', readyAt - now));
      } else {
        if (!waiting && canPrepare) wakeAt = readyAt;
        wakeAt = Math.min(wakeAt, deadline);
        waiting = true;
      }
    }
    // If only capacity is missing, release() is the wakeup. Long cooldowns must
    // not turn into 1 ms timers when they exceed Node's signed 32-bit limit.
    if (wakeAt !== Infinity) {
      state.cancelWake = this.clock.schedule(
        () => this.drain(bucket, state),
        Math.min(2_147_483_647, Math.ceil(wakeAt - now)),
      );
    }
  }
}
