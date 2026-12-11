'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  createSession,
  installRenderIsolation,
  openCTM,
  waitForTerminalOutput,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The volume of output the retired 60 s hold stood for: the old producer ticked every 50 ms and the
// old assertion demanded `STALE_TAIL_<n> >= 900`, i.e. ~1200 lines accumulated while the page was
// hidden. The window is now ended by the producer's own counter reaching this volume -- the same
// property, with no wall-clock budget in it.
const HIDDEN_TICKS = 900;
// The producer's cadence is the test's own fixture choice, not a verdict: 900 ticks at 20 ms is ~18 s
// of producer work, comfortably inside the poll's own deadline (expect.timeout = 60000,
// tests/rendering/playwright.config.js:28) even on a loaded host, because that deadline is a hang
// guard and the counter -- not the clock -- is what ends the wait.
const PRODUCER_TICK_MS = 20;

async function setTestVisibility(page, state) {
  await page.evaluate((next) => {
    window.__ctmWedgeVisibility = next;
    if (!window.__ctmWedgeVisibilityInstalled) {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => window.__ctmWedgeVisibility,
      });
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => window.__ctmWedgeVisibility !== 'visible',
      });
      window.__ctmWedgeVisibilityInstalled = true;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// The producer publishes its own tick counter to this file on every tick -- atomically, so a reader
// never sees a half-written value (write a temp file, then rename over the live one). The test
// process reads it while the page is hidden, because while the page is hidden the PAGE can observe
// nothing at all: hiding declares an empty viewing set (`_declareView`, public/index.html:6152-6159,
// sends {type:'view', ids:[], reason:'window-hidden'}), the server prunes the session out of it
// (handleView, lib/ws/lifecycle.js:390-401) and sends no frames, and the frame watchdog skips
// outright (public/js/state-sync-client.js:1721-1737). A probe of that window at 2 s intervals
// confirmed every client-side quantity of the session -- pane tail, _stateSyncLastReceivedSeq,
// _stateSyncBaseline.seq, _stateSyncQueuedBytes, queue depth, _paintLivenessAt -- is frozen for its
// whole duration, so the producer's counter is the only progress signal that exists.
function readProducerProgress(progressFile) {
  try {
    return Number(fs.readFileSync(progressFile, 'utf8')) || 0;
  } catch {
    /* expected: the first tick has not landed yet -- the caller polls until the counter moves */
    return 0;
  }
}

// The highest STALE_TAIL_<n> the pane has painted, plus its paint-liveness stamp (both read from the
// session the assertions below are about).
function readPaintedTail(page, sessionId) {
  return page.evaluate((id) => {
    const session = window._ctmState.sessions.get(id);
    const buffer = session?.term?.buffer?.active;
    let max = 0;
    if (buffer) {
      for (let i = Math.max(0, buffer.length - 40); i < buffer.length; i += 1) {
        const match = (buffer.getLine(i)?.translateToString(true) || '').match(/STALE_TAIL_(\d+)/);
        if (match) max = Math.max(max, Number(match[1]));
      }
    }
    return { max, paint: Number(session?._paintLivenessAt || 0) };
  }, sessionId);
}

// Repurposed from the deleted client-visibility report (whose loss used to leave a
// stale "hidden" record on the server): the whole-window hidden state is not
// transported at all, so there is no server record to go stale -- a page hidden while >= 900 lines
// accumulate is shown again and paints fresh output without any visibility message on the wire.
test('a page hidden while the producer accumulates >= 900 lines repaints fresh output on return; no window-visibility message is ever sent', async ({ page }) => {
  test.setTimeout(100_000);
  await openCTM(page);
  test.skip(await page.evaluate(() => window.CTM_STATE_SYNC !== true), 'state-sync is disabled');
  const progressFile = path.join(test.info().outputDir, 'stale-hidden-producer.txt');
  fs.mkdirSync(path.dirname(progressFile), { recursive: true });
  const sessionId = await createSession(page, 'node', [
    '-e',
    [
      "const fs = require('fs');",
      `const file = ${JSON.stringify(progressFile)};`,
      "const tmp = file + '.tmp';",
      'let n = 0;',
      "console.log('STALE_HIDDEN_READY');",
      `setInterval(() => {`,
      `  n += 1;`,
      '  fs.writeFileSync(tmp, String(n));',
      '  fs.renameSync(tmp, file);',
      "  console.log('STALE_TAIL_' + n);",
      `}, ${PRODUCER_TICK_MS});`,
    ].join('\n'),
  ], { cols: 120, rows: 32 });
  await waitForTerminalOutput(page, 'STALE_HIDDEN_READY', { sessionId });

  await page.evaluate(() => {
    const original = WebSocket.prototype.send;
    window.__ctmSentTypes = [];
    WebSocket.prototype.send = function recordSentTypes(payload) {
      try { window.__ctmSentTypes.push(String(JSON.parse(String(payload)).type || '')); } catch {}
      return original.call(this, payload);
    };
  });

  const paintedBeforeHide = await readPaintedTail(page, sessionId);
  const hiddenTarget = Math.max(paintedBeforeHide.max, readProducerProgress(progressFile)) + HIDDEN_TICKS;

  await setTestVisibility(page, 'hidden');
  // The ordered event the 60 s hold stood in for is the PRODUCER's own
  // progress -- the hidden window must carry real PTY output, and it ends when that output exists,
  // not when a clock says so. The counter is the producer's, so a loaded host stretches the wait
  // without moving the verdict (the poll's own deadline is a hang guard: expect.timeout = 60000,
  // playwright.config.js:28).
  await expect.poll(() => readProducerProgress(progressFile), {
    message: `producer reaches ${hiddenTarget} lines while the page is hidden`,
  }).toBeGreaterThanOrEqual(hiddenTarget);
  await setTestVisibility(page, 'visible');

  // The catch-up is the state the assertions below read (no deadline and no polling interval of
  // its own, so a real hang still fails with Playwright's own timeout error and a loaded host only
  // makes the wait longer). The pane must paint output produced during the hidden window: paint
  // liveness past the pre-hide stamp (it is only stamped by a render while the page is visible and
  // active, public/index.html:14676-14679) AND a `STALE_TAIL_<n>` at or past the hidden-period target the
  // producer reached -- the same `>= 900 lines accumulated while hidden` witness the 60 s window
  // used, now read against the producer's published counter instead of its elapsed time.
  await page.waitForFunction(({ id, paintBefore, target }) => {
    const session = window._ctmState.sessions.get(id);
    if (!session?.term || Number(session._paintLivenessAt || 0) <= paintBefore) return false;
    const buffer = session.term.buffer.active;
    for (let i = Math.max(0, buffer.length - 40); i < buffer.length; i++) {
      const text = buffer.getLine(i)?.translateToString(true) || '';
      const match = text.match(/STALE_TAIL_(\d+)/);
      if (match && Number(match[1]) >= target) return true;
    }
    return false;
  }, { id: sessionId, paintBefore: paintedBeforeHide.paint, target: hiddenTarget });

  const sentTypes = await page.evaluate(() => window.__ctmSentTypes);
  for (const deleted of ['client-visibility', 'set-visible', 'subscribe', 'unsubscribe']) {
    expect(sentTypes, `no '${deleted}' on the wire`).not.toContain(deleted);
  }
  await expect(page.locator('#restart-banner')).not.toHaveClass(/active/);
});
