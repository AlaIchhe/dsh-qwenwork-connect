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

type JsonRecord = Record<string, unknown>;

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim() !== '';
const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';

function pickLocalizedText(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  return (
    [value.zh, value.en, ...Object.values(value)].map(asNonEmptyString).find((v) => v !== null) ??
    undefined
  );
}

const positiveInt = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;

const nonNegNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;

const firstRecord = (...values: readonly unknown[]): JsonRecord | null =>
  values.find(isRecord) ?? null;

function alias(record: JsonRecord, ...keys: readonly string[]): unknown {
  const key = keys.find((k) => record[k] !== undefined && record[k] !== null);
  return key === undefined ? undefined : record[key];
}

const isOn = (record: JsonRecord, ...keys: readonly string[]): boolean =>
  keys.some((key) => record[key] === true);

function compact<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;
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
function supportsStatelessResponsesSummary(raw: JsonRecord, i18nDisplayName: unknown): boolean {
  const modelVariant = raw.model_variant;
  if (modelVariant !== undefined && modelVariant !== null) return isKimiModelName(modelVariant);
  const localized = isRecord(i18nDisplayName)
    ? Object.values(i18nDisplayName).filter(isNonEmptyString)
    : [];
  const displayName = typeof raw.display_name === 'string' ? raw.display_name : undefined;
  return [displayName, raw.displayName, ...localized].some((value) => isKimiModelName(value, true));
}

function readOwnField(record: JsonRecord, ...keys: readonly string[]) {
  const key = keys.find((k) => Object.hasOwn(record, k));
  return key === undefined
    ? { present: false, value: undefined }
    : { present: true, value: record[key] };
}

function readResponsesText(record: JsonRecord, skipDirect = false, skipHarness = false) {
  const direct = readOwnField(record, 'responsesReasoningText', 'responses_reasoning_text');
  const harness = readOwnField(record, 'harnessConfig', 'harness_config');
  if (!skipDirect && direct.present && isBoolean(direct.value)) {
    return { value: direct.value, hasDirect: true, hasHarnessConfig: harness.present };
  }
  if (!skipHarness && harness.present && isRecord(harness.value)) {
    if (alias(harness.value, 'schemaVersion', 'schema_version') === 1) {
      const nested = alias(harness.value, 'responsesReasoningText', 'responses_reasoning_text');
      if (isBoolean(nested)) {
        return { value: nested, hasDirect: direct.present, hasHarnessConfig: true };
      }
    }
  }
  return { value: undefined, hasDirect: direct.present, hasHarnessConfig: harness.present };
}

// QwenWork 2.8.0 normalizeResponsesReasoningText: accepts server-declared
// `responses_reasoning_text` or `harness_config.responses_reasoning_text` (schema v1).
function parseResponsesReasoningText(raw: JsonRecord): boolean {
  const serverModel = firstRecord(raw.serverModel, raw.server_model);
  const sources = serverModel === null ? [raw] : [raw, serverModel];
  const pick = (...keys: readonly string[]) =>
    sources.map((source) => readOwnField(source, ...keys)).find((hit) => hit.present);
  const source = pick('source');
  const catalogSource = pick('catalogSource', 'catalog_source');
  if (source && source.value !== 'system') return false;
  if (catalogSource && catalogSource.value !== 'server') return false;
  const top = readResponsesText(raw);
  if (top.value !== undefined) return top.value;
  if (serverModel === null) return false;
  return readResponsesText(serverModel, top.hasDirect, top.hasHarnessConfig).value ?? false;
}

function parseContextConfig(raw: JsonRecord) {
  const cfg = firstRecord(raw.context_config, raw.contextConfig);
  const nested =
    cfg && alias(cfg, 'available_context_windows', 'availableContextWindows', 'options', 'values');
  const rawEntries =
    cfg && (Array.isArray(nested) ? nested : Object.values(isRecord(nested) ? nested : cfg));
  let defaultWin = positiveInt(alias(raw, 'default_context_window', 'defaultContextWindow'));
  const available = new Set<number>();
  const topAvailable =
    alias(raw, 'available_context_windows', 'availableContextWindows') ??
    (cfg && alias(cfg, 'available_context_windows', 'availableContextWindows'));
  const add = (item: unknown): number | undefined => {
    const count = positiveInt(isRecord(item) ? alias(item, 'token_count', 'tokenCount') : item);
    if (count !== undefined) available.add(count);
    return count;
  };
  if (Array.isArray(topAvailable)) for (const item of topAvailable) add(item);
  for (const tier of rawEntries ? rawEntries.filter(isRecord) : []) {
    const count = add(tier);
    defaultWin ??= count !== undefined && isOn(tier, 'is_default', 'isDefault') ? count : undefined;
  }
  return {
    ...(defaultWin !== undefined ? { defaultWin } : {}),
    available: [...available].sort((a, b) => a - b),
  };
}

function parseThinkingPolicy(raw: unknown): ThinkingPolicy | undefined {
  if (!isRecord(raw)) return undefined;
  const rawLevels = firstRecord(raw.levels);
  if (rawLevels === null) return undefined;

  const levels: Record<string, { readonly effort: ReasoningEffort }> = {};
  for (const [levelKey, spec] of Object.entries(rawLevels)) {
    const effort = isRecord(spec) ? normalizeReasoningEffort(spec.effort) : undefined;
    if (effort !== undefined) levels[levelKey] = { effort };
  }
  const levelKeys = Object.keys(levels);
  if (levelKeys.length === 0) return undefined;
  const level = asNonEmptyString(alias(raw, 'default_level', 'defaultLevel')) ?? levelKeys[0]!;
  return { defaultLevel: level, levels };
}

function parsePromotion(item: JsonRecord): PromotionMeta | undefined {
  const promo =
    firstRecord(item.promotion, item.prommotion) ??
    firstRecord(item.off_peak_discount, item.idle_discount, item.discount);
  if (promo === null) return undefined;
  return compact({
    active: isOn(promo, 'active', 'enabled'),
    badge:
      [promo.badge, promo.label].map(pickLocalizedText).find(Boolean) ??
      asNonEmptyString(promo.badge) ??
      asNonEmptyString(promo.label) ??
      undefined,
    ruleId: asNonEmptyString(alias(promo, 'ruleId', 'rule_id')) ?? undefined,
    windowStart: asNonEmptyString(alias(promo, 'windowStart', 'window_start')) ?? undefined,
    windowEnd: asNonEmptyString(alias(promo, 'windowEnd', 'window_end')) ?? undefined,
    timezone: asNonEmptyString(promo.timezone) ?? undefined,
    beforePriceFactor: nonNegNumber(
      alias(promo, 'beforePromotionPriceFactor', 'before_promotion_price_factor'),
    ),
  });
}

function declaredProtocol(raw: JsonRecord): string | null {
  return (
    asNonEmptyString(raw.protocol) ??
    asNonEmptyString(raw.default_protocol ?? raw.defaultProtocol) ??
    asNonEmptyString(raw.format)
  );
}

function resolveModelProtocol(raw: JsonRecord): ApiProtocol {
  if (declaredProtocol(raw) === 'gemini') return 'gemini';
  return isApiProtocol(raw.format) ? raw.format : 'openai/chat-completions';
}

function mergeServerModel(raw: JsonRecord): JsonRecord {
  const serverModel = firstRecord(raw.serverModel, raw.server_model);
  if (serverModel === null) return raw;
  const merged: Record<string, unknown> = { ...serverModel };
  for (const [key, value] of Object.entries(raw)) {
    if (value !== null && value !== undefined) merged[key] = value;
  }
  return merged;
}

function parseModelEntry(raw: unknown, siteId?: SiteId): ModelCatalogEntry | null {
  if (!isRecord(raw)) return null;
  const merged = mergeServerModel(raw);
  if (merged.enable === false || merged.enabled === false) return null;
  const id = asNonEmptyString(merged.key);
  if (id === null) return null;

  const i18n = firstRecord(merged.i18n);
  const ctxCfg = parseContextConfig(merged);
  const maxInputTokens = positiveInt(alias(merged, 'max_input_tokens', 'maxInputTokens'));
  const contextWindow = ctxCfg.defaultWin ?? maxInputTokens ?? DEFAULT_CONTEXT_WINDOW;
  const thinkingConfig = alias(merged, 'thinking_config', 'thinkingConfig');
  const modelParams = alias(merged, 'model_params', 'modelParams');
  const billingRate = nonNegNumber(alias(merged, 'price_factor', 'priceFactor')) ?? null;
  const promotion = parsePromotion(merged);
  const originalRate =
    nonNegNumber(alias(merged, 'original_price_factor', 'originalPriceFactor')) ??
    promotion?.beforePriceFactor;
  const responsesReasoningText = parseResponsesReasoningText(raw);
  const statelessReasoningSummary =
    !responsesReasoningText &&
    supportsStatelessResponsesSummary(merged, i18n && alias(i18n, 'display_name', 'displayName'));
  const declaredVision = [merged.isVl, merged.is_vl, merged.vision].find(isBoolean);
  const declaredReasoning = [merged.isReasoning, merged.is_reasoning].find(isBoolean);
  const thinkingEnabled = isRecord(thinkingConfig) && thinkingConfig.enabled === true;

  return compact({
    id,
    shortName:
      pickLocalizedText(i18n?.display_name) ??
      asNonEmptyString(alias(merged, 'display_name', 'displayName')) ??
      id,
    description:
      pickLocalizedText(i18n?.description) ?? asNonEmptyString(merged.description) ?? undefined,
    format: resolveModelProtocol(merged),
    billingRate,
    originalBillingRate: originalRate === billingRate ? undefined : originalRate,
    promotion,
    // Upstream intl catalog misreports `is_vl: false` for `deepseek-flash` even though
    // the model accepts and recognizes images (issue #39); remove once upstream fixes it.
    supportsImages: declaredVision === true || (siteId === 'intl' && id === 'deepseek-flash'),
    isReasoning: declaredReasoning ?? thinkingEnabled,
    contextWindow,
    availableContextWindows: ctxCfg.available.length > 0 ? ctxCfg.available : [contextWindow],
    maxTokens: positiveInt(alias(merged, 'max_output_tokens', 'maxOutputTokens')),
    thinkingPolicy: parseThinkingPolicy(alias(merged, 'thinking_policy', 'thinkingPolicy')),
    defaultReasoningEffort: isRecord(thinkingConfig)
      ? normalizeReasoningEffort(thinkingConfig.effort)
      : undefined,
    modelParams: isRecord(modelParams) ? { ...modelParams } : undefined,
    isDefault: isOn(merged, 'is_default', 'isDefault') ? true : undefined,
    isFrontier: merged.frontier === true ? true : undefined,
    isNew: isOn(merged, 'is_new', 'isNew') ? true : undefined,
    statelessReasoningSummary: statelessReasoningSummary ? true : undefined,
    responsesReasoningText: responsesReasoningText ? true : undefined,
    showZeroPriceFactor: [merged.show_zero_price_factor, merged.showZeroPriceFactor].find(
      isBoolean,
    ),
    tags: Array.isArray(merged.tags) ? merged.tags.filter(isNonEmptyString) : [],
  });
}

function parseSubtaskRouting(raw: unknown): Readonly<Record<string, SubtaskRouteEntry>> {
  if (!isRecord(raw)) return {};
  const routes: Record<string, SubtaskRouteEntry> = {};
  for (const [purpose, item] of Object.entries(raw)) {
    if (!isRecord(item)) continue;
    if (declaredProtocol(item) === 'gemini') continue;
    const key = asNonEmptyString(item.key);
    if (key === null) continue;
    const format = resolveModelProtocol(item);
    const overrides = alias(item, 'request_overrides', 'requestOverrides');
    routes[purpose] = compact({
      key,
      format,
      requestOverrides: isRecord(overrides) ? { ...overrides } : undefined,
    });
  }
  return routes;
}

export function parseChatModesV2Payload(
  payload: unknown,
  opts: { readonly siteId?: SiteId; readonly fetchedAt?: number; readonly etag?: string } = {},
): ModelCatalogSnapshot {
  const invalid = (message: string): never => {
    throw new QwenError(QwenErrorCode.CATALOG_SCHEMA_INVALID, message);
  };
  if (!isRecord(payload)) return invalid('chat-modes-v2 响应不是 JSON 对象。');
  if (!Array.isArray(payload.catalog)) return invalid('chat-modes-v2 响应缺少 catalog 数组。');

  const seen = new Set<string>();
  const models: ModelCatalogEntry[] = [];
  for (const item of payload.catalog) {
    const entry = parseModelEntry(item, opts.siteId);
    if (entry === null || seen.has(entry.id)) continue;
    seen.add(entry.id);
    models.push(entry);
  }
  return {
    schemaVersion: CHAT_MODES_V2_SCHEMA_VERSION,
    models,
    subtaskRouting: parseSubtaskRouting(alias(payload, 'subtask_routing', 'subtaskRouting')),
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
  const { response, data } = await requestJson({
    label: 'chat-modes',
    operation: '拉取 chat-modes-v2 模型目录',
    url: `${endpoint}${CHAT_MODES_V2_PATH}`,
    init: { method: 'GET', headers: buildGatewayClientHeaders(siteOf(siteId), { token }) },
    fetchImpl,
    timeoutMs,
    signal,
    schemaErrorCode: QwenErrorCode.CATALOG_SCHEMA_INVALID,
  });
  const etag =
    response.headers.get('etag') ?? response.headers.get('x-catalog-version') ?? undefined;
  return parseChatModesV2Payload(data, { siteId, etag });
}
