'use strict';

const { test, expect } = require('@playwright/test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  getTerminalText,
  switchTab,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// The reads below assert on the live terminal buffer, so wait on the client's own render ledger
// instead of a fixed 500 ms spacer: fully rendered with nothing queued, scheduled or
// snapshot-pending (window._ctmGetTerminalRenderState, public/js/terminal/runtime-15.js:841). The
// runner streams its warnings in 4 ms chunks on one ordered byte stream, so a drained writer is the
// later event on that same channel that orders the buffer read.
async function waitForTerminalWritesDrained(page, sessionId) {
  await page.waitForFunction((sid) => {
    const snapshot = window._ctmGetTerminalRenderState && window._ctmGetTerminalRenderState(sid);
    return !!snapshot
      && !snapshot.scheduled && !snapshot.chunking
      && !snapshot.queuedChars && !snapshot.pendingWriteCount && !snapshot.pendingChars
      && !snapshot.snapshotPending;
  }, sessionId);
}

test.describe('Codex operational warning terminal output', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });

  test('repeated Codex startup warnings stay raw in live terminal and restored snapshots', async ({ page }) => {
    test.setTimeout(45000);

    const runner = path.join(os.tmpdir(), `ctm-codex-operational-warning-${process.pid}-${Date.now()}.js`);
    const invalidSkill = '⚠ /tmp/codex-skills/twilio-enterprise-knowledge/SKILL.md: invalid description: exceeds maximum length of 1024 characters';
    const skipped = '⚠ Skipped loading 1 skill(s) due to invalid SKILL.md files.';
    const startup = '⚠ MCP client for `memda` failed to start: MCP startup failed: handshaking with MCP server failed.';
    fs.writeFileSync(runner, `#!/usr/bin/env node
'use strict';
const lines = ${JSON.stringify([invalidSkill, skipped, startup])};
let writes = [];
for (let i = 0; i < 5; i += 1) {
  for (const line of lines) writes.push(line + '\\r\\n');
}
writes.push('• Explored\\r\\n');
writes.push('  Read stream-view.js\\r\\n');
writes.push('› Run /review on my current changes\\r\\n');
writes.push('REAL_CODEX_RESULT_READY\\r\\n');
let idx = 0;
function writeNext() {
  if (idx >= writes.length) {
    setInterval(() => {}, 60000);
    return;
  }
  const line = writes[idx++];
  if (line.includes('SKILL.md')) {
    const cut = Math.floor(line.length / 2);
    process.stdout.write(line.slice(0, cut));
    setTimeout(() => {
      process.stdout.write(line.slice(cut));
      setTimeout(writeNext, 4);
    }, 4);
    return;
  }
  process.stdout.write(line);
  setTimeout(writeNext, 4);
}
writeNext();
`, 'utf8');
    fs.chmodSync(runner, 0o755);

    try {
      const sid = await createSession(page, runner, [], { cols: 140, rows: 26 });
      await waitForTerminalOutput(page, 'REAL_CODEX_RESULT_READY', { sessionId: sid });
      await waitForTerminalWritesDrained(page, sid);

      const firstText = await getTerminalText(page, sid);
      expect(firstText).toContain('REAL_CODEX_RESULT_READY');
      expect(firstText).toContain('• Explored');
      expect((firstText.match(/invalid description/g) || []).length).toBe(5);
      expect((firstText.match(/Skipped loading 1 skill\(s\) due to invalid SKILL\.md files\./g) || []).length).toBe(5);
      expect((firstText.match(/MCP client for `memda` failed to start/g) || []).length).toBe(5);

      const other = await createSession(page, 'node', ['-e', 'process.stdout.write("OTHER_READY\\n"); setInterval(() => {}, 60000);'], { cols: 100, rows: 12 });
      await waitForTerminalOutput(page, 'OTHER_READY', { sessionId: other });
      await switchTab(page, sid);
      await waitForTerminalOutput(page, 'REAL_CODEX_RESULT_READY', { sessionId: sid });
      await waitForTerminalWritesDrained(page, sid);

      const restoredText = await getTerminalText(page, sid);
      expect(restoredText).toContain('REAL_CODEX_RESULT_READY');
      expect((restoredText.match(/invalid description/g) || []).length).toBe(5);
      expect((restoredText.match(/Skipped loading 1 skill\(s\) due to invalid SKILL\.md files\./g) || []).length).toBe(5);
      expect((restoredText.match(/MCP client for `memda` failed to start/g) || []).length).toBe(5);
    } finally {
      try { fs.unlinkSync(runner); } catch {}
    }
  });
});
