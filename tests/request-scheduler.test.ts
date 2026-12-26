import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import { readPluginConfig } from 'dsh-qwenwork-connect/core';
import {
  resolveModelMinIntervalMs,
  resolveModelPacingTarget,
} from '../src/runtime/scheduling/policies.ts';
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

test('legacy model pacing preserves case and prioritizes bucket overrides over model intervals', () => {
  const { pacing } = readPluginConfig({
    pacing: {
      targetAliases: { 'Model-A': 'Shared', flash: 'shared' },
      targetIntervalsMs: { Shared: 2000, shared: 1500, flash: 0 },
    },
  });
  for (const [model, bucket, interval] of [
    ['Model-A', 'Shared', 2000],
    ['flash', 'shared', 1500],
    ['model-a', 'model-a', 0],
  ] as const) {
    const target = resolveModelPacingTarget(model, pacing);
    assert.equal(target.bucket, `model:${bucket}`);
    assert.equal(resolveModelMinIntervalMs(target.modelKey, target.bucketKey, pacing), interval);
  }
});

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

test('deferred permits charge only actual sends, release failed preparations and allow overlapping HTTP', async () => {
  const clock = new Clock();
  const scheduler = new RequestScheduler(
    () => ({ ...defaults, minIntervalMs: 30, maxConcurrency: 2 }),
    clock,
  );
  const reserve = () => scheduler.acquire('search', { deferStart: true });
  const unused = await reserve();
  const first = reserve();
  const second = reserve();
  clock.advance(100);
  unused.release();
  assert.equal(unused.tryStart(), false);
  const a = await first;
  assert.equal(a.tryStart(), true);
  assert.equal(a.tryStart(), false);
  assert.deepEqual([...clock.timers.values()], [130]);
  clock.advance(30);
  const b = await second;
  scheduler.recordRateLimit('search', 100);
  assert.equal(b.tryStart(), false);
  b.release();
  const next = reserve();
  assert.deepEqual([...clock.timers.values()], [235]);
  clock.advance(105);
  const c = await next;
  assert.equal(c.tryStart(), true);
  c.release();
  a.release();
  assert.equal(clock.timers.size, 0);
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
