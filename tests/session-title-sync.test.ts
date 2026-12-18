import assert from 'node:assert/strict';
import test from 'node:test';
import type { HostContext, SessionLikeEvent } from '../src/host/dsh-services.ts';
import {
  installSessionTitleSync,
  type SessionTitleSyncHandle,
} from '../src/host/session-title-sync.ts';

interface Harness {
  readonly handle: SessionTitleSyncHandle;
  readonly synced: Array<[string, string]>;
  readonly emit: (session: unknown, event: unknown) => void;
}

function harness(options: {
  readonly sessions?: Readonly<Record<string, Record<string, unknown>>>;
  readonly title?: (session: unknown) => string | undefined;
  readonly logger?: { warn?: (...args: unknown[]) => void };
}): Harness {
  const listeners = new Map<string, (session: unknown, event: unknown) => void>();
  const synced: Array<[string, string]> = [];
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
    syncSessionTitle: async (id: string, title: string) => {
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
    emit: (session, event) => listeners.get('session/event')?.(session, event),
  };
}

const descriptor = (label: string): SessionLikeEvent => ({
  type: 'subagent/descriptor',
  data: { version: 3, mode: 'continuable', provider: 'spawn', label },
});

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test('subagent descriptor labels sync when live events arrive and yield to real titles', () => {
  const child = { id: '55d1f088-45da-4abe-948b-97a031b0ff52' };
  const { handle, synced, emit } = harness({ sessions: { [child.id]: child } });

  handle.remember('cn', child.id);
  assert.deepEqual(synced, []);

  emit(child, descriptor('查 OPS 常驻工具为何仍需 discover'));
  assert.deepEqual(synced, [[child.id, '查 OPS 常驻工具为何仍需 discover']]);

  // Repeated descriptor notifications and blank labels do not resend or clear.
  emit(child, descriptor('查 OPS 常驻工具为何仍需 discover'));
  emit(child, descriptor('   '));
  assert.equal(synced.length, 1);

  emit(child, { type: 'session/title', data: { title: '子智能体最终标题' } });
  assert.deepEqual(synced, [
    [child.id, '查 OPS 常驻工具为何仍需 discover'],
    [child.id, '子智能体最终标题'],
  ]);

  // A late descriptor can never override an explicit title.
  emit(child, descriptor('迟到的旧标签'));
  assert.equal(synced.length, 2);

  handle.dispose();
  emit(child, { type: 'session/title', data: { title: '已销毁' } });
  assert.equal(synced.length, 2);
});

test('a descriptor already persisted before the first request is recovered asynchronously', async () => {
  const child = {
    id: '55d1f088-45da-4abe-948b-97a031b0ff52',
    async readEvents() {
      return [descriptor('查内置工具抹BOM是bug还是参数')];
    },
  };
  const { handle, synced, emit } = harness({
    sessions: { [child.id]: child },
    // DSH's title service has no entry for subagent-origin sessions.
    title: () => undefined,
  });

  // The first model request arrives before this module observed the child.
  handle.remember('cn', child.id);
  assert.deepEqual(synced, []);
  await flush();
  assert.deepEqual(synced, [[child.id, '查内置工具抹BOM是bug还是参数']]);

  emit(child, { type: 'session/title', data: { title: '显式标题' } });
  assert.deepEqual(synced, [
    [child.id, '查内置工具抹BOM是bug还是参数'],
    [child.id, '显式标题'],
  ]);
  handle.dispose();
});

test('log hydration uses the child-owned descriptor last and ignores other events', async () => {
  const child = {
    id: 'child-fork',
    async readEvents() {
      return [
        descriptor('继承自父会话的祖先标签'),
        { type: 'turn/start', data: { turn: 1 } },
        descriptor('子会话自己的标签'),
        { type: 'turn/end', data: { turn: 1 } },
      ];
    },
  };
  const { handle, synced } = harness({ sessions: { [child.id]: child } });
  handle.remember('cn', child.id);
  // Repeated attribution calls while the read is in flight stay single-flight.
  handle.remember('cn', child.id);
  await flush();
  assert.deepEqual(synced, [[child.id, '子会话自己的标签']]);
  handle.dispose();
});

test('an explicit title arriving during log hydration wins over the label', async () => {
  const child = { id: 'child-race' };
  let resolveEvents: ((events: readonly SessionLikeEvent[]) => void) | undefined;
  const session = {
    id: child.id,
    readEvents: () =>
      new Promise<readonly SessionLikeEvent[]>((resolve) => {
        resolveEvents = resolve;
      }),
  };
  const { handle, synced, emit } = harness({ sessions: { [child.id]: session } });
  handle.remember('cn', child.id);
  emit(child, { type: 'session/title', data: { title: '先到的真实标题' } });
  resolveEvents?.([descriptor('后到的旧标签')]);
  await flush();
  assert.deepEqual(synced, [[child.id, '先到的真实标题']]);
  handle.dispose();
});

test('synchronous snapshot fallback and hosts without log access remain safe', () => {
  const legacy = {
    id: 'legacy-child',
    snapshotEvents: () => [descriptor('旧宿主快照标签')],
  };
  const bare = { id: 'bare-child' };
  const { handle, synced } = harness({ sessions: { [legacy.id]: legacy, [bare.id]: bare } });
  handle.remember('cn', legacy.id);
  handle.remember('cn', bare.id);
  handle.remember('cn', 'missing-child');
  assert.deepEqual(synced, [[legacy.id, '旧宿主快照标签']]);
  handle.dispose();
});

test('dispose cancels pending hydration before a late label is sent', async () => {
  let resolveEvents: ((events: readonly SessionLikeEvent[]) => void) | undefined;
  const pending = {
    id: 'pending-child',
    readEvents: () =>
      new Promise<readonly SessionLikeEvent[]>((resolve) => {
        resolveEvents = resolve;
      }),
  };
  const { handle, synced } = harness({ sessions: { [pending.id]: pending } });
  handle.remember('cn', pending.id);
  handle.dispose();
  resolveEvents?.([descriptor('销毁后的标签')]);
  await flush();
  assert.deepEqual(synced, []);
});

test('log read failures are reported once without throwing or syncing a title', async () => {
  const warnings: unknown[][] = [];
  const failing = {
    id: 'failing-child',
    readEvents: async () => {
      throw new Error('read failed');
    },
  };
  const { handle, synced } = harness({
    sessions: { [failing.id]: failing },
    logger: { warn: (...args: unknown[]) => warnings.push(args) },
  });
  handle.remember('cn', failing.id);
  await flush();
  assert.deepEqual(synced, []);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.[0], 'dsh-qwenwork-connect: 读取子智能体会话标题失败');

  // The failed read is not retried on every later model step.
  handle.remember('cn', failing.id);
  await flush();
  assert.equal(warnings.length, 1);
  handle.dispose();
});
