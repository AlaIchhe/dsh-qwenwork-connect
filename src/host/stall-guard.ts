/**
 * Auto-continue at the DSH `agent/turn-stopping` boundary, using only
 * committed session events folded through `ctx.sessionProjections`.
 */

import { type AssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-llm/types';
import type { SessionEvent } from '@deepseek-ai/dsh-session';
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection';
import { z } from 'zod';
import type { LoggerLike } from '../shared/logger.js';
import { readPluginConfig } from './config.js';
import type { HostContext } from './dsh-services.js';
import { detectStall } from './stall-detector.js';

const STALL_PROJECTION_KEY = 'qwenwork.stallGuard';
const STALL_STEER_SOURCE_KIND = 'qwenwork-stall-continue';

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    [STALL_STEER_SOURCE_KIND]: { kind: typeof STALL_STEER_SOURCE_KIND };
  }
}

// Keep just the candidate provider, not the assistant transcript, in checkpoints.
const StallProjectionStateSchema: z.ZodType<StallProjectionState> = z.object({
  turn: z.number().nullable(),
  continues: z.number(),
  stalledProvider: z.string().nullable(),
});

export interface StallProjectionState {
  readonly turn: number | null;
  readonly continues: number;
  readonly stalledProvider: string | null;
}

function initStallProjection(): StallProjectionState {
  return { turn: null, continues: 0, stalledProvider: null };
}

function stalledProviderOf(message: AssistantMessage): string | null {
  const provider = message.source.provider;
  const parts: string[] = [];
  let toolCalls = 0;
  for (const block of message.content) {
    if (block.type === 'tool-call') toolCalls += 1;
    if (block.type === 'text') parts.push(block.text);
  }
  return detectStall(parts.join(''), toolCalls).stalled ? provider : null;
}

function foldStallEvent(state: StallProjectionState, event: SessionEvent): StallProjectionState {
  switch (event.type) {
    case 'turn/start':
      return event.data.turn === state.turn
        ? state
        : { ...state, turn: event.data.turn, stalledProvider: null };
    case 'user/message': {
      // Only real user input resets the chain; synthetic reminders do not replenish budget.
      const kind = event.data.source.kind;
      const continues =
        kind === 'user'
          ? 0
          : kind === STALL_STEER_SOURCE_KIND
            ? state.continues + 1
            : state.continues;
      return state.stalledProvider === null && continues === state.continues
        ? state
        : { ...state, continues, stalledProvider: null };
    }
    case 'turn/end':
      if (state.turn === null || event.data.turn !== state.turn) return state;
      return { ...state, turn: null, stalledProvider: null };
    case 'assistant/message': {
      if (state.turn === null || event.data.turn !== state.turn) return state;
      const provider =
        event.data.interrupted === true ? null : stalledProviderOf(event.data.message);
      return provider === state.stalledProvider ? state : { ...state, stalledProvider: provider };
    }
    case 'step/start':
    case 'assistant/attempt':
      if (state.turn === null || event.data.turn !== state.turn) return state;
      return state.stalledProvider === null ? state : { ...state, stalledProvider: null };
    default:
      return state;
  }
}

export function installStallGuard(
  ctx: HostContext,
  options: {
    readonly rawConfig: unknown;
    readonly providers: readonly string[];
    readonly logger?: LoggerLike;
  },
): () => void {
  const registry = ctx.get('sessionProjections');
  if (registry === undefined) return () => undefined;

  const ownedProviders = new Set(options.providers);
  let disposed = false;
  let handle: ProjectionHandle<StallProjectionState> | null = null;
  void registry
    .register<typeof STALL_PROJECTION_KEY, StallProjectionState>({
      key: STALL_PROJECTION_KEY,
      stateVersion: 2,
      stateSchema: StallProjectionStateSchema,
      init: initStallProjection,
      apply: foldStallEvent,
    })
    .then((registered) => {
      if (disposed) return registered.dispose();
      handle = registered;
    })
    .catch((error) => {
      options.logger?.warn?.('dsh-qwenwork-connect: stall-guard projection 注册失败', error);
    });

  const off = ctx.on('agent/turn-stopping', ({ agent, turn, signal }) => {
    if (disposed || !handle) return;
    const state = handle.stateOf(agent.session);
    if (state.turn === null || state.turn !== turn) return;
    if (!state.stalledProvider || !ownedProviders.has(state.stalledProvider)) return;
    if (signal.aborted || agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.length > 0) {
      return;
    }
    const cfg = readPluginConfig(options.rawConfig).stallGuard;
    if (!cfg.enabled || state.continues >= cfg.maxContinues) return;
    agent.steer(
      createUserMessage({
        content: [
          { type: 'text', text: '请直接执行你刚才提到的下一步操作，不要只停留在口头说明。' },
        ],
        source: { kind: STALL_STEER_SOURCE_KIND },
      }),
    );
  });

  return () => {
    if (disposed) return;
    disposed = true;
    off();
    void handle?.dispose().catch(() => undefined);
    handle = null;
  };
}
