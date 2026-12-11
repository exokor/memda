'use strict';

// Meta-test for the composer-freeze gate counts bin/freeze-census.js added after
// the keystroke-stall gate. Same fixture-DB / child-process-CLI convention as
// tests-integration/freeze-census-0d.test.js (a SYNTHETIC mkdtemp'd file, never the real CTM data
// dir, never a bare db.initDb(),
// schema copied verbatim from db.js's ensureTableSchema('session_diagnostics', ...) call).
//
// READ-ONLY telemetry, hard rule: this test never opens ~/.memda/data/telemetry.db and never
// runs the CLI against it -- every fixture below is its own mkdtemp'd file.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const CLI = path.join(__dirname, '..', 'bin', 'freeze-census.js');

const SESSION_DIAGNOSTICS_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS session_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL,
    event TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_session_diagnostics_session_created
    ON session_diagnostics(session_id, created_at DESC, id DESC);
`;

function makeFixtureDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-census-0e-test-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  return { dir, dbPath, db };
}

// Deterministic timestamp `baseMs + offsetSec`, formatted the same way sqlite's
// `datetime('now')` default produces ('YYYY-MM-DD HH:MM:SS', UTC, no zone suffix).
function ts(baseMs, offsetSec) {
  return new Date(baseMs + offsetSec * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function runCli(dbPath, windowDays) {
  const args = [CLI, dbPath];
  if (windowDays !== undefined) args.push(String(windowDays));
  try {
    const out = execFileSync(process.execPath, args, { encoding: 'utf8' });
    return { stdout: out, status: 0 };
  } catch (error) {
    return { stdout: error.stdout || '', stderr: error.stderr || '', status: error.status };
  }
}

// Only reports (c)/(d) -- nackBarPinnedMinutes/slowApplyRecovered are gone from bin/freeze-census.js.
test('clean fixture -> both remaining composer-freeze gate counts are 0', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /=== §0e composer-freeze gate/);
  assert.doesNotMatch(out, /nackBarPinnedMinutes/);
  assert.doesNotMatch(out, /slowApplyRecovered/);
  assert.match(out, /unsettledPtyResizes[^:]*:\s*0\b/);
  assert.match(out, /forcedReassertRepeats[^:]*:\s*0\b/);
});

test('fixture -> known nonzero counts for the remaining two, plus each count\'s exclusion cases', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // (c) unsettledPtyResizes: a pty-resize-applied row with different cols than the fence, 2s
  // after a geometry-forced-convergence row for the SAME session -- must count.
  ins.run('sess-unsettled', 'geometry-forced-convergence', JSON.stringify({
    cols: 120, rows: 40, fromMeasurementId: 1, toMeasurementId: 2,
  }), ts(baseMs, 200));
  ins.run('sess-unsettled', 'pty-resize-applied', JSON.stringify({
    site: 'reflow-nudge', cols: 100, rows: 40,
  }), ts(baseMs, 202));

  // A pty-resize-applied row 10s after the fence (outside the 5s window) -- must NOT count.
  ins.run('sess-settled-late', 'geometry-forced-convergence', JSON.stringify({
    cols: 120, rows: 40,
  }), ts(baseMs, 300));
  ins.run('sess-settled-late', 'pty-resize-applied', JSON.stringify({
    site: 'reflow-nudge', cols: 100, rows: 40,
  }), ts(baseMs, 310));

  // A pty-resize-applied row 2s after the fence with the SAME cols as the fence -- must NOT count.
  ins.run('sess-matching', 'geometry-forced-convergence', JSON.stringify({
    cols: 120, rows: 40,
  }), ts(baseMs, 400));
  ins.run('sess-matching', 'pty-resize-applied', JSON.stringify({
    site: 'forced-convergence', cols: 120, rows: 40,
  }), ts(baseMs, 402));

  // (d) forcedReassertRepeats: a geometry-provenance row, emitSite='reconcile', whose requested
  // grid already equals the pty's own grid -- must count.
  ins.run('sess-reassert', 'geometry-provenance', JSON.stringify({
    requestedCols: 120, requestedRows: 40, ptyCols: 120, ptyRows: 40,
    emitSite: 'reconcile', source: 'measured', outcome: 'accepted',
  }), ts(baseMs, 500));

  // Same emitSite, but the requested grid DIFFERS from the pty's -- must NOT count (this is a
  // real, needed reassert, not a repeat).
  ins.run('sess-reassert-needed', 'geometry-provenance', JSON.stringify({
    requestedCols: 100, requestedRows: 40, ptyCols: 120, ptyRows: 40,
    emitSite: 'reconcile', source: 'measured', outcome: 'accepted',
  }), ts(baseMs, 501));

  // Matching grid, but a different emitSite -- must NOT count.
  ins.run('sess-reassert-othersite', 'geometry-provenance', JSON.stringify({
    requestedCols: 120, requestedRows: 40, ptyCols: 120, ptyRows: 40,
    emitSite: 'fit', source: 'measured', outcome: 'accepted',
  }), ts(baseMs, 502));

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  assert.match(out, /unsettledPtyResizes[^:]*:\s*1\b/);
  assert.match(out, /forcedReassertRepeats[^:]*:\s*1\b/);

  // The returned JSON keys (module-level call, not just the printed line) also carry the same
  // two counts.
  const { runCensus } = require('../bin/freeze-census');
  const jsonResult = runCensus({ dbPath, windowDays: 7 });
  assert.equal(jsonResult.unsettledPtyResizes, 1);
  assert.equal(jsonResult.forcedReassertRepeats, 1);
});

// Dead-ack clients (dead-ack gate instrumentation): a clean fixture reports zeros for every
// new count.
test('clean fixture -> dead-ack counts are all 0', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /=== §0f dead-ack clients/);
  assert.match(out, /deadAckStallDeliveries[^:]*:\s*0\b/);
  assert.match(out, /clientTerminalWriteCallbackThrew:\s*0\b/);
  assert.match(out, /clientTerminalParserHandlerThrew:\s*0\b/);
  assert.match(out, /clientTerminalBootstrapDeltaRefused:\s*0\b/);
  assert.match(out, /clientStateSyncFrameSkipped by gate:\s*\(none\)/);

  const { runCensus } = require('../bin/freeze-census');
  const jsonResult = runCensus({ dbPath, windowDays: 7 });
  assert.equal(jsonResult.deadAckStallDeliveries, 0);
  assert.equal(jsonResult.clientTerminalWriteCallbackThrew, 0);
  assert.equal(jsonResult.clientTerminalParserHandlerThrew, 0);
  assert.equal(jsonResult.clientTerminalBootstrapDeltaRefused, 0);
});

test('fixture -> two dead-ack stall rows are counted (grouped, sweepResends>=3), plus the report-only exit counts', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Two state-sync-ack-stall rows for the SAME (session, clientId) delivery, sweepResends
  // climbing past 3 -- the group must count once, keeping the max of each field.
  ins.run('sess-dead-1', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'client-a', lastAckAgeMs: 9500, sweepResends: 3,
  }), ts(baseMs, 100));
  ins.run('sess-dead-1', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'client-a', lastAckAgeMs: 26000, sweepResends: 5,
  }), ts(baseMs, 160));

  // A second, distinct (session, clientId) delivery also past the sweepResends threshold.
  ins.run('sess-dead-2', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'client-b', lastAckAgeMs: 12000, sweepResends: 3,
  }), ts(baseMs, 200));

  // A stall row that never got past 3 sweeps -- must NOT count.
  ins.run('sess-recovering', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'client-c', lastAckAgeMs: 4000, sweepResends: 1,
  }), ts(baseMs, 300));

  ins.run('sess-x', 'client-terminal-write-callback-threw', JSON.stringify({ phase: 'callback' }), ts(baseMs, 400));
  ins.run('sess-x', 'client-terminal-parser-handler-threw', JSON.stringify({ kind: 'osc-10' }), ts(baseMs, 401));
  ins.run('sess-x', 'client-terminal-bootstrap-delta-refused', JSON.stringify({}), ts(baseMs, 402));
  ins.run('sess-x', 'client-state-sync-frame-skipped', JSON.stringify({ gate: 'dims-skip' }), ts(baseMs, 403));
  ins.run('sess-x', 'client-state-sync-frame-skipped', JSON.stringify({ gate: 'dims-skip' }), ts(baseMs, 404));
  ins.run('sess-x', 'client-state-sync-frame-skipped', JSON.stringify({ gate: 'no-term' }), ts(baseMs, 405));

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  assert.match(out, /deadAckStallDeliveries[^:]*:\s*2\b/);
  assert.match(out, /clientTerminalWriteCallbackThrew:\s*1\b/);
  assert.match(out, /clientTerminalParserHandlerThrew:\s*1\b/);
  assert.match(out, /clientTerminalBootstrapDeltaRefused:\s*1\b/);
  assert.match(out, /clientStateSyncFrameSkipped by gate:.*dims-skip=2/);
  assert.match(out, /clientStateSyncFrameSkipped by gate:.*no-term=1/);

  const { runCensus } = require('../bin/freeze-census');
  const jsonResult = runCensus({ dbPath, windowDays: 7 });
  assert.equal(jsonResult.deadAckStallDeliveries, 2);
  assert.equal(jsonResult.clientTerminalWriteCallbackThrew, 1);
  assert.equal(jsonResult.clientTerminalParserHandlerThrew, 1);
  assert.equal(jsonResult.clientTerminalBootstrapDeltaRefused, 1);
});
