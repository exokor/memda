'use strict';
// Recorded-shape scenario: replay a recorded Claude Code tool-turn into a session,
// switch to a filler tab, switch back. Asserts the original tab is NOT
// empty and NOT misformatted after the round-trip.
//
// User-reported bug:
//   1. Switch to a tab → completely empty terminal
//   2. Switch to another tab and back → content reappears
// The mock-program suite never caught this because mocks emit
// cursor-up + erase, while real CC uses cursor-forward overwrite +
// truecolor + synchronized-update wrappers — a different snapshot path.
//
// Fixtures:
//   tests/rendering/fixtures/synthetic-cc/tool-turn.ansi (89 572 B Ink sticky block)
//   tests/rendering/fixtures/synthetic-cc/startup.ansi   (5 009 B banner)

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, switchTab,
  getTerminalText, findRowWithText, getCellAt, installRenderIsolation,
  waitForTerminalActivationSettled,
} = require('../helpers/terminal-helpers');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');

installRenderIsolation(test);

// A paint barrier, not a delay: two animation frames run after the work
// above, so any layout or paint pass it triggered has landed. The same barrier
// openCTM applies (helpers/terminal-helpers.js:71). Unlike the fixed sleeps it
// replaces, load cannot shorten it.
async function settlePaint(page) {
  await page.evaluate(() => new Promise((resolve) => {
    requestAnimationFrame(() => requestAnimationFrame(resolve));
  }));
}

test.describe('Real CC tab-switch round-trip', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('80 KB tool-turn survives switch-away-and-back without going blank', async ({ page }) => {
    test.setTimeout(90000);

    // Session A: a recorded CC tool-turn byte stream.
    const sidA = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'tool-turn.ansi'),
      '--keep-alive-ms=60000',
    ]);
    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sidA });
    await settlePaint(page); // the fixture's write has parsed; let its paint land

    // Capture pre-switch text — we'll diff against this after round-trip.
    const beforeText = await getTerminalText(page, sidA);
    const beforeFoldRows = (beforeText.match(/⎿/g) || []).length;
    expect(beforeFoldRows).toBeGreaterThan(0); // sanity — fixture has 38 of these

    // Session B: filler. Switch off A long enough for the WebGL context
    // to be reclaimed by Chrome under high-pressure conditions.
    const sidB = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===FILLER===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===FILLER===', { sessionId: sidB });

    await switchTab(page, sidB);
    await settlePaint(page); // A is now hidden; let the switch paint land

    // Switch BACK to A. This is the user-reported failure point.
    await switchTab(page, sidA);

    // The barrier is the marker below, not a restore budget: switchTab already
    // returned on the activation/restore settling (its own fit/reflow timer
    // cleared, two frames painted), and this wait keeps polling until the
    // restored buffer really carries the original content.
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('⎿')) return true;
      }
      return false;
    }, sidA);

    const afterText = await getTerminalText(page, sidA);

    // PRIMARY ASSERT: terminal MUST NOT be empty after switch-back.
    expect(afterText.trim().length, 'terminal blank after switch-back').toBeGreaterThan(100);

    // No raw escape bytes should leak — that's misformatting.
    expect(afterText).not.toContain(String.fromCharCode(0x1b));
    for (const literal of ['?2026h', '?2026l', '?2004h', '?1004h']) {
      expect(afterText, `control-fragment "${literal}" leaked after restore`).not.toContain(literal);
    }

    // Fold-indicators should still be present (snapshot replay must include them).
    const afterFoldRows = (afterText.match(/⎿/g) || []).length;
    expect(afterFoldRows, 'fold-indicator count should not drop on restore').toBeGreaterThan(0);
  });

  test('startup banner survives switch-away-and-back without misformat', async ({ page }) => {
    test.setTimeout(60000);

    const sidA = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'startup.ansi'),
      '--keep-alive-ms=30000',
    ]);
    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sidA });
    await settlePaint(page); // the fixture's write has parsed; let its paint land

    // Find the row containing "Claude" — that's the visible banner.
    const claudeRowBefore = await findRowWithText(page, 'Claude', sidA);
    expect(claudeRowBefore).toBeGreaterThanOrEqual(0);

    const sidB = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===B===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===B===', { sessionId: sidB });

    await switchTab(page, sidB);
    await settlePaint(page); // A is now hidden; let the switch paint land
    await switchTab(page, sidA);

    // Wait until "Claude" reappears in the buffer.
    await page.waitForFunction((sid) => {
      const s = window._ctmState.sessions.get(sid);
      if (!s || !s.term) return false;
      const buf = s.term.buffer.active;
      for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (line && line.translateToString(true).includes('Claude')) return true;
      }
      return false;
    }, sidA);

    const text = await getTerminalText(page, sidA);
    expect(text).toContain('Claude');
    expect(text).not.toContain(String.fromCharCode(0x1b));

    // Truecolor banner must still produce a non-default-fg cell — if the
    // restored buffer dropped color attrs, all cells would be default.
    const claudeRowAfter = await findRowWithText(page, 'Claude', sidA);
    expect(claudeRowAfter).toBeGreaterThanOrEqual(0);
    let coloredFound = false;
    // Scan the few rows around Claude — color spans the logo banner above
    // and version line below.
    const minRow = Math.max(0, claudeRowAfter - 8);
    const maxRow = claudeRowAfter + 2;
    for (let row = minRow; row <= maxRow && !coloredFound; row++) {
      for (let col = 0; col < 80; col++) {
        const cell = await getCellAt(page, row, col, sidA);
        if (!cell || !cell.char || cell.char === ' ') continue;
        if (cell.fg && cell.fg !== 0 && cell.fg !== -1) { coloredFound = true; break; }
      }
    }
    expect(coloredFound, 'truecolor cells lost on snapshot restore').toBe(true);
  });

  test('snapshot at mismatched dims does NOT render misformatted content', async ({ page }) => {
    test.setTimeout(60000);

    const sidA = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'tool-turn.ansi'),
      '--keep-alive-ms=30000',
    ]);
    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sidA });
    await settlePaint(page); // the fixture's write has parsed; let its paint land

    const sidB = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===B===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===B===', { sessionId: sidB });

    // Toggle the queue panel ON while we're on B — this changes the column
    // budget for sidA's terminal, so when we switch back the cached
    // snapshot at OLD cols won't match the new term width. The legacy code
    // path used to render the OLD-width data into the NEW-width terminal,
    // producing misformatted output for ~500ms before a reflow corrected
    // it. The fix is to suppress the write entirely on dim-mismatch and
    // wait for a fresh, dim-correct snapshot.
    await switchTab(page, sidB);
    await page.evaluate(() => { if (typeof toggleQueuePanel === 'function') toggleQueuePanel(); });
    await settlePaint(page); // the panel toggle's layout change has painted
    await switchTab(page, sidA);
    // No reflow budget: switchTab returned only after the activation settling
    // released its fit/reflow timer (terminal-helpers waitForTerminalActivationSettled)
    // and painted two frames, so the dim-correct reflow is already complete and
    // the leak checks below read the settled buffer.
    await settlePaint(page);

    const text = await getTerminalText(page, sidA);

    // The terminal should not be empty.
    expect(text.trim().length, 'terminal blank after queue-panel resize round-trip').toBeGreaterThan(50);
    // No raw escape leakage.
    expect(text).not.toContain(String.fromCharCode(0x1b));
    // No control-fragment leakage caused by misaligned write.
    for (const literal of ['?2026h', '?2026l', '?2004h', '?1004h']) {
      expect(text, `control-fragment "${literal}" leaked after dim-mismatch`).not.toContain(literal);
    }
    // Restore queue state to avoid bleeding into other tests.
    await page.evaluate(() => { if (typeof toggleQueuePanel === 'function') toggleQueuePanel(); });
  });

  test('rapid switch storm: 10 round-trips preserve content and grid width', async ({ page }) => {
    test.setTimeout(240000);

    const sidA = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'tool-turn.ansi'),
      '--keep-alive-ms=60000',
    ]);
    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sidA });
    await settlePaint(page); // the fixture's write has parsed; let its paint land

    // Two filler sessions. Switching A → B → C → A → B → A exercises the
    // pre-cache path AND the snapshot-retry path under timing pressure.
    const sidB = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===B===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===B===', { sessionId: sidB });

    const sidC = await createSession(page, 'node', [
      '-e', 'process.stdout.write("===C===\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, '===C===', { sessionId: sidC });

    for (let i = 0; i < 10; i++) {
      await switchTab(page, sidB);
      await switchTab(page, sidC);
      const priorActivationSequence = await page.evaluate((sid) => {
        return Number(window._ctmState.sessions.get(sid)?._terminalActivationSeq || 0);
      }, sidA);
      await switchTab(page, sidA);
      await waitForTerminalActivationSettled(page, sidA, { afterSequence: priorActivationSequence });
      // No restore beat: waitForTerminalActivationSettled above is the barrier
      // (the activation fit/reflow timer released, two frames painted), so the
      // reads below are taken on the settled buffer, not after a fixed delay.
      await settlePaint(page);
      const text = await getTerminalText(page, sidA);
      expect(text.trim().length, `iteration ${i}: tab blank after switch storm`).toBeGreaterThan(50);
      expect(text, `iteration ${i}: ⎿ glyph lost on restore`).toContain('⎿');
      const geometry = await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        const screen = s.container.querySelector('.xterm-screen');
        const viewport = s.container.querySelector('.xterm-viewport');
        const xterm = s.container.querySelector('.xterm');
        let proposal = null;
        try { proposal = s.fitAddon.proposeDimensions(); } catch {}
        let cellWidth = 0;
        try { cellWidth = s.term._core._renderService.dimensions.css.cell.width || 0; } catch {}
        return {
          screenWidth: screen?.getBoundingClientRect().width || 0,
          viewportWidth: viewport?.getBoundingClientRect().width || 0,
          xtermWidth: xterm?.getBoundingClientRect().width || 0,
          containerWidth: s.container.getBoundingClientRect().width,
          cellWidth,
          cols: s.term.cols,
          rows: s.term.rows,
          proposal,
          measured: s._terminalDimsMeasured,
          lastResizeCols: s._lastResizeSentCols,
          // A runtime reset deleted activation V2 (_terminalActivationV2State,
          // _terminalActivationV2TransactionInFlight — the latter would ReferenceError
          // if called directly); asserting the resume-state reducer's `.state` instead.
          // Diagnostic fields only (surfaced via JSON.stringify(geometry) on assertion failure).
          activationPhase: _resumeStateForSession(s)?.state || '',
          activationInFlight: !['live', 'awaiting_user', 'degraded', 'error']
            .includes(_resumeStateForSession(s)?.state),
          inputHold: _terminalInputDisplayHoldActive(s),
          claudeHold: _claudeTuiResizeHoldActive(s),
          codexHold: _codexNativeComposerLayoutHoldActive(s),
          agentTui: _isAgentTuiSession(s),
          streaming: _isSessionStreaming(s),
          settleTimer: !!s._activationSettleFitTimer,
        };
      }, sidA);
      expect(geometry.cellWidth, JSON.stringify(geometry)).toBeGreaterThan(0);
      expect(geometry.proposal, JSON.stringify(geometry)).toBeTruthy();
      expect(Math.abs(geometry.proposal.cols - geometry.cols), JSON.stringify(geometry))
        .toBeLessThanOrEqual(1);
    }
  });
});
