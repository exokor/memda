'use strict';

// @test-inputs: ../bin/program-oversight-census.js

// The acceptance test for the shipped census CLI. Its rows reproduce from the fixture built below.
//
// The CLI is exercised IN PROCESS through its real entry point, `main(argv, io)`, with in-memory
// sinks for stdout/stderr — the same shape tests/wake-census.test.js uses: `main` returns its exit
// code instead of calling process.exit, so both the printed text and the code are asserted directly.
//
// Fixtures are built HERE, in a temp dir, from the real program DDL (lib/migrations/v64-program-store
// .js + v68-program-questions.js shape), creating only the tables/columns the census reads, and with
// two deliberate removals in one of them so the drift cases can exercise a drifted corpus.
//
// The fixture numbers are hand-computed below and are the point of the test: a rule change moves a
// number and names itself rather than passing silently.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');

const census = require('../bin/program-oversight-census');

const CENSUS_PATH = require.resolve('../bin/program-oversight-census');
const CENSUS_SRC = fs.readFileSync(CENSUS_PATH, 'utf8');

// ---------------------------------------------------------------------------------------------
// fixture DDL — a subset of the real program store (v64-program-store.js), by hand, so a fixture
// never needs a whole CTM boot. `push_json` and `program_rulings` are toggles: the drift cases need a
// store that predates them.

const PROGRAMS_DDL = `
  CREATE TABLE programs (
    id                TEXT PRIMARY KEY,
    slug              TEXT NOT NULL UNIQUE,
    title             TEXT NOT NULL,
    em_ctm_session_id TEXT NOT NULL,
    charter_json      TEXT NOT NULL,
    charter_version   INTEGER NOT NULL DEFAULT 1,
    state             TEXT NOT NULL CHECK (state IN ('active','paused','ended')),
    created_at        TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT
  );`;

const LANES_DDL = `
  CREATE TABLE program_lanes (
    ticket_id         TEXT PRIMARY KEY,
    program_id        TEXT NOT NULL REFERENCES programs(id),
    slug              TEXT NOT NULL,
    title             TEXT NOT NULL,
    lane_class        TEXT NOT NULL CHECK (lane_class IN ('design','risky','owner_facing','implementation','fanout','mechanical')),
    why_session       TEXT NOT NULL CHECK (why_session IN ('owner_conversation','multi_wp','repo_home')),
    scope_md          TEXT NOT NULL,
    source_md         TEXT NOT NULL,
    repo_root         TEXT NOT NULL,
    ctm_session_id    TEXT,
    machine_id        TEXT,
    harness           TEXT CHECK (harness IN ('claude-code','codex-cli')),
    model_choice_json TEXT NOT NULL,
    placement_json    TEXT,
    waiting_on_json   TEXT,
    stall_count       INTEGER NOT NULL DEFAULT 0,
    delivery_error    TEXT,
    ended_json        TEXT,
    created_at        TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE (program_id, slug)
  );`;

const REPORTS_DDL = (withPushJson) => `
  CREATE TABLE program_reports (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ticket_id TEXT NOT NULL REFERENCES program_lanes(ticket_id),
    ctm_session_id TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('progress','waiting','ready','blocked','failed','dropped')),
    summary TEXT NOT NULL, question TEXT, waiting_on_json TEXT, landing_job_id TEXT,
    ${withPushJson ? 'push_json TEXT,' : ''}
    decision_json TEXT,
    at TEXT NOT NULL
  );`;

const EVENTS_DDL = `
  CREATE TABLE program_events (
    id                 INTEGER PRIMARY KEY AUTOINCREMENT,
    program_id         TEXT NOT NULL,
    target_ctm_session_id TEXT NOT NULL,
    kind               TEXT NOT NULL,
    payload_json       TEXT NOT NULL,
    state              TEXT NOT NULL CHECK (state IN ('pending','delivered','target_gone')),
    attempt_count      INTEGER NOT NULL DEFAULT 0,
    next_retry_at_ms   INTEGER NOT NULL,
    lease_owner        TEXT, lease_expires_at_ms INTEGER,
    last_error         TEXT,
    created_at_ms      INTEGER NOT NULL, delivered_at_ms INTEGER
  );`;

const MEMBERS_DDL = `
  CREATE TABLE program_members (
    ctm_session_id TEXT PRIMARY KEY,
    program_id     TEXT NOT NULL REFERENCES programs(id),
    role           TEXT NOT NULL CHECK (role IN ('em','tl')),
    ticket_id      TEXT,
    rulings_seen_version INTEGER NOT NULL DEFAULT 0,
    joined_at      TEXT NOT NULL
  );`;

const RULINGS_DDL = `
  CREATE TABLE program_rulings (
    id            TEXT PRIMARY KEY,
    scope         TEXT NOT NULL,
    version       INTEGER NOT NULL,
    text_verbatim TEXT NOT NULL,
    said_at       TEXT NOT NULL, said_in_session TEXT,
    revoked_at    TEXT
  );`;

const GRANTS_DDL = `
  CREATE TABLE program_grants (
    id                  TEXT PRIMARY KEY,
    program_id          TEXT NOT NULL REFERENCES programs(id),
    grantee_session_id  TEXT NOT NULL,
    requested_by        TEXT NOT NULL,
    action              TEXT NOT NULL CHECK (action IN ('git_push','npm_publish','restart_primary','other')),
    target_json         TEXT NOT NULL,
    quote               TEXT NOT NULL DEFAULT '',
    state               TEXT NOT NULL CHECK (state IN ('pending','active','consumed','expired','revoked','denied')),
    attestation_json    TEXT,
    expires_at          TEXT NOT NULL,
    max_uses            INTEGER NOT NULL DEFAULT 1,
    consumed_uses       INTEGER NOT NULL DEFAULT 0,
    result_json         TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
  );`;

const QUESTIONS_DDL = `
  CREATE TABLE program_questions (
    id              TEXT PRIMARY KEY,
    ticket_id       TEXT NOT NULL REFERENCES program_lanes(ticket_id),
    report_id       INTEGER REFERENCES program_reports(id),
    question        TEXT NOT NULL,
    default_choice  TEXT NOT NULL,
    blocking        INTEGER NOT NULL DEFAULT 0 CHECK (blocking IN (0,1)),
    blocking_reason TEXT,
    state           TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','answered','defaulted','escalated','withdrawn')),
    answer          TEXT,
    decided_by      TEXT,
    overrides_default INTEGER,
    asked_at TEXT NOT NULL, due_at TEXT NOT NULL, settled_at TEXT
  );`;

const BATCHES_DDL = `
  CREATE TABLE program_batches (
    id             TEXT PRIMARY KEY,
    program_id     TEXT NOT NULL REFERENCES programs(id),
    state          TEXT NOT NULL CHECK (state IN ('open','closed','integrating','gating','landing','landed','failed')),
    opened_at      TEXT NOT NULL,
    closes_at      TEXT NOT NULL,
    closed_reason  TEXT,
    base_sha       TEXT,
    commit_sha     TEXT,
    followup_sha   TEXT,
    landing_job_id TEXT,
    gate_run_id    TEXT,
    attempt        INTEGER NOT NULL DEFAULT 0,
    evidence_json  TEXT,
    updated_at     TEXT NOT NULL
  );`;

const BATCH_MEMBERS_DDL = `
  CREATE TABLE program_batch_members (
    batch_id      TEXT NOT NULL REFERENCES program_batches(id),
    ticket_id     TEXT NOT NULL REFERENCES program_lanes(ticket_id),
    branch        TEXT NOT NULL,
    tip           TEXT NOT NULL,
    base          TEXT NOT NULL,
    paths_json    TEXT NOT NULL,
    precheck_json TEXT NOT NULL,
    state         TEXT NOT NULL CHECK (state IN ('pending','merged','ejected','landed')),
    eject_reason  TEXT,
    handed_in_at  TEXT,
    PRIMARY KEY (batch_id, ticket_id)
  );`;

const INBOX_DDL = `
  CREATE TABLE program_inbox (
    delivery_id   TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,
    result_json   TEXT NOT NULL,
    applied_at_ms INTEGER NOT NULL
  );`;

function openFixtureDb(dbPath, { omitRulings = false, omitPushJson = false } = {}) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(PROGRAMS_DDL);
  db.exec(LANES_DDL);
  db.exec(REPORTS_DDL(!omitPushJson));
  db.exec(EVENTS_DDL);
  db.exec(MEMBERS_DDL);
  if (!omitRulings) db.exec(RULINGS_DDL);
  db.exec(GRANTS_DDL);
  db.exec(QUESTIONS_DDL);
  db.exec(BATCHES_DDL);
  db.exec(BATCH_MEMBERS_DDL);
  db.exec(INBOX_DDL);
  return db;
}

// ---------------------------------------------------------------------------------------------
// seeding helpers

function insertProgram(db, { id, emSession, createdAt = '2026-11-16T00:00:00.000Z' }) {
  db.prepare('INSERT INTO programs (id,slug,title,em_ctm_session_id,charter_json,charter_version,state,created_at,updated_at,ended_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,NULL)')
    .run(id, id, id, emSession, '{}', 1, 'active', createdAt, createdAt);
  db.prepare('INSERT INTO program_members (ctm_session_id,program_id,role,ticket_id,rulings_seen_version,joined_at)'
    + ' VALUES (?,?,\'em\',NULL,0,?)').run(emSession, id, createdAt);
}

function insertLane(db, lane) {
  db.prepare('INSERT INTO program_lanes (ticket_id,program_id,slug,title,lane_class,why_session,scope_md,source_md,repo_root,'
    + 'ctm_session_id,machine_id,harness,model_choice_json,placement_json,waiting_on_json,stall_count,delivery_error,ended_json,'
    + 'created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL,NULL,?,NULL,?,?,?)')
    .run(
      lane.ticketId, lane.programId, lane.slug, lane.title, lane.laneClass, 'multi_wp', 'scope', 'source', '/repo',
      lane.sessionId || null, 'claude-code', JSON.stringify({ model: 'm', tier: lane.tier || 'default', source: 'pick' }),
      lane.stallCount || 0,
      lane.ended ? JSON.stringify(lane.ended) : null,
      '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z',
    );
  if (lane.sessionId) {
    db.prepare('INSERT INTO program_members (ctm_session_id,program_id,role,ticket_id,rulings_seen_version,joined_at)'
      + ' VALUES (?,?,\'tl\',?,0,?)').run(lane.sessionId, lane.programId, lane.ticketId, '2026-11-16T00:00:00.000Z');
  }
}

function reportsHavePushJson(db) {
  return db.prepare('PRAGMA table_info(program_reports)').all().some((row) => row.name === 'push_json');
}

function insertReport(db, report) {
  if (reportsHavePushJson(db)) {
    db.prepare('INSERT INTO program_reports (id,ticket_id,ctm_session_id,state,summary,push_json,at) VALUES (?,?,?,?,?,?,?)')
      .run(report.id, report.ticketId, report.sessionId, report.state, report.summary,
        report.push ? JSON.stringify(report.push) : null, report.at);
  } else {
    db.prepare('INSERT INTO program_reports (id,ticket_id,ctm_session_id,state,summary,at) VALUES (?,?,?,?,?,?)')
      .run(report.id, report.ticketId, report.sessionId, report.state, report.summary, report.at);
  }
}

function insertEvent(db, { programId, target, kind, payload, at, state = 'delivered', lastError = null }) {
  db.prepare('INSERT INTO program_events (program_id,target_ctm_session_id,kind,payload_json,state,attempt_count,'
    + 'next_retry_at_ms,last_error,created_at_ms) VALUES (?,?,?,?,?,0,?,?,?)')
    .run(programId, target, kind, JSON.stringify(payload), state, Date.parse(at), lastError, Date.parse(at));
}

const SHA = '0123456789abcdef0123456789abcdef01234567';
const PUSH = { remote_url: 'git@example.invalid:repo.git', ref: 'refs/heads/lane', sha: SHA };

/**
 * FIXTURE A — over-threshold on all three gated metrics.
 *
 *   prog_a · 3 lanes (2 ended by TL, 1 open): lane-a1, lane-a2, lane-a3
 *   reports  : a1@00:10 (no evidence), a2@00:20 (push target), a3@00:40, a3@00:50, plus a2@00:30
 *   events   : one EM lane.message to sess-3 @00:45, one stall alert naming lane-a1 @03:00
 *
 *   hand-computed: reports 5 → acknowledged 1 (a3@00:40 → 00:45, before a3@00:50), unacknowledged 4
 *   → 0.80 > 0.60 FAIL. completed lanes 2 → a1 has no evidence, a2 has a push target → 1/2 = 0.50
 *   > 0.10 FAIL. stall facts tied to a lane 1 → none answered inside 30 min → 0 < 0.60 FAIL.
 *   Both EM ends are recorded with by='tl' on purpose: an EM end is itself an EM action, so a lane
 *   ended by the EM can never carry an unacknowledged report.
 */
function seedOverThreshold(db) {
  insertProgram(db, { id: 'prog_a', emSession: 'sess-em-a' });
  insertLane(db, {
    ticketId: 'lane_a1', programId: 'prog_a', slug: 'lane-a1', title: 'A1', laneClass: 'implementation', sessionId: 'sess-1',
    ended: { at: '2026-11-16T02:00:00.000Z', by: 'tl', outcome: 'completed' },
  });
  insertLane(db, {
    ticketId: 'lane_a2', programId: 'prog_a', slug: 'lane-a2', title: 'A2', laneClass: 'risky', sessionId: 'sess-2',
    ended: { at: '2026-11-16T02:10:00.000Z', by: 'tl', outcome: 'completed' },
  });
  insertLane(db, { ticketId: 'lane_a3', programId: 'prog_a', slug: 'lane-a3', title: 'A3', laneClass: 'design', sessionId: 'sess-3' });
  insertReport(db, { id: 1, ticketId: 'lane_a1', sessionId: 'sess-1', state: 'progress', summary: 'wiring the store', at: '2026-11-16T00:10:00.000Z' });
  insertReport(db, { id: 2, ticketId: 'lane_a2', sessionId: 'sess-2', state: 'progress', summary: 'still fixing the last layout case', at: '2026-11-16T00:20:00.000Z' });
  insertReport(db, { id: 3, ticketId: 'lane_a2', sessionId: 'sess-2', state: 'ready', summary: 'handing in, pushed', at: '2026-11-16T00:30:00.000Z', push: PUSH });
  insertReport(db, { id: 4, ticketId: 'lane_a3', sessionId: 'sess-3', state: 'progress', summary: 'reading the design notes', at: '2026-11-16T00:40:00.000Z' });
  insertReport(db, { id: 5, ticketId: 'lane_a3', sessionId: 'sess-3', state: 'waiting', summary: 'waiting on the owner', at: '2026-11-16T00:50:00.000Z' });
  insertEvent(db, { programId: 'prog_a', target: 'sess-3', kind: 'lane.message', payload: { text: 'go on' }, at: '2026-11-16T00:45:00.000Z' });
  insertEvent(db, { programId: 'prog_a', target: 'sess-em-a', kind: 'watchdog.alert', payload: { type: 'stall', lane: 'lane-a1' }, at: '2026-11-16T03:00:00.000Z' });
}

/**
 * FIXTURE B — under-threshold on all three gated metrics, so `--check` exits 0.
 *
 *   prog_b · 1 lane ended completed BY THE EM (so the end is an EM action), 4 reports, one push
 *   target, and one stall alert answered by an EM message 10 min later.
 *
 *   hand-computed: acknowledged 4/4 → 0.00 ≤ 0.60. completed 1, evidence 1 → 0.00 ≤ 0.10.
 *   stall facts 1, answered 1 → 1.00 ≥ 0.60.
 */
function seedUnderThreshold(db) {
  insertProgram(db, { id: 'prog_b', emSession: 'sess-em-b' });
  insertLane(db, {
    ticketId: 'lane_b1', programId: 'prog_b', slug: 'lane-b1', title: 'B1', laneClass: 'implementation', sessionId: 'sess-b1',
    ended: { at: '2026-11-16T03:00:00.000Z', by: 'em', outcome: 'completed' },
  });
  insertReport(db, { id: 1, ticketId: 'lane_b1', sessionId: 'sess-b1', state: 'ready', summary: 'done and pushed', at: '2026-11-16T00:10:00.000Z', push: PUSH });
  insertReport(db, { id: 2, ticketId: 'lane_b1', sessionId: 'sess-b1', state: 'progress', summary: 'tests green', at: '2026-11-16T00:20:00.000Z' });
  insertReport(db, { id: 3, ticketId: 'lane_b1', sessionId: 'sess-b1', state: 'progress', summary: 'cleaning up', at: '2026-11-16T00:30:00.000Z' });
  insertReport(db, { id: 4, ticketId: 'lane_b1', sessionId: 'sess-b1', state: 'progress', summary: 'nothing left to do', at: '2026-11-16T00:40:00.000Z' });
  for (const at of ['2026-11-16T00:15:00.000Z', '2026-11-16T00:25:00.000Z', '2026-11-16T00:35:00.000Z', '2026-11-16T00:45:00.000Z']) {
    insertEvent(db, { programId: 'prog_b', target: 'sess-b1', kind: 'lane.message', payload: { text: 'noted' }, at });
  }
  insertEvent(db, { programId: 'prog_b', target: 'sess-em-b', kind: 'watchdog.alert', payload: { type: 'stall', lane: 'lane-b1' }, at: '2026-11-16T01:00:00.000Z' });
  insertEvent(db, { programId: 'prog_b', target: 'sess-b1', kind: 'lane.message', payload: { text: 'unblocked' }, at: '2026-11-16T01:10:00.000Z' });
}

// ---------------------------------------------------------------------------------------------
// run helpers

function sink() {
  let text = '';
  return {
    write(chunk) { text += chunk; return true; },
    get text() { return text; },
  };
}

function run(argv) {
  const stdout = sink();
  const stderr = sink();
  const code = census.main(argv, { stdout, stderr });
  return {
    code,
    stdout: stdout.text,
    stderr: stderr.text,
    json() { return JSON.parse(stdout.text); },
  };
}

// ---------------------------------------------------------------------------------------------
// fixtures

let root = null;
const dirs = {};

function makeFixture(name, seed, ddlOptions = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'core.db');
  const db = openFixtureDb(dbPath, ddlOptions);
  try {
    seed(db);
  } finally {
    db.close();
  }
  dirs[name] = dir;
  return dir;
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'program-oversight-census-'));
  makeFixture('over', seedOverThreshold);
  makeFixture('under', seedUnderThreshold);
  makeFixture('drift', seedOverThreshold, { omitRulings: true, omitPushJson: true });
});

after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------------
// one JSON object on stdout, exit 0, totals.lanes.count equals the fixture's lane count

test('--data-dir <fixture> --pretty prints ONE JSON object, exit 0, lanes.count = the fixture lane count', () => {
  const result = run(['--data-dir', dirs.over, '--pretty']);
  assert.equal(result.code, 0, 'exit code');
  assert.equal(result.stderr, '', 'nothing on stderr for a plain run');

  // ONE document: JSON.parse over the whole of stdout succeeds (trailing bytes would throw).
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.data_dir, dirs.over);
  assert.equal(doc.db_path, path.join(dirs.over, 'core.db'));

  // The fixture's own lane count, hand-counted above: 3.
  assert.equal(doc.totals.lanes.count, 3);
  assert.equal(doc.totals.lanes.ended, 2);
  assert.equal(doc.totals.lanes.open, 1);
  assert.deepEqual(doc.totals.lanes.by_class, { implementation: 1, risky: 1, design: 1 });
  assert.deepEqual(doc.totals.lanes.by_end_actor, { tl: 2 });
  assert.deepEqual(doc.totals.lanes.by_outcome, { completed: 2 });

  // The three contract blocks are present and empty on a healthy store.
  assert.deepEqual(doc.errors, []);
  assert.deepEqual(doc.unavailable, []);
  assert.ok(Array.isArray(doc.unsupported) && doc.unsupported.length > 0, 'unsupported[] keeps its structural list');
  assert.ok(Object.keys(doc.sources).length > 0, 'sources names the table/column behind every metric group');

  // --pretty is the same document, indented.
  assert.match(result.stdout, /\n {2}"ok": true/);
  const compact = run(['--data-dir', dirs.over]);
  assert.equal(compact.code, 0);
  const { generated_at: prettyAt, ...prettyRest } = doc;
  const { generated_at: compactAt, ...compactRest } = JSON.parse(compact.stdout);
  assert.equal(typeof prettyAt, 'string');
  assert.equal(typeof compactAt, 'string');
  assert.deepEqual(compactRest, prettyRest, 'the only difference between --pretty and the default is indentation');
  assert.equal(compact.stdout.trim().split('\n').length, 1, 'compact output is one line');
});

test('the gated metrics are the hand-computed fixture values', () => {
  const { totals } = JSON.parse(run(['--data-dir', dirs.over]).stdout);
  assert.equal(totals.reports.count, 5);
  assert.equal(totals.latency.reports, 5);
  assert.equal(totals.latency.acknowledged_before_next_report, 1);
  assert.equal(totals.latency.unacknowledged_before_next_report, 4);
  assert.equal(totals.latency.unacknowledged_fraction, 0.8);
  assert.equal(totals.latency.never_acted_on_at_all, 4);
  assert.equal(totals.latency.seconds_to_next_action.median, 300);
  assert.equal(totals.verification_completed_lanes.ended_completed, 2);
  assert.equal(totals.verification_completed_lanes.without_any_evidence, 1);
  assert.equal(totals.verification_completed_lanes.without_any_evidence_fraction, 0.5);
  assert.equal(totals.stalls.stall_alerts_tied_to_lane, 1);
  assert.equal(totals.stalls.answered_by_em_within_30min, 0);
  assert.equal(totals.stalls.answered_fraction, 0);
});

test('a missing /core.db answers db_not_found on stdout and exits 2', () => {
  const result = run(['--data-dir', path.join(root, 'nope')]);
  assert.equal(result.code, 2);
  const doc = result.json();
  assert.equal(doc.ok, false);
  assert.equal(doc.error, 'db_not_found');
  assert.equal(doc.db_path, path.join(root, 'nope', 'core.db'));
});

test('--help prints usage and exits 0; an unknown flag exits 2 as a usage error', () => {
  const help = run(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /usage:/);
  assert.match(help.stdout, /--check/);

  const bad = run(['--data-dir', dirs.over, '--not-a-flag']);
  assert.equal(bad.code, 2);
  assert.equal(bad.json().error, 'usage');
});

test('a core.db that is not a database is a reported bad input, never a throw and never a clean pass', () => {
  const dir = path.join(root, 'not-a-db');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'core.db'), 'this is not a sqlite file');

  const result = run(['--data-dir', dir]);
  assert.equal(result.code, 2);
  const doc = result.json();
  assert.equal(doc.ok, false);
  assert.equal(doc.error, 'db_open_failed');
  assert.match(doc.errors[0].error, /file is not a database/);

  // A store that predates the program tables is different: it IS a database, so it is a drift, not a
  // bad input — exit 0, every table named, and --check still refuses rather than passing.
  const driftDir = path.join(root, 'no-program-tables');
  fs.mkdirSync(driftDir, { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const empty = new DatabaseSync(path.join(driftDir, 'core.db'));
  empty.exec('CREATE TABLE unrelated (a TEXT)');
  empty.close();
  const drifted = run(['--data-dir', driftDir]);
  assert.equal(drifted.code, 0);
  assert.equal(drifted.json().tables_present.program_lanes, false);
  assert.equal(drifted.json().unavailable.length, 11, 'every program table is named unavailable');
  const checked = run(['--data-dir', driftDir, '--check']);
  assert.equal(checked.code, 1);
  assert.match(checked.stdout, /check_unsupported/);
});

// ---------------------------------------------------------------------------------------------
// read-only is provable

test('no write statement exists in the file — every statement it can reach the store with is a read', () => {
  // A statement can only reach a node:sqlite handle two ways: as an argument to prepare, or through
  // exec/run. So: (1) neither entry point appears, and (2) every argument to every prepare is a read.
  assert.doesNotMatch(CENSUS_SRC, /\.exec\s*\(/, 'no exec() call');
  assert.doesNotMatch(CENSUS_SRC, /\.run\s*\(/, 'no run() call');
  assert.doesNotMatch(CENSUS_SRC, /journal_mode\s*=/i, 'no journal-mode change (which would need a write)');

  // The literal statements: sqlite_master + the read-only PRAGMAs the census size-up uses.
  const prepared = [...CENSUS_SRC.matchAll(/\.prepare\(\s*(['"`])([\s\S]*?)\1\s*\)/g)].map((m) => m[2].trim());
  assert.ok(prepared.length >= 2, `expected the literal reads to be found, saw ${prepared.length}`);
  for (const sql of prepared) {
    assert.match(sql, /^(SELECT|PRAGMA\s+(table_info|schema_version))\b/i, `unexpected statement: ${sql}`);
  }

  // The one prepare that takes a variable is `all(table, sql)`. Every call site must hand it a
  // literal SELECT (and every call site must be found, so a future variable-argument call fails).
  const dynamic = [...CENSUS_SRC.matchAll(/(?<![.\w])all\(\s*'[a-z_]+'\s*,\s*(['"`])([\s\S]*?)\1/g)].map((m) => m[2].trim());
  assert.ok(dynamic.length >= 8, `expected the per-table reads to be found, saw ${dynamic.length}`);
  for (const sql of dynamic) assert.match(sql, /^SELECT\b/i, `unexpected statement: ${sql}`);
  assert.equal([...CENSUS_SRC.matchAll(/(?<![.\w])all\(/g)].length, dynamic.length,
    'every all() call site passes a literal SELECT (a variable argument would hide a statement)');
});

test('a CREATE TABLE on the handle the census opens throws "attempt to write a readonly database"', () => {
  const dbPath = path.join(dirs.over, 'core.db');
  const db = census.openStore(dbPath);
  let thrown = null;
  try {
    db.exec('CREATE TABLE readonly_probe (a TEXT)');
  } catch (error) {
    thrown = error;
  } finally {
    db.close();
  }
  assert.ok(thrown, 'the write must throw');
  assert.match(String(thrown.message), /attempt to write a readonly database/);

  // And the probe table really is not there.
  const check = census.openStore(dbPath);
  try {
    const row = check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='readonly_probe'").get();
    assert.equal(row, undefined, 'the refused CREATE TABLE wrote nothing');
  } finally {
    check.close();
  }
});

// ---------------------------------------------------------------------------------------------
// a drifted fixture names what it blanks, answers null, exits 0, never throws

test('a fixture missing program_rulings and program_reports.push_json reports both in unavailable[] with the metrics they blank', () => {
  const result = run(['--data-dir', dirs.drift]);
  assert.equal(result.code, 0, 'a drifted store is not an error');
  const doc = JSON.parse(result.stdout);
  assert.equal(doc.ok, true);
  assert.deepEqual(doc.errors, [], 'no read threw');

  const byGroup = new Map(doc.unavailable.map((row) => [row.metric_group, row]));
  const rulings = byGroup.get('program_rulings');
  assert.ok(rulings, 'the missing program_rulings table is named');
  assert.ok(rulings.metrics.includes('totals.owner.rulings'), `metrics: ${JSON.stringify(rulings.metrics)}`);
  assert.match(rulings.why, /does not exist/);

  const pushJson = byGroup.get('program_reports.push_json');
  assert.ok(pushJson, 'the missing program_reports.push_json column is named');
  for (const metric of ['totals.reports.with_push_target', 'totals.reports.structured_evidence',
    'totals.verification_completed_lanes.without_any_evidence_fraction']) {
    assert.ok(pushJson.metrics.includes(metric), `${metric} is named as blanked (saw ${JSON.stringify(pushJson.metrics)})`);
  }
  assert.match(pushJson.why, /is absent/);

  // Answers null for them — never 0, which would read as an improvement.
  assert.equal(doc.totals.owner.rulings, null);
  assert.equal(doc.totals.owner.rulings_global, null);
  assert.equal(doc.totals.em_actions.rulings, null);
  assert.equal(doc.totals.reports.with_push_target, null);
  assert.equal(doc.totals.reports.structured_evidence, null);
  assert.equal(doc.totals.verification_completed_lanes.without_any_evidence_fraction, null);

  // The metrics whose sources are present are untouched.
  assert.equal(doc.totals.lanes.count, 3);
  assert.equal(doc.totals.latency.unacknowledged_fraction, 0.8);
  assert.equal(doc.totals.stalls.answered_fraction, 0);
});

test('the same drifted fixture under a store missing whole tables still prints and exits 0', () => {
  const dir = path.join(root, 'drift-min');
  fs.mkdirSync(dir, { recursive: true });
  // Only these three tables exist; every other program table is absent (a store that predates them).
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'core.db'));
  db.exec(PROGRAMS_DDL);
  db.exec(LANES_DDL);
  db.exec(REPORTS_DDL(false));
  db.prepare('INSERT INTO programs (id,slug,title,em_ctm_session_id,charter_json,charter_version,state,created_at,updated_at,ended_at)'
    + ' VALUES (?,?,?,?,?,?,?,?,?,NULL)')
    .run('prog_a', 'prog-a', 'A', 'sess-em-a', '{}', 1, 'active', '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z');
  db.prepare('INSERT INTO program_lanes (ticket_id,program_id,slug,title,lane_class,why_session,scope_md,source_md,repo_root,'
    + 'ctm_session_id,machine_id,harness,model_choice_json,placement_json,waiting_on_json,stall_count,delivery_error,ended_json,'
    + 'created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL,NULL,0,NULL,NULL,?,?)')
    .run('lane_a1', 'prog_a', 'lane-a1', 'A1', 'implementation', 'multi_wp', 'scope', 'source', '/repo',
      'sess-1', 'claude-code', '{}', '2026-11-16T00:00:00.000Z', '2026-11-16T00:00:00.000Z');
  db.prepare('INSERT INTO program_reports (id,ticket_id,ctm_session_id,state,summary,at) VALUES (?,?,?,?,?,?)')
    .run(1, 'lane_a1', 'sess-1', 'progress', 'working', '2026-11-16T00:10:00.000Z');
  db.close();

  const result = run(['--data-dir', dir]);
  assert.equal(result.code, 0);
  const doc = JSON.parse(result.stdout);
  assert.deepEqual(doc.errors, []);
  const groups = doc.unavailable.map((row) => row.metric_group);
  for (const table of ['program_events', 'program_members', 'program_batches', 'program_rulings']) {
    assert.ok(groups.includes(table), `${table} is named unavailable (saw ${JSON.stringify(groups)})`);
  }
  assert.ok(groups.includes('program_reports.push_json'));
  assert.equal(doc.totals.lanes.count, 1, 'the table that IS present is still measured');
  assert.equal(doc.totals.wake, null, 'the wake group is blanked, not zeroed');
  assert.equal(doc.totals.em_actions.lane_messages, null);
  assert.equal(doc.totals.members, null);
  assert.equal(doc.totals.latency, null, 'latency needs program_events.created_at_ms as well as reports.at');
});

// ---------------------------------------------------------------------------------------------
// --check exit codes

test('--check exits 1 and names each failing metric on an over-threshold fixture', () => {
  const result = run(['--data-dir', dirs.over, '--check']);
  assert.equal(result.code, 1);
  for (const metric of ['unacked_report_fraction', 'unverified_completed_fraction', 'stall_response_fraction']) {
    assert.match(result.stdout, new RegExp(metric), `stdout names ${metric}`);
  }
  assert.match(result.stdout, /program-oversight-census --check: failed/);
  assert.match(result.stdout, /0\.8 > 0\.6/);
  assert.match(result.stderr, /failed: .*unacked_report_fraction/);

  const json = run(['--data-dir', dirs.over, '--check', '--json']);
  assert.equal(json.code, 1);
  const doc = JSON.parse(json.stdout);
  assert.equal(doc.check.ok, false);
  assert.equal(doc.check.status, 'failed');
  assert.deepEqual(doc.check.failures.map((row) => row.metric).sort(),
    ['stall_response_fraction', 'unacked_report_fraction', 'unverified_completed_fraction']);
  assert.equal(doc.check.failures.find((row) => row.metric === 'unacked_report_fraction').value, 0.8);
  assert.equal(doc.check.failures.find((row) => row.metric === 'stall_response_fraction').op, 'min');
});

test('--check exits 0 on an under-threshold fixture', () => {
  const result = run(['--data-dir', dirs.under, '--check']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /program-oversight-census --check: ok/);
  assert.match(result.stdout, /all gated metrics pass/);
  assert.match(result.stdout, /stall_response_fraction = 1/);
  assert.equal(result.stderr, '');
});

test('the per-program stall slice counts lane.silent facts; the fleet totals slice counts alerts only', () => {
  // Both passes answer "was this stall answered?" through the same helper, so the ONE difference that
  // survives — a per-program pass that also counts `lane.silent`, a fleet pass that never has — is
  // pinned here. A refactor that quietly unifies them fails this test and has to say so.
  const dir = path.join(root, 'lane-silent');
  fs.mkdirSync(dir, { recursive: true });
  const db = openFixtureDb(path.join(dir, 'core.db'));
  insertProgram(db, { id: 'prog_d', emSession: 'sess-em-d' });
  insertLane(db, { ticketId: 'lane_d1', programId: 'prog_d', slug: 'lane-d1', title: 'D1', laneClass: 'implementation', sessionId: 'sess-d1' });
  insertReport(db, { id: 1, ticketId: 'lane_d1', sessionId: 'sess-d1', state: 'progress', summary: 'quiet', at: '2026-11-16T00:05:00.000Z' });
  insertEvent(db, { programId: 'prog_d', target: 'sess-em-d', kind: 'lane.silent', payload: { type: 'silent', lane: 'lane-d1' }, at: '2026-11-16T00:10:00.000Z' });
  insertEvent(db, { programId: 'prog_d', target: 'sess-d1', kind: 'lane.message', payload: { text: 'still there?' }, at: '2026-11-16T00:15:00.000Z' });
  db.close();

  const doc = run(['--data-dir', dir]).json();
  const program = doc.programs.find((p) => p.program_id === 'prog_d');
  assert.equal(program.stalls.watchdog_alerts, 0);
  assert.equal(program.stalls.stall_alerts, 1, 'the per-program pass counts the lane.silent fact');
  assert.equal(program.stalls.stall_alerts_tied_to_lane, 1);
  assert.equal(program.stalls.answered_by_em_within_30min, 1, 'answered 5 min later');
  assert.equal(doc.totals.stalls.stall_alerts_tied_to_lane, 0, 'the fleet pass counts watchdog alerts only');
  assert.equal(doc.totals.stalls.answered_fraction, null, 'and so the fleet ratio has no population');
});

test('--check exits 1 check_unsupported when a needed column is missing', () => {
  const result = run(['--data-dir', dirs.drift, '--check']);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /check_unsupported/);
  assert.match(result.stdout, /program_reports\.push_json/);

  const json = run(['--data-dir', dirs.drift, '--check', '--json']);
  assert.equal(json.code, 1);
  const check = JSON.parse(json.stdout).check;
  assert.equal(check.status, 'check_unsupported');
  assert.equal(check.ok, false);
  const unverified = check.unsupported.find((row) => row.metric === 'unverified_completed_fraction');
  assert.ok(unverified, 'the gate fed by the missing column refuses rather than passing');
  assert.equal(unverified.reason, 'schema_unsupported');
  assert.ok(unverified.missing.includes('program_reports.push_json'));
});

test('--thresholds and the per-metric flags move a verdict, and a bad file is a usage error', () => {
  // Raise the unacked ceiling above the fixture's 0.80 and relax the other two: the same store passes.
  const thresholdsPath = path.join(root, 'loose-thresholds.json');
  fs.writeFileSync(thresholdsPath, JSON.stringify({
    unacked_max: 0.9, unverified_completed_max: 0.9, stall_response_min: 0,
  }));
  const loose = run(['--data-dir', dirs.over, '--check', '--thresholds', thresholdsPath]);
  assert.equal(loose.code, 0, loose.stdout);

  // A flag beats the file (and the file beats the default).
  const flagged = run(['--data-dir', dirs.over, '--check', '--thresholds', thresholdsPath, '--unacked-max', '0.5']);
  assert.equal(flagged.code, 1);
  assert.match(flagged.stdout, /unacked_report_fraction = 0.8 > 0.5/);

  const missing = run(['--data-dir', dirs.over, '--check', '--thresholds', path.join(root, 'nope.json')]);
  assert.equal(missing.code, 2);
  assert.equal(missing.json().error, 'thresholds_invalid');

  const notJson = path.join(root, 'not-json.json');
  fs.writeFileSync(notJson, 'not json at all');
  const bad = run(['--data-dir', dirs.over, '--check', '--thresholds', notJson]);
  assert.equal(bad.code, 2);
  assert.equal(bad.json().error, 'thresholds_invalid');

  const unknownKey = path.join(root, 'unknown-key.json');
  fs.writeFileSync(unknownKey, JSON.stringify({ unacked_max: 0.1, nope: 1 }));
  const refused = run(['--data-dir', dirs.over, '--check', '--thresholds', unknownKey]);
  assert.equal(refused.code, 2);
  assert.match(refused.json().message, /unknown key nope/);
});

test('a metric with no data refuses instead of passing vacuously, and drift needs a baseline', () => {
  // prog_b is healthy: with no stall facts the gated stall ratio is null, so the gate refuses.
  const emptyDir = path.join(root, 'no-stalls');
  fs.mkdirSync(emptyDir, { recursive: true });
  const db = openFixtureDb(path.join(emptyDir, 'core.db'));
  insertProgram(db, { id: 'prog_c', emSession: 'sess-em-c' });
  insertLane(db, { ticketId: 'lane_c1', programId: 'prog_c', slug: 'lane-c1', title: 'C1', laneClass: 'implementation', sessionId: 'sess-c1' });
  insertReport(db, { id: 1, ticketId: 'lane_c1', sessionId: 'sess-c1', state: 'progress', summary: 'working', at: '2026-11-16T00:10:00.000Z' });
  db.close();

  const result = run(['--data-dir', emptyDir, '--check']);
  assert.equal(result.code, 1);
  assert.match(result.stdout, /check_unsupported/);
  assert.match(result.stdout, /stall_response_fraction: null_metric/);

  // --unchanged-max without recorded ratios refuses too.
  const drift = run(['--data-dir', dirs.under, '--check', '--json', '--unchanged-max', '0.02']);
  assert.equal(drift.code, 1);
  const drifted = JSON.parse(drift.stdout).check;
  assert.equal(drifted.status, 'check_unsupported');
  assert.ok(drifted.unsupported.some((row) => row.metric === 'drift' && /no_baseline/.test(row.reason)));

  // With a baseline supplied, the drift gate evaluates.
  const withBaseline = path.join(root, 'with-baseline.json');
  fs.writeFileSync(withBaseline, JSON.stringify({
    unchanged_max: 0.02,
    baseline: {
      'latency.unacknowledged_fraction': 0.0,
      'verification_completed_lanes.without_any_evidence_fraction': 0.0,
      'stalls.answered_fraction': 1.0,
    },
  }));
  const steady = run(['--data-dir', dirs.under, '--check', '--thresholds', withBaseline]);
  assert.equal(steady.code, 0, steady.stdout);
  assert.match(steady.stdout, /drift:latency\.unacknowledged_fraction = 0/);
});
