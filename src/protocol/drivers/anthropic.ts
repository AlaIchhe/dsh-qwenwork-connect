/**
 * Native Anthropic Messages API driver (`/v1/messages`)
 * for QwenWork MaaS models whose `chat-modes-v2` format is `anthropic/messages`.
 *
 * Features:
 * - Native ephemeral prompt caching breakpoints (`cache_control`) on system, tools, and history
 * - Adaptive thinking + `output_config.effort` (or `thinking: { type: "disabled" }` for `none`)
 * - Native multimodal base64 image blocks in both user and tool_result turns
 * - Disjoint DSH TokenUsage accounting
 */

import { DEFAULT_MAX_OUTPUT_TOKENS } from '../../shared/sites.js';
import { asNonEmptyString, isRecord } from '../http.js';
import type { SseEvent } from '../sse.js';
import {
  applySampling,
  filledString,
  finishEvent,
  imageParts,
  joinText,
  mapContentParts,
  modelDefaults,
  parseJsonRecord,
  replayList,
  toNonNegInt,
  toolCallDelta,
  upstreamErrorEvent,
} from './common.js';
import type {
  DriverContentPart,
  DriverFinishReason,
  DriverMessage,
  DriverStreamEvent,
  DriverStreamParser,
  ProtocolDriver,
} from './types.js';

export const ANTHROPIC_MESSAGES_PATH = '/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';

const PROTECTED_KEYS = new Set([
  'model',
  'messages',
  'system',
  'tools',
  'stream',
  'max_tokens',
  'thinking',
  'output_config',
  'reasoning_effort',
]);

type AnthropicThinkingReplayBlock =
  | { type: 'thinking'; thinking: string; signature: string }
  | { type: 'redacted_thinking'; data: string };

type AnthropicInputBlock =
  | { type: 'text'; text: string; cache_control?: { type: 'ephemeral' } }
  | {
      type: 'image';
      source: { type: 'base64'; media_type: string; data: string };
      cache_control?: { type: 'ephemeral' };
    };

type AnthropicContentBlock =
  | AnthropicThinkingReplayBlock
  | AnthropicInputBlock
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | {
      type: 'tool_result';
      tool_use_id: string;
      content: string | AnthropicInputBlock[];
      is_error?: boolean;
      cache_control?: { type: 'ephemeral' };
    };

interface AnthropicReplayPayload {
  readonly protocol: 'anthropic/messages';
  readonly blocks: readonly AnthropicThinkingReplayBlock[];
}

interface AnthropicSystemBlock {
  type: 'text';
  text: string;
  cache_control?: { type: 'ephemeral' };
}

function extractAnthropicThinkingBlocks(
  replayState: unknown,
): readonly AnthropicThinkingReplayBlock[] {
  const out: AnthropicThinkingReplayBlock[] = [];
  for (const item of replayList(replayState, 'anthropic/messages', 'blocks') ?? []) {
    if (!isRecord(item)) continue;
    if (item.type === 'thinking' && typeof item.thinking === 'string') {
      const signature = filledString(item.signature);
      if (signature !== undefined) {
        out.push({ type: 'thinking', thinking: item.thinking, signature });
      }
    } else if (item.type === 'redacted_thinking') {
      const data = filledString(item.data);
      if (data !== undefined) out.push({ type: 'redacted_thinking', data });
    }
  }
  return out;
}

interface AnthropicMessage {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

function encodeContentParts(parts: readonly DriverContentPart[]): AnthropicInputBlock[] {
  return mapContentParts<AnthropicInputBlock>(
    parts,
    (text) => ({ type: 'text', text }),
    (part) => ({
      type: 'image',
      source: { type: 'base64', media_type: part.mediaType, data: part.base64Data },
    }),
  );
}

function encodeMessages(messages: readonly DriverMessage[]): {
  readonly systemBlocks: AnthropicSystemBlock[];
  readonly anthropicMessages: AnthropicMessage[];
} {
  const systemBlocks: AnthropicSystemBlock[] = [];
  const anthropicMessages: AnthropicMessage[] = [];

  const pushRole = (role: 'user' | 'assistant', blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return;
    const prev = anthropicMessages[anthropicMessages.length - 1];
    if (prev !== undefined && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      anthropicMessages.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.text !== '') {
        systemBlocks.push({ type: 'text', text: msg.text });
      }
      continue;
    }

    if (msg.role === 'user') {
      pushRole('user', encodeContentParts(msg.parts));
      continue;
    }

    if (msg.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = [...extractAnthropicThinkingBlocks(msg.replayState)];
      if (msg.text !== '') blocks.push({ type: 'text', text: msg.text });
      for (const tc of msg.toolCalls) {
        const input = parseJsonRecord(tc.arguments) ?? {};
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input });
      }
      pushRole('assistant', blocks);
      continue;
    }

    if (msg.role === 'tool') {
      const content =
        imageParts(msg.parts).length > 0 ? encodeContentParts(msg.parts) : joinText(msg.parts);

      const result: AnthropicContentBlock = {
        type: 'tool_result',
        tool_use_id: msg.toolCallId,
        content,
        ...(msg.isError === true ? { is_error: true } : {}),
      };
      pushRole('user', [result]);
    }
  }

  // Place ephemeral prompt cache breakpoints (<= 4 total including last tool):
  // 1) Last system block
  if (systemBlocks.length > 0) {
    systemBlocks[systemBlocks.length - 1]!.cache_control = { type: 'ephemeral' };
  }
  // 2) Up to the last 2 user turns' last eligible blocks (sliding-window cache hits)
  let userBreakpoints = 0;
  for (let i = anthropicMessages.length - 1; i >= 0 && userBreakpoints < 2; i -= 1) {
    const msg = anthropicMessages[i]!;
    const lastBlock = msg.content[msg.content.length - 1];
    if (msg.role !== 'user' || lastBlock === undefined) continue;
    if (
      lastBlock.type === 'text' ||
      lastBlock.type === 'image' ||
      lastBlock.type === 'tool_result'
    ) {
      lastBlock.cache_control = { type: 'ephemeral' };
      userBreakpoints += 1;
    }
  }

  return { systemBlocks, anthropicMessages };
}

function mapStopReason(raw: string | null, hadToolCalls: boolean): DriverFinishReason {
  if (raw === 'tool_use') return 'tool-calls';
  if (raw === 'max_tokens') return 'max-tokens';
  if (hadToolCalls && raw === 'end_turn') return 'tool-calls';
  return 'stop';
}

class AnthropicStreamParser implements DriverStreamParser {
  private readonly toolSlots = new Map<number, number>();
  private readonly thinkingBlocks = new Map<number, AnthropicThinkingReplayBlock>();
  private nextToolSlot = 0;
  private startInputTokens = 0;
  private startCacheRead = 0;
  private startCacheWrite = 0;
  private sawToolUse = false;

  private buildReplayState(): AnthropicReplayPayload | undefined {
    const blocks = [...this.thinkingBlocks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, block]) => ({ ...block }))
      .filter(
        (block) =>
          (block.type === 'thinking' && block.signature !== '') ||
          (block.type === 'redacted_thinking' && block.data !== ''),
      );
    return blocks.length > 0 ? { protocol: 'anthropic/messages', blocks } : undefined;
  }

  push(event: SseEvent): DriverStreamEvent[] {
    const parsed = parseJsonRecord(event.data);
    if (parsed === null) return [];

    const type = asNonEmptyString(parsed.type) ?? event.event ?? '';

    if (type === 'ping' || type === 'message_stop' || type === 'content_block_stop') {
      return [];
    }

    if (type === 'error') {
      return [upstreamErrorEvent(event.data)];
    }

    if (type === 'message_start') {
      const msg = isRecord(parsed.message) ? parsed.message : null;
      const usage = isRecord(msg?.usage) ? msg.usage : null;
      if (usage !== null) {
        this.startInputTokens = toNonNegInt(usage.input_tokens) ?? 0;
        this.startCacheRead = toNonNegInt(usage.cache_read_input_tokens) ?? 0;
        this.startCacheWrite = toNonNegInt(usage.cache_creation_input_tokens) ?? 0;
      }
      return [];
    }

    if (type === 'content_block_start') {
      const block = isRecord(parsed.content_block) ? parsed.content_block : null;
      const index = toNonNegInt(parsed.index);
      if (block !== null && index !== undefined) {
        if (block.type === 'thinking') {
          this.thinkingBlocks.set(index, {
            type: 'thinking',
            thinking: typeof block.thinking === 'string' ? block.thinking : '',
            signature: typeof block.signature === 'string' ? block.signature : '',
          });
          return [];
        }
        const redacted = filledString(block.data);
        if (block.type === 'redacted_thinking' && redacted !== undefined) {
          this.thinkingBlocks.set(index, { type: 'redacted_thinking', data: redacted });
          return [];
        }
        if (block.type === 'tool_use') {
          const slotIndex = this.nextToolSlot++;
          this.toolSlots.set(index, slotIndex);
          this.sawToolUse = true;
          const id = asNonEmptyString(block.id) ?? undefined;
          const name = asNonEmptyString(block.name) ?? undefined;
          return [toolCallDelta(slotIndex, id, name, '')];
        }
      }
      return [];
    }

    if (type === 'content_block_delta') {
      const delta = isRecord(parsed.delta) ? parsed.delta : null;
      if (delta === null) return [];
      const deltaType = asNonEmptyString(delta.type);
      const index = toNonNegInt(parsed.index);

      const thinking = filledString(delta.thinking);
      if (deltaType === 'thinking_delta' && thinking !== undefined) {
        if (index !== undefined) {
          const existing = this.thinkingBlocks.get(index);
          if (existing?.type === 'thinking') existing.thinking += thinking;
          else this.thinkingBlocks.set(index, { type: 'thinking', thinking, signature: '' });
        }
        return [{ kind: 'reasoning-delta', text: thinking }];
      }
      if (
        deltaType === 'signature_delta' &&
        typeof delta.signature === 'string' &&
        index !== undefined
      ) {
        const existing = this.thinkingBlocks.get(index);
        if (existing?.type === 'thinking') existing.signature += delta.signature;
        return [];
      }
      const text = filledString(delta.text);
      if (deltaType === 'text_delta' && text !== undefined) {
        return [{ kind: 'text-delta', text }];
      }
      if (deltaType === 'input_json_delta' && typeof delta.partial_json === 'string') {
        const slotIndex = index !== undefined ? this.toolSlots.get(index) : undefined;
        if (slotIndex !== undefined)
          return [toolCallDelta(slotIndex, undefined, undefined, delta.partial_json)];
      }
      return [];
    }

    if (type === 'message_delta') {
      const out: DriverStreamEvent[] = [];
      const usage = isRecord(parsed.usage) ? parsed.usage : null;
      if (usage !== null) {
        const inputTokens = toNonNegInt(usage.input_tokens) ?? this.startInputTokens;
        const outputTokens = toNonNegInt(usage.output_tokens) ?? 0;
        const cacheRead = toNonNegInt(usage.cache_read_input_tokens) ?? this.startCacheRead;
        const cacheWrite = toNonNegInt(usage.cache_creation_input_tokens) ?? this.startCacheWrite;
        out.push({
          kind: 'usage',
          usage: {
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + cacheRead + cacheWrite + outputTokens,
            ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
            ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
          },
        });
      }
      const delta = isRecord(parsed.delta) ? parsed.delta : null;
      const stopReason = asNonEmptyString(delta?.stop_reason);
      if (stopReason !== null) {
        out.push(finishEvent(mapStopReason(stopReason, this.sawToolUse), this.buildReplayState()));
      }
      return out;
    }

    return [];
  }

  finish(): DriverStreamEvent[] {
    return [];
  }
}

export const anthropicMessagesDriver: ProtocolDriver = {
  protocol: 'anthropic/messages',

  encodeRequest(input) {
    const { systemBlocks, anthropicMessages } = encodeMessages(input.messages);
    const body = modelDefaults(input.modelParams, PROTECTED_KEYS);

    body.model = input.model;
    body.messages = anthropicMessages;
    body.max_tokens = input.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    body.stream = true;

    if (systemBlocks.length > 0) body.system = systemBlocks;

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool, index) => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.parameters,
        ...(index === input.tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
      }));
    }

    applySampling(body, input, 'stop_sequences');

    const betas: string[] = [];
    if (input.isReasoning && input.reasoningEffort === 'none') {
      body.thinking = { type: 'disabled' };
    } else if (input.isReasoning) {
      body.thinking = { type: 'adaptive', display: 'summarized' };
      betas.push('interleaved-thinking-2025-05-14');
      if (input.reasoningEffort !== undefined) {
        body.output_config = { effort: input.reasoningEffort };
        betas.push('effort-2025-11-24');
      }
    }
    // QwenWork 2.8.0 enables fine-grained tool streaming for Claude models only
    // (non-Claude models on Anthropic format such as qwen3.6-plus/3.7/3.8-max omit it).
    if (input.model.toLowerCase().includes('claude') && input.tools.length > 0) {
      betas.push('fine-grained-tool-streaming-2025-05-14');
    }

    const headers = {
      'anthropic-version': ANTHROPIC_VERSION,
      ...(betas.length > 0 ? { 'anthropic-beta': betas.join(',') } : {}),
    };
    return { path: ANTHROPIC_MESSAGES_PATH, headers, body };
  },

  createStreamParser: () => new AnthropicStreamParser(),
};
