/**
 * Native Gemini GenerateContent API driver (`/v1/contents`)
 * for QwenWork 2.8.0 MaaS models whose `chat-modes-v2` protocol/format is `gemini`.
 *
 * Aligns with QwenWork 2.8.0 managed MaaS proxy + `@ai-sdk/google`:
 * - Upstream endpoint: `POST {maasBaseUrl}/v1/contents` with `{ model, stream: true, ... }`
 * - Authentication: `Authorization: Bearer {T2}` (no `x-goog-api-key`)
 * - Preserves `thoughtSignature` across multi-turn tool calls via DSH `ReplayEnvelope`
 * - Disjoint DSH TokenUsage accounting (`promptTokenCount - cachedContentTokenCount`)
 */

import type { ReasoningEffort } from '../../shared/catalog.js';
import { asFiniteNumber, asNonEmptyString, isRecord } from '../http.js';
import type { SseEvent } from '../sse.js';
import {
  applyMaxTokens,
  applySampling,
  failureEvent,
  finishEvent,
  imageParts,
  mapContentParts,
  modelDefaults,
  parseJsonRecord,
  replayList,
  textParts,
  toNonNegInt,
  toolCallDelta,
} from './common.js';
import { convertJsonSchemaToGeminiOpenApiSchema } from './gemini-schema.js';
import type {
  DriverContentPart,
  DriverFinishReason,
  DriverImagePart,
  DriverMessage,
  DriverStreamEvent,
  DriverStreamParser,
  NormalizedUsage,
  ProtocolDriver,
} from './types.js';

export const GEMINI_CONTENTS_PATH = '/v1/contents';

const PROTECTED_KEYS = new Set([
  'model',
  'stream',
  'contents',
  'systemInstruction',
  'tools',
  'toolConfig',
  'generationConfig',
]);

const PROTECTED_GENERATION_KEYS = new Set([
  'maxOutputTokens',
  'temperature',
  'stopSequences',
  'thinkingConfig',
]);

interface GeminiInlineData {
  readonly mimeType: string;
  readonly data: string;
}

type GeminiPart =
  | { text: string; thought?: true; thoughtSignature?: string }
  | { inlineData: GeminiInlineData; thought?: true; thoughtSignature?: string }
  | {
      functionCall: { id?: string; name: string; args: Record<string, unknown> };
      thoughtSignature?: string;
    }
  | {
      functionResponse: {
        id?: string;
        name: string;
        response: Record<string, unknown>;
        parts?: Array<{ inlineData: GeminiInlineData }>;
      };
    };

interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

interface GeminiReplayPayload {
  readonly protocol: 'gemini';
  readonly parts: readonly GeminiPart[];
}

function extractReplayParts(replayState: unknown): readonly GeminiPart[] | undefined {
  const parts: GeminiPart[] = [];
  for (const item of replayList(replayState, 'gemini', 'parts') ?? []) {
    if (!isRecord(item)) continue;
    if (typeof item.text === 'string') {
      const sig = asNonEmptyString(item.thoughtSignature);
      parts.push({
        text: item.text,
        ...(item.thought === true ? { thought: true as const } : {}),
        ...(sig !== null ? { thoughtSignature: sig } : {}),
      });
    } else if (isRecord(item.functionCall)) {
      const name = asNonEmptyString(item.functionCall.name);
      if (name === null) continue;
      const id = asNonEmptyString(item.functionCall.id);
      const args = isRecord(item.functionCall.args) ? { ...item.functionCall.args } : {};
      const sig = asNonEmptyString(item.thoughtSignature);
      parts.push({
        functionCall: { ...(id !== null ? { id } : {}), name, args },
        ...(sig !== null ? { thoughtSignature: sig } : {}),
      });
    }
  }
  return parts.length > 0 ? parts : undefined;
}

const inlineImage = (part: DriverImagePart): { inlineData: GeminiInlineData } => ({
  inlineData: { mimeType: part.mediaType, data: part.base64Data },
});

function encodeContentParts(parts: readonly DriverContentPart[]): GeminiPart[] {
  return mapContentParts<GeminiPart>(parts, (text) => ({ text }), inlineImage);
}

function encodeMessages(messages: readonly DriverMessage[]): {
  readonly systemInstruction?: { readonly parts: ReadonlyArray<{ readonly text: string }> };
  readonly contents: GeminiContent[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContent[] = [];
  const toolNameById = new Map<string, string>();

  const pushRole = (role: 'user' | 'model', parts: readonly GeminiPart[]) => {
    if (parts.length === 0) return;
    const prev = contents[contents.length - 1];
    if (prev !== undefined && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts: [...parts] });
    }
  };

  for (const msg of messages) {
    if (msg.role === 'system') {
      if (msg.text !== '') systemParts.push(msg.text);
      continue;
    }

    if (msg.role === 'user') {
      pushRole('user', encodeContentParts(msg.parts));
      continue;
    }

    if (msg.role === 'assistant') {
      for (const tc of msg.toolCalls) {
        if (tc.id !== '' && tc.name !== '') toolNameById.set(tc.id, tc.name);
      }

      const replayed = extractReplayParts(msg.replayState);
      if (replayed !== undefined) {
        for (const part of replayed) {
          if ('functionCall' in part && part.functionCall.id) {
            toolNameById.set(part.functionCall.id, part.functionCall.name);
          }
        }
        pushRole('model', replayed);
        continue;
      }

      const parts: GeminiPart[] = [];
      if (msg.text !== '') parts.push({ text: msg.text });
      for (const tc of msg.toolCalls) {
        parts.push({
          functionCall: {
            ...(tc.id !== '' ? { id: tc.id } : {}),
            name: tc.name,
            args: parseJsonRecord(tc.arguments) ?? {},
          },
        });
      }
      pushRole('model', parts);
      continue;
    }

    if (msg.role === 'tool') {
      const name = toolNameById.get(msg.toolCallId) ?? 'tool';
      const texts = textParts(msg.parts);
      const inlineParts = imageParts(msg.parts).map(inlineImage);
      const content =
        texts.length > 0
          ? texts.join('\n')
          : msg.isError === true
            ? 'Tool execution failed.'
            : 'Tool executed successfully.';
      const functionResponse = {
        ...(msg.toolCallId !== '' ? { id: msg.toolCallId } : {}),
        name,
        response: { name, content, ...(msg.isError === true ? { isError: true } : {}) },
        ...(inlineParts.length > 0 ? { parts: inlineParts } : {}),
      };
      pushRole('user', [{ functionResponse }]);
    }
  }

  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } }
      : {}),
    contents,
  };
}

function buildThinkingConfig(
  model: string,
  isReasoning: boolean,
  effort: ReasoningEffort | undefined,
): Record<string, unknown> | undefined {
  if (!isReasoning) return undefined;
  const includeThoughts = effort !== 'none';

  if (model.toLowerCase().includes('2.5')) {
    const thinkingBudget =
      effort === 'none'
        ? 0
        : effort === 'minimal' || effort === 'low'
          ? 4096
          : effort === 'medium'
            ? 8192
            : effort === 'xhigh' || effort === 'max'
              ? 24576
              : 16000;
    return { includeThoughts, thinkingBudget };
  }

  // Gemini 3+ (`thinkingLevel`: 'minimal' | 'low' | 'medium' | 'high')
  const thinkingLevel =
    effort === 'none' || effort === 'minimal'
      ? 'minimal'
      : effort === 'low'
        ? 'low'
        : effort === 'medium'
          ? 'medium'
          : 'high';
  return { includeThoughts, thinkingLevel };
}

function parseGeminiUsage(raw: unknown): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const promptTotal = toNonNegInt(raw.promptTokenCount);
  const candidates = toNonNegInt(raw.candidatesTokenCount);
  const thoughts = toNonNegInt(raw.thoughtsTokenCount);
  const cached = toNonNegInt(raw.cachedContentTokenCount);
  const total = toNonNegInt(raw.totalTokenCount);

  if (
    promptTotal === undefined &&
    candidates === undefined &&
    thoughts === undefined &&
    total === undefined
  ) {
    return null;
  }

  const rawPrompt = promptTotal ?? 0;
  const cacheRead = Math.min(cached ?? 0, rawPrompt);
  const outputTokens = (candidates ?? 0) + (thoughts ?? 0);
  return {
    inputTokens: Math.max(0, rawPrompt - cacheRead),
    outputTokens,
    totalTokens: total ?? rawPrompt + outputTokens,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(thoughts !== undefined && thoughts > 0 ? { reasoningTokens: thoughts } : {}),
  };
}

function serializeFunctionCallArgs(args: unknown): string {
  if (typeof args === 'string') return args === '' ? '{}' : args;
  if (isRecord(args)) return JSON.stringify(args);
  return '{}';
}

class GeminiStreamParser implements DriverStreamParser {
  private nextToolSlot = 0;
  private hasToolCalls = false;
  private latestUsage: NormalizedUsage | null = null;
  private finishReason: DriverFinishReason | null = null;
  private finished = false;
  private hasThoughtSignature = false;
  private readonly replayParts: GeminiPart[] = [];

  private appendTextReplay(text: string, thought: boolean, signature: string | null): void {
    if (signature !== null) this.hasThoughtSignature = true;
    const prev = this.replayParts[this.replayParts.length - 1];
    if (
      prev !== undefined &&
      'text' in prev &&
      Boolean(prev.thought) === thought &&
      (signature === null ||
        prev.thoughtSignature === undefined ||
        prev.thoughtSignature === signature)
    ) {
      prev.text += text;
      if (signature !== null) prev.thoughtSignature = signature;
      return;
    }
    if (text !== '' || signature !== null) {
      this.replayParts.push({
        text,
        ...(thought ? { thought: true as const } : {}),
        ...(signature !== null ? { thoughtSignature: signature } : {}),
      });
    }
  }

  private buildReplayState(): GeminiReplayPayload | undefined {
    if (!this.hasThoughtSignature || this.replayParts.length === 0) return undefined;
    return { protocol: 'gemini', parts: this.replayParts };
  }

  push(event: SseEvent): DriverStreamEvent[] {
    const raw = event.data.trim();
    if (raw === '' || raw === '[DONE]') return [];

    const parsed = parseJsonRecord(raw);
    if (parsed === null) return [];

    if (isRecord(parsed.error)) {
      const err = parsed.error;
      const status = asFiniteNumber(err.code) ?? undefined;
      const code = asNonEmptyString(err.status) ?? undefined;
      return [
        failureEvent({
          ...(status !== undefined ? { status } : {}),
          message: asNonEmptyString(err.message) ?? 'Gemini upstream stream error',
          ...(code !== undefined ? { code } : {}),
        }),
      ];
    }

    const out: DriverStreamEvent[] = [];

    const usage = parseGeminiUsage(parsed.usageMetadata);
    if (usage !== null) {
      this.latestUsage = usage;
      out.push({ kind: 'usage', usage });
    }

    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
    const first = isRecord(candidates[0]) ? candidates[0] : null;
    if (first === null) return out;

    const content = isRecord(first.content) ? first.content : null;
    const parts = content !== null && Array.isArray(content.parts) ? content.parts : [];

    for (const rawPart of parts) {
      if (!isRecord(rawPart)) continue;
      const signature = asNonEmptyString(rawPart.thoughtSignature);

      if (typeof rawPart.text === 'string') {
        const isThought = rawPart.thought === true;
        this.appendTextReplay(rawPart.text, isThought, signature);
        if (rawPart.text !== '')
          out.push({ kind: isThought ? 'reasoning-delta' : 'text-delta', text: rawPart.text });
        continue;
      }

      if (isRecord(rawPart.functionCall)) {
        const fc = rawPart.functionCall;
        const name = asNonEmptyString(fc.name);
        if (name === null) continue;
        const slotIndex = this.nextToolSlot++;
        const id = asNonEmptyString(fc.id) ?? `gemini_call_${slotIndex}`;
        const argsJson = serializeFunctionCallArgs(fc.args);
        const argsObj = isRecord(fc.args) ? { ...fc.args } : (parseJsonRecord(argsJson) ?? {});

        if (signature !== null) this.hasThoughtSignature = true;
        this.replayParts.push({
          functionCall: { id, name, args: argsObj },
          ...(signature !== null ? { thoughtSignature: signature } : {}),
        });

        this.hasToolCalls = true;
        out.push(toolCallDelta(slotIndex, id, name, argsJson));
      }
    }

    const rawFinish = asNonEmptyString(first.finishReason);
    if (rawFinish !== null) {
      if (
        rawFinish === 'MALFORMED_FUNCTION_CALL' &&
        !this.hasToolCalls &&
        this.replayParts.length === 0
      ) {
        const message =
          asNonEmptyString(first.finishMessage) ?? 'Gemini returned MALFORMED_FUNCTION_CALL';
        out.push(failureEvent({ message, code: 'MALFORMED_FUNCTION_CALL' }));
        this.finished = true;
        return out;
      }
      this.finishReason =
        rawFinish === 'MAX_TOKENS' ? 'max-tokens' : this.hasToolCalls ? 'tool-calls' : 'stop';
    }

    return out;
  }

  finish(): DriverStreamEvent[] {
    if (this.finished) return [];
    this.finished = true;
    const out: DriverStreamEvent[] = [];
    if (this.latestUsage !== null) out.push({ kind: 'usage', usage: this.latestUsage });
    if (this.finishReason !== null) {
      out.push(finishEvent(this.finishReason, this.buildReplayState()));
    }
    return out;
  }
}

export const geminiGenerateContentDriver: ProtocolDriver = {
  protocol: 'gemini',

  encodeRequest(input) {
    const { systemInstruction, contents } = encodeMessages(input.messages);

    const rawGenConfig =
      isRecord(input.modelParams) && isRecord(input.modelParams.generationConfig)
        ? input.modelParams.generationConfig
        : undefined;
    const generationConfig = modelDefaults(rawGenConfig, PROTECTED_GENERATION_KEYS);
    applyMaxTokens(generationConfig, 'maxOutputTokens', input.maxOutputTokens);
    applySampling(generationConfig, input, 'stopSequences');
    const thinkingConfig = buildThinkingConfig(
      input.model,
      input.isReasoning,
      input.reasoningEffort,
    );
    if (thinkingConfig !== undefined) generationConfig.thinkingConfig = thinkingConfig;

    const body = modelDefaults(input.modelParams, PROTECTED_KEYS);
    body.model = input.model;
    body.stream = true;
    if (systemInstruction !== undefined) body.systemInstruction = systemInstruction;
    body.contents = contents;

    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;

    if (input.tools.length > 0) {
      const functionDeclarations = input.tools.map((tool) => {
        const parameters = convertJsonSchemaToGeminiOpenApiSchema(tool.parameters, true);
        return {
          name: tool.name,
          description: tool.description,
          ...(parameters !== undefined ? { parameters } : {}),
        };
      });
      body.tools = [{ functionDeclarations }];
    }

    return { path: GEMINI_CONTENTS_PATH, headers: {}, body };
  },

  createStreamParser: () => new GeminiStreamParser(),
};

export { convertJsonSchemaToGeminiOpenApiSchema };
