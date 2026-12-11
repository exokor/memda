// Codex rollout structured capture (lib/session-history.js
// codexStructuredMessageFromEntry + appendCodexEntryMessage wiring).
//
// Before this, the conversation parser kept ONLY user/assistant text from
// rollouts — reasoning, function/shell calls + outputs, apply_patch, web
// search, and compaction markers were silently dropped. These tests pin the
// new structured emission AND that the kill switch restores the legacy
// user/assistant-only output byte-identically.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const {
  parseCodexJsonlIntoMessages,
  codexStructuredMessageFromEntry,
} = require('../lib/session-history');

const line = (obj) => JSON.stringify(obj);
const PATCH = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-old\n+new\n*** End Patch';

function rollout(extraLines) {
  return [
    line({ timestamp: '2026-06-09T10:00:00Z', type: 'session_meta', payload: { id: 'thread-1', cwd: '/x', originator: 'codex-tui' } }),
    line({ timestamp: '2026-06-09T10:00:01Z', type: 'event_msg', payload: { type: 'user_message', message: 'fix the bug' } }),
    ...extraLines,
    line({ timestamp: '2026-06-09T10:05:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done.' }] } }),
  ].join('\n');
}

test('reasoning items become collapsed reasoning messages (summary preferred)', () => {
  const msgs = [];
  parseCodexJsonlIntoMessages(rollout([
    line({ timestamp: '2026-06-09T10:00:02Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Considering the parser' }], content: [] } }),
  ]), msgs);
  const reasoning = msgs.find(m => m.metadata?.kind === 'reasoning');
  assert.ok(reasoning, 'reasoning message emitted');
  assert.equal(reasoning.role, 'system');
  assert.equal(reasoning.text, '[Reasoning]\nConsidering the parser');
  assert.equal(reasoning.metadata.provider, 'codex');
});

test('encrypted-only reasoning becomes an opaque marker', () => {
  const m = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'reasoning', summary: [], content: [], encrypted_content: 'AAAA' },
  });
  assert.equal(m.text, '[Reasoning (encrypted)]');
  assert.equal(m.metadata.encrypted, true);
});

test('function_call shell + output envelope become shell + tool_result pair via call_id', () => {
  const msgs = [];
  parseCodexJsonlIntoMessages(rollout([
    line({ timestamp: '2026-06-09T10:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: JSON.stringify({ command: ['git', 'status'] }) } }),
    line({ timestamp: '2026-06-09T10:00:04Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ output: 'clean tree', metadata: { exit_code: 0, duration_seconds: 1.5 } }) } }),
  ]), msgs);
  const shell = msgs.find(m => m.metadata?.kind === 'shell');
  const result = msgs.find(m => m.metadata?.kind === 'tool_result');
  assert.equal(shell.text, '[Shell] git status');
  assert.equal(shell.metadata.callId, 'call_1');
  assert.equal(result.metadata.callId, 'call_1');
  assert.equal(result.metadata.exitCode, 0);
  assert.equal(result.metadata.durationMs, 1500);
  assert.match(result.text, /clean tree/);
});

test('non-shell function_call becomes a tool_call with capped argsPreview', () => {
  const m = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'function_call', name: 'fetch_url', call_id: 'call_2', arguments: '{"url":"https://example.com"}' },
  });
  assert.equal(m.metadata.kind, 'tool_call');
  assert.equal(m.text, '[Tool: fetch_url]');
  assert.match(m.metadata.argsPreview, /example\.com/);
});

test('apply_patch is detected in all 3 rollout forms', () => {
  // Form 1: function_call name=apply_patch, JSON-string arguments
  const f1 = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'function_call', name: 'apply_patch', call_id: 'c1', arguments: JSON.stringify({ input: PATCH }) },
  });
  assert.equal(f1.metadata.kind, 'patch');
  assert.deepEqual(f1.metadata.files, ['src/a.js']);

  // Form 2: custom_tool_call with raw patch input
  const f2 = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'c2', input: PATCH },
  });
  assert.equal(f2.metadata.kind, 'patch');

  // Form 3: local_shell_call argv ["apply_patch", patch]
  const f3 = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'local_shell_call', call_id: 'c3', action: { type: 'exec', command: ['apply_patch', PATCH] } },
  });
  assert.equal(f3.metadata.kind, 'patch');
  assert.match(f3.text, /\[Patch\] src\/a\.js/);
});

test('local_shell_call without a patch becomes shell; custom_tool_call becomes tool_call', () => {
  const shell = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'local_shell_call', call_id: 'c4', action: { type: 'exec', command: ['ls', '-la'] } },
  });
  assert.equal(shell.metadata.kind, 'shell');
  assert.equal(shell.metadata.command, 'ls -la');

  const custom = codexStructuredMessageFromEntry({
    timestamp: 't', type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'my_tool', call_id: 'c5', input: 'raw input' },
  });
  assert.equal(custom.metadata.kind, 'tool_call');
  assert.equal(custom.metadata.argsPreview, 'raw input');
});

test('web_search_call and compacted are captured; turn_context and unknown types stay dropped', () => {
  const msgs = [];
  parseCodexJsonlIntoMessages(rollout([
    line({ timestamp: '2026-06-09T10:00:05Z', type: 'response_item', payload: { type: 'web_search_call', action: { type: 'search', query: 'node zstd' } } }),
    line({ timestamp: '2026-06-09T10:00:06Z', type: 'turn_context', payload: { model: 'gpt-x', cwd: '/x' } }),
    line({ timestamp: '2026-06-09T10:00:07Z', type: 'response_item', payload: { type: 'image_generation_call', call_id: 'c9' } }),
    line({ timestamp: '2026-06-09T10:00:08Z', type: 'compacted', payload: { message: 'Earlier work summarized here.' } }),
  ]), msgs);
  const kinds = msgs.filter(m => m.metadata?.kind).map(m => m.metadata.kind);
  assert.deepEqual(kinds, ['web_search', 'compact_boundary', 'compact_summary']);
  const ws = msgs.find(m => m.metadata?.kind === 'web_search');
  assert.equal(ws.text, '[Web search] node zstd');
  const summary = msgs.find(m => m.metadata?.kind === 'compact_summary');
  assert.equal(summary.text, 'Earlier work summarized here.');
});

test('kill switch CTM_STRUCTURED_CAPTURE=0 restores legacy user/assistant-only output', () => {
  const content = rollout([
    line({ timestamp: '2026-06-09T10:00:02Z', type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'hmm' }] } }),
    line({ timestamp: '2026-06-09T10:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: JSON.stringify({ command: ['ls'] }) } }),
  ]);
  const prev = process.env.CTM_STRUCTURED_CAPTURE;
  try {
    process.env.CTM_STRUCTURED_CAPTURE = '0';
    const legacy = [];
    parseCodexJsonlIntoMessages(content, legacy);
    assert.deepEqual(legacy.map(m => [m.role, m.text]), [
      ['user', 'fix the bug'],
      ['assistant', 'Done.'],
    ]);
  } finally {
    if (prev === undefined) delete process.env.CTM_STRUCTURED_CAPTURE;
    else process.env.CTM_STRUCTURED_CAPTURE = prev;
  }
});

test('structured rows never carry parentUuid/uuid in metadata (tail-merge identity hazard)', () => {
  const msgs = [];
  parseCodexJsonlIntoMessages(rollout([
    line({ timestamp: '2026-06-09T10:00:03Z', type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: '{"command":["ls"]}' } }),
  ]), msgs);
  for (const m of msgs.filter(x => x.metadata?.kind)) {
    assert.ok(!('parentUuid' in m.metadata));
    assert.ok(!('uuid' in m.metadata));
  }
});
