'use strict';

// The rule:
// "the first observed layout is the final one." With a persisted 184px sidebar, the
// pre-fix bug measured the terminal at the sidebar's 260px CSS default on switch-in:
// `_showWarmSessionShell` removes `.collapsed` synchronously (index.html ~17226-17232),
// which (with no inline width set) falls back to `#sidebar { width: var(--sidebar-width) }`
// = 260px (public/css/app.css:59,1529); `applySidebarWidth(persistedWidth, {refit:false})`
// only ran once, at boot, from an unrelated call site, and deliberately skipped a refit —
// so the #terminal-area ResizeObserver's very next fit measured the terminal at 260px, not
// the user's 184px. 260-184=76px =~ 9 columns (13px monospace cell) -- exactly the
// 194-vs-203 oscillator. The fix calls applySidebarWidth(_sidebarWidthPreference)
// IN THE SAME synchronous block as the `.collapsed` toggle, and always refits on a changed
// width, so the first layout the ResizeObserver ever sees is already at 184px.
//
// This reproduces the race directly and deterministically: before each switch-in, the
// sidebar is put back into the exact "just uncollapsed, no inline width yet" state
// (`.collapsed` + cleared inline style) a real cold boot or panel-return would present, then
// switches into a WARM session (the `_selectWarmSession` -> `_showWarmSessionShell` path
// this touches). Ten sessions, two full sweeps each -- the second sweep is where the base
// bug's heartbeat-driven forced-reassert loop would otherwise keep re-firing.

const { test, expect } = require('@playwright/test');
const {
  getBaseURL, openCTM, createSession, installRenderIsolation,
} = require('../helpers/terminal-helpers');

const SETTINGS_URL = () => `${getBaseURL()}/api/settings`;
const DIAGNOSTICS_URL = () => `${getBaseURL()}/api/diagnostics/session-diagnostics`;
const PERSISTED_SIDEBAR_WIDTH = 184;
const SESSION_COUNT = 10;

installRenderIsolation(test);

async function readSidebarPreference(request) {
  const response = await request.get(`${SETTINGS_URL()}?prefix=ui_sidebar_width`);
  expect(response.ok()).toBeTruthy();
  return (await response.json()).ui_sidebar_width;
}

async function diagnosticRowsFor(request, sessionId, event, sinceMs) {
  const response = await request.get(
    `${DIAGNOSTICS_URL()}?session=${encodeURIComponent(sessionId)}&event=${encodeURIComponent(event)}&hours=1&limit=500`,
  );
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!sinceMs) return rows;
  // `at` is session_diagnostics.created_at, stamped by SQLite's UTC datetime('now')
  // ('YYYY-MM-DD HH:MM:SS', space separator, no zone suffix).
  return rows.filter((row) => {
    const at = Date.parse(String(row?.at || '').replace(' ', 'T') + 'Z');
    return Number.isFinite(at) && at >= sinceMs;
  });
}

// Puts the sidebar into the exact "no inline width yet, falls back to the 260px CSS
// default" state and fires the switch-in in the SAME synchronous script turn -- a
// ResizeObserver callback only runs after the current turn yields (after layout, before
// paint; never synchronously inside a DOM mutation), so this reproduces the real race
// precisely: whichever code path corrects the width BEFORE this script returns is what
// the observer's first callback will see. Deliberately does NOT touch `.collapsed`
// (width:0) at all -- that is a different, much larger transition (this bug's arithmetic is
// specifically 260px-vs-184px, ~9 columns; a collapse/uncollapse cycle would manufacture
// an unrelated ~38-column swing that has nothing to do with this bug). Splitting this
// into two separately-awaited page.evaluate() calls would also let the browser process
// the ResizeObserver queue for the transient default-width state in between and
// manufacture a resize attributed to whatever session happens to still be on screen.
async function clearSidebarWidthThenSwitchTo(page, sessionId) {
  await page.evaluate((sid) => {
    const sidebar = document.getElementById('sidebar');
    if (sidebar) sidebar.style.width = ''; // falls back to CSS `--sidebar-width` (260px) until corrected
    if (typeof activateTab === 'function') activateTab(sid);
  }, sessionId);
  await page.waitForFunction((sid) => window._ctmState && window._ctmState.activeTab === sid, sessionId);
}

async function sidebarWidth(page) {
  return page.locator('#sidebar').evaluate((sidebar) => Math.round(sidebar.getBoundingClientRect().width));
}

// The late `fit-baseline-adopted` / `pty-resize-applied` writes the assertions below read back
// come from the client's own fit churn (the per-session activation-settle fit, ~180ms, and the
// pane refit). Wait until no session still has one of those pending, then two paints -- a state
// barrier on the page's own clock, never a fixed delay.
async function waitForFitChurnToDrain(page, sessionIds) {
  await page.waitForFunction((ids) => ids.every((id) => {
    const s = window._ctmState && window._ctmState.sessions && window._ctmState.sessions.get(id);
    return !!(s && s.term && !s._activationSettleFitTimer && !s._terminalPaneRefitTimer);
  }), sessionIds);
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test.describe('switch-in at a persisted narrow sidebar (first layout is final)', () => {
  test('ten switch-ins at a persisted 184px sidebar produce no geometry oscillation', async ({ page }) => {
    test.setTimeout(180000); // 10 sessions x 2 sweeps, each with its own settle poll
    const original = await readSidebarPreference(page.request);

    try {
      const seed = await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: PERSISTED_SIDEBAR_WIDTH } });
      expect(seed.ok()).toBeTruthy();

      await openCTM(page);

      // Create ten sessions with the sidebar in its normal (uncollapsed, correct-width)
      // state, so creation's own one-time spawn-placeholder-to-real-fit settle (unrelated
      // to this bug) is done and quiet before the actual switch-in reproduction begins.
      const sessionIds = [];
      for (let i = 0; i < SESSION_COUNT; i++) {
        // eslint-disable-next-line no-await-in-loop
        const id = await createSession(page, '/bin/bash', ['-c', 'cat']);
        sessionIds.push(id);
      }
      await waitForFitChurnToDrain(page, sessionIds);
      const switchInStartedAtMs = Date.now();

      async function switchInSweep() {
        for (const id of sessionIds) {
          // eslint-disable-next-line no-await-in-loop
          await clearSidebarWidthThenSwitchTo(page, id);
          // eslint-disable-next-line no-await-in-loop
          await expect.poll(() => sidebarWidth(page)).toBe(PERSISTED_SIDEBAR_WIDTH);
        }
      }

      await switchInSweep();
      // A second sweep re-visits each tab once more -- this is where the base bug's
      // heartbeat-driven reassert loop would otherwise keep firing.
      await switchInSweep();

      // Let the client's fit churn (and any reassert loop) drain before reading the
      // server's diagnostic writes back -- the state the fixed delay stood in for.
      await waitForFitChurnToDrain(page, sessionIds);

      for (const id of sessionIds) {
        // eslint-disable-next-line no-await-in-loop
        const beacons = await diagnosticRowsFor(page.request, id, 'fit-baseline-adopted', switchInStartedAtMs);
        const badBeacons = beacons.filter((row) => {
          const from = Number(row?.payload?.fromCols ?? NaN);
          const to = Number(row?.payload?.toCols ?? NaN);
          return Number.isFinite(from) && Number.isFinite(to) && Math.abs(to - from) >= 3;
        });
        expect(badBeacons, `session ${id}: fit-baseline-adopted beacons with |delta| >= 3: ${JSON.stringify(badBeacons)}`).toEqual([]);

        // eslint-disable-next-line no-await-in-loop
        const resizes = await diagnosticRowsFor(page.request, id, 'pty-resize-applied', switchInStartedAtMs);
        if (resizes.length > 0) {
          const cols = resizes.map((row) => Number(row?.payload?.cols ?? NaN));
          const fence = cols[cols.length - 1]; // the settled fence is whatever the PTY landed on last
          // A single settle transient (the pane's own display:none -> block real-fit
          // correction, independent of the sidebar) is tolerated; what the fix must kill
          // is REPEATED reassertion after the fence is first reached -- once cols hits the
          // fence, it must never drift away from it again (the self-clearing loop).
          const firstAtFence = cols.indexOf(fence);
          const afterSettle = cols.slice(firstAtFence + 1);
          const reassertedAwayFromFence = afterSettle.filter((c) => c !== fence);
          expect(reassertedAwayFromFence, `session ${id}: pty-resize-applied cols reasserted away from the settled fence ${fence} during switch-in: ${JSON.stringify(cols)}`).toEqual([]);
        }

        // eslint-disable-next-line no-await-in-loop
        const provenance = await diagnosticRowsFor(page.request, id, 'geometry-provenance', switchInStartedAtMs);
        const reconcileReasserts = provenance.filter((row) => row?.payload?.emitSite === 'reconcile');
        expect(reconcileReasserts.length, `session ${id}: reconcile-dims-reassert rows during switch-in: ${JSON.stringify(reconcileReasserts)}`).toBeLessThanOrEqual(1);

        // eslint-disable-next-line no-await-in-loop
        const nackBlocked = await diagnosticRowsFor(page.request, id, 'state-sync-nack-blocked', switchInStartedAtMs);
        expect(nackBlocked, `session ${id}: state-sync-nack-blocked rows during switch-in: ${JSON.stringify(nackBlocked)}`).toEqual([]);
      }
    } finally {
      await page.request.put(SETTINGS_URL(), { data: { ui_sidebar_width: original ?? null } });
    }
  });
});
