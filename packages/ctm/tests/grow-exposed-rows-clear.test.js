'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');
// Pure decision for whether a rows GROW's newly-exposed rows may be cleared AT FIT TIME — before any
// frame arrives, and only when authorised by a MEASURED grid. On an idle/quiet
// session the shelf unmounts, the terminal grows a few rows, and those rows keep stale
// pre-resize content until the next frame happens to land — which may be minutes away. An
// unmeasured/default mirror grid must never authorise a destructive clear (the "large blank
// band" candidate).
//
// Truth table: measured grow (span === orphanRowsToClear's own output for the same dims, so the
// two never drift apart), unmeasured grow, not-taller, no-mirror, and garbage inputs all
// fail safe to 'none'.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { growExposedRowsClear, orphanRowsToClear } = require('../public/js/state-sync-client');

test('measured grow past the mirror -> clear, span equals orphanRowsToClear(mirrorRows, termRows)', () => {
  const verdict = growExposedRowsClear({ mirrorRows: 42, termRows: 46, oldTermRows: 42, gridSource: 'measured' });
  assert.deepEqual(verdict, { action: 'clear', rows: orphanRowsToClear(42, 46) });
  assert.deepEqual(verdict.rows, [43, 46]);
});

test('measured grow, oldTermRows below the mirror too -> clear (still a genuine grow past the mirror)', () => {
  const verdict = growExposedRowsClear({ mirrorRows: 42, termRows: 50, oldTermRows: 40, gridSource: 'measured' });
  assert.deepEqual(verdict, { action: 'clear', rows: [43, 50] });
});

test('unmeasured grid -> none/unmeasured, clears nothing even though the grow is real', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 42, termRows: 46, oldTermRows: 42, gridSource: 'default' }),
    { action: 'none', reason: 'unmeasured' },
  );
});

test('inherited/restored gridSource (real GRID_SOURCES values, but not measured) -> none/unmeasured', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 42, termRows: 46, oldTermRows: 42, gridSource: 'inherited' }),
    { action: 'none', reason: 'unmeasured' },
  );
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 42, termRows: 46, oldTermRows: 42, gridSource: 'restored' }),
    { action: 'none', reason: 'unmeasured' },
  );
});

test('garbage gridSource -> none/unmeasured (fail-safe: ANY non-measured value refuses to clear)', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 42, termRows: 46, oldTermRows: 42, gridSource: 'garbage' }),
    { action: 'none', reason: 'unmeasured' },
  );
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 42, termRows: 46, oldTermRows: 42, gridSource: undefined }),
    { action: 'none', reason: 'unmeasured' },
  );
});

test('termRows === mirrorRows -> none/not-taller (no growth past the mirror)', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 46, termRows: 46, oldTermRows: 42, gridSource: 'measured' }),
    { action: 'none', reason: 'not-taller' },
  );
});

test('termRows < mirrorRows -> none/not-taller (client shorter than the mirror, not a grow)', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 50, termRows: 46, oldTermRows: 42, gridSource: 'measured' }),
    { action: 'none', reason: 'not-taller' },
  );
});

test('termRows === oldTermRows -> none/not-taller (rows unchanged, nothing newly exposed)', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 30, termRows: 46, oldTermRows: 46, gridSource: 'measured' }),
    { action: 'none', reason: 'not-taller' },
  );
});

test('termRows < oldTermRows -> none/not-taller (a SHRINK, not a grow; nothing to blank)', () => {
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 30, termRows: 40, oldTermRows: 46, gridSource: 'measured' }),
    { action: 'none', reason: 'not-taller' },
  );
});

test('no usable mirrorRows (missing/zero/negative/non-finite) -> none/no-mirror, checked BEFORE gridSource', () => {
  assert.deepEqual(
    growExposedRowsClear({ termRows: 46, oldTermRows: 42, gridSource: 'measured' }),
    { action: 'none', reason: 'no-mirror' },
  );
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: 0, termRows: 46, oldTermRows: 42, gridSource: 'measured' }),
    { action: 'none', reason: 'no-mirror' },
  );
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: -5, termRows: 46, oldTermRows: 42, gridSource: 'measured' }),
    { action: 'none', reason: 'no-mirror' },
  );
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: NaN, termRows: 46, oldTermRows: 42, gridSource: 'measured' }),
    { action: 'none', reason: 'no-mirror' },
  );
  // no-mirror wins even when gridSource is itself garbage / measured — mirrorRows is checked first.
  assert.deepEqual(
    growExposedRowsClear({ mirrorRows: null, termRows: 46, oldTermRows: 42, gridSource: 'garbage' }),
    { action: 'none', reason: 'no-mirror' },
  );
});

test('garbage input object entirely -> none/no-mirror, never throws', () => {
  assert.deepEqual(growExposedRowsClear({}), { action: 'none', reason: 'no-mirror' });
  assert.deepEqual(growExposedRowsClear(undefined), { action: 'none', reason: 'no-mirror' });
  assert.deepEqual(growExposedRowsClear(null), { action: 'none', reason: 'no-mirror' });
});

// --- Source-extraction wiring checks (public/index.html) ------------------------------------
// _fitTerminalPreservingViewport is a giant function embedded in the monolithic client file,
// not extractable to a standalone node module — so the "no frame required" claim is proven
// STRUCTURALLY here (the call site lives inside the FIT function, which takes no frame/msg
// argument, not inside the state-sync frame handler) rather than by driving the real function.
// What IS proven behaviorally, above: growExposedRowsClear's decision table, including that a
// measured grow's 'clear' verdict carries the exact orphanRowsToClear span. What is proven
// structurally, below: (a) the fit-time rows-only branch contains no term.clear()/ED and does
// write CUP+EL(2) on a 'clear' verdict; (b) that branch lives inside _fitTerminalPreservingViewport
// itself (no frame/msg parameter in scope) — the case today's frame-time-only clear cannot reach;
// (c) the pre-existing cols-narrowing branch is untouched — still contains its own
// term.clear() and issues its own reflow request, unchanged.
const root = path.join(__dirname, '..');
const clientSource = readDashboardClientSource(path.join(__dirname, '..'));

function extractFunctionBody(source, name) {
  const marker = `function ${name}(`;
  const idx = source.indexOf(marker);
  if (idx === -1) return '';
  const braceStart = source.indexOf('{', idx);
  if (braceStart === -1) return '';
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  return '';
}

// Extract the smallest brace-balanced block whose opening `{` is the first one at-or-after
// `marker` in `source`. Used to pull out a specific `if (...) { ... }` block by a unique
// substring drawn from its own condition, rather than the whole enclosing function.
function extractBlockAt(source, marker) {
  const idx = source.indexOf(marker);
  if (idx === -1) return '';
  const braceStart = source.indexOf('{', idx);
  if (braceStart === -1) return '';
  let depth = 0;
  for (let i = braceStart; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  return '';
}

const fitFnBody = extractFunctionBody(clientSource, '_fitTerminalPreservingViewport');
const rowsBranch = extractBlockAt(
  clientSource,
  "s.term.cols === oldCols && s.term.rows !== oldRows) {",
);
const colsBranch = extractBlockAt(
  clientSource,
  "s.term.cols < oldCols && s.term.cols >= CTM_AGENT_MIN_FIT_COLS",
);

test('_fitTerminalPreservingViewport is present and non-empty (loud fail if renamed)', () => {
  assert.notEqual(fitFnBody, '', 'extractFunctionBody found nothing — _fitTerminalPreservingViewport was renamed/removed');
  // No frame/msg parameter: the fit path that wires growExposedRowsClear in is NOT the
  // state-sync frame-application path, so its 'clear' verdict cannot depend on a frame arriving.
  assert.match(clientSource, /function _fitTerminalPreservingViewport\(s, sessionId, opts\)/);
});

test('the rows-only branch lives inside the FIT function, not a frame handler', () => {
  assert.notEqual(rowsBranch, '', 'rows-only branch not found — check the marker text');
  assert.ok(fitFnBody.includes(rowsBranch.slice(0, 60)), 'rows-only branch is not inside _fitTerminalPreservingViewport');
});

test('a clear verdict drives CUP+EL(2), not ED, and growExposedRowsClear is referenced', () => {
  assert.match(rowsBranch, /growExposedRowsClear/);
  assert.match(rowsBranch, /;1H\\x1b\[2K/); // per-row CUP + EL(2) reconstruction, same shape as _clearRowsAnsi
  assert.doesNotMatch(rowsBranch, /\\x1b\[2?J/); // no ED (\x1b[J / \x1b[2J) anywhere in this branch
});

test('the rows-only branch never calls term.clear()', () => {
  assert.notEqual(rowsBranch, '');
  assert.doesNotMatch(rowsBranch, /\bterm\.clear\(\)/);
});

test('an unmeasured outcome is reported as the verbatim string skipped-unmeasured', () => {
  assert.match(rowsBranch, /'skipped-' \+ verdict\.reason/);
  // growExposedRowsClear's own unmeasured reason is exactly 'unmeasured' (proven behaviorally
  // above), so 'skipped-' + reason produces the verbatim 'skipped-unmeasured' the check requires.
});

test('the pre-existing cols-narrowing branch is untouched — still term.clear() + redraw:true', () => {
  assert.notEqual(colsBranch, '', 'cols-narrowing branch not found — check the marker text');
  assert.match(colsBranch, /_runTerminalMutation\(s, 'agent-grid-narrowed-clear', \(\) => s\.term\.clear\(\)\)/);
  assert.match(colsBranch, /redraw: true/);
  assert.doesNotMatch(colsBranch, /growExposedRowsClear/); // the two branches stay independent
});

test('fit-time path references growExposedRowsClear exactly once (single call site, inside the rows-GROW branch only)', () => {
  const occurrences = (clientSource.match(/growExposedRowsClear\(/g) || []).length;
  assert.equal(occurrences, 1, 'expected exactly one growExposedRowsClear( call site in public/index.html');
});

test('no double reflow: the rows-branch reflow send is gated on _fromDeferredApply, between the growExposedRowsClear call and _sendTerminalRestoreRequest', () => {
  // _applyPendingStreamResize (the deferred-stream-apply path) already sends its OWN reflow
  // request right after calling _fitTerminalPreservingViewport with opts._fromDeferredApply:
  // true, whenever dims changed and the fit wasn't a cols-narrowing -- exactly the case a
  // rows-only grow/shrink falls into. If this branch ALSO sent a reflow request unconditionally,
  // a deferred rows-only apply would fire two reflow requests (two potential PTY SIGWINCHes when
  // redraw resolves true) -- the duplicate-re-emit hazard this branch's own comment exists
  // to avoid. Pin the guard structurally: growExposedRowsClear call site (loud fail if missing/
  // renamed), then somewhere before the reflow send, a `_fromDeferredApply` check.
  const growIdx = rowsBranch.indexOf('growExposedRowsClear(');
  assert.notEqual(growIdx, -1, 'growExposedRowsClear( not found in the rows-only branch');
  const restoreIdx = rowsBranch.indexOf('_sendTerminalRestoreRequest(', growIdx);
  assert.notEqual(restoreIdx, -1, '_sendTerminalRestoreRequest( not found after growExposedRowsClear( in the rows-only branch');
  const between = rowsBranch.slice(growIdx, restoreIdx);
  assert.match(between, /_fromDeferredApply/, 'no _fromDeferredApply guard found between growExposedRowsClear and the reflow send -- double-reflow risk on the deferred-apply path');
  // The clear + diag (growExposedRowsClear call itself, the CUP+EL2 write, and the
  // grow-exposed-clear send) must NOT be gated behind _fromDeferredApply -- the deferred-apply
  // caller never clears, and the clear is the whole point, on BOTH paths.
  const clearSection = rowsBranch.slice(growIdx, rowsBranch.indexOf("event: 'grow-exposed-clear'", growIdx));
  assert.doesNotMatch(clearSection, /_fromDeferredApply/, 'the grow-exposed clear/diag must run unconditionally, not gated on _fromDeferredApply');
});
