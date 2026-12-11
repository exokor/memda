'use strict';

// The composer freeze census:
// meta-test for the read-only bin/freeze-census.js SLO instrument. Seeds a fixture
// telemetry.db with one 45s composer-input-lock episode, one 10s episode (below the
// 30s threshold, must NOT appear), and a terminal-authority-divergence row with
// lockedSinceMs 40000 (the second signal). Runs the script via child process (the
// same real path a weekly cron/operator invocation takes) and asserts on stdout.
//
// Every fixture DB here is a SYNTHETIC temp file (mkdtemp) — never the real CTM data
// dir, never a bare db.initDb() (project CLAUDE.md hard rule). The CREATE TABLE below
// is copied verbatim from db.js's ensureTableSchema('session_diagnostics', ...) call
// so the fixture matches the real schema exactly.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const Database = require('better-sqlite3');

const CLI = path.join(__dirname, '..', 'bin', 'freeze-census.js');
const {
  GEOMETRY_OWNER_REVOKED_EVENT,
  STORM_EVENT,
} = require('../lib/kernel');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-census-test-'));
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

function insertReadiness(db, ins, baseMs, { sessionId, offsetSec, newReady, previousReady = !newReady, evidence = '' }) {
  ins.run(sessionId, 'client-terminal-input-readiness-changed', JSON.stringify({
    previousReady, newReady, evidence,
  }), ts(baseMs, offsetSec));
}

function insertDivergence(db, ins, baseMs, { sessionId, offsetSec, lockedSinceMs }) {
  const details = { wedged: true };
  if (lockedSinceMs !== undefined) details.lockedSinceMs = lockedSinceMs;
  ins.run(sessionId, 'terminal-authority-divergence', JSON.stringify(details), ts(baseMs, offsetSec));
}

// The third signal, seeded from
// the client's attachment-input-held beacon (public/index.html
// _terminalFlushAttachmentDeferredInput).
function insertAttachmentInputHeld(db, ins, baseMs, { sessionId, offsetSec, heldMs, heldBytes = 0, droppedBytes = 0, outcome = 'flushed' }) {
  ins.run(sessionId, 'client-attachment-input-held', JSON.stringify({
    heldMs, heldBytes, droppedBytes, outcome,
  }), ts(baseMs, offsetSec));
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

test('missing DB path: exit 0, "nothing to report", never creates a file', () => {
  const missing = path.join(os.tmpdir(), `freeze-census-missing-${Date.now()}.db`);
  const result = runCli(missing);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /nothing to report/);
  assert.equal(fs.existsSync(missing), false, 'read-only script must never create a DB');
});

test('empty session_diagnostics table -> zero counts, exit 0, no crash', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /episodes>=30s:\s*0\s+sessions:\s*0/);
});

test('missing session_diagnostics table entirely -> "no data" message, exit 0', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-census-notable-'));
  const dbPath = path.join(dir, 'telemetry.db');
  const db = new Database(dbPath);
  db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY);');
  db.close();
  const result = runCli(dbPath);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no data/);
});

test('45s episode reported, 10s episode NOT reported, divergence>=30s counted', () => {
  const { dbPath, db } = makeFixtureDb();
  // Keep the positive fixture inside the CLI's seven-day lookback regardless of
  // when the suite runs. The separate window-filtering test below owns the
  // fixed-age/out-of-window behavior.
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Session A: a 45s lock episode. false at t=0, true at t=45.
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-A-45s', offsetSec: 0, newReady: false, evidence: 'activation-pending' });
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-A-45s', offsetSec: 45, newReady: true });

  // Session B: a 10s lock episode -- below the 30s threshold, must not appear.
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-B-10s', offsetSec: 100, newReady: false, evidence: 'transport-ready' });
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-B-10s', offsetSec: 110, newReady: true });

  // Session C: terminal-authority-divergence, lockedSinceMs 40000 (>=30000 threshold).
  insertDivergence(db, ins, baseMs, { sessionId: 'sess-C-divergence', offsetSec: 200, lockedSinceMs: 40000 });
  // Session D: an OLD-shape divergence row with no lockedSinceMs field at all -- must
  // not crash the query and must not be counted.
  insertDivergence(db, ins, baseMs, { sessionId: 'sess-D-old-shape', offsetSec: 210, lockedSinceMs: undefined });
  // Session E: divergence present but below the 30s threshold -- must not be counted.
  insertDivergence(db, ins, baseMs, { sessionId: 'sess-E-short', offsetSec: 220, lockedSinceMs: 5000 });

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  // The 45s episode appears with its session, start, duration, and evidence-at-lock.
  assert.match(out, /sess-A-45s/);
  assert.match(out, /45\b/);
  assert.match(out, /activation-pending/);

  // The 10s episode's session id must NOT appear anywhere in the episode table.
  assert.doesNotMatch(out, /sess-B-10s/);

  // Summary line format: `episodes>=30s: N sessions: M p95Sec: X`.
  assert.match(out, /episodes>=30s:\s*1\s+sessions:\s*1\s+p95Sec:\s*45/);

  // Second signal: exactly one divergence row (sess-C) counted, across one session.
  assert.match(out, /divergence>=30s:\s*1\s+rows\s+sessions:\s*1/);
});

// The third
// signal -- client-attachment-input-held rows with heldMs >= 2000 -- prints and counts
// correctly, ignoring rows below the threshold.
test('third signal counts client-attachment-input-held rows with heldMs>=2000, ignores heldMs<2000', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Held 2500ms -- above the 2000ms threshold, must appear.
  insertAttachmentInputHeld(db, ins, baseMs, {
    sessionId: 'sess-held-2500', offsetSec: 0, heldMs: 2500, heldBytes: 3, droppedBytes: 3, outcome: 'deadline',
  });
  // Held 500ms -- below the threshold, must NOT appear.
  insertAttachmentInputHeld(db, ins, baseMs, {
    sessionId: 'sess-held-500', offsetSec: 10, heldMs: 500, heldBytes: 1, droppedBytes: 0, outcome: 'flushed',
  });

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  // Rows are truncated to a 12-char session slice by the printer (same as signal 1/2).
  assert.match(out, /sess-held-25/);
  assert.doesNotMatch(out, /sess-held-500/);
  assert.match(out, /held>=2s:\s*1\s+sessions:\s*1/);
});

// The two additive columns keyed off the image-delivery-write diagnostic's new rawInputGapMs
// field -- image-write-in-hold-window counts writes with rawInputGapMs<100;
// input-refused-near-image-write counts refusal/drop rows within +/-2s of one of those
// writes for the SAME session (the (i)-vs-(ii) discriminator).
test('image-write-in-hold-window and input-refused-near-image-write columns count fixture rows', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // sess-hold: a write that landed inside the hold window (rawInputGapMs=42<100), with a
  // refusal 1s later on the SAME session -- must be counted in BOTH new columns.
  ins.run('sess-hold', 'image-delivery-write', JSON.stringify({
    attachmentId: 'att-1', delivery: 'live', rawInputGapMs: 42, settleWaitMs: 0,
  }), ts(baseMs, 0));
  ins.run('sess-hold', 'terminal-input-refused', JSON.stringify({ reason: 'transport' }), ts(baseMs, 1));

  // sess-clear: a write that settled properly (rawInputGapMs=150>=100) -- must NOT be
  // counted in image-write-in-hold-window, and its nearby refusal (a different session's
  // business entirely) must not be double counted either.
  ins.run('sess-clear', 'image-delivery-write', JSON.stringify({
    attachmentId: 'att-2', delivery: 'live', rawInputGapMs: 150, settleWaitMs: 0,
  }), ts(baseMs, 10));

  // sess-far: a hold-window write, but the refusal is 5s away (outside the +/-2s join) --
  // counted in image-write-in-hold-window but NOT in input-refused-near-image-write.
  ins.run('sess-far', 'image-delivery-write', JSON.stringify({
    attachmentId: 'att-3', delivery: 'live', rawInputGapMs: 10, settleWaitMs: 0,
  }), ts(baseMs, 20));
  ins.run('sess-far', 'input-dropped', JSON.stringify({ reason: 'pty-missing' }), ts(baseMs, 25));

  // sess-null: no prior raw write -- rawInputGapMs null -- must not crash the < 100 query.
  ins.run('sess-null', 'image-delivery-write', JSON.stringify({
    attachmentId: 'att-4', delivery: 'live', rawInputGapMs: null, settleWaitMs: 0,
  }), ts(baseMs, 30));

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  // sess-hold and sess-far both have rawInputGapMs<100; sess-clear and sess-null do not.
  assert.match(out, /image-write-in-hold-window:\s*2\s+sessions:\s*2/);
  // only sess-hold's refusal falls within +/-2s of its own image-delivery-write row.
  assert.match(out, /input-refused-near-image-write:\s*1\s+sessions:\s*1/);
});

test('window filtering: an episode older than the window is excluded', () => {
  const { dbPath, db } = makeFixtureDb();
  const now = Date.now();
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  // 30 days ago -- outside a 7-day window.
  const oldBaseMs = now - 30 * 24 * 60 * 60 * 1000;
  insertReadiness(db, ins, oldBaseMs, { sessionId: 'sess-old', offsetSec: 0, newReady: false, evidence: 'old' });
  insertReadiness(db, ins, oldBaseMs, { sessionId: 'sess-old', offsetSec: 60, newReady: true });
  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /sess-old/);
  assert.match(result.stdout, /episodes>=30s:\s*0\s+sessions:\s*0/);
});

// The SLO
// script's extension to overlay-flap-storm and
// terminal-geometry-owner-revoked reason=disconnect. Event names come from
// lib/reconnect-diag-log.js's exports (imported above), not restated string literals here --
// this test would fail to even build its fixture rows if that module renamed one out from under
// the script.
test('overlay-flap-storm and geometry-owner-revoked disconnect are counted per day', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Overlay flap storm: 3 episodes for sess-storm within 60s -- crosses STORM_THRESHOLD once.
  ins.run('sess-storm', STORM_EVENT, JSON.stringify({}), ts(baseMs, 100));
  ins.run('sess-storm', STORM_EVENT, JSON.stringify({}), ts(baseMs, 120));
  ins.run('sess-storm', STORM_EVENT, JSON.stringify({}), ts(baseMs, 140));
  // Only 2 episodes for sess-no-storm within 60s -- must not cross the threshold.
  ins.run('sess-no-storm', STORM_EVENT, JSON.stringify({}), ts(baseMs, 200));
  ins.run('sess-no-storm', STORM_EVENT, JSON.stringify({}), ts(baseMs, 220));

  // geometry-owner-revoked: one reason=disconnect (counted), one reason=departure (not counted).
  ins.run('sess-revoke-disc', GEOMETRY_OWNER_REVOKED_EVENT, JSON.stringify({ reason: 'disconnect', ownerGeneration: 2 }), ts(baseMs, 300));
  ins.run('sess-revoke-dep', GEOMETRY_OWNER_REVOKED_EVENT, JSON.stringify({ reason: 'departure', ownerGeneration: 2 }), ts(baseMs, 310));

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  assert.match(out, /overlay-flap-storm:\s*1/);
  assert.match(out, /geometry-owner-revoked-disconnect:\s*1/);
});

// The census's freeze-minutes and stall-gate sections are computed from the
// rollup and stall-report rows respectively, and the readiness-episode block also now
// reports a still-open episode (no later `true` row in the window) distinctly from a closed
// episodes>=30s pairing.
test('freeze-minutes/stall-gate rows and open-episodes are reported, pre-existing assertions unchanged', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Two freeze-minute rollups: one with unpainted:1, one with maxMs:2400 (>=2000). A third
  // "normal" rollup (no unpainted, maxMs well under 2000) must NOT be counted as a freeze minute.
  ins.run('unpaintfrz1A', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'unpaintfrz1A', clientId: 'c1', provider: 'codex', count: 3, p50Ms: 40, p95Ms: 90,
    p99Ms: 100, maxMs: 100, unpainted: 1, unpaintedMaxMs: 1500, ptyWrittenP95Ms: 5,
    frameSentP95Ms: 10, ackP95Ms: 20, eventLoopMaxMs: 30,
  }), ts(baseMs, 0));
  ins.run('slowmaxfrz2B', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'slowmaxfrz2B', clientId: 'c2', provider: 'claude', count: 2, p50Ms: 500,
    p99Ms: 2400, maxMs: 2400, unpainted: 0, unpaintedMaxMs: 0, ptyWrittenP95Ms: 50,
    frameSentP95Ms: 100, ackP95Ms: 200, eventLoopMaxMs: 300,
  }), ts(baseMs, 10));
  ins.run('sess-normal', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-normal', clientId: 'c3', provider: 'codex', count: 5, p50Ms: 20, p99Ms: 60,
    maxMs: 60, unpainted: 0, unpaintedMaxMs: 0, ptyWrittenP95Ms: 5, frameSentP95Ms: 10,
    ackP95Ms: 15, eventLoopMaxMs: 0,
  }), ts(baseMs, 20));

  // One apply-pipeline stall report with gate 'mutation-running:reflow'.
  ins.run('sess-stall', 'client-state-sync-apply-pipeline-stalled', JSON.stringify({
    action: 'report', stalledMs: 8000, reports: 1, gate: 'mutation-running:reflow',
  }), ts(baseMs, 30));

  // A trailing readiness row with newReady:false and no later true -- an OPEN episode.
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-open', offsetSec: 40, newReady: false, evidence: 'activation-pending' });

  // Pre-existing fixture rows, kept so this test also proves the older assertions
  // still hold unchanged alongside the new sections.
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-A-45s', offsetSec: 100, newReady: false, evidence: 'activation-pending' });
  insertReadiness(db, ins, baseMs, { sessionId: 'sess-A-45s', offsetSec: 145, newReady: true });

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  assert.match(out, /=== §0 keystroke-to-paint SLO/);
  assert.match(out, /freeze-minutes:\s*2\s+sessions:\s*2/);
  assert.match(out, /slowmaxf/, 'the top-5 table must include the maxMs:2400 freeze minute');
  assert.doesNotMatch(out.split('§0b')[0], /sess-normal/, 'a non-freeze rollup must not appear in the §0 table');

  assert.match(out, /=== §0b apply-pipeline stalls by gate/);
  assert.match(out, /mutation-running:reflow\s+1\s+1\s+8000/);

  assert.match(out, /open-episodes:\s*1/);

  // Pre-existing assertion: the 45s episode is still reported unchanged.
  assert.match(out, /episodes>=30s:\s*1\s+sessions:\s*1\s+p95Sec:\s*45/);
});

test('--db flag form is accepted (takes precedence over the positional path)', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const missingPositional = path.join(os.tmpdir(), `freeze-census-ignored-${Date.now()}.db`);
  const out = execFileSync(process.execPath, [CLI, missingPositional, '--db', dbPath, '7'], { encoding: 'utf8' });
  assert.match(out, /episodes>=30s:\s*0\s+sessions:\s*0/);
});

// The census verdict is evaluated over the CLI window (default 7 days), not a fixed 72h,
// and its verdict line names the window it used.
test('the verdict uses the CLI window and prints it', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 5 * 24 * 60 * 60 * 1000; // 5 days ago: outside 72h, inside 7d
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');
  ins.run('s-view', 'view-implied', JSON.stringify({ type: 'keyframe-req' }), ts(baseMs, 0));
  db.close();

  const week = runCli(dbPath, 7);
  assert.equal(week.status, 0, week.stderr);
  assert.match(week.stdout, /§0g census counters \(last 7d\)/);
  assert.match(week.stdout, /undeclared-viewer \(view-implied diagnostics, target 0\): 1/);
  assert.match(week.stdout, /AC-5a: FAIL \(window: last 7d;/);

  const threeDays = runCli(dbPath, 3);
  assert.equal(threeDays.status, 0, threeDays.stderr);
  assert.match(threeDays.stdout, /undeclared-viewer \(view-implied diagnostics, target 0\): 0/);
  assert.match(threeDays.stdout, /AC-5a: PASS \(window: last 3d;/);
});
