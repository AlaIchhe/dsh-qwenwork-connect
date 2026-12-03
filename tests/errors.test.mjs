import test from 'node:test';
import assert from 'node:assert/strict';
import {
  classifyUpstreamFailure,
  parseUpstreamFailureText,
  redactSecrets,
} from '../dist/core/index.js';

test('parseUpstreamFailureText unwraps nested JSON message and details', () => {
  const raw = JSON.stringify({
    statusCodeValue: 403,
    code: '403',
    message: JSON.stringify({ code: '10605', message: 'busy', retryAfterSeconds: 18 }),
  });
  const parsed = parseUpstreamFailureText(raw);
  assert.equal(parsed.status, 403);
  assert.equal(parsed.code, '10605');
  assert.equal(parsed.message, 'busy');
  assert.equal(parsed.queue?.retryAfterSeconds, 18);
});

test('classifyUpstreamFailure maps business codes to structured DSH LLM failure codes', () => {
  const queued = classifyUpstreamFailure({
    code: '10605',
    message: 'model busy',
    queue: { isQueued: true, retryAfterSeconds: 12 },
  });
  assert.equal(queued.llmCode, 'SERVER');
  assert.equal(queued.status, 503);
  assert.equal(queued.retryAfterMs, 12_000);

  const quota = classifyUpstreamFailure({ code: '112', message: 'no credits' });
  assert.equal(quota.llmCode, 'QUOTA');
  assert.equal(quota.status, 429);

  const auth = classifyUpstreamFailure({ status: 401, message: 'token expired' });
  assert.equal(auth.llmCode, 'AUTH');
  assert.equal(auth.status, 401);

  const rate = classifyUpstreamFailure({ status: 429, message: 'slow down' });
  assert.equal(rate.llmCode, 'RATE_LIMIT');
  assert.equal(rate.retryAfterMs, 30_000);

  // HTTP 400 with generic "Error in upstream response" must stay INVALID_REQUEST (never retry as 502)
  const badParam = classifyUpstreamFailure({
    status: 400,
    code: '400',
    message: 'Error in upstream response',
  });
  assert.equal(badParam.llmCode, 'INVALID_REQUEST');
  assert.equal(badParam.status, 400);

  // HTTP 402 (plan/credits mismatch) maps to QUOTA
  const paymentReq = classifyUpstreamFailure({
    status: 402,
    code: '402',
    message: 'model not included in plan',
  });
  assert.equal(paymentReq.llmCode, 'QUOTA');
  assert.equal(paymentReq.status, 402);

  // Non-400 "Error in upstream response" still maps to retryable 502 SERVER
  const upstream502 = classifyUpstreamFailure({
    status: 500,
    message: 'Error in upstream response',
  });
  assert.equal(upstream502.llmCode, 'SERVER');
  assert.equal(upstream502.status, 502);

  // Code 406 (content safety block) clarifies recovery without clearing context
  const blockedInput = classifyUpstreamFailure({
    code: '406',
    message: 'Session blocked, Please clear context try again',
  });
  assert.equal(blockedInput.kind, 'CONTENT_BLOCKED');
  assert.equal(blockedInput.llmCode, 'INVALID_REQUEST');
  assert.equal(blockedInput.status, 400);
  assert.match(blockedInput.message, /内容安全审核（406）/);
  assert.match(blockedInput.message, /无需清空上下文/);

  const blockedMidStream = classifyUpstreamFailure(
    {
      code: '406',
      message: 'Session blocked, Please clear context try again',
    },
    { afterOutput: true },
  );
  assert.equal(blockedMidStream.kind, 'CONTENT_BLOCKED');
  assert.equal(blockedMidStream.llmCode, 'INVALID_REQUEST');
  assert.match(blockedMidStream.message, /输出中途触发千问办公内容安全审核（406）/);
  assert.match(blockedMidStream.message, /直接发送「继续」恢复/);
});

test('redactSecrets strips JWTs, Bearer headers, and secret query parameters', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123';
  const input = `Failed with Authorization: Bearer secretToken123 token=${jwt}&refresh_token=r999`;
  const redacted = redactSecrets(input);
  assert.equal(redacted.includes(jwt), false);
  assert.equal(redacted.includes('secretToken123'), false);
  assert.equal(redacted.includes('r999'), false);
  assert.equal(redacted.includes('[redacted]'), true);
});

test('redactSecrets covers JSON bodies echoed back by the gateway', () => {
  // The refresh endpoint echoes the request body when it rejects, and that body carries the
  // very token being refreshed; gateway-client turns it into a QwenError message verbatim.
  const body = JSON.stringify({ error: 'invalid_grant', refresh_token: 'rt-live-1234567890' });
  const redacted = redactSecrets(body);
  assert.equal(redacted.includes('rt-live-1234567890'), false);
  assert.equal(redacted, '{"error":"invalid_grant","refresh_token":"[redacted]"}');
});

test('redactSecrets covers camelCase pinning fields', () => {
  const redacted = redactSecrets('{"accessToken":"at-987","clientSecret":"cs-654"}');
  assert.equal(redacted.includes('at-987'), false);
  assert.equal(redacted.includes('cs-654'), false);
  assert.equal(redacted, '{"accessToken":"[redacted]","clientSecret":"[redacted]"}');
});

test('redactSecrets covers header forms', () => {
  assert.equal(redactSecrets('x-api-key=sk-live-123456'), 'x-api-key=[redacted]');
  assert.equal(redactSecrets('fetch failed for x-api-key: sk-live-123456 (401)'),
    'fetch failed for x-api-key: [redacted] (401)');
  assert.equal(redactSecrets('Authorization: Bearer abc.def'), 'Authorization: Bearer [redacted]');
});

test('redactSecrets leaves ordinary prose intact', () => {
  const kept = 'HTTP 401 Unauthorized: token expired, please sign in again';
  assert.equal(redactSecrets(kept), kept);
  assert.equal(redactSecrets('model=gpt-4o&region=cn'), 'model=gpt-4o&region=cn');
  assert.equal(redactSecrets('the authorization step failed'), 'the authorization step failed');
});
