'use strict';

// `applyMemdaToolEvent` (the function that drives the live WORK-bar / tool-card
// list, `turnToolCalls`) translates a codex CLI-fallback lane `cli_fallback_tool` event
// (packages/agent/agent-runners/codex.js) into a flat tool_call/tool_result shape — but a
// a live proof showed the browser STILL never rendered CLI-fallback tool
// activity: `lib/memda/turn.js`'s `emitMemdaProgress` broadcast the RAW,
// untranslated event over the websocket (`{type:'cli_fallback_tool', toolCall:{...}}`),
// and the client's live progress switch (public/js/memda-session.js) has no case for
// that type, so it was silently dropped. The fix moves the translation to the TOP of
// `emitMemdaProgress` (exported as `cliFallbackToolToFlatEvent` from
// lib/memda-ctm-history.js) so the WORK-bar, the runtime work registry, AND the
// websocket broadcast all see the identical flat event — `applyMemdaToolEvent` no
// longer understands `cli_fallback_tool` directly (that branch was deleted as dead:
// every caller now passes it an already-flat event).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { applyMemdaToolEvent, cliFallbackToolToFlatEvent } = require('../lib/memda-ctm-history');

test('cliFallbackToolToFlatEvent: item.started (in_progress) translates to a flat tool_call', () => {
  const flat = cliFallbackToolToFlatEvent({
    type: 'cli_fallback_tool',
    toolCall: { id: 't1', toolCallId: 't1', name: 'shell', input: { command: 'ls' }, status: 'in_progress', result: null },
  });
  assert.equal(flat.type, 'tool_call');
  assert.equal(flat.id, 't1');
  assert.equal(flat.name, 'shell');
  assert.deepEqual(flat.input, { command: 'ls' });
});

test('cliFallbackToolToFlatEvent: item.completed translates to a flat tool_result, and redacts a planted secret in the output', () => {
  const flat = cliFallbackToolToFlatEvent({
    type: 'cli_fallback_tool',
    toolCall: {
      id: 't1',
      toolCallId: 't1',
      name: 'shell',
      status: 'completed',
      result: { status: 'completed', exitCode: 0, output: 'curl -H "Authorization: Bearer testtokentesttoken"' },
    },
  });
  assert.equal(flat.type, 'tool_result');
  assert.equal(flat.error, null);
  assert.ok(!flat.output.includes('testtokentesttoken'), `token leaked into the LIVE-rendered event: ${flat.output}`);
});

test('cliFallbackToolToFlatEvent: a FAILED item.completed translates with error set', () => {
  const flat = cliFallbackToolToFlatEvent({
    type: 'cli_fallback_tool',
    toolCall: { id: 't2', toolCallId: 't2', name: 'apply_patch', status: 'failed', result: { status: 'failed', exitCode: 1, output: 'patch does not apply' } },
  });
  assert.equal(flat.type, 'tool_result');
  assert.equal(flat.error, 'patch does not apply');
});

test('applyMemdaToolEvent(cliFallbackToolToFlatEvent(...)) produces the SAME status transitions as the in-process tool_call/tool_result pair', () => {
  const viaCliFallback = [];
  applyMemdaToolEvent(viaCliFallback, cliFallbackToolToFlatEvent({
    type: 'cli_fallback_tool',
    toolCall: { id: 'x', toolCallId: 'x', name: 'shell', input: { command: 'pwd' }, status: 'in_progress', result: null },
  }));
  const midStatus = viaCliFallback[0].status;
  applyMemdaToolEvent(viaCliFallback, cliFallbackToolToFlatEvent({
    type: 'cli_fallback_tool',
    toolCall: { id: 'x', toolCallId: 'x', name: 'shell', input: { command: 'pwd' }, status: 'completed', result: { status: 'completed', exitCode: 0, output: '/repo' } },
  }));

  const viaInProcess = [];
  applyMemdaToolEvent(viaInProcess, { type: 'tool_call', id: 'x', name: 'shell', args: { command: 'pwd' } });
  const midStatusInProcess = viaInProcess[0].status;
  applyMemdaToolEvent(viaInProcess, { type: 'tool_result', id: 'x', name: 'shell', output: '/repo' });

  assert.equal(midStatus, midStatusInProcess, 'in_progress must map to the same "working" state the in-process tool_call produces');
  assert.equal(viaCliFallback[0].status, viaInProcess[0].status, 'completed must map to the same "done" state the in-process tool_result produces');
  assert.equal(viaCliFallback[0].output, viaInProcess[0].output);
});

test('applyMemdaToolEvent no longer has its own cli_fallback_tool branch (dead code deleted — translation happens once, upstream)', () => {
  const toolCalls = [];
  applyMemdaToolEvent(toolCalls, {
    type: 'cli_fallback_tool',
    toolCall: { id: 't1', toolCallId: 't1', name: 'shell', input: {}, status: 'in_progress', result: null },
  });
  assert.equal(toolCalls.length, 0, 'a raw (untranslated) cli_fallback_tool event must not be understood directly any more');
});

// --- wiring: lib/memda/turn.js's emitMemdaProgress -------------------------

function emitMemdaProgressSource() {
  const turnSource = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '../lib/memda/turn.js')));
  const emitStart = turnSource.indexOf('const emitMemdaProgress = (event) => {');
  assert.ok(emitStart >= 0, 'emitMemdaProgress not found in lib/memda/turn.js — has it moved?');
  const emitEnd = turnSource.indexOf('\n  };', emitStart);
  assert.ok(emitEnd > emitStart, 'emitMemdaProgress function end not found');
  return turnSource.slice(emitStart, emitEnd);
}

test('wiring: emitMemdaProgress translates cli_fallback_tool via cliFallbackToolToFlatEvent before dispatch', () => {
  const slice = emitMemdaProgressSource();
  assert.match(slice, /liveEvent\s*=\s*event\.type === 'cli_fallback_tool' \? cliFallbackToolToFlatEvent\(event\) : event/);
  assert.match(slice, /applyMemdaToolEvent\(turnToolCalls, liveEvent\)/);
});

// The WORK-bar side is already translated, but the websocket broadcast was still
// carrying the RAW event — this is the specific assertion that pins the broadcast
// payload, alongside the applyMemdaToolEvent dispatch the earlier wiring test checks.
test('wiring: emitMemdaProgress broadcasts the TRANSLATED (liveEvent), not the raw cli_fallback_tool event', () => {
  const slice = emitMemdaProgressSource();
  assert.match(slice, /broadcastToSession\(\{\s*type:\s*'memda-progress',\s*id:\s*session\.id,\s*event:\s*liveEvent\s*\}\)/);
});

test('wiring: emitMemdaProgress feeds the runtime work registry the TRANSLATED (liveEvent) too', () => {
  const slice = emitMemdaProgressSource();
  const registryCallIdx = slice.indexOf('runtimeWorkRegistry.applyMemdaProgress({');
  assert.ok(registryCallIdx >= 0);
  assert.match(slice.slice(registryCallIdx, registryCallIdx + 200), /event:\s*liveEvent,/);
});

test('wiring: _memdaProgressTranscriptPart still receives the RAW event (durable redaction path unchanged)', () => {
  const slice = emitMemdaProgressSource();
  assert.match(slice, /_memdaProgressTranscriptPart\(event\)/, 'durable persistence must keep reading the raw event, not liveEvent, to preserve server.js\'s own cli_fallback_tool redaction branch');
});
