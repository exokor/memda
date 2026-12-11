'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
  extractAllowedTextToolCalls,
  extractTextToolCalls,
  normalizeParsedTextToolCall,
  parseDsmlToolCallBlocks,
  recoverAllowedTextToolCalls,
} = require('../../llm/text-tool-calls');

test('parseDsmlToolCallBlocks extracts DeepSeek DSML tool calls and strips the block', () => {
  const result = parseDsmlToolCallBlocks(`Before

<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">/tmp/project</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="recursive" string="true">true</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`);

  assert.equal(result.content, 'Before');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'search_files');
  assert.deepEqual(result.toolCalls[0].input, {
    path: '/tmp/project',
    pattern: '**/*',
    recursive: 'true',
  });
});

test('parseDsmlToolCallBlocks accepts canonical single-pipe DeepSeek V4 DSML tags', () => {
  const result = parseDsmlToolCallBlocks(`Before

<｜DSML｜tool_calls>
<｜DSML｜invoke name="run_shell">
<｜DSML｜parameter name="command" string="true">echo true</｜DSML｜parameter>
<｜DSML｜parameter name="dry_run" string="false">true</｜DSML｜parameter>
<｜DSML｜parameter name="limit" string="false">3</｜DSML｜parameter>
</｜DSML｜invoke>
</｜DSML｜tool_calls>`);

  assert.equal(result.content, 'Before');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'run_shell');
  assert.deepEqual(result.toolCalls[0].input, {
    command: 'echo true',
    dry_run: true,
    limit: 3,
  });
});

test('parseDsmlToolCallBlocks accepts spaced ASCII DSML tags', () => {
  const result = parseDsmlToolCallBlocks(`Before

< | | DSML | | tool_calls>
< | | DSML | | invoke name="run_shell">
< | | DSML | | parameter name="command" string="true">python3 << 'PYEOF'
# Inventory all photos
print("ok")
PYEOF</ | | DSML | | parameter>
< | | DSML | | parameter name="literal" string="true">true</ | | DSML | | parameter>
< | | DSML | | parameter name="cwd" string="true">/tmp/project</ | | DSML | | parameter>
</ | | DSML | | invoke>
</ | | DSML | | tool_calls>`);

  assert.equal(result.content, 'Before');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].name, 'run_shell');
  assert.deepEqual(result.toolCalls[0].input, {
    command: 'python3 << \'PYEOF\'\n# Inventory all photos\nprint("ok")\nPYEOF',
    literal: 'true',
    cwd: '/tmp/project',
  });
});

test('normalizeParsedTextToolCall maps glob-like search_files calls to glob', () => {
  const call = normalizeParsedTextToolCall({
    id: 'call_1',
    name: 'search_files',
    input: { path: '/tmp/project', pattern: '**/*.js', recursive: true },
  });

  assert.equal(call.name, 'glob');
  assert.deepEqual(call.input, {
    directory: '/tmp/project',
    pattern: '**/*.js',
  });
});

test('extractTextToolCalls leaves native structured calls alone when no text calls are present', () => {
  const response = {
    content: 'Plain response',
    toolCalls: [{ id: 'native', name: 'think', input: {} }],
  };

  assert.equal(extractTextToolCalls(response), response);
});

test('extractTextToolCalls merges DSML calls with native structured calls', () => {
  const response = {
    content: `Before
<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">/tmp/project</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
    toolCalls: [{ id: 'native', name: 'think', input: {} }],
    stopReason: 'end_turn',
  };

  const result = extractTextToolCalls(response);

  assert.equal(result.content, 'Before');
  assert.equal(result.stopReason, 'tool_use');
  assert.equal(result.textToolCallFormat, 'dsml');
  assert.deepEqual(result.toolCalls.map((call) => call.name), ['think', 'glob']);
  assert.deepEqual(result.toolCalls[1].input, {
    directory: '/tmp/project',
    pattern: '**/*',
  });
  assert.deepEqual(result.recoveredTextToolCalls.map((call) => call.name), ['glob']);
});

test('recoverAllowedTextToolCalls keeps only allowed recovered text calls', () => {
  const response = {
    content: `Before
<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">/tmp/project</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*.js</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
    stopReason: 'end_turn',
  };

  const result = recoverAllowedTextToolCalls(response, [{ name: 'glob' }]);

  assert.equal(result.content, 'Before');
  assert.equal(result.stopReason, 'tool_use');
  assert.deepEqual(result.toolCalls.map((call) => call.name), ['glob']);
  assert.deepEqual(result.recoveredTextToolCalls.map((call) => call.name), ['glob']);
  assert.deepEqual(result.droppedTextToolCalls, []);
});

test('recoverAllowedTextToolCalls strips disallowed recovered text calls without dropping native calls', () => {
  const response = {
    content: `Before
<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">/tmp/project</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*.js</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
    toolCalls: [{ id: 'native', name: 'think', input: {} }],
    stopReason: 'end_turn',
  };

  const result = recoverAllowedTextToolCalls(response, [{ name: 'think' }]);

  assert.equal(result.content, 'Before');
  assert.equal(result.stopReason, 'tool_use');
  assert.deepEqual(result.toolCalls.map((call) => call.name), ['think']);
  assert.deepEqual(result.recoveredTextToolCalls, []);
  assert.deepEqual(result.droppedTextToolCalls.map((call) => call.name), ['glob']);
});

test('recoverAllowedTextToolCalls restores end_turn when only disallowed text calls were present', () => {
  const response = {
    content: `<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="search_files">
<｜｜DSML｜｜parameter name="path" string="true">/tmp/project</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="pattern" string="true">**/*.js</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
    stopReason: 'end_turn',
  };

  const result = recoverAllowedTextToolCalls(response, [{ name: 'read_file' }]);

  assert.equal(Boolean(result.content), false);
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(result.recoveredTextToolCalls, []);
  assert.deepEqual(result.droppedTextToolCalls.map((call) => call.name), ['glob']);
});

test('extractAllowedTextToolCalls aliases allowed recovery behavior', () => {
  const response = {
    content: `Before
<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="run_shell">
<｜｜DSML｜｜parameter name="command" string="true">echo unsafe</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
    toolCalls: [],
    stopReason: 'end_turn',
  };

  const result = extractAllowedTextToolCalls(response, [{ name: 'read_file' }]);

  assert.equal(result.content, 'Before');
  assert.equal(result.stopReason, 'end_turn');
  assert.deepEqual(result.toolCalls, []);
  assert.deepEqual(result.recoveredTextToolCalls, []);
  assert.deepEqual(result.droppedTextToolCalls.map((call) => call.name), ['run_shell']);
});
