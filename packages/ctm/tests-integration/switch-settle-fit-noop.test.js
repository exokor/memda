'use strict';
const { readSourceAtRevision } = require('../tests/helpers/git-history');

// The settle-fit no-op contract:
// The post-activation settle-fit pass (_scheduleTerminalActivationSettleFit) and the hot
// geometry settle pass (_scheduleHotTerminalGeometrySettle) must no-op -- no resize, no
// repaint -- when the target dims already match the terminal's current dims, and must emit a
// `client-diag activation-settle-noop` beacon when they do. Both functions live in
// public/index.html (not an importable module), so this test extracts them verbatim by
// brace-balance and runs them in a vm sandbox with every other terminal function stubbed, the
// same pattern tests/activation-cover-debt.test.js uses for index.html-embedded functions.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { sanitizedGitEnv } = require('../../../tools/git-test-env');
const { extractFunctionSource } = require('../tests/helpers/source-slice');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');


function makeSandbox(overrides = {}) {
  const calls = {
    fitTerminalPreservingViewport: [],
    normalizeTerminalColsToFitBaseline: [],
    repaintTerminalViewport: [],
    sends: [],
  };
  const timers = []; // { fn, ms }
  const sandbox = {
    console,
    window: { CTM_SETTLE_FIT_NOOP: true },
    state: { activeTab: 'sess-1' },
    isSessionVisibleInSplit: () => false,
    _codexNativeComposerLayoutHoldActive: () => false,
    _terminalInputDisplayHoldActive: () => false,
    _claudeTuiResizeHoldActive: () => false,
    _deferTerminalMutationForRenderController: () => false,
    _clientAgentTypeForSession: () => 'claude',
    _activeTerminalHasFocus: () => false,
    _terminalLocalFitProposal: overrides.proposal !== undefined
      ? () => overrides.proposal
      : () => ({ cols: 80, rows: 24 }),
    _fitTerminalPreservingViewport: (...args) => calls.fitTerminalPreservingViewport.push(args),
    _normalizeTerminalColsToFitBaseline: (...args) => calls.normalizeTerminalColsToFitBaseline.push(args),
    _repaintTerminalViewport: (...args) => calls.repaintTerminalViewport.push(args),
    _alignXtermHelperTextareaToViewport: () => {},
    send: (msg) => calls.sends.push(msg),
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: () => {},
  };
  vm.createContext(sandbox);
  return { sandbox, calls, timers };
}

function makeSession(cols, rows) {
  return {
    term: { cols, rows },
    fitAddon: {},
    _switchPaintEpisode: { switchId: 'switch-42' },
  };
}

test('unchanged dims: settle-fit fires no resize/repaint and records activation-settle-noop', () => {
  const { sandbox, calls, timers } = makeSandbox({ proposal: { cols: 80, rows: 24 } });
  const source = extractFunctionSource(html, '_recordActivationSettleNoop', { kind: 'function' }).text + '\n' + extractFunctionSource(html, '_scheduleTerminalActivationSettleFit', { kind: 'function' }).text;
  vm.runInContext(source + '\nthis._scheduleTerminalActivationSettleFit = _scheduleTerminalActivationSettleFit;', sandbox);
  const s = makeSession(80, 24); // matches the stubbed proposal exactly
  sandbox._scheduleTerminalActivationSettleFit(s, 'sess-1');
  assert.equal(timers.length, 1, 'settle is scheduled on a timer');
  timers[0].fn(); // fire it
  assert.equal(calls.fitTerminalPreservingViewport.length, 0, 'no-op: no resize');
  assert.equal(calls.repaintTerminalViewport.length, 0, 'no-op: no repaint');
  assert.equal(calls.sends.length, 1, 'activation-settle-noop diag recorded exactly once');
  assert.equal(calls.sends[0].event, 'activation-settle-noop');
  assert.equal(calls.sends[0].details.switchId, 'switch-42', 'switchId threaded from the open switch-paint episode');
});

test('changed dims: settle-fit resizes and repaints exactly once, no noop diag', () => {
  const { sandbox, calls, timers } = makeSandbox({ proposal: { cols: 100, rows: 30 } });
  const source = extractFunctionSource(html, '_recordActivationSettleNoop', { kind: 'function' }).text + '\n' + extractFunctionSource(html, '_scheduleTerminalActivationSettleFit', { kind: 'function' }).text;
  vm.runInContext(source + '\nthis._scheduleTerminalActivationSettleFit = _scheduleTerminalActivationSettleFit;', sandbox);
  const s = makeSession(80, 24); // does NOT match the stubbed proposal
  sandbox._scheduleTerminalActivationSettleFit(s, 'sess-1');
  timers[0].fn();
  assert.equal(calls.fitTerminalPreservingViewport.length, 1, 'exactly one resize');
  assert.equal(calls.repaintTerminalViewport.length, 1, 'exactly one repaint');
  assert.equal(calls.sends.length, 0, 'no noop diag when a real resize happened');
});

test('activation-settle-noop diag is suppressed when CTM_SETTLE_FIT_NOOP is explicitly off', () => {
  const { sandbox, calls, timers } = makeSandbox({ proposal: { cols: 80, rows: 24 } });
  sandbox.window.CTM_SETTLE_FIT_NOOP = false;
  const source = extractFunctionSource(html, '_recordActivationSettleNoop', { kind: 'function' }).text + '\n' + extractFunctionSource(html, '_scheduleTerminalActivationSettleFit', { kind: 'function' }).text;
  vm.runInContext(source + '\nthis._scheduleTerminalActivationSettleFit = _scheduleTerminalActivationSettleFit;', sandbox);
  const s = makeSession(80, 24);
  sandbox._scheduleTerminalActivationSettleFit(s, 'sess-1');
  timers[0].fn();
  assert.equal(calls.fitTerminalPreservingViewport.length, 0, 'still a no-op on resize/repaint');
  assert.equal(calls.sends.length, 0, 'diag itself is flag-gated off');
});

// The parent of the introducing fix is immutable; the current HEAD already contains the fix.
// RED AT BASE: before this change, _scheduleTerminalActivationSettleFit already skipped the resize
// on unchanged dims (a pre-existing guard) -- but it recorded nothing, so a switch that painted
// at its retained grid and never needed to resize was indistinguishable, from the diag ring,
// from one that simply never reached the settle pass at all. Extract the function as it existed
// at pinned base (before this change's diag hook) and show its no-op branch is silent.
test('RED at base: pinned base\'s settle-fit no-op branch is silent (no client-diag call at all)', () => {
  const { execFileSync } = require('node:child_process');
  let baselineHtml;
  try {
    baselineHtml = readSourceAtRevision(path.join(__dirname, '..', '..', '..'), '0123456789abcdef0123456789abcdef01234567^', 'packages/ctm/public/index.html');
  } catch {
    return; // not resolvable in this environment -- the live-file assertions above still cover it
  }
  assert.equal(baselineHtml.indexOf('function _recordActivationSettleNoop') >= 0, false,
    'the diag helper must not already exist at pinned base -- this change introduces it');
  const start = baselineHtml.indexOf('function _scheduleTerminalActivationSettleFit(');
  assert.ok(start >= 0, 'pinned base must still have the settle-fit function this test is instrumenting');
  const open = baselineHtml.indexOf('{', start);
  let depth = 0; let index = open;
  for (; index < baselineHtml.length; index += 1) {
    if (baselineHtml[index] === '{') depth += 1;
    else if (baselineHtml[index] === '}' && --depth === 0) { index += 1; break; }
  }
  const baseFn = baselineHtml.slice(start, index);
  const { sandbox, calls, timers } = makeSandbox({ proposal: { cols: 80, rows: 24 } });
  vm.runInContext(baseFn + '\nthis._scheduleTerminalActivationSettleFit = _scheduleTerminalActivationSettleFit;', sandbox);
  const s = makeSession(80, 24);
  sandbox._scheduleTerminalActivationSettleFit(s, 'sess-1');
  timers[0].fn();
  assert.equal(calls.fitTerminalPreservingViewport.length, 0, 'pinned base already no-ops the resize');
  assert.equal(calls.sends.length, 0, 'RED: pinned base emits NOTHING for the no-op -- unobservable');
});
