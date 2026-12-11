'use strict';

// Regression for a restore race in the provider-process owner: an archive probe used to
// start after the PTY, then hydrate an old saved screen into the same headless mirror after
// the resumed provider had already drawn its current screen.  This uses the render harness's
// real server restart, durable scrollback file and fake `claude` PTY -- no browser-side
// snapshot injection -- and makes the saved seed large enough to take the asynchronous read
// path while the resumed TUI emits immediately.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  getTerminalText,
  switchTab,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { getServerInfo, restartServer } = require('../helpers/dev-server');

installRenderIsolation(test);
let fixtureCwd = '';

// No explicit deadline on the waits in this file: a deadline is a hang guard, not a verdict.
// A page-level waitForFunction / locator action with `actionTimeout` unset arms no timer
// of its own (playwright/lib/index.js:228 `playwright._defaultContextTimeout = actionTimeout || 0`),
// and expect.poll falls back to the config's expect.timeout 60000
// (tests/rendering/playwright.config.js:28); both are bounded only by this test's own
// test.setTimeout(180000) -- no shorter than the 30 s / 20 s / 15 s / 5 s they replaced.
async function waitForTransportReady(page) {
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ));
}

async function visibleTerminalText(page, sessionId) {
  return page.evaluate((sid) => {
    const term = window._ctmState?.sessions?.get(sid)?.term;
    if (!term) return '';
    const buffer = term.buffer.active;
    const first = buffer.viewportY;
    const last = Math.min(buffer.length, first + term.rows);
    const lines = [];
    for (let index = first; index < last; index += 1) {
      lines.push(buffer.getLine(index)?.translateToString(true) || '');
    }
    return lines.join('\n');
  }, sessionId);
}

async function terminalEvidence(page, sessionId, marker) {
  return page.evaluate(({ sid, markerText }) => {
    const session = window._ctmState?.sessions?.get(sid);
    const term = session?.term;
    if (!term) return { missing: true };
    const buffer = term.buffer.active;
    const lines = [];
    for (let index = 0; index < buffer.length; index += 1) {
      lines.push(buffer.getLine(index)?.translateToString(true) || '');
    }
    const joined = lines.join('\n');
    return {
      missing: false,
      baseY: buffer.baseY,
      viewportY: buffer.viewportY,
      rows: term.rows,
      bufferLength: buffer.length,
      markerIndex: joined.indexOf(markerText),
      activeTab: window._ctmState?.activeTab || '',
      exited: !!session?._exited,
      restore: {
        pending: !!session?._terminalBootstrapPending,
        resuming: !!session?._restoreResuming,
        deferred: !!session?._restoreDeferred,
        placeholder: !!session?._restorePlaceholderActive,
      },
    };
  }, { sid: sessionId, markerText: marker });
}

function latestRestoreSeedEventId(sessionId) {
  const { dataDir } = getServerInfo();
  let latest = 0;
  for (const name of ['telemetry.db', 'core.db', 'task-manager.db']) {
    const dbPath = path.join(dataDir, name);
    if (!fs.existsSync(dbPath)) continue;
    let db;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const row = db.prepare(
        "SELECT MAX(id) AS id FROM session_diagnostics WHERE session_id = ? AND event = 'restore-spawn-seed-applied'",
      ).get(sessionId);
      latest = Math.max(latest, Number(row?.id || 0));
    } catch {
      // The domain split can be between migrations; another candidate remains authoritative.
    } finally {
      try { db?.close(); } catch {}
    }
  }
  return latest;
}

test.describe('Restore seed precedes live provider output', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });
  test.afterEach(() => {
    if (fixtureCwd) fs.rmSync(fixtureCwd, { recursive: true, force: true });
    fixtureCwd = '';
  });

  test('a delayed saved seed cannot overwrite a resumed screen or its later input', async ({ page }, testInfo) => {
    test.setTimeout(180_000);

    // Enable the production snapshot sweep in this isolated server so the fixture first
    // obtains a genuine identity-bearing record, then replace only its display payload.
    const snapshotEnv = {
      CTM_DISABLE_SCHEDULER: '0',
      CTM_SCROLLBACK_SNAPSHOT_START_DELAY_MS: '100',
      CTM_SCROLLBACK_SNAPSHOT_INTERVAL_MS: '250',
      CTM_SCROLLBACK_SNAPSHOT_MIN_INTERVAL_MS: '1',
      // Force the server-owned legacy PTY path. A hosted worker survives an abrupt
      // CTM-server restart and is adopted, which intentionally skips the spawn path.
      CTM_SESSION_HOST_PROCESS: '0',
      CTM_SESSION_HOST_POOL: '0',
    };
    await restartServer({ abrupt: true, env: snapshotEnv });
    await waitForTransportReady(page);

    const cwd = fixtureCwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-seed-before-live-')));
    fs.writeFileSync(path.join(cwd, '.ctm-fake-resume-recover'), '25');
    const staleMarker = `STALE_ARCHIVE_${crypto.randomUUID()}`;
    const inputMarker = 'INPUT:z';
    const targetId = await createSession(page, 'claude', [], { cols: 120, rows: 30, cwd });
    await waitForTerminalOutput(page, 'Resumed test session', { sessionId: targetId });

    const { dataDir } = getServerInfo();
    const snapshotFile = path.join(dataDir, 'scrollback', `${targetId}.scrollback.json`);
    await expect.poll(() => {
      try {
        const record = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
        return typeof record.data === 'string' && record.data.includes('Resumed test session');
      } catch {
        return false;
      }
    }, { message: 'real scrollback sweep did not persist the fixture screen' }).toBe(true);

    // Stop the sweep before editing the real record: otherwise its next production tick may
    // legitimately replace our controlled old screen between this write and the crash below.
    await restartServer({ abrupt: true, env: { ...snapshotEnv, CTM_DISABLE_SCHEDULER: '1' } });
    await waitForTransportReady(page);

    // Retain the server-written session/agent identity headers. A 350KB record uses the
    // store's off-main read path. Its final frame is a stale full-screen repaint, matching the
    // harmful overwrite shape rather than merely burying a marker in old scrollback.
    const record = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
    record.data = `${'stale archive padding\r\n'.repeat(18_000)}\x1b[?2026h\x1b[1;1H\x1b[2J${staleMarker}\x1b[?2026l`;
    fs.writeFileSync(snapshotFile, JSON.stringify(record));
    const seedEventIdBeforeFinalRestart = latestRestoreSeedEventId(targetId);

    await restartServer({ abrupt: true, env: { ...snapshotEnv, CTM_DISABLE_SCHEDULER: '1' } });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForTransportReady(page);

    await waitForTerminalOutput(page, 'Resumed test session', { sessionId: targetId });
    // Do not pass merely because the provider won the first paint. This is the server's own
    // seed-applied diagnostic, recorded only after the prepared payload reaches the mirror.
    await expect.poll(() => latestRestoreSeedEventId(targetId))
      .toBeGreaterThan(seedEventIdBeforeFinalRestart);
    await expect.poll(() => visibleTerminalText(page, targetId))
      .toContain('Resumed test session');
    const currentScreen = await visibleTerminalText(page, targetId);
    const currentEvidence = await terminalEvidence(page, targetId, 'Resumed test session');
    expect(currentScreen, JSON.stringify(currentEvidence)).toContain('Resumed test session');
    expect(currentScreen).not.toContain(staleMarker);

    await page.locator(`#term-${targetId} .xterm-helper-textarea`).focus();
    // The deterministic provider fixture redraws one complete frame per stdin chunk;
    // use one real key event, not `keyboard.type()`'s many chunks.
    await page.keyboard.press('KeyZ');
    await waitForTerminalOutput(page, inputMarker, { sessionId: targetId });

    const otherId = await createSession(page, 'node', [
      '-e', 'process.stdout.write("OTHER_TAB_READY\\n"); setInterval(()=>{},60000)',
    ]);
    await waitForTerminalOutput(page, 'OTHER_TAB_READY', { sessionId: otherId });
    await switchTab(page, otherId);
    await switchTab(page, targetId);
    await waitForTerminalOutput(page, inputMarker, { sessionId: targetId });

    // A fresh browser attachment is the reconnect edge: it must reconstruct the same live
    // screen rather than resurrecting the saved archive payload.
    await page.reload({ waitUntil: 'domcontentloaded' });
    await waitForTransportReady(page);
    await page.waitForFunction((sid) => window._ctmState?.sessions?.get(sid)?.term, targetId);
    await waitForTerminalOutput(page, inputMarker, { sessionId: targetId });
    const afterReconnect = await visibleTerminalText(page, targetId);
    expect(afterReconnect).toContain(inputMarker);
    expect(afterReconnect).not.toContain(staleMarker);

    const screenshotPath = testInfo.outputPath('restore-seed-before-live.png');
    await page.locator(`#term-${targetId} .xterm-screen`).screenshot({ path: screenshotPath });
    await testInfo.attach('restore-seed-before-live', { path: screenshotPath, contentType: 'image/png' });

    // The full buffer can legitimately retain older scrollback; the assertion above is about
    // the active current screen. Keep this diagnostic in failures/reports to distinguish it.
    expect(await getTerminalText(page, targetId)).toContain(inputMarker);
  });
});
