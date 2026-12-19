/**
 * Native OpenAI Responses API driver (`/v1/responses`)
 * for QwenWork MaaS models whose `chat-modes-v2` format is `openai/responses`.
 */

import { parseUpstreamErrorText } from '../errors.js';
import { asNonEmptyString, isRecord } from '../http.js';
import type { SseEvent } from '../sse.js';
import { joinText, modelDefaults, parseJsonRecord, replayPayload, toNonNegInt } from './common.js';
import { imageDataUrl, parseOpenAiUsage } from './openai-common.js';
import type {
  DriverContentPart,
  DriverEncodedRequest,
  DriverFinishReason,
  DriverMessage,
  DriverRequestInput,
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
  const rawSummary = Array.isArray(raw.summary)
    ? raw.summary.filter((entry): entry is Record<string, unknown> => isRecord(entry))
    : [];
  const rawContent = Array.isArray(raw.content)
    ? raw.content.filter((entry): entry is Record<string, unknown> => isRecord(entry))
    : [];
  if (
    id === undefined &&
    encrypted === undefined &&
    rawSummary.length === 0 &&
    rawContent.length === 0
  ) {
    return null;
  }
  return {
    type: 'reasoning',
    ...(id !== undefined ? { id } : {}),
    ...(encrypted !== undefined ? { encrypted_content: encrypted } : {}),
    summary: rawSummary.map((entry) => ({ ...entry })),
    ...(rawContent.length > 0 ? { content: rawContent.map((entry) => ({ ...entry })) } : {}),
  };
}

function extractResponsesReasoningItems(
  replayState: unknown,
): readonly OpenAiResponsesReasoningItem[] {
  const payload = replayPayload(replayState, 'openai/responses');
  if (!Array.isArray(payload?.reasoningItems)) return [];
  const out: OpenAiResponsesReasoningItem[] = [];
  for (const item of payload.reasoningItems) {
    const normalized = normalizeReasoningItem(item);
    if (normalized !== null) out.push(normalized);
  }
  return out;
}

type InputPart = { type: 'input_text'; text: string } | { type: 'input_image'; image_url: string };

type InputItem =
  | OpenAiResponsesReasoningItem
  | { type: 'message'; role: 'user'; content: InputPart[] }
  | { type: 'message'; role: 'assistant'; content: Array<{ type: 'output_text'; text: string }> }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'function_call_output'; call_id: string; output: string | InputPart[] };

function encodeInputParts(parts: readonly DriverContentPart[]): InputPart[] {
  const out: InputPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text !== '') out.push({ type: 'input_text', text: part.text });
    } else {
      out.push({
        type: 'input_image',
        image_url: imageDataUrl(part),
      });
    }
  }
  return out;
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
        for (const reasoningItem of extractResponsesReasoningItems(msg.replayState)) {
          input.push(reasoningItem);
        }
      }
      if (msg.text !== '') {
        input.push({
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: msg.text }],
        });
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
      const hasImage = msg.parts.some((p) => p.type === 'image');
      const output = hasImage ? encodeInputParts(msg.parts) : joinText(msg.parts);
      input.push({
        type: 'function_call_output',
        call_id: msg.toolCallId,
        output,
      });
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
      const errSource =
        responseRec?.error !== undefined
          ? JSON.stringify({ error: responseRec.error })
          : event.data;
      return [{ kind: 'error', error: parseUpstreamErrorText(errSource) }];
    }

    if (
      (type === 'response.reasoning_summary_text.delta' ||
        type === 'response.reasoning_text.delta') &&
      typeof parsed.delta === 'string' &&
      parsed.delta !== ''
    ) {
      return [{ kind: 'reasoning-delta', text: parsed.delta }];
    }

    if (
      type === 'response.output_text.delta' &&
      typeof parsed.delta === 'string' &&
      parsed.delta !== ''
    ) {
      return [{ kind: 'text-delta', text: parsed.delta }];
    }

    if (type === 'response.output_item.added') {
      const item = isRecord(parsed.item) ? parsed.item : null;
      if (item !== null && item.type === 'function_call') {
        this.sawFunctionCall = true;
        const slotIndex = this.nextSlot;
        this.nextSlot += 1;
        const outputIndex = toNonNegInt(parsed.output_index);
        if (outputIndex !== undefined) this.slotByOutputIndex.set(outputIndex, slotIndex);
        const itemId = asNonEmptyString(item.id);
        if (itemId !== null) this.slotByItemId.set(itemId, slotIndex);

        const callId = asNonEmptyString(item.call_id) ?? itemId ?? undefined;
        const name = asNonEmptyString(item.name) ?? undefined;
        return [
          {
            kind: 'tool-call-delta',
            slotIndex,
            ...(callId !== undefined ? { id: callId } : {}),
            ...(name !== undefined ? { name } : {}),
            argumentsDelta: '',
          },
        ];
      }
      return [];
    }

    if (type === 'response.function_call_arguments.delta' && typeof parsed.delta === 'string') {
      const outputIndex = toNonNegInt(parsed.output_index);
      const itemId = asNonEmptyString(parsed.item_id);
      const slotIndex =
        (itemId !== null ? this.slotByItemId.get(itemId) : undefined) ??
        (outputIndex !== undefined ? this.slotByOutputIndex.get(outputIndex) : undefined);
      if (slotIndex !== undefined) {
        return [{ kind: 'tool-call-delta', slotIndex, argumentsDelta: parsed.delta }];
      }
      return [];
    }

    if (type === 'response.output_item.done') {
      this.recordReasoningItem(parsed.item);
      return [];
    }

    if (type === 'response.completed' || type === 'response.incomplete') {
      const responseRec = isRecord(parsed.response) ? parsed.response : null;
      if (Array.isArray(responseRec?.output)) {
        for (const outItem of responseRec.output) {
          this.recordReasoningItem(outItem);
        }
      }
      const out: DriverStreamEvent[] = [];
      const usage = parseOpenAiUsage(responseRec?.usage, 'responses');
      if (usage !== null) {
        out.push({ kind: 'usage', usage });
      }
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
      const replayState = this.buildReplayState();
      out.push({
        kind: 'finish',
        reason,
        ...(replayState !== undefined ? { replayState } : {}),
      });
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

  encodeRequest(input: DriverRequestInput): DriverEncodedRequest {
    const statelessSummary = input.statelessReasoningSummary === true;
    const responsesReasoningText = input.responsesReasoningText === true;
    const { instructions, input: wireInput } = encodeMessages(input.messages, statelessSummary);
    const body = modelDefaults(input.modelParams, PROTECTED_KEYS);

    body.model = input.model;
    body.input = wireInput;
    body.stream = true;
    body.store = false;

    if (
      input.sessionId !== undefined &&
      input.sessionId !== '' &&
      body.prompt_cache_key === undefined
    ) {
      body.prompt_cache_key = input.sessionId;
    }

    if (instructions !== '') {
      body.instructions = instructions;
    }

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        type: 'function',
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      }));
    }

    if (input.maxOutputTokens !== undefined && input.maxOutputTokens > 0) {
      body.max_output_tokens = input.maxOutputTokens;
    }
    if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
      body.temperature = input.temperature;
    }

    if (input.isReasoning) {
      if (statelessSummary || responsesReasoningText) {
        if (input.reasoningEffort !== undefined) {
          body.reasoning = { effort: input.reasoningEffort };
        }
      } else {
        if (input.reasoningEffort !== undefined) {
          body.reasoning = { effort: input.reasoningEffort, summary: 'auto' };
        }
        const existingInclude = Array.isArray(body.include) ? [...body.include] : [];
        if (!existingInclude.includes('reasoning.encrypted_content')) {
          existingInclude.push('reasoning.encrypted_content');
        }
        body.include = existingInclude;
      }
    }

    return {
      path: OPENAI_RESPONSES_PATH,
      headers: {},
      body,
    };
  },

  createStreamParser(): DriverStreamParser {
    return new OpenAiResponsesStreamParser();
  },
};
