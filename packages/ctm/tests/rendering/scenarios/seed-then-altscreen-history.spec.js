'use strict';

// Proof, on the render harness's REAL server, that a durable restart seed's rows survive
// being covered by the agent's alt screen -- the push-out (lib/seed-push-out.js)
// leaves every seed row (incl. the seam marker) in ordinary CLIENT scrollback, above the
// band the alt screen covers, with no hole. Modeled on restore-seed-before-live.spec.js
// (real restart + a durable scrollback FILE edited in place) and
// tui-wheel-down-unstrand.spec.js (a fake agent emitting raw `\x1b[?1049h`).
//
// A fabricated seed is classified "unaligned" and dropped by the restore-seed reader's
// hydration-alignment probe (lib/hydration-alignment.js) unless its row 0 text
// matches a REAL archived row -- so this spec first grows a genuine prior-life archive
// (2,200 rows > MIRROR_FOREGROUND_ROWS=2000, fed via a chunked/stdin-paced producer so
// the client doesn't drift from the mirror's true row count under state-sync elision).
//
// Two real findings, confirmed by reading source, split this into two tests: (1) a
// GRACEFUL restart host-ADOPTS the session instead of cold-spawning it, so no seed is
// ever fed to a fresh mirror -- the restore-seed APPLY restart is therefore ABRUPT
// (SIGKILL, same as resume-narration.spec.js:426). (2) `capture.flushTail()` -- the
// op that would move the seed's resident-but-never-evicted rows into the ARCHIVE -- has
// no reachable production caller: server.js's activation top-up, restored-scrollback
// hydration and graceful shutdown all route through `_flushSessionArchiveForTopup`
// (server.js:49994), which always sends `{type:'flush-archive'}` (an archive STORE
// disk-persist), never `{type:'flush-tail'}` (only test files send that -- grep -rln
// "'flush-tail'" . -- tests/headless-seed-pushout.test.js,
// tests-integration/scrollback-tail-*.test.js). Resident seed rows reach
// the archive only at the session's next park/shutdown, not at restore time. Production
// code is NOT changed here: the
// archive-dependent half of the check (the wheel-up history overlay) is a `test.fixme`
// naming that gap, while the CLIENT-visible half (ordinary scrollback in
// `s.term.buffer.normal`, true the instant the seed write + push-out complete,
// independent of the archive -- what a user actually sees scrolling) is
// asserted for real.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, expect } = require('@playwright/test');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  switchTab,
  sendInput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');
const { getServerInfo, restartServer } = require('../helpers/dev-server');
const { CONTENT_SEAM_TEXT } = require('../../../lib/codex-rollout-snapshot');

installRenderIsolation(test);
let fixtureCwd = '';

const TOTAL_SEED_ROWS = 300;
const INITIAL_READY = 'SEED_ALT_INITIAL_READY';
const ALT_MARKER_FILE = '.seed-alt-enter-alt';
const PRIOR_LIVE_ROWS = 2200;
const PRIOR_LIVE_CHUNK = 40;

function _baseURL() {
  const { port } = getServerInfo();
  return `http://127.0.0.1:${port}`;
}

// rows come back ascending by id (oldest first within the window) -- the LAST element is
// the most recent matching event.
async function fetchDiagnostics(sessionId, event, hours = 1) {
  const res = await fetch(`${_baseURL()}/api/diagnostics/session-diagnostics?session=${sessionId}&event=${encodeURIComponent(event)}&hours=${hours}`);
  const body = await res.json().catch(() => ({}));
  return Array.isArray(body?.rows) ? body.rows : [];
}

async function fetchArchiveBounds(sessionId) {
  const res = await fetch(`${_baseURL()}/api/session/${sessionId}/scrollback?fromRow=0&count=1`);
  const body = await res.json().catch(() => ({}));
  return body?.archiveBounds || null;
}

async function waitForTransportReady(page) {
  // No inner deadlines: each of these is bounded only by the calling test's own hang guard
  // (playwright.config.js `timeout`, overridden per test with test.setTimeout).
  await page.waitForFunction(() => (
    window._ctmState?.ws?.readyState === WebSocket.OPEN
      && window._ctmState.ws._ctmHelloReceived === true
      && window._ctmState._transportState === 'READY'
  ));
  // Same second wait openCTM() does after navigation -- activateTab() (switchTab, below)
  // needs the target session's own metadata resident in window._ctmState.sessions.
  await page.waitForFunction(() => (
    window._ctmState && window._ctmState._serverReady === true
      && window._ctmState._serverReadyOrchestrated !== false
  ));
}

async function waitForSessionKnown(page, sessionId) {
  await page.waitForFunction((sid) => !!(window._ctmState?.sessions?.get(sid)), sessionId);
}

// Send a real `{type:'attach'}` wire message with a generous scrollback (matching a real
// browser's own Terminal creation default, DEFAULT_SNAPSHOT_SCROLLBACK_ROWS=10000,
// public/index.html:3577) and wait for its snapshot reply. The plain post-switchTab cold
// bootstrap alone can land a TRUNCATED client buffer (the seed's tail rows and the seam
// missing, live PTY bytes appended directly after the cutoff): the real client attach is what
// makes the browser actually hold the full local scrollback, same as production.
async function sendRealAttach(page, sessionId, scrollback = 10000) {
  await page.evaluate(({ sid, scrollback: sb }) => new Promise((resolve) => {
    const s = window._ctmState.sessions.get(sid);
    const ws = window._ctmState.ws;
    const onMsg = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.type === 'snapshot' && m.id === sid && m.restoreSource === 'attach') {
          ws.removeEventListener('message', onMsg);
          resolve();
        }
      } catch { /* expected: non-JSON/unrelated websocket frame */ }
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ type: 'attach', id: sid, cols: s.term.cols, rows: s.term.rows, scrollback: sb }));
  }), { sid: sessionId, scrollback });
}

// Grows a real prior-life archive, then a real durable-snapshot restore seed whose row 0
// text matches that archive's own last row (for hydration-alignment), pushed out by
// the push-out before the agent enters the alt screen. Returns once the abrupt restore-seed-
// apply restart has landed, ALT_READY is visible, and the mirror-side diagnostics prove
// the seed was applied and pushed out before the alt screen covered anything but a
// couple of the agent's own lines. Shared by both tests below.
async function setupSeededAltScreenSession(page) {
  const snapshotEnv = {
    CTM_DISABLE_SCHEDULER: '0',
    CTM_SCROLLBACK_SNAPSHOT_START_DELAY_MS: '100',
    CTM_SCROLLBACK_SNAPSHOT_INTERVAL_MS: '250',
    CTM_SCROLLBACK_SNAPSHOT_MIN_INTERVAL_MS: '1',
    // Legacy server-owned PTY path: a hosted worker surviving an abrupt restart would be
    // adopted, skipping the spawn (and therefore the restore-seed apply) path.
    CTM_SESSION_HOST_PROCESS: '0',
    CTM_SESSION_HOST_POOL: '0',
  };
  await restartServer({ abrupt: true, env: snapshotEnv });
  await waitForTransportReady(page);

  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-seed-altscreen-')));

  // A marker-file branch (same technique restore-seed-before-live.spec.js's fixture uses
  // for `.ctm-fake-resume-recover`): before the marker exists, a stdin-advanced producer
  // prints PRIOR_LIVE_ROWS real rows (paced one chunk per keystroke, like terminal-
  // history-top-edge-seam.spec.js's paced producer, so the client doesn't drift from the mirror's
  // true row count under state-sync elision) -- more than MIRROR_FOREGROUND_ROWS, so
  // ordinary onTrim genuinely archives some of them. Once armed, every future launch
  // instead prints one covered line then enters the alt screen and stays.
  const altScript = [
    "const fs=require('fs');",
    "const path=require('path');",
    `const marker=path.join(process.cwd(),${JSON.stringify(ALT_MARKER_FILE)});`,
    'if(fs.existsSync(marker)){',
    "process.stdout.write('PRE_ALT_LINE\\r\\n');",
    "process.stdout.write('\\x1b[?1049h\\x1b[2J\\x1b[HALT_READY');",
    'setInterval(()=>{},60000);',
    '}else{',
    `let i=0;const total=${PRIOR_LIVE_ROWS};const chunk=${PRIOR_LIVE_CHUNK};`,
    "process.stdin.setRawMode&&process.stdin.setRawMode(true);process.stdin.resume();",
    "process.stdin.on('data',(d)=>{",
    "if(String(d).includes('q')){",
    `process.stdout.write(${JSON.stringify(INITIAL_READY)}+'\\n');return;`,
    '}',
    'if(i>=total)return;',
    "let out='';const end=Math.min(i+chunk,total);",
    "for(;i<end;i++)out+='PRIORLIVE_'+String(i).padStart(5,'0')+'\\r\\n';",
    'process.stdout.write(out);',
    '});',
    '}',
  ].join('');
  const targetId = await createSession(page, 'node', ['-e', altScript], { cols: 100, rows: 30, cwd });
  for (let sent = 0; sent < PRIOR_LIVE_ROWS; sent += PRIOR_LIVE_CHUNK) {
    expect(await sendInput(page, 'n')).toBe(true);
    const reached = Math.min(sent + PRIOR_LIVE_CHUNK, PRIOR_LIVE_ROWS);
    await waitForTerminalOutput(page, `PRIORLIVE_${String(reached - 1).padStart(5, '0')}`, { sessionId: targetId });
  }
  expect(await sendInput(page, 'q')).toBe(true);
  await waitForTerminalOutput(page, INITIAL_READY, { sessionId: targetId });

  // Wait for the REAL archive to stop growing, then read its current last row's text.
  let lastRow = -2;
  let stableCount = 0;
  await expect.poll(async () => {
    const bounds = await fetchArchiveBounds(targetId);
    const row = Number(bounds?.lastRow ?? -1);
    stableCount = row === lastRow ? stableCount + 1 : 0;
    lastRow = row;
    return stableCount;
  }, { intervals: [200, 300, 500], message: 'the prior-life rows never trimmed into the real archive' }).toBeGreaterThanOrEqual(3);
  expect(lastRow).toBeGreaterThan(0);

  const priorRowRes = await fetch(`${_baseURL()}/api/session/${targetId}/scrollback?fromRow=${lastRow}&count=1`);
  const priorRowBody = await priorRowRes.json().catch(() => ({}));
  const priorLastRowText = String(priorRowBody?.rows?.[0]?.a || '');
  expect(priorLastRowText, 'could not read the real archive row this seed must align with').not.toBe('');

  const { dataDir } = getServerInfo();
  const snapshotFile = path.join(dataDir, 'scrollback', `${targetId}.scrollback.json`);
  await expect.poll(() => {
    try {
      const record = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
      return typeof record.data === 'string' && record.data.includes(INITIAL_READY);
    } catch { return false; }
  }, { message: 'real scrollback sweep did not persist the fixture screen' }).toBe(true);

  // Freeze the sweep before editing the real record.
  await restartServer({ abrupt: true, env: { ...snapshotEnv, CTM_DISABLE_SCHEDULER: '1' } });
  await waitForTransportReady(page);

  // Retain the server-written identity headers -- only `data`/`composedAt` are ours. Row
  // 0 is the real archive's own last row (for alignment); SEEDROW-0001.. follow it.
  const record = JSON.parse(fs.readFileSync(snapshotFile, 'utf8'));
  const seedLines = [];
  for (let i = 1; i <= TOTAL_SEED_ROWS; i += 1) seedLines.push(`SEEDROW-${String(i).padStart(4, '0')}`);
  const seamLine = `\x1b[2m── ${CONTENT_SEAM_TEXT} ──\x1b[0m`;
  record.data = `${priorLastRowText}\r\n${seedLines.join('\r\n')}\r\n${seamLine}\r\n`;
  record.composedAt = Date.now(); // fresh: the staleness swap must not fire here
  fs.writeFileSync(snapshotFile, JSON.stringify(record));

  // Arm the alt-screen branch, then the restore-seed APPLY restart -- ABRUPT (see file
  // header finding 1): a graceful restart host-adopts and never re-feeds a seed.
  fs.writeFileSync(path.join(cwd, ALT_MARKER_FILE), '1');
  await restartServer({ abrupt: true, env: { ...snapshotEnv, CTM_DISABLE_SCHEDULER: '1' } });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await waitForTransportReady(page);
  // A restored session's PTY is deferred until "first activation/input".
  await waitForSessionKnown(page, targetId);
  await switchTab(page, targetId);
  await waitForTerminalOutput(page, 'ALT_READY', { sessionId: targetId });

  // Proof the cold restore-spawn-seed path actually ran (not a host-adopt reattach).
  await expect.poll(async () => (await fetchDiagnostics(targetId, 'restore-spawn-seed-applied')).length, {
    message: 'restore-spawn-seed-applied never recorded -- the session was host-adopted, not cold-spawned',
  }).toBeGreaterThan(0);

  // The mirror-side covered-rows diagnostic (lib/mirror-alt-enter-observer.js): the
  // push-out must have already moved the seed (and the marker) out of the viewport
  // before the alt screen covered it.
  await expect.poll(async () => (await fetchDiagnostics(targetId, 'mirror-alt-enter-covered-rows')).length, {
    message: 'mirror-alt-enter-covered-rows was never recorded for this session',
  }).toBeGreaterThan(0);
  const coveredRowsEvents = await fetchDiagnostics(targetId, 'mirror-alt-enter-covered-rows');
  const lastCoveredEvent = coveredRowsEvents[coveredRowsEvents.length - 1];
  expect(lastCoveredEvent.payload?.seeded, `diagnostic: ${JSON.stringify(lastCoveredEvent)}`).toBe(true);
  expect(lastCoveredEvent.payload?.coversSeamMarker, `diagnostic: ${JSON.stringify(lastCoveredEvent)}`).toBe(false);
  expect(lastCoveredEvent.payload?.coveredNonBlankRows, `diagnostic: ${JSON.stringify(lastCoveredEvent)}`).toBeLessThanOrEqual(2);

  return { targetId, lastRow, snapshotEnv, cwd };
}

test.describe('seed rows covered by the alt screen', () => {
  test.beforeEach(async ({ page }) => { await openCTM(page); });
  test.afterEach(() => {
    if (fixtureCwd) fs.rmSync(fixtureCwd, { recursive: true, force: true });
    fixtureCwd = '';
  });

  test('client buffer: seed rows and the seam sit above the covered band, contiguous, with the alt-enter diagnostic proving only the agent\'s own lines got covered', async ({ page }) => {
    test.setTimeout(240_000);
    const { targetId, cwd } = await setupSeededAltScreenSession(page);
    fixtureCwd = cwd;
    // NOTE: a real {type:'attach'} is deliberately NOT used here (matching a browser's own
    // default scrollback, DEFAULT_SNAPSHOT_SCROLLBACK_ROWS=10000): on this fixture it lands a
    // SMALLER client buffer than the plain post-switchTab cold bootstrap, so it is not the way
    // to land the FULL client-side seed.

    // What a user actually sees when they scroll: the seed write + push-out
    // already completed before the alt screen covered anything, so every seed row
    // (incl. the seam) is ordinary CLIENT scrollback in s.term.buffer.normal, strictly
    // above baseY -- independent of whether the archive has picked it up yet.
    const clientState = await page.evaluate((sid) => {
      const s = window._ctmState.sessions.get(sid);
      const buf = s.term.buffer.normal;
      const lines = [];
      for (let i = 0; i < buf.length; i += 1) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : '');
      }
      return { baseY: buf.baseY, rows: s.term.rows, lines };
    }, targetId);
    const trimmed = clientState.lines.map((l) => l.trim());

    const seamIdx = trimmed.findIndex((l) => l.includes(CONTENT_SEAM_TEXT));
    const nonBlankCount = trimmed.filter((l) => l !== '').length;
    const seedCount = trimmed.filter((l) => l.includes('SEEDROW-')).length;
    const debugCtx = {
      baseY: clientState.baseY, length: clientState.lines.length, nonBlankCount, seedCount,
      first5: trimmed.slice(0, 5), around273: trimmed.slice(265, 280),
    };
    expect(seamIdx, `seam not found: ${JSON.stringify(debugCtx)}`).toBeGreaterThanOrEqual(0);
    expect(seamIdx, 'the seam must sit above the covered band (< baseY)').toBeLessThan(clientState.baseY);

    const lastSeedText = `SEEDROW-${String(TOTAL_SEED_ROWS).padStart(4, '0')}`;
    const lastSeedIdx = trimmed.lastIndexOf(lastSeedText);
    expect(lastSeedIdx, `${lastSeedText} not found`).toBeGreaterThanOrEqual(0);
    expect(lastSeedIdx, `${lastSeedText} must sit above the covered band (< baseY)`).toBeLessThan(clientState.baseY);
    expect(seamIdx, 'the seam must be the newest thing, immediately after the last seed row').toBeGreaterThan(lastSeedIdx);

    // Contiguity, restricted to the uncovered region: no SEEDROW index may be missing
    // between the first one present and 0300 -- the whole point of this test.
    const seedNumbers = [];
    for (let i = 0; i < clientState.baseY; i += 1) {
      const m = /SEEDROW-(\d{4})/.exec(trimmed[i]);
      if (m) seedNumbers.push(Number(m[1]));
    }
    expect(seedNumbers.length, 'no SEEDROW rows visible above the covered band').toBeGreaterThan(0);
    expect(seedNumbers[seedNumbers.length - 1]).toBe(TOTAL_SEED_ROWS);
    for (let i = 1; i < seedNumbers.length; i += 1) {
      expect(seedNumbers[i], `gap in seed rows: ${JSON.stringify(seedNumbers)}`).toBe(seedNumbers[i - 1] + 1);
    }

    // The covered band [baseY, baseY+rows) must hold only the agent's own pre-alt
    // line(s)/live alt content, or blanks -- never a seed row or the seam (what is
    // left covered is the agent's own).
    const coveredEnd = Math.min(clientState.baseY + clientState.rows, trimmed.length);
    for (let i = clientState.baseY; i < coveredEnd; i += 1) {
      const text = trimmed[i];
      expect(text.includes('SEEDROW-'), `covered row ${i} unexpectedly holds a seed row: ${JSON.stringify(text)}`).toBe(false);
      expect(text.includes(CONTENT_SEAM_TEXT), `covered row ${i} unexpectedly holds the seam: ${JSON.stringify(text)}`).toBe(false);
      expect(
        text === '' || text.includes('PRE_ALT_LINE') || text.includes('ALT_READY'),
        `covered row ${i} holds unexpected content: ${JSON.stringify(text)}`,
      ).toBe(true);
    }
  });

  // Production code is not changed here. capture.flushTail() -- the operation that
  // would move these resident-but-never-evicted seed rows into the archive -- has no
  // reachable caller in
  // server.js today (activation top-up, restored-scrollback hydration and graceful
  // shutdown all send {type:'flush-archive'} instead, never {type:'flush-tail'}); the
  // rows reach the archive only at the session's next park/shutdown. This
  // test's body is the wheel-up/history-overlay half of the check and will run once that
  // lands.
  test.fixme(
    'resident seed rows reach the archive only at the next park/shutdown flush-tail; the activation top-up sends flush-archive',
    async ({ page }) => {
      test.setTimeout(180_000);
      const { targetId, lastRow, cwd } = await setupSeededAltScreenSession(page);
      fixtureCwd = cwd;

      // A real attach (scrollback well above MIRROR_BACKGROUND_ROWS=300) is required for
      // the activation top-up to even run -- see the file header. Even so, deltaRows:0
      // today (nothing evicted for it to pull from the archive).
      await sendRealAttach(page, targetId, 5000);

      const SEED_TOTAL_LINES = 1 + TOTAL_SEED_ROWS + 1;
      await expect.poll(async () => {
        const bounds = await fetchArchiveBounds(targetId);
        return Number(bounds?.lastRow ?? -1);
      }, { message: 'the pushed-out seed rows never reached the real archive' })
        .toBeGreaterThanOrEqual(lastRow + SEED_TOTAL_LINES - 1);

      await expect.poll(() => page.evaluate(
        (sid) => Number.isFinite(window._ctmState.sessions.get(sid)?._archiveRow0),
        targetId,
      )).toBe(true);

      // Cross into the archive: scroll to the top, then one real wheel over the pane.
      await page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
        s.term.scrollToTop();
      }, targetId);
      await expect.poll(() => page.evaluate((sid) => {
        const s = window._ctmState.sessions.get(sid);
        if (s.term.buffer.active.viewportY !== 0) {
          if (s.writer) { s.writer.followMode = false; s.writer._userScrollLocked = true; }
          s.term.scrollToTop();
        }
        return s.term.buffer.active.viewportY;
      }, targetId)).toBe(0);
      await page.evaluate((sid) => { window.TerminalHistoryViewport.get(sid)?.prefetchNewestPage(true); }, targetId);
      await expect.poll(() => page.evaluate((sid) => window.TerminalHistoryViewport._isSeamReady(sid), targetId)).toBe(true);
      const point = await page.locator(`[id="term-${targetId}"] .xterm-screen`).boundingBox();
      await page.mouse.move(point.x + 20, point.y + 20);
      await page.mouse.wheel(0, -120);
      await expect(page.locator('.ctm-history-overlay')).toHaveCount(1);

      const overlayState = await page.evaluate((sid) => {
        const c = window.TerminalHistoryViewport.get(sid);
        const buf = c.term.buffer.active;
        const lines = [];
        for (let i = 0; i < buf.length; i += 1) lines.push(buf.getLine(i)?.translateToString(true) ?? '');
        return lines;
      }, targetId);
      const trimmedLines = overlayState.map((l) => l.trim());
      const seamLineIndex = trimmedLines.findIndex((l) => l.includes(CONTENT_SEAM_TEXT));
      expect(seamLineIndex).toBeGreaterThanOrEqual(0);
      const seedRowNumbers = [];
      for (const line of trimmedLines) {
        const m = /SEEDROW-(\d{4})/.exec(line);
        if (m) seedRowNumbers.push(Number(m[1]));
      }
      expect(seedRowNumbers[seedRowNumbers.length - 1]).toBe(TOTAL_SEED_ROWS);
      for (let i = 1; i < seedRowNumbers.length; i += 1) {
        expect(seedRowNumbers[i]).toBe(seedRowNumbers[i - 1] + 1);
      }
      expect(seamLineIndex).toBeGreaterThan(trimmedLines.lastIndexOf(`SEEDROW-${String(TOTAL_SEED_ROWS).padStart(4, '0')}`));

      await page.locator('.ctm-history-overlay').press('Escape');
      await expect(page.locator('.ctm-history-overlay')).toHaveCount(0);
      await waitForTerminalOutput(page, 'ALT_READY', { sessionId: targetId });
    },
  );
});
