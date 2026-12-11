'use strict';

// Meta-test for the keystroke-stall gate counts bin/freeze-census.js
// added after the baseline-authority gate. Same fixture-DB / child-process-CLI convention as
// tests-integration/freeze-census.test.js (that file's header explains why: a SYNTHETIC temp
// file, never the real CTM data dir, never a bare db.initDb(), schema copied verbatim from
// db.js's ensureTableSchema('session_diagnostics', ...) call).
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'freeze-census-0d-test-'));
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

test('clean fixture -> all four keystroke-stall counts are 0', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /=== §0d keystroke stall/);
  assert.match(out, /keystrokeStallServerSendMinutes[^:]*:\s*0\b/);
  assert.match(out, /keystrokeStallSuppressedWhileActive[^:]*:\s*0\b/);
  assert.match(out, /keystrokeStallStaleRecoveryPending[^:]*:\s*0\b/);
  assert.match(out, /keystrokeStallEchoDroppedHidden[^:]*:\s*0\b/);
});

test('fixture -> 8/1/1/2, plus a p95==300 and a frameSent==0.89x boundary row are excluded', (t) => {
  const { dbPath, db } = makeFixtureDb();
  // Reproduce the boundary that used to split the +30s/+31s pair across minutes.
  const fixtureNow = Math.floor(Date.now() / 60000) * 60000 + 29000;
  t.mock.timers.enable({ apis: ['Date'], now: fixtureNow });
  const baseMs = Math.floor((Date.now() - 24 * 60 * 60 * 1000) / 60000) * 60000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // (a) 8 typing-latency-rollup rows matching count>=20 && p95Ms>300 && frameSentP95Ms>=0.9*p95Ms.
  for (let i = 0; i < 8; i += 1) {
    ins.run(`sess-serversend-${i}`, 'typing-latency-rollup', JSON.stringify({
      sessionId: `sess-serversend-${i}`, clientId: 'c', provider: 'codex',
      count: 25, p50Ms: 100, p95Ms: 400, p99Ms: 450, maxMs: 460,
      unpainted: 0, unpaintedMaxMs: 0, ptyWrittenP95Ms: 50,
      frameSentP95Ms: 380, ackP95Ms: 390, eventLoopMaxMs: 5,
    }), ts(baseMs, i));
  }

  // Boundary: p95Ms exactly 300 -- must NOT count (strictly > 300 required).
  ins.run('sess-boundary-p95', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-boundary-p95', clientId: 'c', provider: 'codex',
    count: 25, p95Ms: 300, frameSentP95Ms: 290, unpainted: 0,
  }), ts(baseMs, 20));
  // Boundary: frameSentP95Ms is 0.89x p95Ms -- must NOT count (>=0.9x required).
  ins.run('sess-boundary-frame', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-boundary-frame', clientId: 'c', provider: 'codex',
    count: 25, p95Ms: 400, frameSentP95Ms: 356, unpainted: 0, // 356 = 0.89 * 400
  }), ts(baseMs, 21));

  // (b) one ack-stall suppressed row with a same-minute rollup for the same session (the
  // "active" proxy) -- must count. minuteStartedAt/createdAt land in the same
  // 'YYYY-MM-DD HH:MM' bucket (offset 30 vs 31 seconds, same minute).
  ins.run('sess-suppressed-active', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'c1', socketGeneration: 1, inFlightSeq: 5, ackedSeq: 0,
    lastAckAgeMs: 9000, suppressed: true, noAudience: false,
  }), ts(baseMs, 30));
  ins.run('sess-suppressed-active', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-suppressed-active', clientId: 'c1', provider: 'codex',
    count: 3, p95Ms: 50, frameSentP95Ms: 10, unpainted: 0,
  }), ts(baseMs, 31));

  // A suppressed ack-stall row with NO proxy evidence at all -- must NOT count.
  ins.run('sess-suppressed-quiet', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'c2', socketGeneration: 1, inFlightSeq: 5, ackedSeq: 0,
    lastAckAgeMs: 9000, suppressed: true, noAudience: false,
  }), ts(baseMs, 40));
  // A non-suppressed ack-stall row -- must NOT count even with same-minute activity.
  ins.run('sess-not-suppressed', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'c3', socketGeneration: 1, inFlightSeq: 5, ackedSeq: 0,
    lastAckAgeMs: 9000, suppressed: false, noAudience: false,
  }), ts(baseMs, 50));
  ins.run('sess-not-suppressed', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-not-suppressed', clientId: 'c3', provider: 'codex',
    count: 3, p95Ms: 50, frameSentP95Ms: 10, unpainted: 0,
  }), ts(baseMs, 51));

  // (c) one client-state-sync-apply-pipeline-stalled row, gate=authoritative-recovery-pending,
  // recoveryAgeMs 1,329,254 (>60000) -- must count.
  ins.run('sess-stale-recovery', 'client-state-sync-apply-pipeline-stalled', JSON.stringify({
    action: 'report', stalledMs: 90000, reports: 3, gate: 'authoritative-recovery-pending',
    recoveryAgeMs: 1329254,
  }), ts(baseMs, 60));
  // Same gate, but recoveryAgeMs under the 60000 floor -- must NOT count.
  ins.run('sess-fresh-recovery', 'client-state-sync-apply-pipeline-stalled', JSON.stringify({
    action: 'report', stalledMs: 3000, reports: 1, gate: 'authoritative-recovery-pending',
    recoveryAgeMs: 5000,
  }), ts(baseMs, 61));
  // A different gate entirely, old recoveryAgeMs is irrelevant -- must NOT count.
  ins.run('sess-other-gate', 'client-state-sync-apply-pipeline-stalled', JSON.stringify({
    action: 'report', stalledMs: 90000, reports: 3, gate: 'mutation-running:reflow',
    recoveryAgeMs: 999999,
  }), ts(baseMs, 62));

  // (d) two typing-interaction-slow rows with dropReason=client-hidden -- must count.
  ins.run('sess-dropped-hidden-1', 'typing-interaction-slow', JSON.stringify({
    dropReason: 'client-hidden', ktpMs: 900,
  }), ts(baseMs, 70));
  ins.run('sess-dropped-hidden-2', 'typing-interaction-slow', JSON.stringify({
    dropReason: 'client-hidden', ktpMs: 1200,
  }), ts(baseMs, 71));
  // A different dropReason -- must NOT count.
  ins.run('sess-dropped-other', 'typing-interaction-slow', JSON.stringify({
    dropReason: 'backpressure', ktpMs: 900,
  }), ts(baseMs, 72));

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;

  assert.match(out, /keystrokeStallServerSendMinutes[^:]*:\s*8\b/);
  assert.match(out, /keystrokeStallSuppressedWhileActive[^:]*:\s*1\b/);
  assert.match(out, /keystrokeStallStaleRecoveryPending[^:]*:\s*1\b/);
  assert.match(out, /keystrokeStallEchoDroppedHidden[^:]*:\s*2\b/);

  // The returned JSON keys (module-level call, not just the printed line) also carry the
  // same four counts -- this is what a future JSON-emitting caller (or another script) would
  // actually read.
  const { runCensus } = require('../bin/freeze-census');
  const jsonResult = runCensus({ dbPath, windowDays: 7 });
  assert.equal(jsonResult.keystrokeStallServerSendMinutes, 8);
  assert.equal(jsonResult.keystrokeStallSuppressedWhileActive, 1);
  assert.equal(jsonResult.keystrokeStallStaleRecoveryPending, 1);
  assert.equal(jsonResult.keystrokeStallEchoDroppedHidden, 2);
});

// The proxy for (b) also fires off a `visibility-contradiction-expired` row with
// evidence='client-message' within the preceding 15s -- independent of the same-minute rollup
// proxy exercised above.
test('keystrokeStallSuppressedWhileActive also counts via the visibility-contradiction-expired(evidence=client-message) proxy', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Evidence row 10s before the stall -- within the 15s window.
  ins.run('sess-cm-evidence', 'visibility-contradiction-expired', JSON.stringify({
    previous: 'hidden', evidence: 'client-message', clientId: 'c1',
  }), ts(baseMs, 0));
  ins.run('sess-cm-evidence', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'c1', socketGeneration: 1, inFlightSeq: 5, ackedSeq: 0,
    lastAckAgeMs: 9000, suppressed: true, noAudience: false,
  }), ts(baseMs, 10));

  // Evidence row for a DIFFERENT session, and a stall row for a DIFFERENT session too far
  // (20s, outside the 15s window) after its OWN evidence-less run -- must NOT count.
  ins.run('sess-too-late', 'visibility-contradiction-expired', JSON.stringify({
    previous: 'hidden', evidence: 'client-message', clientId: 'c2',
  }), ts(baseMs, 100));
  ins.run('sess-too-late', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'c2', socketGeneration: 1, inFlightSeq: 5, ackedSeq: 0,
    lastAckAgeMs: 9000, suppressed: true, noAudience: false,
  }), ts(baseMs, 121)); // 21s after the evidence row -- outside the 15s window

  // evidence='visible-set' (not 'client-message') -- must NOT count as the (b) proxy.
  ins.run('sess-visible-set', 'visibility-contradiction-expired', JSON.stringify({
    previous: 'hidden', evidence: 'visible-set', clientId: 'c3',
  }), ts(baseMs, 200));
  ins.run('sess-visible-set', 'state-sync-ack-stall', JSON.stringify({
    clientId: 'c3', socketGeneration: 1, inFlightSeq: 5, ackedSeq: 0,
    lastAckAgeMs: 9000, suppressed: true, noAudience: false,
  }), ts(baseMs, 205));

  db.close();

  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /keystrokeStallSuppressedWhileActive[^:]*:\s*1\b/);
});

// Meta-test for the census counters bin/freeze-census.js added after the dead-ack gate -- the same fixed
// trailing 72h window as the earlier gates above.
test('clean fixture -> all three counters 0, verdict PASS', () => {
  const { dbPath, db } = makeFixtureDb();
  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /=== §0g census counters/);
  assert.match(out, /undeclared-viewer[^:]*:\s*0\b/);
  assert.match(out, /unpainted-minutes[^:]*:\s*0\b/);
  assert.match(out, /reloads[^:]*:\s*0\s+attributable-to-typing-freeze:\s*0\s+not-attributable:\s*0/);
  assert.match(out, /AC-5a:\s*PASS/);

  const { runCensus } = require('../bin/freeze-census');
  const jsonResult = runCensus({ dbPath, windowDays: 7 });
  assert.equal(jsonResult.undeclaredViewer, 0);
  assert.equal(jsonResult.unpaintedMinutes, 0);
  assert.equal(jsonResult.reloads, 0);
  assert.equal(jsonResult.reloadsAttributable, 0);
  assert.equal(jsonResult.ac5aPass, true);
});

test('undeclared-viewer counts view-implied rows and reports a failing verdict', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  ins.run('sess-implied-1', 'view-implied', JSON.stringify({ type: 'keyframe-req' }), ts(baseMs, 0));
  ins.run('sess-implied-2', 'view-implied', JSON.stringify({ type: 'input' }), ts(baseMs, 10));
  // A different event on the same session must not be swept in.
  ins.run('sess-implied-1', 'terminal-bootstrap-complete', JSON.stringify({}), ts(baseMs, 20));

  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /undeclared-viewer[^:]*:\s*2\b/);
  assert.match(out, /AC-5a:\s*FAIL/);
});

test('unpainted-minutes counts unpainted>0 rollups only (not the maxMs>=2000 symptom) and reports the worst day', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // Two unpainted>0 rollups for the SAME day -- must both count toward unpainted-minutes and
  // push that day's count to 2 (> the 1/day target).
  ins.run('sess-unpaint-1', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-unpaint-1', count: 3, p95Ms: 90, maxMs: 100, unpainted: 1,
  }), ts(baseMs, 0));
  ins.run('sess-unpaint-2', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-unpaint-2', count: 2, p95Ms: 90, maxMs: 100, unpainted: 2,
  }), ts(baseMs, 30));
  // A rollup that only trips the other symptom (maxMs>=2000, unpainted:0) must NOT be
  // counted here -- unpainted-minutes is the unpainted-only half of the definition.
  ins.run('sess-slow-not-unpainted', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-slow-not-unpainted', count: 2, p95Ms: 2400, maxMs: 2400, unpainted: 0,
  }), ts(baseMs, 60));

  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /unpainted-minutes \(typing-latency-rollup unpainted>0, target <=1\/day, worst day: 2\):\s*2\b/);
  assert.doesNotMatch(out.split('§0g')[1].split('===')[1] || '', /sess-slow-not-unpainted/);
  assert.match(out, /AC-5a:\s*FAIL/);
});

test('reloads counts ws-close-attributed(initiator=build-skew) and splits attributable-to-typing-freeze by a preceding unpainted minute within 2 minutes, same session', () => {
  const { dbPath, db } = makeFixtureDb();
  const baseMs = Date.now() - 24 * 60 * 60 * 1000;
  const ins = db.prepare('INSERT INTO session_diagnostics (session_id, event, details_json, created_at) VALUES (?,?,?,?)');

  // sess-attributable: an unpainted-minute row, then a build-skew reload 90s later (within the
  // 2-minute attribution window) for the SAME session -- must count as attributable.
  ins.run('sess-attributable', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-attributable', count: 2, unpainted: 1,
  }), ts(baseMs, 0));
  ins.run('sess-attributable', 'ws-close-attributed', JSON.stringify({
    code: 4900, initiator: 'build-skew', clientId: 'c1',
  }), ts(baseMs, 90));

  // sess-clean: a build-skew reload with NO unpainted minute anywhere nearby -- must count as
  // a reload but NOT attributable.
  ins.run('sess-clean', 'ws-close-attributed', JSON.stringify({
    code: 4900, initiator: 'build-skew', clientId: 'c2',
  }), ts(baseMs, 200));

  // sess-too-late: an unpainted minute more than 2 minutes (130s) before the reload -- must NOT
  // count as attributable.
  ins.run('sess-too-late', 'typing-latency-rollup', JSON.stringify({
    sessionId: 'sess-too-late', count: 2, unpainted: 1,
  }), ts(baseMs, 300));
  ins.run('sess-too-late', 'ws-close-attributed', JSON.stringify({
    code: 4900, initiator: 'build-skew', clientId: 'c3',
  }), ts(baseMs, 430));

  // sess-other-initiator: a ws-close-attributed row with a DIFFERENT initiator -- must not be
  // counted as a reload at all.
  ins.run('sess-other-initiator', 'ws-close-attributed', JSON.stringify({
    code: 1001, initiator: 'client-detach', clientId: 'c4',
  }), ts(baseMs, 500));

  db.close();
  const result = runCli(dbPath, 7);
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout;
  assert.match(out, /reloads \(ws-close-attributed initiator=build-skew\):\s*3\s+attributable-to-typing-freeze:\s*1\s+not-attributable:\s*2/);
  assert.match(out, /AC-5a:\s*FAIL/);

  const { runCensus } = require('../bin/freeze-census');
  const jsonResult = runCensus({ dbPath, windowDays: 7 });
  assert.equal(jsonResult.reloads, 3);
  assert.equal(jsonResult.reloadsAttributable, 1);
});
