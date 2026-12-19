import assert from 'node:assert/strict';
import test from 'node:test';
import {
  type ApiProtocol,
  type DriverStreamEvent,
  driverForProtocol,
  SseParser,
} from 'dsh-qwenwork-connect/core';

function parseSseWithDriver(protocol: ApiProtocol, rawSse: string): DriverStreamEvent[] {
  const driver = driverForProtocol(protocol);
  const sse = new SseParser();
  const parser = driver.createStreamParser();
  const out: DriverStreamEvent[] = [];
  for (const evt of [...sse.push(rawSse), ...sse.flush()]) {
    out.push(...parser.push(evt));
  }
  out.push(...parser.finish());
  return out;
}

test('Anthropic Messages driver encodes cache_control, adaptive thinking, native images, and parses SSE stream', () => {
  const driver = driverForProtocol('anthropic/messages');
  const encoded = driver.encodeRequest({
    model: 'qwen4-max',
    isReasoning: true,
    reasoningEffort: 'high',
    maxOutputTokens: 4096,
    messages: [
      { role: 'system', text: 'System rules' },
      {
        role: 'user',
        parts: [
          { type: 'text', text: 'Inspect this image' },
          { type: 'image', mediaType: 'image/png', base64Data: 'AAAA' },
        ],
      },
      {
        role: 'assistant',
        text: 'Calling tool',
        toolCalls: [{ id: 'toolu_1', name: 'read', arguments: '{"path":"a.txt"}' }],
      },
      {
        role: 'tool',
        toolCallId: 'toolu_1',
        parts: [{ type: 'text', text: 'file body' }],
      },
    ],
    tools: [
      { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } },
    ],
  });

  const body = encoded.body as Record<string, unknown>;
  assert.equal(encoded.path, '/v1/messages');
  assert.equal(encoded.headers['anthropic-version'], '2023-06-01');
  assert.equal(
    encoded.headers['anthropic-beta'],
    'interleaved-thinking-2025-05-14,effort-2025-11-24',
  );
  assert.deepEqual(body.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(body.output_config, { effort: 'high' });
  assert.deepEqual((body.system as Array<Record<string, unknown>>)[0]?.cache_control, {
    type: 'ephemeral',
  });
  assert.deepEqual((body.tools as Array<Record<string, unknown>>)[0]?.cache_control, {
    type: 'ephemeral',
  });

  const claudeEncoded = driver.encodeRequest({
    model: 'claude-sonnet-4-6',
    isReasoning: true,
    reasoningEffort: 'medium',
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }],
  });
  assert.equal(
    claudeEncoded.headers['anthropic-beta'],
    'interleaved-thinking-2025-05-14,effort-2025-11-24,fine-grained-tool-streaming-2025-05-14',
  );

  const disabled = driver.encodeRequest({
    model: 'qwen4-max',
    isReasoning: true,
    reasoningEffort: 'none',
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  });
  assert.deepEqual(disabled.body.thinking, { type: 'disabled' });
  assert.equal(disabled.body.output_config, undefined);

  const ssePayload = [
    'event: ping\ndata: {"type":"ping"}\n\n',
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_read_input_tokens":50,"cache_creation_input_tokens":20,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_ant_1"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"hello"}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_9","name":"bash","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"cmd\\":\\"ls\\"}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":25,"cache_read_input_tokens":50}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');

  const events = parseSseWithDriver('anthropic/messages', ssePayload);
  assert.deepEqual(events[0], { kind: 'reasoning-delta', text: 'step 1' });
  assert.deepEqual(events[1], { kind: 'text-delta', text: 'hello' });
  assert.deepEqual(events[2], {
    kind: 'tool-call-delta',
    slotIndex: 0,
    id: 'toolu_9',
    name: 'bash',
    argumentsDelta: '',
  });
  assert.deepEqual(events[3], {
    kind: 'tool-call-delta',
    slotIndex: 0,
    argumentsDelta: '{"cmd":"ls"}',
  });
  assert.deepEqual(events[4], {
    kind: 'usage',
    usage: {
      inputTokens: 100,
      outputTokens: 25,
      totalTokens: 195,
      cacheReadTokens: 50,
      cacheWriteTokens: 20,
    },
  });
  assert.deepEqual(events[5], {
    kind: 'finish',
    reason: 'tool-calls',
    replayState: {
      protocol: 'anthropic/messages',
      blocks: [{ type: 'thinking', thinking: 'step 1', signature: 'sig_ant_1' }],
    },
  });

  const finishEvt = events[5] as Extract<DriverStreamEvent, { kind: 'finish' }>;
  const turn2 = driver.encodeRequest({
    model: 'claude-sonnet-4-6',
    isReasoning: true,
    reasoningEffort: 'high',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'run ls' }] },
      {
        role: 'assistant',
        text: 'hello',
        toolCalls: [{ id: 'toolu_9', name: 'bash', arguments: '{"cmd":"ls"}' }],
        replayState: { response: finishEvt.replayState },
      },
      { role: 'tool', toolCallId: 'toolu_9', parts: [{ type: 'text', text: 'a.txt' }] },
    ],
    tools: [],
  });
  const turn2Messages = turn2.body.messages as Array<{ content: unknown[] }>;
  assert.deepEqual(turn2Messages[1]?.content[0], {
    type: 'thinking',
    thinking: 'step 1',
    signature: 'sig_ant_1',
  });
});

test('OpenAI Chat driver merges model_params safely and normalizes disjoint cached usage', () => {
  const driver = driverForProtocol('openai/chat-completions');
  const encoded = driver.encodeRequest({
    model: 'glm-5.4',
    isReasoning: true,
    reasoningEffort: 'xhigh',
    sessionId: 'sess-chat-1',
    maxOutputTokens: 8192,
    modelParams: {
      model: 'evil-override',
      thinking: { type: 'enabled', clear_thinking: false },
      reasoning_effort: 'high',
    },
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'hi' }] },
      {
        role: 'assistant',
        text: '',
        reasoning: 'need tool',
        toolCalls: [{ id: 'c1', name: 'ping', arguments: '{}' }],
      },
      { role: 'tool', toolCallId: 'c1', parts: [{ type: 'text', text: 'pong' }] },
    ],
    tools: [],
  });

  assert.equal(encoded.path, '/v1/chat/completions');
  assert.equal(encoded.body.model, 'glm-5.4');
  assert.equal(encoded.body.prompt_cache_key, 'sess-chat-1');
  assert.equal(
    (encoded.body.messages as Array<Record<string, unknown>>)[1]?.reasoning_content,
    'need tool',
  );
  assert.deepEqual(encoded.body.thinking, { type: 'enabled', clear_thinking: false });
  assert.equal(encoded.body.reasoning_effort, 'xhigh');
  assert.deepEqual(encoded.body.stream_options, { include_usage: true });

  const ssePayload = [
    'data: {"choices":[{"index":0,"delta":{"reasoning_content":"hmm"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":100,"completion_tokens":30,"total_tokens":130,"prompt_tokens_details":{"cached_tokens":40},"completion_tokens_details":{"reasoning_tokens":10}}}\n\n',
    'data: [DONE]\n\n',
  ].join('');

  const events = parseSseWithDriver('openai/chat-completions', ssePayload);
  assert.deepEqual(events, [
    { kind: 'reasoning-delta', text: 'hmm' },
    { kind: 'text-delta', text: 'ok' },
    { kind: 'finish', reason: 'stop' },
    {
      kind: 'usage',
      usage: {
        inputTokens: 60,
        outputTokens: 30,
        totalTokens: 130,
        cacheReadTokens: 40,
        reasoningTokens: 10,
      },
    },
  ]);
});

test('OpenAI Responses driver encodes instructions/function_call and parses Responses SSE events', () => {
  const driver = driverForProtocol('openai/responses');
  const encoded = driver.encodeRequest({
    model: 'gpt-5',
    isReasoning: true,
    reasoningEffort: 'high',
    sessionId: 'sess-resp-1',
    maxOutputTokens: 2048,
    messages: [
      { role: 'system', text: 'Be terse' },
      { role: 'user', parts: [{ type: 'text', text: 'run test' }] },
      {
        role: 'assistant',
        text: '',
        toolCalls: [{ id: 'fc_1', name: 'bash', arguments: '{"cmd":"npm test"}' }],
      },
      {
        role: 'tool',
        toolCallId: 'fc_1',
        parts: [{ type: 'text', text: 'passed' }],
      },
    ],
    tools: [{ name: 'bash', description: 'Run cmd', parameters: { type: 'object' } }],
  });

  assert.equal(encoded.path, '/v1/responses');
  assert.equal(encoded.body.instructions, 'Be terse');
  assert.equal(encoded.body.store, false);
  assert.equal(encoded.body.prompt_cache_key, 'sess-resp-1');
  assert.deepEqual(encoded.body.include, ['reasoning.encrypted_content']);
  assert.deepEqual(encoded.body.reasoning, { effort: 'high', summary: 'auto' });

  const stateless = driver.encodeRequest({
    model: 'gpt-5',
    isReasoning: true,
    reasoningEffort: 'medium',
    statelessReasoningSummary: true,
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  });
  assert.deepEqual(stateless.body.reasoning, { effort: 'medium' });
  assert.equal(stateless.body.include, undefined);

  const ssePayload = [
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"checking"}\n\n',
    'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_1","encrypted_content":"enc_blob_1","summary":[{"type":"summary_text","text":"checking"}]}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"done"}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"item_1","call_id":"call_42","name":"read"}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"item_1","delta":"{\\"f\\":1}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":80,"output_tokens":20,"total_tokens":100,"input_tokens_details":{"cached_tokens":30},"output_tokens_details":{"reasoning_tokens":5}}}}\n\n',
  ].join('');

  const events = parseSseWithDriver('openai/responses', ssePayload);
  const finishEvt = events.find(
    (e): e is Extract<DriverStreamEvent, { kind: 'finish' }> => e.kind === 'finish',
  );
  assert.deepEqual(finishEvt, {
    kind: 'finish',
    reason: 'tool-calls',
    replayState: {
      protocol: 'openai/responses',
      reasoningItems: [
        {
          type: 'reasoning',
          id: 'rs_1',
          encrypted_content: 'enc_blob_1',
          summary: [{ type: 'summary_text', text: 'checking' }],
        },
      ],
    },
  });

  const replayed = driver.encodeRequest({
    model: 'gpt-5',
    isReasoning: true,
    reasoningEffort: 'high',
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'read file' }] },
      {
        role: 'assistant',
        text: 'done',
        toolCalls: [{ id: 'call_42', name: 'read', arguments: '{"f":1}' }],
        replayState: { response: finishEvt?.replayState },
      },
      { role: 'tool', toolCallId: 'call_42', parts: [{ type: 'text', text: 'content' }] },
    ],
    tools: [],
  });
  assert.deepEqual((replayed.body.input as unknown[])[1], {
    type: 'reasoning',
    id: 'rs_1',
    encrypted_content: 'enc_blob_1',
    summary: [{ type: 'summary_text', text: 'checking' }],
  });
  assert.deepEqual(events, [
    { kind: 'reasoning-delta', text: 'checking' },
    { kind: 'text-delta', text: 'done' },
    { kind: 'tool-call-delta', slotIndex: 0, id: 'call_42', name: 'read', argumentsDelta: '' },
    { kind: 'tool-call-delta', slotIndex: 0, argumentsDelta: '{"f":1}' },
    {
      kind: 'usage',
      usage: {
        inputTokens: 50,
        outputTokens: 20,
        totalTokens: 100,
        cacheReadTokens: 30,
        reasoningTokens: 5,
      },
    },
    finishEvt!,
  ]);
});

test('OpenAI Responses driver supports responsesReasoningText encoding and plaintext reasoning_text content replay', () => {
  const driver = driverForProtocol('openai/responses');

  const ssePayload = [
    'event: response.reasoning_text.delta\ndata: {"type":"response.reasoning_text.delta","delta":"step by step"}\n\n',
    'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"reasoning","id":"rs_txt_1","summary":[],"content":[{"type":"reasoning_text","text":"step by step"}]}}\n\n',
    'event: response.output_item.done\ndata: {"type":"response.output_item.done","item":{"type":"reasoning","summary":[],"content":[{"type":"reasoning_text","text":"anon thought"}]}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"answer"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"output":[{"type":"reasoning","id":"rs_txt_1","summary":[],"content":[{"type":"reasoning_text","text":"step by step"}]},{"type":"reasoning","summary":[],"content":[{"type":"reasoning_text","text":"anon thought"}]}]}}\n\n',
  ].join('');

  const events = parseSseWithDriver('openai/responses', ssePayload);
  assert.deepEqual(
    events.filter((e) => e.kind === 'reasoning-delta'),
    [{ kind: 'reasoning-delta', text: 'step by step' }],
  );

  const finishEvt = events.find(
    (e): e is Extract<DriverStreamEvent, { kind: 'finish' }> => e.kind === 'finish',
  );
  assert.deepEqual(finishEvt, {
    kind: 'finish',
    reason: 'stop',
    replayState: {
      protocol: 'openai/responses',
      reasoningItems: [
        {
          type: 'reasoning',
          id: 'rs_txt_1',
          summary: [],
          content: [{ type: 'reasoning_text', text: 'step by step' }],
        },
        {
          type: 'reasoning',
          summary: [],
          content: [{ type: 'reasoning_text', text: 'anon thought' }],
        },
      ],
    },
  });

  const replayed = driver.encodeRequest({
    model: 'step-5',
    isReasoning: true,
    reasoningEffort: 'medium',
    responsesReasoningText: true,
    messages: [
      { role: 'user', parts: [{ type: 'text', text: 'question' }] },
      {
        role: 'assistant',
        text: 'answer',
        toolCalls: [],
        replayState: { response: finishEvt?.replayState },
      },
      { role: 'user', parts: [{ type: 'text', text: 'follow up' }] },
    ],
    tools: [],
  });

  // responsesReasoningText omits OpenAI encrypted_content/summary:auto while preserving reasoning replay.
  assert.deepEqual(replayed.body.reasoning, { effort: 'medium' });
  assert.equal(replayed.body.include, undefined);
  assert.deepEqual((replayed.body.input as unknown[])[1], {
    type: 'reasoning',
    id: 'rs_txt_1',
    summary: [],
    content: [{ type: 'reasoning_text', text: 'step by step' }],
  });
  assert.deepEqual((replayed.body.input as unknown[])[2], {
    type: 'reasoning',
    summary: [],
    content: [{ type: 'reasoning_text', text: 'anon thought' }],
  });
});

test('Gemini GenerateContent driver encodes /v1/contents, thinkingConfig, OpenAPI schema, replay thoughtSignature, and parses SSE stream', () => {
  const driver = driverForProtocol('gemini');
  const encoded = driver.encodeRequest({
    model: 'gemini-3-pro',
    isReasoning: true,
    reasoningEffort: 'medium',
    maxOutputTokens: 8192,
    temperature: 0.2,
    stop: ['END'],
    messages: [
      { role: 'system', text: 'System instruction' },
      {
        role: 'user',
        parts: [
          { type: 'text', text: 'Inspect image' },
          { type: 'image', mediaType: 'image/png', base64Data: 'AAAA' },
        ],
      },
      {
        role: 'assistant',
        text: 'Calling tool',
        toolCalls: [{ id: 'call_g1', name: 'read_file', arguments: '{"path":"a.ts"}' }],
        replayState: {
          response: {
            protocol: 'gemini',
            parts: [
              { text: 'plan step', thought: true, thoughtSignature: 'sig_thought_1' },
              {
                functionCall: { id: 'call_g1', name: 'read_file', args: { path: 'a.ts' } },
                thoughtSignature: 'sig_fc_1',
              },
            ],
          },
        },
      },
      {
        role: 'tool',
        toolCallId: 'call_g1',
        parts: [
          { type: 'text', text: 'export const x = 1;' },
          { type: 'image', mediaType: 'image/jpeg', base64Data: 'BBBB' },
        ],
      },
    ],
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', minLength: 1 },
            encoding: { type: ['string', 'null'] },
            mode: { const: 'text' },
          },
          required: ['path'],
        },
      },
      {
        name: 'noop',
        description: 'No args tool',
        parameters: { type: 'object', properties: {} },
      },
    ],
  });

  assert.equal(encoded.path, '/v1/contents');
  assert.deepEqual(encoded.headers, {});
  assert.equal(encoded.body.model, 'gemini-3-pro');
  assert.equal(encoded.body.stream, true);
  assert.deepEqual(encoded.body.systemInstruction, { parts: [{ text: 'System instruction' }] });
  assert.deepEqual(encoded.body.generationConfig, {
    maxOutputTokens: 8192,
    temperature: 0.2,
    stopSequences: ['END'],
    thinkingConfig: { includeThoughts: true, thinkingLevel: 'medium' },
  });

  const contents = encoded.body.contents as Array<{
    role: string;
    parts: Array<Record<string, unknown>>;
  }>;
  assert.equal(contents[1]?.role, 'model');
  assert.equal(contents[1]?.parts[0]?.thought, true);
  assert.equal(contents[1]?.parts[0]?.thoughtSignature, 'sig_thought_1');
  assert.equal(contents[1]?.parts[1]?.thoughtSignature, 'sig_fc_1');

  assert.equal(contents[2]?.role, 'user');
  assert.deepEqual(contents[2]?.parts[0], {
    functionResponse: {
      id: 'call_g1',
      name: 'read_file',
      response: { name: 'read_file', content: 'export const x = 1;' },
      parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'BBBB' } }],
    },
  });

  const decls = (
    encoded.body.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>
  )[0]!.functionDeclarations;
  const params0 = decls[0]?.parameters as Record<string, unknown>;
  const props0 = params0.properties as Record<string, unknown>;
  assert.equal(params0.$schema, undefined);
  assert.equal(params0.additionalProperties, undefined);
  assert.deepEqual(props0.encoding, { type: 'string', nullable: true });
  assert.deepEqual(props0.mode, { enum: ['text'] });
  assert.equal(decls[1]?.parameters, undefined);

  const encoded25 = driver.encodeRequest({
    model: 'gemini-2.5-pro',
    isReasoning: true,
    reasoningEffort: 'max',
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  });
  assert.deepEqual((encoded25.body.generationConfig as Record<string, unknown>).thinkingConfig, {
    includeThoughts: true,
    thinkingBudget: 24576,
  });

  const ssePayload = [
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"thinking...","thought":true,"thoughtSignature":"sig_a"}]}}]}\n\n',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Answer"}]}}]}\n\n',
    'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"id":"fc_g1","name":"bash","args":{"cmd":"ls"}},"thoughtSignature":"sig_b"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":120,"cachedContentTokenCount":30,"candidatesTokenCount":25,"thoughtsTokenCount":15,"totalTokenCount":160}}\n\n',
  ].join('');

  const events = parseSseWithDriver('gemini', ssePayload);
  assert.deepEqual(events[0], { kind: 'reasoning-delta', text: 'thinking...' });
  assert.deepEqual(events[1], { kind: 'text-delta', text: 'Answer' });
  assert.deepEqual(events[2], {
    kind: 'usage',
    usage: {
      inputTokens: 90,
      outputTokens: 40,
      totalTokens: 160,
      cacheReadTokens: 30,
      reasoningTokens: 15,
    },
  });
  assert.deepEqual(events[3], {
    kind: 'tool-call-delta',
    slotIndex: 0,
    id: 'fc_g1',
    name: 'bash',
    argumentsDelta: '{"cmd":"ls"}',
  });
  assert.deepEqual(
    events.map((e) => e.kind),
    ['reasoning-delta', 'text-delta', 'usage', 'tool-call-delta', 'usage', 'finish'],
  );
  assert.deepEqual(events[4], events[2]);
  const finishEvt = events[5] as Extract<DriverStreamEvent, { kind: 'finish' }>;
  assert.equal(finishEvt.reason, 'tool-calls');
  assert.deepEqual(finishEvt.replayState, {
    protocol: 'gemini',
    parts: [
      { text: 'thinking...', thought: true, thoughtSignature: 'sig_a' },
      { text: 'Answer' },
      {
        functionCall: { id: 'fc_g1', name: 'bash', args: { cmd: 'ls' } },
        thoughtSignature: 'sig_b',
      },
    ],
  });
});

test('drivers ignore invalid JSON frames, preserve protocol defaults and tolerate non-object tool arguments', () => {
  const protocols: readonly ApiProtocol[] = [
    'anthropic/messages',
    'openai/responses',
    'openai/chat-completions',
    'gemini',
  ];
  for (const protocol of protocols) {
    const driver = driverForProtocol(protocol);
    const parser = driver.createStreamParser();
    for (const data of ['not-json', 'null', '[]', '"text"']) {
      assert.deepEqual(parser.push({ data }), []);
    }
    assert.deepEqual(parser.finish(), []);
    assert.deepEqual(parser.finish(), []);
    const { body } = driver.encodeRequest({
      model: 'fixture',
      isReasoning: false,
      tools: [],
      modelParams: { model: 'override', stream: false, reasoning_effort: 'medium', custom: 1 },
      messages: [
        {
          role: 'assistant',
          text: '',
          toolCalls: [{ name: 'example', id: 'one', arguments: '[]' }],
          replayState: { protocol: 'unrelated', parts: [{ text: 'ignored' }] },
        },
      ],
    });
    assert.equal(body.model, 'fixture');
    assert.equal(body.custom, 1);
    assert.equal(body.stream, true);
    const stripEffort = protocol === 'openai/responses' || protocol === 'anthropic/messages';
    assert.equal(body.reasoning_effort, stripEffort ? undefined : 'medium');
    if (protocol === 'anthropic/messages') {
      const msgs = body.messages as Array<{ content: Array<{ input: unknown }> }>;
      assert.deepEqual(msgs[0]?.content[0]?.input, {});
    }
    if (protocol === 'gemini') {
      const contents = body.contents as Array<{
        parts: Array<{ functionCall: { args: unknown } }>;
      }>;
      assert.deepEqual(contents[0]?.parts[0]?.functionCall.args, {});
    }
  }
});

test('both OpenAI usages clamp cached tokens, round counts and infer missing totals', () => {
  const chat = {
    usage: {
      prompt_tokens: 3.6,
      completion_tokens: 2.4,
      prompt_tokens_details: { cached_tokens: 10 },
    },
  };
  const responses = {
    type: 'response.completed',
    response: {
      usage: {
        input_tokens: 3.6,
        output_tokens: 2.4,
        input_tokens_details: { cached_tokens: 10 },
      },
    },
  };
  const usage: DriverStreamEvent = {
    kind: 'usage',
    usage: { inputTokens: 0, outputTokens: 2, totalTokens: 6, cacheReadTokens: 4 },
  };
  assert.deepEqual(parseSseWithDriver('openai/chat-completions', `data: ${JSON.stringify(chat)}`), [
    usage,
  ]);
  assert.deepEqual(parseSseWithDriver('openai/responses', `data: ${JSON.stringify(responses)}`), [
    usage,
    { kind: 'finish', reason: 'stop' },
  ]);
});

test('Responses routes interleaved tool arguments by item ID first, then output index', () => {
  const parser = driverForProtocol('openai/responses').createStreamParser();
  const push = (event: string, frame: unknown) =>
    parser.push({ event, data: JSON.stringify(frame) });
  for (const [slot, index] of [4, 7].entries()) {
    assert.deepEqual(
      push('response.output_item.added', {
        output_index: index,
        item: { type: 'function_call', id: `item-${slot}`, name: 'test' },
      }),
      [
        {
          kind: 'tool-call-delta',
          slotIndex: slot,
          id: `item-${slot}`,
          name: 'test',
          argumentsDelta: '',
        },
      ],
    );
  }
  const delta = 'response.function_call_arguments.delta';
  assert.deepEqual(push(delta, { item_id: 'item-1', output_index: 4, delta: 'b' }), [
    { kind: 'tool-call-delta', slotIndex: 1, argumentsDelta: 'b' },
  ]);
  assert.deepEqual(push(delta, { output_index: 4, delta: 'a' }), [
    { kind: 'tool-call-delta', slotIndex: 0, argumentsDelta: 'a' },
  ]);
  assert.deepEqual(push(delta, { output_index: 1, delta: '?' }), []);
});

test('tool result images stay native except for Chat where they follow the full tool group', () => {
  const image = { type: 'image' as const, mediaType: 'image/png', base64Data: 'AAAA' };
  const text = (value: string) => ({ type: 'text' as const, text: value });
  const encode = (protocol: ApiProtocol) =>
    driverForProtocol(protocol).encodeRequest({
      model: 'fixture',
      isReasoning: false,
      tools: [],
      messages: [
        { role: 'tool', toolCallId: 'a', parts: [text(''), image, text('x')] },
        { role: 'tool', toolCallId: 'b', parts: [text('y'), text('z')] },
      ],
    }).body;
  const chat = encode('openai/chat-completions').messages as Array<Record<string, unknown>>;
  assert.deepEqual(
    chat.map((m) => m.role),
    ['tool', 'tool', 'user'],
  );
  assert.equal(chat[0]?.content, 'x');
  assert.equal(chat[1]?.content, 'yz');
  assert.equal(
    (chat[2]?.content as Array<{ image_url?: { url: string } }> | undefined)?.[1]?.image_url?.url,
    'data:image/png;base64,AAAA',
  );
  const responses = encode('openai/responses').input as Array<{ output: unknown }>;
  assert.deepEqual((responses[0]?.output as unknown[] | undefined)?.[0], {
    type: 'input_image',
    image_url: 'data:image/png;base64,AAAA',
  });
  assert.equal(responses[1]?.output, 'yz');
  const blocks = (
    encode('anthropic/messages').messages as Array<{ content: Array<{ content: unknown }> }>
  )[0]!.content;
  assert.deepEqual(blocks[0]?.content, [
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    text('x'),
  ]);
  assert.equal(blocks[1]?.content, 'yz');
});
