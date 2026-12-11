// Real-browser validation of the Codex busy-status SCAN THROTTLE (perf fix).
//
// Unit tests (tests/codex-busy-scan-throttle.test.js) pin the pure decision. This spec exercises the
// WIRED `window._terminalViewportHasCodexBusyStatus` in a real browser against an xterm-buffer-API
// object, proving:
//   1. busy detection still works on a real-API buffer (semantics preserved);
//   2. the throttle reuses the last result for a token change WITHIN the TTL window (the streaming
//      win — a continuously-writing session won't re-scan on every write);
//   3. after the TTL elapses it re-scans and reflects the now-idle buffer (status stays fresh).
// The leaf detector (_isCodexVisibleBusyTerminalLine) is asserted unchanged.

const { test, expect } = require('@playwright/test');
const { openCTM, installRenderIsolation } = require('../helpers/terminal-helpers');

installRenderIsolation(test);

test.describe('Codex busy-status scan throttle', () => {
  test('detects busy on a real-API buffer, throttles re-scan within TTL, re-scans after', async ({ page }) => {
    await openCTM(page);

    const result = await page.evaluate(() => {
      // Minimal object implementing ONLY the xterm buffer API the scanner reads.
      function makeTerm(lines, rows) {
        const start = Math.max(0, lines.length - rows);
        const active = {
          length: lines.length,
          baseY: start,
          viewportY: start,
          getLine(i) {
            const text = lines[i] != null ? String(lines[i]) : '';
            return { translateToString: () => text };
          },
        };
        return { rows, cols: 80, buffer: { active } };
      }

      const busyLines = ['ran a tool', 'printed output', 'Working (6m16s • esc to interrupt)'];
      const idleLines = ['ran a tool', 'printed output', '› type a message'];
      const s = { _id: 'throttle-test', meta: { cmd: 'codex' }, term: makeTerm(busyLines, 3), _terminalMutationSeq: 1 };
      window.__throttleTestSession = s;   // (3) samples it from the poll below

      const out = {};
      out.isCodex = window._isClientCodexSession(s);
      // (1) busy detected on the real-API buffer
      out.busyDetected = window._terminalViewportHasCodexBusyStatus(s);

      // (2) swap to an IDLE buffer + bump the token, but call immediately (< TTL) → throttled reuse
      s.term = makeTerm(idleLines, 3);
      s._terminalMutationSeq = 2;
      out.throttledStillBusy = window._terminalViewportHasCodexBusyStatus(s);

      // leaf detector unchanged
      out.leafBusy = window._isCodexVisibleBusyTerminalLine('• Working 5');
      out.leafIdle = window._isCodexVisibleBusyTerminalLine('› type a message');
      return out;
    });

    // (3) Past the TTL (120ms) the next call re-scans and reflects the idle buffer. Wait on that
    // state instead of sleeping past the TTL: every sample bumps the token, exactly as a
    // streaming session does, so only the elapsed-TTL branch can satisfy it — an unchanged token
    // would reuse the cached value forever. No deadline of its own; the per-test guard bounds it.
    await expect.poll(() => page.evaluate(() => {
      const s = window.__throttleTestSession;
      s._terminalMutationSeq += 1;
      return window._terminalViewportHasCodexBusyStatus(s);
    })).toBe(false);
    result.afterTtlIdle = await page.evaluate(
      () => window._terminalViewportHasCodexBusyStatus(window.__throttleTestSession));

    expect(result.isCodex).toBe(true);
    expect(result.busyDetected).toBe(true);          // detection preserved
    expect(result.throttledStillBusy).toBe(true);    // reused cached busy within TTL (the perf win)
    expect(result.afterTtlIdle).toBe(false);         // re-scanned after TTL → reflects idle
    expect(result.leafBusy).toBe(true);              // leaf detector unchanged
    expect(result.leafIdle).toBe(false);
  });
});
