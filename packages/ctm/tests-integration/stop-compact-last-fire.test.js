'use strict';

// The durable last-fire reader must round-trip a REAL
// session_diagnostics row through the REAL read pool, and that read must route to the
// telemetry-domain sibling — `session_diagnostics: 'telemetry'` (lib/db-domain-tables.js),
// reached by the worker's flip-aware router (`_readonlyRoutedDb`, case 'listSessionDiagnostics'
// in workers/read-pool-worker/parts/04-run-op.js).
//
// A unit test with a FAKE read pool cannot prove the routing: it only proves
// buildStopCompactDeps sends the op NAME. The implementer check asked for this
// file: confirm the pool routes `listSessionDiagnostics` to telemetry. So this test writes the
// row with the PRODUCTION writer (`dbModule.addSessionDiagnostic` → telemetry domain), opens a
// real read-pool worker/client, and asserts
// `buildStopCompactDeps(S, io).lastFireOf(id)` answers with the row's own stamp — while a
// control proves the base file no longer holds `session_diagnostics` at all, so the answer
// can only have come through the sibling.
//
// Isolated cloned temp DB (tests/helpers/temp-db.js); never a bare db.initDb(); never the real
// DB path. Ids are synthetic.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const dbModule = require('../db');
const { withClonedDb } = require('../tests/helpers/temp-db');
const { createReadPoolClient } = require('../lib/read-pool-client');
const { buildStopCompactDeps } = require('../lib/program/park-wiring');

// Synthetic ids only — never a real session.
const SESSION_ID = 'synthetic-stop-compact-last-fire';

/** Direct readonly probe of one file: does it carry session_diagnostics, and how many rows for the id? */
function diagnosticRowCount(dbPath, sessionId) {
  const d = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const hasTable = !!d.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_diagnostics'").get();
    if (!hasTable) return { hasTable: false, count: 0 };
    return { hasTable: true, count: d.prepare('SELECT COUNT(*) n FROM session_diagnostics WHERE session_id = ?').get(sessionId).n };
  } finally {
    d.close();
  }
}

test('lastFireOf reads a real session_diagnostics row through the read pool, routed to the telemetry sibling', async () => {
  await withClonedDb(async () => {
    // The production writer, domain-routed. A second, DIFFERENT event for the same session
    // must not be mistaken for a fire (the op filters event = 'stop-compact').
    dbModule.addSessionDiagnostic(SESSION_ID, 'stop-compact', { reason: 'compacted', synthetic: true });
    dbModule.addSessionDiagnostic(SESSION_ID, 'synthetic-other-event', { synthetic: true });

    const basePath = dbModule.getDbPath();
    const dir = path.dirname(basePath);
    assert.equal(basePath, path.join(dir, 'task-manager.db'));

    // Control: session_diagnostics is NOT in the base file (the flip renamed it away), so a
    // correct answer can only have been routed to the sibling. Both rows are physically there.
    assert.deepEqual(diagnosticRowCount(basePath, SESSION_ID), { hasTable: false, count: 0 }, 'the base file holds no session_diagnostics table');
    const sibling = path.join(dir, 'telemetry.db');
    assert.ok(fs.existsSync(sibling), 'telemetry domain sibling exists');
    assert.equal(diagnosticRowCount(sibling, SESSION_ID).count, 2, 'both rows landed in telemetry.db');

    const pool = createReadPoolClient({ size: 1 });
    await pool.start();
    try {
      const io = { runReadPoolOp: (op, payload, options) => pool.request(op, payload, options) };
      const deps = buildStopCompactDeps({ dbModule }, io);
      assert.equal(typeof deps.lastFireOf, 'function', 'a read pool wires the durable reader');

      const reading = await deps.lastFireOf(SESSION_ID);
      assert.ok(reading && Number.isFinite(reading.at) && reading.at > 0, `expected a finite at, got ${JSON.stringify(reading)}`);
      // The stamp is the row's own SQLite datetime('now'), parsed as UTC — near the wall clock.
      assert.ok(Math.abs(Date.now() - reading.at) < 5 * 60_000, `at ${reading.at} must be near now`);

      // A session with no stop-compact row answers null, never a throw.
      assert.equal(await deps.lastFireOf('synthetic-no-such-session'), null);
    } finally {
      await pool.close();
    }
  });
});

test('no read pool -> lastFireOf is absent (the reader is optional)', () => {
  // Interface-only: without io.runReadPoolOp the dep is omitted, so runStopCompact falls back
  // to the in-process Map alone. dbModule is never reached at build time.
  const deps = buildStopCompactDeps({ dbModule: { getDbPath: () => '/synthetic/nonexistent.db' } }, {});
  assert.equal(deps.lastFireOf, undefined);
});
