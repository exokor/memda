'use strict';

// Unit tests for the pure row-shape builders and routing guards
// extracted out of server.js in lib/geometry-diagnostic-rows.js. Nothing here touches a live
// server, socket, or db -- every function under test is side-effect-free given its inputs (or,
// for the two oscillation-counter helpers, mutates only the plain object passed in).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');
const {
  buildPtyResizeAppliedDetail,
  incrementForcedConvergenceOscillation,
  resetForcedConvergenceOscillation,
} = require('../lib/geometry-diagnostic-rows');
const { noteWorkerLoopLag, buildRollupExtras } = require('../lib/state-sync/worker-loop-lag-state');

test('buildPtyResizeAppliedDetail: shapes site/cols/rows and omits intent when absent', () => {
  assert.deepStrictEqual(
    buildPtyResizeAppliedDetail({ site: 'forced-convergence', cols: 120, rows: 40 }),
    { site: 'forced-convergence', cols: 120, rows: 40 },
  );
});

test('buildPtyResizeAppliedDetail: carries intent when given, clamps negative/garbage dims to 0', () => {
  assert.deepStrictEqual(
    buildPtyResizeAppliedDetail({ site: 'resume-evidence-probe', cols: -5, rows: NaN, intent: 'probe' }),
    { site: 'resume-evidence-probe', cols: 0, rows: 0, intent: 'probe' },
  );
});

test('buildPtyResizeAppliedDetail: falls back to "unknown" for a missing site', () => {
  const detail = buildPtyResizeAppliedDetail({ cols: 80, rows: 24 });
  assert.strictEqual(detail.site, 'unknown');
});

test('forced-convergence oscillation: increments per call, starting from 0', () => {
  const session = {};
  assert.strictEqual(incrementForcedConvergenceOscillation(session), 1);
  assert.strictEqual(incrementForcedConvergenceOscillation(session), 2);
  assert.strictEqual(incrementForcedConvergenceOscillation(session), 3);
});

test('forced-convergence oscillation: reset zeroes the counter for the next lease lifecycle', () => {
  const session = { _geometryForcedConvergenceOscillation: 4 };
  resetForcedConvergenceOscillation(session);
  assert.strictEqual(session._geometryForcedConvergenceOscillation, 0);
  assert.strictEqual(incrementForcedConvergenceOscillation(session), 1);
});

test('incrementForcedConvergenceOscillation: no-ops (returns 0) without a session', () => {
  assert.strictEqual(incrementForcedConvergenceOscillation(null), 0);
});

// normalizeVisibility
// RecordSource/computeHiddenForMs and the two contradiction-expiry diagnostics they fed are
// deleted along with lib/client-visibility.js -- the server infers nothing about a client any
// more, so there is no "record source" to attribute a contradiction to.
test('the contradiction-expiry helpers are not re-exported', () => {
  const mod = require('../lib/geometry-diagnostic-rows');
  assert.equal(Object.hasOwn(mod, 'normalizeVisibilityRecordSource'), false);
  assert.equal(Object.hasOwn(mod, 'computeHiddenForMs'), false);
});

// The skip guard (`shouldSkipSetVisibilitySend`) is REVERTED. It skipped
// on `ownsLineage && !hasLiveHeadless`, but `hasLiveHeadless` is isHostedHeadlessLive (live
// adapter AND `_headlessReady !== false`) while the router only drops the message when
// postHeadlessMessage finds no host -- so in the resume/bootstrap window where the host exists and
// its channel works but the mirror is not yet marked ready, a set-visibility that WOULD have been
// delivered was suppressed instead. Nothing re-sends on `markHeadlessReady(true)`, so the worker
// kept its creation-time visibility belief until the next key change -- a stale hidden/background
// belief on exactly the path where the `hidden` gate suppresses keystroke echo. This pin keeps the
// revert honest: the module must export no such helper, and `_sendStateSyncVisibility` must have
// no skip guard at all (it is the visibility-key sweep and the restore-hold-release site).
test('the set-visibility skip guard is gone from the module and from _sendStateSyncVisibility', () => {
  assert.equal(
    Object.hasOwn(require('../lib/geometry-diagnostic-rows'), 'shouldSkipSetVisibilitySend'),
    false,
    'the guard must not be re-exported',
  );
  const serverSource = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  assert.equal(serverSource.includes('shouldSkipSetVisibilitySend'), false,
    'server.js must not reference the reverted guard');
  const body = extractFunctionSource(serverSource, '_sendStateSyncVisibility', { kind: 'function' }).text;
  assert.match(body, /headlessWorker\.postMessage\(/, 'it still posts set-visibility');
  assert.equal(/\breturn;/.test(body.replace("if (!id) return;", '')), false,
    'no early return other than the empty-id guard -- every running session is re-messaged');
});

// buildRollupExtras is the typing-latency-rollup's getRollupExtras hook -- it turns the
// caller's already-fetched `_loadPressure.getStatus()` result into the {workerLoopMaxMs,
// host:{loadPerCore, elu, ctxSwitchRate}} shape lib/typing-interaction-trace.js reads. Before this
// change it read `loadStatus.load` (a key load-pressure.js's state object has never had -- the real
// fields live under `.inputs` / the top-level `ctxSwitchRate` mirror), so
// loadPerCore/elu/ctxSwitchRate were silently always 0 in the rollup. This pins the fix.
test('buildRollupExtras reads loadPerCore/elu from loadStatus.inputs, not .load', () => {
  const loadStatus = {
    inputs: { loadPerCore: 1.4, elu: 0.6, involuntaryContextSwitchRate: 900 },
    ctxSwitchRate: 900,
  };
  const extras = buildRollupExtras(loadStatus);
  assert.equal(extras.host.loadPerCore, 1.4);
  assert.equal(extras.host.elu, 0.6);
});

test('buildRollupExtras.host.ctxSwitchRate reads the top-level mirror', () => {
  const extras = buildRollupExtras({ inputs: {}, ctxSwitchRate: 640 });
  assert.equal(extras.host.ctxSwitchRate, 640);
});

test('buildRollupExtras is all-zero for a missing/empty loadStatus (never throws)', () => {
  assert.deepStrictEqual(buildRollupExtras(null).host, { loadPerCore: 0, elu: 0, ctxSwitchRate: 0 });
  assert.deepStrictEqual(buildRollupExtras({}).host, { loadPerCore: 0, elu: 0, ctxSwitchRate: 0 });
});

test('buildRollupExtras.workerLoopMaxMs still reflects the last noted worker-loop-lag sample', () => {
  noteWorkerLoopLag({ maxMs: 250, p99Ms: 180, opQueueDepth: 3 });
  const extras = buildRollupExtras({ inputs: {}, ctxSwitchRate: 0 });
  assert.equal(extras.workerLoopMaxMs, 250);
});

// Every `pty-resize-applied` row must name its caller.
// Scans server.js and lib/**/*.js (comments/strings masked) for each call of the sole mirror writer
// and asserts its argument list carries `site:`. The function's own definition is skipped by the
// preceding `function ` keyword; no pass-through wrapper or opts-forwarding call exists today, so
// there is deliberately no allow-entry -- a future forwarding caller must be added here by name.
test('every _applyPrimaryPtyResize call names its site', () => {
  const { maskStringsAndComments, readLogicalSource } = require('./helpers/source-slice');
  const root = path.join(__dirname, '..');
  const serverEntry = path.join(root, 'server.js');
  const files = [serverEntry];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.js')) files.push(full);
    }
  };
  walk(path.join(root, 'lib'));
  let calls = 0;
  const unnamed = [];
  for (const file of files) {
    // server.js is a split loader: scan the logical program it composes, attributed below
    // (via path.relative) to the 'server.js' entry path it is named by.
    const text = file === serverEntry
      ? readLogicalSource('packages/ctm/server.js')
      : fs.readFileSync(file, 'utf8');
    const masked = maskStringsAndComments(text);
    const re = /\b_applyPrimaryPtyResize\s*\(/g;
    let m;
    while ((m = re.exec(masked))) {
      if (/function\s+$/.test(masked.slice(0, m.index))) continue;
      let depth = 1; let i = re.lastIndex;
      while (i < masked.length && depth > 0) {
        if (masked[i] === '(') depth += 1; else if (masked[i] === ')') depth -= 1;
        i += 1;
      }
      calls += 1;
      if (!/\bsite\s*:/.test(text.slice(re.lastIndex, i))) {
        unnamed.push(`${path.relative(root, file)}:${text.slice(0, m.index).split('\n').length}`);
      }
    }
  }
  assert.ok(calls >= 10, `scan found the known call sites (saw ${calls})`);
  assert.deepEqual(unnamed, [], 'calls without a site: option');
});
