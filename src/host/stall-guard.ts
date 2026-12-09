/**
 * Configurable auto-continue guard backed strictly by DSH `ctx.sessionProjections`.
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { z } from 'zod';
import { readPluginConfig } from './config.js';
import type {
  AgentLike,
  HostContext,
  LoggerLike,
  OptionalSessionProjectionHandle,
  SessionLikeEvent,
} from './dsh-services.js';
import { detectStall } from './stall-detector.js';

const STALL_PROJECTION_KEY = 'qwenwork.stallGuard';
const STALL_STEER_SOURCE_KIND = 'qwenwork-stall-continue';

export interface StallProjectionState {
  readonly stopped: boolean;
  readonly currentTurn: number | null;
  readonly sessionContinues: number;
  readonly lastTurn: number | null;
  readonly lastTurnContinues: number;
  readonly lastAssistant: {
    readonly turn: number | null;
    readonly provider: string | null;
    readonly text: string;
    readonly toolCallCount: number;
  } | null;
}

const StallProjectionStateSchema = z.object({
  stopped: z.boolean(),
  currentTurn: z.number().nullable(),
  sessionContinues: z.number(),
  lastTurn: z.number().nullable(),
  lastTurnContinues: z.number(),
  lastAssistant: z
    .object({
      turn: z.number().nullable(),
      provider: z.string().nullable(),
      text: z.string(),
      toolCallCount: z.number(),
    })
    .nullable(),
});

function initStallProjection(): StallProjectionState {
  return {
    stopped: false,
    currentTurn: null,
    sessionContinues: 0,
    lastTurn: null,
    lastTurnContinues: 0,
    lastAssistant: null,
  };
}

function foldStallEvent(
  state: StallProjectionState,
  event: SessionLikeEvent,
): StallProjectionState {
  const data = event.data;
  if (!data) return state;

  if (event.type === 'turn/start') {
    if (typeof data.turn !== 'number' || data.turn === state.currentTurn) return state;
    return {
      ...state,
      stopped: false,
      currentTurn: data.turn,
    };
  }

  if (event.type === 'message/user') {
    const source =
      typeof data.source === 'object' && data.source !== null
        ? (data.source as Record<string, unknown>)
        : null;
    if (source?.kind === STALL_STEER_SOURCE_KIND) {
      const sameTurn = state.lastTurn === state.currentTurn;
      return {
        ...state,
        sessionContinues: state.sessionContinues + 1,
        lastTurn: state.currentTurn,
        lastTurnContinues: sameTurn ? state.lastTurnContinues + 1 : 1,
      };
    }
    return {
      ...state,
      stopped: false,
      lastTurnContinues: 0,
    };
  }

  if (event.type === 'message/assistant') {
    const content = Array.isArray(data.content) ? data.content : [];
    const textParts: string[] = [];
    let toolCallCount = 0;
    for (const block of content) {
      if (typeof block !== 'object' || block === null) continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === 'text' && typeof rec.text === 'string') textParts.push(rec.text);
      else if (rec.type === 'tool-call') toolCallCount += 1;
    }
    const provider = typeof data.provider === 'string' ? data.provider : null;
    return {
      ...state,
      lastAssistant: {
        turn: state.currentTurn,
        provider,
        text: textParts.join(''),
        toolCallCount,
      },
    };
  }

  if (event.type === 'turn/abort' || event.type === 'turn/error') {
    if (state.stopped) return state;
    return { ...state, stopped: true };
  }

  return state;
}

export function installStallGuard(
  ctx: HostContext,
  options: {
    readonly rawConfig: unknown;
    readonly providers: readonly string[];
    readonly logger?: LoggerLike;
  },
): () => void {
  const registry = ctx.get?.<NonNullable<HostContext['sessionProjections']>>('sessionProjections');
  if (registry === undefined) {
    return () => undefined;
  }

  const ownedProviders = new Set(options.providers);
  let disposed = false;
  let handle: OptionalSessionProjectionHandle<StallProjectionState> | null = null;

  void Promise.resolve(
    registry.register<StallProjectionState>({
      key: STALL_PROJECTION_KEY,
      stateVersion: 1,
      stateSchema: StallProjectionStateSchema,
      init: initStallProjection,
      apply: foldStallEvent,
    }),
  )
    .then((registered) => {
      if (disposed) {
        void registered.dispose().catch(() => undefined);
      } else {
        handle = registered;
      }
    })
    .catch((error) => {
      options.logger?.warn?.('dsh-qwenwork-connect: stall-guard projection 注册失败', error);
    });

  const off = ctx.on('agent/turn-end', (agent: AgentLike) => {
    if (disposed || handle === null || agent?.session === undefined) return;
    const cfg = readPluginConfig(options.rawConfig).stallGuard;
    if (!cfg.enabled || cfg.maxContinues <= 0) return;

    const inbox = agent.inbox;
    if ((inbox?.nextTurn?.length ?? 0) > 0 || (inbox?.nextStep?.length ?? 0) > 0) return;

    const state = handle.stateOf(agent.session);
    if (state.stopped || state.lastAssistant === null) return;
    if (state.lastAssistant.provider === null || !ownedProviders.has(state.lastAssistant.provider)) {
      return;
    }

    const turnContinues = state.lastTurn === state.currentTurn ? state.lastTurnContinues : 0;
    if (turnContinues >= cfg.maxContinues) return;

    const result = detectStall(state.lastAssistant.text, state.lastAssistant.toolCallCount);
    if (!result.stalled) return;

    agent.steer(
      createUserMessage({
        content: [{ type: 'text', text: '请直接执行你刚才提到的下一步操作，不要只停留在口头说明。' }],
        source: { kind: STALL_STEER_SOURCE_KIND } as never,
      }),
    );
  });

  return () => {
    disposed = true;
    off();
    if (handle !== null) {
      const h = handle;
      handle = null;
      void h.dispose().catch(() => undefined);
    }
  };
}
