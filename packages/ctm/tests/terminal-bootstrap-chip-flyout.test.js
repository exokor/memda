'use strict';

// The resume chip and
// the flyout it expands into disagreed. The chip text goes through the budget-aware pure
// predicate `terminalBootstrapChipState` (public/js/terminal-bootstrap-client.js), but
// _renderResumeChipFlyout keyed BOTH its copy and its Retry button off bare
// `_terminalBootstrapRetryable` -- so mid-ladder the chip said "Synchronizing terminal…" while
// the flyout said "Terminal synchronization paused. Retry the current session route." and offered
// a manual Retry that restarts a ladder already retrying on its own.
//
// Drives the REAL _renderResumeChipFlyout (public/js/terminal/runtime-20.js) against a minimal
// fake DOM -- the copy and the button are the contract, so assert them, not the source text.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const root = path.join(__dirname, '..');
const runtime20 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-20.js'), 'utf8');
const bootstrapClient = require('../public/js/terminal-bootstrap-client');

function fakeElement(className) {
  const el = {
    className: className || '',
    textContent: '',
    innerHTML: '',
    children: [],
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {} },
    appendChild(child) { this.children.push(child); return child; },
    querySelector(selector) {
      const wanted = String(selector).replace(/^\./, '');
      const walk = (node) => {
        for (const child of node.children) {
          if (String(child.className).split(/\s+/).includes(wanted)) return child;
          const deep = walk(child);
          if (deep) return deep;
        }
        return null;
      };
      return walk(this);
    },
  };
  return el;
}

function renderFlyout(session) {
  const chip = fakeElement('resume-chip');
  const flyout = fakeElement('resume-chip-flyout');
  chip.appendChild(flyout);
  const context = {
    window: {
      TerminalBootstrapClient: bootstrapClient,
      TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5,
      ResumeState: { STATES: { STALLED: 'stalled', SPAWNING: 'spawning' } },
    },
    document: { createElement: (tag) => fakeElement(tag === 'button' ? 'snapshot-loading-btn' : '') },
    _resumeLoadingText: () => 'resume copy',
    _retryTerminalBootstrapFromUi: () => true,
    _retryBlockedResume: () => {},
    _startFreshSessionForResumeLoading: () => {},
    Number, String, Boolean, Array, Math,
  };
  vm.runInNewContext(
    `${extractFunctionSource(runtime20, '_renderResumeChipFlyout', { kind: 'function' }).text}\n`
    + 'this.render = _renderResumeChipFlyout;',
    context,
  );
  context.render(session, chip, { state: 'spawning' });
  const detail = flyout.querySelector('.resume-chip-flyout-text');
  const buttons = (flyout.querySelector('.resume-chip-actions') || { children: [] }).children;
  return { detail, buttonLabels: buttons.map((b) => b.textContent) };
}

test('mid-ladder the flyout narrates progress and offers NO Retry (matching the chip)', () => {
  const s = { _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 2 };
  const chip = bootstrapClient.terminalBootstrapChipState({
    retryable: true, retryCount: 2, budget: 5,
  });
  assert.equal(chip.exhausted, false, 'precondition: the chip is mid-ladder');

  const { detail, buttonLabels } = renderFlyout(s);
  assert.equal(detail.textContent, 'Synchronizing the current terminal route…',
    'the flyout must not claim "paused" while the ladder is still retrying');
  assert.equal(buttonLabels.includes('Retry'), false,
    'no manual Retry mid-ladder -- it would restart a budget that is already climbing');
});

test('once the budget is exhausted the flyout says paused and offers Retry', () => {
  const s = { _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 5 };
  const chip = bootstrapClient.terminalBootstrapChipState({
    retryable: true, retryCount: 5, budget: 5,
  });
  assert.equal(chip.exhausted, true, 'precondition: the chip is exhausted');

  const { detail, buttonLabels } = renderFlyout(s);
  assert.equal(detail.textContent, 'Terminal synchronization paused. Retry the current session route.');
  assert.equal(buttonLabels.includes('Retry'), true,
    'the exhausted state is exactly when the manual Retry affordance belongs');
});

test('a merely-pending bootstrap (no failure yet) narrates progress, no Retry', () => {
  const { detail, buttonLabels } = renderFlyout({ _terminalBootstrapPending: true });
  assert.equal(detail.textContent, 'Synchronizing the current terminal route…');
  assert.equal(buttonLabels.includes('Retry'), false);
});

test('with no bootstrap trouble at all the flyout falls back to the resume copy', () => {
  const { detail } = renderFlyout({});
  assert.equal(detail.textContent, 'resume copy');
});

// The flyout is the
// chip's own detail expansion, so when the hub already knows the box is restarting the detail names
// the box and explains the wait -- and offers NO Retry, because a box coming back on its own is not
// a ladder worth restarting by hand (the same reason the case above keeps Retry exhausted-only).
//
// Driven through the real store, not a stub: the hub's machine fact reaches this path as
// refreshSessionMachineChips -> TerminalBootstrapClient.noteMachineHealth (session-commands.js is
// size-frozen, so the per-session store lives in the module), and the flyout hands the predicate the
// same `s._id` the chip beside it uses. Nothing below reaches past the module's public API.
const SESSION_ID = 'box-a-sess';
const noteRestartingBox = () => bootstrapClient.noteMachineHealth(SESSION_ID, {
  machine: 'm1', name: 'box-a', health: 'restarting',
});

test('a pending bootstrap on a restarting box names the box and offers no Retry', () => {
  bootstrapClient._resetMachineHealth();
  assert.equal(noteRestartingBox(), true, 'precondition: the frame fact was recorded');
  const { detail, buttonLabels } = renderFlyout(
    { _id: SESSION_ID, _terminalBootstrapPending: true, _terminalBootstrapRetryCount: 1 },
  );
  assert.equal(detail.textContent,
    'box-a is restarting for an update. The terminal reconnects when it is back.');
  assert.equal(buttonLabels.includes('Retry'), false,
    'a planned restart is not a failed ladder; the box reconnects on its own');
});

test('a retryable mid-ladder attempt on a restarting box reads the same way', () => {
  bootstrapClient._resetMachineHealth();
  noteRestartingBox();
  const { detail, buttonLabels } = renderFlyout(
    { _id: SESSION_ID, _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 1 },
  );
  assert.equal(detail.textContent,
    'box-a is restarting for an update. The terminal reconnects when it is back.');
  assert.equal(buttonLabels.includes('Retry'), false);
});

test('a box the hub has not named is the module\'s own word, never its machine id', () => {
  bootstrapClient._resetMachineHealth();
  // A row with a machine but no display name is what the hub sends for a box it has
  // not labelled yet; with no CTMMachineLabel global the module's own word ("a machine") stands in.
  bootstrapClient.noteMachineHealth(SESSION_ID, { machine: 'm9', health: 'restarting' });
  const { detail } = renderFlyout(
    { _id: SESSION_ID, _terminalBootstrapPending: true, _terminalBootstrapRetryCount: 1 },
  );
  assert.equal(detail.textContent,
    'a machine is restarting for an update. The terminal reconnects when it is back.');
});

test('a reachable box, and no machine fact at all, keep the generic narration', () => {
  bootstrapClient._resetMachineHealth();
  bootstrapClient.noteMachineHealth(SESSION_ID, { machine: 'm1', name: 'box-a', health: 'reachable' });
  const reachable = renderFlyout(
    { _id: SESSION_ID, _terminalBootstrapPending: true, _terminalBootstrapRetryCount: 1 },
  );
  assert.equal(reachable.detail.textContent, 'Synchronizing the current terminal route…');

  bootstrapClient._resetMachineHealth();
  const local = renderFlyout(
    { _id: SESSION_ID, _terminalBootstrapPending: true, _terminalBootstrapRetryCount: 1 },
  );
  assert.equal(local.detail.textContent, 'Synchronizing the current terminal route…');
});

// The
// resolving state itself -- the fix for the unbounded "⚠ Synchronizing terminal…". The chip is
// cleared only by a server reply or a view departure, so a latch with nothing left in flight sat on
// the spinner forever; `_terminalBootstrapChipResolvedText` (public/js/terminal/runtime-23.js) is
// the clock that ends it. It is a pure state machine over the session object plus its `now`
// argument: no DOM, no timer, no wall-clock, no browser. These tests drive it through `now` so the
// budget boundary is exact instead of raced.
//
// runtime-23.js is a classic script, so loading the whole file once puts its top-level const and
// both functions (the state machine and its copy) into the vm context -- the same shape the flyout
// block above uses, just for a file whose unit is the module rather than one function. Nothing in
// production is changed to make this reachable: runtime-20.js's `typeof` guards stay exactly as
// they are.
const runtime23 = fs.readFileSync(path.join(root, 'public', 'js', 'terminal', 'runtime-23.js'), 'utf8');

// Stand-in for runtime-13.js's TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS. Its whole contract here is
// "a mapped reason returns copy, an unmapped one returns '' so the caller keeps its generic line".
const reasonLabel = (s) => (String(s?._terminalBootstrapFailureReason || '') === 'restore-timeout'
  ? 'Restore timed out — retry' : '');

function loadResolvedText() {
  const context = {
    window: { TerminalBootstrapClient: bootstrapClient, TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5 },
    _terminalBootstrapFailureReasonLabel: reasonLabel,
    Number, String, Boolean, Math, WeakMap, Date, Object, Array,
  };
  vm.runInNewContext(
    `${runtime23}\n`
    + 'this.resolvedText = typeof _terminalBootstrapChipResolvedText === \'function\' ? '
    + '_terminalBootstrapChipResolvedText : null;\n'
    + 'this.stallText = typeof _terminalBootstrapChipStallText === \'function\' ? '
    + '_terminalBootstrapChipStallText : null;',
    context,
  );
  return context;
}

test('a stalled latch is silent before the budget and reason-bearing at it', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  assert.equal(typeof resolvedText, 'function', 'runtime-23.js must define the resolving state');
  const s = {
    _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 0,
    _terminalBootstrapFailureReason: 'restore-timeout',
  };
  assert.equal(resolvedText(s, 1_000), '', 'the first observation stamps the clock and stays silent');
  assert.equal(resolvedText(s, 10_999), '', 'one millisecond short of the budget is still silent');
  assert.equal(resolvedText(s, 11_000), 'Restore timed out — retry', 'at the budget the reason shows');
});

test('an in-flight wait never resolves (the guard against a false error)', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  const pending = {
    _terminalBootstrapPending: true, _terminalBootstrapFailureReason: 'restore-timeout',
  };
  assert.equal(resolvedText(pending, 1_000), '');
  assert.equal(resolvedText(pending, 999_999), '',
    'a request awaiting its reply is bounded by its own deadline, never called "resolved"');
  const ladder = {
    _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 2,
    _terminalBootstrapRetryTimer: 4242, _terminalBootstrapFailureReason: 'restore-timeout',
  };
  assert.equal(resolvedText(ladder, 1_000), '');
  assert.equal(resolvedText(ladder, 999_999), '', 'a scheduled rung still owns the wait');
  const awaiting = {
    _terminalBootstrapRetryable: true, _terminalBootstrapAwaitingLive: { socketGeneration: 1 },
    _terminalBootstrapFailureReason: 'restore-timeout',
  };
  assert.equal(resolvedText(awaiting, 1_000), '');
  assert.equal(resolvedText(awaiting, 999_999), '', 'a bounded 60 s wake wait still owns the wait');
});

test('a restarting box and an exhausted budget keep their own existing copy', () => {
  const { resolvedText } = loadResolvedText();
  bootstrapClient._resetMachineHealth();
  assert.equal(bootstrapClient.noteMachineHealth(SESSION_ID, {
    machine: 'm1', name: 'box-a', health: 'restarting',
  }), true, 'precondition: the frame fact was recorded');
  const restarting = {
    _id: SESSION_ID, _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 1,
  };
  assert.equal(resolvedText(restarting, 1_000), '');
  assert.equal(resolvedText(restarting, 999_999), '',
    'already names a planned restart; the resolving state must not overrule it');

  bootstrapClient._resetMachineHealth();
  const exhausted = { _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 5 };
  assert.equal(resolvedText(exhausted, 1_000), '');
  assert.equal(resolvedText(exhausted, 999_999), '',
    'the exhausted chip already has its own terminal text');
});

test('the clock drops when the wait stops being stalled, so a fresh episode restarts it', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  const s = {
    _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 0,
    _terminalBootstrapFailureReason: 'restore-timeout',
  };
  assert.equal(resolvedText(s, 1_000), '');
  assert.equal(resolvedText(s, 11_000), 'Restore timed out — retry');
  // The wait stops being stalled: a request goes back in flight, so the episode's clock is dropped.
  s._terminalBootstrapPending = true;
  assert.equal(resolvedText(s, 12_000), '', 'in flight again: silent, and the old episode is forgotten');
  s._terminalBootstrapPending = false;
  // A fresh stall must not inherit the old stamp: it is silent for another full budget.
  assert.equal(resolvedText(s, 20_000), '', 'a fresh episode re-stamps the clock');
  assert.equal(resolvedText(s, 29_999), '', 'still inside the new budget');
  assert.equal(resolvedText(s, 30_000), 'Restore timed out — retry', 'and resolves a budget after the new stamp');
});

test('the resolved copy names a parked session and never invents a reason', () => {
  const { stallText } = loadResolvedText();
  assert.equal(typeof stallText, 'function', 'runtime-23.js must define the resolved copy');
  assert.equal(stallText({ _terminalBootstrapFailureReason: 'restore-deferred' }),
    'Session is parked — press Resume');
  assert.equal(stallText({ _restoreDeferred: true }), 'Session is parked — press Resume');
  assert.equal(stallText({ _terminalBootstrapFailureReason: 'no-such-reason' }),
    'No terminal route yet — Retry', 'an unmapped reason keeps the generic fallback, never the raw token');
});

// ------------------------------------------------------------------------------------------------
// The deferred wake that FAILED: the resolver's 60 s awaiting-live wait is only
// legitimate while the box is genuinely coming back. When the wake FAILS the server reverts the
// placeholder and states its own verdict -- 54-start-deferred.js sets `_lifecycleState` back to
// 'deferred'/'parked' AND `recordLifecycle._noteWakeRevert` writes `session._wakeFailure = {epoch,
// reason, at}` (reason one of capacity | gate_busy | not_started | restore_error; the row payload
// exposes it as `wakeFailure`, 44-session-payload.js) -- and no `session-wake-ready` ever arrives, so
// the wait can never clear itself and the chip narrated "Synchronizing terminal…" forever. It must
// instead resolve to the reason-bearing text. A GENUINE revival flips the client to 'waking'
// (`session-waking`) / 'live' (`session-wake-ready`) and CLEARS `_wakeFailure`, so it keeps today's
// silence. The predicate lives in the chip module (terminal-bootstrap-client.js
// terminalBootstrapWakeReverted) and is the SAME verdict the sidebar chip reads
// (session-activity-utils.js `deferredWakeChip`), so the two chips can never disagree.
const WAKE_RESOLVE_MS = 10_000;

// The armed-wait shape the `restore-starting` reply leaves behind (index.html
// _clearTerminalBootstrapAttempt + _armTerminalBootstrapAwaitingLive): retryable=true, the
// transitional reason, and the bounded wait still armed.
function armedAwaitingLive(meta) {
  return {
    _restoreDeferred: true,
    _terminalBootstrapRetryable: true, _terminalBootstrapRetryCount: 0,
    _terminalBootstrapFailureReason: 'restore-starting',
    _terminalBootstrapAwaitingLive: { socketGeneration: 1 },
    meta,
  };
}

test('follow-up: an armed wait resolves once the server wakeFailure verdict lands', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  const s = armedAwaitingLive({ lifecycleState: 'deferred', wakeFailure: { reason: 'not_started', at: 1 } });
  assert.equal(resolvedText(s, 1_000), '', 'the first observation stamps the clock and stays silent');
  assert.equal(resolvedText(s, 1_000 + WAKE_RESOLVE_MS), 'Session is parked — press Resume',
    'the server verdict means the wake failed, so the chip names what the box is');
});

test('follow-up: a reverted lifecycle with no verdict still resolves (deferred/parked/degraded)', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  for (const meta of [
    { lifecycleState: 'deferred' },
    { lifecycle_state: 'parked' },
    { lifecycleState: 'degraded' },
  ]) {
    const s = armedAwaitingLive(meta);
    assert.equal(resolvedText(s, 1_000), '');
    assert.equal(resolvedText(s, 1_000 + WAKE_RESOLVE_MS), 'Session is parked — press Resume',
      `a reverted lifecycle (${JSON.stringify(meta)}) is not a wake that can still land`);
  }
});

test('follow-up: a genuine revival keeps today\'s silence on an armed wait', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  for (const life of ['waking', 'live']) {
    const s = armedAwaitingLive({ lifecycleState: life });
    assert.equal(resolvedText(s, 1_000), '');
    assert.equal(resolvedText(s, 999_999), '', `${life} is not a revert; the wait still owns the chip`);
  }
});

test('follow-up: no meta, an empty lifecycle, or an in-flight request keeps the wait legitimate', () => {
  bootstrapClient._resetMachineHealth();
  const { resolvedText } = loadResolvedText();
  assert.equal(resolvedText(armedAwaitingLive(undefined), 999_999), '', 'no meta keeps today\'s behavior');
  assert.equal(resolvedText(armedAwaitingLive({}), 999_999), '', 'an empty meta keeps today\'s behavior');
  assert.equal(resolvedText(armedAwaitingLive({ lifecycleState: '' }), 999_999), '', 'an empty lifecycle is not a verdict');
  const pending = armedAwaitingLive({ lifecycleState: 'deferred' });
  pending._terminalBootstrapPending = true;
  assert.equal(resolvedText(pending, 999_999), '', 'an in-flight request still owns the wait even on a revert');
});

test('follow-up: terminalBootstrapWakeReverted reads the server verdict, and only the verdict', () => {
  const pred = bootstrapClient.terminalBootstrapWakeReverted;
  assert.equal(typeof pred, 'function', 'the chip module must export the shared predicate');
  assert.equal(pred({ wakeFailure: { reason: 'gate_busy' } }), true, 'a wakeFailure object is the server verdict');
  assert.equal(pred({ wake_failure: { reason: 'capacity' } }), true, 'the snake_case spelling is the same verdict');
  assert.equal(pred({ lifecycleState: 'deferred' }), true);
  assert.equal(pred({ lifecycleState: 'degraded' }), true);
  assert.equal(pred({ lifecycleState: 'waking' }), false);
  assert.equal(pred({ lifecycleState: 'live' }), false);
  assert.equal(pred({ lifecycleState: '' }), false);
  // Non-verdicts must be false: a missing/null/non-object meta and an ARRAY `wakeFailure` (never a
  // real verdict object) all keep today's narration.
  assert.equal(pred(null), false);
  assert.equal(pred(undefined), false);
  assert.equal(pred('deferred'), false);
  assert.equal(pred({ wakeFailure: [] }), false, 'an array is not a verdict object');
  assert.equal(pred({ wakeFailure: null }), false);
});

// The transitional reason only matters once the REAL label map (runtime-13.js
// TERMINAL_BOOTSTRAP_FAILURE_REASON_LABELS) is in play: it maps 'restore-starting' -> 'Restoring…',
// which a reverted wake must not echo. The shared `reasonLabel` stub above deliberately maps only
// 'restore-timeout', so this one case loads the same real runtime-23.js with the production labels.
// The two strings are copied verbatim from runtime-13.js:192-193.
function loadResolvedTextWithRealLabels() {
  const context = {
    window: { TerminalBootstrapClient: bootstrapClient, TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5 },
    _terminalBootstrapFailureReasonLabel: (s) => ({
      'restore-starting': 'Restoring…',
      'restore-timeout': 'Restore timed out — retry',
    }[String((s && s._terminalBootstrapFailureReason) || '')] || ''),
    Number, String, Boolean, Math, WeakMap, Date, Object, Array,
  };
  vm.runInNewContext(
    `${runtime23}\n`
    + 'this.stallText = typeof _terminalBootstrapChipStallText === \'function\' ? '
    + '_terminalBootstrapChipStallText : null;\n',
    context,
  );
  return context;
}

test('follow-up: the transitional "Restoring…" reason is dropped once the wake reverted', () => {
  const { stallText } = loadResolvedTextWithRealLabels();
  assert.equal(stallText({ _terminalBootstrapFailureReason: 'restore-starting', meta: { lifecycleState: 'deferred' } }),
    'No terminal route yet — Retry', 'a reverted wake must not echo the transitional reason');
  assert.equal(stallText({ _terminalBootstrapFailureReason: 'restore-starting', meta: { lifecycleState: 'waking' } }),
    'Restoring…', 'a genuine revival keeps the transitional reason');
  assert.equal(stallText({ _terminalBootstrapFailureReason: 'restore-timeout', meta: { lifecycleState: 'deferred' } }),
    'Restore timed out — retry', 'a real reason is still named');
});

// The defensive branch of the reader added in runtime-23.js: with the chip module absent (a
// classic-script load order where TerminalBootstrapClient has not landed yet), reading the verdict
// must fall back to today's narration rather than throw or resolve a wait it cannot judge.
test('follow-up: a missing chip module keeps today\'s narration and never throws', () => {
  const context = {
    window: { TERMINAL_BOOTSTRAP_RETRY_BUDGET: 5 },
    _terminalBootstrapFailureReasonLabel: reasonLabel,
    Number, String, Boolean, Math, WeakMap, Date, Object, Array,
  };
  vm.runInNewContext(
    `${runtime23}\n`
    + 'this.resolvedText = typeof _terminalBootstrapChipResolvedText === \'function\' ? '
    + '_terminalBootstrapChipResolvedText : null;\n',
    context,
  );
  const s = armedAwaitingLive({ lifecycleState: 'deferred', wakeFailure: { reason: 'not_started' } });
  assert.equal(context.resolvedText(s, 1_000), '');
  assert.equal(context.resolvedText(s, 999_999), '',
    'without the module the predicate cannot be read, so the wait stays legitimate');
});
