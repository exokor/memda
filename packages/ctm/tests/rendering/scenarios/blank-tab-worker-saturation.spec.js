// @ts-nocheck
// Regression test for: an idle tab switched back to after other tabs ran hot renders blank.
//
// Root cause: under headless worker saturation (many concurrent busy PTY sessions), the
// 8-second snapshot-serialize timeout fires before the worker gets around to our request.
// The listener was removed on timeout, so when the worker eventually did respond, the
// late response was DROPPED — leaving the server-side _cachedSnapshot null and the
// client's terminal blank. Subsequent retries also timed out.
//
// Fix: keep the listener registered past the soft 8s timeout (hard cap at 60s) and
// always populate the cache + forward to client when a late response arrives.
//
// This test simulates worker saturation by opening many sessions each producing
// continuous output, then idling one and switching back.

const fs = require('fs');
const path = require('path');
const { test, expect } = require('@playwright/test');
const {
  openCTM, createSession, waitForTerminalOutput,
  switchTab, getTerminalText, installRenderIsolation } = require('../helpers/terminal-helpers');

async function getSessionDiagnostics(page, sessionId) {
  return page.evaluate((sid) => {
    const st = window._ctmState;
    const s = st.sessions.get(sid);
    const info = {
      sessionExists: !!s,
      termExists: !!s?.term,
      hasCachedSnapshot: !!s?._cachedSnapshot,
      cachedSnapshotLen: s?._cachedSnapshot?.length || 0,
      activeTab: st.activeTab,
      termCols: null,
      termRows: null,
      linesWithContent: null,
      isBlank: null,
    };
    if (s?.term) {
      const buf = s.term.buffer.active;
      let linesWithContent = 0;
      const totalLines = Math.min(buf.length, s.term.rows);
      for (let r = 0; r < totalLines; r++) {
        const line = buf.getLine(r);
        if (line && line.translateToString(true).trim()) linesWithContent++;
      }
      info.termCols = s.term.cols;
      info.termRows = s.term.rows;
      info.linesWithContent = linesWithContent;
      info.isBlank = linesWithContent === 0;
    }
    return info;
  }, sessionId);
}

// The offered load the removed 90 s idle stood for: every busy session draws one frame per 30 ms,
// so 90 s is 3000 frames each for the server's headless workers to absorb.
const BACKLOG_FRAMES = 3000;

installRenderIsolation(test);

test.describe('Blank tab under worker saturation', () => {
  test.beforeEach(async ({ page }) => {
    await openCTM(page);
  });

  test('8 busy sessions + 90s idle + switch-back survives worker saturation', async ({ page }) => {
    test.setTimeout(300000); // 5 min
    const consoleMessages = [];
    page.on('console', (msg) => {
      const text = msg.text();
      if (text.includes('[snapshot]') || text.includes('Terminal')) {
        consoleMessages.push(`[${msg.type()}] ${text}`);
      }
    });

    // Session 0: target session we'll switch back to. Has a unique marker.
    const targetMarker = '===TARGET_SESSION_CONTENT===';
    const targetSid = await createSession(page, 'node', ['-e',
      `process.stdout.write("${targetMarker}\\nImportant line 2\\nImportant line 3\\n"); setInterval(()=>{},60000)`]);
    await waitForTerminalOutput(page, targetMarker, { sessionId: targetSid });
    console.log('[test] Target session created:', targetSid);

    // Sessions 1-7: busy sessions producing continuous heavy output to saturate worker.
    // Each writes ~2KB/sec of ANSI-escape-heavy output, mimicking Claude's TUI redraws.
    const busyProgram = `
      const cols = process.stdout.columns || 120;
      let tick = 0;
      function drawFrame() {
        // ANSI cursor + color + clear-line sequences — simulates TUI redraws
        const frame = '\\x1b[2J\\x1b[H' + // clear + home
          '\\x1b[1;36m╔' + '═'.repeat(cols - 2) + '╗\\x1b[0m\\n' +
          '\\x1b[1;33m  Tick: ' + tick + '  \\x1b[2m' + new Date().toISOString() + '\\x1b[0m\\n' +
          Array.from({length: 10}, (_, i) =>
            '\\x1b[3' + (i % 7 + 1) + 'm  Row ' + i + ': data chunk ' + (tick * 10 + i) + ' '.repeat(40) + '\\x1b[0m'
          ).join('\\n') + '\\n';
        process.stdout.write(frame);
        tick++;
        // Offered-load progress the test waits on (hidden sessions stream nothing to the page).
        if (tick % 50 === 0) require('fs').writeFileSync(process.argv[1], String(tick));
      }
      // Heavy output: every 30ms — will trigger budget throttling on the server
      setInterval(drawFrame, 30);
    `;
    const progressDir = test.info().outputPath('busy-progress');
    fs.mkdirSync(progressDir, { recursive: true });
    const progressFiles = [];
    const busySids = [];
    for (let i = 0; i < 7; i++) {
      const progressFile = path.join(progressDir, `busy-${i}`);
      progressFiles.push(progressFile);
      const sid = await createSession(page, 'node', ['-e', busyProgram, progressFile]);
      busySids.push(sid);
      console.log(`[test] Busy session ${i + 1}/7 created: ${sid.slice(0, 8)}`);
      // No fixed pause between creations: createSession resolves on the server's own
      // 'created' reply (terminal-helpers.js:89-130, server.js handleCreate), i.e. the awaited
      // ack is already the ordered event this pause stood in for. Nothing in the verdict reads
      // the gap.
    }

    // Confirm all sessions exist
    expect(busySids.length).toBe(7);

    // The last busy session is now active. The 90 s idle stood for "the busy sessions' output has
    // accumulated on the worker". Under state-sync a HIDDEN session streams nothing to this page
    // (no writer.queue, its frame seq stays at the bootstrap frame), so the backlog lives only on
    // the server. Wait on the offered load itself instead of the clock: each busy program
    // records its own frame count, and every one must have drawn BACKLOG_FRAMES frames. Hang guard
    // = the test's own timeout (expect.poll timeout 0).
    console.log('[test] All 8 sessions running. Waiting for the busy sessions to build a backlog...');
    const loadStart = Date.now();
    await expect.poll(() => Math.min(...progressFiles.map((file) => {
      try { return Number(fs.readFileSync(file, 'utf8')) || 0; } catch { /* expected: the program has not written its first count yet */ return 0; }
    })), { timeout: 0 }).toBeGreaterThanOrEqual(BACKLOG_FRAMES);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    console.log('[test] Backlog built, elapsed ms:', Date.now() - loadStart);

    // Pre-switch diagnostics
    let diag = await getSessionDiagnostics(page, targetSid);
    console.log('[diag] Target pre-switch:', JSON.stringify(diag));

    // Switch back to the target session. Under worker saturation, the snapshot request
    // may time out (8s soft). With the fix, a late response still populates the cache
    // and restores the terminal.
    console.log('[test] Switching back to target session...');
    await switchTab(page, targetSid);

    // Restore is an event, not a delay: the marker is painted when the (possibly late) snapshot
    // response lands. No inner deadline: waitForTerminalOutput defaults `timeout = 0`
    // (terminal-helpers.js:688), i.e. the test lifetime, so the file's own 300 s budget above is the
    // hang guard. A blank terminal still fails, and reports the diagnostics below.
    try {
      await waitForTerminalOutput(page, targetMarker, { sessionId: targetSid });
    } catch (e) {
      diag = await getSessionDiagnostics(page, targetSid);
      console.error('[FAILURE] Final diag:', JSON.stringify(diag));
      console.error('[FAILURE] Console tail:', consoleMessages.slice(-20).join('\n'));
      throw new Error(`Terminal blank after worker saturation + idle + switch-back`);
    }
    diag = await getSessionDiagnostics(page, targetSid);
    console.log('[diag] After restore:', JSON.stringify(diag));

    const text = await getTerminalText(page, targetSid);
    expect(text).toContain(targetMarker);
    expect(text).toContain('Important line 2');

    // Log any snapshot-related warnings — these indicate the fix path was exercised
    const snapshotWarnings = consoleMessages.filter(m => m.includes('[snapshot]'));
    console.log(`[test] Captured ${snapshotWarnings.length} snapshot-related console messages:`);
    for (const w of snapshotWarnings.slice(-10)) console.log('  ', w);
  });
});
