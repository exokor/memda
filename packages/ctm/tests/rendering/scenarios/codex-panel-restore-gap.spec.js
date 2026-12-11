'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

async function visibleGapStats(page, sessionId) {
  return page.evaluate((sid) => {
    const s = window._ctmState && window._ctmState.sessions.get(sid);
    if (!s || !s.term) return { missing: true };
    const buf = s.term.buffer.active;
    const first = buf.viewportY || 0;
    const rows = [];
    for (let row = first; row < first + s.term.rows; row++) {
      const line = buf.getLine(row);
      rows.push(line ? line.translateToString(true).trimEnd() : '');
    }
    let maxBlankRun = 0;
    let currentBlankRun = 0;
    let seenText = false;
    let textRows = 0;
    const blankRuns = [];
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].trim()) {
        textRows++;
        if (seenText && currentBlankRun) blankRuns.push(currentBlankRun);
        if (seenText) maxBlankRun = Math.max(maxBlankRun, currentBlankRun);
        seenText = true;
        currentBlankRun = 0;
      } else if (seenText) {
        currentBlankRun++;
      }
    }
    return {
      baseY: buf.baseY,
      viewportY: buf.viewportY,
      cursorY: buf.cursorY,
      rowsCount: s.term.rows,
      textRows,
      maxBlankRun,
      blankRuns,
      target: typeof _terminalFollowViewportTarget === 'function'
        ? _terminalFollowViewportTarget(s)
        : null,
      sample: rows,
      hasTopMarker: rows.some((row) => row.includes('PANEL_RESTORE_TOP')),
      hasBottomMarker: rows.some((row) => row.includes('PANEL_RESTORE_BOTTOM')),
      hasPrompt: rows.some((row) => row.startsWith('› ')),
      hasDone: rows.some((row) => row.includes('PANEL_RESTORE_DONE')),
    };
  }, sessionId);
}

test.describe('Codex panel restore viewport', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('switching to Models and back does not expose a sparse lost-output gap', async ({ page }) => {
    test.setTimeout(60000);

    await page.setViewportSize({ width: 1440, height: 1180 });
    // Emit the restore body as REAL PTY output (not a client-only onOutput
    // inject): under state-sync, leaving for the Models panel disposes the
    // terminal and switching back restores from the SERVER's headless snapshot.
    // Only output the server actually saw is preserved — a client-injected body
    // would vanish on restore. The runner writes it to stdout so the server's
    // headless terminal captures it and the snapshot round-trips it.
    const runner = path.join(os.tmpdir(), `codex-panel-restore-gap-${process.pid}-${Date.now()}.js`);
    const body = [
      '• Ran git branch --contains cafe123 && git log --oneline --all --grep "unblock eval schema migration"',
      'PANEL_RESTORE_TOP: eval schema migration found in three branches',
      ...Array.from({ length: 36 }, (_, i) => 'PANEL_RESTORE_OUTPUT_' + String(i).padStart(2, '0')),
      '• Ran node -e "const brain=require(\'./brain\'); summarizeEvalRun()"',
      'PANEL_RESTORE_BOTTOM: eval run output is still present',
      '',
      '› Implement {feature}',
      'PANEL_RESTORE_DONE',
      'gpt-5.5 xhigh fast · ~/ws/project/.claude/worktrees/codex-evaluation',
    ].join('\r\n') + '\r\n';
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
function write(data) { process.stdout.write(data); }
write('READY\\r\\n');
write(${JSON.stringify(body)});
setInterval(() => {}, 60000);
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 120, rows: 30 });
      await waitForTerminalOutput(page, 'READY', { sessionId: sid });
      // Tag the client session as codex so the codex viewport/restore policy runs.
      await page.evaluate((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        s.meta = { ...(s.meta || {}), agentType: 'codex', cmd: '/opt/homebrew/bin/codex' };
      }, sid);
      await waitForTerminalOutput(page, 'PANEL_RESTORE_BOTTOM', { sessionId: sid });
      // The buffer holding the marker is not the same fact as the viewport showing it: the
      // assertions below read this session's own viewport rows. Wait on that state instead of
      // a fixed 800 ms settle.
      await expect.poll(async () => (await visibleGapStats(page, sid)).hasBottomMarker, {
        message: 'the restored frame is painted and the viewport settled on it',
      }).toBe(true);

      const beforePanel = await visibleGapStats(page, sid);
      expect(beforePanel.hasTopMarker, JSON.stringify(beforePanel)).toBe(true);
      expect(beforePanel.hasBottomMarker, JSON.stringify(beforePanel)).toBe(true);

      await page.evaluate(() => activateTab('models'));
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return window._ctmState.activeTab === 'models' && s && (s.term || s.needsTerminal);
      }, sid);
      // A causal barrier, not a delay: the switch-away above is synchronous, so what is
      // left to observe is the panel swap it triggers. Two animation frames run after it (the
      // barrier helpers/terminal-helpers.js:71 uses) -- a paint or a disposal scheduled on the
      // frame loop would have landed by then. The restore path the switch-back exercises is
      // proven by the waits and assertions below, not by this wait.
      await page.evaluate(() => new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }));

      await page.evaluate((sessionId) => activateTab(sessionId), sid);
      await page.waitForFunction((sessionId) => {
        const s = window._ctmState.sessions.get(sessionId);
        return window._ctmState.activeTab === sessionId && s && s.term && !s._snapshotPending;
      }, sid);
      await waitForTerminalOutput(page, 'PANEL_RESTORE_DONE', { sessionId: sid });
      // Same viewport-state wait as above, for the restore that landed after the round trip.
      await expect.poll(async () => (await visibleGapStats(page, sid)).hasDone, {
        message: 'the restored frame is painted and the viewport settled on it',
      }).toBe(true);

      const stats = await visibleGapStats(page, sid);
      expect(stats.missing).toBeFalsy();
      expect(stats.hasDone, JSON.stringify(stats)).toBe(true);
      expect(stats.hasTopMarker, JSON.stringify(stats.sample)).toBe(true);
      expect(stats.hasBottomMarker, JSON.stringify(stats.sample)).toBe(true);
      expect(stats.maxBlankRun, JSON.stringify(stats.sample)).toBeLessThan(Math.max(8, Math.floor(stats.rowsCount * 0.18)));
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
