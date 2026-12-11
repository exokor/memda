// Regression: the DESTRUCTIVE Claude redraw-reflow (SIGWINCH -> Claude regenerates
// its TUI and re-emits the just-finished message into scrollback when it's taller
// than the viewport) used to fire on FIRST sight of the stranded-fragment detector.
// A transient hit (mid-paint frame) then permanently duplicated the final message
// (the A-B-A-B block duplication this gate exists to prevent).
//
// Contract pinned here, driving the REAL functions sliced from index.html:
//   1. _confirmClaudePersistentViewportGarble: garble must survive two sightings
//      >= CLAUDE_GARBLE_CONFIRM_MS apart; a clean check resets the arm.
//   2. _maybeRecoverClaudeStaleWidthRender: viewport-garble redraw waits for the
//      confirm; the non-destructive scrollback->reconcile path stays first-sight.
//   3. _postResizeReflowPlan: redraw only when confirmed AND outside the shared
//      CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS window.

'use strict';

const { readDashboardClientSource } = require('./helpers/dashboard-client-source');

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { extractFunctionSource } = require('./helpers/source-slice');

const html = readDashboardClientSource(path.join(__dirname, '..'));

function slice(startAnchor, endAnchor) {
  const start = html.indexOf(startAnchor);
  const end = html.indexOf(endAnchor, start);
  assert.ok(start >= 0 && end > start, `anchors must be present: ${startAnchor} .. ${endAnchor}`);
  return html.slice(start, end);
}

const recoverySrc = [
  html.match(/const CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS\s*=\s*\d+\s*;/)?.[0] || '',
  html.match(/const CLAUDE_GARBLE_CONFIRM_MS\s*=\s*\d+\s*;/)?.[0] || '',
  extractFunctionSource(html, '_confirmClaudePersistentViewportGarble', { kind: 'function' }).text,
  extractFunctionSource(html, '_maybeRecoverClaudeStaleWidthRender', { kind: 'function' }).text,
].join('\n');
const planSrc = extractFunctionSource(html, '_postResizeReflowPlan', { kind: 'function' }).text;

function makeHarness() {
  let now = 1_000_000;
  const sends = [];
  const s = {
    term: { cols: 118, rows: 45 },
    writer: {},
    _viewerRole: 'primary',
  };
  const state = { activeTab: 'sess-1', sessions: new Map([['sess-1', s]]) };
  const detectors = { viewport: false, scrollback: false };
  // Trusted input: our own index.html source (slice-eval convention, same as
  // codex-reconcile-flash-gate.test.js) — no external strings interpolated.
  const factory = new Function(
    'state', 'Date', 'RECONCILE_INFLIGHT_MS',
    '_clientAgentTypeForSession', 'isSessionVisibleInSplit',
    '_terminalInputDraftHasContent', '_terminalRecentUserInputActive', '_activeTerminalHasFocus',
    '_claudeViewportHasStrandedRightFragment', '_claudeScrollbackHasStrandedRightFragment',
    '_reportTerminalRenderDivergence', '_markClientUiRefreshOutputSuppression',
    '_stableDivergeHealEnabled', 'CLAUDE_STABLE_DIVERGE_CONFIRM_MS',
    recoverySrc + '\n' + planSrc
    + '\n; return { _confirmClaudePersistentViewportGarble, _maybeRecoverClaudeStaleWidthRender, _postResizeReflowPlan, CLAUDE_GARBLE_CONFIRM_MS, CLAUDE_STALE_WIDTH_RECOVERY_COOLDOWN_MS };'
  );
  // The confirmed-garble redraw/reconcile sends are deleted -- the
  // function now returns _reportTerminalRenderDivergence's own result (false once the
  // site's episode is already open). `sends` captures the rows that actually land, and the
  // mock implements the same one-report-per-site-until-cleared dedup the real helper uses,
  // so the existing "did the confirmed garble path fire, and as which class" assertions hold.
  const reportedSites = new Set();
  const api = factory(
    state, { now: () => now }, 4000,
    () => 'claude', () => false,
    () => false, () => false, () => false,
    () => detectors.viewport, () => detectors.scrollback,
    (sess, id, site, trigger, details) => {
      if (reportedSites.has(site)) return false;
      reportedSites.add(site);
      const redraw = !!(details && (details.viewportGarble || details.stableDivergeGarble));
      sends.push({ id, type: redraw ? 'reflow' : 'reconcile', extra: { redraw } });
      return true;
    },
    () => {},
    () => true, 1800
  );
  return {
    api, s, sends, detectors,
    setNow: (t) => { now = t; },
    getNow: () => now,
    advance: (ms) => { now += ms; },
    recover: () => api._maybeRecoverClaudeStaleWidthRender('sess-1', 'test'),
  };
}

test('transient viewport garble never drives a destructive redraw', () => {
  const h = makeHarness();
  h.detectors.viewport = true;
  assert.equal(h.recover(), false, 'first sighting arms, does not fire');
  assert.equal(h.sends.length, 0);
  // The garble heals on its own before the next check.
  h.detectors.viewport = false;
  h.advance(3000);
  assert.equal(h.recover(), false);
  assert.equal(h.sends.length, 0, 'no SIGWINCH for a transient hit');
  assert.equal(h.s._claudeViewportGarbleSince, 0, 'arm reset by the clean sighting');
});

test('persistent viewport garble still heals: one confirmed redraw', () => {
  const h = makeHarness();
  h.detectors.viewport = true;
  h.recover();                 // arm
  h.advance(3000);             // next self-check tick
  assert.equal(h.recover(), true, 'confirmed garble fires the recovery');
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].type, 'reflow');
  assert.equal(h.sends[0].extra.redraw, true);
  // Inside the cooldown nothing re-fires.
  h.advance(3000);
  assert.equal(h.recover(), false);
  assert.equal(h.sends.length, 1);
});

test('scrollback-only garble keeps the first-sight non-destructive reconcile', () => {
  const h = makeHarness();
  h.detectors.scrollback = true;
  assert.equal(h.recover(), true, 'reconcile scrub fires immediately (cannot duplicate)');
  assert.equal(h.sends.length, 1);
  assert.equal(h.sends[0].type, 'reconcile');
});

test('_postResizeReflowPlan: redraw only after the confirm window', () => {
  const h = makeHarness();
  h.detectors.viewport = true;
  assert.equal(h.api._postResizeReflowPlan(h.s).redraw, false, 'first sight: plain reflow');
  h.advance(1100);
  assert.equal(h.api._postResizeReflowPlan(h.s).redraw, true, 'persistent: destructive redraw');
  // The shared cooldown was stamped: neither the plan nor the recovery double-fires.
  h.advance(2000);
  assert.equal(h.api._postResizeReflowPlan(h.s).redraw, false, 'cooldown suppresses the plan');
  assert.equal(h.recover(), false, 'cooldown suppresses the recovery too');
  assert.equal(h.sends.length, 0);
});

test('_postResizeReflowPlan: clean viewport never redraws (unchanged fast path)', () => {
  const h = makeHarness();
  assert.equal(h.api._postResizeReflowPlan(h.s).redraw, false);
  h.advance(2000);
  assert.equal(h.api._postResizeReflowPlan(h.s).redraw, false);
});
