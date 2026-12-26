import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyUpstreamFailure,
  classifyUpstreamKind,
  parseHttpFailure,
  parseRetryAfterHeader,
  parseUpstreamErrorText,
  redactSecrets,
} from 'dsh-qwenwork-connect/core';

const RPM_MSG = 'llm requests_per_minute quota exceeded at user scope';

test('classifyUpstreamFailure maps 429 RPM/TPM/concurrency throttling to RATE_LIMIT regardless of quota-like codes', () => {
  for (const input of [
    { status: 429, message: RPM_MSG },
    { status: 429, code: 'quota_exceeded', message: RPM_MSG },
    { status: 429, code: 'insufficient_quota', message: RPM_MSG },
    { status: 429, code: 'QUOTA', message: RPM_MSG },
    { status: 429, code: 'quota_exceeded', message: 'quota exceeded' },
    { status: 429, code: 'tpm_limit_exceeded', message: 'tokens_per_minute limit hit' },
    { status: 429, code: 'concurrent_limit_exceeded', message: 'too many concurrent requests' },
    { status: 429, type: 'rate_limit_error', code: 'insufficient_quota', message: 'slow down' },
    { code: 'quota_exceeded', message: RPM_MSG },
  ]) {
    const classified = classifyUpstreamFailure(input);
    assert.equal(classified.llmCode, 'RATE_LIMIT', JSON.stringify(input));
    assert.equal(classified.retryAfterMs, undefined);
  }

  const withRetryAfter = classifyUpstreamFailure({
    status: 429,
    code: 'quota_exceeded',
    message: RPM_MSG,
    retryAfterMs: 4_000,
  });
  assert.equal(withRetryAfter.llmCode, 'RATE_LIMIT');
  assert.equal(withRetryAfter.retryAfterMs, 4_000);
});

test('classifyUpstreamFailure preserves QUOTA for genuine billing/balance exhaustion and HTTP 402', () => {
  for (const input of [
    { status: 402, message: 'plan required' },
    { status: 402, code: 'rate_limit_exceeded', message: 'rpm plan upgrade required' },
    { status: 429, code: 'insufficient_balance', message: '余额不足' },
    { status: 429, code: 'balance_insufficient', message: 'account balance insufficient' },
    {
      status: 429,
      code: 'insufficient_quota',
      message: 'You exceeded your current quota, please check your plan and billing details.',
    },
    { status: 429, code: 'monthly_limit_exceeded', message: 'Monthly usage cap reached' },
    { status: 429, type: 'billing_error', message: 'Credits exhausted' },
    { status: 429, code: 'quota_exceeded', message: 'quota exhausted, please recharge' },
    { message: '当前账户额度不足，请充值后重试' },
  ]) {
    const classified = classifyUpstreamFailure(input);
    assert.equal(classified.llmCode, 'QUOTA', JSON.stringify(input));
  }
});

test('classifyUpstreamFailure handles gRPC codes, content refusal, and AUTH priority', () => {
  assert.equal(
    classifyUpstreamFailure({ status: 403, code: 'rate_limit_exceeded', message: 'forbidden' })
      .llmCode,
    'AUTH',
  );
  assert.equal(
    classifyUpstreamFailure({ code: 'RESOURCE_EXHAUSTED', message: 'quota hit' }).llmCode,
    'RATE_LIMIT',
  );
  assert.equal(
    classifyUpstreamFailure({ code: 'INVALID_ARGUMENT', message: 'bad field' }).llmCode,
    'INVALID_REQUEST',
  );
  assert.equal(
    classifyUpstreamFailure({ code: 'safety_violation', message: 'blocked' }).llmCode,
    'CONTENT_REFUSED',
  );
  assert.equal(
    classifyUpstreamFailure({ status: 500, message: 'eof' }, { afterOutput: true }).llmCode,
    'STREAM_CLOSED',
  );
});

test('parseUpstreamErrorText + classifyUpstreamFailure handles JSON envelopes and redacts secrets & error causes', () => {
  const body = JSON.stringify({
    error: {
      code: 'quota_exceeded',
      type: 'error',
      message: RPM_MSG,
    },
  });
  const parsed = parseUpstreamErrorText(body);
  assert.equal(parsed.code, 'quota_exceeded');
  const classified = classifyUpstreamFailure({ status: 429, ...parsed });
  assert.equal(classified.llmCode, 'RATE_LIMIT');

  const cause = new Error('connect ECONNREFUSED https://x.invalid?verifier=secret123&nonce=abc');
  const wrapped = new TypeError('fetch failed', { cause });
  const text = redactSecrets(wrapped);
  assert.match(text, /fetch failed/);
  assert.match(text, /ECONNREFUSED/);
  assert.doesNotMatch(text, /secret123/);
  assert.doesNotMatch(text, /nonce=abc/);
});

test('parseRetryAfterHeader only returns positive delays so DSH LlmError validation never throws', () => {
  assert.equal(parseRetryAfterHeader(null), undefined);
  assert.equal(parseRetryAfterHeader(''), undefined);
  assert.equal(parseRetryAfterHeader('   '), undefined);
  assert.equal(parseRetryAfterHeader('0'), undefined);
  assert.equal(parseRetryAfterHeader('0.0'), undefined);
  assert.equal(parseRetryAfterHeader('-5'), undefined);
  assert.equal(parseRetryAfterHeader('-2099'), undefined);
  assert.equal(parseRetryAfterHeader('not-a-date'), undefined);
  assert.equal(parseRetryAfterHeader('5'), 5_000);
  assert.equal(parseRetryAfterHeader('0.05'), 50);
  assert.equal(parseRetryAfterHeader('1.5'), 1_500);
  assert.equal(parseRetryAfterHeader(new Date(Date.now() - 60_000).toUTCString()), undefined);
  const futureMs = parseRetryAfterHeader(new Date(Date.now() + 10_000).toUTCString());
  assert.ok(typeof futureMs === 'number' && futureMs > 0 && futureMs <= 11_000);
});

test('classifyUpstreamKind and parseHttpFailure separate 401/403, keep HTTP status authoritative, and inspect full body before truncation', () => {
  assert.equal(classifyUpstreamKind({ status: 401, message: 'unauthorized' }), 'auth');
  assert.equal(classifyUpstreamKind({ status: 403, message: 'forbidden' }), 'forbidden');

  // Numeric code inside JSON must not override the real HTTP 429 status.
  const bodyCodeOverride = parseHttpFailure(
    JSON.stringify({ error: { code: 500, message: 'please slow down' } }),
    429,
  );
  assert.equal(bodyCodeOverride.kind, 'rate-limit');

  // Rate-limit / balance indicators appearing past the 200-char diagnostic truncation limit must still classify accurately.
  const longPrefix = 'x'.repeat(260);
  const longBalance = parseHttpFailure(
    JSON.stringify({ error: { message: `${longPrefix} 余额不足 Bearer secret_token_123456789` } }),
    429,
  );
  assert.equal(longBalance.kind, 'quota');
  assert.doesNotMatch(longBalance.message, /secret_token_123456789/);
  assert.ok(longBalance.message.length <= 201);
});
