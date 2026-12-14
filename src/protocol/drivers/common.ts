import type { ApiProtocol } from '../../shared/catalog.js';
import { asFiniteNumber, isRecord } from '../http.js';
import type { DriverContentPart, DriverRequestInput } from './types.js';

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
export function replayPayload(
  state: unknown,
  protocol: ApiProtocol,
): Record<string, unknown> | null {
  if (!isRecord(state)) return null;
  const payload = isRecord(state.response) ? state.response : state;
  return payload.protocol === protocol ? payload : null;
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
