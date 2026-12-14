import assert from 'node:assert/strict';
import test from 'node:test';
import {
  driverForProtocol,
  iterateDriverEvents,
  MAX_SSE_EVENT_BYTES,
  QwenError,
  QwenErrorCode,
  SseParser,
} from 'dsh-qwenwork-connect/core';

test('SseParser parses multi-line data, event names, CRLF, comments, and [DONE]', () => {
  const parser = new SseParser();
  const events = [
    ...parser.push(': keepalive\r\nevent: message_start\r\ndata: {"a":1}\r\n\r\n'),
    ...parser.push('data: line1\ndata: line2\n\ndata: [DONE]\n\ndata: ignored\n\n'),
    ...parser.flush(),
  ];

  assert.equal(parser.done, true);
  assert.deepEqual(events, [{ event: 'message_start', data: '{"a":1}' }, { data: 'line1\nline2' }]);
});

test('SseParser enforces 8 MiB UTF-8 byte ceiling with SSE_OVERFLOW', () => {
  const parser = new SseParser();
  const oversized = `data: ${'汉'.repeat(Math.ceil(MAX_SSE_EVENT_BYTES / 3) + 10)}\n\n`;
  assert.throws(
    () => parser.push(oversized),
    (err: unknown) => err instanceof QwenError && err.code === QwenErrorCode.SSE_OVERFLOW,
  );
});

test('iterateDriverEvents enforces first-content timeout across keepalive comments', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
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
    (err: unknown) =>
      err instanceof DOMException &&
      err.name === 'TimeoutError' &&
      /first content timeout/.test(err.message),
  );
});

test('a transport abort during a pending read preserves the watchdog timeout', async () => {
  const streamAbort = new AbortController();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      streamAbort.signal.addEventListener('abort', () =>
        controller.error(new DOMException('closed', 'AbortError')),
      );
    },
  });
  const parser = driverForProtocol('openai/chat-completions').createStreamParser();
  const events = iterateDriverEvents(new Response(body), parser, {
    streamAbort,
    firstContentTimeoutMs: 20,
    idleTimeoutMs: 500,
  });
  await assert.rejects(Array.fromAsync(events), {
    name: 'TimeoutError',
    message: /first content/,
  });
  assert.equal(body.locked, false);
});

function openStream(chunk: string, callerSignal?: AbortSignal) {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      if (chunk) controller.enqueue(new TextEncoder().encode(chunk));
    },
    cancel() {
      cancelled = true;
    },
  });
  const parser = driverForProtocol('openai/chat-completions').createStreamParser();
  const events = iterateDriverEvents(new Response(body), parser, {
    streamAbort: new AbortController(),
    callerSignal,
    firstContentTimeoutMs: 500,
    idleTimeoutMs: 100,
  });
  return { events, released: () => cancelled && !body.locked };
}

const content = 'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n';

test('[DONE] completes an open connection without waiting for EOF', async () => {
  const { events, released } = openStream(`${content}data: [DONE]\n\n`);
  assert.deepEqual(await Array.fromAsync(events), [{ kind: 'text-delta', text: '你好' }]);
  assert.ok(released());
});

test('an early consumer return cancels the open body and timer', async () => {
  const { events, released } = openStream(content);
  for await (const event of events) {
    assert.equal(event.kind, 'text-delta');
    break;
  }
  assert.ok(released());
});

test('caller cancellation wakes a pending read without waiting for first-content timeout', async () => {
  const ac = new AbortController();
  const { events, released } = openStream('', ac.signal);
  const reading = events[Symbol.asyncIterator]().next();
  ac.abort();
  assert.equal((await reading).done, true);
  assert.ok(released());
});

test('a silent stream after a delta reaches the idle deadline and releases its reader', async () => {
  const { events, released } = openStream(content);
  await assert.rejects(Array.fromAsync(events), { name: 'TimeoutError', message: /stream idle/ });
  assert.ok(released());
});
