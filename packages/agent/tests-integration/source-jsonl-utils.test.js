'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { extractBlocksText, readJsonlFile, jsonlMaxLineChars } = require('../sources/jsonl-utils');

test('block text extraction never turns tool, result, reasoning, or unknown parts into searchable text', () => {
  assert.equal(extractBlocksText([
    { type: 'text', text: 'Visible response' },
    { type: 'thinking', thinking: 'REASONING_CANARY' },
    { type: 'text', text: 'THOUGHT_CANARY', thought: true },
    { type: 'tool_use', name: 'TOOL_NAME_CANARY', input: { command: 'TOOL_INPUT_CANARY' } },
    { type: 'tool_result', content: 'TOOL_RESULT_CANARY' },
    { type: 'unknown_future_part', text: 'UNKNOWN_CANARY' },
  ]), 'Visible response');
});

test('source JSONL reader does not materialize the whole file with readFileSync', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-jsonl-'));
  const filePath = path.join(tmpDir, 'conversation.jsonl');
  fs.writeFileSync(filePath, [
    JSON.stringify({ type: 'message', text: 'hello' }),
    JSON.stringify({ type: 'message', text: 'world' }),
    '',
  ].join('\n'));

  const original = fs.readFileSync;
  fs.readFileSync = function patchedReadFileSync(file, ...args) {
    if (path.resolve(String(file)) === path.resolve(filePath)) {
      throw new Error('readFileSync should not be used for source JSONL ingestion');
    }
    return original.call(this, file, ...args);
  };
  try {
    const result = readJsonlFile(filePath, { maxLineChars: 1024, chunkBytes: 8 });
    assert.equal(result.diagnostics.length, 0);
    assert.equal(result.events.length, 2);
    assert.equal(result.events[0].line, 1);
    assert.equal(result.events[1].event.text, 'world');
  } finally {
    fs.readFileSync = original;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('source JSONL reader skips oversized records and continues with later lines', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memda-source-jsonl-'));
  const filePath = path.join(tmpDir, 'oversize.jsonl');
  fs.writeFileSync(filePath, [
    JSON.stringify({ ok: 1 }),
    JSON.stringify({ big: 'x'.repeat(128) }),
    JSON.stringify({ ok: 2 }),
  ].join('\n'));

  try {
    const result = readJsonlFile(filePath, { maxLineChars: 64, chunkBytes: 16 });
    assert.equal(result.events.length, 2);
    assert.deepEqual(result.events.map((entry) => entry.event.ok), [1, 2]);
    assert.ok(result.diagnostics.some((diag) => diag.code === 'jsonl_line_too_large'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('source JSONL max line setting is bounded', () => {
  assert.equal(jsonlMaxLineChars({ MEMDA_SOURCE_JSONL_MAX_LINE_CHARS: '1024' }), 4096);
  assert.equal(jsonlMaxLineChars({ MEMDA_SOURCE_JSONL_MAX_LINE_CHARS: '8192' }), 8192);
});
