import test from 'node:test';
import assert from 'node:assert/strict';
import {
  QwenError,
  QwenErrorCode,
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

test('redactSecrets covers echoed JSON credentials including device_token while keeping upstream error codes', () => {
  const refreshEcho = JSON.stringify({
    code: '10605',
    error: 'invalid_grant',
    refresh_token: 'rt-live-1234567890',
    device_token: 'dt-live-111',
    deviceToken: 'dt-live-222',
    accessToken: 'at-987',
    clientSecret: 'cs-654',
  });
  const redacted = redactSecrets(refreshEcho);
  assert.equal(redacted.includes('rt-live-1234567890'), false);
  assert.equal(redacted.includes('dt-live-111'), false);
  assert.equal(redacted.includes('dt-live-222'), false);
  assert.equal(redacted.includes('at-987'), false);
  assert.equal(redacted.includes('cs-654'), false);
  assert.equal(
    redacted,
    '{"code":"10605","error":"invalid_grant","refresh_token":"[redacted]","device_token":"[redacted]","deviceToken":"[redacted]","accessToken":"[redacted]","clientSecret":"[redacted]"}',
  );
});

test('redactSecrets covers header forms including Basic, Token, and raw JWT values', () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature123';
  assert.equal(redactSecrets('x-api-key=sk-live-123456'), 'x-api-key=[redacted]');
  assert.equal(
    redactSecrets('fetch failed for x-api-key: sk-live-123456 (401)'),
    'fetch failed for x-api-key: [redacted] (401)',
  );
  assert.equal(redactSecrets('Authorization: Bearer abc.def'), 'Authorization: Bearer [redacted]');
  assert.equal(redactSecrets('Authorization: Basic dXNlcjpwYXNz'), 'Authorization: Basic [redacted]');
  assert.equal(redactSecrets('Authorization: Token tok-xyz'), 'Authorization: Token [redacted]');
  assert.equal(redactSecrets(`Authorization: ${jwt}`), 'Authorization: [redacted]');
  assert.equal(redactSecrets(`bare jwt ${jwt}`), 'bare jwt [redacted token]');
});

test('redactSecrets leaves ordinary prose and non-secret query params intact', () => {
  const kept = 'HTTP 401 Unauthorized: token expired, please sign in again';
  assert.equal(redactSecrets(kept), kept);
  assert.equal(redactSecrets('model=gpt-4o&region=cn'), 'model=gpt-4o&region=cn');
  assert.equal(redactSecrets('the authorization step failed'), 'the authorization step failed');
  assert.equal(
    redactSecrets('https://example.com/cb?code=oauth-secret-1&state=ok'),
    'https://example.com/cb?code=[redacted]&state=ok',
  );
  assert.equal(
    redactSecrets('https://gateway.example/poll?nonce=n1&verifier=pkce-secret-99'),
    'https://gateway.example/poll?nonce=n1&verifier=[redacted]',
  );
  assert.equal(
    redactSecrets('{"code_verifier":"cv-1","codeVerifier":"cv-2"}'),
    '{"code_verifier":"[redacted]","codeVerifier":"[redacted]"}',
  );
  assert.equal(
    redactSecrets('Cookie: sid=secret123; csrf=tok456'),
    'Cookie: [redacted]',
  );
  assert.equal(redactSecrets('cookie: missing'), 'cookie: missing');
});

test('QwenError redacts secrets in its message by default', () => {
  const err = new QwenError(
    QwenErrorCode.API_ERROR,
    'failed: {"refresh_token":"rt-raw-leak","code":"10605"}',
  );
  assert.equal(err.message.includes('rt-raw-leak'), false);
  assert.equal(err.message, 'failed: {"refresh_token":"[redacted]","code":"10605"}');
});
