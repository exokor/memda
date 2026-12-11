'use strict';

// Option C — Memda tool-card fold (full visual unification). The Memda chat
// renderer (public/js/memda-session.js) historically built its own
// `.memda-tool-card` DOM. This fold routes Memda's tool cards through the SAME
// MR primitive the Conversation tab / Review page use, so the two surfaces can
// never drift. memda-session.js is an IIFE (not Node-requireable), so the
// TESTABLE seam is the MR side: the tc→message adapter (MR._tcToToolMessages)
// and the tc renderer (MR.renderToolCardHtmlFromTc). The Memda glue
// (delegation + collapse + grouping) is verified live in the browser.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');

if (typeof globalThis.escHtml !== 'function') {
  globalThis.escHtml = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const rendererPath = path.resolve(__dirname, '../public/js/message-renderer.js');
delete require.cache[rendererPath];
const MR = require(rendererPath);

// A Memda "tc" object as produced by memda-session.js handleProgress (the wire
// shape from server.js: type/id/tool/summary/input + later output/duration_ms/error,
// normalized client-side to {name,tool,args,status,output,duration_ms,id,...}).
function tc(over) {
  return Object.assign({
    id: 'call-1', name: 'run_shell', tool: 'run_shell',
    args: { command: 'echo hi' }, status: 'working', output: '', summary: '',
  }, over || {});
}

test('_tcToToolMessages maps a tc to a tool_call message (args stringified)', () => {
  const { call, result } = MR._tcToToolMessages(tc());
  assert.equal(call.metadata.v, 1);
  assert.equal(call.metadata.kind, 'tool_call');
  assert.equal(call.metadata.tool, 'run_shell');
  assert.equal(call.metadata.callId, 'call-1');
  // args object must be JSON-stringified so MR._toolCardPreview/JSON.parse works
  assert.equal(typeof call.metadata.argsPreview, 'string');
  assert.deepEqual(JSON.parse(call.metadata.argsPreview), { command: 'echo hi' });
  // a working (non-terminal) tc has no result message yet
  assert.equal(result, null);
});

test('_tcToToolMessages: string args pass through without double-encoding', () => {
  const { call } = MR._tcToToolMessages(tc({ args: 'raw string arg' }));
  assert.equal(call.metadata.argsPreview, 'raw string arg');
});

test('_tcToToolMessages: a done tc produces a tool_result with duration, no error', () => {
  const { result } = MR._tcToToolMessages(tc({ status: 'done', output: 'hi\n', duration_ms: 1500 }));
  assert.ok(result, 'terminal status yields a result message');
  assert.equal(result.metadata.kind, 'tool_result');
  assert.equal(result.metadata.callId, 'call-1');
  assert.equal(result.metadata.isError, false);
  assert.equal(result.metadata.durationMs, 1500);
  // the output must survive after MR's marker-line stripping
  assert.match(result.text, /hi/);
});

test('_tcToToolMessages: an error tc marks isError and carries the error text', () => {
  const { result } = MR._tcToToolMessages(tc({ status: 'error', error: 'boom', output: '' }));
  assert.ok(result);
  assert.equal(result.metadata.isError, true);
  assert.match(result.text, /boom/);
});

test('canonical adapter treats persisted tool_result rows as completed output', () => {
  const event = MR.toolConversationEventFromCanonical({
    id: 'history-result-1', type: 'tool_result', role: 'tool',
    toolName: 'exec', text: 'fallback tool history survived',
    data: { text: 'fallback tool history survived' },
  }, {
    id: 'history-result-1', type: 'tool_result', toolName: 'exec',
    text: 'fallback tool history survived', ids: { toolCallId: 'history-call-1' },
  });
  assert.equal(event.data.toolCardMessages.result.metadata.kind, 'tool_result');
  assert.match(event.data.toolCardMessages.result.text, /fallback tool history survived/);
});

test('renderToolCardHtmlFromTc: working tc → unified MR card, "Working" chip, args in input', () => {
  const html = MR.renderToolCardHtmlFromTc(tc(), 0);
  assert.match(html, /class="review-msg tool-card tool-kind-tool_call"/);
  assert.match(html, /data-status="working"/);
  assert.match(html, /Working/);
  assert.match(html, /echo hi/);            // command preview / input
  assert.match(html, /run_shell|run shell|run: shell/i); // prettified title
});

test('renderToolCardHtmlFromTc: done tc → ok status with output section', () => {
  const html = MR.renderToolCardHtmlFromTc(tc({ status: 'done', output: 'result-body', duration_ms: 800 }), 1);
  assert.match(html, /data-status="ok"/);
  assert.match(html, /result-body/);
  assert.doesNotMatch(html, /data-status="error"/);
});

test('renderToolCardHtmlFromTc: error tc → error status and error body', () => {
  const html = MR.renderToolCardHtmlFromTc(tc({ status: 'error', error: 'kaboom', output: '' }), 2);
  assert.match(html, /data-status="error"/);
  assert.match(html, /kaboom/);
});

test('renderToolCardHtmlFromTc: awaiting_permission → "Awaiting approval" chip (cosmetic)', () => {
  const html = MR.renderToolCardHtmlFromTc(tc({ status: 'awaiting_permission' }), 3);
  assert.match(html, /data-status="awaiting"/);
  assert.match(html, /Awaiting approval/);
});

test('renderToolCardHtmlFromTc: bad input → empty string (defensive)', () => {
  assert.equal(MR.renderToolCardHtmlFromTc(null, 0), '');
  assert.equal(MR.renderToolCardHtmlFromTc('nope', 0), '');
});

// ---- Diff fold: apply_patch tool cards render a real diff table ----------
const PATCH_TEXT = [
  '*** Begin Patch',
  '*** Update File: src/app.js',
  '@@',
  ' const x = 1;',
  '-const y = 2;',
  '+const y = 3;',
  '*** End Patch',
].join('\n');

test('_tcToToolMessages: apply_patch tc → patch-kind call carrying the grammar', () => {
  const { call } = MR._tcToToolMessages(tc({ name: 'apply_patch', tool: 'apply_patch', args: { patch_text: PATCH_TEXT } }));
  assert.equal(call.metadata.kind, 'patch');
  assert.match(call.text, /\*\*\* Begin Patch/);
});

test('renderToolCardHtmlFromTc: apply_patch → real diff table, not raw JSON', () => {
  const html = MR.renderToolCardHtmlFromTc(tc({ name: 'apply_patch', tool: 'apply_patch', args: { patch_text: PATCH_TEXT }, status: 'done', output: 'ok' }), 0);
  assert.match(html, /tool-kind-patch/);
  assert.match(html, /cr-diff-table/);      // MR's diff table rendered
  assert.match(html, /src\/app\.js/);       // the changed file
  assert.doesNotMatch(html, /patch_text/);  // NOT dumped as raw JSON args
});

test('_tcToToolMessages: apply_patch with string args (not {patch_text}) still renders a diff', () => {
  const { call } = MR._tcToToolMessages(tc({ name: 'apply_patch', tool: 'apply_patch', args: PATCH_TEXT }));
  assert.equal(call.metadata.kind, 'patch');
  assert.match(call.text, /\*\*\* Begin Patch/);
});

test('_tcToToolMessages: apply_patch WITHOUT valid grammar falls back to tool_call', () => {
  const { call } = MR._tcToToolMessages(tc({ name: 'apply_patch', tool: 'apply_patch', args: { patch_text: 'not a patch' } }));
  assert.equal(call.metadata.kind, 'tool_call');  // no '*** Begin Patch' → plain card
});

test('_tcToToolMessages: a normal run_shell tc is unaffected by the patch branch', () => {
  const { call } = MR._tcToToolMessages(tc());
  assert.equal(call.metadata.kind, 'tool_call');
});

test('renderToolCardHtml stays backward-compatible: 3-arg call ignores override', () => {
  // existing callers (renderMetaCardHtml) pass only (call, result, i)
  const call = { text: '[Tool: Bash]', timestamp: 0, metadata: { v: 1, kind: 'tool_call', tool: 'Bash', callId: 'c9', argsPreview: '{}' } };
  const html = MR.renderToolCardHtml(call, null, 0);
  assert.match(html, /tool-card/);
  assert.match(html, /data-status="pending"/); // unchanged: no result, no override
});
