/**
 * Host-only Schemastery bindings and `.volatile()` reference unwrapping.
 * Core and CLI use the pure `src/runtime/config.ts` helpers directly.
 */

import type { Dict, Volatile } from '@deepseek-ai/cosmokit';
import z from '@deepseek-ai/schemastery';
import {
  defaultSettingsSnapshot,
  nextSettingsRawConfig,
  type ResolvedPluginConfig,
  readPluginConfig as readPlainPluginConfig,
  SETTINGS_BOUNDS,
  settingsSnapshotOf as snapshotOfPlainConfig,
  validateSettingsPatch,
} from '../runtime/config.js';
import type { PluginSettingsSnapshot } from '../shared/contracts.js';

export type { ResolvedPluginConfig };
export { defaultSettingsSnapshot, nextSettingsRawConfig, SETTINGS_BOUNDS, validateSettingsPatch };

export type ConfigFieldDict = Dict<unknown>;
export type ConfigVolatile<T> = Volatile<T>;

function unwrapRef<T>(field: unknown): T | undefined {
  if (
    field !== null &&
    typeof field === 'object' &&
    typeof (field as { get?: unknown }).get === 'function'
  ) {
    return (field as { get: () => T }).get();
  }
  return field as T | undefined;
}

/**
 * Resolve one level of Schemastery `.volatile()` `{ get() }` wrappers into a
 * plain record suitable for host-independent `runtime/config` helpers.
 */
export function unwrapVolatileConfig(raw: unknown): Record<string, unknown> {
  const root = unwrapRef<unknown>(raw);
  if (typeof root !== 'object' || root === null || Array.isArray(root)) {
    return {};
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(root as Record<string, unknown>)) {
    out[key] = unwrapRef<unknown>(value);
  }
  return out;
}

export function readPluginConfig(raw: unknown): ResolvedPluginConfig {
  return readPlainPluginConfig(unwrapVolatileConfig(raw));
}

export function settingsSnapshotOf(raw: unknown): PluginSettingsSnapshot {
  return snapshotOfPlainConfig(unwrapVolatileConfig(raw));
}

const defaults = readPlainPluginConfig({});

export const Config = z.object({
  enabledSites: z
    .array(z.union([z.const('cn'), z.const('intl')]))
    .default([...defaults.enabledSites])
    .description('启用的千问办公站点（cn = 国内版，intl = 国际版）'),
  disabledModels: z
    .dict(z.array(z.string()))
    .default({})
    .volatile()
    .description('按站点记录已停用的模型 key（如 { cn: ["flash"] }）'),
  generation: z
    .object({
      maxOutputTokens: z.number().default(defaults.generation.maxOutputTokens),
      contextWindowTier: z.number().default(defaults.generation.contextWindowTier),
    })
    .default(defaults.generation)
    .volatile()
    .description(
      '生成参数：maxOutputTokens（0 = 由上游决定；默认 131072）与 contextWindowTier（0 = 跟随模型默认）',
    ),
  images: z
    .object({
      maxTotalBytes: z.number().default(defaults.images.maxTotalBytes),
      maxPerImageBytes: z.number().default(defaults.images.maxPerImageBytes),
      maxImages: z.number().default(defaults.images.maxImages),
      pixelBudget: z.number().default(defaults.images.pixelBudget),
    })
    .default(defaults.images)
    .volatile()
    .description('视觉请求图片预算：单次总字节、单张字节、最大张数与单图像素预算'),
  timeouts: z
    .object({
      headerMs: z.number().default(defaults.timeouts.headerMs),
      firstContentMs: z.number().default(defaults.timeouts.firstContentMs),
      idleMs: z.number().default(defaults.timeouts.idleMs),
    })
    .default(defaults.timeouts)
    .volatile()
    .description('上游响应头 / 首帧 / 流空闲超时（毫秒）'),
  vpc: z
    .object({
      caCertPath: z.string().default(defaults.vpc.caCertPath),
      insecureTls: z.boolean().default(defaults.vpc.insecureTls),
    })
    .default(defaults.vpc)
    .volatile()
    .description('企业 VPC 网关 TLS 配置：caCertPath 自签根证书路径或显式开启 insecureTls'),
  stallGuard: z
    .object({
      enabled: z.boolean().default(defaults.stallGuard.enabled),
      maxContinues: z.number().default(defaults.stallGuard.maxContinues),
    })
    .default(defaults.stallGuard)
    .volatile()
    .description('「只说不做」自动续跑守卫开关与每次用户输入后的最大续跑次数'),
  retry: z
    .object({
      maxDelayMs: z.number().default(defaults.retry.maxDelayMs),
    })
    .default(defaults.retry)
    .volatile()
    .description('模型请求重试的单次最长等待（毫秒，默认 60000，不影响联网搜索）'),
  pacing: z
    .object({
      enabled: z.boolean().default(defaults.pacing.enabled),
      minIntervalMs: z.number().default(defaults.pacing.minIntervalMs),
      cooldownBufferMs: z.number().default(defaults.pacing.cooldownBufferMs),
      targetIntervalsMs: z.dict(z.number()).default({}),
      targetAliases: z.dict(z.string()).default({}),
    })
    .default({
      enabled: defaults.pacing.enabled,
      minIntervalMs: defaults.pacing.minIntervalMs,
      cooldownBufferMs: defaults.pacing.cooldownBufferMs,
      targetIntervalsMs: {},
      targetAliases: {},
    })
    .volatile()
    .description(
      '按模型设置请求间隔、别名与 429 冷却。enabled 仅控制模型；联网搜索沿用 cooldownBufferMs。',
    ),
  webSearch: z
    .object({
      maxConcurrency: z.number().default(defaults.webSearch.maxConcurrency),
      minIntervalMs: z.number().default(defaults.webSearch.minIntervalMs),
      maxRetries: z.number().default(defaults.webSearch.maxRetries),
      totalTimeoutMs: z.number().default(defaults.webSearch.totalTimeoutMs),
    })
    .default(defaults.webSearch)
    .volatile()
    .description(
      '每账号联网搜索并发上限、最小发送间隔（毫秒）、429 重试次数及单条查询总预算（毫秒）',
    ),
  debugTrace: z
    .object({
      enabled: z.boolean().default(defaults.debugTrace.enabled),
      logPath: z.string().default(defaults.debugTrace.logPath),
    })
    .default(defaults.debugTrace)
    .volatile()
    .description('请求级异步 JSONL 诊断日志（默认关闭）'),
  billing: z
    .object({
      syncSessionTitle: z.boolean().default(defaults.billing.syncSessionTitle),
      // Preserve omitted fields so the runtime can distinguish legacy window-only configs.
      mergeMode: z.union([z.const('turn'), z.const('window'), z.const('none')]),
      mergeWindowMs: z.number(),
      perTurn: z.boolean().default(defaults.billing.perTurn),
    })
    .default(defaults.billing)
    .volatile()
    .description(
      '默认按 DSH 轮次归集，支持固定窗口或不合并。开启标题同步将向千问办公发送会话名称，可能包含首条消息片段。',
    ),
});
