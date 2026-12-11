'use strict';

// Cold-start a session whose fake app writes a long run of blank lines
// then real content, and assert exactly one `scrollback-archive-blank-burst` row lands in
// `session_diagnostics` for it.
//
// This is the harness form: a real Codex cold resume is out of reach here. What this DOES prove:
// the counter, the threshold, and the IPC/DB round trip
// (lib/scrollback-archive-capture.js -> postTransport -> pool 'headless-message' ->
// server.js's headlessWorker 'message' listener -> recordSessionDiagnostic ->
// session_diagnostics) all work end to end against a real PTY session and a real
// @xterm/headless mirror -- not a fake-xterm stub.
//
// Sizing: the mirror's live scrollback is MIRROR_FOREGROUND_ROWS (2000, see
// lib/terminal-snapshot-options.js), not overridden here -- new
// flags/env are avoided for this, and this spec deliberately exercises the SAME default production size
// rather than shrinking it. So the fake app writes enough blank lines to overflow that
// buffer by a comfortable margin (2,600) before the streak needed to cross the 200-row
// threshold, then writes real content.

const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { test, expect } = require('@playwright/test');
const { getServerInfo } = require('../helpers/dev-server');
const {
  openCTM,
  createSession,
  waitForTerminalOutput,
  installRenderIsolation,
} = require('../helpers/terminal-helpers');

installRenderIsolation(test);

// Same technique as nack-loop-heal.spec.js / deferred-restore-input-release.spec.js: the
// render harness's OWN dev server's telemetry.db, opened readonly (CLAUDE.md "Testing":
// never mutate journal_mode against a WAL db).
function openTelemetryDb() {
  const { dataDir } = getServerInfo();
  const telemetryPath = path.join(dataDir, 'telemetry.db');
  const dbPath = fs.existsSync(telemetryPath) ? telemetryPath : path.join(dataDir, 'task-manager.db');
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

function queryBlankBurstRows(db, sessionId) {
  return db.prepare(
    "SELECT created_at, details_json FROM session_diagnostics WHERE session_id = ? AND event = 'scrollback-archive-blank-burst' ORDER BY created_at ASC",
  ).all(sessionId).map((row) => {
    let details = {};
    try { details = JSON.parse(row.details_json || '{}'); } catch { /* expected: malformed details_json */ }
    return details;
  });
}

test('300+ blank lines then content on a cold-started session fires exactly one scrollback-archive-blank-burst diag', async ({ page }) => {
  await openCTM(page);
  const blankLineCount = 2600; // overflow MIRROR_FOREGROUND_ROWS (2000) by a comfortable margin
  // The fake app stays alive after writing (setInterval): a node process that exits ~10ms
  // after spawn races the browser's attach. `onExit` abandons an in-flight terminal-bootstrap
  // (index.html onExit -> _clearTerminalBootstrapAttempt 'exit'), and the server retires an
  // exited session 750ms after `exit` (lib/session-create/response.js retireExitedSession),
  // so a browser starved for >750ms gets session-not-found and never paints BLANK-BURST-DONE.
  const sessionId = await createSession(page, 'node', [
    '-e',
    `process.stdout.write('\\n'.repeat(${blankLineCount})); process.stdout.write('BLANK-BURST-DONE\\n'); setInterval(() => {}, 60000);`,
  ]);
  await waitForTerminalOutput(page, 'BLANK-BURST-DONE');

  const db = openTelemetryDb();
  try {
    await expect.poll(() => queryBlankBurstRows(db, sessionId).length).toBe(1);
    const [details] = queryBlankBurstRows(db, sessionId);
    expect(details.trigger).toBe('onTrim');
    expect(details.blankRows).toBeGreaterThanOrEqual(200);
    // Note: `sessionId` is stripped from `details` server-side before the row is stored --
    // it is already the DB row's own `session_id` column (this test's WHERE clause).
    expect(Number.isFinite(details.msSinceAttach)).toBe(true);
    expect(Number.isFinite(details.cols)).toBe(true);
    expect(Array.isArray(details.lastCsi)).toBe(true);
  } finally {
    db.close();
  }
});
