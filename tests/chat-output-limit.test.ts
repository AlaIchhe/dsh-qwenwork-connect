import assert from 'node:assert/strict';
import test from 'node:test';
import { driverForProtocol } from 'dsh-qwenwork-connect/core';

function encodeChat(
  maxOutputTokens?: number,
  overrides?: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  return driverForProtocol('openai/chat-completions').encodeRequest({
    model: 'lite',
    isReasoning: false,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(overrides !== undefined ? { modelParams: overrides } : {}),
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  }).body;
}

test('OpenAI Chat folds request_overrides.max_output_tokens into a single max_tokens', () => {
  const body = encodeChat(32, {
    reasoning_effort: 'none',
    max_output_tokens: 128,
  });
  assert.equal(body.max_tokens, 32);
  assert.equal('max_output_tokens' in body, false);
  assert.equal(body.reasoning_effort, 'none');
});

test('OpenAI Chat picks the smaller valid output limit', () => {
  assert.equal(encodeChat(128, { max_output_tokens: 64 }).max_tokens, 64);
  assert.equal(encodeChat(64, { max_output_tokens: 128 }).max_tokens, 64);
  assert.equal(encodeChat(128, { max_output_tokens: 128 }).max_tokens, 128);
  assert.equal(encodeChat(undefined, { max_output_tokens: 128 }).max_tokens, 128);
  assert.equal(encodeChat(64, {}).max_tokens, 64);
  assert.equal(encodeChat(undefined, { max_output_tokens: 128.9 }).max_tokens, 128);
});

test('OpenAI Chat ignores invalid output limits instead of sending them upstream', () => {
  for (const invalid of [
    0,
    -1,
    0.5,
    Number.NaN,
    Number.MAX_VALUE,
    Number.POSITIVE_INFINITY,
    '128',
    null,
  ]) {
    const fromOverride = encodeChat(32, { max_output_tokens: invalid });
    assert.equal(fromOverride.max_tokens, 32);
    assert.equal('max_output_tokens' in fromOverride, false);
  }

  const invalidInput = encodeChat(Number.NaN, { max_output_tokens: 128 });
  assert.equal(invalidInput.max_tokens, 128);
  assert.equal('max_output_tokens' in invalidInput, false);

  const bothInvalid = encodeChat(0, { max_output_tokens: -5 });
  assert.equal('max_tokens' in bothInvalid, false);
  assert.equal('max_output_tokens' in bothInvalid, false);
});
