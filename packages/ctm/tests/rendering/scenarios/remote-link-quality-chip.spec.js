// @ts-check
//
// The desktop
// page's answer to the hub's per-box link tier, in real Chromium.
//
//   A slow frame whose owner wait is still UNANSWERED shows "No reply from <box> for N s" (the
//          probe age, never the frame's rtoMs or srttMs), and terminal output heard from the box
//          (`noteHeard`) hides it on the same render — no dwell, no peak held;
//   That wait line shows over a remote-mirror row of that box and NO lifecycle card;
//   A down frame shows the existing "Session parked" card text;
//   Once nothing is slow the banner hides at once and the banner's 1 s ticker is stopped — the
//          page's live setInterval count from relay-link-state.js returns to baseline;
//   A warm select with no frame for max(5000, 2·rto) settles its episode 'timeout' and sends
//          exactly one keyframe-req; the episode never outlives that bound + 1 s.
//
// The tier frames are fed straight into the page's own dispatch entry point (`window.CTMRelayLinkState`)
// exactly as tests/rendering/scenarios/relay-link-state.spec.js does, so no second machine is needed.
// The sessions are quiet `/bin/cat` PTYs on the isolated render dev server; they are marked as rows of
// the box MACHINE by a page-side timer (the harness's own session frames rewrite `meta`).
//
// Nothing here reaches the primary: the Playwright globalSetup leases an isolated dev-server port.

const { test, expect } = require('@playwright/test');
const {
  openCTM,
  installRenderIsolation,
  createSession,
  sendInput,
  waitForTerminalOutput,
  switchTab,
  pauseAuthoritativeTerminalFrames,
  resumeAuthoritativeTerminalFrames,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

const MACHINE = 'box-instance-lq';
const MACHINE_NAME = 'box-b';
const BANNER = '#relay-link-state-banner';
const TEXT = `${BANNER} .relay-link-strip-text`; // the tier line rides the link-lost strip

/** Count the page's LIVE intervals created by relay-link-state.js (installed before any page script). */
async function installIntervalProbe(page) {
  await page.addInitScript(() => {
    const live = new Set();
    const origSet = window.setInterval.bind(window);
    const origClear = window.clearInterval.bind(window);
    window.setInterval = function (fn, ms, ...rest) {
      const id = origSet(fn, ms, ...rest);
      if (/relay-link-state\.js/.test(String(new Error().stack || ''))) live.add(id);
      return id;
    };
    window.clearInterval = function (id) { live.delete(id); return origClear(id); };
    window.__lqLiveRelayIntervals = () => live.size;
  });
}

/** Keep the given rows marked as rows of MACHINE (and optionally as a parked remote-mirror row). */
async function markRemote(page, ids, mirrorHealth) {
  await page.evaluate(({ ids, machine, name, mirrorHealth }) => {
    window.__lqMark = () => {
      for (const id of ids) {
        const s = window._ctmState.sessions.get(id);
        if (!s) continue;
        s.meta = s.meta || {};
        s.meta.machine = machine;
        s.meta.machineName = name;
        if (mirrorHealth) {
          s.meta.parkReason = 'remote-mirror';
          s.meta.lifecycleState = 'parked';
          s.meta.machineHealth = mirrorHealth;
          // A harness sessions frame that rewrote `meta` also reconciled the card from the rewritten
          // (live) meta; re-run the page's own reconcile so the card always follows meta + tier.
          if (typeof _reconcileSessionLifecycleUi === 'function') _reconcileSessionLifecycleUi(s);
        }
      }
    };
    window.__lqMark();
    clearInterval(window.__lqMarkTimer);
    window.__lqMarkTimer = setInterval(window.__lqMark, 100);
  }, { ids, machine: MACHINE, name: MACHINE_NAME, mirrorHealth: mirrorHealth || '' });
}

async function unmark(page) {
  await page.evaluate(() => { clearInterval(window.__lqMarkTimer); }).catch(() => {});
}

function feed(page, frame) {
  return page.evaluate((f) => window.CTMRelayLinkState.handleMessage({
    type: 'relay-link-state', state: 'open', silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '', ...f,
  }), { machine: MACHINE, ...frame });
}

/**
 * Feed one frame and read the strip's text from the SAME task. `handleMessage` renders synchronously
 * (relay-link-state.js `_render()`), so the reading is the frame's own wait with no clock advanced. A
 * polled `toHaveText` would race the 1 s ticker instead: a `slow` frame's anchor is KEPT across re-emits
 * so the printed number grows by a second per tick — `for 2 s` becomes `for 3 s` one tick later.
 * Pin the exact number only where it is deterministic (the frame that ENTERS the wait, with nothing heard
 * from the box); pin the WORDING where the number is a running total.
 *
 * NOTE: a hidden banner keeps its last text (`relay-link-state.js` `_hide()` only sets `display`), so call
 * `feedAndReadState` when the point of the case is that the chip is NOT shown.
 */
function feedAndRead(page, frame) {
  return page.evaluate((f) => {
    window.CTMRelayLinkState.handleMessage({
      type: 'relay-link-state', state: 'open', silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '', ...f,
    });
    const el = document.querySelector('#relay-link-state-banner .relay-link-strip-text');
    return el ? el.textContent : null;
  }, { machine: MACHINE, ...frame });
}

/** Feed one frame and read both the strip's text and whether the banner is actually shown. */
function feedAndReadState(page, frame) {
  return page.evaluate((f) => {
    window.CTMRelayLinkState.handleMessage({
      type: 'relay-link-state', state: 'open', silentForMs: 0, heldKeys: 0, refusedKeys: 0, refusedReason: '', ...f,
    });
    const banner = document.querySelector('#relay-link-state-banner');
    const el = banner && banner.querySelector('.relay-link-strip-text');
    return { text: el ? el.textContent : null, visible: !!banner && banner.style.display !== 'none' };
  }, { machine: MACHINE, ...frame });
}

/** Re-run the page's own lifecycle reconcile for the row (what a sessions frame would trigger). */
function reconcile(page, id) {
  return page.evaluate((sid) => { _reconcileSessionLifecycleUi(window._ctmState.sessions.get(sid)); }, id);
}

test.describe('remote link-quality chip', () => {
  test('poor shows the chip and no parked card; down shows the card; good stops the ticker', async ({ page }) => {
    test.setTimeout(90000);
    await installIntervalProbe(page);
    await openCTM(page);

    const sid = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'LQ-MARKER\n');
    await waitForTerminalOutput(page, 'LQ-MARKER', { sessionId: sid });
    const baseline = await page.evaluate(() => window.__lqLiveRelayIntervals());
    expect(baseline).toBe(0);

    await markRemote(page, [sid], 'unknown');
    const card = page.locator(`#term-${sid} > .session-lifecycle-overlay`);
    try {
      // A slow frame with a 2.5 s OBSERVED wait -> "No reply from box-b for 2 s" (never the
      // 2.1 s RTO the frame also carries), and the remote-mirror row gets NO lifecycle card. This frame
      // ENTERS the wait with nothing heard from box-b in this test (the quiet `/bin/cat` PTY last spoke
      // before the row was marked remote), so its own reading is exact (the anchor is
      // `receivedAt - silentForMs`).
      const first = await feedAndReadState(page, { state: 'slow', silentForMs: 2500, tier: 'poor', srttMs: 5, rtoMs: 2100, cause: 'network', boxLoad1: 3.1 });
      expect(first).toEqual({ text: 'No reply from box-b for 2 s', visible: true });
      await reconcile(page, sid);
      await expect(card).toHaveCount(0);

      // The anchor is KEPT from the frame above and the 1 s ticker advances it, so this number is a
      // running total — pin the WORDING and the never-"busy"/never-"Slow link"/never-a-decimal properties,
      // not a literal second count.
      const busy = await feedAndRead(page, { state: 'slow', silentForMs: 2500, tier: 'poor', srttMs: 5, rtoMs: 2100, cause: 'box-busy', boxLoad1: 25.2 });
      expect(busy).toMatch(/^No reply from box-b for \d+ s$/);
      expect(busy).not.toContain('box-b busy');
      expect(busy).not.toContain('Slow link');
      expect(busy).not.toMatch(/\d\.\d/);

      // Terminal output heard from box-b answers the wait, so the chip hides
      // on the very next frame — the SAME render, with no dwell and no episode peak held.
      await page.evaluate((m) => { window.CTMRelayLinkState.noteHeard(m); }, MACHINE);
      const answered = await feedAndReadState(page, { state: 'slow', silentForMs: 2500, tier: 'poor', srttMs: 5, rtoMs: 2100, cause: 'box-busy', boxLoad1: 25.2 });
      expect(answered.visible).toBe(false, 'output heard after the ping keeps the chip hidden');
      await expect(page.locator(BANNER)).toBeHidden();

      // A down frame -> the existing parked card text over that row. A DOWN tier outranks the
      // transport sentence (relay-link-state.js bannerFor: "it is the cause"), so the strip shows the
      // "unreachable since" tier line whether the link is still closed or has already reopened (fast
      // down, slow up) — it must not fall back to "closed — reconnecting" across that transition.
      await feed(page, { state: 'closed', tier: 'down', srttMs: 3000, rtoMs: 9000, cause: 'network', boxLoad1: null });
      await expect(page.locator(TEXT)).toHaveText(/^box-b unreachable since \d\d:\d\d$/);
      await feed(page, { state: 'open', tier: 'down', srttMs: 3000, rtoMs: 9000, cause: 'network', boxLoad1: null });
      await expect(page.locator(TEXT)).toHaveText(/^box-b unreachable since \d\d:\d\d$/);
      await reconcile(page, sid);
      await expect(card).toBeVisible();
      await expect(card.locator('.session-lifecycle-overlay-title')).toHaveText('Session parked');
      await expect(card.locator('.session-lifecycle-overlay-detail'))
        .toHaveText('Runs on box-b. Reconnecting to it now — this updates by itself when the connection is back.');

      // Back to a live slow link: the card goes away again (the tier change re-projects that box's rows).
      // The last `open` frame is itself heard, so the wait re-arms only on a fresh keystroke — the
      // anchor is then the keystroke, and the 1 s ticker raises the chip about a second later.
      await page.evaluate((m) => { window.CTMRelayLinkState.noteTyped(m); }, MACHINE);
      await feed(page, { state: 'slow', silentForMs: 1500, tier: 'poor', srttMs: 1500, rtoMs: 4000, cause: 'network', boxLoad1: null });
      await expect(card).toHaveCount(0);
      // No short deadline: the wait runs under the render lane's own hang guard, so a slow host
      // names a hang instead of failing a verdict.
      await expect(page.locator(TEXT)).toHaveText(/^No reply from box-b for \d+ s$/);
      expect(await page.evaluate(() => window.__lqLiveRelayIntervals())).toBe(1);

      // An OPEN frame (poor tier, 1.5 s srtt) is not an unanswered wait at all — the chip
      // hides on the same render, and a good, fast link is the quiet steady state. Nothing holds a dwell, so
      // the banner and its ticker are gone at once (the page's live interval count returns to baseline).
      await feed(page, { state: 'open', tier: 'poor', srttMs: 1500, rtoMs: 4000, cause: 'network', boxLoad1: null });
      await expect(page.locator(BANNER)).toBeHidden();
      await feed(page, { state: 'open', tier: 'good', srttMs: 150, rtoMs: 400, cause: '', boxLoad1: null });
      await expect(page.locator(BANNER)).toBeHidden();
      await expect.poll(() => page.evaluate(() => window.__lqLiveRelayIntervals())).toBe(baseline);
    } finally {
      await unmark(page);
    }
  });

  test('a warm select with no frame settles "timeout" at max(5000, 2·rto) and sends one keyframe-req', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    const local = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'LQ-LOCAL\n');
    await waitForTerminalOutput(page, 'LQ-LOCAL', { sessionId: local });
    const remote = await createSession(page, '/bin/cat', [], { rows: 24, cols: 80 });
    await sendInput(page, 'LQ-REMOTE\n');
    await waitForTerminalOutput(page, 'LQ-REMOTE', { sessionId: remote });
    await switchTab(page, local);

    await markRemote(page, [remote]);
    // rto 4000 -> deadline max(5000, 8000) = 8000 ms.
    await feed(page, { state: 'open', tier: 'poor', srttMs: 1500, rtoMs: 4000, cause: 'network', boxLoad1: null });

    await page.evaluate((rid) => {
      window.__lqSent = [];
      window.__lqWarm = [];
      const origSend = window.send;
      window.__lqOrigSend = origSend;
      window.send = function (payload) {
        if (payload && payload.id === rid && (payload.type === 'keyframe-req'
          || (payload.type === 'client-diag' && payload.event === 'switch-paint-budget'))) {
          window.__lqSent.push({ at: performance.now(), type: payload.type, reason: payload.reason || (payload.details && payload.details.reason) || '' });
        }
        return origSend.apply(this, arguments);
      };
      const origSelect = window._selectWarmSession;
      window.__lqOrigSelect = origSelect;
      window._selectWarmSession = function (id) {
        const out = origSelect.apply(this, arguments);
        window.__lqWarm.push({ id, warm: out === true });
        return out;
      };
    }, remote);
    await pauseAuthoritativeTerminalFrames(page);

    try {
      const switchInfo = await page.evaluate((rid) => {
        const s = window._ctmState.sessions.get(rid);
        const machineBefore = String((s && s.meta && s.meta.machine) || '');
        // markRemote's page-side timer re-marks on a 100 ms tick, which is NOT an atomic guarantee:
        // the harness's own session-list frames (onSessionsList -> `existing.meta =
        // CTMSessionListDelta.ownRowMeta(...)`, public/index.html:24464) replace `meta` wholesale, and
        // pauseAuthoritativeTerminalFrames only wraps onSnapshot/onStateSyncFrame, so a list pass that
        // resumes from its `await` (public/index.html:24333) can land in the gap between the last tick
        // and the read below. Re-assert the row's machine in THIS turn, synchronously before the
        // switch, so _selectWarmSession's arm (public/index.html:16999 ->
        // relay-link-state.js:775) sees a tier (relay-link-state.js:736 reads `meta.machine`) and the
        // deadline is armed deterministically instead of depends-on-the-tick.
        window.__lqMark?.();
        const machineAfter = String((s && s.meta && s.meta.machine) || '');
        const at = performance.now();
        activateTab(rid);
        return {
          at, machineBefore, machineAfter,
          // The warm path arms its episode via StateSyncClient.beginSwitchEpisode; without it the
          // `&& s._switchPaintEpisode` guard at public/index.html:16999 is false and no deadline exists.
          episode: !!(window._ctmState.sessions.get(rid) || {})._switchPaintEpisode,
        };
      }, remote);
      const t0 = switchInfo.at;
      console.log(`[relay-link] row of ${MACHINE} at the switch: before re-mark=${JSON.stringify(switchInfo.machineBefore)} after=${JSON.stringify(switchInfo.machineAfter)}`);
      expect(
        switchInfo.machineAfter,
        `the row is a row of MACHINE at the switch instant (was ${JSON.stringify(switchInfo.machineBefore)} before the re-mark)`,
      ).toBe(MACHINE);
      expect(switchInfo.episode, 'the warm switch began a paint episode (the object the deadline settles)').toBe(true);
      const warm = await page.evaluate(() => window.__lqWarm);
      expect(warm, 'the switch took the warm path (the one this deadline lives on)').toEqual([{ id: remote, warm: true }]);

      // The switch itself first settles any earlier episode on that session as 'superseded' (synchronously,
      // at t0); the episode THIS select began is the next settlement.
      const isOwn = (e) => e.type === 'client-diag' && e.reason !== 'superseded';
      await expect.poll(() => page.evaluate(() => window.__lqSent.filter((e) => e.type === 'client-diag' && e.reason !== 'superseded').length))
        .toBeGreaterThan(0);
      const sent = await page.evaluate(() => window.__lqSent);
      const settle = sent.find(isOwn);
      expect(settle.reason).toBe('timeout');
      expect(settle.at - t0).toBeGreaterThanOrEqual(8000 - 50);
      expect(settle.at - t0, 'no episode outlives the bound + 1 s').toBeLessThanOrEqual(8000 + 1000);
      const keyframes = sent.filter((e) => e.type === 'keyframe-req');
      expect(keyframes).toHaveLength(1);
      expect(keyframes[0].reason).toBe('warm-select-deadline');
    } finally {
      await resumeAuthoritativeTerminalFrames(page);
      await page.evaluate(() => {
        if (window.__lqOrigSend) window.send = window.__lqOrigSend;
        if (window.__lqOrigSelect) window._selectWarmSession = window.__lqOrigSelect;
      }).catch(() => {});
      await unmark(page);
    }
  });
});
