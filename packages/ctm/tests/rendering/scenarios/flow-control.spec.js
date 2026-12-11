// @ts-check
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM, createSession, getTerminalText, installRenderIsolation,
} = require('../helpers/terminal-helpers');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');

installRenderIsolation(test);

// Backpressure replaces the old drop-then-repair output budget. The decisive
// difference from output-budget.spec.js: here the complete 1.2MB stream + the
// ===END=== marker must render LIVE on the active tab with NO tab switch — the
// budget path could only recover the end marker after switching away and back
// (forcing a snapshot restore). We also assert a pause/resume pair was emitted,
// proving the PTY was actually throttled rather than the bytes being dropped.
test.describe('Flow control (backpressure)', () => {
  test('renders the complete stream with no tab switch and emits a pause/resume pair', async ({ page }) => {
    test.setTimeout(90000);
    await openCTM(page);

    // Capture outgoing flow-control messages (re-hook across any reconnect).
    await page.evaluate(() => {
      window.__flowMsgs = [];
      const decide = window.FlowControlPolicy.decide;
      window.FlowControlPolicy.decide = (opts) => decide({
        ...opts,
        highWatermark: 1,
        lowWatermark: 0,
      });
      // Patch the WebSocket prototype itself (once) instead of polling for
      // window._ws to reappear after a reconnect — every instance, including
      // ones created later by a reconnect, already has this send() wrapper.
      const origSend = WebSocket.prototype.send;
      WebSocket.prototype.send = function flowHookedSend(data) {
        try { const m = JSON.parse(data); if (m && m.type === 'flow') window.__flowMsgs.push(m); } catch {}
        return origSend.call(this, data);
      };
    });

    const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-flow-gate-'));
    const gateFile = path.join(gateDir, 'go');
    const sessionRapid = await createSession(page, 'node', [
      path.join(MOCK_DIR, 'rapid-output.js'), `--start-when-file=${gateFile}`,
    ], { readyText: 'RAPID-READY' });

    // The viewer is attached and rendering live; only now release the burst, so
    // every byte of it is LIVE output (not a bootstrap/seed snapshot, which is
    // exempt from backpressure by design).
    fs.writeFileSync(gateFile, '');

    // Stay on the tab — backpressure must let the whole stream through live.
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('===END===')) return true;
      }
      return false;
    }, sessionRapid);

    fs.rmSync(gateDir, { recursive: true, force: true });
    const text = await getTerminalText(page);
    expect(text).toContain('===END===');

    // A pause then a resume must have fired during the 1.2MB burst, and we must
    // not leave the PTY paused.
    const flowMsgs = await page.evaluate(() => window.__flowMsgs || []);
    const actions = flowMsgs.map((m) => m.action);
    expect(actions).toContain('pause');
    expect(actions).toContain('resume');
    expect(actions[actions.length - 1]).toBe('resume');

    // Gens must be strictly increasing (so the server's stale-resume guard works).
    const gens = flowMsgs.map((m) => m.gen);
    for (let i = 1; i < gens.length; i++) {
      expect(gens[i]).toBeGreaterThan(gens[i - 1]);
    }

    // Let the browser paint the final frame (two rAF ticks) instead of a blind
    // sleep before the screenshot — the marker assertion above already proved
    // the stream content landed.
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const el = page.locator('.term-container.active .xterm-screen');
    await el.screenshot({ path: test.info().outputPath('flow-control-live-render.png') });
  });
});
