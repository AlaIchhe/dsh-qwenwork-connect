import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SseParser,
  driverForProtocol,
} from '../dist/core/index.js';

function parseSseWithDriver(protocol, rawSse) {
  const driver = driverForProtocol(protocol);
  const sse = new SseParser();
  const parser = driver.createStreamParser();
  const out = [];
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

  assert.equal(encoded.path, '/v1/messages');
  assert.equal(encoded.headers['anthropic-version'], '2023-06-01');
  assert.deepEqual(encoded.body.thinking, { type: 'adaptive' });
  assert.deepEqual(encoded.body.output_config, { effort: 'high' });
  assert.deepEqual(encoded.body.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(encoded.body.tools[0].cache_control, { type: 'ephemeral' });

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
  assert.deepEqual(events[2], { kind: 'tool-call-delta', slotIndex: 0, id: 'toolu_9', name: 'bash', argumentsDelta: '' });
  assert.deepEqual(events[3], { kind: 'tool-call-delta', slotIndex: 0, argumentsDelta: '{"cmd":"ls"}' });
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
  assert.deepEqual(events[5], { kind: 'finish', reason: 'tool-calls' });
});

test('OpenAI Chat driver merges model_params safely and normalizes disjoint cached usage', () => {
  const driver = driverForProtocol('openai/chat-completions');
  const encoded = driver.encodeRequest({
    model: 'glm-5.4',
    isReasoning: true,
    reasoningEffort: 'xhigh',
    maxOutputTokens: 8192,
    modelParams: {
      model: 'evil-override',
      thinking: { type: 'enabled', clear_thinking: false },
      reasoning_effort: 'high',
    },
    messages: [{ role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
    tools: [],
  });

  assert.equal(encoded.path, '/v1/chat/completions');
  assert.equal(encoded.body.model, 'glm-5.4');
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
  assert.deepEqual(encoded.body.reasoning, { effort: 'high', summary: 'auto' });

  const ssePayload = [
    'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","delta":"checking"}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"done"}\n\n',
    'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"type":"function_call","id":"item_1","call_id":"call_42","name":"read"}}\n\n',
    'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","output_index":1,"item_id":"item_1","delta":"{\\"f\\":1}"}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":80,"output_tokens":20,"total_tokens":100,"input_tokens_details":{"cached_tokens":30},"output_tokens_details":{"reasoning_tokens":5}}}}\n\n',
  ].join('');

  const events = parseSseWithDriver('openai/responses', ssePayload);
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
    { kind: 'finish', reason: 'tool-calls' },
  ]);
});
