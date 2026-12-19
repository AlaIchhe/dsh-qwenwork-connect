/**
 * QwenWork `chat-modes-v2` model catalog client and strict parser:
 * GET {gateway}/api/desktop/chat-modes
 */

import {
  type ApiProtocol,
  isApiProtocol,
  type ModelCatalogEntry,
  type ModelCatalogSnapshot,
  normalizeReasoningEffort,
  type PromotionMeta,
  type ReasoningEffort,
  type SubtaskRouteEntry,
  type ThinkingPolicy,
} from '../../shared/catalog.js';
import { DEFAULT_CONTEXT_WINDOW, type SiteId, siteOf } from '../../shared/sites.js';
import { QwenError, QwenErrorCode } from '../errors.js';
import { buildGatewayClientHeaders } from '../headers.js';
import { asNonEmptyString, isRecord } from '../http.js';
import { type FetchLike, requestJson } from '../request.js';

export const CHAT_MODES_V2_PATH = '/api/desktop/chat-modes';
export const CHAT_MODES_V2_SCHEMA_VERSION = 2;

function pickLocalizedText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return (
    asNonEmptyString(value.zh) ??
    asNonEmptyString(value.en) ??
    Object.values(value)
      .map(asNonEmptyString)
      .find((v): v is string => v !== null) ??
    undefined
  );
}

function parsePositiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function parseNonNegNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

const KIMI_LINE_BREAK_RE = /[\r\n\v\f\u0085\u2028\u2029]/;
const KIMI_TRAILING_PAREN_RE = /(?:\([^()/（）]+\)|（[^()/（）]+）)$/;
const KIMI_MODEL_NAME_RE =
  /^kimi(?:-(?:k\d+(?:(?:\.\d+)+|p\d+)?|code)(?:-[a-z0-9]+(?:\.[a-z0-9]+)*)*)?$/;

function isKimiModelName(value: unknown, stripTrailingParen = false): boolean {
  if (typeof value !== 'string' || KIMI_LINE_BREAK_RE.test(value)) return false;
  const trimmed = value.trim();
  const base = stripTrailingParen ? trimmed.replace(KIMI_TRAILING_PAREN_RE, '').trimEnd() : trimmed;
  const normalized = base
    .toLowerCase()
    .replace(/^(?:kimi|moonshotai)\//, '')
    .replace(/\s+(?:[-_]\s*)?|[-_]\s*/g, '-');
  return KIMI_MODEL_NAME_RE.test(normalized);
}

// QwenWork 2.8.0 computes statelessResponsesSummary client-side for Kimi models
// rather than reading a server-sent boolean flag, and skips it when
// responsesReasoningText is enabled on the model.
function supportsStatelessResponsesSummary(
  raw: Record<string, unknown>,
  i18nDisplayName: unknown,
): boolean {
  const modelVariant = raw.model_variant;
  if (modelVariant !== undefined && modelVariant !== null) {
    return isKimiModelName(modelVariant);
  }
  const localized = isRecord(i18nDisplayName)
    ? Object.values(i18nDisplayName).filter(
        (v): v is string => typeof v === 'string' && v.trim() !== '',
      )
    : [];
  const displayName = typeof raw.display_name === 'string' ? raw.display_name : undefined;
  const candidates: unknown[] = [
    displayName !== undefined && localized.some((v) => v.trim() === displayName)
      ? undefined
      : displayName,
    raw.displayName,
    ...localized,
  ];
  return candidates.some((candidate) => isKimiModelName(candidate, true));
}

function readOwnField(
  record: Record<string, unknown>,
  ...keys: readonly string[]
): { readonly present: boolean; readonly value: unknown } {
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      return { present: true, value: record[key] };
    }
  }
  return { present: false, value: undefined };
}

function readResponsesReasoningTextFromRecord(
  record: Record<string, unknown>,
  skip?: { readonly direct: boolean; readonly harnessConfig: boolean },
): { readonly value?: boolean; readonly hasDirect: boolean; readonly hasHarnessConfig: boolean } {
  const direct = readOwnField(record, 'responsesReasoningText', 'responses_reasoning_text');
  const harness = readOwnField(record, 'harnessConfig', 'harness_config');

  if (!skip?.direct && direct.present && typeof direct.value === 'boolean') {
    return {
      value: direct.value,
      hasDirect: true,
      hasHarnessConfig: harness.present,
    };
  }

  if (!skip?.harnessConfig && harness.present && isRecord(harness.value)) {
    const schemaVersion = harness.value.schemaVersion ?? harness.value.schema_version;
    if (schemaVersion === 1) {
      const nested = harness.value.responsesReasoningText ?? harness.value.responses_reasoning_text;
      if (typeof nested === 'boolean') {
        return {
          value: nested,
          hasDirect: direct.present,
          hasHarnessConfig: true,
        };
      }
    }
  }

  return {
    hasDirect: direct.present,
    hasHarnessConfig: harness.present,
  };
}

// QwenWork 2.8.0 normalizeResponsesReasoningText: accepts server-declared
// `responses_reasoning_text` or `harness_config.responses_reasoning_text` (schema v1).
function parseResponsesReasoningText(raw: Record<string, unknown>): boolean {
  const serverModel = isRecord(raw.serverModel)
    ? raw.serverModel
    : isRecord(raw.server_model)
      ? raw.server_model
      : null;

  const sources = serverModel !== null ? [raw, serverModel] : [raw];
  const pickSourceField = (...keys: readonly string[]) => {
    for (const candidate of sources) {
      const hit = readOwnField(candidate, ...keys);
      if (hit.present) return hit;
    }
    return { present: false, value: undefined };
  };

  const modelSource = pickSourceField('source');
  const catalogSource = pickSourceField('catalogSource', 'catalog_source');
  if (
    (modelSource.present && modelSource.value !== 'system') ||
    (catalogSource.present && catalogSource.value !== 'server')
  ) {
    return false;
  }

  const top = readResponsesReasoningTextFromRecord(raw);
  if (top.value !== undefined) return top.value;

  if (serverModel !== null) {
    const nested = readResponsesReasoningTextFromRecord(serverModel, {
      direct: top.hasDirect,
      harnessConfig: top.hasHarnessConfig,
    });
    if (nested.value !== undefined) return nested.value;
  }

  return false;
}

function readContextEntries(raw: Record<string, unknown>): readonly Record<string, unknown>[] {
  const cfg = isRecord(raw.context_config)
    ? raw.context_config
    : isRecord(raw.contextConfig)
      ? raw.contextConfig
      : null;
  if (cfg === null) return [];
  const nested =
    cfg.available_context_windows ?? cfg.availableContextWindows ?? cfg.options ?? cfg.values;
  if (Array.isArray(nested)) {
    return nested.filter((item): item is Record<string, unknown> => isRecord(item));
  }
  const mapSource = isRecord(nested) ? nested : cfg;
  return Object.values(mapSource).filter((item): item is Record<string, unknown> => isRecord(item));
}

function parseContextConfig(raw: Record<string, unknown>): {
  readonly defaultWindow?: number;
  readonly available: readonly number[];
} {
  const entries = readContextEntries(raw);
  let defaultWindow = parsePositiveInt(raw.default_context_window ?? raw.defaultContextWindow);
  const available = new Set<number>();

  const cfg = isRecord(raw.context_config)
    ? raw.context_config
    : isRecord(raw.contextConfig)
      ? raw.contextConfig
      : null;
  const topAvailable =
    raw.available_context_windows ??
    raw.availableContextWindows ??
    cfg?.available_context_windows ??
    cfg?.availableContextWindows;
  if (Array.isArray(topAvailable)) {
    for (const item of topAvailable) {
      const count = isRecord(item)
        ? parsePositiveInt(item.token_count ?? item.tokenCount)
        : parsePositiveInt(item);
      if (count !== undefined) available.add(count);
    }
  }

  for (const tier of entries) {
    const count = parsePositiveInt(tier.token_count ?? tier.tokenCount);
    if (count === undefined) continue;
    available.add(count);
    if (defaultWindow === undefined && (tier.is_default === true || tier.isDefault === true)) {
      defaultWindow = count;
    }
  }

  return {
    ...(defaultWindow !== undefined ? { defaultWindow } : {}),
    available: [...available].sort((a, b) => a - b),
  };
}

function parseThinkingPolicy(raw: unknown): ThinkingPolicy | undefined {
  if (!isRecord(raw)) return undefined;
  const rawLevels = isRecord(raw.levels) ? raw.levels : null;
  if (rawLevels === null) return undefined;

  const levels: Record<string, { readonly effort: ReasoningEffort }> = {};
  for (const [levelKey, spec] of Object.entries(rawLevels)) {
    if (!isRecord(spec)) continue;
    const effort = normalizeReasoningEffort(spec.effort);
    if (effort !== undefined) {
      levels[levelKey] = { effort };
    }
  }
  if (Object.keys(levels).length === 0) return undefined;

  const defaultLevel =
    asNonEmptyString(raw.default_level ?? raw.defaultLevel) ?? Object.keys(levels)[0]!;
  return { defaultLevel, levels };
}

function parsePromotion(item: Record<string, unknown>): PromotionMeta | undefined {
  const promo =
    (isRecord(item.promotion) ? item.promotion : null) ??
    (isRecord(item.prommotion) ? item.prommotion : null) ??
    (isRecord(item.off_peak_discount) ? item.off_peak_discount : null) ??
    (isRecord(item.idle_discount) ? item.idle_discount : null) ??
    (isRecord(item.discount) ? item.discount : null);
  if (promo === null) return undefined;

  const badge =
    pickLocalizedText(promo.badge) ??
    pickLocalizedText(promo.label) ??
    asNonEmptyString(promo.badge) ??
    asNonEmptyString(promo.label) ??
    undefined;
  const beforePriceFactor = parseNonNegNumber(
    promo.beforePromotionPriceFactor ?? promo.before_promotion_price_factor,
  );
  const ruleId = asNonEmptyString(promo.ruleId ?? promo.rule_id);
  const windowStart = asNonEmptyString(promo.windowStart ?? promo.window_start);
  const windowEnd = asNonEmptyString(promo.windowEnd ?? promo.window_end);
  const timezone = asNonEmptyString(promo.timezone);

  return {
    active: promo.active === true || promo.enabled === true,
    ...(badge !== undefined ? { badge } : {}),
    ...(ruleId !== null ? { ruleId } : {}),
    ...(windowStart !== null ? { windowStart } : {}),
    ...(windowEnd !== null ? { windowEnd } : {}),
    ...(timezone !== null ? { timezone } : {}),
    ...(beforePriceFactor !== undefined ? { beforePriceFactor } : {}),
  };
}

function declaresGeminiProtocol(raw: Record<string, unknown>): boolean {
  const declared =
    asNonEmptyString(raw.protocol) ??
    asNonEmptyString(raw.default_protocol ?? raw.defaultProtocol) ??
    asNonEmptyString(raw.format);
  return declared === 'gemini';
}

function resolveModelProtocol(raw: Record<string, unknown>): ApiProtocol {
  if (declaresGeminiProtocol(raw)) return 'gemini';
  return isApiProtocol(raw.format) ? raw.format : 'openai/chat-completions';
}

function parseModelEntry(raw: unknown): ModelCatalogEntry | null {
  if (!isRecord(raw)) return null;
  if (raw.enable === false || raw.enabled === false) return null;

  const id = asNonEmptyString(raw.key);
  if (id === null) return null;

  const format = resolveModelProtocol(raw);

  const i18n = isRecord(raw.i18n) ? raw.i18n : null;
  const shortName =
    pickLocalizedText(i18n?.display_name) ??
    asNonEmptyString(raw.display_name ?? raw.displayName) ??
    id;
  const description =
    pickLocalizedText(i18n?.description) ?? asNonEmptyString(raw.description) ?? undefined;

  const ctxCfg = parseContextConfig(raw);
  const maxInputTokens = parsePositiveInt(raw.max_input_tokens ?? raw.maxInputTokens);
  const contextWindow = ctxCfg.defaultWindow ?? maxInputTokens ?? DEFAULT_CONTEXT_WINDOW;
  const availableContextWindows = ctxCfg.available.length > 0 ? ctxCfg.available : [contextWindow];
  const maxTokens = parsePositiveInt(raw.max_output_tokens ?? raw.maxOutputTokens);

  const thinkingPolicy = parseThinkingPolicy(raw.thinking_policy ?? raw.thinkingPolicy);
  const thinkingConfig = raw.thinking_config ?? raw.thinkingConfig;
  const defaultReasoningEffort = isRecord(thinkingConfig)
    ? normalizeReasoningEffort(thinkingConfig.effort)
    : undefined;
  const modelParams = raw.model_params ?? raw.modelParams;

  const billingRate = parseNonNegNumber(raw.price_factor ?? raw.priceFactor) ?? null;
  const promotion = parsePromotion(raw);
  const originalBillingRate =
    parseNonNegNumber(raw.original_price_factor ?? raw.originalPriceFactor) ??
    promotion?.beforePriceFactor ??
    null;

  const tags = Array.isArray(raw.tags)
    ? raw.tags.filter((t): t is string => typeof t === 'string' && t.trim() !== '')
    : [];

  const responsesReasoningText = parseResponsesReasoningText(raw);
  const statelessReasoningSummary =
    !responsesReasoningText &&
    supportsStatelessResponsesSummary(raw, i18n?.display_name ?? i18n?.displayName);

  return {
    id,
    shortName,
    ...(description !== undefined ? { description } : {}),
    format,
    billingRate,
    ...(originalBillingRate !== null && originalBillingRate !== billingRate
      ? { originalBillingRate }
      : {}),
    ...(promotion !== undefined ? { promotion } : {}),
    supportsImages: raw.is_vl === true || raw.isVl === true,
    isReasoning: raw.is_reasoning === true || raw.isReasoning === true,
    contextWindow,
    availableContextWindows,
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(thinkingPolicy !== undefined ? { thinkingPolicy } : {}),
    ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
    ...(isRecord(modelParams) ? { modelParams: { ...modelParams } } : {}),
    ...(raw.is_default === true || raw.isDefault === true ? { isDefault: true } : {}),
    ...(raw.frontier === true ? { isFrontier: true } : {}),
    ...(raw.is_new === true || raw.isNew === true ? { isNew: true } : {}),
    ...(statelessReasoningSummary ? { statelessReasoningSummary: true } : {}),
    ...(responsesReasoningText ? { responsesReasoningText: true } : {}),
    ...(typeof raw.show_zero_price_factor === 'boolean'
      ? { showZeroPriceFactor: raw.show_zero_price_factor }
      : typeof raw.showZeroPriceFactor === 'boolean'
        ? { showZeroPriceFactor: raw.showZeroPriceFactor }
        : {}),
    tags,
  };
}

function parseSubtaskRouting(raw: unknown): Readonly<Record<string, SubtaskRouteEntry>> {
  if (!isRecord(raw)) return {};
  const routes: Record<string, SubtaskRouteEntry> = {};
  for (const [purpose, item] of Object.entries(raw)) {
    if (!isRecord(item)) continue;
    const key = asNonEmptyString(item.key);
    if (declaresGeminiProtocol(item)) continue;
    if (key === null) continue;
    const format = resolveModelProtocol(item);
    const overrides = item.request_overrides ?? item.requestOverrides;
    routes[purpose] = {
      key,
      format,
      ...(isRecord(overrides) ? { requestOverrides: { ...overrides } } : {}),
    };
  }
  return routes;
}

export function parseChatModesV2Payload(
  payload: unknown,
  opts: { readonly fetchedAt?: number; readonly etag?: string } = {},
): ModelCatalogSnapshot {
  if (!isRecord(payload)) {
    throw new QwenError(QwenErrorCode.CATALOG_SCHEMA_INVALID, 'chat-modes-v2 响应不是 JSON 对象。');
  }
  if (!Array.isArray(payload.catalog)) {
    throw new QwenError(
      QwenErrorCode.CATALOG_SCHEMA_INVALID,
      'chat-modes-v2 响应缺少 catalog 数组。',
    );
  }

  const seen = new Set<string>();
  const models: ModelCatalogEntry[] = [];
  for (const item of payload.catalog) {
    const entry = parseModelEntry(item);
    if (entry === null || seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry);
  }
  return {
    schemaVersion: CHAT_MODES_V2_SCHEMA_VERSION,
    models,
    subtaskRouting: parseSubtaskRouting(payload.subtask_routing ?? payload.subtaskRouting),
    fetchedAt: opts.fetchedAt ?? Date.now(),
    ...(opts.etag ? { etag: opts.etag } : {}),
  };
}

export async function fetchChatModesV2(options: {
  readonly siteId: SiteId;
  readonly endpoint: string;
  readonly token: string;
  readonly fetchImpl: FetchLike;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<ModelCatalogSnapshot> {
  const { siteId, endpoint, token, fetchImpl, timeoutMs, signal } = options;
  const site = siteOf(siteId);

  const { response, data } = await requestJson({
    label: 'chat-modes',
    operation: '拉取 chat-modes-v2 模型目录',
    url: `${endpoint}${CHAT_MODES_V2_PATH}`,
    init: {
      method: 'GET',
      headers: buildGatewayClientHeaders(site, { token }),
    },
    fetchImpl,
    timeoutMs,
    signal,
    schemaErrorCode: QwenErrorCode.CATALOG_SCHEMA_INVALID,
  });

  const etag =
    response.headers.get('etag') ?? response.headers.get('x-catalog-version') ?? undefined;
  return parseChatModesV2Payload(data, { etag });
}
