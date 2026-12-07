import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QWEN_GATEWAY_REASONING_EFFORTS,
  QWEN_REASONING_EFFORTS,
  buildInferBody,
  normalizeReasoningEffort,
} from '../dist/core/index.js';

function inferBody(extra = {}) {
  return JSON.parse(
    buildInferBody({
      messages: [{ role: 'user', content: 'ping' }],
      modelKey: 'deepseek-flash',
      sessionId: 's-effort',
      ...extra,
    }),
  );
}

test('normalizeReasoningEffort preserves valid gateway levels verbatim and drops unsupported ones', () => {
  assert.deepEqual(
    [...QWEN_GATEWAY_REASONING_EFFORTS],
    ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  );
  assert.deepEqual([...QWEN_REASONING_EFFORTS], ['low', 'medium', 'high', 'xhigh']);

  // All 7 gateway-accepted spellings pass through verbatim without silent remapping.
  for (const level of QWEN_GATEWAY_REASONING_EFFORTS) {
    assert.equal(normalizeReasoningEffort(level), level);
  }

  // Case and stray whitespace are normalized before validation.
  assert.equal(normalizeReasoningEffort('  XHIGH '), 'xhigh');
  assert.equal(normalizeReasoningEffort(' High\t'), 'high');

  // Values outside the gateway enum trigger an upstream 400 error frame and must be dropped.
  assert.equal(normalizeReasoningEffort('off'), undefined);
  assert.equal(normalizeReasoningEffort('auto'), undefined);
  assert.equal(normalizeReasoningEffort('turbo'), undefined);
  assert.equal(normalizeReasoningEffort(''), undefined);
  assert.equal(normalizeReasoningEffort(undefined), undefined);
});

test('buildInferBody forwards a valid level in parameters and omits it otherwise', () => {
  const defaultBody = inferBody();
  assert.equal('reasoning_effort' in defaultBody.parameters, false);

  const lowBody = inferBody({ reasoningEffort: 'low' });
  assert.equal(lowBody.parameters.reasoning_effort, 'low');
  assert.equal(lowBody.parameters.enable_thinking, true);

  assert.equal(inferBody({ reasoningEffort: 'high' }).parameters.reasoning_effort, 'high');
  assert.equal(inferBody({ reasoningEffort: 'xhigh' }).parameters.reasoning_effort, 'xhigh');
  assert.equal(inferBody({ reasoningEffort: 'none' }).parameters.reasoning_effort, 'none');

  assert.equal('reasoning_effort' in inferBody({ reasoningEffort: 'off' }).parameters, false);
  assert.equal('reasoning_effort' in inferBody({ reasoningEffort: 'auto' }).parameters, false);
});

test('a disabled thinking mode never carries a level', () => {
  const body = inferBody({ isReasoning: false, reasoningEffort: 'xhigh' });
  assert.equal(body.parameters.enable_thinking, false);
  assert.equal(body.model_config.is_reasoning, false);
  assert.equal('reasoning_effort' in body.parameters, false);
});
