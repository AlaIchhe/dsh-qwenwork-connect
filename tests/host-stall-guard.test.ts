import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type HostContext,
  installStallGuard,
  type StallProjectionState,
} from 'dsh-qwenwork-connect';

interface FakeProjectionUnit {
  readonly stateVersion: number;
  readonly stateSchema: { parse: (value: unknown) => StallProjectionState };
  readonly init: () => StallProjectionState;
  readonly apply: (
    state: StallProjectionState,
    event: { type: string; data?: Record<string, unknown> },
  ) => StallProjectionState;
}

function guardHarness() {
  let definition: FakeProjectionUnit | undefined;
  let state: StallProjectionState | undefined;
  let disposed = 0;
  const callbacks = new Map<string, (payload: unknown) => void>();
  const messages: Array<{ source: { kind: string } }> = [];
  const config = { enabled: true, maxContinues: 1 };
  const agent = {
    session: {},
    inbox: { nextTurn: [] as unknown[], nextStep: [] as unknown[] },
    steer: (message: unknown) => {
      messages.push(message as { source: { kind: string } });
    },
  };
  const fakeCtx = {
    get: () => ({
      async register(unit: FakeProjectionUnit) {
        definition = unit;
        state = unit.init();
        return {
          stateOf: () => state!,
          async dispose() {
            disposed += 1;
          },
        };
      },
    }),
    on(event: string, fn: (payload: unknown) => void) {
      callbacks.set(event, fn);
      return () => {
        callbacks.delete(event);
      };
    },
    effect: () => undefined,
  } as unknown as HostContext;

  const dispose = installStallGuard(fakeCtx, {
    providers: ['qwenwork'],
    rawConfig: { stallGuard: { get: () => config } },
  });

  const event = (type: string, data: Record<string, unknown>) => {
    state = definition!.apply(state!, { type, data });
  };
  const stop = (turn: number, signal = new AbortController().signal) => {
    callbacks.get('agent/turn-stopping')?.({ agent, turn, signal });
  };
  const assistant = (turn: number, options: Record<string, unknown> = {}) =>
    event('assistant/message', {
      turn,
      message: {
        source: { kind: 'model', provider: 'qwenwork' },
        content: [{ type: 'text', text: '我将检查配置。' }],
      },
      ...options,
    });

  return {
    agent,
    config,
    dispose,
    messages,
    callbacks,
    event,
    stop,
    assistant,
    get disposed() {
      return disposed;
    },
    checkpoint() {
      assert.equal(definition!.stateVersion, 2);
      state = definition!.stateSchema.parse(structuredClone(state));
    },
  };
}

test('stall guard consumes steering across turns and checkpoints until fresh user input', async () => {
  const h = guardHarness();
  await Promise.resolve();
  assert.equal(h.callbacks.has('agent/turn-stopping'), true);
  assert.equal(h.callbacks.has('agent/turn-end'), false);

  h.event('turn/start', { turn: 1 });
  h.assistant(1);
  h.stop(1);
  assert.equal(h.messages.length, 1);
  assert.equal(h.messages[0]?.source.kind, 'qwenwork-stall-continue');

  h.event('turn/end', { turn: 1, reason: { kind: 'completed' } });
  h.event('turn/start', { turn: 2 });
  h.event('user/message', h.messages[0] as unknown as Record<string, unknown>);
  h.event('user/message', { source: { kind: 'time-context' } });
  h.checkpoint();
  h.assistant(2);
  h.stop(2);
  assert.equal(h.messages.length, 1);

  h.event('turn/start', { turn: 3 });
  h.event('user/message', { source: { kind: 'user' } });
  h.stop(3);
  assert.equal(h.messages.length, 1);
  h.assistant(3);
  h.stop(3);
  assert.equal(h.messages.length, 2);

  h.dispose();
  h.dispose();
  assert.equal(h.disposed, 1);
  assert.equal(h.callbacks.size, 0);
});

test('stall guard ignores stale, stopped, interrupted, pending, or unrelated work', async () => {
  const h = guardHarness();
  await Promise.resolve();
  let turn = 0;
  function start() {
    h.event('turn/start', { turn: ++turn });
    h.assistant(turn);
  }
  start();
  h.event('turn/start', { turn: ++turn });
  h.stop(turn);
  h.assistant(turn - 1);
  h.stop(turn);

  start();
  h.stop(turn, AbortSignal.abort());

  for (const [type, extra] of [
    ['turn/end', { reason: { kind: 'aborted' } }],
    ['turn/end', { reason: { kind: 'error' } }],
    ['turn/end', { reason: { kind: 'completed' } }],
    ['assistant/attempt', {}],
    ['step/start', {}],
  ] as const) {
    start();
    h.event(type, { turn, ...extra });
    h.stop(turn);
  }

  start();
  h.assistant(turn, { interrupted: true });
  h.stop(turn);

  for (const key of ['nextTurn', 'nextStep'] as const) {
    start();
    h.agent.inbox = { nextTurn: [], nextStep: [], [key]: [{}] };
    h.stop(turn);
  }
  h.agent.inbox = { nextTurn: [], nextStep: [] };

  const cases: ReadonlyArray<readonly [string, string, boolean]> = [
    ['other', '我将检查配置。', false],
    ['qwenwork', '我将检查配置，可以吗？', false],
    ['qwenwork', '我将检查配置。', true],
  ];
  for (const [provider, text, tool] of cases) {
    start();
    const content: Array<Record<string, unknown>> = [{ type: 'text', text }];
    if (tool) content.push({ type: 'tool-call' });
    h.assistant(turn, { message: { source: { kind: 'model', provider }, content } });
    h.stop(turn);
  }

  start();
  h.config.enabled = false;
  h.stop(turn);
  assert.equal(h.messages.length, 0);
  h.dispose();
});

test('early disposal releases a pending projection handle', async () => {
  const pending = guardHarness();
  pending.dispose();
  await Promise.resolve();
  assert.equal(pending.disposed, 1);
});
