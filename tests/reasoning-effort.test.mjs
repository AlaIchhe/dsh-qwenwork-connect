import test from 'node:test';
import assert from 'node:assert/strict';
import {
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

test('normalizeReasoningEffort maps DSH levels onto the three gateway spellings', () => {
  // The gateway implements exactly three levels; the official client sends these
  // strings verbatim in `parameters.reasoning_effort`.
  assert.deepEqual([...QWEN_REASONING_EFFORTS], ['low', 'medium', 'xhigh']);
  assert.equal(normalizeReasoningEffort('low'), 'low');
  assert.equal(normalizeReasoningEffort('medium'), 'medium');
  assert.equal(normalizeReasoningEffort('xhigh'), 'xhigh');

  // DSH offers levels the gateway has no spelling for; they collapse onto the
  // nearest implemented one instead of being forwarded verbatim.
  assert.equal(normalizeReasoningEffort('minimal'), 'low');
  assert.equal(normalizeReasoningEffort('high'), 'xhigh');
  assert.equal(normalizeReasoningEffort('max'), 'xhigh');

  // Case and stray whitespace come from the UI, not the wire.
  assert.equal(normalizeReasoningEffort('  XHIGH '), 'xhigh');

  // Unknown levels must not reach the gateway: it rejects the whole request
  // when it cannot parse the level, so an unmapped value is dropped instead.
  assert.equal(normalizeReasoningEffort('off'), undefined);
  assert.equal(normalizeReasoningEffort('turbo'), undefined);
  assert.equal(normalizeReasoningEffort(''), undefined);
  assert.equal(normalizeReasoningEffort(undefined), undefined);
});

test('buildInferBody forwards a normalized level in parameters and omits it otherwise', () => {
  const defaultBody = inferBody();
  assert.equal('reasoning_effort' in defaultBody.parameters, false);

  const lowBody = inferBody({ reasoningEffort: 'low' });
  assert.equal(lowBody.parameters.reasoning_effort, 'low');
  // The level rides next to enable_thinking, matching the official client shape.
  assert.equal(lowBody.parameters.enable_thinking, true);

  assert.equal(inferBody({ reasoningEffort: 'high' }).parameters.reasoning_effort, 'xhigh');
  assert.equal('reasoning_effort' in inferBody({ reasoningEffort: 'off' }).parameters, false);
});

test('a disabled thinking mode never carries a level', () => {
  const body = inferBody({ isReasoning: false, reasoningEffort: 'xhigh' });
  assert.equal(body.parameters.enable_thinking, false);
  assert.equal(body.model_config.is_reasoning, false);
  assert.equal('reasoning_effort' in body.parameters, false);
});
