'use strict';

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { synchronizedFramePacingDecision, recordStateSyncPaintCandidate } = require('../public/js/terminal-presentation-integration');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
const terminalRuntime = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal', 'runtime-16.js'), 'utf8');

test('synchronized frames request a paint boundary without delaying lane release', () => {
  assert.deepEqual(synchronizedFramePacingDecision({ ansiPatch: '\x1b[?2026hA\x1b[?2026l' }, 'applied'), { releaseImmediately: true, schedulePaintBoundary: true });
  assert.deepEqual(synchronizedFramePacingDecision({ ansiPatch: '\x1b[?2026hA\x1b[?2026l', interactive: true }, 'applied'), { releaseImmediately: true, schedulePaintBoundary: true });
  assert.deepEqual(synchronizedFramePacingDecision({ ansiPatch: 'plain' }, 'applied'), { releaseImmediately: true, schedulePaintBoundary: false });
  assert.deepEqual(synchronizedFramePacingDecision({ ansiPatch: '\x1b[?2026hA\x1b[?2026l' }, 'rejected-desync'), { releaseImmediately: true, schedulePaintBoundary: false });
});

test('state-sync terminal ownership settles at applied before any paint observation', () => {
  const source = extractFunctionSource(terminalRuntime, '_isStateSyncTerminalDisposition').text;
  assert.match(source, /!\['received', 'apply-started', 'painted', 'apply-timeout'\]\.includes/);
  const settle = extractFunctionSource(terminalRuntime, '_settleStateSyncTerminalDisposition').text;
  assert.match(settle, /synchronizedFramePacingDecision\(\s*msg,\s*disposition,?\s*\)/);
  assert.match(settle, /_stateSyncLastSettledSeq/);
  assert.doesNotMatch(settle, /requestAnimationFrame/);
});

// stateSyncQosFrame/stateSyncFrameApplyPacing (the QoS-lane/chunk-pacing admission the frame path
// used to route every frame through) are deleted along with the admission queue they fed -- every
// frame now applies with one term.write(), no lane, no chunk pacing. recordStateSyncPaintCandidate
// stays (paint receipts).

test('terminal render hook schedules the painted receipt before another frame is admitted', () => {
  const start = html.indexOf("sessionEntry._terminalRenderDisposer = term.onRender");
  const end = html.indexOf('  setTimeout(() => {', start);
  const source = html.slice(start, end);
  assert.match(source, /_schedulePaintedReceiptAfterAnimationFrame\(sessionEntry\)/);
});

test('write completion schedules a post-callback paint boundary even if onRender already fired', () => { const session = {}; let scheduled = null; recordStateSyncPaintCandidate(session, { id: 's', seq: 2, ansiPatch: 'not-retained', interactionIds: ['i'] }, value => { scheduled = value; }); assert.equal(scheduled, session); assert.equal(session._stateSyncLastPaintReceiptFrame.ansiPatch, undefined); assert.deepEqual(session._stateSyncLastPaintReceiptFrame.interactionIds, ['i']); const frame = html.slice(html.indexOf('function onStateSyncFrame('), html.indexOf('window._ctmGetTerminalFrameState')); assert.match(frame, /TerminalPresentationIntegration[.]recordStateSyncPaintCandidate/); });

test('paint candidates bind to the render serial captured at apply start', () => {
  const session = { _terminalRenderSerial: 12 };
  recordStateSyncPaintCandidate(session, {
    id: 's',
    seq: 8,
    ansiPatch: '\x1b[?2026hA\x1b[?2026l',
    _ctmRenderSerialAtApplyStart: 10,
  }, () => {});
  assert.equal(session._stateSyncLastPaintReceiptFrame.renderSerialAtApplyStart, 10);
  assert.equal(session._stateSyncLastPaintReceiptFrame.synchronizedFrame, true);
});
