'use strict';
// Codex exec-tool output unwrap.
//
// Codex's exec tool returns function_call_output as a plain-text envelope:
//   Chunk ID: <hex>
//   Wall time: <n> seconds
//   Process exited with code <n>        (or "Process running with session ID <n>")
//   Original token count: <n>
//   Output:
//   <actual output...>
// Codex's own TUI strips that wrapper and shows just the output. CTM's rollout-history compose was
// passing the whole wrapper through to toolResultMessage, so the synthesized history rendered the raw
// `Chunk ID/Wall time/Process exited/Original token count/Output:` noise — which then reverted the good
// live frame on every boundary serialize. unwrapCodexChunkedToolOutput strips the wrapper to the payload.

const test = require('node:test');
const assert = require('node:assert');
const sh = require('../lib/session-history.js');

const unwrap = sh.unwrapCodexChunkedToolOutput;

test('unwrap: single chunk -> payload only, captures exit code', () => {
  const raw = 'Chunk ID: 5870f6\nWall time: 1.0007 seconds\nProcess exited with code 0\nOriginal token count: 42\nOutput:\nM server.js\nM codex.js';
  const r = unwrap(raw);
  assert.ok(r, 'should recognize the wrapper');
  assert.strictEqual(r.output, 'M server.js\nM codex.js');
  assert.strictEqual(r.exitCode, 0);
  assert.ok(!/Chunk ID|Wall time|Original token count|^Output:/m.test(r.output), 'no wrapper noise remains');
});

test('unwrap: non-zero exit code captured', () => {
  const raw = 'Chunk ID: abc\nWall time: 0.3 seconds\nProcess exited with code 2\nOriginal token count: 10\nOutput:\ncurl: (6) Could not resolve host';
  const r = unwrap(raw);
  assert.strictEqual(r.output, 'curl: (6) Could not resolve host');
  assert.strictEqual(r.exitCode, 2);
});

test('unwrap: "Process running with session ID" (no exit) -> stripped, exitCode undefined', () => {
  const raw = 'Chunk ID: 85882\nWall time: 1.0 seconds\nProcess running with session ID 85882\nOriginal token count: 42\nOutput:\nstreaming output line';
  const r = unwrap(raw);
  assert.strictEqual(r.output, 'streaming output line');
  assert.strictEqual(r.exitCode, undefined);
});

test('unwrap: multiple chunks -> payloads concatenated, all headers stripped', () => {
  const raw = [
    'Chunk ID: aaa', 'Wall time: 0.1 seconds', 'Process exited with code 0', 'Original token count: 1', 'Output:', 'first chunk line',
    'Chunk ID: bbb', 'Wall time: 0.2 seconds', 'Process exited with code 0', 'Original token count: 2', 'Output:', 'second chunk line',
  ].join('\n');
  const r = unwrap(raw);
  assert.ok(!/Chunk ID|Wall time|Original token count/.test(r.output), 'no headers in joined payload');
  assert.match(r.output, /first chunk line/);
  assert.match(r.output, /second chunk line/);
});

test('unwrap: "Exit code:" variant (custom_tool_call_output, CRLF) -> payload + exit code', () => {
  const raw = 'Exit code: 0\r\nWall time: 0.1 seconds\r\nOutput:\r\nSuccess. Updated the following files:\r\nM packages/agent/lib/worker-thread-pool.js\r\n';
  const r = unwrap(raw);
  assert.ok(r, 'should recognize the Exit code variant');
  assert.strictEqual(r.exitCode, 0);
  assert.ok(!/Exit code:|Wall time:|^Output:/m.test(r.output), 'no wrapper noise remains');
  assert.match(r.output, /Success\. Updated the following files:/);
  assert.match(r.output, /M packages\/agent\/lib\/worker-thread-pool\.js/);
});

test('unwrap: plain (non-wrapper) text -> null (do not touch normal tool output)', () => {
  assert.strictEqual(unwrap('just some normal command output\nline 2'), null);
  assert.strictEqual(unwrap('{"output":"json envelope"}'), null);
  // first line looks like a header but second line is real content -> NOT an envelope (no false positive)
  assert.strictEqual(unwrap('Exit code: 0 was returned by the tool\nthis is real prose output'), null);
  assert.strictEqual(unwrap(''), null);
  assert.strictEqual(unwrap(null), null);
});

test('end-to-end: function_call_output entry -> tool_result message with unwrapped text', () => {
  const entry = {
    timestamp: '2026-06-16T23:21:17.000Z',
    type: 'response_item',
    payload: {
      type: 'function_call_output',
      call_id: 'call_1',
      output: 'Chunk ID: 2b4c21\nWall time: 0.0000 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\n## telemetry',
    },
  };
  const msg = sh.codexStructuredMessageFromEntry(entry);
  assert.ok(msg, 'should parse');
  assert.strictEqual(msg.metadata && msg.metadata.kind, 'tool_result');
  assert.ok(!/Chunk ID|Wall time|Original token count/.test(msg.text), 'wrapper noise stripped from message text');
  assert.match(msg.text, /## telemetry/);
  assert.strictEqual(msg.metadata.exitCode, 0);
});
