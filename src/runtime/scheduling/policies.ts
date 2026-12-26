/**
 * Shared bucket naming and scheduling policy builders for per-account RequestScheduler instances.
 */

import type { ResolvedPluginConfig } from '../config.js';
import type { SchedulingPolicy } from './request-scheduler.js';

export const WEB_SEARCH_BUCKET = 'tool:web-search';
export const WEB_SEARCH_MAX_QUEUE = 32;

export function normalizePacingTarget(name: string): string {
  return name.trim().toLowerCase();
}

export interface ModelPacingTarget {
  readonly bucket: string;
  readonly modelKey: string;
  readonly bucketKey: string;
}

export function resolveModelPacingTarget(
  model: string,
  pacing: ResolvedPluginConfig['pacing'],
): ModelPacingTarget {
  const modelKey = normalizePacingTarget(model);
  const alias = pacing.targetAliases[modelKey];
  const bucketKey = alias !== undefined && alias !== '' ? normalizePacingTarget(alias) : modelKey;
  return {
    bucket: `model:${bucketKey}`,
    modelKey,
    bucketKey,
  };
}

export function resolveModelMinIntervalMs(
  modelKey: string,
  bucketKey: string,
  pacing: ResolvedPluginConfig['pacing'],
): number {
  return (
    pacing.targetIntervalsMs[modelKey] ??
    pacing.targetIntervalsMs[bucketKey] ??
    pacing.minIntervalMs
  );
}

export function createAccountSchedulingPolicy(
  getConfig: () => ResolvedPluginConfig,
): (bucket: string) => SchedulingPolicy {
  return (bucket: string): SchedulingPolicy => {
    const cfg = getConfig();
    if (bucket === WEB_SEARCH_BUCKET) {
      return {
        maxConcurrency: cfg.webSearch.maxConcurrency,
        minIntervalMs: cfg.webSearch.minIntervalMs,
        cooldownBufferMs: cfg.pacing.cooldownBufferMs,
        maxQueue: WEB_SEARCH_MAX_QUEUE,
      };
    }
    return {
      maxConcurrency: Number.POSITIVE_INFINITY,
      minIntervalMs: cfg.pacing.minIntervalMs,
      cooldownBufferMs: cfg.pacing.cooldownBufferMs,
      disabled: !cfg.pacing.enabled,
    };
  };
}
