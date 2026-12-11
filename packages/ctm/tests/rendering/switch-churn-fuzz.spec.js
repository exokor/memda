// @ts-check
'use strict';

// The
// meta-test for the whole warm-switch chain — 5 sessions over the 3-slot hot cache
// (TERMINAL_HOT_CACHE_LIMIT = 3, public/index.html:12650), 50 rapid activateTab()
// alternations one frame-pair apart (no wall-clock pacing), then a single pass over every switch-episode-summary /
// switch-paint-budget / activation-payload-rejected / paint-heal-vetoed-idle /
// wake-paint-watchdog client-diag row emitted along the way. This does NOT wait for each
// switch to settle before firing the next one — that overlap (re-entrant activation begins,
// mid-flight epochs interrupted by the next switch, hot-cache eviction racing reuse) is
// exactly what coalescing re-entrant begins and eviction (which splits renderer from
// buffer) exist to survive.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  waitForTerminalActivationSettled,
  waitForTerminalOutput,
  screenshotTerminal,
} = require('./helpers/terminal-helpers');

installRenderIsolation(test);

const SWITCH_COUNT = 50;
// Total epochs across ALL switches must not run away: one epoch per switch plus slack for
// SERVER_TRUTH-driven epochs that can legitimately open independent of a click (see the
// begin-coalescing design). 55 = 50 switches + 10% slack.
const EPOCH_CEILING = SWITCH_COUNT + 5;

// Tick-file directories this file created (removed after each test; never in-tree).
const tickDirs = [];

test.describe('50-switch churn fuzz', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });
  test.afterEach(() => {
    for (const dir of tickDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('5 sessions, 50 rapid alternations: no reload/safe-mode, no budget breach, no out-of-order rejects', async ({ page }) => {
    test.setTimeout(90_000);


    // Session mix per the brief: 2 idle with output history, 1 continuously streaming, 1
    // "recently-stopped" (falls back to idle — this dev harness has no WS `stop` verb that
    // leaves a session addressable by id), 1 short-output idle.
    const idleHistoryA = await createSession(page, 'node', ['-e',
      "for (let i = 0; i < 40; i++) process.stdout.write('HIST-A-LINE-' + i + '\\r\\n');" +
      "process.stdout.write('HIST-A-READY\\r\\n');setInterval(()=>{},60000);"],
      { readyText: 'HIST-A-READY' });
    const idleHistoryB = await createSession(page, 'node', ['-e',
      "for (let i = 0; i < 40; i++) process.stdout.write('HIST-B-LINE-' + i + '\\r\\n');" +
      "process.stdout.write('HIST-B-READY\\r\\n');setInterval(()=>{},60000);"],
      { readyText: 'HIST-B-READY' });
    // The streaming fixture also counts its own ticks into a file this test owns: a HIDDEN tab
    // receives none of its output and the server's list row does not advance for it either
    // (measured on a nightly Linux host), so the process is the only
    // witness that its cadence is established.
    const tickDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-switch-churn-ticks-'));
    tickDirs.push(tickDir);
    const tickFile = path.join(tickDir, 'ticks');
    const streaming = await createSession(page, 'node', ['-e',
      "const fs = require('fs'); process.stdout.write('STREAM-READY\\r\\n');" +
      `let n = 0; setInterval(() => { process.stdout.write('STREAM-TICK-' + (n++) + '\\r\\n'); fs.appendFileSync(${JSON.stringify(tickFile)}, 'x'); }, 150);`],
      { readyText: 'STREAM-READY' });
    const recentlyStopped = await createSession(page, 'node', ['-e',
      "process.stdout.write('STOPPED-READY\\r\\n');setInterval(()=>{},60000);"],
      { readyText: 'STOPPED-READY' });
    const shortOutput = await createSession(page, 'node', ['-e',
      "process.stdout.write('SHORT-READY\\r\\n');setInterval(()=>{},60000);"],
      { readyText: 'SHORT-READY' });

    const sessionIds = [idleHistoryA, idleHistoryB, streaming, recentlyStopped, shortOutput];
    // Each session's own first line, used as the "this terminal is really restored" event for
    // the final liveness check below (never as a fixed delay).
    const READY_MARKERS = new Map([
      [idleHistoryA, 'HIST-A-READY'],
      [idleHistoryB, 'HIST-B-READY'],
      [streaming, 'STREAM-READY'],
      [recentlyStopped, 'STOPPED-READY'],
      [shortOutput, 'SHORT-READY'],
    ]);
    // Barrier (replaces a fixed 1200 ms settle). The two readiness states the sleep stood in
    // for: the four non-streaming sessions report idle status (getSessionStatus,
    // session-selectors.js:248), and the streaming process has produced at least two of its own
    // 150 ms ticks (its cadence is established) -- read from the process's own tick file, never
    // from the hidden tab's buffer, which receives nothing. No wall clock: the test's timeout is
    // the hang guard.
    await page.waitForFunction(({ ids, streamingId }) => {
      const st = window._ctmState;
      if (!st || typeof getSessionStatus !== 'function') return false;
      return ids.every((id) => {
        const s = st.sessions.get(id);
        if (!s || !s.term) return false;
        return id === streamingId || getSessionStatus(s).cls === 'idle';
      });
    }, { ids: sessionIds, streamingId: streaming });
    const ticksWritten = () => { try { return fs.statSync(tickFile).size; } catch { /* expected: no tick yet */ return 0; } };
    await expect.poll(ticksWritten, { timeout: 0 }).toBeGreaterThanOrEqual(2);

    await page.evaluate(() => {
      window.__ctmChurnDiag = [];
      const ws = window._ctmState.ws;
      if (!window.__ctmChurnOriginalSend) window.__ctmChurnOriginalSend = ws.send.bind(ws);
      ws.send = (data) => {
        try {
          const parsed = JSON.parse(data);
          if (parsed && parsed.type === 'client-diag') window.__ctmChurnDiag.push(parsed);
        } catch { /* not JSON — irrelevant to diag capture */ }
        return window.__ctmChurnOriginalSend(data);
      };
    });

    // Fixture-first: prove the diag stream actually flows for THIS spec's ws.send spy before
    // trusting any "zero of X" assertion below — an empty capture array must mean nothing
    // happened, not that the spy silently failed to attach.
    let lastTarget = sessionIds[0];
    for (let i = 0; i < SWITCH_COUNT; i += 1) {
      lastTarget = sessionIds[i % sessionIds.length];
      await page.evaluate((sid) => { activateTab(sid); }, lastTarget);
      // Replaces a fixed 200 ms pacing sleep: the interval was wall-clock pacing, never a
      // synchronization deadline -- the whole point of this fuzz (see the header) is that it
      // does NOT wait for a switch to settle before firing the next. Step one pair of frames so
      // the churn stays rapid and the activations keep overlapping.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    }
    // Let the final switch actually settle before reading the scoreboard.
    await page.waitForFunction((sid) => window._ctmState && window._ctmState.activeTab === sid,
      lastTarget);
    await waitForTerminalActivationSettled(page, lastTarget);
    // Barrier (replaces a fixed 500 ms wait for "deferred/SERVER_TRUTH-driven diag rows").
    // Those rows are emitted when a session's paint episode settles (runtime-12.js:771
    // _settleSwitchPaintEpisode), and the final target's own restore lands with the same work.
    // Wait for the app's own end state -- the final target's ready marker back on its screen,
    // the exact state the liveness assertion below reads -- instead of a fixed delay. A
    // blank/frozen terminal left by an interrupted switch never re-renders the marker, so it
    // fails here at the test's own hang guard rather than passing vacuously.
    await waitForTerminalOutput(page, READY_MARKERS.get(lastTarget), { sessionId: lastTarget });

    const diag = await page.evaluate(() => window.__ctmChurnDiag || []);
    expect(diag.length).toBeGreaterThan(0);

    const episodeSummaries = diag.filter((m) => m.event === 'switch-episode-summary');
    expect(episodeSummaries.length).toBeGreaterThan(0);
    const totalEpochs = episodeSummaries.reduce(
      (sum, m) => sum + Math.max(0, Number(m.details?.epochs) || 0), 0,
    );
    expect(totalEpochs).toBeLessThanOrEqual(EPOCH_CEILING);

    const reloadVetoes = diag.filter((m) => m.event === 'paint-heal-vetoed-idle'
      && m.details?.directive === 'reload');
    expect(reloadVetoes).toHaveLength(0);
    const reloadDirectives = diag.filter((m) => m.event === 'paint-heal-vetoed-idle'
      && m.details?.directive === 'safe-mode');
    expect(reloadDirectives).toHaveLength(0);
    const safeModeEntries = diag.filter((m) => m.event === 'wake-paint-watchdog'
      && String(m.details?.phase || '').startsWith('safe-mode'));
    expect(safeModeEntries).toHaveLength(0);

    const budgetBreaches = diag.filter((m) => m.event === 'switch-paint-budget'
      && m.details?.budgetExceeded === true);
    expect(budgetBreaches).toHaveLength(0);

    const outOfOrderRejects = diag.filter((m) => m.event === 'activation-payload-rejected'
      && m.details?.decision === 'out-of-order');
    expect(outOfOrderRejects).toHaveLength(0);

    // The page is still live: the final target's own marker is on screen, not a blank/frozen
    // terminal left over from an interrupted switch.
    const finalText = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return '';
      const buf = s.term.buffer.active;
      const lines = [];
      for (let i = 0; i < buf.length; i++) lines.push(buf.getLine(i)?.translateToString(true) || '');
      return lines.join('\n');
    }, lastTarget);
    expect(finalText.length).toBeGreaterThan(0);
    const finalShot = await screenshotTerminal(page, lastTarget);
    expect(finalShot.length).toBeGreaterThan(0);
  });
});
