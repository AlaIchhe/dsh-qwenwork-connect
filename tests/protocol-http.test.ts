import assert from 'node:assert/strict';
import test from 'node:test';
import {
  fetchChatModesV2,
  QwenError,
  QwenErrorCode,
  readResponseText,
  runMaasWebSearch,
  type WebSearchTimeRange,
} from 'dsh-qwenwork-connect/core';

test('readResponseText preserves UTF-8 across byte boundaries and cancels on overflow', async () => {
  const bytes = new TextEncoder().encode('汉🌱');
  const exact = new Response(
    new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    }),
  );
  assert.equal(await readResponseText(exact, { maxBytes: bytes.length }), '汉🌱');
  let cancelled: unknown;
  const overflow = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(bytes);
      },
      cancel(reason) {
        cancelled = reason;
      },
    }),
  );
  await assert.rejects(
    readResponseText(overflow, { maxBytes: bytes.length - 1 }),
    (err: unknown) =>
      err instanceof QwenError && err.code === QwenErrorCode.API_ERROR && err === cancelled,
  );
  assert.equal(overflow.body?.locked, false);
});

test('cancelling a pending body read rejects with the caller reason instead of returning a prefix', async () => {
  const ac = new AbortController();
  const reason = new DOMException('cancelled', 'AbortError');
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('partial'));
      },
      pull() {
        setImmediate(() => ac.abort(reason));
      },
    }),
  );
  await assert.rejects(
    readResponseText(response, { signal: ac.signal }),
    (err: unknown) => err === reason,
  );
  assert.equal(response.body?.locked, false);
});

test('body and request timeouts span pending reads and preserve endpoint error classification', async () => {
  const stalled = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{'));
        },
      }),
    );
  await assert.rejects(readResponseText(stalled(), { timeoutMs: 10 }), {
    name: 'TimeoutError',
    message: 'response body timeout after 10ms',
  });
  await assert.rejects(
    fetchChatModesV2({
      siteId: 'cn',
      endpoint: 'https://offline.invalid',
      token: 'fixture',
      timeoutMs: 10,
      fetchImpl: async () => stalled(),
    }),
    (err: unknown) => {
      assert.ok(err instanceof QwenError);
      assert.equal(err.code, QwenErrorCode.API_ERROR);
      assert.equal(err.retryable, true);
      assert.ok(err.cause instanceof Error);
      assert.equal(err.cause.name, 'TimeoutError');
      assert.equal(err.cause.message, 'chat-modes timeout after 10ms');
      return true;
    },
  );
});

test('search preserves Unicode boundaries, request-size rounding and optional recency', async () => {
  const query = '🌱'.repeat(70);
  const cases: readonly [WebSearchTimeRange, string | undefined][] = [
    ['week', 'oneWeek'],
    ['year', undefined],
  ];
  for (const [timeRange, recency] of cases) {
    const result = await runMaasWebSearch({
      maasBaseUrl: 'https://offline.invalid',
      accessToken: 'fixture',
      sessionId: 'test',
      query: ` ${query}extra`,
      timeRange,
      maxResults: 11,
      fetchImpl: async (_url, init) => {
        assert.deepEqual(JSON.parse(String(init?.body)), {
          query,
          count: 20,
          ...(recency ? { recency } : {}),
        });
        return Response.json({
          provider: ' demo ',
          results: [{}, { url: 'https://example.invalid' }],
        });
      },
    });
    assert.equal(result.query, query);
    assert.equal(result.provider, 'demo');
    assert.deepEqual(result.results, [
      { title: 'https://example.invalid', url: 'https://example.invalid', rank: 0 },
    ]);
  }
});
