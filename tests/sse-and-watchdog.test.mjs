import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_SSE_EVENT_BYTES,
  QwenError,
  QwenErrorCode,
  SseParser,
  driverForProtocol,
  iterateDriverEvents,
} from '../dist/core/index.js';

test('SseParser parses multi-line data, event names, CRLF, comments, and [DONE]', () => {
  const parser = new SseParser();
  const events = [
    ...parser.push(': keepalive\r\nevent: message_start\r\ndata: {"a":1}\r\n\r\n'),
    ...parser.push('data: line1\ndata: line2\n\ndata: [DONE]\n\ndata: ignored\n\n'),
    ...parser.flush(),
  ];

  assert.equal(parser.done, true);
  assert.deepEqual(events, [
    { event: 'message_start', data: '{"a":1}' },
    { data: 'line1\nline2' },
  ]);
});

test('SseParser enforces 8 MiB UTF-8 byte ceiling with SSE_OVERFLOW', () => {
  const parser = new SseParser();
  const oversized = `data: ${'汉'.repeat(Math.ceil(MAX_SSE_EVENT_BYTES / 3) + 10)}\n\n`;
  assert.throws(
    () => parser.push(oversized),
    (err) => err instanceof QwenError && err.code === QwenErrorCode.SSE_OVERFLOW,
  );
});

test('iterateDriverEvents enforces first-content timeout across keepalive comments', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(': ping\n\n'));
    },
  });
  const response = new Response(body, { status: 200 });
  const streamAbort = new AbortController();
  const driverParser = driverForProtocol('openai/chat-completions').createStreamParser();

  await assert.rejects(
    async () => {
      for await (const _evt of iterateDriverEvents(response, driverParser, {
        streamAbort,
        firstContentTimeoutMs: 40,
        idleTimeoutMs: 500,
      })) {
        /* wait */
      }
    },
    (err) => err instanceof DOMException && err.name === 'TimeoutError' && /first content timeout/.test(err.message),
  );
});
