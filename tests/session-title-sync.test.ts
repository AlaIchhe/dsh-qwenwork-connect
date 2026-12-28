import assert from 'node:assert/strict';
import test from 'node:test';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { HostContext } from '../src/host/dsh-services.ts';
import {
  installSessionTitleSync,
  type SessionTitleSyncHandle,
} from '../src/host/session-title-sync.ts';

interface Harness {
  readonly handle: SessionTitleSyncHandle;
  readonly synced: Array<[string, string]>;
  readonly calls: Array<[string, string]>;
  readonly emit: (session: unknown, event: unknown) => void;
  readonly release: (session: unknown) => void;
}

function harness(options: {
  readonly epoch?: () => number;
  readonly sessions?: Readonly<Record<string, unknown>>;
  readonly title?: (session: unknown) => string | undefined;
  readonly logger?: { warn?: (...args: unknown[]) => void };
  readonly syncResult?: (id: string, title: string, attempt: number) => boolean;
}): Harness {
  const listeners = new Map<string, (session: unknown, event: unknown) => void>();
  const synced: Array<[string, string]> = [];
  const calls: Array<[string, string]> = [];
  const delivered = new Map<string, string>();
  const ctx = {
    get(service: string) {
      if (service === 'sessions') return { get: (id: string) => options.sessions?.[id] };
      if (service === 'sessionTitle')
        return { get: (session: unknown) => ({ title: options.title?.(session) }) };
      return undefined;
    },
    on(event: string, listener: (session: unknown, event: unknown) => void) {
      listeners.set(event, listener);
      return () => listeners.delete(event);
    },
  } as unknown as HostContext;
  const runtime = {
    get identityEpoch() {
      return options.epoch?.() ?? 0;
    },
    syncSessionTitle: async (id: string, title: string) => {
      calls.push([id, title]);
      if (delivered.get(id) === title) return true;
      if (options.syncResult?.(id, title, calls.length) === false) return false;
      delivered.set(id, title);
      synced.push([id, title]);
      return true;
    },
  };
  const handle = installSessionTitleSync(ctx, {
    runtimes: new Map([['cn', runtime as never]]),
    ...(options.logger !== undefined ? { logger: options.logger as never } : {}),
  });
  return {
    handle,
    synced,
    calls,
    emit: (session, event) => listeners.get('session/event')?.(session, event),
    release: (session) => listeners.get('session/disposed')?.(session, undefined),
  };
}

type TestSessionEvent = { readonly type: string; readonly data?: Record<string, unknown> };

const descriptor = (label: string): TestSessionEvent => ({
  type: 'subagent/descriptor',
  data: { version: 3, mode: 'continuable', provider: 'spawn', label },
});
const explicit = (title: string): TestSessionEvent => ({ type: 'session/title', data: { title } });
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('live turn boundaries override a pending restore; closed, missing and malformed turns are ungrouped', async () => {
  const start = (turn: number) => ({ type: 'turn/start', data: { turn } });
  const restored = {
    id: 's',
    inheritedEventCount: 9,
    readEvents: async (from: number) => {
      assert.equal(from, 9);
      return [start(7), { type: 'step/start' }];
    },
  };
  const sessions: Record<string, unknown> = { s: restored };
  const { handle, emit } = harness({ sessions });
  assert.equal(await handle.activeTurn('s'), 7);
  emit(restored, { type: 'turn/end', data: { turn: 7 } });
  assert.equal(await handle.activeTurn('s'), undefined);
  emit(restored, start(8));
  assert.equal(await handle.activeTurn('s'), 8);
  const resumed = { ...restored };
  sessions.s = resumed;
  const pending = handle.activeTurn('s');
  emit(resumed, start(9));
  assert.equal(await pending, 9);
  emit(resumed, start(-1));
  assert.equal(await handle.activeTurn('s'), undefined);
  assert.equal(await handle.activeTurn('missing'), undefined);
  sessions.s = { id: 's', readEvents: async () => [start(10), { type: 'turn/end' }] };
  assert.equal(await handle.activeTurn('s'), undefined);
  handle.dispose();
});

test('built-in review does not replace the main binding and stale account events cannot rebind either row', async () => {
  let epoch = 0;
  const root = { id: 'root', header: { id: 'root' } };
  const { handle, emit, synced } = harness({ sessions: { root }, epoch: () => epoch });
  emit(root, explicit('first'));
  const main = await handle.remember('cn', 'root');
  const review = await handle.remember('cn', 'root', 'auto-review');
  assert.notEqual(main, review);
  emit(root, explicit('renamed'));
  assert.deepEqual(synced.slice(-2), [
    [main, 'renamed'],
    [review, 'renamed · auto-review'],
  ]);
  epoch++;
  emit(root, explicit('private'));
  emit(root, explicit('private again'));
  assert.equal(synced.length, 4);
  await handle.remember('cn', 'root');
  assert.deepEqual(synced.slice(4), [[main, 'private again']]);
  handle.dispose();
});

const childSession = (
  id: string,
  parentSession: string,
  events: readonly TestSessionEvent[] | (() => readonly TestSessionEvent[]),
) => ({
  id,
  header: { id, origin: 'subagent', parentSession, agentPreset: 'standard' },
  inheritedEventCount: 0,
  readEvents: async (from = 0) => (typeof events === 'function' ? events() : events).slice(from),
});

test('releasing a root drops title subscriptions and keeps long review labels distinct', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const { handle, emit, synced, release } = harness({ sessions: { root } });
  emit(root, explicit('长'.repeat(60)));
  await handle.remember('cn', 'root');
  await handle.remember('cn', 'root', 'auto-review');
  const label = synced[1]?.[1];
  assert.ok(label);
  assert.match(label, / · auto-review$/);
  assert.equal(Array.from(label).length, 50);
  release(root);
  emit(root, explicit('not bound'));
  assert.equal(synced.length, 2);
  handle.dispose();
});

test('top-level sessions keep their own billing identity and follow explicit titles', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const { handle, synced, emit } = harness({ sessions: { root } });

  assert.equal(await handle.remember('cn', 'root'), 'root');
  assert.deepEqual(synced, []);

  emit(root, explicit('初始标题'));
  emit(root, explicit('初始标题'));
  emit(root, descriptor('顶层不使用子智能体标签'));
  assert.deepEqual(synced, [['root', '初始标题']]);

  emit(root, explicit('更新后的标题'));
  assert.deepEqual(synced, [
    ['root', '初始标题'],
    ['root', '更新后的标题'],
  ]);
  handle.dispose();
  emit(root, explicit('已销毁'));
  assert.equal(synced.length, 2);
});

test('a failed report is retried on the next model call instead of being cached by the connector', async () => {
  let attempts = 0;
  const root = { id: 'root', header: { id: 'root' } };
  const { handle, calls, synced, emit } = harness({
    sessions: { root },
    syncResult: () => ++attempts > 1,
  });

  await handle.remember('cn', 'root');
  assert.equal(attempts, 0);
  emit(root, explicit('首次上报失败的标题'));
  await flush();
  assert.equal(calls.length, 1);

  await handle.remember('cn', 'root');
  await flush();
  assert.equal(calls.length, 2);
  assert.equal(attempts, 2);
  assert.deepEqual(synced, [['root', '首次上报失败的标题']]);

  await handle.remember('cn', 'root');
  await flush();
  assert.equal(calls.length, 3);
  assert.equal(attempts, 2);
  handle.dispose();
});

test('all auto-review tool variants under one parent share one synthetic billing row', async () => {
  const parentTitle = '检查dsh仓库分支差异与合并';
  const root = { id: 'root', header: { id: 'root' } };
  const a = childSession('auto-review-a', 'root', [descriptor('auto-review: pwsh')]);
  const b = childSession('auto-review-b', 'root', [descriptor('auto-review: read')]);
  const c = childSession('auto-review-c', 'root', [descriptor('auto-review: apply_patch')]);
  const { handle, synced, emit } = harness({
    sessions: { root, 'auto-review-a': a, 'auto-review-b': b, 'auto-review-c': c },
    title: (session) => (session === root ? parentTitle : undefined),
  });

  assert.equal(await handle.remember('cn', 'root'), 'root');
  const first = await handle.remember('cn', 'auto-review-a');
  assert.notEqual(first, 'auto-review-a');
  assert.equal(await handle.remember('cn', 'auto-review-b'), first);
  assert.equal(await handle.remember('cn', 'auto-review-c'), first);
  assert.deepEqual(synced, [
    ['root', parentTitle],
    [first, `${parentTitle} · auto-review`],
  ]);

  // A tool-label change within the plugin stays in the same row.
  emit(a, descriptor('auto-review: write'));
  await handle.remember('cn', 'auto-review-a');
  assert.equal(synced.length, 2);
  handle.dispose();
});

test('each parent has its own auto-review row and parent renames refresh child names', async () => {
  const titles: Record<string, string> = { root1: '第一个会话', root2: '第二个会话' };
  const root1 = { id: 'root1', header: { id: 'root1' } };
  const root2 = { id: 'root2', header: { id: 'root2' } };
  const a = childSession('review-a', 'root1', [descriptor('auto-review: pwsh')]);
  const b = childSession('review-b', 'root1', [descriptor('auto-review: read')]);
  const other = childSession('review-other', 'root2', [descriptor('auto-review: pwsh')]);
  const { handle, synced, emit } = harness({
    sessions: { root1, root2, 'review-a': a, 'review-b': b, 'review-other': other },
    title: (session) => titles[(session as { id?: string }).id ?? ''],
  });

  await handle.remember('cn', 'root1');
  const one = await handle.remember('cn', 'review-a');
  await handle.remember('cn', 'root2');
  const two = await handle.remember('cn', 'review-other');
  assert.notEqual(one, 'review-a');
  assert.notEqual(two, 'review-other');
  assert.notEqual(one, two);
  assert.deepEqual(synced.slice(-3), [
    [one, '第一个会话 · auto-review'],
    ['root2', '第二个会话'],
    [two, '第二个会话 · auto-review'],
  ]);

  titles.root1 = '重命名的会话';
  emit(root1, explicit('重命名的会话'));
  assert.deepEqual(synced.slice(-2), [
    ['root1', '重命名的会话'],
    [one, '重命名的会话 · auto-review'],
  ]);
  // Another reviewer in the same group reuses the already refreshed name.
  assert.equal(await handle.remember('cn', 'review-b'), one);
  assert.equal(synced.length, 6);
  handle.dispose();
});

test('ordinary subagents group by title within a parent, not across titles or parents', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const otherRoot = { id: 'other', header: { id: 'other' } };
  const research = '调研金山文档WPS云盘上传API';
  const a = childSession('child-a', 'root', [descriptor(research)]);
  const b = childSession('child-b', 'root', [descriptor(`  ${research}  `)]);
  const c = childSession('child-c', 'root', [descriptor('另一个普通任务')]);
  const d = childSession('child-d', 'other', [descriptor(research)]);
  const { handle, synced, emit } = harness({
    sessions: { root, other: otherRoot, 'child-a': a, 'child-b': b, 'child-c': c, 'child-d': d },
    title: (session) =>
      session === root ? '检查仓库' : session === otherRoot ? '另一个会话' : undefined,
  });

  await handle.remember('cn', 'root');
  const first = await handle.remember('cn', 'child-a');
  assert.equal(await handle.remember('cn', 'child-b'), first);
  const second = await handle.remember('cn', 'child-c');
  await handle.remember('cn', 'other');
  const elsewhere = await handle.remember('cn', 'child-d');
  assert.equal(new Set([first, second, elsewhere, 'child-a', 'child-c']).size, 5);
  assert.deepEqual(synced, [
    ['root', '检查仓库'],
    [first, `检查仓库 · ${research}`],
    [second, '检查仓库 · 另一个普通任务'],
    ['other', '另一个会话'],
    [elsewhere, `另一个会话 · ${research}`],
  ]);

  // A later explicit child title starts a new billing group, leaving old bills untouched.
  emit(a, explicit('普通子智能体最终标题'));
  assert.deepEqual(synced.at(-1), [
    await handle.remember('cn', 'child-a'),
    '检查仓库 · 普通子智能体最终标题',
  ]);
  assert.notEqual(synced.at(-1)?.[0], first);
  handle.dispose();
});

test('nested descendants belong to the top-level session and late parent titles backfill names', async () => {
  const titles: Record<string, string | undefined> = {};
  const root = { id: 'root', header: { id: 'root' } };
  const middle = childSession('middle', 'root', [descriptor('普通中间任务')]);
  const leaf = childSession('leaf', 'middle', [descriptor('普通叶子任务')]);
  const reviewer = childSession('reviewer', 'middle', [descriptor('auto-review: read')]);
  const { handle, synced, emit } = harness({
    sessions: { root, middle, leaf, reviewer },
    title: (session) => titles[(session as { id?: string }).id ?? ''],
  });

  const leafId = await handle.remember('cn', 'leaf');
  const reviewerId = await handle.remember('cn', 'reviewer');
  // Before the parent receives a title, the subagent title alone is displayed.
  assert.deepEqual(synced, [
    [leafId, '普通叶子任务'],
    [reviewerId, 'auto-review'],
  ]);

  titles.root = '迟到的父标题';
  emit(root, explicit('迟到的父标题'));
  assert.deepEqual(synced.slice(-2), [
    [leafId, '迟到的父标题 · 普通叶子任务'],
    [reviewerId, '迟到的父标题 · auto-review'],
  ]);
  // Middle is an ordinary child of root, never the top-level billing root.
  assert.notEqual(await handle.remember('cn', 'middle'), 'middle');
  assert.deepEqual(synced.at(-1), [
    await handle.remember('cn', 'middle'),
    '迟到的父标题 · 普通中间任务',
  ]);
  handle.dispose();
});

test('side/rewind forks bill independently and broken parent links never merge into another session', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const side = { id: 'side', header: { id: 'side', origin: 'side', parentSession: 'root' } };
  const cycleA = childSession('cycle-a', 'cycle-b', [descriptor('普通循环任务')]);
  const cycleB = childSession('cycle-b', 'cycle-a', []);
  const self = childSession('self', 'self', [descriptor('普通自引用任务')]);
  const { handle, synced } = harness({
    sessions: { root, side, 'cycle-a': cycleA, 'cycle-b': cycleB, self },
    title: () => undefined,
  });

  assert.equal(await handle.remember('cn', 'root'), 'root');
  assert.equal(await handle.remember('cn', 'side'), 'side');
  assert.equal(await handle.remember('cn', 'cycle-a'), 'cycle-a');
  assert.equal(await handle.remember('cn', 'self'), 'self');
  // Broken links fall back to their own IDs; they never inherit a parent's row.
  assert.deepEqual(synced, [
    ['cycle-a', '普通循环任务'],
    ['self', '普通自引用任务'],
  ]);
  handle.dispose();
});

test('the first request waits for owned events; inherited descriptors do not win', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const child = childSession('child-fork', 'root', [
    descriptor('继承自父会话的祖先标签'),
    { type: 'turn/start', data: { turn: 1 } },
    descriptor('普通子会话自己的标签'),
    { type: 'turn/end', data: { turn: 1 } },
  ]);
  child.inheritedEventCount = 2;
  const { handle, synced } = harness({
    sessions: { root, 'child-fork': child },
    title: (session) => (session === root ? '父标题' : undefined),
  });

  await handle.remember('cn', 'root');
  const id = await handle.remember('cn', 'child-fork');
  assert.notEqual(id, 'child-fork');
  assert.deepEqual(synced, [
    ['root', '父标题'],
    [id, '父标题 · 普通子会话自己的标签'],
  ]);
  handle.dispose();
});

test('an invalid final descriptor clears an inherited label instead of keeping the ancestor title', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const child = childSession('child-clear-label', 'root', [
    descriptor('继承自父会话的祖先标签'),
    descriptor('   '),
  ]);
  const { handle, synced, emit } = harness({
    sessions: { root, 'child-clear-label': child },
    title: (session) => (session === root ? '父标题' : undefined),
  });

  assert.equal(await handle.remember('cn', 'child-clear-label'), 'child-clear-label');
  assert.deepEqual(synced, []);
  emit(child, descriptor('后来自己的标签'));
  assert.deepEqual(synced, [['child-clear-label', '父标题 · 后来自己的标签']]);
  handle.dispose();
});

test('concurrent first calls share one read and the same grouped child ID', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  let reads = 0;
  const child = {
    id: 'async-child',
    header: { id: 'async-child', origin: 'subagent', parentSession: 'root' },
    async readEvents() {
      reads++;
      return [descriptor('auto-review: pwsh')];
    },
  };
  const { handle, synced } = harness({
    sessions: { root, 'async-child': child },
    title: (session) => (session === root ? '父标题' : undefined),
  });

  await handle.remember('cn', 'root');
  const [id, again] = await Promise.all([
    handle.remember('cn', 'async-child'),
    handle.remember('cn', 'async-child'),
  ]);
  assert.equal(reads, 1);
  assert.notEqual(id, 'async-child');
  assert.equal(again, id);
  assert.deepEqual(synced, [
    ['root', '父标题'],
    [id, '父标题 · auto-review'],
  ]);
  handle.dispose();
});

test('an explicit title arriving during async hydration wins and late descriptors are ignored', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  let resolveEvents: ((events: readonly TestSessionEvent[]) => void) | undefined;
  const child = {
    id: 'child-race',
    header: { id: 'child-race', origin: 'subagent', parentSession: 'root' },
    readEvents: () =>
      new Promise<readonly TestSessionEvent[]>((resolve) => {
        resolveEvents = resolve;
      }),
  };
  const { handle, synced, emit } = harness({
    sessions: { root, 'child-race': child },
    title: (session) => (session === root ? '父标题' : undefined),
  });

  await handle.remember('cn', 'root');
  const pending = handle.remember('cn', 'child-race');
  emit(child, explicit('先到的真实标题'));
  const id = await handle.remember('cn', 'child-race');
  resolveEvents?.([descriptor('后到的旧标签')]);
  await flush();
  emit(child, descriptor('更晚的标签'));
  assert.notEqual(id, 'child-race');
  assert.equal(await pending, id);
  assert.deepEqual(synced, [
    ['root', '父标题'],
    [id, '父标题 · 先到的真实标题'],
  ]);
  handle.dispose();
});

test('a child first seen before its metadata keeps syncing titles to the already billed row', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  const sessions: Record<string, unknown> = { root };
  const child = childSession('mnemon-review-child', 'root', []);
  let parentTitle = '父标题';
  const { handle, synced, emit } = harness({
    sessions,
    title: (session) => (session === root ? parentTitle : undefined),
  });

  await handle.remember('cn', 'root');
  // The model call arrives before the child is visible or has emitted a title.
  assert.equal(await handle.remember('cn', 'mnemon-review-child'), 'mnemon-review-child');
  assert.deepEqual(synced, [['root', '父标题']]);

  // A live title can reach the connector before the session service resolves it.
  emit(child, explicit('Mnemon · Idle review'));
  assert.deepEqual(synced.at(-1), ['mnemon-review-child', 'Mnemon · Idle review']);
  sessions['mnemon-review-child'] = child;
  assert.equal(await handle.remember('cn', 'mnemon-review-child'), 'mnemon-review-child');
  assert.deepEqual(synced.at(-1), ['mnemon-review-child', '父标题 · Mnemon · Idle review']);

  parentTitle = '更新后的父标题';
  emit(root, explicit(parentTitle));
  assert.deepEqual(synced.at(-1), ['mnemon-review-child', '更新后的父标题 · Mnemon · Idle review']);
  assert.equal(await handle.remember('cn', 'mnemon-review-child'), 'mnemon-review-child');
  handle.dispose();
});

test('dispose cancels pending hydration and log read failures warn only once', async () => {
  const root = { id: 'root', header: { id: 'root' } };
  let resolveEvents: ((events: readonly TestSessionEvent[]) => void) | undefined;
  const pending = {
    id: 'pending-child',
    header: { id: 'pending-child', origin: 'subagent', parentSession: 'root' },
    readEvents: () =>
      new Promise<readonly TestSessionEvent[]>((resolve) => {
        resolveEvents = resolve;
      }),
  };
  const warnings: unknown[][] = [];
  const failing = {
    id: 'failing-child',
    header: { id: 'failing-child', origin: 'subagent', parentSession: 'root' },
    readEvents: async () => {
      throw new Error('read failed');
    },
  };
  const { handle, synced } = harness({
    sessions: { root, 'pending-child': pending, 'failing-child': failing },
    title: (session) => (session === root ? '父标题' : undefined),
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  });

  await handle.remember('cn', 'root');
  const reading = handle.remember('cn', 'pending-child');
  handle.dispose();
  resolveEvents?.([descriptor('销毁后的标签')]);
  assert.equal(await reading, 'pending-child');
  await flush();
  assert.deepEqual(synced, [['root', '父标题']]);

  const second = harness({
    sessions: { root, 'failing-child': failing },
    title: (session) => (session === root ? '父标题' : undefined),
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  });
  await second.handle.remember('cn', 'failing-child');
  await flush();
  await second.handle.remember('cn', 'failing-child');
  await flush();
  assert.deepEqual(second.synced, []);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.[0], 'dsh-qwenwork-connect: 读取子智能体会话标题失败');
  second.handle.dispose();
});

test('aborted remember skips binding/sync, auto-review skips hydration, activeTurn reuses one read, and untitled root skips readEvents', async () => {
  let rootReads = 0;
  const root = {
    id: 'root',
    header: { id: 'root' },
    inheritedEventCount: 0,
    seq: 0,
    readEvents: async () => {
      rootReads += 1;
      return [] as readonly SessionEvent[];
    },
  };
  let resolvePending: ((events: readonly TestSessionEvent[]) => void) | undefined;
  const abortChild = {
    id: 'abort-child',
    header: { id: 'abort-child', origin: 'subagent', parentSession: 'root' },
    inheritedEventCount: 0,
    seq: 1,
    readEvents: () =>
      new Promise<readonly TestSessionEvent[]>((resolve) => {
        resolvePending = resolve;
      }),
  };
  let reviewReads = 0;
  const reviewChild = {
    id: 'review-child',
    header: { id: 'review-child', origin: 'subagent', parentSession: 'root' },
    inheritedEventCount: 0,
    seq: 0,
    readEvents: async () => {
      reviewReads += 1;
      return [descriptor('ignored')];
    },
  };
  let sharedReads = 0;
  const sharedChild = {
    id: 'shared-child',
    header: { id: 'shared-child', origin: 'subagent', parentSession: 'root' },
    inheritedEventCount: 0,
    seq: 2,
    readEvents: async () => {
      sharedReads += 1;
      return [descriptor('分析日志'), { type: 'turn/start', data: { turn: 3 } }];
    },
  };
  const { handle, synced } = harness({
    sessions: {
      root,
      'abort-child': abortChild,
      'review-child': reviewChild,
      'shared-child': sharedChild,
    },
    title: () => undefined,
  });

  // Untitled root with active sessionTitle service does not readEvents.
  await handle.remember('cn', 'root');
  assert.equal(rootReads, 0);

  // Aborting while waiting on readEvents returns immediately and does not bind or sync.
  const ac = new AbortController();
  const abortedCall = handle.remember('cn', 'abort-child', undefined, undefined, ac.signal);
  ac.abort();
  assert.equal(await abortedCall, 'abort-child');
  resolvePending?.([descriptor('已取消的任务')]);
  await flush();
  assert.deepEqual(synced, []);

  // auto-review on a subagent does not wait on or trigger readEvents hydration.
  const reviewId = await handle.remember('cn', 'review-child', 'auto-review');
  assert.notEqual(reviewId, 'review-child');
  assert.equal(reviewReads, 0);

  // activeTurn seeds title state from the same log read so remember does not read twice.
  assert.equal(await handle.activeTurn('shared-child'), 3);
  const sharedId = await handle.remember('cn', 'shared-child');
  assert.equal(sharedReads, 1);
  assert.notEqual(sharedId, 'shared-child');
  assert.deepEqual(synced.at(-1), [sharedId, '分析日志']);
  handle.dispose();
});
