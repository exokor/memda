'use strict';

// THE CHECKED-IN PROGRAM FIXTURE the oversight gate measures.
//
// WHY A BUILDER AND NOT A .db FILE. The census wires its `--check` into the lint chain "as a
// read-only step over a fixture database checked into the test tree — never the live store, which is
// why the thresholds are expressed as ratios and the corpus is versioned". A binary `.db` blob is not
// reviewable, not mergeable and not reproducible, so the corpus is this script: it writes a fresh
// `core.db` into a CALLER-SUPPLIED temp directory on every run.
//
// THE SCHEMA IS THE REPO'S OWN. The tables come from the real migration modules
// (lib/migrations/v64-program-store.js#ensureProgramStoreSchema and its two program siblings) rather
// than a hand-copied DDL subset — so the fixture cannot silently drift from the store the census is
// pointed at in production, and `--write-golden` (bin/program-oversight-gate.js) measures the same
// tables the gate checks.
//
// THE CORPUS: one program where the EM oversees its lanes well, which is what makes today's three
// Gates pass on it (bin/program-oversight-gate.js asserts exactly that):
//
//   prog-good · 3 lanes
//     lane-g1  implementation, ended BY THE EM, completed — its `ready` carries a push target
//     lane-g2  risky,          ended BY THE EM, completed — its `ready` carries a landing job id
//     lane-g3  design,         still open            — two progress reports, the last one UNACKED
//   reports : g1@00:10 (push), g2@00:20 (job), g3@00:30, g3@00:40         → 4 reports
//   EM acts : g1@00:15, g2@00:25, g3@00:35 (correction), g3@00:36 (its ack), g2@02:10
//   events  : one watchdog.alert naming lane-g2, one program.ledger tick row
//
//   HAND-COMPUTED (the numbers the check pins; see the census's own `note` fields for the rules):
//     * acknowledged BEFORE the lane's next report: g1@00:10→00:15, g2@00:20→00:25,
//       g3@00:30→00:35 (00:35 ≤ 00:40), and g3@00:40 has NO later EM act on g3 → unacknowledged.
//       1/4 = 0.25 ≤ 0.60 unacked_max   PASS
//     * completed lanes 2 (g1 push sha, g2 landing job id) → without any evidence 0/2 = 0.00
//       ≤ 0.10 unverified_completed_max PASS
//     * stall facts tied to a lane 1 (lane-g2), answered 02:10 - 02:00 = 10 min ≤ 30 min → 1/1 = 1.00
//       ≥ 0.60 stall_response_min       PASS
//
// The two deliberate absences above are the point, not sloppiness: g3's last report is the
// unacknowledged one (so the fraction is a real measurement, not a vacuous 0), and both completed
// lanes carry machine-checkable evidence (the "evidence coverage" shape).
//
// NO WRITE OUTSIDE THE CALLER'S TEMP DIR, no network, no `~/.memda` read: `buildGoodFixture` takes the
// directory, and `bin/program-oversight-gate.js` hands it one it made under `os.tmpdir()`.

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const { ensureProgramStoreSchema } = require('../lib/migrations/v64-program-store');
const { ensureProgramPeerSchema } = require('../lib/migrations/v66-program-peer');
const { ensureProgramQuestionsSchema } = require('../lib/migrations/v68-program-questions');

// Every timestamp in the corpus is a literal, fixed instant: a fixture whose numbers move with the
// wall clock could not be a ratchet baseline.
const T0 = '2026-11-16T00:00:00.000Z';
const EM_SESSION = 'sess-em-good';
const PROGRAM_ID = 'prog-good';
const PUSH_TARGET = {
  remote_url: 'git@example.invalid:repo.git',
  ref: 'refs/heads/lane-g1',
  sha: '0123456789abcdef0123456789abcdef01234567',
};

/** `<dir>/core.db` under a fresh `node:sqlite` handle, carrying the real program schema. */
function openFixtureStore(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  const getDb = () => db;
  // v64 first: the two sibling ensures create/alter against its tables (v68 refuses to run before
  // them). All three are idempotent ensures — no boot, no ladder step, no row written.
  ensureProgramStoreSchema({ getDb });
  ensureProgramPeerSchema({ getDb });
  ensureProgramQuestionsSchema({ getDb });
  return db;
}

function insertProgram(db, program) {
  db.prepare('INSERT INTO programs (id,slug,title,em_ctm_session_id,charter_json,charter_version,state,'
    + 'created_at,updated_at,ended_at) VALUES (?,?,?,?,?,?,?,?,?,NULL)')
    .run(program.id, program.slug, program.title || program.slug, program.emSession, '{"goal_md":"go"}', 1,
      program.state || 'active', program.createdAt || T0, program.createdAt || T0);
  db.prepare('INSERT INTO program_members (ctm_session_id,program_id,role,ticket_id,rulings_seen_version,joined_at)'
    + ' VALUES (?,?,\'em\',NULL,0,?)').run(program.emSession, program.id, program.createdAt || T0);
}

/**
 * One lane row, plus the lane's `tl` membership row — the parent lookup every real report path uses
 * (lib/program/report.js resolves the lane from the caller's session through program_members).
 */
function insertLane(db, lane) {
  const at = lane.createdAt || T0;
  db.prepare('INSERT INTO program_lanes (ticket_id,program_id,slug,title,lane_class,why_session,scope_md,'
    + 'source_md,repo_root,ctm_session_id,machine_id,harness,model_choice_json,placement_json,waiting_on_json,'
    + 'stall_count,delivery_error,ended_json,created_at,updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL,NULL,?,NULL,?,?,?)')
    .run(lane.ticketId, lane.programId, lane.slug, lane.title || lane.slug, lane.laneClass, 'multi_wp',
      'scope', 'source', '/repo', lane.sessionId || null, 'claude-code',
      JSON.stringify({ model: 'fixture-model', tier: lane.tier || 'default', source: 'pick' }),
      lane.stallCount || 0, lane.ended ? JSON.stringify(lane.ended) : null, at, at);
  if (lane.sessionId) {
    db.prepare('INSERT INTO program_members (ctm_session_id,program_id,role,ticket_id,rulings_seen_version,joined_at)'
      + ' VALUES (?,?,\'tl\',?,0,?)').run(lane.sessionId, lane.programId, lane.ticketId, at);
  }
}

function insertReport(db, report) {
  db.prepare('INSERT INTO program_reports (id,ticket_id,ctm_session_id,state,summary,question,waiting_on_json,'
    + 'landing_job_id,push_json,at,unverified_ready,criteria_json,criteria_ack) '
    + 'VALUES (?,?,?,?,?,NULL,NULL,?,?,?,?,NULL,NULL)')
    .run(report.id, report.ticketId, report.sessionId, report.state, report.summary,
      report.landingJobId || null, report.push ? JSON.stringify(report.push) : null, report.at,
      report.unverifiedReady ? 1 : 0);
}

function insertEvent(db, event) {
  db.prepare('INSERT INTO program_events (program_id,target_ctm_session_id,kind,payload_json,state,attempt_count,'
    + 'next_retry_at_ms,lease_owner,lease_expires_at_ms,last_error,created_at_ms,delivered_at_ms) '
    + 'VALUES (?,?,?,?,?,0,?,NULL,NULL,NULL,?,?)')
    .run(event.programId, event.target, event.kind, JSON.stringify(event.payload), event.state || 'delivered',
      Date.parse(event.at), Date.parse(event.at), event.state === 'pending' ? null : Date.parse(event.at));
}

/** The corpus described in the file header — the store `--check` PASSES on. */
function seedGoodOversight(db) {
  insertProgram(db, { id: PROGRAM_ID, slug: PROGRAM_ID, emSession: EM_SESSION });
  insertLane(db, {
    ticketId: 'lane-g1', programId: PROGRAM_ID, slug: 'lane-g1', laneClass: 'implementation', sessionId: 'sess-g1',
    ended: { at: '2026-11-16T03:00:00.000Z', by: 'em', outcome: 'completed' },
  });
  insertLane(db, {
    ticketId: 'lane-g2', programId: PROGRAM_ID, slug: 'lane-g2', laneClass: 'risky', sessionId: 'sess-g2',
    ended: { at: '2026-11-16T03:30:00.000Z', by: 'em', outcome: 'completed' },
  });
  insertLane(db, {
    ticketId: 'lane-g3', programId: PROGRAM_ID, slug: 'lane-g3', laneClass: 'design', sessionId: 'sess-g3',
  });

  insertReport(db, {
    id: 1, ticketId: 'lane-g1', sessionId: 'sess-g1', state: 'ready', at: '2026-11-16T00:10:00.000Z',
    summary: 'pushed; tests green', push: PUSH_TARGET,
  });
  insertReport(db, {
    id: 2, ticketId: 'lane-g2', sessionId: 'sess-g2', state: 'ready', at: '2026-11-16T00:20:00.000Z',
    summary: 'landing job queued', landingJobId: 'job-good-2',
  });
  insertReport(db, {
    id: 3, ticketId: 'lane-g3', sessionId: 'sess-g3', state: 'progress', at: '2026-11-16T00:30:00.000Z',
    summary: 'reading the design notes',
  });
  insertReport(db, {
    id: 4, ticketId: 'lane-g3', sessionId: 'sess-g3', state: 'progress', at: '2026-11-16T00:40:00.000Z',
    summary: 'drafting the plan',
  });

  // The EM's own acts on its lanes — a lane.message to the lane session, or a lane end with by='em'
  // (which the lane rows above already carry). These are the four acknowledgements plus the stall
  // answer the census counts (see the header's hand-computed block).
  insertEvent(db, {
    programId: PROGRAM_ID, target: 'sess-em-good', kind: 'lane.message', at: '2026-11-16T00:12:00.000Z',
    payload: { text: 'handing in g1 next', from: 'sess-g1' },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: 'sess-g1', kind: 'lane.message', at: '2026-11-16T00:15:00.000Z',
    payload: { text: 'ack: push target seen', from: EM_SESSION },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: 'sess-g2', kind: 'lane.message', at: '2026-11-16T00:25:00.000Z',
    payload: { text: 'ack: landing job noted', from: EM_SESSION },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: 'sess-g3', kind: 'lane.message', at: '2026-11-16T00:35:00.000Z',
    payload: { text: "don't push -- the schema is wrong", notice: 'correction', from: EM_SESSION },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: 'sess-g3', kind: 'lane.message', at: '2026-11-16T00:36:00.000Z',
    payload: { text: 'correction acked', notice: 'lane_message.ack', from: 'sess-g3' },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: EM_SESSION, kind: 'watchdog.alert', at: '2026-11-16T02:00:00.000Z',
    payload: { type: 'stall', lane: 'lane-g2' },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: 'sess-g2', kind: 'lane.message', at: '2026-11-16T02:10:00.000Z',
    payload: { text: 'unblocked: the answer to the stall', from: EM_SESSION },
  });
  insertEvent(db, {
    programId: PROGRAM_ID, target: EM_SESSION, kind: 'program.ledger', at: '2026-11-16T03:05:00.000Z',
    payload: { tick: 1, needs_em: [], reason: 'progress-ledger' },
  });
}

/**
 * Build the corpus into `dir` as `<dir>/core.db` and hand back the path. The caller owns the directory
 * (the gate makes one under `os.tmpdir()`; the test makes one under its own temp root).
 */
function buildGoodFixture(dir, { seed = seedGoodOversight } = {}) {
  const dbPath = path.join(dir, 'core.db');
  const db = openFixtureStore(dbPath);
  try {
    seed(db);
  } finally {
    db.close();
  }
  return dbPath;
}

module.exports = {
  EM_SESSION,
  PROGRAM_ID,
  PUSH_TARGET,
  T0,
  buildGoodFixture,
  insertEvent,
  insertLane,
  insertProgram,
  insertReport,
  openFixtureStore,
  seedGoodOversight,
};
