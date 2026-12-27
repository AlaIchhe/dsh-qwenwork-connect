/**
 * Auto-continue at the DSH `agent/turn-stopping` boundary, using only
 * committed session events folded through `ctx.sessionProjections`.
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type {} from '@deepseek-ai/dsh-llm/types';
import { z } from 'zod';
import { isRecord } from '../protocol/http.js';
import { readPluginConfig } from './config.js';
import type {
  AgentLike,
  HostContext,
  LoggerLike,
  OptionalSessionProjectionHandle,
  OptionalSessionProjectionRegistry,
  SessionLikeEvent,
} from './dsh-services.js';
import { detectStall } from './stall-detector.js';

const STALL_PROJECTION_KEY = 'qwenwork.stallGuard';
const STALL_STEER_SOURCE_KIND = 'qwenwork-stall-continue';

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    [STALL_STEER_SOURCE_KIND]: { kind: typeof STALL_STEER_SOURCE_KIND };
  }
}

// Keep just the candidate provider, not the assistant transcript, in checkpoints.
const StallProjectionStateSchema = z.object({
  turn: z.number().nullable(),
  continues: z.number(),
  stalledProvider: z.string().nullable(),
});

export type StallProjectionState = Readonly<z.infer<typeof StallProjectionStateSchema>>;

function initStallProjection(): StallProjectionState {
  return { turn: null, continues: 0, stalledProvider: null };
}

function stalledProviderOf(message: unknown): string | null {
  if (!isRecord(message) || !Array.isArray(message.content)) return null;
  const source = message.source;
  const provider = isRecord(source) ? source.provider : undefined;
  if (typeof provider !== 'string') return null;
  const parts: string[] = [];
  let toolCalls = 0;
  for (const block of message.content) {
    if (!isRecord(block)) continue;
    if (block.type === 'tool-call') toolCalls += 1;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return detectStall(parts.join(''), toolCalls).stalled ? provider : null;
}

function foldStallEvent(
  state: StallProjectionState,
  event: SessionLikeEvent,
): StallProjectionState {
  const data = event.data;
  if (!data) return state;

  if (event.type === 'turn/start') {
    if (typeof data.turn !== 'number' || data.turn === state.turn) return state;
    return { ...state, turn: data.turn, stalledProvider: null };
  }

  if (event.type === 'user/message') {
    // Only real user input resets the chain; synthetic reminders do not replenish budget.
    const kind = isRecord(data.source) ? data.source.kind : undefined;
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

  if (state.turn === null || (data.turn !== undefined && data.turn !== state.turn)) {
    return state;
  }

  if (event.type === 'turn/end' || event.type === 'turn/abort' || event.type === 'turn/error') {
    return { ...state, turn: null, stalledProvider: null };
  }

  if (event.type === 'assistant/message') {
    const provider = data.interrupted === true ? null : stalledProviderOf(data.message);
    return provider === state.stalledProvider ? state : { ...state, stalledProvider: provider };
  }

  if (
    state.stalledProvider !== null &&
    (event.type === 'step/start' || event.type === 'assistant/attempt')
  ) {
    return { ...state, stalledProvider: null };
  }

  return state;
}

interface TurnStoppingPayload {
  readonly agent: AgentLike;
  readonly turn?: number;
  readonly signal?: AbortSignal;
}

export function installStallGuard(
  ctx: HostContext,
  options: {
    readonly rawConfig: unknown;
    readonly providers: readonly string[];
    readonly logger?: LoggerLike;
  },
): () => void {
  const registry = ctx.get<OptionalSessionProjectionRegistry>('sessionProjections');
  if (registry === undefined) return () => undefined;

  const ownedProviders = new Set(options.providers);
  let disposed = false;
  let handle: OptionalSessionProjectionHandle<StallProjectionState> | null = null;
  void registry
    .register<StallProjectionState>({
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

  const off = ctx.on('agent/turn-stopping', ({ agent, turn, signal }: TurnStoppingPayload) => {
    if (disposed || !handle || agent?.session === undefined) return;
    const state = handle.stateOf(agent.session);
    if (state.turn === null || (turn !== undefined && state.turn !== turn)) return;
    if (!state.stalledProvider || !ownedProviders.has(state.stalledProvider)) return;
    const inbox = agent.inbox;
    if (
      signal?.aborted ||
      (inbox?.nextTurn?.length ?? 0) > 0 ||
      (inbox?.nextStep?.length ?? 0) > 0
    ) {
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
