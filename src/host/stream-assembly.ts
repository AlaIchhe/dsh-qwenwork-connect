/** Convert protocol-neutral driver events to DSH blocks; no runtime or I/O dependencies. */
import {
  EMPTY_RESPONSE_CODE,
  type FinishReason,
  LlmError,
  ProviderRequestId,
  type ProviderTraceId,
  type StreamChunk,
  ToolCallId,
} from '@deepseek-ai/dsh-llm';
import type {
  DriverFinishReason,
  DriverStreamEvent,
  NormalizedUsage,
} from '../protocol/drivers/types.js';
import { type ClassifiedUpstreamFailure, classifyUpstreamFailure } from '../protocol/errors.js';

export interface UpstreamIdentity {
  readonly requestId?: string;
  readonly traceId?: string;
}

export interface LlmResponseIdentity {
  readonly requestId?: ProviderRequestId;
  readonly traceId?: ProviderTraceId;
}

export function toLlmIdentity(identity?: UpstreamIdentity): LlmResponseIdentity {
  if (identity === undefined) return {};
  return {
    ...(identity.requestId ? { requestId: ProviderRequestId(identity.requestId) } : {}),
    ...(identity.traceId ? { traceId: identity.traceId as ProviderTraceId } : {}),
  };
}

export function upstreamLlmError(
  failure: ClassifiedUpstreamFailure,
  identity?: UpstreamIdentity,
): LlmError {
  return new LlmError(failure.message, failure.llmCode, {
    status: failure.status,
    ...(failure.retryAfterMs !== undefined &&
    Number.isFinite(failure.retryAfterMs) &&
    failure.retryAfterMs > 0
      ? { providerRetryAfterMs: failure.retryAfterMs }
      : {}),
    ...toLlmIdentity(identity),
  });
}

interface StreamSummary {
  readonly outputChars: number;
  readonly thinkingChars: number;
  readonly toolCalls: number;
  readonly finish: Extract<StreamChunk, { type: 'finish' }>;
}

interface TextBlock {
  readonly index: number;
  readonly type: 'reasoning' | 'text';
  text: string;
}

function* closeText(block: TextBlock | null): Generator<StreamChunk> {
  if (block === null) return;
  yield {
    type: 'block-end',
    index: block.index,
    block: { type: block.type, text: block.text },
  };
}

export async function* assembleStream(
  events: AsyncIterable<DriverStreamEvent>,
  upstreamIdentity: UpstreamIdentity | undefined,
  onFirstContent: () => void,
): AsyncGenerator<StreamChunk, StreamSummary> {
  const identity = toLlmIdentity(upstreamIdentity);
  let outputChars = 0;
  let thinkingChars = 0;
  let nextBlockIndex = 0;
  let current: TextBlock | null = null;
  const toolBlocks = new Map<
    number,
    { blockIndex: number; id?: string; name: string; args: string }
  >();

  let latestUsage: NormalizedUsage | null = null;
  let finishReason: DriverFinishReason | null = null;
  let replayState: unknown;

  for await (const event of events) {
    if (event.kind === 'error') {
      const afterOutput = outputChars > 0 || thinkingChars > 0 || toolBlocks.size > 0;
      const failure = classifyUpstreamFailure(event.error, { afterOutput });
      throw upstreamLlmError(failure, upstreamIdentity);
    }

    if (event.kind === 'usage') {
      latestUsage = event.usage;
      continue;
    }

    if (event.kind === 'finish') {
      finishReason = event.reason;
      if (event.replayState !== undefined) {
        replayState = event.replayState;
      }
      continue;
    }

    if (event.kind === 'reasoning-delta' || event.kind === 'text-delta') {
      const type: TextBlock['type'] = event.kind === 'reasoning-delta' ? 'reasoning' : 'text';
      if (current === null || current.type !== type) {
        yield* closeText(current);
        current = { index: nextBlockIndex++, type, text: '' };
        yield { type: 'block-start', index: current.index, blockType: type };
      }
      current.text += event.text;
      if (type === 'text') {
        if (outputChars === 0 && event.text.length > 0) onFirstContent();
        outputChars += event.text.length;
      } else {
        thinkingChars += event.text.length;
      }
      yield { type: event.kind, index: current.index, text: event.text };
      continue;
    }

    if (event.kind === 'tool-call-delta') {
      yield* closeText(current);
      current = null;
      let slot = toolBlocks.get(event.slotIndex);
      if (slot === undefined) {
        slot = { blockIndex: nextBlockIndex++, name: '', args: '' };
        toolBlocks.set(event.slotIndex, slot);
        yield { type: 'block-start', index: slot.blockIndex, blockType: 'tool-call' };
      }
      // DSH requires the same ID on every delta and the terminal block. Buffer
      // the prefix until a driver sends the ID instead of inventing one early.
      const first = !slot.id;
      if (!slot.id) slot.id = event.id;
      slot.name += event.name ?? '';
      slot.args += event.argumentsDelta;
      if (!slot.id) continue;
      const name = first ? slot.name : event.name;
      yield {
        type: 'tool-call-delta',
        index: slot.blockIndex,
        id: ToolCallId(slot.id),
        ...(name ? { name } : {}),
        argumentsDelta: first ? slot.args : event.argumentsDelta,
      };
    }
  }

  yield* closeText(current);
  for (const [slotIndex, slot] of toolBlocks) {
    if (!slot.id) {
      slot.id = `call_${slotIndex}_${Date.now().toString(36)}`;
      yield {
        type: 'tool-call-delta',
        index: slot.blockIndex,
        id: ToolCallId(slot.id),
        ...(slot.name ? { name: slot.name } : {}),
        argumentsDelta: slot.args,
      };
    }
    yield {
      type: 'block-end',
      index: slot.blockIndex,
      block: {
        type: 'tool-call',
        id: ToolCallId(slot.id),
        name: slot.name,
        arguments: slot.args === '' ? '{}' : slot.args,
      },
    };
  }

  const hasOutput = outputChars > 0 || toolBlocks.size > 0;
  if (finishReason === null && !hasOutput) {
    throw new LlmError(
      `Upstream stream ended without finish or content (thinking ${thinkingChars} chars)`,
      'STREAM_CLOSED',
      identity,
    );
  }
  if (!hasOutput && thinkingChars === 0) {
    throw new LlmError('QwenWork returned an empty response', EMPTY_RESPONSE_CODE, identity);
  }

  if (latestUsage !== null) {
    yield { type: 'usage', usage: latestUsage };
  }

  const finalReason: FinishReason =
    finishReason === 'tool-calls' || (toolBlocks.size > 0 && finishReason === 'stop')
      ? { kind: 'tool-calls' }
      : finishReason === 'max-tokens' || finishReason === null
        ? { kind: 'max-tokens' }
        : { kind: 'stop' };
  return {
    outputChars,
    thinkingChars,
    toolCalls: toolBlocks.size,
    finish: {
      type: 'finish',
      reason: finalReason,
      ...(replayState !== undefined ? { replayState: { response: replayState } } : {}),
      ...identity,
    },
  };
}
