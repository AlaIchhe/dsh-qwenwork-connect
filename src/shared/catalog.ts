/**
 * Shared model catalog domain types and pure formatting helpers for QwenWork chat-modes-v2.
 */

export const API_PROTOCOLS = [
  'anthropic/messages',
  'openai/chat-completions',
  'openai/responses',
  'gemini',
] as const;

export type ApiProtocol = (typeof API_PROTOCOLS)[number];

export const REASONING_EFFORTS = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export type CatalogLocale = 'zh' | 'en';

export const DEFAULT_REASONING_TIERS: readonly ReasoningEffort[] = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
]);

export interface ThinkingPolicy {
  readonly defaultLevel: string;
  readonly levels: Readonly<Record<string, { readonly effort: ReasoningEffort }>>;
}

export interface PromotionMeta {
  readonly active: boolean;
  readonly badge?: string;
  readonly ruleId?: string;
  readonly windowStart?: string;
  readonly windowEnd?: string;
  readonly timezone?: string;
  readonly beforePriceFactor?: number;
}

export interface ModelCatalogEntry {
  readonly id: string;
  readonly shortName: string;
  readonly description?: string;
  readonly format: ApiProtocol;
  readonly billingRate: number | null;
  readonly originalBillingRate?: number | null;
  readonly promotion?: PromotionMeta;
  readonly supportsImages: boolean;
  readonly isReasoning: boolean;
  readonly contextWindow: number;
  readonly availableContextWindows: readonly number[];
  readonly maxTokens?: number;
  readonly thinkingPolicy?: ThinkingPolicy;
  readonly defaultReasoningEffort?: ReasoningEffort;
  readonly modelParams?: Readonly<Record<string, unknown>>;
  readonly isDefault?: boolean;
  readonly isFrontier?: boolean;
  readonly isNew?: boolean;
  readonly statelessReasoningSummary?: boolean;
  readonly responsesReasoningText?: boolean;
  readonly showZeroPriceFactor?: boolean;
  readonly tags: readonly string[];
}

export interface SubtaskRouteEntry {
  readonly key: string;
  readonly format: ApiProtocol;
  readonly requestOverrides?: Readonly<Record<string, unknown>>;
}

export interface ModelCatalogSnapshot {
  readonly schemaVersion: number;
  readonly models: readonly ModelCatalogEntry[];
  readonly subtaskRouting: Readonly<Record<string, SubtaskRouteEntry>>;
  readonly fetchedAt: number;
  readonly etag?: string;
}

export function isApiProtocol(value: unknown): value is ApiProtocol {
  return typeof value === 'string' && (API_PROTOCOLS as readonly string[]).includes(value);
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().toLowerCase();
  return REASONING_EFFORTS.find((effort) => effort === normalized);
}

export interface ResolvedModelReasoningOptions {
  readonly efforts: readonly ReasoningEffort[];
  readonly defaultEffort: ReasoningEffort;
}

/**
 * Derive selectable reasoning efforts directly from server `thinking_policy` /
 * `thinking_config` metadata, without hardcoded model-name heuristics.
 */
export function resolveModelReasoningOptions(
  entry: Pick<ModelCatalogEntry, 'isReasoning' | 'thinkingPolicy' | 'defaultReasoningEffort'>,
): ResolvedModelReasoningOptions | undefined {
  if (!entry.isReasoning) return undefined;

  if (entry.thinkingPolicy !== undefined) {
    const unique = new Set<ReasoningEffort>();
    for (const spec of Object.values(entry.thinkingPolicy.levels)) {
      unique.add(spec.effort);
    }
    if (unique.size > 0) {
      const sorted = REASONING_EFFORTS.filter((effort) => unique.has(effort));
      const fromDefaultLevel =
        entry.thinkingPolicy.levels[entry.thinkingPolicy.defaultLevel]?.effort;
      const defaultEffort =
        (fromDefaultLevel !== undefined && unique.has(fromDefaultLevel)
          ? fromDefaultLevel
          : undefined) ??
        (entry.defaultReasoningEffort !== undefined && unique.has(entry.defaultReasoningEffort)
          ? entry.defaultReasoningEffort
          : undefined) ??
        sorted[sorted.length - 1]!;
      return { efforts: sorted, defaultEffort };
    }
  }

  const defaultEffort = entry.defaultReasoningEffort ?? 'high';
  const efforts = DEFAULT_REASONING_TIERS.includes(defaultEffort)
    ? DEFAULT_REASONING_TIERS
    : REASONING_EFFORTS.filter(
        (effort) => effort === defaultEffort || DEFAULT_REASONING_TIERS.includes(effort),
      );
  return { efforts, defaultEffort };
}

export function protocolShortLabel(format: ApiProtocol): string {
  switch (format) {
    case 'anthropic/messages':
      return 'Anthropic';
    case 'openai/responses':
      return 'Responses';
    case 'openai/chat-completions':
      return 'OpenAI Chat';
    case 'gemini':
      return 'Gemini';
  }
}

export function resolveModelContextWindow(
  entry: Pick<ModelCatalogEntry, 'contextWindow' | 'availableContextWindows'>,
  preferredTier: number,
): number {
  if (!Number.isFinite(preferredTier) || preferredTier <= 0) {
    return entry.contextWindow;
  }
  const available = entry.availableContextWindows;
  if (available.length > 0) {
    if (available.includes(preferredTier)) return preferredTier;
    const within = available.filter((w) => w <= preferredTier);
    if (within.length > 0) return within[within.length - 1]!;
    return available[0]!;
  }
  return Math.min(entry.contextWindow, Math.round(preferredTier));
}

export function formatContextWindow(tokens: number): string {
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return Number.isInteger(m) ? `${m}M` : `${m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

export function formatBillingRate(
  rate: number | null | undefined,
  locale: CatalogLocale = 'zh',
): string {
  if (typeof rate !== 'number' || !Number.isFinite(rate)) return '';
  if (rate === 0) return locale === 'en' ? 'Free' : '免费';
  return `x${rate.toFixed(2)}`;
}

export function formatModelDisplayName(
  entry: ModelCatalogEntry,
  locale: CatalogLocale = 'zh',
): string {
  const parts = [entry.shortName || entry.id];
  const rate = formatBillingRate(entry.billingRate, locale);
  if (rate !== '') parts.push(rate);
  // Promotion text is delivered through `resolveModelBadge` (LlmModelInfo.badge), which a
  // selector renders beside the name; baking it in here would show the same label twice.
  if (entry.isDefault === true) parts.push(locale === 'en' ? 'Default' : '默认');
  if (entry.isNew === true) parts.push(locale === 'en' ? 'New' : '新');
  return parts.join(' · ');
}

export type LocalizedBadgeText = string | Readonly<{ readonly en: string; readonly zh: string }>;

export interface ResolvedModelBadge {
  readonly text: LocalizedBadgeText;
  readonly tone: 'neutral' | 'info' | 'success' | 'warning';
}

export function resolveModelBadge(entry: ModelCatalogEntry): ResolvedModelBadge | undefined {
  if (entry.promotion?.active && entry.promotion.badge) {
    return { text: entry.promotion.badge, tone: 'success' };
  }
  if (entry.billingRate === 0 && entry.showZeroPriceFactor !== false) {
    return { text: { en: 'Free', zh: '免费' }, tone: 'success' };
  }
  if (entry.isNew === true) {
    return { text: { en: 'New', zh: '新' }, tone: 'info' };
  }
  return undefined;
}

export function describeModel(
  entry: Pick<ModelCatalogEntry, 'format' | 'supportsImages' | 'contextWindow' | 'billingRate'>,
  contextWindowOverride?: number,
  locale: CatalogLocale = 'zh',
): string {
  const rate = formatBillingRate(entry.billingRate, locale);
  const modality =
    locale === 'en'
      ? entry.supportsImages
        ? 'Vision'
        : 'Text only'
      : entry.supportsImages
        ? '视觉'
        : '仅文本';
  return [
    protocolShortLabel(entry.format),
    modality,
    formatContextWindow(contextWindowOverride ?? entry.contextWindow),
    rate === '' ? undefined : rate,
  ]
    .filter((item): item is string => typeof item === 'string' && item !== '')
    .join(' · ');
}
