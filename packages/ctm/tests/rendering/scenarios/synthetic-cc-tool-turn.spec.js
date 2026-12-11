'use strict';
// Recorded-shape scenario: replay a recorded Claude Code Bash tool turn
// (Ink sticky block + fold indicators + cursor-forward layout). Asserts
// xterm.js handles the cursor-forward overwrite path the way mocks
// (cursor-up + erase) cannot exercise.
//
// Fixture: tests/rendering/fixtures/synthetic-cc/tool-turn.ansi

const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');
const fs = require('fs');
const os = require('os');
const path = require('path');

const MOCK_DIR = path.join(__dirname, '..', 'helpers', 'mock-programs');
const REPLAY = path.join(MOCK_DIR, 'replay-fixture.js');

installRenderIsolation(test);

function writeClaudeReplayWrapper() {
  const runner = path.join(os.tmpdir(), `ctm-real-claude-replay-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.js`);
  fs.writeFileSync(runner, `#!/usr/bin/env node\n'use strict';\nrequire(${JSON.stringify(REPLAY)});\n`, 'utf8');
  fs.chmodSync(runner, 0o755);
  return runner;
}

// The "RAF settle" the removed 500 ms sleeps stood in for: the client's write pipeline for this
// session has drained and painted, with no restore/snapshot apply still in flight.
// `window._ctmGetTerminalRenderState` (public/index.html:20100) is the pipeline's own read of that
// state, so this waits on an event, never a span (the test's guard is the only bound).
async function waitForTerminalRenderQuiescent(page, sessionId) {
  await page.waitForFunction((sid) => {
    const s = window._ctmState?.sessions?.get(sid);
    if (!s || !s.term) return false;
    const render = window._ctmGetTerminalRenderState?.(sid) || {};
    if (render.chunking || render.scheduled || render.queuedChars || render.pendingWriteCount) return false;
    return !render.snapshotPending && !render.interimPending;
  }, sessionId);
}

async function installTerminalDirtyProbe(page) {
  await page.evaluate(() => {
    window.__terminalDirtyEvents = [];
    window._ctmState.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg && msg.type === 'terminal-dirty') window.__terminalDirtyEvents.push(msg);
      } catch {
        // ignore non-JSON websocket frames
      }
    });
  });
}

test.describe('Real CC tool-turn bytes', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('Ink sticky-block tool turn renders without escape leakage', async ({ page }) => {
    test.setTimeout(60000);

    const sid = await createSession(page, 'node', [
      REPLAY,
      path.join('synthetic-cc', 'tool-turn.ansi'),
      '--keep-alive-ms=2000',
    ]);

    await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });
    // The removed 500 ms sleep was the "RAF settle for 80 KB of escapes": wait on the write
    // pipeline having drained the whole fixture instead of on a span.
    await waitForTerminalRenderQuiescent(page, sid);

    const text = await getTerminalText(page, sid);

    // The raw escape byte must never survive into the visible buffer.
    // (CC prose legitimately contains substrings like "[1C" or "38;2;"
    // when discussing terminal sequences, so we assert on the unique
    // marker — the ESC byte itself — instead.)
    expect(text).not.toContain(String.fromCharCode(0x1b));

    // These fragment shapes also don't appear in normal prose and would
    // only show up if xterm.js failed to consume the introducing CSI/DCS.
    for (const literal of ['?2026h', '?2026l', '?2004h', '?1004h']) {
      expect(text).not.toContain(literal);
    }

    // Real CC tool-turn output uses the `⎿` fold-indicator glyph
    // before "+N lines" or tool-result tails. The fixture has 38 of
    // them; at least one must survive into the rendered buffer.
    expect(text).toContain('⎿');
  });

  test('recorded Claude Code tool-turn bytes do not trip the bulk-output dirty path', async ({ page }) => {
    test.setTimeout(60000);
    await installTerminalDirtyProbe(page);

    const runner = writeClaudeReplayWrapper();
    try {
      const sid = await createSession(page, runner, [
        path.join('synthetic-cc', 'tool-turn.ansi'),
        '--keep-alive-ms=2000',
      ]);

      await waitForTerminalOutput(page, '===FIXTURE_DONE===', { sessionId: sid });
      // Causal barrier for the "no dirty-path repair" assertion below: every write the 80 KB
      // fixture produced has drained through the pipeline, so a bulk-output repair that the
      // frames would have tripped has already had its chance to be reported on the wire.
      await waitForTerminalRenderQuiescent(page, sid);

      const dirtyEvents = await page.evaluate((sessionId) => {
        return (window.__terminalDirtyEvents || []).filter((evt) => evt.id === sessionId);
      }, sid);
      expect(dirtyEvents, 'Claude TUI redraw frames should stay live instead of entering output-budget repair').toHaveLength(0);

      const text = await getTerminalText(page, sid);
      expect(text).toContain('⎿');
      expect(text).not.toContain(String.fromCharCode(0x1b));
    } finally {
      fs.rmSync(runner, { force: true });
    }
  });
});
