// Micro-flap suppression (_isAgentMicroRowsFlapDims / _skipSuppressedAgentMicroRowsFlapFit)
// can outlive the divergence it exists to protect against. In production, the client's
// 45->42 fit was suppressed as a "micro-flap" for the full 16-minute incident because the
// live term dims kept disagreeing with the committed claim grid (_geometryClaimGridV2) and
// nothing ever re-armed the fit. This is red before the fix (no
// _microFlapMismatchEscapeActive / _microFlapMismatchSince at all -- suppression never
// expires) and green at the fix: once the mismatch has run CONTINUOUSLY for
// MICRO_FLAP_MISMATCH_ESCAPE_MS (5000ms), the classifier stops treating the proposal as a
// flap so the fit can proceed.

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

const escapeConst = html.match(/const MICRO_FLAP_MISMATCH_ESCAPE_MS = (\d+);/);
assert.ok(escapeConst, 'MICRO_FLAP_MISMATCH_ESCAPE_MS must be declared as a named constant');
const ESCAPE_MS = Number(escapeConst[1]);

const src = `const MICRO_FLAP_MISMATCH_ESCAPE_MS = ${ESCAPE_MS};\n`
  + extract('function _agentMicroRowsFlapSmallDelta', 'function _microFlapMismatchEscapeActive')
  + extract('function _microFlapMismatchEscapeActive', 'function _isAgentMicroRowsFlapDims')
  + extract('function _isAgentMicroRowsFlapDims', '\n// Deferred-resize queue');

// eslint-disable-next-line no-new-func — evaluating our OWN trusted source slice
function buildIsFlap(now) {
  return new Function(
    'window', '_isAgentTuiSession', '_sessionGeometrySnapshot', 'Date',
    `${src}; return _isAgentMicroRowsFlapDims;`,
  )({ StreamResizePolicy: policy }, (s) => s._agent !== 'shell', (s) => ({
    committedGrid: s._geometryClaimGridV2 || null,
  }), { now });
}

function session(over) {
  return {
    _agent: 'codex', _lastResizeSentCols: 189, _lastResizeSentRows: 41,
    _geometryClaimGridV2: { cols: 189, rows: 45 },
    term: { cols: 189, rows: 42 },
    ...over,
  };
}

test('a fresh mismatch is still suppressed as a micro-flap (0ms elapsed)', () => {
  let clock = 1_000_000;
  const isFlap = buildIsFlap(() => clock);
  const s = session();
  assert.equal(isFlap(s, 189, 43), true, 'no time has passed yet -- suppression holds');
  assert.equal(s._microFlapMismatchSince, clock, 'the clock must be armed on first mismatch');
});

test(`the escape activates once term!=committed persists for >=${ESCAPE_MS}ms`, () => {
  let clock = 2_000_000;
  const isFlap = buildIsFlap(() => clock);
  const s = session();
  assert.equal(isFlap(s, 189, 43), true, 't0: still suppressed');
  clock += ESCAPE_MS - 1;
  assert.equal(isFlap(s, 189, 43), true, `${ESCAPE_MS - 1}ms: just short of the escape`);
  clock += 1;
  assert.equal(isFlap(s, 189, 43), false, `${ESCAPE_MS}ms: escape active -- fit must proceed`);
});

test('the clock resets the instant term matches the committed grid', () => {
  let clock = 3_000_000;
  const isFlap = buildIsFlap(() => clock);
  const s = session();
  assert.equal(isFlap(s, 189, 43), true);
  clock += ESCAPE_MS + 1000; // past the escape
  s.term = { cols: 189, rows: 45 }; // now matches committed -- mismatch cleared
  assert.equal(isFlap(s, 189, 43), true, 'match resets the clock; a fresh flap check runs on its own merits');
  assert.equal(s._microFlapMismatchSince, 0, 'the clock must be zeroed on a match');
});

test('no committed grid at all means no escape clock can arm (never suppressed differently)', () => {
  let clock = 4_000_000;
  const isFlap = buildIsFlap(() => clock);
  const s = session({ _geometryClaimGridV2: null });
  assert.equal(isFlap(s, 189, 43), true);
  assert.equal(s._microFlapMismatchSince, 0, 'no committed grid to compare against -- clock stays at 0');
  clock += ESCAPE_MS + 1000;
  assert.equal(isFlap(s, 189, 43), true, 'still suppressed -- no clock ever ran to escape it');
});

test('a genuinely matching proposal is unaffected by escape state either way', () => {
  const isFlap = buildIsFlap(() => 5_000_000);
  assert.equal(isFlap(session(), 150, 43), false, 'width change is always real, escape or not');
});

// ── Structural pins ───────────────────────────────────────────────────────────────────

test('structural pin: MICRO_FLAP_MISMATCH_ESCAPE_MS is 5000', () => {
  assert.equal(ESCAPE_MS, 5000);
});

test('structural pin: the live classifier owns the bounded mismatch escape', () => {
  const classifier = extract('function _isAgentMicroRowsFlapDims', '\n// Deferred-resize queue');
  assert.ok(classifier.includes('_microFlapMismatchEscapeActive'), 'the classifier itself must consult the escape');
});
