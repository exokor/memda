// Regression coverage for "screen keeps flashing while a Codex session is running".
//
// _maybeReconcile's Codex branch used to drive a redraw-reflow (PTY SIGWINCH -> full-TUI
// repaint the user SEES) directly. It sat ABOVE the divergence persistence gate, so a
// TRANSIENT caught-up fingerprint divergence — routine during a long-running turn —
// fired a visible reflow at every cooldown expiry (observed live: reflow-requests
// spaced exactly one cooldown apart). The branch is report-only now: it now records one
// 'terminal-render-divergence' client-diag row per (session, site) episode instead of
// sending a reflow. Two invariants pinned here, driving the REAL _maybeReconcile source
// extracted from index.html:
//   1. A transient codex divergence (gone by the next tick) NEVER reports a row —
//      the persistence gate arms/waits for codex exactly like other providers.
//   2. A confirmed divergence still reports exactly one row per episode (no reflow is
//      ever sent); a NEW divergence pair (or reconvergence) opens a new episode.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');

function slice(startAnchor, endAnchor) {
  const start = html.indexOf(startAnchor);
  const end = html.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return html.slice(start, end);
}

// Constants + _reconcileConfirmAction + the full _maybeReconcile body.
const src = slice('const RECONCILE_INFLIGHT_MS', '\n// Exposed for tests/diagnostics');

// The real reconciler module (decide/codexReconcileAction/clientFingerprint).
function loadReconciler() {
  const code = fs.readFileSync(path.join(__dirname, '../public/js/terminal-reconciler.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.TerminalReconciler;
}

function makeHarness() {
  // The codex branch no longer sends a reflow -- it records one
  // 'terminal-render-divergence' row per episode instead. `divergenceRows` replaces
  // `reflows` as the thing every "did it heal" assertion below checks. `_reportTerminalRenderDivergence`
  // is stubbed 1:1 with the old `_sendTerminalRestoreRequest('reflow', ...)` call site (no
  // episode dedup here -- that belongs to the state-sync client test, which drives the
  // real helper) so every existing assertion about WHEN the codex branch fires still holds.
  const divergenceRows = [];
  const reconciles = [];
  let now = 1_000_000;
  const win = { TerminalReconciler: loadReconciler() };
  const factory = new Function(
    'window', 'state', 'Date', 'document',
    'isSessionVisibleInSplit', '_activeTerminalHasFocus', '_terminalInputDraftHasContent',
    '_terminalRecentUserInputActive', '_isClientCodexSession', '_clientAgentTypeForSession',
    '_claudeViewportHasStrandedRightFragment', '_reportTerminalRenderDivergence', '_clearTerminalRenderDivergenceEpisodes',
    '_markRenderStable', '_markRenderUnstable',
    '_reconcileDampingEnabled', '_recordTerminalReconcileProbe',
    src + '\n; return { _maybeReconcile, RECONCILE_DIVERGENCE_CONFIRM_MS, ACTIVATION_RECONCILE_GRACE_MS, CODEX_RECONCILE_REFLOW_COOLDOWN_MS };'
  );
  // A 2-row terminal whose visible text we can flip to control the client fingerprint.
  const term = {
    cols: 80, rows: 2,
    buffer: { active: { viewportY: 0, length: 2, getLine: (i) => ({ translateToString: () => (term._rows[i] || '') }) } },
    _rows: ['hello', 'world'],
  };
  const s = {
    term,
    writer: {},
    _localSeq: '100:1',
    _serverSeq: '100:1',
    _serverFpCols: 80,
    _serverFpRows: 2,
  };
  const state = { activeTab: 'sess-1', sessions: new Map([['sess-1', s]]) };
  const api = factory(
    win, state, { now: () => now }, { hasFocus: () => false },
    () => false,          // isSessionVisibleInSplit
    () => false,          // _activeTerminalHasFocus
    () => false,          // _terminalInputDraftHasContent
    () => false,          // _terminalRecentUserInputActive
    () => true,           // _isClientCodexSession
    () => 'codex',        // _clientAgentTypeForSession
    () => false,          // _claudeViewportHasStrandedRightFragment
    (sess, id, site, trigger) => { divergenceRows.push({ at: now, site, trigger }); return true; }, // _reportTerminalRenderDivergence
    () => {},              // _clearTerminalRenderDivergenceEpisodes
    () => {},             // _markRenderStable
    () => {},             // _markRenderUnstable
    () => false,          // _reconcileDampingEnabled
    () => {}              // _recordTerminalReconcileProbe
  );
  const fpOf = () => win.TerminalReconciler.clientFingerprint(term);
  return {
    s, reflows: divergenceRows, divergenceRows, reconciles, api,
    CONFIRM: api.RECONCILE_DIVERGENCE_CONFIRM_MS,
    GRACE: api.ACTIVATION_RECONCILE_GRACE_MS,
    COOLDOWN: api.CODEX_RECONCILE_REFLOW_COOLDOWN_MS,
    setNow: (t) => { now = t; },
    getNow: () => now,
    tick: () => api._maybeReconcile(s, 'sess-1', 'test'),
    diverge: () => { s._serverFp = 'deadbeef:diverged'; },
    divergeTo: (fp) => { s._serverFp = fp; },
    converge: () => { s._serverFp = fpOf(); },
  };
}

test('transient codex divergence never reflows (arm -> converge clears, no flash)', () => {
  const h = makeHarness();
  h.diverge();
  h.tick();                       // first sight: arms the persistence timer
  assert.equal(h.reflows.length, 0, 'first sight must not reflow');
  h.setNow(h.getNow() + 200);
  h.tick();                       // still inside the confirm window
  assert.equal(h.reflows.length, 0, 'inside the confirm window must not reflow');
  h.converge();
  h.setNow(h.getNow() + h.CONFIRM + 5000);
  h.tick();                       // converged ('ok') — timer cleared
  h.diverge();
  h.tick();                       // a NEW transient must re-confirm from scratch
  assert.equal(h.reflows.length, 0, 'a new transient re-arms, still no reflow');
  assert.equal(h.reconciles.length, 0, 'codex never falls through to a plain reconcile');
});

test('persistent codex divergence still heals: one divergence row after the confirm window', () => {
  const h = makeHarness();
  h.diverge();
  h.tick();                                  // arm
  h.setNow(h.getNow() + h.CONFIRM + 100);
  h.tick();                                  // persisted past the window -> report
  assert.equal(h.divergenceRows.length, 1, 'persistent divergence drives exactly one divergence row');
  assert.equal(h.divergenceRows[0].site, '_maybeReconcile.codex');
  assert.equal(h.s._codexReflowFailStreak, 1, 'a reported divergence still counts toward the fail streak');
  h.setNow(h.getNow() + 3000);
  h.tick();                                  // still diverged, inside cooldown
  assert.equal(h.divergenceRows.length, 1, 'inside the cooldown nothing re-fires');
});

test('non-converging reflows back off exponentially; convergence resets the streak', () => {
  const h = makeHarness();
  h.diverge();
  h.tick();                                       // arm
  h.setNow(h.getNow() + h.CONFIRM + 100);
  h.tick();                                       // reflow #1 (streak 1)
  assert.equal(h.reflows.length, 1);
  // Past the BASE cooldown but inside the doubled window: must skip (the old code
  // re-flashed here forever, once per cooldown).
  h.setNow(h.getNow() + h.COOLDOWN + 1000);
  h.tick();
  assert.equal(h.reflows.length, 1, 'base cooldown alone no longer re-fires after a failed reflow');
  // Past the doubled window: the heal stays alive.
  h.setNow(h.getNow() + h.COOLDOWN + 1000);       // total > 2x cooldown since reflow #1
  h.tick();
  assert.equal(h.reflows.length, 2, 'doubled cooldown elapsed -> retry');
  assert.equal(h.s._codexReflowFailStreak, 2);
  // Convergence resets the streak so the next genuine divergence heals at base cadence.
  // (Step past the 4s reconcile-in-flight debounce armed by reflow #2 first.)
  h.converge();
  h.setNow(h.getNow() + 5000);
  h.tick();
  assert.equal(h.s._codexReflowFailStreak, 0, "converged 'ok' resets the fail streak");
});

test('new codex divergence pair heals despite a stale cooldown from a prior frame', () => {
  const h = makeHarness();
  h.divergeTo('server-fp:first');
  h.tick();                                       // arm first pair
  h.setNow(h.getNow() + h.CONFIRM + 100);
  h.tick();                                       // reflow #1 records first pair
  assert.equal(h.reflows.length, 1);
  assert.ok(h.s._codexReflowDivergeKey.includes('server-fp:first'));

  // A different authoritative frame goes bad shortly after. This is the tab-switch
  // symptom without the tab switch: the old global cooldown must not strand a NEW frame.
  h.setNow(h.getNow() + 5000);                    // past in-flight debounce, still inside base cooldown
  h.divergeTo('server-fp:second');
  h.tick();                                       // changed pair re-arms the persistence window
  assert.equal(h.reflows.length, 1, 'changed pair does not fire on first sight');
  h.setNow(h.getNow() + h.CONFIRM + 100);
  h.tick();                                       // same second pair confirmed -> reflow despite stale cooldown
  assert.equal(h.reflows.length, 2, 'confirmed new pair bypasses the stale cooldown');
  assert.equal(h.s._codexReflowFailStreak, 1, 'new pair resets same-pair fail streak');
  assert.ok(h.s._codexReflowDivergeKey.includes('server-fp:second'));
});

test('moving codex divergence pair re-arms the confirm window instead of firing', () => {
  const h = makeHarness();
  h.divergeTo('server-fp:first');
  h.tick();                                       // arm first pair
  h.setNow(h.getNow() + h.CONFIRM + 100);
  h.divergeTo('server-fp:second');
  h.tick();                                       // pair changed at the boundary: re-arm, do not fire
  assert.equal(h.reflows.length, 0, 'changing pair cannot inherit the old confirm timestamp');
  h.setNow(h.getNow() + h.CONFIRM + 100);
  h.tick();
  assert.equal(h.reflows.length, 1, 'same second pair persisted -> now it can heal');
});

test('activation grace: the first reconcile after activation bypasses a stale codex cooldown (one-shot)', () => {
  const h = makeHarness();
  // A recent reflow left the 12s cooldown active (e.g. from just before the tab was hidden).
  h.s._codexReflowSettleAt = h.getNow();
  h.s._activatedAt = h.getNow();           // just activated
  h.s._reconciledSinceActivation = false;
  h.diverge();
  h.tick();                                // first sight: arms (grace NEVER bypasses confirm)
  assert.equal(h.reflows.length, 0, 'first sight still only arms');
  h.setNow(h.getNow() + h.CONFIRM + 100);  // past confirm, still inside the 1.5s grace AND the 12s cooldown
  h.tick();
  assert.equal(h.reflows.length, 1, 'grace lets the first heal through the stale cooldown');
  assert.equal(h.s._reconciledSinceActivation, true, 'grace is consumed (one-shot)');
  // A further divergence inside the cooldown, grace now spent -> the cooldown is honored (no flash).
  h.setNow(h.getNow() + 200);
  h.tick();
  assert.equal(h.reflows.length, 1, 'after the one-shot grace, the cooldown is honored again');
});

test('activation grace never bypasses the persistence confirm gate', () => {
  const h = makeHarness();
  h.s._activatedAt = h.getNow();
  h.s._reconciledSinceActivation = false;
  h.diverge();
  h.tick();                                // first sight within grace must still ARM, not fire
  assert.equal(h.reflows.length, 0, 'grace relaxes the cooldown, NOT the 1s persistence gate');
});

test('expired activation grace honors an active Codex cooldown', () => {
  const h = makeHarness();
  h.s._codexReflowSettleAt = h.getNow();
  h.s._activatedAt = h.getNow() - h.GRACE;
  h.s._reconciledSinceActivation = false;
  h.diverge();
  h.tick();
  h.setNow(h.getNow() + h.CONFIRM);
  h.tick();
  assert.equal(h.reflows.length, 0, 'a confirm at the grace boundary must honor cooldown');
});

test('consumed activation grace honors an active Codex cooldown', () => {
  const h = makeHarness();
  h.s._codexReflowSettleAt = h.getNow();
  h.s._activatedAt = h.getNow();
  h.s._reconciledSinceActivation = true;
  h.diverge();
  h.tick();
  h.setNow(h.getNow() + h.CONFIRM);
  h.tick();
  assert.equal(h.reflows.length, 0, 'a consumed grace must not bypass cooldown');
});
