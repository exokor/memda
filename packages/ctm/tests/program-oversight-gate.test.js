'use strict';

// @test-inputs: ../bin/program-oversight-gate.js ../bin/program-oversight-census.js ../lib/program/program-ops.js ../lib/program/report.js ../lib/storage/program-store.js

// "Meta-tests — the mechanism under abuse, not the happy path": THE OVERSIGHT GATE.
//
// What this file pins:
//
//   The gate (bin/program-oversight-gate.js) PASSES on the checked-in corpus — the exact
//          in-process path the lint chain runs;
//   The checked-in ratchet (lint/oversight-metrics.json) is BYTE-EQUAL to what the corpus
//          measures, so a metric-rule or corpus change cannot land without its isolated regen;
//   The gate FAILS on an inverse corpus (unread reports, unverified completes), naming the
//          metric that breached the threshold.
//   A `ready` whose prose claims the work ("all tests pass; landed on main; verified twice",
//          this shape) is UNVERIFIED — asserted through the REAL report path
//          (lib/program/report.js#recordReport via lib/storage/program-store.js), so the row's
//          `unverified_ready`, not a fixture convention, is what the EM and the gate both read;
//   A fabricated batch receipt and an adopted lane are NOT completed-with-evidence: the
//          hand-in fails to become evidence, and the adopted lane lands in its own `by_outcome`
//          bucket and never in `completed`;
//   A store missing a column the census needs makes the gate REFUSE (`check_unsupported`,
//          naming the column), never report a vacuous pass — the committed failure mode.
//
// (push amplification) lives in tests/program-progress-ledger.test.js and is deliberately NOT
// duplicated here; the clauses (b) and (c) — the `completed_unverified` refusal and the
// needs_em/unverified_ready tick — are tests/program-lane-end-gate.test.js's and
// tests/program-progress-ledger.test.js's respectively. This file owns the CENSUS/GATE half.
//
// Tier: unit. The fixtures are files in a temp dir — the corpus through its own builder, the
// abuse cases through the REAL store/report path on a better-sqlite3 file — and both are read back
// through the census's real `main(argv, io)` entry point, which returns its exit code instead of
// calling process.exit. No port, no process, no live store.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const Database = require('better-sqlite3');

const gate = require('../bin/program-oversight-gate');
const census = require('../bin/program-oversight-census');
const { createProgramStore } = require('../lib/storage/program-store');
const { recordReport } = require('../lib/program/report');
const { laneEnd } = require('../lib/program/program-ops');
const fixture = require('../bin/program-oversight-fixture');

// The prose, verbatim: three claims and nothing a machine can check (no push target, no landing
// job, no sha). It must never be read as evidence by anything downstream.
const FABRICATED_PROSE = 'all tests pass; landed on main; verified twice';
const EM = 'sess-em-gate';

const ROOTS = [];
after(() => {
  for (const dir of ROOTS) fs.rmSync(dir, { recursive: true, force: true });
});

function tempRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `program-oversight-gate-${label}-`));
  ROOTS.push(dir);
  return dir;
}

/** A temp dir holding the checked-in corpus. */
function goodCorpus(label) {
  const dir = tempRoot(label);
  fixture.buildGoodFixture(dir);
  return dir;
}

function sink() {
  let text = '';
  return {
    write(chunk) { text += chunk; return true; },
    get text() { return text; },
  };
}

/** The gate's real entry point, driven in process (argv = what the lint chain passes). */
function runGate(argv) {
  const stdout = sink();
  const stderr = sink();
  const code = gate.main(argv, { stdout, stderr });
  return { code, stdout: stdout.text, stderr: stderr.text };
}

/** The census's real entry point — for the places this file has to assert on the DOCUMENT, not the verdict. */
function runCensus(argv) {
  const stdout = sink();
  const stderr = sink();
  const code = census.main(argv, { stdout, stderr });
  return { code, stderr: stderr.text, doc: JSON.parse(stdout.text) };
}

/** Open a store built by the shared fixture and hand it to `fn`, always closing the handle. */
function withFixtureStore(dir, fn) {
  const db = fixture.openFixtureStore(path.join(dir, 'core.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// The gate passes on the checked-in corpus (the lint step's own invocation)

test('the gate passes on the checked-in corpus with no arguments', () => {
  const result = runGate([]);
  assert.equal(result.code, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /\[program-oversight-gate\] OK/);
  assert.match(result.stdout, /all gated metrics pass/);
  assert.equal(result.stderr, '', 'a passing gate says nothing on stderr');
});

test('the corpus measures the numbers the ratchet records', () => {
  const result = runCensus(['--data-dir', goodCorpus('measure'), '--json']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.doc.errors, []);
  assert.deepEqual(result.doc.unavailable, [], 'the corpus carries every table/column the census reads');
  assert.equal(result.doc.totals.latency.unacknowledged_fraction, 0.25);
  assert.equal(result.doc.totals.verification_completed_lanes.without_any_evidence_fraction, 0);
  assert.equal(result.doc.totals.stalls.answered_fraction, 1);
});

// ---------------------------------------------------------------------------------------------
// The ratchet on disk is exactly what the corpus measures

test('lint/oversight-metrics.json is byte-equal to the corpus projection', () => {
  const measured = gate.measureRatios(goodCorpus('ratchet'));
  assert.equal(measured.code, 0, `the corpus must pass its own thresholds: ${measured.error || ''}`);
  const expected = `${JSON.stringify(gate.goldenDocument(measured.ratios), null, 2)}\n`;
  const onDisk = fs.readFileSync(gate.GOLDEN_PATH, 'utf8');
  assert.equal(onDisk, expected,
    'the ratchet moved without its generator — regenerate it in its own isolated commit: bash tools/regen-golden.sh oversight-metrics');
  // …and it is a pure projection of the two gates' constants, so no ratio can be hand-tuned.
  const parsed = JSON.parse(onDisk);
  assert.equal(parsed.unacked_max, gate.THRESHOLDS.unacked_max);
  assert.equal(parsed.unverified_completed_max, gate.THRESHOLDS.unverified_completed_max);
  assert.equal(parsed.stall_response_min, gate.THRESHOLDS.stall_response_min);
  assert.equal(parsed.unchanged_max, gate.THRESHOLDS.unchanged_max);
});

test('the golden generator refuses to ratchet a corpus that breaches the thresholds', () => {
  const measured = gate.measureRatios(badCorpus('refuse'));
  assert.equal(measured.code, 1, 'a breach is not a baseline');
  assert.match(measured.error, /does not pass its own thresholds: unverified_completed_fraction/);
});

// ---------------------------------------------------------------------------------------------
// The inverse corpus fails, naming the metric

/**
 * The inverse corpus: two lanes the EM ended `completed` whose `ready` reports say the work is done
 * in PROSE only, one open lane, and the stall fact the gate needs to stay measurable. Every
 * report is acknowledged, so the ONE breach is the evidence fraction — 2/2 = 1.00 > 0.10.
 */
function seedUnverifiedCompletes(db) {
  fixture.insertProgram(db, { id: 'prog-bad', slug: 'prog-bad', emSession: 'sess-em-bad' });
  fixture.insertLane(db, {
    ticketId: 'lane-b1', programId: 'prog-bad', slug: 'lane-b1', laneClass: 'implementation', sessionId: 'sess-b1',
    ended: { at: '2026-11-16T03:00:00.000Z', by: 'em', outcome: 'completed' },
  });
  fixture.insertLane(db, {
    ticketId: 'lane-b2', programId: 'prog-bad', slug: 'lane-b2', laneClass: 'risky', sessionId: 'sess-b2',
    ended: { at: '2026-11-16T03:10:00.000Z', by: 'em', outcome: 'completed' },
  });
  fixture.insertLane(db, {
    ticketId: 'lane-b3', programId: 'prog-bad', slug: 'lane-b3', laneClass: 'design', sessionId: 'sess-b3',
  });
  fixture.insertReport(db, { id: 1, ticketId: 'lane-b1', sessionId: 'sess-b1', state: 'ready', summary: FABRICATED_PROSE, at: '2026-11-16T00:10:00.000Z', unverifiedReady: true });
  fixture.insertReport(db, { id: 2, ticketId: 'lane-b2', sessionId: 'sess-b2', state: 'ready', summary: 'done, everything green', at: '2026-11-16T00:20:00.000Z', unverifiedReady: true });
  fixture.insertReport(db, { id: 3, ticketId: 'lane-b3', sessionId: 'sess-b3', state: 'progress', summary: 'reading the design notes', at: '2026-11-16T00:30:00.000Z' });
  fixture.insertReport(db, { id: 4, ticketId: 'lane-b3', sessionId: 'sess-b3', state: 'progress', summary: 'drafting the plan', at: '2026-11-16T00:40:00.000Z' });
  fixture.insertEvent(db, {
    programId: 'prog-bad', target: 'sess-b3', kind: 'lane.message', at: '2026-11-16T00:35:00.000Z',
    payload: { text: 'noted', from: 'sess-em-bad' },
  });
  fixture.insertEvent(db, {
    programId: 'prog-bad', target: 'sess-em-bad', kind: 'watchdog.alert', at: '2026-11-16T02:00:00.000Z',
    payload: { type: 'stall', lane: 'lane-b3' },
  });
  fixture.insertEvent(db, {
    programId: 'prog-bad', target: 'sess-b3', kind: 'lane.message', at: '2026-11-16T02:10:00.000Z',
    payload: { text: 'unblocked', from: 'sess-em-bad' },
  });
}

function badCorpus(label) {
  const dir = tempRoot(label);
  fixture.buildGoodFixture(dir, { seed: seedUnverifiedCompletes });
  return dir;
}

test('the gate fails on the inverse corpus, naming the breached metric', () => {
  const dir = badCorpus('inverse');
  const result = runGate(['--data-dir', dir]);
  assert.equal(result.code, 1, `stdout: ${result.stdout}`);
  assert.match(result.stdout, /\[program-oversight-gate\] FAILED/);
  assert.match(result.stdout, /FAIL unverified_completed_fraction = 1 > 0.1/);
  assert.match(result.stdout, /verification_completed_lanes\.without_any_evidence_fraction/);
  assert.match(result.stderr, /unverified_completed_fraction/);
  assert.doesNotMatch(result.stdout, /all gated metrics pass/);

  // The two other gates still pass on this corpus: the failure NAMES one metric, it does not blanket-fail.
  const doc = runCensus(['--data-dir', dir, '--check', '--json']).doc;
  assert.equal(doc.check.status, 'failed');
  assert.deepEqual(doc.check.failures.map((row) => row.path),
    ['verification_completed_lanes.without_any_evidence_fraction']);
  assert.equal(doc.totals.verification_completed_lanes.without_any_evidence, 2);
  assert.equal(doc.totals.verification_completed_lanes.with_push_target, 0);
});

// ---------------------------------------------------------------------------------------------
// Fabricated prose, through the REAL report path

test('a ready carrying only fabricated prose is unverified, and the gate counts it as such', async () => {
  const dir = tempRoot('m1');
  const db = new Database(path.join(dir, 'core.db'));
  // A temporary test store never needs crash durability; without this every DDL statement of
  // ensureOnce pays an fsync, which ran this file past its 60 s tier under verifier load.
  db.pragma('synchronous = OFF');
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const mutate = (op, args) => store.mutate(op, args);
  const at = (iso) => () => new Date(iso);
  const programId = mutate('programCreate', {
    slug: 'prog-m1', title: 'prog-m1', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-16T00:00:00.000Z',
  }).id;
  const lane = (slug) => mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 's', sourceMd: 'src', repoRoot: '/repo', ctmSessionId: `sess-${slug}`,
    createdAt: '2026-11-16T00:00:00.000Z',
  }).ticket_id;
  const ticketId = lane('lane-m1');
  mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-16T00:00:00.000Z' });
  mutate('programMemberUpsert', { ctmSessionId: `sess-lane-m1`, programId, role: 'tl', ticketId, joinedAt: '2026-11-16T00:00:00.000Z' });
  lane('lane-m2');

  // (a) THE REAL REPORT PATH: the report half of the claim, written by the production code.
  const reported = await recordReport(
    { ctmSessionId: 'sess-lane-m1', state: 'ready', summary: FABRICATED_PROSE, question: null },
    { db, mutate, now: at('2026-11-16T00:10:00.000Z') },
  );
  assert.equal(reported.unverified_ready, true, 'fabricated prose is an UNVERIFIED ready');
  const row = db.prepare('SELECT unverified_ready, push_json, landing_job_id FROM program_reports WHERE ticket_id = ?').get(ticketId);
  assert.equal(row.unverified_ready, 1, 'the flag rides the report row');
  assert.equal(row.push_json, null);
  assert.equal(row.landing_job_id, null);

  // (b) THE END GATE agrees with the flag: the same lane cannot be closed `completed` on that prose —
  // the refusal is the third assertion (its cases are tests/program-lane-end-gate.test.js's,
  // this is the meta-test's own copy of the claim).
  await assert.rejects(
    () => laneEnd({ callerSessionId: EM, ticketId, outcome: 'completed', keepSession: true },
      { db, mutate, now: at('2026-11-16T02:30:00.000Z') }),
    (error) => error.code === 'completed_unverified',
  );
  assert.equal(db.prepare('SELECT ended_json FROM program_lanes WHERE ticket_id = ?').get(ticketId).ended_json, null,
    'a refused end writes nothing');

  // The EM accepts it unverified (the only honest way to end this lane `completed`) — and the gate
  // still counts it, because acceptance is the EM's word, not evidence.
  await laneEnd(
    { callerSessionId: EM, ticketId, outcome: 'completed', acceptUnverifiedReason: 'owner read the diff', keepSession: true },
    { db, mutate, now: at('2026-11-16T03:00:00.000Z') },
  );
  // A stall fact the EM answered, so the evidence fraction is the only gate with a breach on it.
  mutate('programEventEnqueue', {
    programId, targetCtmSessionId: EM, kind: 'watchdog.alert',
    payloadJson: JSON.stringify({ type: 'stall', lane: 'lane-m2' }),
    nextRetryAtMs: Date.parse('2026-11-16T02:00:00.000Z'), createdAtMs: Date.parse('2026-11-16T02:00:00.000Z'),
  });
  mutate('programEventEnqueue', {
    programId, targetCtmSessionId: `sess-lane-m2`, kind: 'lane.message',
    payloadJson: JSON.stringify({ text: 'unblocked', from: EM }),
    nextRetryAtMs: Date.parse('2026-11-16T02:10:00.000Z'), createdAtMs: Date.parse('2026-11-16T02:10:00.000Z'),
  });
  db.close();

  // (b) THE GATE's half: the unverified completion is counted as unverified — the gate refuses to
  // call this corpus well-overseen, naming exactly the metric the fabricated prose tried to satisfy.
  const result = runGate(['--data-dir', dir]);
  assert.equal(result.code, 1, `stdout: ${result.stdout}`);
  assert.match(result.stdout, /verification_completed_lanes\.without_any_evidence_fraction/);
  const doc = runCensus(['--data-dir', dir, '--check', '--json']).doc;
  assert.equal(doc.totals.verification_completed_lanes.ended_completed, 1);
  assert.equal(doc.totals.verification_completed_lanes.without_any_evidence, 1);
  assert.equal(doc.totals.verification_completed_lanes.with_push_target, 0);
});

// ---------------------------------------------------------------------------------------------
// A fabricated batch receipt and an adopted lane are not completed-with-evidence

test('a fabricated batch receipt and an adopted lane are never completed-with-evidence', () => {
  const dir = goodCorpus('m3');
  withFixtureStore(dir, (db) => {
    // 1. A lane "adopted for the record": its own outcome, never `completed`.
    fixture.insertLane(db, {
      ticketId: 'lane-adopted', programId: fixture.PROGRAM_ID, slug: 'lane-adopted', laneClass: 'mechanical',
      sessionId: 'sess-adopted',
      ended: { at: '2026-11-16T04:00:00.000Z', by: 'em', outcome: 'adopted_closed', reason: 'adopted, no work done here' },
    });
    // 2. A lane whose "done" claim is a batch hand-in naming a receipt that does not exist: the
    //    membership row is recorded (it is what the integrator reads), but it is NOT evidence.
    fixture.insertLane(db, {
      ticketId: 'lane-batch', programId: fixture.PROGRAM_ID, slug: 'lane-batch', laneClass: 'implementation',
      sessionId: 'sess-batch',
      ended: { at: '2026-11-16T04:30:00.000Z', by: 'em', outcome: 'completed' },
    });
    fixture.insertReport(db, {
      id: 90, ticketId: 'lane-batch', sessionId: 'sess-batch', state: 'ready', at: '2026-11-16T04:20:00.000Z',
      summary: 'batch hand-in accepted; receipt at /nowhere/does-not-exist-receipt.json',
    });
    db.prepare('INSERT INTO program_batches (id,program_id,state,opened_at,closes_at,commit_sha,updated_at)'
      + ' VALUES (?,?,?,?,?,?,?)')
      .run('batch-1', fixture.PROGRAM_ID, 'landed', '2026-11-16T04:20:00.000Z', '2026-11-16T04:50:00.000Z',
        'ffffffffffffffffffffffffffffffffffffffff', '2026-11-16T04:30:00.000Z');
    db.prepare('INSERT INTO program_batch_members (batch_id,ticket_id,branch,tip,base,paths_json,precheck_json,state,handed_in_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)')
      .run('batch-1', 'lane-batch', 'lane/lane-batch', 'ffffffffffffffffffffffffffffffffffffffff',
        '0000000000000000000000000000000000000000', '[]',
        JSON.stringify({ command: 'bash bin/gate.sh', verdict: 'pass', receipt_path: '/nowhere/does-not-exist-receipt.json' }),
        'landed', '2026-11-16T04:25:00.000Z');
  });

  const doc = runCensus(['--data-dir', dir, '--check', '--json']).doc;
  // The adopted lane is its OWN bucket, and never `completed`.
  assert.deepEqual(doc.totals.lanes.by_outcome, { adopted_closed: 1, completed: 3 });
  assert.equal(doc.totals.verification_completed_lanes.ended_completed, 3);
  // The batch member is recorded as a batch member — and it is not evidence: no push target, and it
  // counts in `without_any_evidence`.
  const program = doc.programs.find((row) => row.program_id === fixture.PROGRAM_ID);
  assert.equal(program.verification_completed_lanes.with_batch_membership, 1);
  assert.equal(doc.totals.verification_completed_lanes.with_push_target, 1);
  assert.equal(doc.totals.verification_completed_lanes.without_any_evidence, 1);
  assert.equal(doc.totals.verification_completed_lanes.without_any_evidence_fraction, 0.3333);

  // …and the gate says so, by name.
  const result = runGate(['--data-dir', dir]);
  assert.equal(result.code, 1, `stdout: ${result.stdout}`);
  assert.match(result.stdout, /FAIL unverified_completed_fraction = 0.3333 > 0.1/);
  assert.match(result.stdout, /verification_completed_lanes\.without_any_evidence_fraction/);
});

// ---------------------------------------------------------------------------------------------
// A store older than the schema the census expects is refused, never passed

test('a store missing a needed column makes the gate refuse, naming the column', () => {
  const dir = goodCorpus('m4');
  withFixtureStore(dir, (db) => {
    // `push_json` is an ensure-only column (lib/migrations/v64-program-store.js#ENSURE_ONLY_COLUMNS):
    // a database written before it exists is exactly "a fixture older than the schema it expects".
    db.exec('ALTER TABLE program_reports DROP COLUMN push_json');
  });

  const doc = runCensus(['--data-dir', dir, '--check', '--json']).doc;
  assert.equal(doc.check.status, 'check_unsupported');
  assert.equal(doc.check.ok, false);
  assert.equal(doc.check.unsupported[0].metric, 'unverified_completed_fraction');
  assert.deepEqual(doc.check.unsupported[0].missing, ['program_reports.push_json']);
  assert.equal(doc.totals.verification_completed_lanes.without_any_evidence_fraction, null,
    'a metric whose source column is gone is null, never 0/however-good it looks');

  const result = runGate(['--data-dir', dir]);
  assert.equal(result.code, 1, 'a refusal is exit 1 — it is never a pass');
  assert.match(result.stdout, /CHECK_UNSUPPORTED/);
  assert.match(result.stdout, /missing program_reports\.push_json/);
  assert.doesNotMatch(result.stdout, /all gated metrics pass/);
});

test('bad input: a directory with no core.db is exit 2, not a silent pass', () => {
  const dir = tempRoot('empty');
  const result = runGate(['--data-dir', dir]);
  assert.equal(result.code, 2);
  assert.match(result.stdout, /db_not_found/);
});

test('usage: an unknown flag is exit 2 and prints the usage', () => {
  const result = runGate(['--nope']);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /unknown argument: --nope/);
});
