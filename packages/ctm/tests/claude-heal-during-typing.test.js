'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

// Drives the REAL _maybeRecoverClaudeStaleWidthRender body sliced from index.html.
// Pins the fix for a stale composer band that was never corrected once the user
// started typing: a CONFIRMED persistent viewport garble must still take the
// SIGWINCH-redraw path while the user types (Claude repaints the composer incl. the
// draft), but the scrollback->reconcile path must STAY suppressed during typing
// (rewriting the buffer can fight client-side local echo).
//
// Also pins the THIRD garble source (claudeStableDivergeAction): a confirmed-STABLE
// authoritative divergence routes to the SAME draft-preserving redraw mid-typing, while
// active-typing churn (a moving clientFp) and the flag-off case fire nothing.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function slice(startAnchor, endAnchor) {
  const start = html.indexOf(startAnchor);
  const end = html.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor}`);
  return html.slice(start, end);
}

const src = extractFunctionSource(html, '_maybeRecoverClaudeStaleWidthRender', { kind: 'function' }).text;

// Load the REAL claudeStableDivergeAction (the same pure policy index.html calls).
function loadReconciler() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'terminal-reconciler.js'), 'utf8');
  const sandbox = { window: {} };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.TerminalReconciler;
}
const REAL_RECONCILER = loadReconciler();

function makeHarness(opts = {}) {
  // The confirmed-garble redraw/reconcile sends are deleted -- the
  // function now records one 'terminal-render-divergence' row per episode via
  // _reportTerminalRenderDivergence, and returns THAT call's result (false once the site's
  // episode is already open). `restoreCalls` captures the rows that actually land, and the
  // mock below implements the same one-report-per-site-until-cleared dedup the real helper
  // uses, so the existing "does a follow-up tick inside cooldown still fire" assertions hold.
  const reportedSites = new Set();
  const restoreCalls = [];
  const clock = { t: 1_000_000 };
  // A mutable client fingerprint so a test can simulate a keystroke moving it between ticks.
  const fpState = { client: opts.clientFp != null ? opts.clientFp : 'CLIENT_FP' };
  const s = {
    term: { cols: 120, rows: 30 },
    writer: { scheduled: false, _chunking: false, queue: '', _userScrollLocked: false },
    _viewerRole: 'primary',
    _claudeStaleWidthRecoveryAt: 0,
    _claudeViewportGarbleSince: opts.viewportGarble ? 1 : 0,
    _claudeStableDivergeFp: null,
    // Stable-divergence inputs: a server fp measured at the client's CURRENT dims.
    _serverFp: opts.serverFp != null ? opts.serverFp : undefined,
    _serverFpCols: opts.serverFp != null ? 120 : undefined,
    _serverFpRows: opts.serverFp != null ? 30 : undefined,
  };
  const state = { activeTab: 'sess-1', sessions: new Map([['sess-1', s]]) };
  const windowStub = {
    TerminalReconciler: {
      clientFingerprint: () => fpState.client,
      claudeStableDivergeAction: REAL_RECONCILER.claudeStableDivergeAction,
    },
  };
  const factory = new Function(
    'state', '_clientAgentTypeForSession', 'isSessionVisibleInSplit',
    '_terminalInputDraftHasContent', '_terminalRecentUserInputActive', '_activeTerminalHasFocus',
    'CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS', 'RECONCILE_INFLIGHT_MS',
    '_confirmClaudePersistentViewportGarble', '_claudeScrollbackHasStrandedRightFragment',
    '_markClientUiRefreshOutputSuppression', '_reportTerminalRenderDivergence', 'Date',
    '_stableDivergeHealEnabled', 'CLAUDE_STABLE_DIVERGE_CONFIRM_MS', 'window',
    src + '\n; return _maybeRecoverClaudeStaleWidthRender;'
  );
  const fn = factory(
    state,
    () => 'claude',
    () => false,
    () => !!opts.draft,
    () => !!opts.recentInput,
    () => !!opts.focus,
    12000, 1500,
    (sess) => !!opts.viewportGarble,
    () => !!opts.scrollbackGarble,
    () => {},
    (sess, id, site, trigger, details) => {
      if (reportedSites.has(site)) return false; // episode already reported -- matches the real helper
      reportedSites.add(site);
      const redraw = !!(details && (details.viewportGarble || details.stableDivergeGarble));
      restoreCalls.push({ id, type: redraw ? 'reflow' : 'reconcile', redraw });
      return true;
    },
    { now: () => clock.t },
    () => (opts.stableHealEnabled === false ? false : true),
    1800,
    windowStub
  );
  return { fn, s, restoreCalls, clock, fpState };
}

test('typing + confirmed viewport garble STILL fires the redraw (the fix)', () => {
  const h = makeHarness({ viewportGarble: true, recentInput: true, focus: true });
  const fired = h.fn('sess-1', 'heartbeat');
  assert.equal(fired, true);
  assert.deepEqual(h.restoreCalls, [{ id: 'sess-1', type: 'reflow', redraw: true }]);
});

test('typing + scrollback-only garble does NOT reconcile (local-echo safety preserved)', () => {
  const h = makeHarness({ scrollbackGarble: true, recentInput: true, focus: true });
  const fired = h.fn('sess-1', 'heartbeat');
  assert.equal(fired, false);
  assert.deepEqual(h.restoreCalls, [], 'reconcile suppressed while typing with focus');
});

test('not typing + scrollback garble reconciles (unchanged)', () => {
  const h = makeHarness({ scrollbackGarble: true });
  const fired = h.fn('sess-1', 'heartbeat');
  assert.equal(fired, true);
  assert.deepEqual(h.restoreCalls, [{ id: 'sess-1', type: 'reconcile', redraw: false }]);
});

test('not typing + viewport garble redraws (unchanged)', () => {
  const h = makeHarness({ viewportGarble: true });
  const fired = h.fn('sess-1', 'heartbeat');
  assert.equal(fired, true);
  assert.deepEqual(h.restoreCalls, [{ id: 'sess-1', type: 'reflow', redraw: true }]);
});

test('draft present with focus blocks reconcile but not the confirmed redraw', () => {
  const blocked = makeHarness({ scrollbackGarble: true, draft: true, focus: true });
  assert.equal(blocked.fn('sess-1', 'heartbeat'), false);
  const healed = makeHarness({ viewportGarble: true, draft: true, focus: true });
  assert.equal(healed.fn('sess-1', 'heartbeat'), true);
  assert.deepEqual(healed.restoreCalls, [{ id: 'sess-1', type: 'reflow', redraw: true }]);
});

test('typing WITHOUT focus does not suppress reconcile (guard needs both)', () => {
  const h = makeHarness({ scrollbackGarble: true, recentInput: true, focus: false });
  assert.equal(h.fn('sess-1', 'heartbeat'), true);
  assert.deepEqual(h.restoreCalls, [{ id: 'sess-1', type: 'reconcile', redraw: false }]);
});

test('pending writes still block everything (never fight active streaming)', () => {
  const h = makeHarness({ viewportGarble: true });
  h.s.writer._chunking = true;
  assert.equal(h.fn('sess-1', 'heartbeat'), false);
  assert.deepEqual(h.restoreCalls, []);
});

// ---- THIRD garble source: confirmed-STABLE authoritative divergence ----

test('typing + STABLE authoritative divergence fires exactly ONE draft-preserving redraw', () => {
  // clientFp != serverFp, dims match, user actively typing (focus + recent input).
  const h = makeHarness({ clientFp: 'CLIENT_A', serverFp: 'SERVER_B', recentInput: true, focus: true });
  // Tick 1: first sighting -> arm, no action.
  assert.equal(h.fn('sess-1', 'selfcheck'), false);
  assert.deepEqual(h.restoreCalls, []);
  assert.ok(h.s._claudeStableDivergeFp && h.s._claudeStableDivergeFp.since === 1_000_000);
  // Tick 2 within the window -> wait, still nothing.
  h.clock.t += 1799;
  assert.equal(h.fn('sess-1', 'selfcheck'), false);
  assert.deepEqual(h.restoreCalls, []);
  // Tick 3 past the 1800ms window -> fire the draft-preserving redraw, once.
  h.clock.t += 1;
  assert.equal(h.fn('sess-1', 'selfcheck'), true);
  assert.deepEqual(h.restoreCalls, [{ id: 'sess-1', type: 'reflow', redraw: true }]);
  // Cooldown is now stamped: a follow-up tick inside 12s does nothing more.
  h.clock.t += 5000;
  assert.equal(h.fn('sess-1', 'selfcheck'), false);
  assert.deepEqual(h.restoreCalls.length, 1);
});

test('typing + TRANSIENT divergence (clientFp moves each tick) never fires (churn guard)', () => {
  const h = makeHarness({ clientFp: 'C0', serverFp: 'SERVER_B', recentInput: true, focus: true });
  for (let i = 1; i <= 5; i++) {
    h.fpState.client = 'C' + i;     // simulate a keystroke moving the fingerprint
    h.clock.t += 1000;              // 1s between keystrokes — well past nothing, but pair keeps changing
    assert.equal(h.fn('sess-1', 'selfcheck'), false);
  }
  assert.deepEqual(h.restoreCalls, [], 'a moving fingerprint must re-arm, never fire');
});

test('STABLE divergence but viewport garble armed -> viewport path wins, no double fire', () => {
  const h = makeHarness({ viewportGarble: true, clientFp: 'CLIENT_A', serverFp: 'SERVER_B', recentInput: true, focus: true });
  // Viewport garble is confirmed immediately (harness stub) -> one redraw, and the stable
  // block is skipped (gated on !viewportGarbleArmed) so the memo is never armed.
  assert.equal(h.fn('sess-1', 'heartbeat'), true);
  assert.deepEqual(h.restoreCalls, [{ id: 'sess-1', type: 'reflow', redraw: true }]);
  assert.equal(h.s._claudeStableDivergeFp, null);
});

test('flag off -> stable divergence heals nothing', () => {
  const h = makeHarness({ clientFp: 'CLIENT_A', serverFp: 'SERVER_B', recentInput: true, focus: true, stableHealEnabled: false });
  assert.equal(h.fn('sess-1', 'selfcheck'), false);
  h.clock.t += 5000;
  assert.equal(h.fn('sess-1', 'selfcheck'), false);
  assert.deepEqual(h.restoreCalls, []);
});

test('STABLE divergence does NOT fire when NOT typing (deferred to _maybeReconcile/input-settle)', () => {
  // The stable-divergence redraw is scoped to the editing gap only. When the user is not
  // focused/typing, _maybeReconcile's normal reconcile (and the post-typing input-settle
  // re-check) own the heal, so this path must stay a no-op to avoid double-healing.
  const h = makeHarness({ clientFp: 'CLIENT_A', serverFp: 'SERVER_B' }); // no focus/recentInput
  assert.equal(h.fn('sess-1', 'activation-check'), false);
  h.clock.t += 1800;
  assert.equal(h.fn('sess-1', 'selfcheck'), false);
  assert.deepEqual(h.restoreCalls, []);
  assert.equal(h.s._claudeStableDivergeFp, null, 'memo never armed while not typing');
});
