/**
 * Shared bucket naming and scheduling policy builders for per-account RequestScheduler instances.
 */

import type { ResolvedPluginConfig } from '../config.js';
import type { SchedulingPolicy } from './request-scheduler.js';

export const WEB_SEARCH_BUCKET = 'tool:web-search';
export const WEB_SEARCH_MAX_QUEUE = 32;

export interface ModelPacingTarget {
  readonly bucket: string;
  readonly modelKey: string;
  readonly bucketKey: string;
}

export function resolveModelPacingTarget(
  model: string,
  pacing: ResolvedPluginConfig['pacing'],
): ModelPacingTarget {
  // Config keys and upstream model IDs are case-sensitive, as in the original pacer.
  const modelKey = model;
  const alias = pacing.targetAliases[modelKey];
  const bucketKey = typeof alias === 'string' && alias !== '' ? alias : modelKey || 'default';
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
  const intervals = pacing.targetIntervalsMs;
  if (typeof intervals[bucketKey] === 'number') return intervals[bucketKey];
  if (typeof intervals[modelKey] === 'number') return intervals[modelKey];
  return pacing.minIntervalMs;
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
