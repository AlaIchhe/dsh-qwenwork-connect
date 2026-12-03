import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SSE_BUFFER_BYTES,
  SseParser,
  ToolCallIndexNormalizer,
  encodeBody,
  parseQwenWorkFrame,
  parseUsage,
} from '../dist/core/index.js';

test('SseParser preserves multi-byte UTF-8 across arbitrary byte chunks', () => {
  const parser = new SseParser();
  const full = Buffer.from('data: {"text":"你好世界🌍"}\r\n\r\n: heartbeat\n\ndata: [DONE]\n\n', 'utf8');
  const payloads = [];
  // Split 1 byte at a time to stress-test streaming UTF-8 decoding
  for (let i = 0; i < full.length; i += 1) {
    payloads.push(...parser.push(full.subarray(i, i + 1)));
  }
  payloads.push(...parser.flush());
  assert.equal(parser.done, true);
  assert.deepEqual(payloads, ['{"text":"你好世界🌍"}']);
});

test('parseQwenWorkFrame decodes encoded inner body and extracts disjoint cached usage', () => {
  const inner = JSON.stringify({
    choices: [
      {
        delta: { reasoning_content: '思考中', content: '答案' },
        finish_reason: 'stop',
      },
    ],
    usage: {
      prompt_tokens: 100,
      completion_tokens: 25,
      total_tokens: 125,
      prompt_tokens_details: { cached_tokens: 40 },
      completion_tokens_details: { reasoning_tokens: 18 },
    },
  });
  const outer = JSON.stringify({
    statusCodeValue: 200,
    headers: { 'X-Model-Name': 'qwen3.8-flash' },
    body: encodeBody(inner),
  });

  const frame = parseQwenWorkFrame(outer);
  assert.equal(frame.kind, 'chunk');
  assert.equal(frame.delta.reasoning, '思考中');
  assert.equal(frame.delta.content, '答案');
  assert.equal(frame.finishReason, 'stop');
  assert.equal(frame.modelName, 'qwen3.8-flash');
  assert.deepEqual(frame.usage, {
    inputTokens: 60,
    outputTokens: 25,
    totalTokens: 125,
    cacheReadTokens: 40,
    reasoningTokens: 18,
  });
});

test('parseQwenWorkFrame surfaces in-band business error with queue metadata', () => {
  const outer = JSON.stringify({
    statusCodeValue: 200,
    body: JSON.stringify({
      code: '10605',
      message: 'queued',
      queue: { isQueued: true, retryAfterSeconds: 15 },
    }),
  });
  const frame = parseQwenWorkFrame(outer);
  assert.equal(frame.kind, 'error');
  assert.equal(frame.error.code, '10605');
  assert.equal(frame.error.queue?.retryAfterSeconds, 15);
});

test('parseUsage handles Anthropic fallback fields', () => {
  const usage = parseUsage({
    data: {
      input_tokens: 50,
      output_tokens: 20,
      cache_read_input_tokens: 10,
      cache_creation_input_tokens: 5,
    },
  });
  assert.deepEqual(usage, {
    inputTokens: 50,
    outputTokens: 20,
    totalTokens: 85,
    cacheReadTokens: 10,
    cacheWriteTokens: 5,
  });
});

test('ToolCallIndexNormalizer separates parallel claude-pool index=0 calls', () => {
  const normalizer = new ToolCallIndexNormalizer();
  const c1 = normalizer.normalize([{ index: 0, id: 'call_a', function: { name: 'read', arguments: '{"p":' } }]);
  const c1b = normalizer.normalize([{ index: 0, function: { arguments: '"a"}' } }]);
  const c2 = normalizer.normalize([{ index: 0, id: 'call_b', function: { name: 'read', arguments: '{"p":' } }]);
  const c2b = normalizer.normalize([{ index: 0, function: { arguments: '"b"}' } }]);

  assert.equal(c1[0].index, 0);
  assert.equal(c1b[0].index, 0);
  assert.equal(c2[0].index, 1);
  assert.equal(c2b[0].index, 1);
});

test('SseParser preserves all frames when a >8 MiB burst of valid frames arrives in one chunk', () => {
  const parser = new SseParser();
  const unit = `data: {"text":"${'x'.repeat(200)}"}\n\n`;
  const count = Math.ceil((MAX_SSE_BUFFER_BYTES + 256 * 1024) / unit.length);
  const burst = `${unit.repeat(count)}data: [DONE]\n\n`;
  // Ensure the burst genuinely exceeds the 8 MiB ceiling so this test catches pre-parse drops.
  assert.ok(Buffer.byteLength(burst, 'utf8') > MAX_SSE_BUFFER_BYTES);

  const payloads = parser.push(burst);
  assert.equal(payloads.length, count);
  assert.equal(parser.done, true);
});

test('SseParser throws SSE_OVERFLOW on an oversized unterminated event', () => {
  const parser = new SseParser();
  const huge = 'data: ' + 'x'.repeat(MAX_SSE_BUFFER_BYTES + 64);
  assert.throws(
    () => parser.push(huge),
    (error) => {
      assert.equal(error.code, 'SSE_OVERFLOW');
      assert.equal(error.retryable, false);
      assert.match(error.recovery, /8 MiB/);
      return true;
    },
  );
  assert.equal(parser.done, true);
});

test('SseParser also throws SSE_OVERFLOW on a single terminated line exceeding 8 MiB', () => {
  const parser = new SseParser();
  const hugeLine = `data: ${'x'.repeat(MAX_SSE_BUFFER_BYTES + 64)}\n\n`;
  assert.throws(
    () => parser.push(hugeLine),
    (error) => {
      assert.equal(error.code, 'SSE_OVERFLOW');
      assert.equal(error.retryable, false);
      return true;
    },
  );
  assert.equal(parser.done, true);
});

test('SseParser measures the overflow ceiling in UTF-8 bytes rather than UTF-16 code units', () => {
  const parser = new SseParser();
  // 3 UTF-8 bytes per CJK char: 3 MiB of UTF-16 code units is 9 MiB on the wire.
  const payload = '中'.repeat(3 * 1024 * 1024);
  assert.ok(payload.length < MAX_SSE_BUFFER_BYTES);
  assert.ok(Buffer.byteLength(payload, 'utf8') > MAX_SSE_BUFFER_BYTES);
  assert.throws(
    () => parser.push(`data: ${payload}`),
    (error) => {
      assert.equal(error.code, 'SSE_OVERFLOW');
      assert.equal(error.retryable, false);
      return true;
    },
  );
});
