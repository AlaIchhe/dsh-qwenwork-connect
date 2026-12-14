/**
 * Native OpenAI Chat Completions driver (`/v1/chat/completions`)
 * for QwenWork MaaS models whose `chat-modes-v2` format is `openai/chat-completions`.
 */

import { parseUpstreamErrorText } from '../errors.js';
import { asNonEmptyString, isRecord } from '../http.js';
import type { SseEvent } from '../sse.js';
import { joinText, modelDefaults, parseJsonRecord, toNonNegInt } from './common.js';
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

export const OPENAI_CHAT_COMPLETIONS_PATH = '/v1/chat/completions';

const PROTECTED_KEYS = new Set([
  'model',
  'messages',
  'tools',
  'stream',
  'stream_options',
  'max_tokens',
]);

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

function toOpenAiParts(parts: readonly DriverContentPart[]): OpenAiContentPart[] {
  const out: OpenAiContentPart[] = [];
  for (const part of parts) {
    if (part.type === 'text') {
      if (part.text !== '') out.push({ type: 'text', text: part.text });
    } else {
      out.push({
        type: 'image_url',
        image_url: { url: imageDataUrl(part) },
      });
    }
  }
  return out;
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
        for (const p of toolMsg.parts) {
          if (p.type === 'image') {
            trailingImages.push({
              type: 'image_url',
              image_url: { url: imageDataUrl(p) },
            });
          }
        }
        j += 1;
      }
      i = j - 1;
      if (trailingImages.length > 0) {
        out.push({
          role: 'user',
          content: [
            { type: 'text', text: 'Attached image(s) from tool result:' },
            ...trailingImages,
          ],
        });
      }
      continue;
    }

    // User turn
    const hasImage = msg.parts.some((p) => p.type === 'image');
    if (hasImage) {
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
      return [{ kind: 'error', error: parseUpstreamErrorText(event.data) }];
    }

    const out: DriverStreamEvent[] = [];

    const usage = parseOpenAiUsage(parsed.usage, 'chat');
    if (usage !== null) {
      out.push({ kind: 'usage', usage });
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    if (first === null) return out;

    const delta = isRecord(first.delta) ? first.delta : null;
    if (delta !== null) {
      const reasoning =
        typeof delta.reasoning_content === 'string' && delta.reasoning_content !== ''
          ? delta.reasoning_content
          : typeof delta.reasoning === 'string' && delta.reasoning !== ''
            ? delta.reasoning
            : undefined;
      if (reasoning !== undefined) {
        out.push({ kind: 'reasoning-delta', text: reasoning });
      }

      if (typeof delta.content === 'string' && delta.content !== '') {
        out.push({ kind: 'text-delta', text: delta.content });
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const rawTc of delta.tool_calls) {
          if (!isRecord(rawTc)) continue;
          this.sawToolCalls = true;
          const slotIndex = toNonNegInt(rawTc.index) ?? 0;
          const id = asNonEmptyString(rawTc.id) ?? undefined;
          const fn = isRecord(rawTc.function) ? rawTc.function : null;
          const name = asNonEmptyString(fn?.name) ?? undefined;
          const argumentsDelta = typeof fn?.arguments === 'string' ? fn.arguments : '';
          out.push({
            kind: 'tool-call-delta',
            slotIndex,
            ...(id !== undefined ? { id } : {}),
            ...(name !== undefined ? { name } : {}),
            argumentsDelta,
          });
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

  encodeRequest(input: DriverRequestInput): DriverEncodedRequest {
    const body = modelDefaults(input.modelParams, PROTECTED_KEYS);

    body.model = input.model;
    body.messages = encodeMessages(input.messages);
    body.stream = true;
    body.stream_options = { include_usage: true };
    if (
      input.sessionId !== undefined &&
      input.sessionId !== '' &&
      body.prompt_cache_key === undefined
    ) {
      body.prompt_cache_key = input.sessionId;
    }

    if (input.tools.length > 0) {
      body.tools = input.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }));
    }

    if (input.maxOutputTokens !== undefined && input.maxOutputTokens > 0) {
      body.max_tokens = input.maxOutputTokens;
    }
    if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)) {
      body.temperature = input.temperature;
    }
    if (input.stop !== undefined && input.stop.length > 0) {
      body.stop = [...input.stop];
    }

    if (input.isReasoning && input.reasoningEffort !== undefined) {
      body.reasoning_effort = input.reasoningEffort;
    }

    return {
      path: OPENAI_CHAT_COMPLETIONS_PATH,
      headers: {},
      body,
    };
  },

  createStreamParser(): DriverStreamParser {
    return new OpenAiChatStreamParser();
  },
};
