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

test('runMaasWebSearch preserves both content and mainBody and sends app-mode & turn trace headers', async () => {
  let seenHeaders: Headers | undefined;
  const result = await runMaasWebSearch({
    maasBaseUrl: 'https://offline.invalid',
    accessToken: 'fixture',
    sessionId: 'test',
    appModeId: 'standard',
    query: 'mainBody check',
    fetchImpl: async (_url, init) => {
      seenHeaders = new Headers(init?.headers);
      return Response.json({
        results: [
          {
            title: 'Doc',
            url: 'https://example.invalid/doc',
            snippet: 'short snippet',
            content: 'summary content',
            mainBody: 'full main body text',
          },
        ],
      });
    },
  });

  assert.equal(seenHeaders?.get('x-qwenwork-app-mode'), 'standard');
  assert.ok(seenHeaders?.get('x-mm-client-trace-id'));
  assert.equal(result.results[0]?.content, 'summary content');
  assert.equal(result.results[0]?.mainBody, 'full main body text');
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
      fetchImpl: async (url, init) => {
        assert.equal(String(url), 'https://offline.invalid/v1/tools/web-search');
        assert.equal(init?.redirect, 'error');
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

test('search HTTP failures preserve kind, Retry-After, request/trace IDs and non-retryable balance 429 without expanding toJSON', async () => {
  await assert.rejects(
    runMaasWebSearch({
      maasBaseUrl: 'https://offline.invalid///',
      accessToken: 'fixture',
      sessionId: 'test',
      query: 'rate',
      fetchImpl: async (url) => {
        assert.equal(String(url), 'https://offline.invalid/v1/tools/web-search');
        return Response.json(
          { error: { code: 'quota_exceeded', message: 'requests_per_minute quota exceeded' } },
          {
            status: 429,
            headers: {
              'Retry-After': '1.5',
              'x-request-id': 'req-123',
              'x-trace-id': 'trace-456',
            },
          },
        );
      },
    }),
    (err: unknown) => {
      assert.ok(err instanceof QwenError);
      assert.equal(err.code, QwenErrorCode.API_ERROR);
      assert.equal(err.status, 429);
      assert.equal(err.kind, 'rate-limit');
      assert.equal(err.retryable, true);
      assert.equal(err.retryAfterMs, 1_500);
      assert.equal(err.requestId, 'req-123');
      assert.equal(err.traceId, 'trace-456');
      assert.deepEqual(Object.keys(err.toJSON()).sort(), [
        'code',
        'message',
        'recovery',
        'retryable',
      ]);
      return true;
    },
  );

  await assert.rejects(
    runMaasWebSearch({
      maasBaseUrl: 'https://offline.invalid',
      accessToken: 'fixture',
      sessionId: 'test',
      query: 'balance',
      fetchImpl: async () =>
        Response.json(
          { error: { code: 'insufficient_balance', message: '余额不足' } },
          { status: 429, headers: { 'Retry-After': '30' } },
        ),
    }),
    (err: unknown) => {
      assert.ok(err instanceof QwenError);
      assert.equal(err.code, QwenErrorCode.API_ERROR);
      assert.equal(err.status, 429);
      assert.equal(err.kind, 'quota');
      assert.equal(err.retryable, false);
      assert.equal(err.retryAfterMs, 30_000);
      return true;
    },
  );
});
