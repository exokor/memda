'use strict';

// The
// read-only endgame go/no-go report over session_diagnostics
// 'terminal-activation-payload' / 'codex-rollout-history-composed' rows.
//
// Every fixture DB here is a SYNTHETIC temp file (mkdtemp) — never the real
// CTM data dir, never a bare db.initDb() (project CLAUDE.md hard rule). The
// CREATE TABLE below is copied verbatim from db.js's
// ensureTableSchema('session_diagnostics', ...) call so the fixture matches
// the real schema exactly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const CLI = path.join(__dirname, '..', 'bin', 'activation-payload-report.js');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-payload-report-test-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec(SESSION_DIAGNOSTICS_SCHEMA_SQL);
  return { dir, dbPath, db };
}

// Deterministic timestamp `baseMs + offsetSec` formatted the same way sqlite's
// `datetime('now')` default produces ('YYYY-MM-DD HH:MM:SS').
function ts(baseMs, offsetSec) {
  return new Date(baseMs + offsetSec * 1000).toISOString().slice(0, 19).replace('T', ' ');
}

function insertPayload(db, insStmt, baseMs, { sessionId, offsetSec, mode, seedBytes, resendKind = null, appendRefusalReason = null }) {
  const details = { activationEpoch: offsetSec, mode, seedBytes, resendKind };
  if (appendRefusalReason) details.appendRefusalReason = appendRefusalReason;
  insStmt.run(sessionId, 'terminal-activation-payload', JSON.stringify(details), ts(baseMs, offsetSec));
}

function insertComposed(db, insStmt, baseMs, { sessionId, offsetSec, renderMs }) {
  insStmt.run(sessionId, 'codex-rollout-history-composed', JSON.stringify({ renderMs }), ts(baseMs, offsetSec));
}

function runCli(dbPath) {
  try {
    const out = execFileSync(process.execPath, [CLI, '--db', dbPath], { encoding: 'utf8' });
    return { stdout: out, status: 0 };
  } catch (error) {
    return { stdout: error.stdout || '', stderr: error.stderr || '', status: error.status };
  }
}

test('refuses a nonexistent DB path with non-zero exit', () => {
  const missing = path.join(os.tmpdir(), `activation-payload-report-missing-${Date.now()}.db`);
  const result = runCli(missing);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /REFUSED/);
});

test('missing session_diagnostics table -> "no data" message, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-payload-report-empty-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);');
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no data — primary has not yet been restarted onto the telemetry chain \(terminal-memory endgame\)/);
});

test('empty session_diagnostics table -> "no data" message, exit 0', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no data — primary has not yet been restarted onto the telemetry chain/);
});

test('per-mode counts, p95 math, refusal-reason grouping, and +/-5s join hit-rate', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.parse('2026-08-14T00:00:00Z');
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Known distribution for mode 'full': seedBytes 100000..109000 step 1000 (10 values).
  // Nearest-rank p95 of 10 sorted values -> index ceil(0.95*10)-1 = 9 -> the max (109000).
  for (let i = 0; i < 10; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: i * 100, mode: 'full', seedBytes: 100000 + i * 1000 });
  }
  // append mode with two distinct refusal reasons.
  insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: 2000, mode: 'append', seedBytes: 500, appendRefusalReason: 'cols-mismatch' });
  insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: 2010, mode: 'append', seedBytes: 600, appendRefusalReason: 'cols-mismatch' });
  insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: 2020, mode: 'append', seedBytes: 700, appendRefusalReason: 'gap-detected' });
  // unchanged / keyframe-only at ~0 bytes.
  for (let i = 0; i < 5; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's2', offsetSec: 3000 + i * 10, mode: 'unchanged', seedBytes: 0 });
  }
  insertPayload(db, ins, baseMs, { sessionId: 's2', offsetSec: 3100, mode: 'keyframe-only', seedBytes: 0 });

  // Join fixtures: one composed row 3s after a full-mode payload (HIT, within 5s),
  // one composed row 9s after another full-mode payload (MISS, outside 5s).
  insertComposed(db, ins, baseMs, { sessionId: 's1', offsetSec: 0 + 3, renderMs: 42 });
  insertComposed(db, ins, baseMs, { sessionId: 's1', offsetSec: 100 + 9, renderMs: 999 });

  db.close();

  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  const out = result.stdout;

  // Per-mode counts.
  assert.match(out, /full\s+10\s/);
  assert.match(out, /append\s+3\s/);
  assert.match(out, /unchanged\s+5\s/);
  assert.match(out, /keyframe-only\s+1\s/);

  // p95 math on the known 'full' distribution.
  assert.match(out, /full\s+10\s+\S+\s+100000\s+109000\s+\S+\s+109000/);

  // Refusal-reason grouping.
  assert.match(out, /cols-mismatch: 2/);
  assert.match(out, /gap-detected: 1/);

  // Join hit-rate: exactly 1 hit out of 19 payload rows (only the <=5s pair counts).
  assert.match(out, /join-hit-rate: 1\/19 = 5\.3%/);
});

test('verdict: DATA-INSUFFICIENT on fewer than 50 payload rows', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  for (let i = 0; i < 10; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: i * 10, mode: 'full', seedBytes: 999999 });
  }
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /VERDICT: DATA-INSUFFICIENT \(only 10 payload rows/);
});

test('verdict: LEANS-NO when unchanged+keyframe-only dominates and full p95 is small', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  for (let i = 0; i < 45; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: i * 10, mode: 'unchanged', seedBytes: 0 });
  }
  for (let i = 0; i < 5; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: 500 + i * 10, mode: 'full', seedBytes: 1000 });
  }
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /VERDICT: LEANS-NO/);
});

test('verdict: LEANS-GO when full p95 is large and full+append share is high', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  for (let i = 0; i < 40; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: i * 10, mode: 'full', seedBytes: 300000 + i * 100 });
  }
  for (let i = 0; i < 10; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: 500 + i * 10, mode: 'unchanged', seedBytes: 0 });
  }
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /VERDICT: LEANS-GO/);
});

test('output names the go/no-go thresholds verbatim', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  for (let i = 0; i < 50; i += 1) {
    insertPayload(db, ins, baseMs, { sessionId: 's1', offsetSec: i * 10, mode: 'full', seedBytes: 1000 });
  }
  db.close();
  const result = runCli(dbPath);
  assert.match(result.stdout, /full-mode seedBytes p95 is large enough to matter \(>=256KB\)/);
  assert.match(result.stdout, /renderMs shows the render cost scales with seedBytes/);
  assert.match(result.stdout, /unchanged\/keyframe-only at ~0 bytes is NOT already the common case/);
});
