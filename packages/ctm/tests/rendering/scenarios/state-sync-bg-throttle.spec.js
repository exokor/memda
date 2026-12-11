// State-sync — HIDDEN SESSION SILENCE. A busy session the user can't see (not in the visible
// set) must keep its headless mirror current but must not serialize/emit frames — otherwise hidden busy
// agents flood the single worker + WS + client and STARVE the focused tab's typing. Visibility flows
// client→server→(per-session host) worker via the ONE
// `view` declaration (activateTab -> _declareView) -> set-viewing. There are two
// states only -- not viewed => ZERO frames (no hot-background cadence any more).
const { test, expect } = require('@playwright/test');
const { openCTM, createSession, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('state-sync hidden sessions', () => {
  test('a hidden busy session emits no frames; becoming visible sends fresh frames', async ({ page }) => {
    await openCTM(page);
    const flagOn = await page.evaluate(() => window.CTM_STATE_SYNC === true);
    test.skip(!flagOn, 'state-sync disabled — set CTM_STATE_SYNC=1');

    // A: a session that prints a CHANGING line ~80x/sec (each line differs ⇒ a frame each at full rate).
    const busy = await createSession(page, 'sh',
      ['-c', 'i=0; while :; do i=$((i+1)); printf "BG %d ==\\r\\n" "$i"; perl -e "select(undef,undef,undef,0.012)"; done']);
    // B: an idle focus target.
    const focus = await createSession(page, 'cat', []);

    const measure = await page.evaluate(async ({ busy, focus }) => {
      const ws = window._ctmState.ws;
      const frames = [];
      const hook = (e) => { try { const m = JSON.parse(e.data); if (m.type === 'frame' || m.type === 'frame-v2') frames.push({ id: m.id, keyframe: Number(m.baseSeq || 0) === 0 }); } catch {} };
      ws.addEventListener('message', hook);
      // There is no view acknowledgement on the wire, so propagation is proven by the only
      // observable: hidden => the busy session's deltas STOP; visible => a busy frame arrives
      // again (the busy stream resumed). Both waits are event-bound, with a clear
      // failure mode: the spec's own test timeout bounds a stream that never changes state.
      //
      // A stopped stream is one that produces no further delta: sample on ANIMATION FRAMES (the
      // same ordered channel the frames themselves arrive on) until a run of frames carries no
      // new busy delta, instead of polling on a wall clock. No clock is read and no deadline is
      // armed, so a loaded host lengthens the run in wall time rather than short-circuiting it.
      const QUIET_FRAMES = 30;
      const waitForBusyDeltasToStop = () => new Promise((resolve) => {
        let seen = frames.length;
        let quiet = 0;
        const step = () => requestAnimationFrame(() => {
          let advanced = false;
          for (let i = seen; i < frames.length; i++) {
            if (frames[i].id === busy && !frames[i].keyframe) advanced = true;
          }
          seen = frames.length;
          quiet = advanced ? 0 : quiet + 1;
          if (quiet >= QUIET_FRAMES) resolve();
          else step();
        });
        step();
      });
      const waitForBusyFrame = () => new Promise((resolve) => {
        const onFrame = (e) => {
          let m;
          try { m = JSON.parse(e.data); } catch { return; }
          if ((m.type === 'frame' || m.type === 'frame-v2') && m.id === busy) {
            ws.removeEventListener('message', onFrame);
            resolve();
          }
        };
        if (frames.some(f => f.id === busy)) { resolve(); return; }
        ws.addEventListener('message', onFrame);
      });
      const sample = async (visibleIds, ms) => {
        // The app's own activation declares the view; the spec never sends wire messages.
        frames.length = 0;
        window.activateTab(visibleIds[0]);
        if (visibleIds.includes(busy)) await waitForBusyFrame();
        else await waitForBusyDeltasToStop();
        frames.length = 0; await new Promise(r => setTimeout(r, ms));
        // Count STREAMED frames only: gaining view legitimately answers with one keyframe,
        // which can land inside the window; this spec guards deltas streaming to a hidden session.
        return Math.round(frames.filter(f => f.id === busy && !f.keyframe).length * (1000 / ms)); // busy deltas/sec
      };
      const hiddenFps = await sample([focus], 1200);   // busy NOT visible ⇒ mirror-only, no frames
      const visibleFps = await sample([busy], 1200);   // busy visible ⇒ interactive rate
      ws.removeEventListener('message', hook);
      return { hiddenFps, visibleFps };
    }, { busy, focus });

    console.log('[hidden-state-sync]', JSON.stringify(measure));
    // Hidden ⇒ zero frames by default. The mirror remains current, and becoming visible keyframes from
    // it. The exact visible rate is load-sensitive because flooding sessions are intentionally paced;
    // assert the state transition instead of a brittle frame-rate floor.
    // Not viewed => zero deltas (no background tier, no cadence to race against).
    expect(measure.hiddenFps).toBe(0);
    expect(measure.visibleFps).toBeGreaterThan(measure.hiddenFps);
    expect(measure.visibleFps).toBeGreaterThanOrEqual(3);
  });
});
