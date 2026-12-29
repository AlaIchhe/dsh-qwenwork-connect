import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeModel,
  formatModelDisplayName,
  parseChatModesV2Payload,
  QwenError,
  QwenErrorCode,
  resolveModelBadge,
  resolveModelReasoningOptions,
} from 'dsh-qwenwork-connect/core';

const SAMPLE_CHAT_MODES = {
  schema_version: 2,
  catalog: [
    {
      key: 'qwen4-max',
      i18n: {
        display_name: { en: 'Qwen4-Max', zh: 'Qwen4-Max' },
        description: { en: 'Most capable', zh: '强大出众' },
      },
      is_default: false,
      frontier: true,
      price_factor: 1.6,
      enable: true,
      format: 'anthropic/messages',
      is_reasoning: true,
      is_vl: true,
      max_input_tokens: 1_000_000,
      context_config: {
        '1M': { token_count: 1_000_000, is_default: true },
        '200K': { token_count: 200_000 },
      },
      thinking_policy: {
        default_level: 'auto',
        levels: {
          auto: { effort: 'high' },
          high: { effort: 'max' },
          low: { effort: 'low' },
        },
      },
      thinking_config: { effort: 'high' },
      model_params: { reasoning_effort: 'high' },
      tags: ['frontier'],
    },
    {
      key: 'ling-3.1-flash',
      i18n: {
        display_name: { zh: 'Ling-3.1-Flash', en: 'Ling-3.1-Flash' },
      },
      price_factor: 0.1,
      original_price_factor: 1.0,
      promotion: {
        active: true,
        badge: { zh: '限时1折', en: '90% OFF' },
        ruleId: 'ling-discount',
      },
      enable: true,
      format: 'openai/chat-completions',
      is_reasoning: true,
      is_vl: false,
      max_input_tokens: 1_000_000,
      model_params: { thinking: { type: 'enabled' } },
      tags: [],
    },
    {
      key: 'disabled-model',
      enable: false,
      format: 'openai/chat-completions',
      is_reasoning: false,
      is_vl: false,
    },
  ],
  subtask_routing: {
    session_title: {
      key: 'lite',
      format: 'openai/chat-completions',
      request_overrides: { reasoning_effort: 'none', max_output_tokens: 128 },
    },
  },
};

test('parseChatModesV2Payload parses models, thinking_policy, promotion, and subtask_routing', () => {
  const snapshot = parseChatModesV2Payload(SAMPLE_CHAT_MODES, { etag: 'W/"v2"' });
  assert.equal(snapshot.schemaVersion, 2);
  assert.equal(snapshot.etag, 'W/"v2"');
  assert.equal(snapshot.models.length, 2);

  const qwen4 = snapshot.models[0]!;
  assert.equal(qwen4.id, 'qwen4-max');
  assert.equal(qwen4.format, 'anthropic/messages');
  assert.equal(qwen4.supportsImages, true);
  assert.equal(qwen4.contextWindow, 1_000_000);
  assert.deepEqual(qwen4.availableContextWindows, [200_000, 1_000_000]);
  assert.equal(qwen4.isFrontier, true);

  const reasoning = resolveModelReasoningOptions(qwen4);
  assert.deepEqual(reasoning, {
    efforts: ['low', 'high', 'max'],
    defaultEffort: 'high',
  });

  const ling = snapshot.models[1]!;
  assert.equal(ling.supportsImages, false);
  assert.equal(ling.originalBillingRate, 1.0);
  assert.equal(ling.promotion?.active, true);
  assert.equal(ling.promotion?.badge, '限时1折');
  assert.doesNotMatch(formatModelDisplayName(ling), /限时1折/);
  assert.deepEqual(resolveModelBadge(ling), { text: '限时1折', tone: 'success' });
  assert.match(describeModel(qwen4), /Anthropic/);
  assert.match(describeModel(ling), /OpenAI Chat/);

  assert.equal(snapshot.subtaskRouting.session_title?.key, 'lite');
  assert.equal(snapshot.subtaskRouting.session_title?.format, 'openai/chat-completions');
});

test('parseChatModesV2Payload tolerates schema version changes, unknown protocols, and empty catalogs', () => {
  const snapshot = parseChatModesV2Payload({
    schema_version: 1,
    catalog: [
      { key: 'weird', enable: true, format: 'legacy/cosy' },
      { key: 'known', enable: true, format: 'openai/chat-completions' },
    ],
  });
  assert.equal(snapshot.schemaVersion, 2);
  assert.deepEqual(
    snapshot.models.map((model) => [model.id, model.format]),
    [
      ['weird', 'openai/chat-completions'],
      ['known', 'openai/chat-completions'],
    ],
  );

  const empty = parseChatModesV2Payload({ schema_version: 2, catalog: [] });
  assert.equal(empty.models.length, 0);

  assert.throws(
    () => parseChatModesV2Payload({ schema_version: 2 }),
    (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.CATALOG_SCHEMA_INVALID,
  );
});

test('parseChatModesV2Payload recognizes Gemini protocol fields (2.5.x) and excludes Gemini from subtask_routing', () => {
  const snapshot = parseChatModesV2Payload({
    schema_version: 2,
    catalog: [
      {
        key: 'gemini-3-pro',
        i18n: { display_name: { zh: 'Gemini 3 Pro' } },
        enable: true,
        protocol: 'gemini',
        format: 'openai/chat-completions',
        is_reasoning: true,
        is_vl: true,
        max_input_tokens: 1_000_000,
      },
      {
        key: 'gemini-2.5-flash',
        enable: true,
        default_protocol: 'gemini',
        is_reasoning: true,
        is_vl: true,
      },
      {
        key: 'gemini-direct-format',
        enable: true,
        format: 'gemini',
        is_reasoning: false,
        is_vl: true,
      },
    ],
    subtask_routing: {
      session_title: {
        key: 'gemini-3-pro',
        protocol: 'gemini',
        format: 'gemini',
      },
      auto_mode_classifier: {
        key: 'lite',
        format: 'openai/chat-completions',
      },
    },
  });

  assert.equal(snapshot.models.length, 3);
  assert.deepEqual(
    snapshot.models.map((m) => [m.id, m.format]),
    [
      ['gemini-3-pro', 'gemini'],
      ['gemini-2.5-flash', 'gemini'],
      ['gemini-direct-format', 'gemini'],
    ],
  );
  assert.match(describeModel(snapshot.models[0]!), /Gemini/);
  assert.equal(snapshot.subtaskRouting.session_title, undefined);
  assert.equal(snapshot.subtaskRouting.auto_mode_classifier?.key, 'lite');
});

test('parseChatModesV2Payload derives statelessReasoningSummary for Kimi models, supports prommotion typo and array context windows', () => {
  const snapshot = parseChatModesV2Payload({
    schema_version: 2,
    catalog: [
      {
        key: 'kimi-from-variant',
        model_variant: 'moonshotai/kimi-k2.5',
        display_name: 'Standard',
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        default_context_window: 256_000,
        available_context_windows: [128_000, 256_000],
      },
      {
        key: 'kimi-from-display-name',
        i18n: { display_name: { zh: 'Kimi K2.5（高速）', en: 'Kimi K2.5 (Fast)' } },
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        prommotion: {
          active: true,
          badge: { zh: '限时特惠' },
        },
      },
      {
        key: 'non-kimi-with-stale-flag',
        model_variant: 'gpt-5.4',
        stateless_reasoning_summary: true,
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
      },
    ],
  });

  const [kimiVariant, kimiDisplay, nonKimi] = snapshot.models;
  assert.equal(kimiVariant?.statelessReasoningSummary, true);
  assert.equal(kimiVariant?.contextWindow, 256_000);
  assert.deepEqual(kimiVariant?.availableContextWindows, [128_000, 256_000]);

  assert.equal(kimiDisplay?.statelessReasoningSummary, true);
  assert.equal(kimiDisplay?.promotion?.active, true);
  assert.equal(kimiDisplay?.promotion?.badge, '限时特惠');

  assert.equal(nonKimi?.statelessReasoningSummary, undefined);
});

test('parseChatModesV2Payload parses responses_reasoning_text and enforces mutual exclusion with statelessReasoningSummary', () => {
  const snapshot = parseChatModesV2Payload({
    schema_version: 2,
    catalog: [
      {
        key: 'step-5-direct',
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        responses_reasoning_text: true,
      },
      {
        key: 'step-5-harness',
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        harness_config: {
          schema_version: 1,
          responses_reasoning_text: true,
        },
      },
      {
        key: 'step-5-bad-schema',
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        harness_config: {
          schema_version: 2,
          responses_reasoning_text: true,
        },
      },
      {
        key: 'override-false-over-server-model',
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        responses_reasoning_text: false,
        server_model: {
          responses_reasoning_text: true,
        },
      },
      {
        key: 'non-system-ignored',
        enable: true,
        source: 'user',
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        responses_reasoning_text: true,
      },
      {
        key: 'kimi-with-reasoning-text',
        model_variant: 'moonshotai/kimi-k2.5',
        enable: true,
        format: 'openai/responses',
        is_reasoning: true,
        is_vl: false,
        responses_reasoning_text: true,
      },
    ],
  });

  const byId = new Map(snapshot.models.map((m) => [m.id, m]));
  assert.equal(byId.get('step-5-direct')?.responsesReasoningText, true);
  assert.equal(byId.get('step-5-harness')?.responsesReasoningText, true);
  assert.equal(byId.get('step-5-bad-schema')?.responsesReasoningText, undefined);
  assert.equal(byId.get('override-false-over-server-model')?.responsesReasoningText, undefined);
  assert.equal(byId.get('non-system-ignored')?.responsesReasoningText, undefined);

  // QwenWork 2.8.0 mutual exclusion: responsesReasoningText disables statelessReasoningSummary.
  const kimiReasoningText = byId.get('kimi-with-reasoning-text');
  assert.equal(kimiReasoningText?.responsesReasoningText, true);
  assert.equal(kimiReasoningText?.statelessReasoningSummary, undefined);
});

test('parseChatModesV2Payload enables supportsImages for intl deepseek-flash workaround (#39)', () => {
  const payload = {
    schema_version: 2,
    catalog: [
      { key: 'deepseek-flash', enable: true, format: 'openai/chat-completions', is_vl: false },
      { key: 'other-text-only', enable: true, format: 'openai/chat-completions', is_vl: false },
    ],
  };
  const intl = parseChatModesV2Payload(payload, { siteId: 'intl' });
  assert.equal(intl.models.find((m) => m.id === 'deepseek-flash')?.supportsImages, true);
  assert.equal(intl.models.find((m) => m.id === 'other-text-only')?.supportsImages, false);

  const cn = parseChatModesV2Payload(payload, { siteId: 'cn' });
  assert.equal(cn.models.find((m) => m.id === 'deepseek-flash')?.supportsImages, false);
});

test('parseChatModesV2Payload merges server_model, honors vision alias, and falls back isReasoning to thinking_config.enabled', () => {
  const snapshot = parseChatModesV2Payload({
    schema_version: 2,
    catalog: [
      {
        key: 'nested-model',
        enable: true,
        format: 'openai/chat-completions',
        server_model: {
          vision: true,
          thinking_config: { enabled: true, effort: 'high' },
          max_input_tokens: 256_000,
        },
      },
      {
        key: 'top-overrides-nested',
        enable: true,
        format: 'openai/chat-completions',
        is_vl: false,
        is_reasoning: false,
        server_model: {
          is_vl: true,
          thinking_config: { enabled: true },
        },
      },
    ],
  });

  const nested = snapshot.models.find((m) => m.id === 'nested-model');
  assert.equal(nested?.supportsImages, true);
  assert.equal(nested?.isReasoning, true);
  assert.equal(nested?.contextWindow, 256_000);

  const overridden = snapshot.models.find((m) => m.id === 'top-overrides-nested');
  assert.equal(overridden?.supportsImages, false);
  assert.equal(overridden?.isReasoning, false);
});
