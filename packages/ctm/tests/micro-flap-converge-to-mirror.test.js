// The micro rows-flap guard must not strand a client short of the PTY grid.
//
// Live repro: a fresh page measured 41 rows pre-layout-
// settle and seeded `_lastResizeSentRows` there while the PTY/mirror sat at 43. Every
// settled 43-row fit proposal matched the micro-flap signature (same cols, |Δrows| ≤ 3)
// and was suppressed by BOTH guards (_skipSuppressedAgentMicroRowsFlapFit and
// _sendTerminalResizeIfChanged), so the idle session stayed 2 rows short indefinitely and
// 43-row frames clamped into the 41-row terminal (stranded "Working (…)" ghost rows,
// content painted below the status line).
//
// Fix under test: _isAgentMicroRowsFlapDims delegates to StreamResizePolicy.isMicroRowsFlap
// with the mirror/PTY grid stamped from state-sync frames (s._stateSyncMirrorGrid) — a
// proposal equal to that grid is convergence, never a flap. We extract the REAL helpers
// from index.html and drive them with the REAL policy module.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));
const policy = require('../public/js/stream-resize-policy.js');

function extract(anchorStart, anchorEnd) {
  const functionName = /function\s+([A-Za-z_$][\w$]*)/.exec(anchorStart)?.[1];
  if (functionName) return extractFunctionSource(html, functionName, { kind: 'function' }).text;
  const start = html.indexOf(anchorStart);
  const end = html.indexOf(anchorEnd, start + 1);
  assert.ok(start > 0 && end > start, `anchors must be present: ${anchorStart} .. ${anchorEnd}`);
  return html.slice(start, end);
}

const src = (html.match(/const MICRO_FLAP_MISMATCH_ESCAPE_MS\s*=\s*\d+\s*;/)?.[0] || '')
  + extract('function _agentMicroRowsFlapSmallDelta', 'function _isAgentMicroRowsFlapDims')
  + extract('function _microFlapMismatchEscapeActive', 'function _isAgentMicroRowsFlapDims')
  + extract('function _isAgentMicroRowsFlapDims', '\n// Deferred-resize queue');

// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice
const isFlap = new Function(
  'window', '_isAgentTuiSession', '_sessionGeometrySnapshot',
  src + '; return _isAgentMicroRowsFlapDims;'
)({ StreamResizePolicy: policy }, (s) => s._agent !== 'shell', (s) => ({
  committedGrid: s._geometryClaimGridV2 || null,
}));

function session(over) {
  return { _agent: 'codex', _lastResizeSentCols: 189, _lastResizeSentRows: 41, ...over };
}

test('the live stranding case: proposal equals the frame-stamped mirror grid → allowed through', () => {
  const s = session({ _stateSyncMirrorGrid: { cols: 189, rows: 43 } });
  assert.equal(isFlap(s, 189, 43), false);
});

test('without mirror info the same proposal is still suppressed (baseline behavior)', () => {
  assert.equal(isFlap(session(), 189, 43), true);
});

test('a transient chrome flap away from the mirror grid stays suppressed', () => {
  const s = session({ _lastResizeSentRows: 43, _stateSyncMirrorGrid: { cols: 189, rows: 43 } });
  assert.equal(isFlap(s, 189, 41), true); // banner stole 2 rows; 41 ≠ mirror 43
});

test('non-agent sessions are never micro-flaps', () => {
  const s = session({ _agent: 'shell' });
  assert.equal(isFlap(s, 189, 43), false);
});

test('fresh session with no baseline must size', () => {
  const s = session({ _lastResizeSentCols: 0, _lastResizeSentRows: 0 });
  assert.equal(isFlap(s, 189, 43), false);
});

test('width changes and large row deltas are real resizes, not flaps', () => {
  assert.equal(isFlap(session(), 150, 43), false);
  assert.equal(isFlap(session(), 189, 45), false); // delta 4 > small-rows band (3)
});

// ── Structural pins: the wiring that feeds + triggers the exception ───────────────────

test('structural pin: onStateSyncFrame stamps _stateSyncMirrorGrid before the reassert decision', () => {
  // onStateSyncFrame is now a thin
  // wrapper -- the stamp, the dispatch (which reaches handleFrame/applyFrame) and the
  // reassert/skip decision live in three separate helpers (_stampStateSyncFrameStart, called
  // first; _dispatchStateSyncFrame, called second; _stateSyncFrameDeps's setDims, invoked later
  // from applyFrame) instead of inline in one function. The invariant (stamp before reassert) is
  // still true, just enforced by CALL ORDER across these functions rather than by two string
  // positions inside one monolithic function.
  const caller = extractFunctionSource(html, 'onStateSyncFrame', { kind: 'function' }).text;
  const stampCallAt = caller.indexOf('_stampStateSyncFrameStart(');
  const dispatchCallAt = caller.indexOf('_dispatchStateSyncFrame(');
  assert.ok(stampCallAt > 0, 'frame handler must stamp the mirror grid before dispatching');
  assert.ok(dispatchCallAt > stampCallAt, 'the stamp must run before the frame is dispatched to applyFrame');
  const dispatchFn = extractFunctionSource(html, '_dispatchStateSyncFrame', { kind: 'function' }).text;
  assert.match(dispatchFn, /\.handleFrame\(/, 'dispatch must reach handleFrame/applyFrame');
  const stampFn = extractFunctionSource(html, '_stampStateSyncFrameStart', { kind: 'function' }).text;
  assert.match(stampFn, /_stateSyncMirrorGrid/);
  const depsFn = extractFunctionSource(html, '_stateSyncFrameDeps', { kind: 'function' }).text;
  assert.match(depsFn, /_maybeReassertStateSyncDims/);
});

test('structural pin: a tolerated shorter-than-mirror client kicks a throttled converge fit', () => {
  const fn = extract('function _maybeReassertStateSyncDims', '\n// Throttled fit kick');
  assert.ok(fn.includes('mRows > tRows') && fn.includes('_scheduleMirrorGridConvergeFit'),
    'tolerate branch must schedule a converge fit when the client is shorter than the mirror');
  const kick = extract('function _scheduleMirrorGridConvergeFit', '\nfunction onOutput');
  assert.ok(kick.includes('_fitTerminalPreservingViewport'),
    'the kick must route through the fully-guarded fit path');
  assert.ok(kick.includes('_mirrorConvergeFitAt'), 'the kick must be throttled');
});

test('policy: the flapMinHoldMs floor exists and is flap-only', () => {
  assert.ok(Number(policy.DEFAULTS.flapMinHoldMs) >= 3000, 'floor must exist and cover multi-second transients');
  const idleQuiet = { now: 100_000, streaming: false, lastOutputAt: 0, applied: { cols: 189, rows: 41 } };
  assert.equal(policy.action({ ...idleQuiet, queuedAt: 99_000, proposal: { cols: 189, rows: 43 } }).cause,
    'flap:min-hold');
  assert.equal(policy.action({ ...idleQuiet, queuedAt: 99_000, proposal: { cols: 100, rows: 43 } }).action,
    'apply');
});
