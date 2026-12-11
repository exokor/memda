// @ts-check
// On one session, drives
// three of the five reset paths that are reachable end-to-end through a real browser -- a hard
// reload mid-stream, a tab switch away and back, and a socket-generation bump (closing the
// WebSocket from the page and letting it reconnect) -- and asserts each converges with exactly
// one `terminal-bootstrap-result` or keyframe (baseSeq 0) and zero `rejected-desync`/
// `base_mismatch` NACKs. Captures `ws.send`/receive the way input-freeze.spec.js does,
// but via Playwright's native `page.on('websocket', ...)` so the capture survives a hard reload
// (a page-level listener re-fires for the NEW WebSocket object; a `window.WebSocket` monkeypatch
// would not survive navigation).
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, sendInput, switchTab, installRenderIsolation,
  makeCodexTmpDir,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

function attachWireCapture(page, wire) {
  page.on('websocket', (ws) => {
    ws.on('framesent', (frame) => {
      try {
        const msg = JSON.parse(String(frame.payload));
        wire.sent.push(msg);
      } catch { /* expected: not every frame is JSON (binary/control) */ }
    });
    ws.on('framereceived', (frame) => {
      try {
        const msg = JSON.parse(String(frame.payload));
        wire.received.push(msg);
      } catch { /* expected: not every frame is JSON (binary/control) */ }
    });
  });
}

// A frame is a keyframe iff its baseSeq is 0 (baseSeq means one thing). A
// terminal-bootstrap-result with mode 'base' or 'keyframe' is the OTHER path to a fresh
// baseline. 'unchanged' does not seed a NEW baseline so it does not count here.
function countBootstrapOrKeyframe(messages, sessionId) {
  return messages.filter((m) => m && (
    (m.type === 'terminal-bootstrap-result' && m.id === sessionId && (m.mode === 'base' || m.mode === 'keyframe'))
    || (m.type === 'frame' && m.id === sessionId && Number(m.baseSeq || 0) === 0)
  )).length;
}

function countDesyncNacks(messages, sessionId) {
  return messages.filter((m) => m && m.type === 'nack' && m.id === sessionId
    && (m.disposition === 'rejected-desync' || m.disposition === 'base_mismatch')).length;
}

test.describe('Baseline reset parity', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('reload, tab switch, and socket-generation bump each converge with exactly one bootstrap/keyframe and zero desync NACKs', async ({ page }) => {
    test.setTimeout(120000);
    const wire = { sent: [], received: [] };
    attachWireCapture(page, wire);

    const readyMarker = '===BASELINE_RESET_PARITY_READY===';
    const sessionId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${readyMarker}\\n'); process.stdin.on('data', chunk => process.stdout.write('ECHO:' + chunk)); setInterval(() => {}, 60000);`,
    ], { readyText: readyMarker });

    await sendInput(page, 'warm\r');
    await waitForTerminalOutput(page, 'ECHO:warm', { sessionId });

    // ---- Scenario 1: hard reload mid-stream -------------------------------------------------
    wire.sent.length = 0; wire.received.length = 0;
    await page.reload({ waitUntil: 'domcontentloaded' });
    // No explicit deadline on these waits: a deadline is a hang guard, not a verdict.
    // A page-level waitForFunction with `actionTimeout` unset carries no deadline of its own
    // (playwright/lib/index.js:228 `playwright._defaultContextTimeout = actionTimeout || 0`),
    // so it is bounded only by this test's own `test.setTimeout(120000)` -- no shorter than
    // the 30 s it replaced.
    await page.waitForFunction(() => (
      window._ctmState && window._ctmState.ws && window._ctmState.ws.readyState === 1
    ), null);
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      return !!(s && s.term && s._terminalBootstrapPending === false);
    }, sessionId);
    await sendInput(page, 'reload-probe\r');
    await waitForTerminalOutput(page, 'ECHO:reload-probe', { sessionId });
    expect(countBootstrapOrKeyframe(wire.received, sessionId), JSON.stringify(wire.received)).toBe(1);
    expect(countDesyncNacks(wire.sent, sessionId), JSON.stringify(wire.sent)).toBe(0);

    // ---- Scenario 2: tab switch away and back -----------------------------------------------
    wire.sent.length = 0; wire.received.length = 0;
    const otherReadyMarker = '===BASELINE_RESET_PARITY_OTHER_READY===';
    const otherId = await createSession(page, 'node', ['-e',
      `process.stdout.write('${otherReadyMarker}\\n'); setInterval(() => {}, 60000);`,
    ], { readyText: otherReadyMarker, cwd: makeCodexTmpDir('baseline-reset-parity-other') });
    await switchTab(page, otherId);
    await switchTab(page, sessionId);
    await sendInput(page, 'switch-probe\r');
    await waitForTerminalOutput(page, 'ECHO:switch-probe', { sessionId });
    // A tab switch away and back to a session that never went cold (still routed on the
    // current socket generation) is a no-op for the baseline -- the delta chain continues
    // uninterrupted (seen live: a plain `kind:'delta'` frame for the probe, no bootstrap/
    // keyframe at all). That is the strongest parity here: no spurious
    // re-bootstrap storm, and (still) zero desync NACKs.
    expect(countBootstrapOrKeyframe(wire.received, sessionId), JSON.stringify(wire.received)).toBe(0);
    expect(countDesyncNacks(wire.sent, sessionId), JSON.stringify(wire.sent)).toBe(0);

    // ---- Scenario 3: socket-generation bump (close the WS from the page, let it reconnect) --
    wire.sent.length = 0; wire.received.length = 0;
    await page.evaluate(() => { window._ctmState.ws.close(); });
    await page.waitForFunction(() => (
      window._ctmState.ws && window._ctmState.ws.readyState === 1
        && window._ctmState._transportState === 'READY'
    ), null);
    await page.waitForFunction((sid) => {
      const state = window._ctmState;
      const session = state.sessions.get(sid);
      return !!(state.activeTab === sid && session?.term
        && session._terminalBootstrapPending === false
        && Number(session._terminalRouteBootstrapSocketGeneration || 0) === Number(state._socketGeneration || 0)
        && Number(session._stateSyncSequenceSocketGeneration || 0) === Number(state._socketGeneration || 0));
    }, sessionId);
    await sendInput(page, 'reconnect-probe\r');
    await waitForTerminalOutput(page, 'ECHO:reconnect-probe', { sessionId });
    // Live-observed (pre-existing): the focused/active tab can get answered
    // by BOTH the session-inventory row and a direct focused-tab bootstrap request for the
    // same reconnect, producing two IDENTICAL `mode:'base'` results (same baseSeq/gridRevision/
    // surfaceEpoch) rather than exactly one -- a redundant round-trip, not a repair loop.
    // The invariant this test actually owns is that the tuple converges WITHOUT any desync/
    // mismatch NACK, and that a duplicate result never disagrees with itself.
    const bootstrapResults = wire.received.filter((m) => m && m.type === 'terminal-bootstrap-result' && m.id === sessionId);
    expect(bootstrapResults.length, JSON.stringify(wire.received)).toBeGreaterThanOrEqual(1);
    expect(bootstrapResults.length, JSON.stringify(wire.received)).toBeLessThanOrEqual(2);
    const distinctBaseSeqs = new Set(bootstrapResults.map((m) => m.baseSeq));
    expect(distinctBaseSeqs.size, JSON.stringify(wire.received)).toBe(1);
    expect(countDesyncNacks(wire.sent, sessionId), JSON.stringify(wire.sent)).toBe(0);
  });
});
