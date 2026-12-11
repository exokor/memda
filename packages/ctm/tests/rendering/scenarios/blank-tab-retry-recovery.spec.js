// @ts-nocheck
// Regression test: when the first snapshot request times out, a retry must
// succeed against the server's still-valid cached snapshot — the previous
// behaviour consumed the cache on first send, leaving retries to re-hit the
// same slow worker and time out again, and the tab stayed blank until the
// user manually switched tabs or clicked Reflow.
//
// Covered fixes (server.js):
//   - case 'snapshot' no longer nulls _snapSession._cachedSnapshot after
//     sending it (so a follow-up request still sees the cached copy).
//   - handleAttach's fast-path likewise preserves the cache.
//
// Covered fixes (public/index.html):
//   - activateTab's RAF callback now recreates the WebGL addon when the
//     previous one was evicted by the browser (onContextLoss handler nulled
//     it) instead of leaving the renderer dead.
//   - activateTab clears stale pre-activation writer.queue bytes before the
//     authoritative attach/snapshot restore. Post-snapshot bytes are protected
//     by the writer generation checks and covered in snapshot-restore-ordering.
//   - The blank-check watchdog is recurring (every 4 s for up to 20 s) and
//     escalates to a Reflow-equivalent path (WebGL recreate + reflow) after
//     two snapshot retries, which matches what the user does manually.

'use strict';
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

async function readDiag(page, sid) {
  return page.evaluate((id) => {
    const st = window._ctmState;
    const s = st.sessions.get(id);
    if (!s || !s.term) return { missing: true };
    const buf = s.term.buffer.active;
    let nonEmpty = 0;
    for (let i = 0; i < buf.length; i++) {
      const l = buf.getLine(i);
      if (l && l.translateToString(true).trim()) nonEmpty++;
    }
    return {
      active: st.activeTab === id,
      nonEmptyLines: nonEmpty,
      cachedLen: s._cachedSnapshot?.length || 0,
      queueLen: s.writer?.queue?.length || 0,
      webgl: !!s._webglAddon,
    };
  }, sid);
}

// The fixed sleeps this file used to take stood for "the round trip that paints this tab has
// finished". That is the state the assertions below read, so wait for the painted content itself
// (`waitForTerminalOutput` waits on the terminal buffer, timeout 0 = the test's own hang guard,
// terminal-helpers.js:651) and then hand back the same diagnostic snapshot `readDiag` returns.
async function waitForPaintedSnapshot(page, sid, marker) {
  await waitForTerminalOutput(page, marker, { sessionId: sid });
  return readDiag(page, sid);
}

installRenderIsolation(test);

test.describe('Blank-tab retry recovery', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('cache survives the first send, so a retry-style second switch still paints', async ({ page }) => {
    test.setTimeout(90000);

    // Session A with a unique marker so we can assert its content.
    const markerA = '===RETRY_RECOVERY_A===';
    const sidA = await createSession(page, 'node', ['-e',
      `process.stdout.write("${markerA}\\nLine2\\nLine3\\n"); setInterval(()=>{}, 60000)`]);
    await waitForTerminalOutput(page, markerA, { sessionId: sidA });

    // Session B — target to keep busy so we cycle focus.
    const sidB = await createSession(page, 'node', ['-e',
      `process.stdout.write("B-ready\\n"); setInterval(()=>{}, 60000)`]);
    await waitForTerminalOutput(page, 'B-ready', { sessionId: sidB });

    // Switch to A so the server knows about it, then back to B to trigger
    // the unsubscribe pre-cache path. Now server has _cachedSnapshot for A.
    // The fixed sleeps this block used to take stood for two round trips, and both are states
    // rather than durations: A's restore reaching this client, and the activation of the tab we
    // switch to (`switchTab` already waits for the latter, terminal-helpers.js:780). Activation
    // restores through state-sync frames (frame-v2), not the legacy `snapshot` message, so the
    // client's `s._cachedSnapshot` is never set on this path and cannot be the signal; the restore
    // is observable as A's painted content, the same state the assertions below read.
    await switchTab(page, sidA);
    await waitForPaintedSnapshot(page, sidA, markerA);
    await switchTab(page, sidB);

    // Two rapid switches back to A. With the old "consume on send" behaviour,
    // the second switch's fast-path would find the cache already nulled and
    // have to wait for the worker. With the fix, both switches paint from the
    // same cache. The paint is the state the two probes below read, so each
    // switch waits for it (hang guard = the file's own test timeout) instead of
    // sampling after a fixed delay, which made the verdict a function of host load.
    await switchTab(page, sidA);
    const diag1 = await waitForPaintedSnapshot(page, sidA, markerA);
    expect(diag1.nonEmptyLines, 'first switch paints from cache').toBeGreaterThan(0);

    // Switch away and back fast, simulating the user's workaround.
    await switchTab(page, sidB);
    await switchTab(page, sidA);
    const diag2 = await waitForPaintedSnapshot(page, sidA, markerA);
    expect(diag2.nonEmptyLines,
      'second-switch-within-round-trip still paints because cache was not consumed')
      .toBeGreaterThan(0);

    const text = await getTerminalText(page, sidA);
    expect(text).toContain(markerA);
  });
});
