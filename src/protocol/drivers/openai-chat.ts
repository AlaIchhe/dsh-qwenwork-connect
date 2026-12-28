/**
 * Native OpenAI Chat Completions driver (`/v1/chat/completions`)
 * for QwenWork MaaS models whose `chat-modes-v2` format is `openai/chat-completions`.
 */

import { asNonEmptyString, isRecord } from '../http.js';
import type { SseEvent } from '../sse.js';
import {
  applyMaxTokens,
  applySampling,
  filledString,
  firstFilledString,
  imageParts,
  joinText,
  mapContentParts,
  modelDefaults,
  parseJsonRecord,
  setPromptCacheKey,
  toNonNegInt,
  toolCallDelta,
  upstreamErrorEvent,
} from './common.js';
import { imageDataUrl, parseOpenAiUsage } from './openai-common.js';
import type {
  DriverContentPart,
  DriverFinishReason,
  DriverImagePart,
  DriverMessage,
  DriverStreamEvent,
  DriverStreamParser,
  ProtocolDriver,
} from './types.js';

export const OPENAI_CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

const PROTECTED_KEYS = new Set([
  'model',
  'messages',
  'tools',
  'stream',
  'stream_options',
  'max_tokens',
  'max_output_tokens',
]);

function positiveTokenLimit(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const limit = Math.floor(value);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : undefined;
}

type OpenAiContentPart =
  { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface OpenAiWireMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | OpenAiContentPart[];
  reasoning_content?: string;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

const toImagePart = (part: DriverImagePart): OpenAiContentPart => ({
  type: 'image_url',
  image_url: { url: imageDataUrl(part) },
});

function toOpenAiParts(parts: readonly DriverContentPart[]): OpenAiContentPart[] {
  return mapContentParts<OpenAiContentPart>(parts, (text) => ({ type: 'text', text }), toImagePart);
}

function encodeMessages(messages: readonly DriverMessage[]): OpenAiWireMessage[] {
  const out: OpenAiWireMessage[] = [];

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (msg.role === 'system') {
      if (msg.text !== '') out.push({ role: 'system', content: msg.text });
      continue;
    }

    if (msg.role === 'assistant') {
      if (msg.toolCalls.length > 0) {
        out.push({
          role: 'assistant',
          content: msg.text,
          ...(msg.reasoning !== undefined && msg.reasoning !== ''
            ? { reasoning_content: msg.reasoning }
            : {}),
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        });
      } else if (msg.text !== '') {
        out.push({ role: 'assistant', content: msg.text });
      }
      continue;
    }

    if (msg.role === 'tool') {
      // Group consecutive tool turns and surface any tool-result images in a trailing user message.
      const trailingImages: OpenAiContentPart[] = [];
      let j = i;
      while (j < messages.length) {
        const toolMsg = messages[j];
        if (toolMsg?.role !== 'tool') break;
        out.push({
          role: 'tool',
          tool_call_id: toolMsg.toolCallId,
          content: joinText(toolMsg.parts),
        });
        trailingImages.push(...imageParts(toolMsg.parts).map(toImagePart));
        j += 1;
      }
      i = j - 1;
      if (trailingImages.length > 0) {
        const prompt = { type: 'text' as const, text: 'Attached image(s) from tool result:' };
        out.push({ role: 'user', content: [prompt, ...trailingImages] });
      }
      continue;
    }

    // User turn
    if (imageParts(msg.parts).length > 0) {
      out.push({ role: 'user', content: toOpenAiParts(msg.parts) });
    } else {
      const text = joinText(msg.parts);
      if (text !== '') out.push({ role: 'user', content: text });
    }
  }

  return out;
}

function mapFinishReason(raw: string, hadToolCalls: boolean): DriverFinishReason {
  if (raw === 'tool_calls' || raw === 'function_call') return 'tool-calls';
  if (raw === 'length') return 'max-tokens';
  if (hadToolCalls && raw === 'stop') return 'tool-calls';
  return 'stop';
}

class OpenAiChatStreamParser implements DriverStreamParser {
  private sawToolCalls = false;

  push(event: SseEvent): DriverStreamEvent[] {
    const parsed = parseJsonRecord(event.data);
    if (parsed === null) return [];

    if (parsed.error !== undefined && parsed.error !== null) {
      return [upstreamErrorEvent(event.data)];
    }

    const out: DriverStreamEvent[] = [];

    const usage = parseOpenAiUsage(parsed.usage, 'chat');
    if (usage !== null) out.push({ kind: 'usage', usage });

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    if (first === null) return out;

    const delta = isRecord(first.delta) ? first.delta : null;
    if (delta !== null) {
      const reasoning = firstFilledString(delta.reasoning_content, delta.reasoning);
      if (reasoning !== undefined) out.push({ kind: 'reasoning-delta', text: reasoning });

      const content = filledString(delta.content);
      if (content !== undefined) out.push({ kind: 'text-delta', text: content });

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!isRecord(rawTc)) continue;
          this.sawToolCalls = true;
          const fn = isRecord(rawTc.function) ? rawTc.function : null;
          out.push(
            toolCallDelta(
              toNonNegInt(rawTc.index) ?? 0,
              asNonEmptyString(rawTc.id) ?? undefined,
              asNonEmptyString(fn?.name) ?? undefined,
              typeof fn?.arguments === 'string' ? fn.arguments : '',
            ),
          );
        }
      }
    }

    const finishReason = asNonEmptyString(first.finish_reason);
    if (finishReason !== null) {
      out.push({ kind: 'finish', reason: mapFinishReason(finishReason, this.sawToolCalls) });
    }

    return out;
  }

  finish(): DriverStreamEvent[] {
    return [];
  }
}

export const openAiChatDriver: ProtocolDriver = {
  protocol: 'openai/chat-completions',

  encodeRequest(input) {
    const body = modelDefaults(input.modelParams, PROTECTED_KEYS);

    body.model = input.model;
    body.messages = encodeMessages(input.messages);
    body.stream = true;
    body.stream_options = { include_usage: true };
    setPromptCacheKey(body, input.sessionId);

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parameters },
      }));
    }

    const overrideLimit = positiveTokenLimit(input.modelParams?.max_output_tokens);
    const requestedLimit = positiveTokenLimit(input.maxOutputTokens);
    const maxTokens =
      overrideLimit !== undefined && requestedLimit !== undefined
        ? Math.min(overrideLimit, requestedLimit)
        : (overrideLimit ?? requestedLimit);
    applyMaxTokens(body, 'max_tokens', maxTokens);
    applySampling(body, input, 'stop');

    if (input.isReasoning && input.reasoningEffort !== undefined) {
      body.reasoning_effort = input.reasoningEffort;
    }

    return { path: OPENAI_CHAT_COMPLETIONS_PATH, headers: {}, body };
  },

  createStreamParser: () => new OpenAiChatStreamParser(),
};
