/**
 * Native OpenAI Responses API driver (`/v1/responses`)
 * for QwenWork MaaS models whose `chat-modes-v2` format is `openai/responses`.
 */

import { asNonEmptyString, isRecord } from '../http.js';
import type { SseEvent } from '../sse.js';
import {
  applyMaxTokens,
  applySampling,
  filledString,
  finishEvent,
  imageParts,
  joinText,
  mapContentParts,
  modelDefaults,
  parseJsonRecord,
  recordList,
  replayList,
  setPromptCacheKey,
  toNonNegInt,
  toolCallDelta,
  upstreamErrorEvent,
} from './common.js';
import { imageDataUrl, parseOpenAiUsage } from './openai-common.js';
import type {
  DriverContentPart,
  DriverFinishReason,
  DriverMessage,
  DriverStreamEvent,
  DriverStreamParser,
  ProtocolDriver,
} from './types.js';

export const OPENAI_RESPONSES_PATH = '/v1/responses';

const PROTECTED_KEYS = new Set([
  'model',
  'instructions',
  'input',
  'tools',
  'stream',
  'store',
  'max_output_tokens',
  'reasoning_effort',
]);

interface OpenAiResponsesReasoningItem {
  readonly type: 'reasoning';
  readonly id?: string;
  readonly encrypted_content?: string;
  readonly summary: readonly Record<string, unknown>[];
  readonly content?: readonly Record<string, unknown>[];
}

interface OpenAiResponsesReplayPayload {
  readonly protocol: 'openai/responses';
  readonly reasoningItems: readonly OpenAiResponsesReasoningItem[];
}

function normalizeReasoningItem(raw: unknown): OpenAiResponsesReasoningItem | null {
  if (!isRecord(raw) || raw.type !== 'reasoning') return null;
  const id = asNonEmptyString(raw.id) ?? undefined;
  const encrypted = asNonEmptyString(raw.encrypted_content) ?? undefined;
  const summary = recordList(raw.summary);
  const content = recordList(raw.content);
  const empty =
    id === undefined && encrypted === undefined && summary.length === 0 && content.length === 0;
  if (empty) return null;
  return {
    type: 'reasoning',
    ...(id !== undefined ? { id } : {}),
    ...(encrypted !== undefined ? { encrypted_content: encrypted } : {}),
    summary: summary.map((entry) => ({ ...entry })),
    ...(content.length > 0 ? { content: content.map((entry) => ({ ...entry })) } : {}),
  };
}

function extractResponsesReasoningItems(
  replayState: unknown,
): readonly OpenAiResponsesReasoningItem[] {
  return (replayList(replayState, 'openai/responses', 'reasoningItems') ?? [])
    .map((item) => normalizeReasoningItem(item))
    .filter((item): item is OpenAiResponsesReasoningItem => item !== null);
}

type InputPart = { type: 'input_text'; text: string } | { type: 'input_image'; image_url: string };

type InputItem =
  | OpenAiResponsesReasoningItem
  | { type: 'message'; role: 'user'; content: InputPart[] }
  | { type: 'message'; role: 'assistant'; content: Array<{ type: 'output_text'; text: string }> }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string | InputPart[] };

function encodeInputParts(parts: readonly DriverContentPart[]): InputPart[] {
  return mapContentParts<InputPart>(
    parts,
    (text) => ({ type: 'input_text', text }),
    (part) => ({ type: 'input_image', image_url: imageDataUrl(part) }),
  );
}

function encodeMessages(
  messages: readonly DriverMessage[],
  statelessReasoningSummary = false,
): {
  readonly instructions: string;
  readonly input: InputItem[];
} {
  const systemParts: string[] = [];
  const input: InputItem[] = [];

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.text !== '') systemParts.push(msg.text);
      continue;
    }

    if (msg.role === 'user') {
      const content = encodeInputParts(msg.parts);
      if (content.length > 0) {
        input.push({ type: 'message', role: 'user', content });
      }
      continue;
    }

    if (msg.role === 'assistant') {
      if (!statelessReasoningSummary) {
        input.push(...extractResponsesReasoningItems(msg.replayState));
      }
      if (msg.text !== '') {
        const content = [{ type: 'output_text' as const, text: msg.text }];
        input.push({ type: 'message', role: 'assistant', content });
      }
      for (const tc of msg.toolCalls) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.name,
          arguments: tc.arguments,
        });
      }
      continue;
    }

    if (msg.role === 'tool') {
      const output =
        imageParts(msg.parts).length > 0 ? encodeInputParts(msg.parts) : joinText(msg.parts);
      input.push({ type: 'function_call_output', call_id: msg.toolCallId, output });
    }
  }

  return {
    instructions: systemParts.join('\n\n'),
    input,
  };
}

class OpenAiResponsesStreamParser implements DriverStreamParser {
  private readonly slotByOutputIndex = new Map<number, number>();
  private readonly slotByItemId = new Map<string, number>();
  private readonly reasoningItems: OpenAiResponsesReasoningItem[] = [];
  private readonly seenReasoningIds = new Set<string>();
  private readonly seenAnonymousReasoning = new Set<string>();
  private nextSlot = 0;
  private sawFunctionCall = false;

  private recordReasoningItem(raw: unknown): void {
    const normalized = normalizeReasoningItem(raw);
    if (normalized === null) return;
    if (normalized.id !== undefined) {
      if (this.seenReasoningIds.has(normalized.id)) return;
      this.seenReasoningIds.add(normalized.id);
    } else {
      const key = JSON.stringify(normalized);
      if (this.seenAnonymousReasoning.has(key)) return;
      this.seenAnonymousReasoning.add(key);
    }
    this.reasoningItems.push(normalized);
  }

  private buildReplayState(): OpenAiResponsesReplayPayload | undefined {
    const useful = this.reasoningItems.filter(
      (item) =>
        item.encrypted_content !== undefined ||
        item.id !== undefined ||
        (item.content !== undefined && item.content.length > 0),
    );
    return useful.length > 0 ? { protocol: 'openai/responses', reasoningItems: useful } : undefined;
  }

  push(event: SseEvent): DriverStreamEvent[] {
    const parsed = parseJsonRecord(event.data);
    if (parsed === null) return [];

    const type = asNonEmptyString(parsed.type) ?? event.event ?? '';

    if (type === 'error' || type === 'response.failed') {
      const responseRec = isRecord(parsed.response) ? parsed.response : null;
      const err = responseRec?.error;
      const source = err !== undefined ? JSON.stringify({ error: err }) : event.data;
      return [upstreamErrorEvent(source)];
    }

    const deltaText = filledString(parsed.delta);
    if (
      deltaText !== undefined &&
      (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta')
    ) {
      return [{ kind: 'reasoning-delta', text: deltaText }];
    }
    if (deltaText !== undefined && type === 'response.output_text.delta') {
      return [{ kind: 'text-delta', text: deltaText }];
    }

    if (type === 'response.output_item.added') {
      const item = isRecord(parsed.item) ? parsed.item : null;
      if (item !== null && item.type === 'function_call') {
        this.sawFunctionCall = true;
        const slotIndex = this.nextSlot++;
        const outputIndex = toNonNegInt(parsed.output_index);
        if (outputIndex !== undefined) this.slotByOutputIndex.set(outputIndex, slotIndex);
        const itemId = asNonEmptyString(item.id);
        if (itemId !== null) this.slotByItemId.set(itemId, slotIndex);

        const callId = asNonEmptyString(item.call_id) ?? itemId ?? undefined;
        const name = asNonEmptyString(item.name) ?? undefined;
        return [toolCallDelta(slotIndex, callId, name, '')];
      }
      return [];
    }

    if (type === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
      const outputIndex = toNonNegInt(parsed.output_index);
      const itemId = asNonEmptyString(parsed.item_id);
      const slotIndex =
        (itemId !== null ? this.slotByItemId.get(itemId) : undefined) ??
        (outputIndex !== undefined ? this.slotByOutputIndex.get(outputIndex) : undefined);
      if (slotIndex !== undefined)
        return [toolCallDelta(slotIndex, undefined, undefined, parsed.delta)];
      return [];
    }

    if (type === 'response.output_item.done') {
      this.recordReasoningItem(parsed.item);
      return [];
    }

    if (type === 'response.completed' || type === 'response.incomplete') {
      const responseRec = isRecord(parsed.response) ? parsed.response : null;
      for (const outItem of recordList(responseRec?.output)) this.recordReasoningItem(outItem);
      const out: DriverStreamEvent[] = [];
      const usage = parseOpenAiUsage(responseRec?.usage, 'responses');
      if (usage !== null) out.push({ kind: 'usage', usage });
      const incompleteDetails = isRecord(responseRec?.incomplete_details)
        ? responseRec.incomplete_details
        : null;
      const incompleteReason = asNonEmptyString(incompleteDetails?.reason);
      const reason: DriverFinishReason =
        type === 'response.incomplete' && incompleteReason === 'max_output_tokens'
          ? 'max-tokens'
          : this.sawFunctionCall
            ? 'tool-calls'
            : 'stop';
      out.push(finishEvent(reason, this.buildReplayState()));
      return out;
    }

    return [];
  }

  finish(): DriverStreamEvent[] {
    return [];
  }
}

export const openAiResponsesDriver: ProtocolDriver = {
  protocol: 'openai/responses',

  encodeRequest(input) {
    const statelessSummary = input.statelessReasoningSummary === true;
    const responsesReasoningText = input.responsesReasoningText === true;
    const { instructions, input: wireInput } = encodeMessages(input.messages, statelessSummary);
    const body = modelDefaults(input.modelParams, PROTECTED_KEYS);

    body.model = input.model;
    body.input = wireInput;
    body.stream = true;
    body.store = false;
    setPromptCacheKey(body, input.sessionId);
    if (instructions !== '') body.instructions = instructions;

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
    }

    applyMaxTokens(body, 'max_output_tokens', input.maxOutputTokens);
    applySampling(body, input);

    if (input.isReasoning) {
      const plainSummary = statelessSummary || responsesReasoningText;
      if (input.reasoningEffort !== undefined) {
        body.reasoning = plainSummary
          ? { effort: input.reasoningEffort }
          : { effort: input.reasoningEffort, summary: 'auto' };
      }
      if (!plainSummary) {
        const include = Array.isArray(body.include) ? [...body.include] : [];
        if (!include.includes('reasoning.encrypted_content')) {
          include.push('reasoning.encrypted_content');
        }
        body.include = include;
      }
    }

    return { path: OPENAI_RESPONSES_PATH, headers: {}, body };
  },

  createStreamParser: () => new OpenAiResponsesStreamParser(),
};
