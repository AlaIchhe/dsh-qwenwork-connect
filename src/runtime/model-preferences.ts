/**
 * Per-site model visibility preferences and UI card projections.
 */

import {
  describeModel,
  type ModelCatalogEntry,
  resolveModelContextWindow,
} from '../shared/catalog.js';
import type { CardModelItem } from '../shared/contracts.js';
import type { SiteId } from '../shared/sites.js';
import { asPlainRecord, cleanModelIds, PREFS_CONFIG_FIELD, readPluginConfig } from './config.js';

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
      ...(entry.originalBillingRate !== undefined
        ? { originalRate: entry.originalBillingRate }
        : {}),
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
  const base: Record<string, unknown> = { ...asPlainRecord(current) };
  const existingMap = asPlainRecord(base[PREFS_CONFIG_FIELD]);
  const nextMap: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(existingMap)) {
    if (!Array.isArray(value)) continue;
    const clean = cleanModelIds(value);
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
