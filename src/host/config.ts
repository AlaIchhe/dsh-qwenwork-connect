/**
 * Schemastery plugin Config schema and pure model-preference / runtime-settings helpers.
 * All hot-reloadable fields use `.volatile()` so edits apply immediately without restart.
 */

import z from '@deepseek-ai/schemastery';
import {
  DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
  DEFAULT_HEADER_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
} from '../runtime/stream-watchdog.js';
import {
  describeModel,
  resolveModelContextWindow,
  type ModelCatalogEntry,
} from '../shared/catalog.js';
import type {
  CardModelItem,
  PluginSettingsPatch,
  PluginSettingsSnapshot,
} from '../shared/contracts.js';
import {
  DEFAULT_MAX_OUTPUT_TOKENS,
  HARD_MAX_OUTPUT_TOKENS,
  SITE_IDS,
  parseSiteId,
  type SiteId,
} from '../shared/sites.js';

const PREFS_CONFIG_FIELD = 'disabledModels';
const DEFAULT_MAX_AUTO_CONTINUES = 2;

/** Aligned with QwenWork 2.5.2 `OPENCODE_NATIVE_IMAGE_LIMITS` (4 MiB/img, 12 MiB total, 10 imgs, <=32MP). */
export const DEFAULT_IMAGE_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_IMAGE_MAX_COUNT = 10;
export const DEFAULT_IMAGE_PIXEL_BUDGET = 4_194_304; // 2048 x 2048

/** Retry ceiling and client-side pacing defaults (see QwenWorkLlmAdapter). */
export const DEFAULT_RETRY_MAX_DELAY_MS = 60_000;
export const DEFAULT_PACING_MIN_INTERVAL_MS = 2_500;
export const DEFAULT_PACING_COOLDOWN_BUFFER_MS = 500;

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
  maxImagePixels: 32_000_000, // QwenWork 2.5.2 native 32MP ceiling
  minRetryMaxDelayMs: 10_000,
  maxRetryMaxDelayMs: 600_000,
  maxPacingIntervalMs: 60_000,
  maxPacingBufferMs: 60_000,
  maxPathLength: 1024,
});

const BYTES_PER_MIB = 1024 * 1024;

export const Config = z.object({
  enabledSites: z
    .array(z.union([z.const('cn'), z.const('intl')]))
    .default(['cn', 'intl'])
    .description('启用的千问办公站点（cn = 国内版，intl = 国际版）'),
  disabledModels: z
    .dict(z.array(z.string()))
    .default({})
    .volatile()
    .description('按站点记录已停用的模型 key（如 { cn: ["flash"] }）'),
  generation: z
    .object({
      maxOutputTokens: z.number().default(DEFAULT_MAX_OUTPUT_TOKENS),
      contextWindowTier: z.number().default(0),
    })
    .default({ maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS, contextWindowTier: 0 })
    .volatile()
    .description('生成参数：maxOutputTokens（0 = 由上游决定；默认 131072）与 contextWindowTier（0 = 跟随模型默认）'),
  images: z
    .object({
      maxTotalBytes: z.number().default(DEFAULT_IMAGE_MAX_TOTAL_BYTES),
      maxPerImageBytes: z.number().default(DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES),
      maxImages: z.number().default(DEFAULT_IMAGE_MAX_COUNT),
      pixelBudget: z.number().default(DEFAULT_IMAGE_PIXEL_BUDGET),
    })
    .default({
      maxTotalBytes: DEFAULT_IMAGE_MAX_TOTAL_BYTES,
      maxPerImageBytes: DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES,
      maxImages: DEFAULT_IMAGE_MAX_COUNT,
      pixelBudget: DEFAULT_IMAGE_PIXEL_BUDGET,
    })
    .volatile()
    .description('视觉请求图片预算：单次总字节、单张字节、最大张数与单图像素预算'),
  timeouts: z
    .object({
      headerMs: z.number().default(DEFAULT_HEADER_TIMEOUT_MS),
      firstContentMs: z.number().default(DEFAULT_FIRST_CONTENT_TIMEOUT_MS),
      idleMs: z.number().default(DEFAULT_IDLE_TIMEOUT_MS),
    })
    .default({
      headerMs: DEFAULT_HEADER_TIMEOUT_MS,
      firstContentMs: DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
      idleMs: DEFAULT_IDLE_TIMEOUT_MS,
    })
    .volatile()
    .description('上游响应头 / 首帧 / 流空闲超时（毫秒）'),
  vpc: z
    .object({
      caCertPath: z.string().default(''),
      insecureTls: z.boolean().default(false),
    })
    .default({ caCertPath: '', insecureTls: false })
    .volatile()
    .description('企业 VPC 网关 TLS 配置：caCertPath 自签根证书路径或显式开启 insecureTls'),
  stallGuard: z
    .object({
      enabled: z.boolean().default(true),
      maxContinues: z.number().default(DEFAULT_MAX_AUTO_CONTINUES),
    })
    .default({ enabled: true, maxContinues: DEFAULT_MAX_AUTO_CONTINUES })
    .volatile()
    .description('「只说不做」自动续跑守卫开关与单轮最大续跑次数'),
  retry: z
    .object({
      maxDelayMs: z.number().default(DEFAULT_RETRY_MAX_DELAY_MS),
    })
    .default({ maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS })
    .volatile()
    .description('上游请求重试的单次最长等待（毫秒），默认 60000；用于覆盖 Retry-After 大于内置 10s 上限的情况'),
  pacing: z
    .object({
      enabled: z.boolean().default(true),
      minIntervalMs: z.number().default(DEFAULT_PACING_MIN_INTERVAL_MS),
      cooldownBufferMs: z.number().default(DEFAULT_PACING_COOLDOWN_BUFFER_MS),
      targetIntervalsMs: z.dict(z.number()).default({}),
      targetAliases: z.dict(z.string()).default({}),
    })
    .default({
      enabled: true,
      minIntervalMs: DEFAULT_PACING_MIN_INTERVAL_MS,
      cooldownBufferMs: DEFAULT_PACING_COOLDOWN_BUFFER_MS,
      targetIntervalsMs: {},
      targetAliases: {},
    })
    .volatile()
    .description('客户端请求节流：按上游限流桶 target 设定相邻请求最小间隔与 429 冷却缓冲；targetAliases 把多个模型 id 归并到同一桶'),
  debugTrace: z
    .object({
      enabled: z.boolean().default(false),
      logPath: z.string().default(''),
    })
    .default({ enabled: false, logPath: '' })
    .volatile()
    .description('请求级异步 JSONL 诊断日志（默认关闭）'),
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
  readonly debugTrace: {
    readonly enabled: boolean;
    readonly logPath: string;
  };
}

function unwrap<T>(field: unknown): T | undefined {
  if (
    field !== null &&
    typeof field === 'object' &&
    typeof (field as { get?: unknown }).get === 'function'
  ) {
    return (field as { get: () => T }).get();
  }
  return field as T | undefined;
}

function asRecord(value: unknown): Record<string, unknown> {
  const resolved = unwrap<unknown>(value);
  return typeof resolved === 'object' && resolved !== null && !Array.isArray(resolved)
    ? (resolved as Record<string, unknown>)
    : {};
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/** Keeps non-empty keys with a finite non-negative integer value, clamped to `max`. */
function clampedNumberRecord(value: unknown, max: number): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [rawKey, rawValue] of Object.entries(asRecord(value))) {
    const key = rawKey.trim();
    if (!key || typeof rawValue !== 'number' || !Number.isFinite(rawValue)) continue;
    out[key] = Math.max(0, Math.min(max, Math.round(rawValue)));
  }
  return out;
}

/** Keeps pairs whose key and value are both non-empty strings. */
function stringRecord(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(asRecord(value))) {
    const key = rawKey.trim();
    const target = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!key || !target) continue;
    out[key] = target;
  }
  return out;
}

function parseMaxOutputTokens(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_MAX_OUTPUT_TOKENS;
  const rounded = Math.round(value);
  if (rounded <= 0) return 0;
  return Math.max(SETTINGS_BOUNDS.minOutputTokens, Math.min(SETTINGS_BOUNDS.maxOutputTokens, rounded));
}

function parseContextWindowTier(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const rounded = Math.round(value);
  if (rounded <= 0) return 0;
  return Math.max(
    SETTINGS_BOUNDS.minContextWindowTier,
    Math.min(SETTINGS_BOUNDS.maxContextWindowTier, rounded),
  );
}

export function readPluginConfig(raw: unknown): ResolvedPluginConfig {
  const rec = asRecord(raw);

  const rawSitesVal = unwrap<unknown>(rec.enabledSites);
  const rawSites = Array.isArray(rawSitesVal) ? rawSitesVal : SITE_IDS;
  const parsedSites: SiteId[] = [];
  for (const item of rawSites) {
    const id = parseSiteId(item);
    if (id !== undefined && !parsedSites.includes(id)) parsedSites.push(id);
  }
  const enabledSites: readonly SiteId[] = parsedSites.length > 0 ? parsedSites : [...SITE_IDS];

  const disabledModels: Record<string, readonly string[]> = {};
  const rawDisabled = asRecord(rec[PREFS_CONFIG_FIELD]);
  for (const [k, v] of Object.entries(rawDisabled)) {
    const id = parseSiteId(k);
    if (id === undefined || !Array.isArray(v)) continue;
    disabledModels[id] = [
      ...new Set(v.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim())),
    ];
  }

  const gen = asRecord(rec.generation);
  const img = asRecord(rec.images);
  const timeouts = asRecord(rec.timeouts);
  const vpc = asRecord(rec.vpc);
  const stall = asRecord(rec.stallGuard);
  const retry = asRecord(rec.retry);
  const pacing = asRecord(rec.pacing);
  const trace = asRecord(rec.debugTrace);

  const maxPerImageBytes = clampInt(
    img.maxPerImageBytes,
    DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES,
    SETTINGS_BOUNDS.minImagePerMiB * BYTES_PER_MIB,
    SETTINGS_BOUNDS.maxImagePerMiB * BYTES_PER_MIB,
  );
  const maxTotalBytes = Math.max(
    maxPerImageBytes,
    clampInt(
      img.maxTotalBytes,
      DEFAULT_IMAGE_MAX_TOTAL_BYTES,
      SETTINGS_BOUNDS.minImageTotalMiB * BYTES_PER_MIB,
      SETTINGS_BOUNDS.maxImageTotalMiB * BYTES_PER_MIB,
    ),
  );

  return {
    enabledSites,
    disabledModels,
    generation: {
      maxOutputTokens: parseMaxOutputTokens(gen.maxOutputTokens),
      contextWindowTier: parseContextWindowTier(gen.contextWindowTier),
    },
    images: {
      maxTotalBytes,
      maxPerImageBytes,
      maxImages: clampInt(
        img.maxImages,
        DEFAULT_IMAGE_MAX_COUNT,
        SETTINGS_BOUNDS.minImageCount,
        SETTINGS_BOUNDS.maxImageCount,
      ),
      pixelBudget: clampInt(
        img.pixelBudget,
        DEFAULT_IMAGE_PIXEL_BUDGET,
        SETTINGS_BOUNDS.minImagePixels,
        SETTINGS_BOUNDS.maxImagePixels,
      ),
    },
    timeouts: {
      headerMs: clampInt(
        timeouts.headerMs,
        DEFAULT_HEADER_TIMEOUT_MS,
        SETTINGS_BOUNDS.minTimeoutSec * 1000,
        SETTINGS_BOUNDS.maxTimeoutSec * 1000,
      ),
      firstContentMs: clampInt(
        timeouts.firstContentMs,
        DEFAULT_FIRST_CONTENT_TIMEOUT_MS,
        SETTINGS_BOUNDS.minTimeoutSec * 1000,
        SETTINGS_BOUNDS.maxTimeoutSec * 1000,
      ),
      idleMs: clampInt(
        timeouts.idleMs,
        DEFAULT_IDLE_TIMEOUT_MS,
        SETTINGS_BOUNDS.minTimeoutSec * 1000,
        SETTINGS_BOUNDS.maxTimeoutSec * 1000,
      ),
    },
    vpc: {
      caCertPath: typeof vpc.caCertPath === 'string' ? vpc.caCertPath.trim() : '',
      insecureTls: vpc.insecureTls === true,
    },
    stallGuard: {
      enabled: stall.enabled !== false,
      maxContinues: clampInt(
        stall.maxContinues,
        DEFAULT_MAX_AUTO_CONTINUES,
        0,
        SETTINGS_BOUNDS.maxStallContinues,
      ),
    },
    retry: {
      maxDelayMs: clampInt(
        retry.maxDelayMs,
        DEFAULT_RETRY_MAX_DELAY_MS,
        SETTINGS_BOUNDS.minRetryMaxDelayMs,
        SETTINGS_BOUNDS.maxRetryMaxDelayMs,
      ),
    },
    pacing: {
      enabled: pacing.enabled !== false,
      minIntervalMs: clampInt(
        pacing.minIntervalMs,
        DEFAULT_PACING_MIN_INTERVAL_MS,
        0,
        SETTINGS_BOUNDS.maxPacingIntervalMs,
      ),
      cooldownBufferMs: clampInt(
        pacing.cooldownBufferMs,
        DEFAULT_PACING_COOLDOWN_BUFFER_MS,
        0,
        SETTINGS_BOUNDS.maxPacingBufferMs,
      ),
      targetIntervalsMs: clampedNumberRecord(
        pacing.targetIntervalsMs,
        SETTINGS_BOUNDS.maxPacingIntervalMs,
      ),
      targetAliases: stringRecord(pacing.targetAliases),
    },
    debugTrace: {
      enabled: trace.enabled === true,
      logPath: typeof trace.logPath === 'string' ? trace.logPath.trim() : '',
    },
  };
}

export function disabledForSite(rawConfig: unknown, siteId: SiteId): string[] {
  return [...(readPluginConfig(rawConfig).disabledModels[siteId] ?? [])];
}

export function filterEnabledModels(
  catalog: readonly ModelCatalogEntry[],
  disabled: readonly string[],
): ModelCatalogEntry[] {
  const off = new Set(disabled);
  return catalog.filter((entry) => !off.has(entry.id));
}

export function catalogForCard(
  catalog: readonly ModelCatalogEntry[],
  disabled: readonly string[],
  contextWindowTier = 0,
): CardModelItem[] {
  const off = new Set(disabled);
  return catalog.map((entry) => {
    const contextWindow = resolveModelContextWindow(entry, contextWindowTier);
    return {
      id: entry.id,
      name: entry.shortName || entry.id,
      description: entry.description ?? describeModel(entry, contextWindow),
      format: entry.format,
      contextWindow,
      supportsImages: entry.supportsImages,
      rate: entry.billingRate,
      ...(entry.originalBillingRate !== undefined ? { originalRate: entry.originalBillingRate } : {}),
      ...(entry.promotion?.active && entry.promotion.badge
        ? { promotionBadge: entry.promotion.badge }
        : {}),
      enabled: !off.has(entry.id),
      ...(entry.isDefault === true ? { isDefault: true } : {}),
      ...(entry.isFrontier === true ? { isFrontier: true } : {}),
      ...(entry.isNew === true ? { isNew: true } : {}),
    };
  });
}

export function wouldLeaveNone(
  catalog: readonly ModelCatalogEntry[],
  disabled: readonly string[],
  modelId: string,
  enabled: boolean,
): boolean {
  if (enabled) return false;
  const off = new Set(disabled);
  off.add(modelId);
  return catalog.length > 0 && catalog.every((entry) => off.has(entry.id));
}

export function nextRawConfig(
  current: Record<string, unknown>,
  siteId: SiteId,
  modelId: string,
  enabled: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> = { ...asRecord(current) };
  const existingMap = asRecord(base[PREFS_CONFIG_FIELD]);
  const nextMap: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(existingMap)) {
    if (!Array.isArray(value)) continue;
    const clean = [
      ...new Set(
        value
          .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
          .map((s) => s.trim()),
      ),
    ];
    if (clean.length > 0) nextMap[key] = clean;
  }

  const nextSet = new Set(nextMap[siteId] ?? []);
  if (enabled) nextSet.delete(modelId);
  else nextSet.add(modelId);

  if (nextSet.size === 0) {
    delete nextMap[siteId];
  } else {
    nextMap[siteId] = [...nextSet];
  }

  if (Object.keys(nextMap).length === 0) {
    delete base[PREFS_CONFIG_FIELD];
  } else {
    base[PREFS_CONFIG_FIELD] = nextMap;
  }
  return base;
}

export function defaultSettingsSnapshot(): PluginSettingsSnapshot {
  return {
    maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS,
    contextWindowTier: 0,
    stallGuardEnabled: true,
    stallGuardMaxContinues: DEFAULT_MAX_AUTO_CONTINUES,
    headerTimeoutSec: Math.round(DEFAULT_HEADER_TIMEOUT_MS / 1000),
    firstContentTimeoutSec: Math.round(DEFAULT_FIRST_CONTENT_TIMEOUT_MS / 1000),
    idleTimeoutSec: Math.round(DEFAULT_IDLE_TIMEOUT_MS / 1000),
    imageMaxTotalMiB: Math.round(DEFAULT_IMAGE_MAX_TOTAL_BYTES / BYTES_PER_MIB),
    imageMaxPerImageMiB: Math.round(DEFAULT_IMAGE_MAX_PER_IMAGE_BYTES / BYTES_PER_MIB),
    imageMaxCount: DEFAULT_IMAGE_MAX_COUNT,
    imageMaxPixels: DEFAULT_IMAGE_PIXEL_BUDGET,
    vpcCaCertPath: '',
    vpcInsecureTls: false,
    debugTraceEnabled: false,
    debugTraceLogPath: '',
  };
}

export function settingsSnapshotOf(rawConfig: unknown): PluginSettingsSnapshot {
  const cfg = readPluginConfig(rawConfig);
  return {
    maxOutputTokens: cfg.generation.maxOutputTokens,
    contextWindowTier: cfg.generation.contextWindowTier,
    stallGuardEnabled: cfg.stallGuard.enabled,
    stallGuardMaxContinues: cfg.stallGuard.maxContinues,
    headerTimeoutSec: Math.round(cfg.timeouts.headerMs / 1000),
    firstContentTimeoutSec: Math.round(cfg.timeouts.firstContentMs / 1000),
    idleTimeoutSec: Math.round(cfg.timeouts.idleMs / 1000),
    imageMaxTotalMiB: Math.round(cfg.images.maxTotalBytes / BYTES_PER_MIB),
    imageMaxPerImageMiB: Math.round(cfg.images.maxPerImageBytes / BYTES_PER_MIB),
    imageMaxCount: cfg.images.maxImages,
    imageMaxPixels: cfg.images.pixelBudget,
    vpcCaCertPath: cfg.vpc.caCertPath,
    vpcInsecureTls: cfg.vpc.insecureTls,
    debugTraceEnabled: cfg.debugTrace.enabled,
    debugTraceLogPath: cfg.debugTrace.logPath,
  };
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

  const checkInt = (
    key: keyof PluginSettingsSnapshot,
    min: number,
    max: number,
    allowZero = false,
  ): string | null => {
    if (!(key in rec)) return null;
    const val = rec[key];
    if (typeof val !== 'number' || !Number.isInteger(val)) {
      return `${key} 必须是整数。`;
    }
    if (allowZero && val === 0) {
      patch[key] = 0;
      return null;
    }
    if (val < min || val > max) {
      return `${key} 必须在 ${min} 到 ${max} 之间${allowZero ? '（或 0）' : ''}。`;
    }
    patch[key] = val;
    return null;
  };

  const checkBool = (key: keyof PluginSettingsSnapshot): string | null => {
    if (!(key in rec)) return null;
    const val = rec[key];
    if (typeof val !== 'boolean') return `${key} 必须是布尔值。`;
    patch[key] = val;
    return null;
  };

  const checkPathString = (key: keyof PluginSettingsSnapshot): string | null => {
    if (!(key in rec)) return null;
    const val = rec[key];
    if (typeof val !== 'string') return `${key} 必须是字符串。`;
    const trimmed = val.trim();
    if (trimmed.length > SETTINGS_BOUNDS.maxPathLength) {
      return `${key} 长度不能超过 ${SETTINGS_BOUNDS.maxPathLength} 个字符。`;
    }
    if (/[\0\r\n]/.test(trimmed)) {
      return `${key} 不能包含空字符或换行符。`;
    }
    patch[key] = trimmed;
    return null;
  };

  const errors = [
    checkInt('maxOutputTokens', SETTINGS_BOUNDS.minOutputTokens, SETTINGS_BOUNDS.maxOutputTokens, true),
    checkInt(
      'contextWindowTier',
      SETTINGS_BOUNDS.minContextWindowTier,
      SETTINGS_BOUNDS.maxContextWindowTier,
      true,
    ),
    checkBool('stallGuardEnabled'),
    checkInt('stallGuardMaxContinues', 0, SETTINGS_BOUNDS.maxStallContinues),
    checkInt('headerTimeoutSec', SETTINGS_BOUNDS.minTimeoutSec, SETTINGS_BOUNDS.maxTimeoutSec),
    checkInt('firstContentTimeoutSec', SETTINGS_BOUNDS.minTimeoutSec, SETTINGS_BOUNDS.maxTimeoutSec),
    checkInt('idleTimeoutSec', SETTINGS_BOUNDS.minTimeoutSec, SETTINGS_BOUNDS.maxTimeoutSec),
    checkInt('imageMaxTotalMiB', SETTINGS_BOUNDS.minImageTotalMiB, SETTINGS_BOUNDS.maxImageTotalMiB),
    checkInt('imageMaxPerImageMiB', SETTINGS_BOUNDS.minImagePerMiB, SETTINGS_BOUNDS.maxImagePerMiB),
    checkInt('imageMaxCount', SETTINGS_BOUNDS.minImageCount, SETTINGS_BOUNDS.maxImageCount),
    checkInt('imageMaxPixels', SETTINGS_BOUNDS.minImagePixels, SETTINGS_BOUNDS.maxImagePixels),
    checkPathString('vpcCaCertPath'),
    checkBool('vpcInsecureTls'),
    checkBool('debugTraceEnabled'),
    checkPathString('debugTraceLogPath'),
  ].filter((msg): msg is string => msg !== null);

  if (errors.length > 0) {
    return { ok: false, error: errors[0]! };
  }

  const nextPerMiB =
    typeof patch.imageMaxPerImageMiB === 'number'
      ? patch.imageMaxPerImageMiB
      : current.imageMaxPerImageMiB;
  const nextTotalMiB =
    typeof patch.imageMaxTotalMiB === 'number'
      ? patch.imageMaxTotalMiB
      : current.imageMaxTotalMiB;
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

  if (patch.maxOutputTokens !== undefined || patch.contextWindowTier !== undefined) {
    next.generation = {
      ...asRecord(current.generation),
      ...(patch.maxOutputTokens !== undefined ? { maxOutputTokens: patch.maxOutputTokens } : {}),
      ...(patch.contextWindowTier !== undefined
        ? { contextWindowTier: patch.contextWindowTier }
        : {}),
    };
  }
  if (patch.stallGuardEnabled !== undefined || patch.stallGuardMaxContinues !== undefined) {
    next.stallGuard = {
      ...asRecord(current.stallGuard),
      ...(patch.stallGuardEnabled !== undefined ? { enabled: patch.stallGuardEnabled } : {}),
      ...(patch.stallGuardMaxContinues !== undefined
        ? { maxContinues: patch.stallGuardMaxContinues }
        : {}),
    };
  }
  if (
    patch.headerTimeoutSec !== undefined ||
    patch.firstContentTimeoutSec !== undefined ||
    patch.idleTimeoutSec !== undefined
  ) {
    next.timeouts = {
      ...asRecord(current.timeouts),
      ...(patch.headerTimeoutSec !== undefined ? { headerMs: patch.headerTimeoutSec * 1000 } : {}),
      ...(patch.firstContentTimeoutSec !== undefined
        ? { firstContentMs: patch.firstContentTimeoutSec * 1000 }
        : {}),
      ...(patch.idleTimeoutSec !== undefined ? { idleMs: patch.idleTimeoutSec * 1000 } : {}),
    };
  }
  if (
    patch.imageMaxTotalMiB !== undefined ||
    patch.imageMaxPerImageMiB !== undefined ||
    patch.imageMaxCount !== undefined ||
    patch.imageMaxPixels !== undefined
  ) {
    next.images = {
      ...asRecord(current.images),
      ...(patch.imageMaxTotalMiB !== undefined
        ? { maxTotalBytes: patch.imageMaxTotalMiB * BYTES_PER_MIB }
        : {}),
      ...(patch.imageMaxPerImageMiB !== undefined
        ? { maxPerImageBytes: patch.imageMaxPerImageMiB * BYTES_PER_MIB }
        : {}),
      ...(patch.imageMaxCount !== undefined ? { maxImages: patch.imageMaxCount } : {}),
      ...(patch.imageMaxPixels !== undefined ? { pixelBudget: patch.imageMaxPixels } : {}),
    };
  }
  if (patch.vpcCaCertPath !== undefined || patch.vpcInsecureTls !== undefined) {
    next.vpc = {
      ...asRecord(current.vpc),
      ...(patch.vpcCaCertPath !== undefined ? { caCertPath: patch.vpcCaCertPath } : {}),
      ...(patch.vpcInsecureTls !== undefined ? { insecureTls: patch.vpcInsecureTls } : {}),
    };
  }
  if (patch.debugTraceEnabled !== undefined || patch.debugTraceLogPath !== undefined) {
    next.debugTrace = {
      ...asRecord(current.debugTrace),
      ...(patch.debugTraceEnabled !== undefined ? { enabled: patch.debugTraceEnabled } : {}),
      ...(patch.debugTraceLogPath !== undefined ? { logPath: patch.debugTraceLogPath } : {}),
    };
  }

  return next;
}
