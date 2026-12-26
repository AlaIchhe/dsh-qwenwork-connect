import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import {
  RequestScheduler,
  ScheduleError,
  type SchedulingPolicy,
} from '../src/runtime/scheduling/request-scheduler.ts';

class Clock {
  private time = 0;
  readonly timers = new Map<() => void, number>();

  now(): number {
    return this.time;
  }

  schedule(callback: () => void, delayMs: number): () => void {
    assert.ok(Number.isInteger(delayMs) && delayMs > 0 && delayMs <= 2_147_483_647);
    this.timers.set(callback, this.time + delayMs);
    return () => this.timers.delete(callback);
  }

  advance(ms: number): void {
    const target = this.time + ms;
    while (this.timers.size) {
      const next = Math.min(...this.timers.values());
      if (next > target) break;
      this.time = next;
      for (const [callback, at] of this.timers) {
        if (at !== next) continue;
        this.timers.delete(callback);
        callback();
      }
    }
    this.time = target;
  }
}

const defaults: SchedulingPolicy = { maxConcurrency: 1, minIntervalMs: 0, cooldownBufferMs: 5 };

test('scheduler isolates buckets and accounts, preserves FIFO and releases permits once', async () => {
  const clock = new Clock();
  const a = new RequestScheduler(() => defaults, clock);
  const b = new RequestScheduler(() => defaults, clock);
  const first = await a.acquire('search');
  const starts: number[] = [];
  const pending = [2, 3, 4].map((i) =>
    a.acquire('search').then((permit) => {
      starts.push(i);
      return permit;
    }),
  );
  (await b.acquire('search')).release();
  (await a.acquire('model')).release();
  assert.equal(clock.timers.size, 0);
  assert.deepEqual(starts, []);
  first.release();
  first.release();
  const second = await pending[0]!;
  assert.deepEqual(starts, [2]);
  second.release();
  (await pending[1]!).release();
  (await pending[2]!).release();
  assert.deepEqual(starts, [2, 3, 4]);
});

test('scheduler shares a monotonic cooldown and enforces spacing after waking', async () => {
  const clock = new Clock();
  const scheduler = new RequestScheduler(() => ({ ...defaults, minIntervalMs: 10 }), clock);
  const first = await scheduler.acquire('x');
  const second = scheduler.acquire('x');
  const third = scheduler.acquire('x');
  scheduler.recordRateLimit('x', 100);
  first.release();
  clock.advance(15);
  scheduler.recordRateLimit('x', 10);
  assert.deepEqual([...clock.timers.values()], [105]);
  scheduler.recordRateLimit('x', 110);
  assert.deepEqual([...clock.timers.values()], [130]);
  clock.advance(115);
  (await second).release();
  assert.deepEqual([...clock.timers.values()], [140]);
  clock.advance(10);
  (await third).release();
  assert.equal(clock.timers.size, 0);
});

test('scheduler handles queue bounds, non-head deadlines, and impossible cooldowns', async () => {
  const clock = new Clock();
  const scheduler = new RequestScheduler(() => ({ ...defaults, maxQueue: 2 }), clock);
  const first = await scheduler.acquire('x');
  const second = scheduler.acquire('x', { deadline: 100 });
  const third = scheduler.acquire('x', { deadline: 20 });
  await assert.rejects(scheduler.acquire('x'), { reason: 'queue-full' });
  assert.deepEqual([...clock.timers.values()], [20]);
  clock.advance(20);
  await assert.rejects(third, (e) => e instanceof ScheduleError && e.reason === 'budget');
  assert.deepEqual([...clock.timers.values()], [100]);
  scheduler.recordRateLimit('x', 75);
  await assert.rejects(second, { reason: 'budget', retryAfterMs: 80 });
  assert.equal(clock.timers.size, 0);
  first.release();
  clock.advance(30);
  await assert.rejects(scheduler.acquire('x', { deadline: 70 }), {
    reason: 'budget',
    retryAfterMs: 50,
  });
  clock.advance(50);
  await assert.rejects(scheduler.acquire('x', { deadline: 100 }), { reason: 'budget' });
  (await scheduler.acquire('x', { deadline: 101 })).release();
});

test('scheduler updates concurrency, intervals and disabled pacing without erasing cooldown', async () => {
  const clock = new Clock();
  let policy = { ...defaults, minIntervalMs: 50, disabled: false };
  const scheduler = new RequestScheduler(() => policy, clock);
  const first = await scheduler.acquire('x');
  let interval = 100;
  const second = scheduler.acquire('x', { minIntervalMs: () => interval });
  const third = scheduler.acquire('x', { minIntervalMs: () => 0 });
  policy = { ...policy, maxConcurrency: 2 };
  scheduler.reconfigure();
  assert.deepEqual([...clock.timers.values()], [100]);
  clock.advance(10);
  interval = 10;
  scheduler.reconfigure();
  const permit = await second;
  scheduler.recordRateLimit('x', 80);
  first.release();
  assert.deepEqual([...clock.timers.values()], [95]);
  policy.disabled = true;
  scheduler.reconfigure();
  (await third).release();
  assert.equal(clock.timers.size, 0);
  permit.release();
  scheduler.recordRateLimit('x', 200);
  policy.disabled = false;
  scheduler.reconfigure();
  const fourth = scheduler.acquire('x');
  assert.deepEqual([...clock.timers.values()], [95]);
  clock.advance(85);
  (await fourth).release();
});

test('scheduler removes listeners and timers on abort, admission and disposal', async () => {
  const clock = new Clock();
  const scheduler = new RequestScheduler(() => ({ ...defaults, minIntervalMs: 20 }), clock);
  const controller = new AbortController();
  const { signal } = controller;
  const first = await scheduler.acquire('x', { signal });
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  const pending = scheduler.acquire('x', { signal });
  first.release();
  assert.equal(clock.timers.size, 1);
  controller.abort(new Error('cancelled'));
  await assert.rejects(pending, (e) => e === signal.reason);
  await assert.rejects(scheduler.acquire('x', { signal }), (e) => e === signal.reason);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(clock.timers.size, 0);
  const other = new AbortController();
  const active = await scheduler.acquire('y');
  const queued = scheduler.acquire('x', { signal: other.signal });
  const blocked = scheduler.acquire('y');
  scheduler.dispose();
  scheduler.dispose();
  active.release();
  await assert.rejects(queued, { name: 'AbortError' });
  await assert.rejects(blocked, { name: 'AbortError' });
  await assert.rejects(scheduler.acquire('x'), { name: 'AbortError' });
  assert.equal(getEventListeners(other.signal, 'abort').length, 0);
  assert.equal(clock.timers.size, 0);
});

test('scheduler handles missing hints, zero queue capacity, and delays beyond Node timers', async () => {
  const clock = new Clock();
  const scheduler = new RequestScheduler(
    (bucket) => ({
      ...defaults,
      maxQueue: bucket === 'x' ? 0 : undefined,
    }),
    clock,
  );
  (await scheduler.acquire('x')).release();
  scheduler.recordRateLimit('x', 0);
  await assert.rejects(scheduler.acquire('x'), { reason: 'queue-full', retryAfterMs: 5 });
  scheduler.recordRateLimit('x', undefined, 17);
  await assert.rejects(scheduler.acquire('x'), { reason: 'queue-full', retryAfterMs: 17 });
  scheduler.recordRateLimit('y', 2_147_483_647);
  const pending = scheduler.acquire('y');
  assert.deepEqual([...clock.timers.values()], [2_147_483_647]);
  clock.advance(2_147_483_647);
  assert.deepEqual([...clock.timers.values()], [2_147_483_652]);
  clock.advance(5);
  (await pending).release();
});
