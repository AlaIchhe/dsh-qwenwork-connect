import { isRecord } from '../http.js';
import { toNonNegInt } from './common.js';
import type { DriverImagePart, NormalizedUsage } from './types.js';

export function imageDataUrl(part: DriverImagePart): string {
  return `data:${part.mediaType};base64,${part.base64Data}`;
}

/** Both OpenAI APIs include cached tokens in input and reasoning tokens in output. */
export function parseOpenAiUsage(raw: unknown, api: 'chat' | 'responses'): NormalizedUsage | null {
  if (!isRecord(raw)) return null;
  const input = toNonNegInt(api === 'chat' ? raw.prompt_tokens : raw.input_tokens);
  const output = toNonNegInt(api === 'chat' ? raw.completion_tokens : raw.output_tokens);
  const total = toNonNegInt(raw.total_tokens);
  if (input === undefined && output === undefined && total === undefined) return null;

  const inputDetails = api === 'chat' ? raw.prompt_tokens_details : raw.input_tokens_details;
  const outputDetails = api === 'chat' ? raw.completion_tokens_details : raw.output_tokens_details;
  const cached = isRecord(inputDetails) ? toNonNegInt(inputDetails.cached_tokens) : undefined;
  const reasoning = isRecord(outputDetails)
    ? toNonNegInt(outputDetails.reasoning_tokens)
    : undefined;
  const totalInput = input ?? 0;
  const cacheRead = Math.min(cached ?? 0, totalInput);
  const outputTokens = output ?? 0;
  return {
    inputTokens: Math.max(0, totalInput - cacheRead),
    outputTokens,
    totalTokens: total ?? totalInput + outputTokens,
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(reasoning !== undefined && reasoning > 0 ? { reasoningTokens: reasoning } : {}),
  };
}
