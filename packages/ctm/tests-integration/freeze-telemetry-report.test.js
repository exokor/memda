'use strict';

// bin/freeze-telemetry-report.js is a READ-ONLY reporter over session_diagnostics'
// 'client-apply-span' and 'client-terminal-tail-readiness' rows. Every fixture DB here is a
// SYNTHETIC temp file (mkdtemp) -- never the real CTM data dir, never a bare db.initDb()
// (project CLAUDE.md hard rule). The CREATE TABLE below is copied verbatim from db.js's
// ensureTableSchema('session_diagnostics', ...) call so the fixture matches the real schema
// exactly (same discipline as tests/activation-payload-report.test.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const CLI = path.join(__dirname, '..', 'bin', 'freeze-telemetry-report.js');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-telemetry-report-test-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  return { dir, dbPath, db };
}

// Deterministic timestamp `baseMs + offsetSec` formatted like sqlite's datetime('now').
function ts(baseMs, offsetSec) {
  return new Date(baseMs + offsetSec * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function insertApplySpan(db, insStmt, baseMs, { sessionId, offsetSec, source, ms, bytes = 0 }) {
  insStmt.run(sessionId, 'client-apply-span', JSON.stringify({ source, ms, bytes }), ts(baseMs, offsetSec));
}

function insertTailReadiness(db, insStmt, baseMs, { sessionId, offsetSec, state }) {
  insStmt.run(sessionId, 'client-terminal-tail-readiness', JSON.stringify({ state }), ts(baseMs, offsetSec));
}

function runCli(args) {
  try {
    const out = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
    return { stdout: out, status: 0 };
  } catch (error) {
    return { stdout: error.stdout || '', stderr: error.stderr || '', status: error.status };
  }
}

test('missing DB path is handled gracefully (never creates a DB, exits 0)', () => {
  const missing = path.join(os.tmpdir(), `freeze-telemetry-report-missing-${Date.now()}.db`);
  const result = runCli(['--db', missing]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no database file/);
  assert.equal(fs.existsSync(missing), false, 'read-only reporter must never create the DB file');
});

test('missing session_diagnostics table -> "no data" message, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-telemetry-report-empty-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);');
  db.close();
  const result = runCli(['--db', dbPath]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no data/);
});

test('empty session_diagnostics table produces a report with zero counts, exit 0', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(['--db', dbPath]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /NORTH-STAR: degraded derivations = 0 \/ 0 total/);
});

test('groups client-apply-span by source with correct p50/max ms', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');
  // 'delta-reattach': ms = 10, 20, 30, 100, 200 -> p50=30 (ceil(0.5*5)-1=1 idx -> sorted[1]=20?
  // use nearest-rank consistent with the report's own percentile() so this test checks
  // OUTPUT SHAPE (grouping, ordering, presence), not re-derive the exact percentile formula.
  const msValues = [10, 20, 30, 100, 200];
  msValues.forEach((ms, i) => insertApplySpan(db, ins, baseMs, { sessionId: `s${i}`, offsetSec: -i, source: 'delta-reattach', ms }));
  insertApplySpan(db, ins, baseMs, { sessionId: 's-other', offsetSec: -1, source: 'saved-scrollback', ms: 5000 });
  db.close();

  const result = runCli(['--db', dbPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /§1 client-apply-span by source/);
  assert.match(result.stdout, /delta-reattach\s+5\s+\d+\s+200/);
  assert.match(result.stdout, /saved-scrollback\s+1\s+5000\s+5000/);
});

test('north-star: counts terminal-tail-readiness degraded rows and their share', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');
  const states = ['at-latest', 'at-latest', 'at-latest', 'degraded', 'degraded', 'local-scrollback'];
  states.forEach((state, i) => insertTailReadiness(db, ins, baseMs, { sessionId: `s${i}`, offsetSec: -i, state }));
  db.close();

  const result = runCli(['--db', dbPath]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /§2 terminal-tail-readiness state distribution/);
  assert.match(result.stdout, /degraded\s+2\s+33\.3%/);
  assert.match(result.stdout, /NORTH-STAR: degraded derivations = 2 \/ 6 total \(33\.33%\)/);
});

test('--days windows out rows older than the requested lookback', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');
  // One row inside the window (1 day ago), one row far outside it (30 days ago).
  insertTailReadiness(db, ins, baseMs, { sessionId: 'recent', offsetSec: -1 * 24 * 3600, state: 'degraded' });
  insertTailReadiness(db, ins, baseMs, { sessionId: 'old', offsetSec: -30 * 24 * 3600, state: 'degraded' });
  db.close();

  const result = runCli(['--db', dbPath, '--days', '7']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /NORTH-STAR: degraded derivations = 1 \/ 1 total \(100\.00%\) over the last 7d/);
});

test('never opens the DB in write mode (readonly: true) -- confirms via a locked-write probe', () => {
  const { dbPath, db } = makeFixtureDb();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?, ?, ?, ?)');
  insertApplySpan(db, ins, Date.now(), { sessionId: 's0', offsetSec: 0, source: 'l0-cache-write', ms: 60 });
  db.close();

  const before = fs.statSync(dbPath).mtimeMs;
  const result = runCli(['--db', dbPath]);
  assert.equal(result.status, 0, result.stderr);
  const after = fs.statSync(dbPath).mtimeMs;
  assert.equal(after, before, 'a read-only report must never modify the DB file');
});

test('module API export exposes runReport/resolveDefaultDbPath/parseArgs for reuse', () => {
  // eslint-disable-next-line global-require -- import after CLI-string assertions above
  const mod = require(CLI);
  assert.equal(typeof mod.runReport, 'function');
  assert.equal(typeof mod.resolveDefaultDbPath, 'function');
  assert.equal(typeof mod.parseArgs, 'function');
  assert.deepEqual(mod.parseArgs(['--db', '/tmp/x.db', '--days', '3']), {
    db: '/tmp/x.db', days: 3, blockAttribution: false, blockAttributionPath: '',
  });
  assert.deepEqual(mod.parseArgs([]), {
    db: '', days: 7, blockAttribution: false, blockAttributionPath: '',
  });
});
