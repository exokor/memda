'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const mlx = require('../llm/mlx');

test('resolveModelSpec maps Gemma E4B QAT aliases to the MLX base repo', () => {
  assert.equal(mlx.resolveModel('gemma4:e4b-it-qat'), 'mlx-community/gemma-4-E4B-it-qat-4bit');
  const spec = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v1');
  assert.equal(spec.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(spec.adapterPath, mlx.GEMMA_E4B_TOOLUSE_ADAPTER_PATH);
  assert.match(spec.adapterPath, /gemma4-e4b-it-qat-tooluse-v1\/adapter$/);
  const v2 = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v2');
  assert.equal(v2.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(v2.adapterPath, mlx.GEMMA_E4B_TOOLUSE_V2_ADAPTER_PATH);
  assert.match(v2.adapterPath, /gemma4-e4b-it-qat-tooluse-v2\/adapter$/);
  const v3 = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v3');
  assert.equal(v3.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(v3.adapterPath, mlx.GEMMA_E4B_TOOLUSE_V3_ADAPTER_PATH);
  assert.match(v3.adapterPath, /gemma4-e4b-it-qat-tooluse-v3\/adapter$/);
  const v4 = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v4');
  assert.equal(v4.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(v4.adapterPath, mlx.GEMMA_E4B_TOOLUSE_V4_ADAPTER_PATH);
  assert.match(v4.adapterPath, /gemma4-e4b-it-qat-tooluse-v4\/adapter$/);
  const v5 = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v5');
  assert.equal(v5.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(v5.adapterPath, mlx.GEMMA_E4B_TOOLUSE_V5_ADAPTER_PATH);
  assert.match(v5.adapterPath, /gemma4-e4b-it-qat-tooluse-v5\/adapter$/);
  const v6 = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v6');
  assert.equal(v6.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(v6.adapterPath, mlx.GEMMA_E4B_TOOLUSE_V6_ADAPTER_PATH);
  assert.match(v6.adapterPath, /gemma4-e4b-it-qat-tooluse-v6\/adapter$/);
});

test('resolveModelSpec allows explicit adapter overrides for A/B candidates', () => {
  const spec = mlx.resolveModelSpec('gemma4:e4b-it-qat-tooluse-v1', {
    adapterPath: '/tmp/custom-adapter',
  });
  assert.equal(spec.repo, 'mlx-community/gemma-4-E4B-it-qat-4bit');
  assert.equal(spec.adapterPath, '/tmp/custom-adapter');
});

test('buildInferenceExecOptions propagates timeout and abort signal to MLX child process', () => {
  const ac = new AbortController();
  // llm/mlx.js:168 resolves the value synchronously; nothing is spawned and no timer is armed.
  const opts = mlx.buildInferenceExecOptions({ inferenceTimeoutMs: 1234 }, ac.signal); /* timing-keep: pure resolver argument, no timer runs */

  assert.equal(opts.timeout, 1234);
  assert.equal(opts.killSignal, 'SIGTERM');
  assert.equal(opts.signal, ac.signal);
  assert.equal(opts.env.TOKENIZERS_PARALLELISM, 'false');
});

test('resolveInferenceTimeoutMs falls back for invalid values', () => {
  assert.equal(mlx.resolveInferenceTimeoutMs({ inferenceTimeoutMs: 0 }), 300000);
  assert.equal(mlx.resolveInferenceTimeoutMs({ inferenceTimeoutMs: 'not-a-number' }), 300000);
});

test('buildToolContext supports OpenAI and Anthropic style tool definitions', () => {
  const prompt = mlx.buildToolContext([
    {
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      },
    },
    {
      name: 'edit_file',
      description: 'Edit a file',
      input_schema: {
        type: 'object',
        properties: { path: { type: 'string' }, old_string: { type: 'string' } },
      },
    },
  ]);
  assert.match(prompt, /read_file/);
  assert.match(prompt, /edit_file/);
  assert.match(prompt, /"path"/);
  assert.match(prompt, /"required":\["path"\]/);
});

test('prepareMessagesForMlxProvider preserves prior tool calls and tool results', () => {
  const messages = mlx.prepareMessagesForMlxProvider({
    messages: [
      { role: 'system', content: 'Use tools.' },
      { role: 'user', content: 'Inspect server.js' },
      {
        role: 'assistant',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ file_path: 'server.js', limit: 80 }),
          },
        }],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'const app = express();' },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    }],
    compactDuplicates: false,
  });

  assert.equal(messages[0].role, 'system');
  assert.match(messages[0].content, /Use tools\./);
  assert.match(messages[0].content, /respond with a JSON block/);
  assert.equal(messages[2].role, 'assistant');
  assert.match(messages[2].content, /```json/);
  assert.match(messages[2].content, /"tool":"read_file"/);
  assert.match(messages[2].content, /"file_path":"server\.js"/);
  assert.equal(messages[3].role, 'user');
  assert.equal(messages[3].content, '[Tool result for call_1]: const app = express();');
});

test('prepareMessagesForMlxProvider can render bare JSON tool calls', () => {
  const messages = mlx.prepareMessagesForMlxProvider({
    messages: [
      { role: 'system', content: 'Use tools.' },
      { role: 'user', content: 'Inspect server.js' },
      {
        role: 'assistant',
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: {
            name: 'read_file',
            arguments: JSON.stringify({ file_path: 'server.js' }),
          },
        }],
      },
    ],
    tools: [{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file',
        parameters: {
          type: 'object',
          properties: { file_path: { type: 'string' } },
          required: ['file_path'],
        },
      },
    }],
    compactDuplicates: false,
    toolCallFormat: 'bare-json',
  });

  assert.match(messages[0].content, /exactly one JSON object/);
  assert.doesNotMatch(messages[0].content, /```json/);
  assert.equal(messages[2].content, '{"tool":"read_file","input":{"file_path":"server.js"}}');
});

test('compactDuplicateToolResults keeps the latest large duplicate result', () => {
  const largeRead = '1: const http = require("http");\n' + 'x'.repeat(1300);
  const messages = [
    { role: 'user', content: 'Add /health' },
    { role: 'user', content: `[Tool result for call_read_1]: ${largeRead}` },
    { role: 'user', content: `[Tool result for call_read_2]: ${largeRead}` },
    { role: 'user', content: '[Tool result for call_list]: package.json\nserver.js' },
  ];
  const compacted = mlx.compactDuplicateToolResults(messages);
  assert.match(compacted[1].content, /Duplicate large tool result omitted/);
  assert.equal(compacted[2].content, `[Tool result for call_read_2]: ${largeRead}`);
  assert.equal(compacted[3].content, messages[3].content);
});

test('parseToolCallText accepts fenced and raw JSON tool calls', () => {
  assert.deepEqual(
    mlx.parseToolCallText('```json\n{"tool":"read_file","input":{"path":"package.json"}}\n```'),
    { name: 'read_file', input: { file_path: 'package.json' } }
  );
  assert.deepEqual(
    mlx.parseToolCallText('I will inspect it first.\n{"tool":"run_shell","input":{"command":"npm test"}}'),
    { name: 'run_shell', input: { command: 'npm test' } }
  );
});

test('parseToolCallText accepts OpenAI-style function payloads', () => {
  assert.deepEqual(
    mlx.parseToolCallText('{"function":{"name":"read_file","arguments":"{\\"path\\":\\"server.js\\"}"}}'),
    { name: 'read_file', input: { file_path: 'server.js' } }
  );
});

test('parseToolCallText recovers malformed bare JSON tool envelopes', () => {
  assert.deepEqual(
    mlx.parseToolCallText(`{"tool":"write_file","input":{"file_path":"routes/index.js","content":"const express = require('express');\\n// truncated`),
    { name: 'write_file', input: { file_path: 'routes/index.js' } }
  );
  assert.deepEqual(
    mlx.parseToolCallText('{"tool":"apply_patch","input":{"patch_text":"*** Begin Patch\\n*** Update File: server.js\\n@@\\n- old'),
    { name: 'apply_patch', input: {} }
  );
});

test('parseToolCallText accepts Gemma native tool-call tokens', () => {
  assert.deepEqual(
    mlx.parseToolCallText('<|tool_call>call:read_file{"path":"package.json"}<tool_call|>'),
    { name: 'read_file', input: { file_path: 'package.json' } }
  );
  assert.deepEqual(
    mlx.parseToolCallText('<|tool_call>call:ls_directory{"path":"."}<tool_call|>'),
    { name: 'list_directory', input: { directory: '.' } }
  );
});

test('parseToolCallText recovers malformed Gemma native tool-call tokens', () => {
  assert.deepEqual(
    mlx.parseToolCallText('<|tool_call>call:{"tool":"run_shell","{"command":"ls -F","cwd":"/home/user/bench-sandbox/bench-abc123"}}<tool_call|>'),
    { name: 'run_shell', input: { command: 'ls -F' } }
  );
  assert.deepEqual(
    mlx.parseToolCallText('<|tool_call>call:{"tool":"read_file","{"{"{"file_path":"/home/user/bench-sandbox/bench-abc123/package.json","limit":1000}}"}<tool_call|>'),
    { name: 'read_file', input: { file_path: 'package.json', limit: 1000 } }
  );
});
