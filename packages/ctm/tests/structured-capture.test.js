// Unit coverage for lib/structured-capture.js — the provider-neutral
// structured-message schema (v1) shared by the Claude JSONL parser, the Codex
// rollout parser, and the durable importer. Pins the contract the renderer
// relies on: role 'system', human-readable text fallback, metadata.v/kind,
// caps with truncation flags, and apply_patch detection in all 3 Codex forms.

'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const sc = require('../lib/structured-capture');

test('structuredCaptureEnabled: on by default, off only when CTM_STRUCTURED_CAPTURE=0', () => {
  const prev = process.env.CTM_STRUCTURED_CAPTURE;
  try {
    delete process.env.CTM_STRUCTURED_CAPTURE;
    assert.equal(sc.structuredCaptureEnabled(), true);
    process.env.CTM_STRUCTURED_CAPTURE = '1';
    assert.equal(sc.structuredCaptureEnabled(), true);
    process.env.CTM_STRUCTURED_CAPTURE = '0';
    assert.equal(sc.structuredCaptureEnabled(), false);
  } finally {
    if (prev === undefined) delete process.env.CTM_STRUCTURED_CAPTURE;
    else process.env.CTM_STRUCTURED_CAPTURE = prev;
  }
});

test('capText: under cap untouched, over cap truncated with originalBytes', () => {
  const short = sc.capText('abc', 10);
  assert.deepEqual(short, { text: 'abc', truncated: false, originalBytes: 3 });
  const long = sc.capText('x'.repeat(20), 10);
  assert.equal(long.text, 'x'.repeat(10));
  assert.equal(long.truncated, true);
  assert.equal(long.originalBytes, 20);
  assert.equal(sc.capText(null, 5).text, '');
});

const PATCH = '*** Begin Patch\n*** Update File: src/a.js\n@@\n-old\n+new\n*** Add File: docs/b.md\n+hello\n*** End Patch';

test('detectApplyPatch form 1: function_call with JSON-string arguments', () => {
  const found = sc.detectApplyPatch({
    name: 'apply_patch',
    argumentsJson: JSON.stringify({ input: PATCH }),
  });
  assert.ok(found);
  assert.ok(found.patchText.startsWith('*** Begin Patch'));
  assert.deepEqual(found.files, ['src/a.js', 'docs/b.md']);
});

test('detectApplyPatch form 1: pre-parsed arguments object', () => {
  const found = sc.detectApplyPatch({ name: 'apply_patch', argumentsJson: { input: PATCH } });
  assert.ok(found);
  assert.deepEqual(found.files, ['src/a.js', 'docs/b.md']);
});

test('detectApplyPatch form 2: custom_tool_call raw input', () => {
  const found = sc.detectApplyPatch({ input: PATCH });
  assert.ok(found);
  assert.deepEqual(found.files, ['src/a.js', 'docs/b.md']);
});

test('detectApplyPatch form 3: shell argv and command string', () => {
  const argv = sc.detectApplyPatch({ command: ['apply_patch', PATCH] });
  assert.ok(argv);
  assert.deepEqual(argv.files, ['src/a.js', 'docs/b.md']);

  const heredoc = sc.detectApplyPatch({ command: `bash -lc 'apply_patch <<EOF\n${PATCH}\nEOF'` });
  assert.ok(heredoc);
  assert.ok(heredoc.patchText.startsWith('*** Begin Patch'));
});

test('detectApplyPatch: non-patch payloads return null', () => {
  assert.equal(sc.detectApplyPatch({ name: 'shell', command: ['ls', '-la'] }), null);
  assert.equal(sc.detectApplyPatch({ input: 'just text' }), null);
  assert.equal(sc.detectApplyPatch({}), null);
});

test('summarizeStructuredPatch: passthrough small, caps total lines', () => {
  const hunk = (n) => ({ oldStart: 1, oldLines: n, newStart: 1, newLines: n, lines: Array(n).fill('+x') });
  const small = sc.summarizeStructuredPatch([hunk(3)]);
  assert.equal(small.truncated, false);
  assert.equal(small.structuredPatch[0].lines.length, 3);

  const big = sc.summarizeStructuredPatch([hunk(sc.STRUCTURED_PATCH_HUNK_LINE_CAP), hunk(5)]);
  assert.equal(big.truncated, true);
  assert.equal(big.structuredPatch.length, 1);

  assert.equal(sc.summarizeStructuredPatch([]), null);
  assert.equal(sc.summarizeStructuredPatch(undefined), null);
});

test('toolCallMessage: system role, legacy [Tool: name] text, capped argsPreview', () => {
  const m = sc.toolCallMessage({
    provider: 'codex', tool: 'shell', callId: 'call_1',
    args: { command: ['ls'] }, timestamp: '2026-06-09T00:00:00Z',
  });
  assert.equal(m.role, 'system');
  assert.equal(m.text, '[Tool: shell]');
  assert.equal(m.metadata.v, sc.STRUCTURED_META_VERSION);
  assert.equal(m.metadata.kind, 'tool_call');
  assert.equal(m.metadata.callId, 'call_1');
  assert.equal(m.metadata.argsPreview, JSON.stringify({ command: ['ls'] }));
  assert.equal(m.metadata.parentUuid, undefined);
  assert.equal(m.metadata.uuid, undefined);

  const big = sc.toolCallMessage({ tool: 'x', args: 'y'.repeat(sc.ARGS_PREVIEW_CAP + 5) });
  assert.equal(big.metadata.truncated, true);
  assert.equal(big.metadata.argsPreview.length, sc.ARGS_PREVIEW_CAP);
});

test('toolResultMessage: caps output, records exitCode/durationMs/structuredPatch', () => {
  const m = sc.toolResultMessage({
    provider: 'codex', tool: 'shell', callId: 'call_1',
    output: 'ok\n', exitCode: 0, durationMs: 120,
  });
  assert.equal(m.role, 'system');
  assert.ok(m.text.startsWith('[Tool result: shell]'));
  assert.equal(m.metadata.kind, 'tool_result');
  assert.equal(m.metadata.exitCode, 0);
  assert.equal(m.metadata.durationMs, 120);

  const patch = sc.toolResultMessage({
    provider: 'claude', tool: 'Edit', callId: 'toolu_1',
    output: 'edited', filePath: '/x/a.js',
    structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }],
  });
  assert.equal(patch.metadata.filePath, '/x/a.js');
  assert.equal(patch.metadata.structuredPatch.length, 1);

  const big = sc.toolResultMessage({ output: 'z'.repeat(sc.TOOL_RESULT_TEXT_CAP + 1) });
  assert.equal(big.metadata.truncated, true);
  assert.equal(big.metadata.originalBytes, sc.TOOL_RESULT_TEXT_CAP + 1);
});

test('shellMessage: argv joined, capped', () => {
  const m = sc.shellMessage({ provider: 'codex', command: ['git', 'status'], callId: 'call_2' });
  assert.equal(m.text, '[Shell] git status');
  assert.equal(m.metadata.kind, 'shell');
  assert.equal(m.metadata.command, 'git status');
});

test('patchMessage: files in header, extracted from text when omitted', () => {
  const explicit = sc.patchMessage({ provider: 'codex', patchText: PATCH, files: ['src/a.js'] });
  assert.ok(explicit.text.startsWith('[Patch] src/a.js\n*** Begin Patch'));
  assert.equal(explicit.metadata.kind, 'patch');

  const derived = sc.patchMessage({ provider: 'codex', patchText: PATCH });
  assert.deepEqual(derived.metadata.files, ['src/a.js', 'docs/b.md']);
});

test('reasoningMessage: text capped; encrypted-only becomes opaque marker', () => {
  const m = sc.reasoningMessage({ provider: 'codex', text: 'thinking about it' });
  assert.equal(m.text, '[Reasoning]\nthinking about it');
  assert.equal(m.metadata.kind, 'reasoning');
  assert.equal(m.metadata.encrypted, undefined);

  const enc = sc.reasoningMessage({ provider: 'codex', encrypted: true });
  assert.equal(enc.text, '[Reasoning (encrypted)]');
  assert.equal(enc.metadata.encrypted, true);
});

test('webSearchMessage / compactBoundaryMessage / compactSummaryMessage', () => {
  const ws = sc.webSearchMessage({ provider: 'codex', query: 'node zstd' });
  assert.equal(ws.text, '[Web search] node zstd');
  assert.equal(ws.metadata.kind, 'web_search');

  const cb = sc.compactBoundaryMessage({
    provider: 'claude', trigger: 'auto', preTokens: 142000, logicalParentUuid: 'u-1',
  });
  assert.equal(cb.text, '[Conversation compacted]');
  assert.equal(cb.metadata.trigger, 'auto');
  assert.equal(cb.metadata.preTokens, 142000);
  assert.equal(cb.metadata.logicalParentUuid, 'u-1');

  const cs = sc.compactSummaryMessage({ provider: 'claude', text: 'Summary of prior work' });
  assert.equal(cs.metadata.kind, 'compact_summary');
  assert.equal(cs.role, 'system');
  assert.equal(cs.text, 'Summary of prior work');
});

test('compactSummaryMessage: cap is 65,536 chars; an over-cap summary is cut and ends with the truncation marker', () => {
  assert.equal(sc.COMPACT_SUMMARY_CAP, 65536);
  const exact = sc.compactSummaryMessage({ provider: 'claude', text: 'z'.repeat(65536) });
  assert.equal(exact.text.length, 65536);
  assert.equal(exact.metadata.truncated, undefined);
  const over = sc.compactSummaryMessage({ provider: 'claude', text: 'z'.repeat(70000) });
  assert.equal(over.text, 'z'.repeat(65536) + ' [\u2026truncated]');
  assert.equal(over.metadata.truncated, true);
  assert.equal(over.metadata.originalBytes, 70000);
});

test('unknownMessage: capped raw JSON, kind hint in text', () => {
  const m = sc.unknownMessage({ provider: 'codex', kindHint: 'image_generation_call', raw: { type: 'image_generation_call', x: 1 } });
  assert.equal(m.text, '[Unrecorded event: image_generation_call]');
  assert.equal(m.metadata.kind, 'unknown');
  assert.equal(m.metadata.kindHint, 'image_generation_call');
  assert.ok(m.metadata.raw.includes('image_generation_call'));

  const big = sc.unknownMessage({ raw: 'r'.repeat(sc.RAW_JSON_CAP + 1) });
  assert.equal(big.metadata.truncated, true);
});

test('builders omit empty optional fields and never set parentUuid/uuid', () => {
  for (const m of [
    sc.toolCallMessage({ tool: 'Bash' }),
    sc.toolResultMessage({ output: 'x' }),
    sc.shellMessage({ command: 'ls' }),
    sc.patchMessage({ patchText: PATCH }),
    sc.reasoningMessage({ text: 'hm' }),
    sc.webSearchMessage({ query: 'q' }),
    sc.compactBoundaryMessage({}),
    sc.compactSummaryMessage({ text: 's' }),
    sc.unknownMessage({ raw: {} }),
  ]) {
    assert.equal(m.role, 'system');
    assert.equal(typeof m.text, 'string');
    assert.equal(m.metadata.v, sc.STRUCTURED_META_VERSION);
    assert.ok(!('parentUuid' in m.metadata));
    assert.ok(!('uuid' in m.metadata));
    assert.ok(!('callId' in m.metadata) || m.metadata.callId);
    assert.ok(!('timestamp' in m) || m.timestamp);
  }
});
