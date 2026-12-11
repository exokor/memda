'use strict';

/**
 * The `--review` mode of the memory-usage report, implemented in lib/memory-review.js and wired into
 * bin/memory-usage-report.js.
 *
 *   A fixture with automatic recall attempts in the last 24 h and zero delivered notes →
 *          `auto_recall_useful` FAIL with the counts; a fixture with no recall traffic → NO-DATA.
 *   A fixture where every member read in 24 h returned 0 notes → `member_reads` FAIL.
 *   Deltas compare the last 7 days with the 7 before, from the source tables only, every number
 *          hand-computed here.
 *   `--json` emits exactly `{machine, generated_at, checks, deltas, outliers}`; a PRIVACY
 *          meta-test seeds a unique marker in note bodies, memories and the (fake CTM) prompt text and
 *          finds it in NO output field, text or JSON.
 *   Read-only: the report opens no write handle (fixture byte-identical, handle `{readonly:true}`,
 *          a write through it refused).
 *
 * Everything runs against temp databases under os.tmpdir() and a loopback HTTP server on an EPHEMERAL
 * port; NOTHING here opens a real ~/.memda database, and no test binds 3456/3457.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');

const {
  openReadonly, readCtmReplication, MEMORY_READ_TOOLS,
  plannerFallbackEvent, recordPlannerFallbackEvent,
} = require('../bin/memory-usage-report');
const review = require('../lib/memory-review');
// The fallback vocabulary's ONE owner — the very Set bin/memory-usage-report.js passes
// through `deps.plannerFallbackOutcomes`.
const { FALLBACK_ABSTAIN_OUTCOMES } = require('../memory/memory-planner');
// The utility block's SOURCE OF TRUTH, injected through `deps.claimUtility` — the very
// value bin/memory-usage-report.js passes in production.
const {
  claimUtility: realClaimUtility, MIN_JUDGED, RETIRE_UPPER_BOUND,
} = require('../memory/claim-utility');
const { wilsonUpper } = require('../brain/agent-memory-claims');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mrev-'));
// A fixed "report time" so every window is exact: 2026-11-19T00:00:00Z.
const NOW_MS = Date.UTC(2026, 10, 19, 0, 0, 0);
const DAY7 = '2026-11-12';
const DAY14 = '2026-11-05';
const CUR = NOW_MS - 3 * 86400000; // inside the current 7-day window
const PREV = NOW_MS - 10 * 86400000; // inside the previous 7-day window
// A distinctive string seeded in note text, memory bodies and the fake CTM prompt. It must appear in
// NO output field.
const MARKER = 'PRIVACY-MARKER-9f3a-CANARY';

const BRAIN_DDL = `
  CREATE TABLE memories (
    id TEXT PRIMARY KEY, source TEXT, memory_type TEXT, content TEXT, timestamp TEXT);
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
    first_seen TEXT, last_confirmed TEXT, status TEXT, extraction_method TEXT,
    source_memory_ids TEXT, superseded_by TEXT, metadata_json TEXT);
  CREATE TABLE brain_local_identity (id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL);
  CREATE TABLE loop_checkpoints (
    loop_name TEXT PRIMARY KEY, last_run_at TEXT NOT NULL, last_memory_at TEXT,
    metadata TEXT, updated_at TEXT);
  CREATE TABLE mcp_tool_outcomes (
    day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL, surface TEXT NOT NULL,
    outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool, client, surface, outcome, reason));
  CREATE TABLE memory_read_member_outcomes (
    day TEXT NOT NULL, operation TEXT NOT NULL, member TEXT NOT NULL, role TEXT NOT NULL,
    outcome TEXT NOT NULL, code TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, operation, member, role, outcome, code));
  CREATE TABLE memory_note_exposure (
    day TEXT NOT NULL, surface TEXT NOT NULL, note_id TEXT NOT NULL, proof TEXT NOT NULL,
    returned INTEGER NOT NULL DEFAULT 0, repeat_returned INTEGER NOT NULL DEFAULT 0,
    last_returned_at TEXT NOT NULL,
    PRIMARY KEY (day, surface, note_id, proof)) WITHOUT ROWID;
  CREATE TABLE memory_judgments (
    receipt_id TEXT NOT NULL, note_id TEXT NOT NULL, judge TEXT NOT NULL,
    relevance TEXT, usage TEXT, needed TEXT, owner_correction TEXT, arm TEXT NOT NULL,
    rank INTEGER, score REAL, job_kind TEXT, judge_model TEXT, rubric_version INTEGER NOT NULL,
    session_id TEXT NOT NULL, prompt_id TEXT NOT NULL, injected_at_ms INTEGER NOT NULL,
    judged_at TEXT NOT NULL,
    PRIMARY KEY (receipt_id, note_id, judge)) WITHOUT ROWID;
`;

function insertToolOutcome(db, row) {
  db.prepare(`INSERT INTO mcp_tool_outcomes
    (day, tool, client, surface, outcome, reason, calls, total_ms) VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.day, row.tool, row.client || 'claude', row.surface, row.outcome, row.reason || '', row.calls, row.total_ms || 0);
}

function insertMemberOutcome(db, row) {
  db.prepare(`INSERT INTO memory_read_member_outcomes
    (day, operation, member, role, outcome, code, calls, total_ms) VALUES (?,?,?,?,?,?,?,?)`)
    .run(row.day, row.operation || 'search_memories', row.member, row.role || 'peer',
      row.outcome, row.code || '', row.calls, row.total_ms || 0);
}

function insertExposure(db, row) {
  db.prepare(`INSERT INTO memory_note_exposure
    (day, surface, note_id, proof, returned, repeat_returned, last_returned_at) VALUES (?,?,?,?,?,?,?)`)
    .run(row.day, row.surface || 'automatic', row.note_id, row.proof || 'policy',
      row.returned, row.repeat_returned || 0, `${row.day}T10:00:00Z`);
}

function insertJudgment(db, row) {
  db.prepare(`INSERT INTO memory_judgments
    (receipt_id, note_id, judge, relevance, usage, needed, arm, judge_model, rubric_version,
     session_id, prompt_id, injected_at_ms, judged_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(row.receipt_id, row.note_id || '', row.judge || 'model', row.relevance ?? null, row.usage ?? null,
      row.needed ?? null, row.arm || 'inject', row.judge_model || 'judge-x', row.rubric_version || 1,
      's1', 'p1', row.injected_at_ms, new Date(row.injected_at_ms).toISOString());
}

function insertKnowledge(db, id, extraction, object) {
  db.prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 'c', 's', 'p', object, '2026-11-01', '2026-11-15 00:00:00', 'active', extraction, null);
}

// The MAIN fixture: every window has rows on both sides, so the deltas are hand-computable.
function createMainBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run('machine-A');
  // The judge checkpoint is 2 h old → judge_ran PASS.
  db.prepare('INSERT INTO loop_checkpoints (loop_name, last_run_at) VALUES (?,?)')
    .run('memory-judge', new Date(NOW_MS - 2 * 3600000).toISOString());

  // NOT content: the marker lives only in text fields the report must never print.
  db.prepare('INSERT INTO memories (id, source, memory_type, content, timestamp) VALUES (?,?,?,?,?)')
    .run('m1', 'note', 'observation', `body ${MARKER}`, '2026-11-15');
  insertKnowledge(db, 'k1', 'agent-memory', `o ${MARKER}`);
  insertKnowledge(db, 'k2', 'memory-file', `o ${MARKER}`);
  insertKnowledge(db, 'k3', 'agent-memory', `o ${MARKER}`);

  // mcp_tool_outcomes: recall + a read tool, on both sides of the window.
  insertToolOutcome(db, { day: '2026-11-18', tool: 'memda_memory_recall', surface: 'automatic', outcome: 'ok', calls: 3 });
  insertToolOutcome(db, { day: '2026-11-15', tool: 'memda_memory_recall', surface: 'automatic', outcome: 'ok', calls: 5 });
  insertToolOutcome(db, { day: '2026-11-08', tool: 'memda_memory_recall', surface: 'automatic', outcome: 'ok', calls: 3 });
  insertToolOutcome(db, { day: '2026-11-15', tool: 'search_memories', surface: 'explicit', outcome: 'empty', reason: 'no_candidates', calls: 2 });
  insertToolOutcome(db, { day: '2026-11-08', tool: 'search_memories', surface: 'explicit', outcome: 'empty', reason: 'no_candidates', calls: 4 });
  insertToolOutcome(db, { day: '2026-11-01', tool: 'memda_memory_recall', surface: 'automatic', outcome: 'ok', calls: 99 });

  // member reads: an `ok` read inside 24 h breaks the "every member returned 0 notes" failure.
  insertMemberOutcome(db, { day: '2026-11-18', member: 'peer-a', outcome: 'ok', calls: 2, total_ms: 80 });
  insertMemberOutcome(db, { day: '2026-11-08', member: 'peer-b', outcome: 'empty', calls: 3, total_ms: 30 });

  // exposure: current week n1,n2; previous week n1 only.
  insertExposure(db, { day: '2026-11-15', note_id: 'n1', returned: 4 });
  insertExposure(db, { day: '2026-11-15', note_id: 'n2', returned: 2 });
  insertExposure(db, { day: '2026-11-08', note_id: 'n1', returned: 1 });

  // memory_judgments: one receipt each side of the week, so the ratios are exact.
  insertJudgment(db, { receipt_id: 'r1', note_id: 'b', relevance: 'relevant', usage: 'used', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r1', note_id: 'b2', relevance: 'irrelevant', usage: 'ignored', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r1', note_id: '', needed: 'yes', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r0', note_id: 'x', relevance: 'relevant', usage: 'used', injected_at_ms: PREV });
  insertJudgment(db, { receipt_id: 'r0', note_id: 'y', relevance: 'partial', usage: 'ignored', injected_at_ms: PREV });
  insertJudgment(db, { receipt_id: 'r0', note_id: '', needed: 'no', injected_at_ms: PREV });
  db.close();
  return file;
}

// A brain where the ONLY member reads returned 0 notes.
function createDeadMemberBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run('machine-dead');
  insertMemberOutcome(db, { day: '2026-11-18', member: 'peer-a', outcome: 'empty', calls: 4, total_ms: 40 });
  insertMemberOutcome(db, { day: '2026-11-18', member: 'peer-b', outcome: 'empty', calls: 1, total_ms: 10 });
  db.close();
  return file;
}

// A brain with NO automatic recall traffic at all (the NO-DATA case) and a stale judge checkpoint.
function createQuietBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run('machine-quiet');
  db.prepare('INSERT INTO loop_checkpoints (loop_name, last_run_at) VALUES (?,?)')
    .run('memory-judge', new Date(NOW_MS - 30 * 3600000).toISOString()); // 30 h → judge_ran FAIL
  db.close();
  return file;
}

// A brain carrying the outliers: noisy notes, an abstention-violating receipt, a
// stale_or_wrong receipt, never-returned eligible notes and a non-ok recall outcome.
function createOutlierBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run('machine-outliers');
  insertKnowledge(db, 'k1', 'agent-memory', 'o');
  insertKnowledge(db, 'k2', 'memory-file', 'o');
  insertKnowledge(db, 'k3', 'agent-memory', 'o');
  insertToolOutcome(db, { day: '2026-11-15', tool: 'memda_memory_recall', surface: 'automatic', outcome: 'empty', reason: 'no_candidates', calls: 2 });
  // nz: 2 irrelevant of 3 shown; b2 and ir: 1 irrelevant of 1.
  insertJudgment(db, { receipt_id: 'r3', note_id: 'nz', relevance: 'irrelevant', usage: 'ignored', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r4', note_id: 'nz', relevance: 'irrelevant', usage: 'used', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r5', note_id: 'nz', relevance: 'relevant', usage: 'used', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r8', note_id: 'b2', relevance: 'irrelevant', usage: 'ignored', injected_at_ms: CUR });
  insertJudgment(db, { receipt_id: 'r7', note_id: 'ir', relevance: 'irrelevant', usage: 'ignored', injected_at_ms: CUR - 2000 });
  insertJudgment(db, { receipt_id: 'r6', note_id: 'sw', relevance: 'stale_or_wrong', usage: 'used', injected_at_ms: CUR - 1000 });
  db.close();
  return file;
}

// --- a fake CTM serving the injection ledger on an ephemeral port -----------------------------

const INJECTION_ROWS = [
  {
    receipt_id: 'i1', session_id: 's1', prompt_id: 'p1', client: 'claude', arm: 'inject',
    outcome: 'delivered', carrier_stage: 'post', job_kind: null,
    note_ids: ['n1', 'n2'], ranks: [1, 2], scores: [0.9, 0.8],
    notice_chars: 200, elapsed_ms: 50, at_ms: NOW_MS - 2 * 86400000,
    prompt_text: `please ${MARKER}`, notice_text: `notice ${MARKER}`,
  },
  {
    receipt_id: 'i0', session_id: 's0', prompt_id: 'p0', client: 'claude', arm: 'inject',
    outcome: 'delivered', carrier_stage: 'post', job_kind: null,
    note_ids: ['n1'], ranks: [1], scores: [0.9],
    notice_chars: 100, elapsed_ms: 40, at_ms: NOW_MS - 9 * 86400000,
    prompt_text: `older ${MARKER}`,
  },
];
// The ledger CROSSES the CTM boundary carrying the marker in `prompt_text`/`notice_text`; a report
// that echoed a caller field would leak it. It must reach no output field.

let server = null;
let serverBase = null;

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    let body;
    if (url.pathname === '/api/agent-memory/injections') body = { rows: INJECTION_ROWS, next_cursor: null };
    else if (url.pathname === '/api/population/status') {
      body = { replication: { stalled: [{ path: 'a', peer: 'b', domain: 'c', lastOkAt: null, lastCode: 'x', lastCause: 'y' }] } };
    } else {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }
    const text = JSON.stringify(body);
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(text) });
    res.end(text);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  serverBase = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

const tableExists = (db, name) => Boolean(
  db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

function buildFromFixture(file, { injections, ctm } = {}) {
  return review.buildReview({
    brainDb: file,
    ctm: ctm === undefined ? null : ctm,
    injections: injections === undefined ? null : injections,
    now: new Date(NOW_MS),
    deps: { openReadonly, tableExists, memoryReadTools: MEMORY_READ_TOOLS },
  });
}

const okInjections = (rows) => ({ ok: true, rows });
const mainPath = () => path.join(TMP_ROOT, 'main.db');

describe('silent-failure checks', () => {
  it('attempts in 24 h with zero delivered notes → FAIL; no traffic → NO-DATA', () => {
    const brain = createMainBrain(mainPath());
    // Zero delivered rows inside 24 h → FAIL, with the counts.
    const fail = buildFromFixture(brain, { injections: okInjections([]) });
    const failCheck = fail.checks.find((entry) => entry.id === 'auto_recall_useful');
    assert.equal(failCheck.status, 'FAIL');
    assert.match(failCheck.detail, /attempts=3/);
    assert.match(failCheck.detail, /delivered_notes=0/);

    // A delivered row with notes inside 24 h → PASS.
    const pass = buildFromFixture(brain, {
      injections: okInjections([{ outcome: 'delivered', note_ids: ['n1'], at_ms: NOW_MS - 3600000 }]),
    });
    assert.equal(pass.checks.find((entry) => entry.id === 'auto_recall_useful').status, 'PASS');

    // No recall traffic at all → NO-DATA.
    const quiet = buildFromFixture(createQuietBrain(path.join(TMP_ROOT, 'quiet.db')), { injections: okInjections([]) });
    assert.equal(quiet.checks.find((entry) => entry.id === 'auto_recall_useful').status, 'NO-DATA');

    // Ledger unreachable → the brain's own outcome counter decides (ok>0 → PASS).
    const unreachable = buildFromFixture(brain, { injections: { ok: false, reason: 'unreachable', rows: [] } });
    assert.equal(unreachable.checks.find((entry) => entry.id === 'auto_recall_useful').status, 'PASS');
  });

  it('every member read returned 0 notes → FAIL; an ok read → PASS', () => {
    const dead = buildFromFixture(createDeadMemberBrain(path.join(TMP_ROOT, 'dead.db')), { injections: okInjections([]) });
    const deadCheck = dead.checks.find((entry) => entry.id === 'member_reads');
    assert.equal(deadCheck.status, 'FAIL');
    assert.match(deadCheck.detail, /reads=5/);

    const main = buildFromFixture(mainPath(), { injections: okInjections([]) });
    assert.equal(main.checks.find((entry) => entry.id === 'member_reads').status, 'PASS');
  });

  it('the replication and judge checks read their own sources', async () => {
    const brain = mainPath();
    const ctm = await readCtmReplication({ baseUrl: serverBase });
    const report = buildFromFixture(brain, { injections: okInjections([]), ctm });
    assert.equal(report.checks.find((entry) => entry.id === 'replication').status, 'FAIL');

    const noCtm = buildFromFixture(brain, { injections: okInjections([]), ctm: { ok: false, reason: 'unreachable' } });
    assert.equal(noCtm.checks.find((entry) => entry.id === 'replication').status, 'NO-DATA');

    // main fixture's judge checkpoint is 2 h old → PASS; quiet fixture's is 30 h → FAIL.
    assert.equal(report.checks.find((entry) => entry.id === 'judge_ran').status, 'PASS');
    const quiet = buildFromFixture(path.join(TMP_ROOT, 'quiet.db'), { injections: okInjections([]) });
    assert.equal(quiet.checks.find((entry) => entry.id === 'judge_ran').status, 'FAIL');
  });
});

describe('week-over-week deltas from the source tables only', () => {
  it('every delta equals its hand-computed {current, previous, change}', () => {
    const report = buildFromFixture(mainPath(), { injections: okInjections(INJECTION_ROWS) });
    assert.deepEqual(report.deltas.windows, { current_since: DAY7, previous_since: DAY14, previous_until: DAY7 });

    assert.deepEqual(report.deltas.recall_calls.by_outcome.ok, { current: 8, previous: 3, change: 5 });
    assert.deepEqual(report.deltas.recall_calls.by_outcome.empty, { current: 2, previous: 4, change: -2 });
    assert.deepEqual(report.deltas.recall_calls.total, { current: 10, previous: 7, change: 3 });

    assert.deepEqual(report.deltas.exposure.returned, { current: 6, previous: 1, change: 5 });
    assert.deepEqual(report.deltas.exposure.distinct_notes, { current: 2, previous: 1, change: 1 });

    assert.deepEqual(report.deltas.member_outcomes.reads, { current: 2, previous: 3, change: -1 });
    assert.deepEqual(report.deltas.member_outcomes.zero_note_reads, { current: 0, previous: 3, change: -3 });

    assert.deepEqual(report.deltas.injections.injections, { current: 1, previous: 1, change: 0 });
    assert.deepEqual(report.deltas.injections.delivered, { current: 1, previous: 1, change: 0 });
    assert.deepEqual(report.deltas.injections.notes_per_injection_p50, { current: 2, previous: 1, change: 1 });

    assert.deepEqual(report.deltas.judge.judged, { current: 1, previous: 1, change: 0 });
    assert.deepEqual(report.deltas.judge.precision_at_shown, { current: 0.5, previous: 0.75, change: -0.25 });
    assert.deepEqual(report.deltas.judge.utilization, { current: 1, previous: 0.5, change: 0.5 });
  });

  it('a missing source is null with a reason, never 0', () => {
    // A brain with only the identity table: every source is absent.
    const bare = path.join(TMP_ROOT, 'bare.db');
    const db = new Database(bare);
    db.exec('CREATE TABLE brain_local_identity (id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL)');
    db.close();

    const report = buildFromFixture(bare, { injections: { ok: false, reason: 'unreachable', rows: [] } });
    assert.deepEqual(report.deltas.recall_calls, { unavailable: 'table_missing' });
    assert.deepEqual(report.deltas.exposure, { unavailable: 'not recorded' });
    assert.deepEqual(report.deltas.member_outcomes, { unavailable: 'table_missing' });
    assert.deepEqual(report.deltas.judge, { unavailable: 'table_missing' });
    assert.deepEqual(report.deltas.injections, { unavailable: 'unreachable' });
  });
});

describe('outliers (ids and counts only)', () => {
  it('lists noisy notes, never-returned notes, review receipts and recall failures', () => {
    const report = buildFromFixture(createOutlierBrain(path.join(TMP_ROOT, 'outliers.db')), {
      injections: { ok: false, reason: 'missing', rows: [] },
    });
    assert.deepEqual(report.outliers.noisy_notes.rows, [
      { note_id: 'nz', count: 2, shown: 3 },
      { note_id: 'b2', count: 1, shown: 1 },
      { note_id: 'ir', count: 1, shown: 1 },
    ]);
    assert.deepEqual(report.outliers.never_returned, { count: 3, note_ids: ['k1', 'k2', 'k3'] });
    // A stale_or_wrong receipt is read first; the all-irrelevant (abstention) receipt is present too.
    assert.equal(report.outliers.review_receipts.receipt_ids[0], 'r6');
    assert.ok(report.outliers.review_receipts.receipt_ids.includes('r7'));
    assert.ok(report.outliers.review_receipts.count <= review.RECEIPT_LIMIT);
    assert.deepEqual(report.outliers.recall_failures.rows, [{ outcome: 'empty', reason: 'no_candidates', count: 2 }]);
    assert.equal(report.outliers.recall_failures.total, 2);
  });
});

describe('output shape and privacy', () => {
  it('--json emits exactly {machine, generated_at, checks, deltas, outliers}', () => {
    const report = buildFromFixture(mainPath(), { injections: okInjections(INJECTION_ROWS) });
    assert.deepEqual(Object.keys(report).sort(), ['checks', 'deltas', 'generated_at', 'machine', 'outliers'].sort());
    assert.equal(report.machine, 'machine-A');
    assert.equal(report.generated_at, new Date(NOW_MS).toISOString());
    assert.deepEqual(report.checks.map((entry) => entry.id), review.CHECKS);
    for (const entry of report.checks) {
      assert.ok(['PASS', 'FAIL', 'NO-DATA'].includes(entry.status), `${entry.id} status`);
      assert.equal(typeof entry.detail, 'string');
    }
  });

  it('(PRIVACY META-TEST): the seeded marker appears in no output field, text or JSON', () => {
    const report = buildFromFixture(mainPath(), { injections: okInjections(INJECTION_ROWS) });
    const json = JSON.stringify(report);
    const text = review.renderReview(report);
    assert.equal(json.includes(MARKER), false, 'marker leaked into JSON');
    assert.equal(text.includes(MARKER), false, 'marker leaked into text');
    // Sanity: the marker IS what we seeded, so the assertion is not vacuous.
    const raw = fs.readFileSync(mainPath(), 'latin1');
    assert.equal(raw.includes(MARKER), true, 'the marker was never seeded — the test would be vacuous');
  });
});

describe('the review opens no write handle', () => {
  it('the fixture is byte-identical, its handle is read-only, a write is refused', () => {
    const file = mainPath();
    const before = fs.statSync(file);
    buildFromFixture(file, { injections: okInjections(INJECTION_ROWS) });
    const after = fs.statSync(file);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);

    const db = openReadonly(file);
    try {
      assert.equal(db.readonly, true);
      let refused = null;
      try {
        db.prepare("INSERT INTO memories (id, content) VALUES ('evil','x')").run();
      } catch (error) {
        refused = error;
      }
      assert.ok(refused, 'a write through the report handle must be refused');
      assert.match(String(refused.code || refused.message), /SQLITE_READONLY/);
    } finally {
      db.close();
    }
  });
});

describe('text render and degraded input', () => {
  it('renders the checks block, deltas and outliers; a missing CTM degrades, never throws', () => {
    const report = buildFromFixture(mainPath(), { injections: { ok: false, reason: 'missing', rows: [] } });
    const text = review.renderReview(report);
    assert.match(text, /^checks:$/m);
    assert.match(text, /^(PASS|FAIL|NO-DATA)  auto_recall_useful  /m);
    assert.match(text, /^deltas:$/m);
    assert.match(text, /^outliers:$/m);
    assert.doesNotThrow(() => review.renderReview(buildFromFixture(null, {})));
  });
});

// --- The utility block ----------------------------------------------------------

/** One knowledge row carrying an optional `agent_memory` overlay, plus `judged` sample judgments. */
function insertJudgedNote(db, { id, extraction = 'agent-memory', overlay = null, judged, relevant }) {
  db.prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(id, 'c', 's', 'p', `o-${id}`, '2026-11-01', '2026-11-15 00:00:00', 'active', extraction,
      overlay ? JSON.stringify({ agent_memory: overlay }) : null);
  for (let i = 0; i < judged; i += 1) {
    insertJudgment(db, {
      receipt_id: `${id}-r${i}`, note_id: id, relevance: i < relevant ? 'relevant' : 'irrelevant',
      injected_at_ms: CUR,
    });
  }
}

// A brain shaped for the utility block: only the ledger and the `agent_memory` overlay matter here (the
// block writes nothing). An imported file note and a learned claim are found useless (upper < 0.5); the
// file note is a PROPOSAL, the claim is the loop's; a stated claim is never re-scored; a note under
// MIN_JUDGED is invisible.
function createUtilityBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL);
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run('machine-utility');
  insertJudgedNote(db, { id: 'u-file', extraction: 'memory-file', judged: 10, relevant: 1 });
  insertJudgedNote(db, {
    id: 'u-claim', overlay: { type: 'claim', origin: 'induced', scope_verified: true }, judged: 10, relevant: 1,
  });
  insertJudgedNote(db, {
    id: 'u-stated', overlay: { type: 'claim', origin: 'stated', scope_verified: true }, judged: 10, relevant: 1,
  });
  insertJudgedNote(db, { id: 'u-few', judged: MIN_JUDGED - 1, relevant: 0 });
  db.close();
  return file;
}

// The same DDL, minus `memory_judgments` — a brain whose judge has never run.
function createNoJudgeBrain(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL.replace(/CREATE TABLE memory_judgments[\s\S]*?WITHOUT ROWID;/, ''));
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run('machine-nojudge');
  db.close();
  return file;
}

/** The review built with the REAL claimUtility injected, exactly as the CLI wires it. */
function buildUtilityReview(file) {
  return review.buildReview({
    brainDb: file,
    ctm: null,
    injections: null,
    now: new Date(NOW_MS),
    deps: { openReadonly, tableExists, memoryReadTools: MEMORY_READ_TOOLS, claimUtility: realClaimUtility },
  });
}

describe('the review utility block', () => {
  it('counts and proposals on a fixture brain with the real claimUtility injected', () => {
    const report = buildUtilityReview(createUtilityBrain(path.join(TMP_ROOT, 'utility.db')));
    const utility = report.outliers.utility;
    assert.equal(utility.unavailable, undefined, 'the block is live: deps.claimUtility was injected');
    assert.equal(utility.rescored, 2, 'the file note and the induced claim are re-scored; the stated one is not');
    assert.equal(utility.below_retire_bound, 3, 'all three judged notes are under the retire bound');
    assert.equal(utility.count, 1);
    assert.deepEqual(utility.proposals, [
      { note_id: 'u-file', decided: 10, relevant: 1, upper: wilsonUpper(1, 10) },
    ]);
    assert.ok(wilsonUpper(1, 10) < review.UTILITY_RETIRE_UPPER_BOUND, 'the fixture really clears the bound');

    // The render carries the same numbers, and never any note text.
    const text = review.renderReview(report);
    assert.match(text, /utility: rescored=2 below_retire_bound=3/);
    assert.match(text, /retire_proposal u-file decided=10 relevant=1 upper=/);
  });

  it('no memory_judgments table → the table_missing shape, never a throw', () => {
    const report = buildUtilityReview(createNoJudgeBrain(path.join(TMP_ROOT, 'nojudge.db')));
    assert.deepEqual(report.outliers.utility, {
      unavailable: 'table_missing', rescored: 0, below_retire_bound: 0, proposals: [], count: 0,
    });
  });

  it('the review\'s copies of the utility thresholds equal the source of truth', () => {
    assert.equal(review.UTILITY_MIN_JUDGED, MIN_JUDGED);
    assert.equal(review.UTILITY_RETIRE_UPPER_BOUND, RETIRE_UPPER_BOUND);
  });
});

// --- The planner silent-failure monitor --------------------------------------

/** One CTM injection-ledger row carrying the planner's own outcome (the wire field the check reads). */
function plannerRow(id, planOutcome, atMs) {
  return {
    receipt_id: id, session_id: 's1', prompt_id: 'p1', client: 'claude', arm: 'inject',
    outcome: 'delivered', note_ids: [], at_ms: atMs === undefined ? NOW_MS - 3600000 : atMs,
    plan_outcome: planOutcome,
  };
}

/** `fallback` fallback outcomes and `planned` planned ones, all inside the 24 h window. */
function plannerRows(fallback, planned, atMs) {
  const rows = [];
  for (let i = 0; i < fallback; i += 1) rows.push(plannerRow(`fb${i}`, 'fallback_timeout', atMs));
  for (let i = 0; i < planned; i += 1) rows.push(plannerRow(`pl${i}`, 'planned', atMs));
  return rows;
}

/** The review built with the REAL fallback vocabulary injected, exactly as the CLI wires it. */
function buildWithFallbacks(file, rows) {
  return review.buildReview({
    brainDb: file,
    ctm: null,
    injections: okInjections(rows),
    now: new Date(NOW_MS),
    deps: {
      openReadonly, tableExists, memoryReadTools: MEMORY_READ_TOOLS,
      plannerFallbackOutcomes: FALLBACK_ABSTAIN_OUTCOMES,
    },
  });
}

const plannerCheck = (report) => report.checks.find((entry) => entry.id === 'planner_fallback');

describe('the planner silent-failure check', () => {
  it('6/6 (and 5/5, 9/10) fallback runs in 24 h → FAIL; counts only in the detail', () => {
    const report = buildWithFallbacks(mainPath(), plannerRows(6, 0));
    const entry = plannerCheck(report);
    assert.equal(entry.status, 'FAIL');
    assert.equal(entry.detail, 'runs=6 fallback=6 share=1.000');
    assert.deepEqual(entry.counts, { runs: 6, fallback: 6 });

    // Exactly at the 5-run floor and the 0.9 share: still FAIL (both are >= floors).
    assert.equal(plannerCheck(buildWithFallbacks(mainPath(), plannerRows(5, 0))).status, 'FAIL');
    assert.equal(plannerCheck(buildWithFallbacks(mainPath(), plannerRows(9, 1))).status, 'FAIL');
  });

  it('a lower share, or fewer than 5 runs, is PASS', () => {
    // 3 of 6 → 0.500.
    const mixed = plannerCheck(buildWithFallbacks(mainPath(), plannerRows(3, 3)));
    assert.equal(mixed.status, 'PASS');
    assert.equal(mixed.detail, 'runs=6 fallback=3 share=0.500');
    // 4 of 5 → 0.800, just under the share.
    assert.equal(plannerCheck(buildWithFallbacks(mainPath(), plannerRows(4, 1))).status, 'PASS');
    assert.equal(plannerCheck(buildWithFallbacks(mainPath(), plannerRows(8, 2))).status, 'PASS');
    // 4/4 is a 1.000 share but BELOW the run floor: too few runs to judge.
    const few = plannerCheck(buildWithFallbacks(mainPath(), plannerRows(4, 0)));
    assert.equal(few.status, 'PASS');
    assert.equal(few.detail, 'runs=4 fallback=4 share=1.000');
  });

  it('zero planner runs in 24 h → NO-DATA (a null plan_outcome is not a run)', () => {
    // Rows with a null outcome: no planner was consulted, so there is no run to judge.
    const idle = buildWithFallbacks(mainPath(), [plannerRow('n1', null), plannerRow('n2', null)]);
    const entry = plannerCheck(idle);
    assert.equal(entry.status, 'NO-DATA');
    assert.equal(entry.detail, 'planner runs=0 in 24h');
    assert.equal(entry.counts, undefined);

    // The same rows OUTSIDE the 24 h window are not runs either.
    const stale = buildWithFallbacks(mainPath(), plannerRows(6, 0, NOW_MS - 2 * 86400000));
    assert.equal(plannerCheck(stale).status, 'NO-DATA');
  });

  it('no vocabulary seam and an unreadable ledger are each NO-DATA, never a guess', () => {
    // The seam is missing → the lib cannot judge a share (it must not import memory-planner.js).
    const without = review.buildReview({
      brainDb: mainPath(), ctm: null, injections: okInjections(plannerRows(6, 0)), now: new Date(NOW_MS),
      deps: { openReadonly, tableExists, memoryReadTools: MEMORY_READ_TOOLS },
    });
    const entry = plannerCheck(without);
    assert.equal(entry.status, 'NO-DATA');
    assert.match(entry.detail, /vocabulary not provided/);

    // A read-only-brained caller with no CTM: the ledger is the only source, so NO-DATA.
    const noLedger = review.buildChecks({
      db: null, telemetryDb: null, openReadonly, injections: { ok: false, reason: 'unreachable', rows: [] },
      ctm: null, nowMs: NOW_MS, tableExists, memoryReadTools: MEMORY_READ_TOOLS,
      deps: { plannerFallbackOutcomes: FALLBACK_ABSTAIN_OUTCOMES },
    }).find((row) => row.id === 'planner_fallback');
    assert.equal(noLedger.status, 'NO-DATA');
    assert.match(noLedger.detail, /ctm injection ledger unreachable/);
  });

  it('the check is in CHECKS and the floors are exported', () => {
    assert.ok(review.CHECKS.includes('planner_fallback'));
    assert.equal(review.PLANNER_FALLBACK_MIN_RUNS, 5);
    assert.equal(review.PLANNER_FALLBACK_SHARE, 0.9);
    assert.deepEqual(FALLBACK_ABSTAIN_OUTCOMES, new Set(['fallback_timeout', 'fallback_error', 'fallback_parse']));
  });
});

describe('the FAIL runtime event', () => {
  it('a FAIL builds one counts-only event; PASS and NO-DATA build none', () => {
    const fail = buildWithFallbacks(mainPath(), plannerRows(6, 0));
    const event = plannerFallbackEvent(fail);
    assert.deepEqual(event, {
      source: 'memda.memory-review',
      event_type: 'planner_fallback',
      channel: 'machine-A',
      status: 'fallback 6/6',
    });
    // Counts only: nothing from the rows (ids, sessions, notes) rides along.
    assert.equal(JSON.stringify(event).includes('fb0'), false);
    assert.equal(JSON.stringify(event).includes('s1'), false);

    assert.equal(plannerFallbackEvent(buildWithFallbacks(mainPath(), plannerRows(3, 3))), null, 'PASS writes none');
    assert.equal(plannerFallbackEvent(buildWithFallbacks(mainPath(), [plannerRow('n1', null)])), null, 'NO-DATA writes none');
    assert.equal(plannerFallbackEvent(null), null);
  });

  it('a failed append is REPORTED out of band and never throws or leaks the message', async () => {
    const report = buildWithFallbacks(mainPath(), plannerRows(6, 0));
    const calls = [];
    const original = console.error;
    console.error = (...args) => { calls.push(args.join(' ')); };
    try {
      const syncThrow = () => { throw Object.assign(new Error('write refused'), { name: 'WriteRefused' }); };
      assert.doesNotThrow(() => recordPlannerFallbackEvent(report, syncThrow));
      assert.equal(calls.length, 1);
      assert.match(calls[0], /reason=planner_fallback_event_failed/);
      assert.match(calls[0], /class=WriteRefused/);
      assert.equal(calls[0].includes('write refused'), false, 'the error message is never echoed');

      calls.length = 0;
      const rejected = () => Promise.reject(Object.assign(new Error('nope'), { name: 'Rejected' }));
      const returned = recordPlannerFallbackEvent(report, rejected);
      assert.equal(returned.status, 'fallback 6/6', 'the event is still returned to the caller');
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      assert.equal(calls.length, 1);
      assert.match(calls[0], /class=Rejected/);

      // The DEFAULT seam: RESOLVING it can fail too — loops/brain-write requires brain.js, whose own
      // load-time owner guard throws under CTM_PROCESS_ROLE — and neither that nor a failed write may
      // escape into the report.
      calls.length = 0;
      let viaDefault = null;
      assert.doesNotThrow(() => { viaDefault = recordPlannerFallbackEvent(report, null); });
      assert.equal(viaDefault.status, 'fallback 6/6', 'the event is returned even when the seam cannot write');
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      assert.ok(calls.length <= 1, `at most one out-of-band report (got ${calls.length})`);

      // A PASS report never reaches the writer at all.
      calls.length = 0;
      assert.equal(recordPlannerFallbackEvent(buildWithFallbacks(mainPath(), plannerRows(3, 3)), syncThrow), null);
      assert.equal(calls.length, 0);
    } finally {
      console.error = original;
    }
  });
});
