/**
 * Declarative, host-independent plugin settings parsing, validation, snapshot
 * projection, and partial patch writing.
 */

import type { PluginSettingsPatch, PluginSettingsSnapshot } from '../shared/contracts.js';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  HARD_MAX_OUTPUT_TOKENS,
  parseSiteId,
  SITE_IDS,
  type SiteId,
} from '../shared/sites.js';
import {
  DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
} from './stream-watchdog.js';

export const PREFS_CONFIG_FIELD = 'disabledModels';
const DEFAULT_MAX_AUTO_CONTINUES = 2;
const BYTES_PER_MIB = 1024 * 1024;

/** Aligned with QwenWork 2.8.0 `MANAGED_NATIVE_IMAGE_LIMITS` (4 MiB/img, 12 MiB total, 10 imgs, <=8000px/side, <=32MP). */
export const DEFAULT_IMAGE_MAX_TOTAL_BYTES = 12 * BYTES_PER_MIB;
export const DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES = 4 * BYTES_PER_MIB;
export const DEFAULT_IMAGE_MAX_COUNT = 10;
export const DEFAULT_IMAGE_MAX_DIMENSION = 8_000;
export const DEFAULT_IMAGE_PIXEL_BUDGET = 4_194_304; // 2048 x 2048
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
export const DEFAULT_PACING_MIN_INTERVAL_MS = 0;
export const DEFAULT_PACING_COOLDOWN_BUFFER_MS = 500;
const DEFAULT_WEB_SEARCH = {
  maxConcurrency: 1,
  minIntervalMs: 0,
  maxRetries: 1,
  totalTimeoutMs: 25_000,
} as const;
export const DEFAULT_BILLING_MERGE_WINDOW_MIN = 15;

export const SETTINGS_BOUNDS = Object.freeze({
  minOutputTokens: 256,
  maxOutputTokens: HARD_MAX_OUTPUT_TOKENS,
  minContextWindowTier: 32_768,
  maxContextWindowTier: 2_000_000,
  maxStallContinues: 10,
  minTimeoutSec: 5,
  maxTimeoutSec: 3600,
  minImageTotalMiB: 1,
  maxImageTotalMiB: 64,
  minImagePerMiB: 1,
  maxImagePerMiB: 16,
  minImageCount: 1,
  maxImageCount: 64,
  minImagePixels: 262_144, // 512 x 512
  maxImagePixels: 32_000_000, // QwenWork 2.8.0 native 32MP ceiling
  minRetryMaxDelayMs: 10_000,
  maxRetryMaxDelayMs: 600_000,
  maxPacingIntervalMs: 60_000,
  maxPacingBufferMs: 60_000,
  maxWebSearchConcurrency: 8,
  maxWebSearchIntervalMs: 60_000,
  maxWebSearchRetries: 1,
  minWebSearchTimeoutMs: 1_000,
  maxWebSearchTimeoutMs: 120_000,
  maxPathLength: 1024,
  minBillingMergeMinutes: 1,
  maxBillingMergeMinutes: 24 * 60,
});

export interface ResolvedPluginConfig {
  readonly enabledSites: readonly SiteId[];
  readonly disabledModels: Readonly<Record<string, readonly string[]>>;
  readonly generation: {
    readonly maxOutputTokens: number;
    readonly contextWindowTier: number;
  };
  readonly images: {
    readonly maxTotalBytes: number;
    readonly maxPerImageBytes: number;
    readonly maxImages: number;
    readonly pixelBudget: number;
  };
  readonly timeouts: {
    readonly headerMs: number;
    readonly firstContentMs: number;
    readonly idleMs: number;
  };
  readonly vpc: {
    readonly caCertPath: string;
    readonly insecureTls: boolean;
  };
  readonly stallGuard: {
    readonly enabled: boolean;
    readonly maxContinues: number;
  };
  readonly retry: {
    readonly maxDelayMs: number;
  };
  readonly pacing: {
    readonly enabled: boolean;
    readonly minIntervalMs: number;
    readonly cooldownBufferMs: number;
    readonly targetIntervalsMs: Readonly<Record<string, number>>;
    readonly targetAliases: Readonly<Record<string, string>>;
  };
  readonly webSearch: {
    readonly maxConcurrency: number;
    readonly minIntervalMs: number;
    readonly maxRetries: number;
    readonly totalTimeoutMs: number;
  };
  readonly debugTrace: {
    readonly enabled: boolean;
    readonly logPath: string;
  };
  readonly billing: {
    readonly syncSessionTitle: boolean;
    readonly mergeMode: PluginSettingsSnapshot['billingMergeMode'];
    readonly mergeWindowMs: number;
    readonly perTurn: boolean;
  };
}

type SettingsGroup = Exclude<
  keyof ResolvedPluginConfig,
  'enabledSites' | 'disabledModels' | 'retry' | 'pacing' | 'webSearch'
>;

interface IntFieldSpec {
  readonly kind: 'int';
  readonly snapshotKey: keyof PluginSettingsSnapshot;
  readonly group: SettingsGroup;
  readonly configKey: string;
  readonly defaultRaw: number;
  readonly min: number;
  readonly max: number;
  readonly allowZero?: boolean;
  readonly scale: number;
}

interface BoolFieldSpec {
  readonly kind: 'bool';
  readonly snapshotKey: keyof PluginSettingsSnapshot;
  readonly group: SettingsGroup;
  readonly configKey: string;
  readonly defaultRaw: boolean;
}

interface PathFieldSpec {
  readonly kind: 'path';
  readonly snapshotKey: keyof PluginSettingsSnapshot;
  readonly group: SettingsGroup;
  readonly configKey: string;
  readonly defaultRaw: string;
}

interface ModeFieldSpec {
  readonly kind: 'mergeMode';
  readonly snapshotKey: 'billingMergeMode';
  readonly group: 'billing';
  readonly configKey: 'mergeMode';
  readonly defaultRaw: PluginSettingsSnapshot['billingMergeMode'];
}

type FieldSpec = IntFieldSpec | BoolFieldSpec | PathFieldSpec | ModeFieldSpec;

const SETTING_SPECS: readonly FieldSpec[] = [
  {
    kind: 'int',
    snapshotKey: 'maxOutputTokens',
    group: 'generation',
    configKey: 'maxOutputTokens',
    defaultRaw: DEFAULT_MAX_OUTPUT_TOKENS,
    min: SETTINGS_BOUNDS.minOutputTokens,
    max: SETTINGS_BOUNDS.maxOutputTokens,
    allowZero: true,
    scale: 1,
  },
  {
    kind: 'int',
    snapshotKey: 'contextWindowTier',
    group: 'generation',
    configKey: 'contextWindowTier',
    defaultRaw: 0,
    min: SETTINGS_BOUNDS.minContextWindowTier,
    max: SETTINGS_BOUNDS.maxContextWindowTier,
    allowZero: true,
    scale: 1,
  },
  {
    kind: 'bool',
    snapshotKey: 'stallGuardEnabled',
    group: 'stallGuard',
    configKey: 'enabled',
    defaultRaw: true,
  },
  {
    kind: 'int',
    snapshotKey: 'stallGuardMaxContinues',
    group: 'stallGuard',
    configKey: 'maxContinues',
    defaultRaw: DEFAULT_MAX_AUTO_CONTINUES,
    min: 0,
    max: SETTINGS_BOUNDS.maxStallContinues,
    scale: 1,
  },
  {
    kind: 'int',
    snapshotKey: 'headerTimeoutSec',
    group: 'timeouts',
    configKey: 'headerMs',
    defaultRaw: DEFAULT_HEADER_TIMEOUT_MS,
    min: SETTINGS_BOUNDS.minTimeoutSec,
    max: SETTINGS_BOUNDS.maxTimeoutSec,
    scale: 1000,
  },
  {
    kind: 'int',
    snapshotKey: 'firstContentTimeoutSec',
    group: 'timeouts',
    configKey: 'firstContentMs',
    defaultRaw: DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
    min: SETTINGS_BOUNDS.minTimeoutSec,
    max: SETTINGS_BOUNDS.maxTimeoutSec,
    scale: 1000,
  },
  {
    kind: 'int',
    snapshotKey: 'idleTimeoutSec',
    group: 'timeouts',
    configKey: 'idleMs',
    defaultRaw: DEFAULT_IDLE_TIMEOUT_MS,
    min: SETTINGS_BOUNDS.minTimeoutSec,
    max: SETTINGS_BOUNDS.maxTimeoutSec,
    scale: 1000,
  },
  {
    kind: 'int',
    snapshotKey: 'imageMaxTotalMiB',
    group: 'images',
    configKey: 'maxTotalBytes',
    defaultRaw: DEFAULT_IMAGE_MAX_TOTAL_BYTES,
    min: SETTINGS_BOUNDS.minImageTotalMiB,
    max: SETTINGS_BOUNDS.maxImageTotalMiB,
    scale: BYTES_PER_MIB,
  },
  {
    kind: 'int',
    snapshotKey: 'imageMaxPerImageMiB',
    group: 'images',
    configKey: 'maxPerImageBytes',
    defaultRaw: DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES,
    min: SETTINGS_BOUNDS.minImagePerMiB,
    max: SETTINGS_BOUNDS.maxImagePerMiB,
    scale: BYTES_PER_MIB,
  },
  {
    kind: 'int',
    snapshotKey: 'imageMaxCount',
    group: 'images',
    configKey: 'maxImages',
    defaultRaw: DEFAULT_IMAGE_MAX_COUNT,
    min: SETTINGS_BOUNDS.minImageCount,
    max: SETTINGS_BOUNDS.maxImageCount,
    scale: 1,
  },
  {
    kind: 'int',
    snapshotKey: 'imageMaxPixels',
    group: 'images',
    configKey: 'pixelBudget',
    defaultRaw: DEFAULT_IMAGE_PIXEL_BUDGET,
    min: SETTINGS_BOUNDS.minImagePixels,
    max: SETTINGS_BOUNDS.maxImagePixels,
    scale: 1,
  },
  {
    kind: 'path',
    snapshotKey: 'vpcCaCertPath',
    group: 'vpc',
    configKey: 'caCertPath',
    defaultRaw: '',
  },
  {
    kind: 'bool',
    snapshotKey: 'vpcInsecureTls',
    group: 'vpc',
    configKey: 'insecureTls',
    defaultRaw: false,
  },
  {
    kind: 'bool',
    snapshotKey: 'debugTraceEnabled',
    group: 'debugTrace',
    configKey: 'enabled',
    defaultRaw: false,
  },
  {
    kind: 'path',
    snapshotKey: 'debugTraceLogPath',
    group: 'debugTrace',
    configKey: 'logPath',
    defaultRaw: '',
  },
  {
    kind: 'bool',
    snapshotKey: 'billingSyncSessionTitle',
    group: 'billing',
    configKey: 'syncSessionTitle',
    defaultRaw: false,
  },
  {
    kind: 'mergeMode',
    snapshotKey: 'billingMergeMode',
    group: 'billing',
    configKey: 'mergeMode',
    defaultRaw: 'turn',
  },
  {
    kind: 'int',
    snapshotKey: 'billingMergeWindowMin',
    group: 'billing',
    configKey: 'mergeWindowMs',
    defaultRaw: DEFAULT_BILLING_MERGE_WINDOW_MIN * 60_000,
    min: SETTINGS_BOUNDS.minBillingMergeMinutes,
    max: SETTINGS_BOUNDS.maxBillingMergeMinutes,
    allowZero: true,
    scale: 60_000,
  },
  {
    kind: 'bool',
    snapshotKey: 'billingPerTurn',
    group: 'billing',
    configKey: 'perTurn',
    defaultRaw: true,
  },
];

export function unwrapVolatileRef(value: unknown): unknown {
  if (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { get?: unknown }).get === 'function'
  ) {
    return (value as { get: () => unknown }).get();
  }
  return value;
}

export function asPlainRecord(value: unknown): Record<string, unknown> {
  const unwrapped = unwrapVolatileRef(value);
  return typeof unwrapped === 'object' && unwrapped !== null && !Array.isArray(unwrapped)
    ? (unwrapped as Record<string, unknown>)
    : {};
}

export function cleanModelIds(values: readonly unknown[]): string[] {
  return [
    ...new Set(
      values
        .filter((v): v is string => typeof v === 'string')
        .map((v) => v.trim())
        .filter(Boolean),
    ),
  ];
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function clampedNumberRecord(value: unknown, max: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [rawKey, rawValue] of Object.entries(asPlainRecord(value))) {
    const key = rawKey.trim();
    if (!key || typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue;
    out[key] = Math.max(0, Math.min(max, Math.round(rawValue)));
  }
  return out;
}

function cleanStringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(asPlainRecord(value))) {
    const key = rawKey.trim();
    const target = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!key || !target) continue;
    out[key] = target;
  }
  return out;
}

function isMergeMode(value: unknown): value is PluginSettingsSnapshot['billingMergeMode'] {
  return value === 'turn' || value === 'window' || value === 'none';
}

function resolveField(spec: FieldSpec, raw: unknown): number | boolean | string {
  if (spec.kind === 'mergeMode') return isMergeMode(raw) ? raw : spec.defaultRaw;
  if (spec.kind === 'bool') {
    return typeof raw === 'boolean' ? raw : spec.defaultRaw;
  }
  if (spec.kind === 'path') {
    return typeof raw === 'string' ? raw.trim() : spec.defaultRaw;
  }
  const minRaw = spec.min * spec.scale;
  const maxRaw = spec.max * spec.scale;
  if (spec.allowZero) {
    const capped = clampInt(raw, spec.defaultRaw, 0, maxRaw);
    return capped === 0 ? 0 : Math.max(minRaw, capped);
  }
  return clampInt(raw, spec.defaultRaw, minRaw, maxRaw);
}

export function readPluginConfig(raw: unknown): ResolvedPluginConfig {
  const rec = asPlainRecord(raw);

  const rawSites = rec.enabledSites;
  const enabledSites: SiteId[] = [];
  if (Array.isArray(rawSites)) {
    for (const item of rawSites) {
      const id = parseSiteId(item);
      if (id !== undefined && !enabledSites.includes(id)) enabledSites.push(id);
    }
  } else {
    enabledSites.push(...SITE_IDS);
  }

  const disabledModels: Record<string, readonly string[]> = {};
  const rawDisabled = asPlainRecord(rec[PREFS_CONFIG_FIELD]);
  for (const [k, v] of Object.entries(rawDisabled)) {
    const id = parseSiteId(k);
    if (id === undefined || !Array.isArray(v)) continue;
    disabledModels[id] = cleanModelIds(v);
  }

  const groups: Record<SettingsGroup, Record<string, unknown>> = {
    generation: {},
    images: {},
    timeouts: {},
    vpc: {},
    stallGuard: {},
    debugTrace: {},
    billing: {},
  };

  for (const spec of SETTING_SPECS) {
    const groupRec = asPlainRecord(rec[spec.group]);
    groups[spec.group][spec.configKey] = resolveField(spec, groupRec[spec.configKey]);
  }

  // Only an explicitly supplied legacy window selects a non-turn mode.
  const { mergeMode, mergeWindowMs } = asPlainRecord(rec.billing);
  if (
    mergeMode === undefined &&
    typeof mergeWindowMs === 'number' &&
    Number.isFinite(mergeWindowMs)
  ) {
    if (mergeWindowMs === 0) groups.billing.mergeMode = 'none';
    else if (mergeWindowMs > 0) groups.billing.mergeMode = 'window';
  }
  if (groups.billing.mergeMode === 'window' && groups.billing.mergeWindowMs === 0) {
    groups.billing.mergeWindowMs = DEFAULT_BILLING_MERGE_WINDOW_MIN * 60_000;
  }

  const images = groups.images as {
    maxTotalBytes: number;
    maxPerImageBytes: number;
    maxImages: number;
    pixelBudget: number;
  };
  images.maxTotalBytes = Math.max(images.maxPerImageBytes, images.maxTotalBytes);

  const rawRetry = asPlainRecord(rec.retry);
  const rawPacing = asPlainRecord(rec.pacing);
  const rawSearch = asPlainRecord(rec.webSearch);

  return {
    enabledSites,
    disabledModels,
    generation: groups.generation as ResolvedPluginConfig['generation'],
    images,
    timeouts: groups.timeouts as ResolvedPluginConfig['timeouts'],
    vpc: groups.vpc as ResolvedPluginConfig['vpc'],
    stallGuard: groups.stallGuard as ResolvedPluginConfig['stallGuard'],
    retry: {
      maxDelayMs: clampInt(
        rawRetry.maxDelayMs,
        DEFAULT_RETRY_MAX_DELAY_MS,
        SETTINGS_BOUNDS.minRetryMaxDelayMs,
        SETTINGS_BOUNDS.maxRetryMaxDelayMs,
      ),
    },
    pacing: {
      enabled: rawPacing.enabled !== false,
      minIntervalMs: clampInt(
        rawPacing.minIntervalMs,
        DEFAULT_PACING_MIN_INTERVAL_MS,
        0,
        SETTINGS_BOUNDS.maxPacingIntervalMs,
      ),
      cooldownBufferMs: clampInt(
        rawPacing.cooldownBufferMs,
        DEFAULT_PACING_COOLDOWN_BUFFER_MS,
        0,
        SETTINGS_BOUNDS.maxPacingBufferMs,
      ),
      targetIntervalsMs: clampedNumberRecord(
        rawPacing.targetIntervalsMs,
        SETTINGS_BOUNDS.maxPacingIntervalMs,
      ),
      targetAliases: cleanStringRecord(rawPacing.targetAliases),
    },
    webSearch: {
      maxConcurrency: clampInt(
        rawSearch.maxConcurrency,
        DEFAULT_WEB_SEARCH.maxConcurrency,
        1,
        SETTINGS_BOUNDS.maxWebSearchConcurrency,
      ),
      minIntervalMs: clampInt(
        rawSearch.minIntervalMs,
        DEFAULT_WEB_SEARCH.minIntervalMs,
        0,
        SETTINGS_BOUNDS.maxWebSearchIntervalMs,
      ),
      maxRetries: clampInt(
        rawSearch.maxRetries,
        DEFAULT_WEB_SEARCH.maxRetries,
        0,
        SETTINGS_BOUNDS.maxWebSearchRetries,
      ),
      totalTimeoutMs: clampInt(
        rawSearch.totalTimeoutMs,
        DEFAULT_WEB_SEARCH.totalTimeoutMs,
        SETTINGS_BOUNDS.minWebSearchTimeoutMs,
        SETTINGS_BOUNDS.maxWebSearchTimeoutMs,
      ),
    },
    debugTrace: groups.debugTrace as ResolvedPluginConfig['debugTrace'],
    billing: groups.billing as ResolvedPluginConfig['billing'],
  };
}

export function defaultSettingsSnapshot(): PluginSettingsSnapshot {
  return settingsSnapshotOf({});
}

export function settingsSnapshotOf(rawConfig: unknown): PluginSettingsSnapshot {
  const cfg = readPluginConfig(rawConfig);
  const out: Record<string, number | boolean | string> = {};
  for (const spec of SETTING_SPECS) {
    const rawVal = (cfg[spec.group] as Record<string, number | boolean | string>)[spec.configKey]!;
    out[spec.snapshotKey] =
      spec.kind === 'int' && spec.scale > 1 ? Math.round((rawVal as number) / spec.scale) : rawVal;
  }
  return out as unknown as PluginSettingsSnapshot;
}

export type SettingsValidationResult =
  | { readonly ok: true; readonly patch: PluginSettingsPatch }
  | { readonly ok: false; readonly error: string };

export function validateSettingsPatch(
  raw: unknown,
  current: PluginSettingsSnapshot,
): SettingsValidationResult {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ok: false, error: '请求体必须是 JSON 对象。' };
  }
  const rec = raw as Record<string, unknown>;
  const patch: Record<string, number | boolean | string> = {};

  for (const spec of SETTING_SPECS) {
    const key = spec.snapshotKey;
    if (!(key in rec)) continue;
    const val = rec[key];

    if (spec.kind === 'mergeMode') {
      if (!isMergeMode(val)) return { ok: false, error: `${key} 必须是 turn、window 或 none。` };
      patch[key] = val;
    } else if (spec.kind === 'bool') {
      if (typeof val !== 'boolean') return { ok: false, error: `${key} 必须是布尔值。` };
      patch[key] = val;
    } else if (spec.kind === 'path') {
      if (typeof val !== 'string') return { ok: false, error: `${key} 必须是字符串。` };
      const trimmed = val.trim();
      if (trimmed.length > SETTINGS_BOUNDS.maxPathLength) {
        return {
          ok: false,
          error: `${key} 长度不能超过 ${SETTINGS_BOUNDS.maxPathLength} 个字符。`,
        };
      }
      if (/[\0\r\n]/.test(trimmed)) {
        return { ok: false, error: `${key} 不能包含空字符或换行符。` };
      }
      patch[key] = trimmed;
    } else {
      if (typeof val !== 'number' || !Number.isInteger(val)) {
        return { ok: false, error: `${key} 必须是整数。` };
      }
      if (spec.allowZero && val === 0) {
        patch[key] = 0;
      } else if (val < spec.min || val > spec.max) {
        return {
          ok: false,
          error: `${key} 必须在 ${spec.min} 到 ${spec.max} 之间${spec.allowZero ? '（或 0）' : ''}。`,
        };
      } else {
        patch[key] = val;
      }
    }
  }

  const nextPerMiB =
    typeof patch.imageMaxPerImageMiB === 'number'
      ? patch.imageMaxPerImageMiB
      : current.imageMaxPerImageMiB;
  const nextTotalMiB =
    typeof patch.imageMaxTotalMiB === 'number' ? patch.imageMaxTotalMiB : current.imageMaxTotalMiB;
  if (nextPerMiB > nextTotalMiB) {
    return { ok: false, error: '单张图片上限不能大于单次请求总上限。' };
  }

  return { ok: true, patch: patch as PluginSettingsPatch };
}

export function nextSettingsRawConfig(
  current: Record<string, unknown>,
  patch: PluginSettingsPatch,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current };
  for (const spec of SETTING_SPECS) {
    const val = patch[spec.snapshotKey];
    if (val === undefined) continue;
    const rawValue = spec.kind === 'int' ? (val as number) * spec.scale : val;
    next[spec.group] = { ...asPlainRecord(next[spec.group]), [spec.configKey]: rawValue };
  }
  return next;
}
