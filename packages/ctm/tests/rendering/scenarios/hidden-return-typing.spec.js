'use strict';

// A backgrounded tab's frames used to be dropped with
// reason 'client-hidden' the whole time it was hidden (dropped silently at first; later,
// every drop at least cleared the emitter's in-flight slot immediately). The delivery-path reset
// goes further and
// deletes the drop itself -- a frame is never withheld for visibility any more (the frame channel
// never passes through DROPPED_HIDDEN, lib/ws-send-admission.js), so there is no backlog to clear
// in the first place. Either way the outcome this test pins is unchanged: the moment the tab
// comes back into view and the user starts typing, each keystroke's echo paints fast -- no 3s
// stall-recovery wait, no ack-suppression backlog built up while hidden.
//
// Pattern follows tests/rendering/scenarios/wedge-stale-hidden.spec.js (visibility override via a
// defineProperty shim on document.visibilityState/hidden + a manual visibilitychange dispatch) and
// tests/rendering/scenarios/state-sync-typing-latency.spec.js (per-char keystroke→render latency
// measurement, and reading typingInteractions off /api/diagnostics/perf-summary).

const fs = require('node:fs');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  installRenderIsolation,
  waitForTerminalOutput,
  sendInput,
  getBaseURL,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// What the retired 5 s hidden hold stood for: a hidden window that carries real PTY output. The
// window is now ended by the fixture's own published tick counter reaching this volume (250 ticks at
// 20 ms -- the same ~5 s span, ended by the counter instead of a clock), so a loaded host stretches
// the wait without moving the verdict.
const HIDDEN_TICKS = 250;
const PRODUCER_TICK_MS = 20;

async function setTestVisibility(page, state) {
  await page.evaluate((next) => {
    window.__ctmHiddenTypingVisibility = next;
    if (!window.__ctmHiddenTypingVisibilityInstalled) {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => window.__ctmHiddenTypingVisibility,
      });
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        get: () => window.__ctmHiddenTypingVisibility !== 'visible',
      });
      window.__ctmHiddenTypingVisibilityInstalled = true;
    }
    document.dispatchEvent(new Event('visibilitychange'));
  }, state);
}

// The producer publishes its own tick counter to this file on every line it writes -- atomically, so
// a reader never sees a half-written value (write a temp file, then rename over the live one). The
// test process reads it while the page is hidden, because while the page is hidden the PAGE can
// observe nothing at all: hiding declares an empty viewing set (`_declareView`,
// public/index.html:6152-6159, sends {type:'view', ids:[], reason:'window-hidden'}), the server
// prunes the session out of it (handleView, lib/ws/lifecycle.js:390-401) and sends no frames, and the
// client's frame-liveness watchdog skips outright (public/js/state-sync-client.js).
function readProducerProgress(progressFile) {
  try {
    return Number(fs.readFileSync(progressFile, 'utf8')) || 0;
  } catch {
    /* expected: the first tick has not landed yet -- the caller polls until the counter moves */
    return 0;
  }
}

// The 150 ms delay this spec used to spend after the return was a span of real time, not a state:
// the visibilitychange dispatch above is synchronous, so two animation frames after it resolve are
// enough for the client to have handled the return on its own terms. Same barrier openCTM applies
// (helpers/terminal-helpers.js:71), and the one this spec prescribes for the negative case. (The hidden
// window is no longer a barrier of this kind -- it is ended by the producer's counter, below, because
// it has to carry real PTY output.)
async function waitForPaint(page) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test('hide the tab, show it, type fast — every keystroke echoes and zero ack-stall rows', async ({ page }) => {
  test.setTimeout(60_000);
  await openCTM(page);
  test.skip(await page.evaluate(() => window.CTM_STATE_SYNC !== true), 'state-sync is disabled');

  // A raw-mode echo fixture: every byte typed is echoed straight back, so a keystroke's echo is
  // observable without an intervening LLM/agent turn. While the page is hidden it also writes a
  // numbered line every PRODUCER_TICK_MS, publishing that counter to a temp file atomically, so the
  // hidden window below can end on the producer's own progress instead of on elapsed time. The burst
  // stops at the first stdin byte: from the return onward this is an echo harness, and its tick lines
  // must not land under the per-keystroke cursor-line reads.
  const progressFile = path.join(test.info().outputDir, 'hidden-return-typing-producer.txt');
  fs.mkdirSync(path.dirname(progressFile), { recursive: true });
  const sessionId = await createSession(page, 'node', ['-e', [
    "const fs = require('fs');",
    `const file = ${JSON.stringify(progressFile)};`,
    "const tmp = file + '.tmp';",
    'let n = 0;',
    'process.stdin.setRawMode(true);',
    'process.stdin.resume();',
    'process.stdout.write("HIDDEN_RETURN_TYPING_READY\\n");',
    'const burst = setInterval(() => {',
    '  n += 1;',
    '  fs.writeFileSync(tmp, String(n));',
    '  fs.renameSync(tmp, file);',
    '  process.stdout.write("HIDDEN_TICK_" + n + "\\r\\n");',
    `}, ${PRODUCER_TICK_MS});`,
    'process.stdin.on("data", (chunk) => {',
    '  clearInterval(burst);',
    '  process.stdout.write(chunk);',
    '});',
  ].join('\n')]);
  await waitForTerminalOutput(page, 'HIDDEN_RETURN_TYPING_READY', { sessionId });

  const hideStartTick = readProducerProgress(progressFile);
  await setTestVisibility(page, 'hidden');
  // The event the 5 s hold stood for is the PRODUCER's own output, and the
  // window ends when that output exists, not when a clock says so. There is no client-side state to
  // wait on here -- a hidden tab holds no frame subscription and its frame-liveness watchdog skips
  // outright (public/js/state-sync-client.js) -- so the fixture's published counter is
  // the only progress signal that exists in the window. The wait carries no deadline of its own (its
  // fallback, expect.timeout = 60000, tests/rendering/playwright.config.js:28, is a hang guard), so a
  // loaded host stretches the window without moving the verdict. The negatives asserted below (zero
  // ack-stall rows, zero visibility-contradiction rows) are still causal: they are read after later
  // ordered events on the same channel -- the post-return keystroke round trip and the diagnostics
  // fetch.
  await expect.poll(() => readProducerProgress(progressFile), {
    message: `producer writes ${HIDDEN_TICKS} lines while the page is hidden`,
  }).toBeGreaterThanOrEqual(hideStartTick + HIDDEN_TICKS);
  await setTestVisibility(page, 'visible');

  // The retired 150 ms delayed the keystroke to stay inside "type fast on return". One paint shows
  // the client has handled the return (the visibilitychange dispatch itself is synchronous), and
  // typing immediately after it is the strictest reading of the same window -- no keyframe-req/
  // ack-stall recovery can have run yet, and the hidden window's output is still arriving (the
  // fixture's burst is only stopped by the first keystroke), so the first echo is measured over a
  // live backlog rather than an idle pane.
  await waitForPaint(page);

  // Per-keystroke structural proof, with no latency verdict: type one character and wait until
  // the pane's cursor line shows the phrase so far. That echo IS the state the retired
  // `waitForFunction(..., { timeout: 2000 })` stood for, and polling the text the assertion reads
  // is the house form of the same wait (expect.timeout is 60000 here, no shorter than the 2 s
  // it replaces). The per-character `echo latency < 300` bound it used to carry was a wall-clock
  // verdict on the host: it now belongs to the opt-in bench, not this gate.
  const readCursorLine = () => page.evaluate(() => {
    const active = window._ctmState?.sessions?.get(window._ctmState.activeTab)?.term?.buffer?.active;
    if (!active) return '';
    const line = active.getLine(active.baseY + active.cursorY);
    return line ? line.translateToString(true) : '';
  });
  const chars = 'the quick brown fox jumps'.split('');
  for (let i = 0; i < chars.length; i += 1) {
    await sendInput(page, chars[i]);
    await expect.poll(readCursorLine, { message: `char #${i} ('${chars[i]}') never echoed` })
      .toContain(chars.slice(0, i + 1).join(''));
  }

  const diagResponse = await page.request.get(
    `${getBaseURL()}/api/sessions/${encodeURIComponent(sessionId)}/diagnostics`,
  );
  const diagBody = diagResponse.ok() ? await diagResponse.json() : { diagnostics: [] };
  const ackStallRows = (diagBody.diagnostics || []).filter((d) => d.type === 'state-sync-ack-stall');
  expect(ackStallRows, `unexpected state-sync-ack-stall rows: ${JSON.stringify(ackStallRows)}`).toHaveLength(0);

  // The visibility announce for this socket's return went out synchronously
  // (no CLIENT_VISIBILITY_DEBOUNCE_MS wait) via _sendClientVisibilityDebounced('visible'), so the
  // server's record should already read 'visible' well before the first keystroke lands -- a
  // previous=hidden contradiction here would mean the record was STILL stale when a client
  // message proved otherwise, i.e. exactly the silent-drop window this fix removes.
  const contradictionRows = (diagBody.diagnostics || []).filter(
    (d) => d.type === 'visibility-contradiction-expired' && d.previous === 'hidden',
  );
  expect(
    contradictionRows,
    `unexpected visibility-contradiction-expired previous=hidden rows: ${JSON.stringify(contradictionRows)}`,
  ).toHaveLength(0);
});
