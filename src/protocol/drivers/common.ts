import type { ApiProtocol } from '../../shared/catalog.js';
import { type ParsedUpstreamFailure, parseUpstreamErrorText } from '../errors.js';
import { asFiniteNumber, isRecord } from '../http.js';
import type {
  DriverContentPart,
  DriverFinishReason,
  DriverImagePart,
  DriverRequestInput,
  DriverStreamEvent,
} from './types.js';

export function toNonNegInt(value: unknown): number | undefined {
  const n = asFiniteNumber(value);
  return n !== null && n >= 0 ? Math.round(n) : undefined;
}

/** Stream frames and serialized tool inputs accept JSON objects only. */
export function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** Accept either the DSH replay envelope or a direct protocol payload. */
export function replayPayload(state: unknown, protocol: ApiProtocol) {
  if (!isRecord(state)) return null;
  const payload = isRecord(state.response) ? state.response : state;
  return payload.protocol === protocol ? payload : null;
}

/** Read a replay payload field that must be an array. */
export function replayList(state: unknown, protocol: ApiProtocol, key: string): unknown[] | null {
  const payload = replayPayload(state, protocol);
  if (!Array.isArray(payload?.[key])) return null;
  return payload[key] as unknown[];
}

export function recordList(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

/** Preserve stream text verbatim; only an empty string is treated as absent. */
export function filledString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export function firstFilledString(...values: readonly unknown[]): string | undefined {
  return values.map((value) => filledString(value)).find((value) => value !== undefined);
}

export function imageParts(parts: readonly DriverContentPart[]): DriverImagePart[] {
  return parts.filter((part): part is DriverImagePart => part.type === 'image');
}

export function textParts(parts: readonly DriverContentPart[]): string[] {
  return parts.flatMap((part) => (part.type === 'text' && part.text !== '' ? [part.text] : []));
}

/** Map non-empty text parts and image parts into protocol-specific wire shapes. */
export function mapContentParts<T>(
  parts: readonly DriverContentPart[],
  text: (text: string) => T,
  image: (part: DriverImagePart) => T,
): T[] {
  return parts.flatMap((part) =>
    part.type === 'text' ? (part.text === '' ? [] : [text(part.text)]) : [image(part)],
  );
}

export function joinText(parts: readonly DriverContentPart[]): string {
  return parts
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('');
}

/** Start with model defaults; protocol-owned fields are supplied only by the encoder. */
export function modelDefaults(
  params: DriverRequestInput['modelParams'],
  protectedKeys: ReadonlySet<string>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  if (params !== undefined) {
    for (const [key, value] of Object.entries(params)) {
      if (!protectedKeys.has(key)) body[key] = value;
    }
  }
  return body;
}

export function applyMaxTokens(target: Record<string, unknown>, key: string, value?: number): void {
  if (value !== undefined && value > 0) target[key] = value;
}

export function applySampling(
  target: Record<string, unknown>,
  input: DriverRequestInput,
  stopKey?: string,
): void {
  const { temperature, stop } = input;
  if (typeof temperature === 'number' && Number.isFinite(temperature)) {
    target.temperature = temperature;
  }
  if (stopKey !== undefined && stop !== undefined && stop.length > 0) {
    target[stopKey] = [...stop];
  }
}

export function setPromptCacheKey(body: Record<string, unknown>, sessionId?: string): void {
  if (sessionId === undefined || sessionId === '') return;
  if (body.prompt_cache_key === undefined) body.prompt_cache_key = sessionId;
}

export function toolCallDelta(
  slotIndex: number,
  id: string | undefined,
  name: string | undefined,
  argumentsDelta: string,
): DriverStreamEvent {
  return {
    kind: 'tool-call-delta',
    slotIndex,
    ...(id !== undefined ? { id } : {}),
    ...(name !== undefined ? { name } : {}),
    argumentsDelta,
  };
}

export function finishEvent(reason: DriverFinishReason, replayState?: unknown): DriverStreamEvent {
  return { kind: 'finish', reason, ...(replayState !== undefined ? { replayState } : {}) };
}

export function failureEvent(error: ParsedUpstreamFailure): DriverStreamEvent {
  return { kind: 'error', error };
}

export function upstreamErrorEvent(data: string): DriverStreamEvent {
  return failureEvent(parseUpstreamErrorText(data));
}
