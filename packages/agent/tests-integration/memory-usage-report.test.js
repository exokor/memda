'use strict';

/**
 * The read-only
 * per-machine memory-usage report, bin/memory-usage-report.js.
 *
 *   A temp brain + temp telemetry fixture (the minimal tables the report reads, seeded
 *          with a few rows) → buildReport returns all SECTIONS carrying the seeded numbers,
 *          renderText prints one header per section, and the CLI on those two fixture paths
 *          exits 0.
 *   Opening is read-only: the fixture file's size and mtime are unchanged by the run,
 *          the handle carries {readonly:true}, and a write through it is refused by SQLite.
 *   --json parses and has exactly the section keys plus `since` / `generated_at`;
 *          a brain with no memory_read_member_outcomes yields
 *          `member_outcomes: { unavailable: 'table_missing' }` and exit 0.
 *   A missing telemetry path yields `ctm_attempts: { unavailable: ... }` and exit 0.
 *   The `registration` section prints this machine's resolved lookups against its
 *          unresolved ones per reason, read from CTM's OWN persisted scope verdicts; a
 *          telemetry database with no such verdict prints 'not recorded', never 0.
 *   The `replication` section prints the stalled directions CTM reports and, per
 *          origin, this machine's own version-vector value; an unreachable CTM prints
 *          'not recorded' and the local versions still print.
 *
 * Everything runs against temp databases under os.tmpdir(); NOTHING here opens, or writes,
 * a live ~/.memda database. The CTM read is driven either by an injected fetch or by a LEASED
 * port nothing listens on — never a real service port. No server, no sleep.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const Database = require('better-sqlite3');

const { SECTIONS, buildReport, buildUptakeSection, renderText, openReadonly, readCtmReplication } = require('../bin/memory-usage-report');
const { pickPortNumber } = require('../tests/helpers/reserved-ports');

const CLI = require.resolve('../bin/memory-usage-report.js');
const SINCE = '2026-11-10';
const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'mur-'));
// A LEASED port with nothing behind it: the report's one CTM read must never be pointed at a real
// service (and never at 3456/3457) from a test.
const CTM_BASE = `http://127.0.0.1:${pickPortNumber()}`;

const TOP_LEVEL_KEYS = [...SECTIONS, 'since', 'generated_at'].sort();
// The supervisor's tool names as the report lists them: sorted. Sorted here too, not written in
// order, because the product's tool prefix is renamed in the exported tree and that moves its place.
const SUPERVISOR_TOOLS = ['search_memories', 'memda_lookup_context'].sort();

// The two brain fixtures share one DDL text: the tables the report reads, and nothing else.
// `memory_read_member_outcomes` (migration 111) is created only for the "current" brain — the
// second fixture models an older brain that predates it.
const BRAIN_DDL = `
  CREATE TABLE memories (id TEXT PRIMARY KEY, source TEXT, content TEXT, timestamp TEXT);
  CREATE TABLE knowledge (
    id TEXT PRIMARY KEY, category TEXT, subject TEXT, predicate TEXT, object TEXT,
    first_seen TEXT, last_confirmed TEXT, status TEXT, extraction_method TEXT, metadata_json TEXT);
  CREATE TABLE brain_local_identity (id INTEGER PRIMARY KEY, instance_id TEXT NOT NULL);
  CREATE TABLE brain_vv (origin_instance_id TEXT PRIMARY KEY, max_seq INTEGER NOT NULL);
  CREATE TABLE brain_row_clock (
    table_name TEXT NOT NULL, row_id TEXT NOT NULL, updated_at TEXT NOT NULL,
    origin_instance_id TEXT NOT NULL DEFAULT '', PRIMARY KEY (table_name, row_id));
  CREATE TABLE mcp_tool_outcomes (
    day TEXT NOT NULL, tool TEXT NOT NULL, client TEXT NOT NULL, surface TEXT NOT NULL,
    outcome TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, tool, client, surface, outcome, reason));
`;
const MEMBER_DDL = `
  CREATE TABLE memory_read_member_outcomes (
    day TEXT NOT NULL, operation TEXT NOT NULL, member TEXT NOT NULL, role TEXT NOT NULL,
    outcome TEXT NOT NULL, code TEXT NOT NULL DEFAULT '',
    calls INTEGER NOT NULL DEFAULT 0, total_ms INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (day, operation, member, role, outcome, code));
`;
const TELEMETRY_DDL = `
  CREATE TABLE session_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, event TEXT NOT NULL,
    details_json TEXT NOT NULL DEFAULT '{}', created_at TEXT DEFAULT (datetime('now')));
`;

// ── Fixtures: CTM's injection ledger, the transcript it joins, and the judge's labels ─────────────
//
// The uptake section reads CTM's OWN base database (the same one `plan_telemetry` reads) and joins each
// receipt to its provider transcript. A LEASED-DEAD CTM is never enough here — the section needs rows —
// so the whole test file points `--injections` at this fixture ledger, which is also what keeps every
// run in this file off the live ~/.memda database (the file's own contract, above).
const LEDGER_DDL = `
  CREATE TABLE memory_injections (
    receipt_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt_id TEXT NOT NULL,
    client TEXT NOT NULL, arm TEXT NOT NULL, outcome TEXT NOT NULL,
    carrier_stage TEXT NOT NULL DEFAULT '', job_kind TEXT,
    note_ids_json TEXT NOT NULL DEFAULT '[]', ranks_json TEXT NOT NULL DEFAULT '[]',
    scores_json TEXT NOT NULL DEFAULT '[]', notice_chars INTEGER NOT NULL DEFAULT 0,
    elapsed_ms INTEGER NOT NULL DEFAULT 0, holdout_u REAL, at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER);
  CREATE TABLE transcript_files (
    agent_session_id TEXT, ctm_session_id TEXT, jsonl_path TEXT);
`;
// The judge's own ledger (`judge_agreement`): only the five columns the section reads.
const JUDGMENT_DDL = `
  CREATE TABLE memory_judgments (
    receipt_id TEXT NOT NULL, note_id TEXT NOT NULL, judge TEXT NOT NULL DEFAULT 'model',
    relevance TEXT, usage TEXT, rubric_version INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (receipt_id, note_id, judge));
`;
// The one distinctive token each note carries, and the turn that does (or does not) echo it. These are
// SYNTHETIC identifiers — no real path, no owner text.
const NOTE_K1 = 'src/deploy/rack7-slot4.md';
const NOTE_K2 = 'src/soak/window-open.md';
const NOTE_K4 = 'src/keys/rotate-deploy-key.sh';
// Every planted note was first seen 25h before its injection, so its age stratum is `d1to7`
// whatever the host's local timezone does to a naive timestamp.
const NOTE_FIRST_SEEN = '2026-11-13T09:00:00Z';

/** The provider transcript the fixture ledger joins: four turns, two of them echoing a note token. */
function createTranscriptFixture(file) {
  const line = (entry) => `${JSON.stringify(entry)}\n`;
  fs.writeFileSync(file, [
    line({ type: 'user', promptId: 'p1', message: { content: 'handle the release checklist' } }),
    line({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Reading the checklist.' },
      { type: 'tool_use', name: 'Read', input: { file_path: NOTE_K1 } },
    ] } }),
    line({ type: 'user', promptId: 'p2', message: { content: 'when does the soak window open' } }),
    line({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Checking the schedule.' },
      { type: 'tool_use', name: 'Bash', input: { command: `cat ${NOTE_K2}` } },
    ] } }),
    line({ type: 'user', promptId: 'p3', message: { content: 'anything else to look at' } }),
    line({ type: 'assistant', message: { content: [
      { type: 'text', text: 'Nothing further.' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'README.md' } },
    ] } }),
    line({ type: 'user', promptId: 'p4', message: { content: 'and the rotation' } }),
    line({ type: 'assistant', message: { content: [
      { type: 'tool_use', name: 'Bash', input: { command: `bash ${NOTE_K4}` } },
    ] } }),
    line({ type: 'user', promptId: 'p5', message: { content: 'thanks' } }),
  ].join(''), { mode: 0o600 });
  return file;
}

/** CTM's ledger fixture: four delivered turns and one shadow sibling, all in the SINCE window. */
function createLedgerFixture(file, transcriptPath) {
  const db = new Database(file);
  db.exec(LEDGER_DDL);
  const row = db.prepare(`INSERT INTO memory_injections
    (receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
     note_ids_json, ranks_json, scores_json, notice_chars, elapsed_ms, holdout_u, at_ms, updated_at_ms)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  const at = (hour) => Date.parse(`2026-11-14T${String(hour).padStart(2, '0')}:00:00Z`);
  const delivered = (receipt, promptId, noteId, hour) => row.run(
    receipt, 's1', promptId, 'claude', 'inject', 'delivered', 'note', 'chat', JSON.stringify([noteId]),
    JSON.stringify([1]), JSON.stringify([0.9]), 120, 30, 0.5, at(hour), at(hour),
  );
  delivered('rcpt-1', 'p1', 'k1', 10);
  delivered('rcpt-2', 'p2', 'k2', 11);
  delivered('rcpt-3', 'p3', 'k3', 12);
  delivered('rcpt-4', 'p4', 'k4', 13);
  // The CONTROL arm: the same pipeline picked a note for a turn the agent never saw it on.
  row.run('rcpt-9', 's1', 'p5', 'claude', 'shadow', 'selected', 'note', 'chat', JSON.stringify(['k3']),
    JSON.stringify([1]), JSON.stringify([0.4]), 120, 30, 0.5, at(14), at(14));
  db.prepare('INSERT INTO transcript_files (agent_session_id, ctm_session_id, jsonl_path) VALUES (?,?,?)')
    .run('s1', 's1', transcriptPath);
  db.close();
  return file;
}

/**
 * The brain fixture the uptake section reads: four canonical notes (two carrying a distinctive token the
 * fixture turn echoes) plus the judge's rubric-4 labels that fill all four agreement cells.
 */
function createUptakeBrainFixture(file) {
  const db = new Database(file);
  db.exec(BRAIN_DDL + JUDGMENT_DDL);
  const note = (id, body) => db.prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    id, 'c', 's', 'p', 'o', NOTE_FIRST_SEEN, NOTE_FIRST_SEEN, 'active', 'agent-memory',
    JSON.stringify({ agent_memory: { type: 'fact', summary: `note ${id}`, body } }),
  );
  note('k1', `Read ${NOTE_K1} before shipping.`);
  note('k2', `The soak runbook is ${NOTE_K2}.`);
  // Carries NO distinctive token: this is the note whose delivered record cannot be echoed, so it is the
  // `judge_only` / `neither` half of the agreement table (and the whole of the control arm).
  note('k3', 'Owner prefers a short changelog entry.');
  note('k4', `Rotate the key with ${NOTE_K4}.`);
  const judged = db.prepare('INSERT INTO memory_judgments (receipt_id, note_id, judge, relevance, usage, rubric_version) VALUES (?,?,?,?,?,?)');
  // uptake + judge agree / disagree / disagree / agree — one row per agreement cell.
  judged.run('rcpt-1', 'k1', 'model', 'relevant', 'used', 4);
  judged.run('rcpt-2', 'k2', 'model', 'partial', 'ignored', 4);
  judged.run('rcpt-3', 'k3', 'model', 'irrelevant', 'used', 4);
  judged.run('rcpt-4', 'k4', 'model', 'irrelevant', 'ignored', 4);
  // A rubric-3 row: below the agreement floor, so it must never be counted.
  judged.run('rcpt-9', 'k3', 'model', 'relevant', 'used', 3);
  db.close();
  return file;
}

// Only ids already stored in these ledgers appear anywhere below — no memory content.
const PEER = 'peer-a';
const HOME = 'home-b';
const LOCAL = 'local-x';
const HUB = 'hub-1';

function createBrainFixture(file, { withMemberLedger, withSupervisorProbe = false }) {
  const db = new Database(file);
  db.exec(withMemberLedger ? BRAIN_DDL + MEMBER_DDL : BRAIN_DDL);
  const memory = db.prepare('INSERT INTO memories (id, source, content, timestamp) VALUES (?,?,?,?)');
  memory.run('m1', 'note', 'body', '2026-11-14');
  memory.run('m2', 'note', 'body', '2026-11-14');
  memory.run('m3', 'note', 'body', '2026-11-14');
  const knowledge = db.prepare(`INSERT INTO knowledge
    (id, category, subject, predicate, object, first_seen, last_confirmed, status, extraction_method, metadata_json)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  const meta = (policyVersion) => JSON.stringify({ agent_memory: { policy_version: policyVersion } });
  knowledge.run('k1', 'c', 's', 'p', 'o', '2026-11-01', '2026-11-15 21:55:00', 'active', 'memory-file', null);
  knowledge.run('k2', 'c', 's', 'p', 'o', '2026-11-01', '2026-11-10 10:00:00', 'active', 'memory-file', null);
  knowledge.run('k3', 'c', 's', 'p', 'o', '2026-11-01', '2026-11-15 22:08:00', 'active', 'agent-memory', meta(2));
  knowledge.run('k4', 'c', 's', 'p', 'o', '2026-11-01', '2026-11-09 09:00:00', 'active', 'agent-memory', meta(1));
  knowledge.run('k5', 'c', 's', 'p', 'o', '2026-11-01', '2026-11-09 09:00:00', 'superseded', 'memory-file', null);
  db.prepare('INSERT INTO brain_local_identity (id, instance_id) VALUES (1, ?)').run(LOCAL);
  db.prepare('INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?,?)').run(LOCAL, 936125);
  db.prepare('INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?,?)').run(HUB, 1261903);
  const clock = db.prepare('INSERT INTO brain_row_clock (table_name, row_id, updated_at, origin_instance_id) VALUES (?,?,?,?)');
  clock.run('knowledge', 'k1', '2026-11-15', HUB);
  clock.run('knowledge', 'k2', '2026-11-15', LOCAL);
  clock.run('knowledge', 'k5', '2026-11-15', HUB);
  const outcome = db.prepare('INSERT INTO mcp_tool_outcomes (day,tool,client,surface,outcome,reason,calls,total_ms) VALUES (?,?,?,?,?,?,?,?)');
  outcome.run('2026-11-14', 'memda_memory_recall', 'claude', 'automatic', 'ok', '', 3, 300);
  outcome.run('2026-11-14', 'memda_memory_recall', 'claude', 'automatic', 'empty', 'no_candidates', 1, 2);
  // BEFORE the window: must never be counted (the 99 calls would swamp the seeded 4).
  outcome.run('2026-11-01', 'memda_memory_recall', 'claude', 'automatic', 'ok', '', 99, 9900);
  outcome.run('2026-11-14', 'search_memories', 'claude', 'explicit', 'ok', '', 2, 90);
  // A memory-family-adjacent tool OUTSIDE the explicit-read list: must never be counted.
  outcome.run('2026-11-14', 'memda_slack_search', 'claude', 'explicit', 'ok', '', 7, 7);
  if (withSupervisorProbe) {
    // The supervisor's readiness probe is not usage (~17,000 calls a day
    // per machine). It is the SAME tool on the SAME surface, tagged client `supervisor`, so the
    // CLIENT is the only thing that separates the probe from a real caller's read.
    outcome.run('2026-11-14', 'search_memories', 'supervisor', 'explicit', 'ok', '', 17000, 17000);
    // …and a tool the PROBE alone called: its row must not surface as a zero-call tool row either.
    outcome.run('2026-11-14', 'memda_lookup_context', 'supervisor', 'explicit', 'ok', '', 4, 8);
  }
  if (withMemberLedger) {
    const member = db.prepare('INSERT INTO memory_read_member_outcomes (day,operation,member,role,outcome,code,calls,total_ms) VALUES (?,?,?,?,?,?,?,?)');
    member.run('2026-11-14', 'search_memories', PEER, 'peer', 'ok', '', 2, 80);
    member.run('2026-11-14', 'search_memories', HOME, 'home', 'refused', 'internal_caller_proof_required', 1, 6);
    // BEFORE the window: the member section is day-bounded like the others, so these 50 calls never count.
    member.run('2026-11-01', 'search_memories', PEER, 'peer', 'ok', '', 50, 500);
  }
  db.close();
  return file;
}

function createTelemetryFixture(file, { withScopeVerdicts = true } = {}) {
  const db = new Database(file);
  db.exec(TELEMETRY_DDL);
  const insert = db.prepare('INSERT INTO session_diagnostics (session_id,event,details_json,created_at) VALUES (?,?,?,?)');
  const attempt = (details, createdAt) => insert.run('s1', 'agent-memory-attempt', JSON.stringify(details), createdAt);
  attempt({ status: 'ok', client: 'ctm', elapsed_ms: 100 }, '2026-11-14 22:03:00');
  attempt({ status: 'ok', client: 'ctm', elapsed_ms: 200 }, '2026-11-14 22:04:00');
  attempt({
    status: 'degraded',
    reason: 'recall_degraded',
    client: 'ctm',
    elapsed_ms: 1500,
    backend_codes: ['member_deadline'],
    observation: { omission_counts: { binding_path_unproven: 50 } },
  }, '2026-11-14 22:05:00');
  // BEFORE the window, and a different event: neither may be counted.
  attempt({ status: 'ok', client: 'ctm', elapsed_ms: 1 }, '2026-11-01 10:00:00');
  insert.run('s1', 'other-event', JSON.stringify({ status: 'ok' }), '2026-11-14 22:06:00');
  if (withScopeVerdicts) {
    // CTM's OWN scope verdicts — `memory_repository_reason: null` means an id WAS produced.
    const scope = (details, createdAt) => insert.run('s1', 'agent-memory-scope', JSON.stringify(details), createdAt);
    scope({ ok: true, memory_repository_reason: null }, '2026-11-14 22:10:00');
    scope({ ok: true, memory_repository_reason: null }, '2026-11-14 22:11:00');
    scope({ ok: true, memory_repository_reason: 'repository_binding_unproved' }, '2026-11-14 22:12:00');
    scope({ ok: true, memory_repository_reason: 'repository_binding_unproved' }, '2026-11-14 22:13:00');
    scope({ ok: true, memory_repository_reason: 'repository_remote_unavailable' }, '2026-11-14 22:14:00');
    // A verdict from before this change (or from an answer with no registration in play): no portable field,
    // so it is neither resolved nor unresolved.
    scope({ ok: true }, '2026-11-14 22:15:00');
    // BEFORE the window: never counted.
    scope({ ok: true, memory_repository_reason: null }, '2026-11-01 10:00:00');
  }
  db.close();
  return file;
}

function runCli(args) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
}

// Every CLI run is pinned to the LEASED dead port, so no test can ever dial a real CTM — and to the
// fixture LEDGER, so no run resolves CTM's data directory and reads the live ~/.memda database either.
// `--injections` is the report's own flag for CTM's base db; `plan_telemetry` and `uptake` both read it,
// and both degrade to their closed `{unavailable}` shapes on this minimal fixture schema.
function runReportCli(args) {
  return runCli([...args, '--ctm', CTM_BASE, '--injections', fixturePaths.ledger]);
}

const fixturePaths = {};

before(() => {
  fixturePaths.brain = createBrainFixture(path.join(TMP_ROOT, 'brain.db'), { withMemberLedger: true, withSupervisorProbe: true });
  fixturePaths.olderBrain = createBrainFixture(path.join(TMP_ROOT, 'brain-older.db'), { withMemberLedger: false });
  fixturePaths.telemetry = createTelemetryFixture(path.join(TMP_ROOT, 'telemetry.db'));
  fixturePaths.telemetryWithoutScope = createTelemetryFixture(
    path.join(TMP_ROOT, 'telemetry-no-scope.db'), { withScopeVerdicts: false },
  );
  fixturePaths.missingTelemetry = path.join(TMP_ROOT, 'absent-dir', 'telemetry.db');
  fixturePaths.transcript = createTranscriptFixture(path.join(TMP_ROOT, 'transcript-s1.jsonl'));
  fixturePaths.ledger = createLedgerFixture(path.join(TMP_ROOT, 'ctm-ledger.db'), fixturePaths.transcript);
  fixturePaths.uptakeBrain = createUptakeBrainFixture(path.join(TMP_ROOT, 'brain-uptake.db'));
});

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

describe('memory-usage-report: the report sections', () => {
  it('buildReport returns every section with the seeded numbers', () => {
    const report = buildReport({ brainDb: fixturePaths.brain, telemetryDb: fixturePaths.telemetry, since: SINCE });

    assert.deepEqual(Object.keys(report).sort(), TOP_LEVEL_KEYS);
    assert.equal(report.since, SINCE);
    assert.match(report.generated_at, /^\d{4}-\d{2}-\d{2}T/);

    assert.deepEqual(report.identity, {
      brain_path: fixturePaths.brain,
      instance_id: LOCAL,
      memories: 3,
      knowledge: 5,
    });

    // The 2026-11-01 row (99 calls) is outside the window and is not counted.
    assert.deepEqual(report.automatic_recall.rows, [
      { day: '2026-11-14', outcome: 'ok', reason: '', calls: 3, avg_ms: 100 },
      { day: '2026-11-14', outcome: 'empty', reason: 'no_candidates', calls: 1, avg_ms: 2 },
    ]);
    assert.deepEqual(report.automatic_recall.totals, {
      calls: 4,
      by_outcome: { ok: 3, empty: 1 },
      ok: 3,
      ok_pct: 75,
    });

    // memda_slack_search is explicit but not a memory-read tool.
    // The supervisor's probe rows are split out — the claude read keeps its own
    // numbers (2 calls, avg 45 ms) and the supervisor's 17,000 + 4 calls never enter `total_calls`.
    assert.deepEqual(report.explicit_reads, {
      rows: [{ tool: 'search_memories', outcome: 'ok', reason: '', calls: 2, avg_ms: 45 }],
      total_calls: 2,
      supervisor: { calls: 17004, tools: SUPERVISOR_TOOLS },
    });

    assert.deepEqual(report.member_outcomes, {
      rows: [
        { operation: 'search_memories', member: PEER, role: 'peer', outcome: 'ok', code: '', calls: 2, avg_ms: 40 },
        {
          operation: 'search_memories',
          member: HOME,
          role: 'home',
          outcome: 'refused',
          code: 'internal_caller_proof_required',
          calls: 1,
          avg_ms: 6,
        },
      ],
      total_calls: 3,
    });

    assert.deepEqual(report.replica_position.rows, [
      { origin_instance_id: HUB, max_seq: 1261903 },
      { origin_instance_id: LOCAL, max_seq: 936125 },
    ]);

    // memory_file_origins joins brain_row_clock, so k5 (superseded) drops out and each active
    // memory-file row carries its ORIGIN instance.
    assert.deepEqual(report.recall_stores.knowledge.rows, [
      { extraction_method: 'memory-file', status: 'active', policy_version: null, count: 2, last_confirmed: '2026-11-15 21:55:00' },
      { extraction_method: 'agent-memory', status: 'active', policy_version: 1, count: 1, last_confirmed: '2026-11-09 09:00:00' },
      { extraction_method: 'agent-memory', status: 'active', policy_version: 2, count: 1, last_confirmed: '2026-11-15 22:08:00' },
      { extraction_method: 'memory-file', status: 'superseded', policy_version: null, count: 1, last_confirmed: '2026-11-09 09:00:00' },
    ]);
    assert.equal(report.recall_stores.knowledge.total, 5);
    assert.deepEqual(report.recall_stores.memory_file_origins, {
      rows: [
        { origin_instance_id: HUB, count: 1, last_confirmed: '2026-11-15 21:55:00' },
        { origin_instance_id: LOCAL, count: 1, last_confirmed: '2026-11-10 10:00:00' },
      ],
      total: 2,
    });

    // The pre-window attempt and the non-attempt event are both excluded.
    assert.deepEqual(report.ctm_attempts.rows, [
      { status: 'ok', reason: null, client: 'ctm', count: 2, avg_elapsed_ms: 150 },
      { status: 'degraded', reason: 'recall_degraded', client: 'ctm', count: 1, avg_elapsed_ms: 1500 },
    ]);
    assert.deepEqual(report.ctm_attempts.degraded, [
      { backend_codes: '["member_deadline"]', omission_counts: '{"binding_path_unproven":50}', count: 1 },
    ]);
    assert.equal(report.ctm_attempts.total, 3);

    // CTM's own scope verdicts, in the window, by reason — null reason = resolved. The
    // pre-window verdict and the verdict with no portable field are both excluded.
    assert.deepEqual(report.registration, {
      source: 'ctm-scope-diagnostics',
      since: SINCE,
      resolved: 2,
      unregistered: { repository_binding_unproved: 2, repository_remote_unavailable: 1 },
      total: 5,
    });

    // No CTM was read here (buildReport's caller owns that one read), so the stalled
    // list is 'not recorded' — while this machine's own version vector still prints.
    assert.deepEqual(report.replication, {
      source: 'ctm:/api/population/status',
      stalled: { unavailable: 'missing' },
      local_version_vector: {
        rows: [
          { origin_instance_id: HUB, max_seq: 1261903 },
          { origin_instance_id: LOCAL, max_seq: 936125 },
        ],
      },
    });
  });

  it('renderText prints one header per section; the CLI prints the same and exits 0', () => {
    const report = buildReport({ brainDb: fixturePaths.brain, telemetryDb: fixturePaths.telemetry, since: SINCE });
    const text = renderText(report);
    const headers = text.match(/^## .*$/gm) || [];
    assert.deepEqual(headers, SECTIONS.map((name) => `## ${name}`));

    const run = runReportCli([
      '--brain', fixturePaths.brain,
      '--telemetry', fixturePaths.telemetry,
      '--since', SINCE,
    ]);
    assert.equal(run.status, 0, run.stderr);
    const cliHeaders = run.stdout.match(/^## .*$/gm) || [];
    assert.deepEqual(cliHeaders, SECTIONS.map((name) => `## ${name}`));
    assert.match(run.stdout, /instance_id\s+local-x/);
    assert.match(run.stdout, /totals: calls=4 ok=3 ok_pct=75/);
    // The two new sections render, and the CTM side of the
    // replication section says 'not recorded' on the leased dead port (never 0).
    assert.match(run.stdout, /resolved: 2/);
    assert.match(run.stdout, /unregistered: repository_binding_unproved=2, repository_remote_unavailable=1/);
    assert.match(run.stdout, /stalled: not recorded \(unreachable\)/);
    assert.match(run.stdout, /local_version_vector:/);
  });

  // The supervisor's readiness probe is not usage. Both halves of the rule are
  // asserted here — the probe's calls are OUT of `total_calls`/`rows`, and they are still reported,
  // on their own line, so nothing is silently dropped.
  it('the supervisor client is excluded from the explicit-tool totals and printed on its own line', () => {
    const report = buildReport({ brainDb: fixturePaths.brain, telemetryDb: fixturePaths.telemetry, since: SINCE });
    assert.deepEqual(report.explicit_reads.total_calls, 2, 'only the claude read counts');
    assert.deepEqual(report.explicit_reads.rows.map((row) => row.tool), ['search_memories']);
    assert.deepEqual(report.explicit_reads.supervisor, {
      calls: 17004,
      tools: SUPERVISOR_TOOLS,
    });

    const text = renderText(report);
    assert.match(text, /^\s+total_calls: 2$/m, 'the totals line carries the claude read alone');
    assert.match(text, new RegExp(`^\\s+supervisor \\(excluded\\): calls=17004 tools=${SUPERVISOR_TOOLS.join(',')}$`, 'm'),
      'the supervisor probe gets its own line, named and counted');
    // The probe's own tool never appears as a zero-call tool row of the explicit table (it is named
    // on the supervisor line above only).
    const section = text.split('## explicit_reads')[1].split('## member_outcomes')[0];
    const table = section.split(/^\s+total_calls:/m)[0];
    assert.ok(!table.includes('memda_lookup_context'), 'the probe-only tool is not a row of the explicit table');
  });

  it('a machine with no recorded scope verdict prints "not recorded", never 0', () => {
    const parsed = buildReport({
      brainDb: fixturePaths.brain,
      telemetryDb: fixturePaths.telemetryWithoutScope,
      since: SINCE,
    });
    assert.deepEqual(parsed.registration, { unavailable: 'not recorded' });
    // The rest of the report still answers.
    assert.equal(parsed.ctm_attempts.total, 3);
  });

  it('the stalled directions CTM reports render beside this machine\'s version vector', async () => {
    const ctm = await readCtmReplication({
      baseUrl: 'http://ctm.invalid:9',
      fetchImpl: async () => ({
        status: 200,
        text: async () => JSON.stringify({
          replication: {
            groups: [{ path: 'brain', peer: PEER, domain: 'default', state: 'stalled', attempts: 4, ok: 1 }],
            stalled: [
              { path: 'brain', peer: PEER, domain: 'default', lastOkAt: '2026-11-12T00:00:00Z', lastCode: 'ECONNREFUSED', lastCause: 'refused' },
              { path: 'knowledge', peer: HOME, domain: 'default', lastOkAt: null, lastCode: 'HTTP_503', lastCause: 'http_5xx' },
              // A direction with nothing to name is dropped rather than rendered as an empty row.
              null,
            ],
          },
        }),
      }),
    });
    assert.equal(ctm.ok, true);
    assert.deepEqual(ctm.stalled, [
      { path: 'brain', peer: PEER, domain: 'default', last_ok_at: '2026-11-12T00:00:00Z', last_code: 'ECONNREFUSED', last_cause: 'refused' },
      { path: 'knowledge', peer: HOME, domain: 'default', last_ok_at: null, last_code: 'HTTP_503', last_cause: 'http_5xx' },
    ]);

    const report = buildReport({
      brainDb: fixturePaths.brain,
      telemetryDb: fixturePaths.telemetry,
      since: SINCE,
      ctm,
    });
    assert.deepEqual(report.replication.stalled.rows, ctm.stalled);
    assert.equal(report.replication.local_version_vector.rows.length, 2, 'the local half still prints');

    const text = renderText(report);
    assert.match(text, /stalled \(ctm:\/api\/population\/status\):/);
    assert.match(text, /stalled total: 2/);
    assert.doesNotMatch(text, /stalled: not recorded/);
  });

  it('every CTM read failure is a fixed reason and never throws', async () => {
    const refusal = await readCtmReplication({ baseUrl: CTM_BASE });
    assert.deepEqual(refusal, { ok: false, reason: 'unreachable' });
    assert.deepEqual(await readCtmReplication({ baseUrl: null }), { ok: false, reason: 'missing' });
    assert.deepEqual(await readCtmReplication({
      baseUrl: 'http://ctm.invalid:9', fetchImpl: async () => ({ status: 500, text: async () => 'boom' }),
    }), { ok: false, reason: 'http_error' });
    assert.deepEqual(await readCtmReplication({
      baseUrl: 'http://ctm.invalid:9', fetchImpl: async () => ({ status: 200, text: async () => 'not json' }),
    }), { ok: false, reason: 'bad_body' });
    assert.deepEqual(await readCtmReplication({
      baseUrl: 'http://ctm.invalid:9', fetchImpl: async () => ({ status: 200, text: async () => '{"ready":true}' }),
    }), { ok: false, reason: 'not recorded' });
    // A hung CTM is abandoned at the report's OWN deadline (no shrunk test-only timeout), and
    // the abandonment is reported, never waited on.
    const hung = await readCtmReplication({
      baseUrl: 'http://ctm.invalid:9',
      fetchImpl: (url, options) => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
    });
    assert.deepEqual(hung, { ok: false, reason: 'unreachable' });
  });

  it('--json carries exactly the eighteen sections, and a brain without the member ledger degrades', () => {
    const run = runReportCli([
      '--brain', fixturePaths.brain,
      '--telemetry', fixturePaths.telemetry,
      '--since', SINCE,
      '--json',
    ]);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    assert.deepEqual(Object.keys(parsed).sort(), TOP_LEVEL_KEYS);
    assert.equal(parsed.member_outcomes.total_calls, 3);

    const older = runReportCli([
      '--brain', fixturePaths.olderBrain,
      '--telemetry', fixturePaths.telemetry,
      '--since', SINCE,
      '--json',
    ]);
    assert.equal(older.status, 0, older.stderr);
    const olderReport = JSON.parse(older.stdout);
    assert.deepEqual(olderReport.member_outcomes, { unavailable: 'table_missing' });
    // The rest of the report still answers: only the one absent table is withheld.
    assert.equal(olderReport.identity.memories, 3);
    assert.equal(olderReport.automatic_recall.totals.calls, 4);
  });

  it('a missing telemetry path degrades ctm_attempts and still exits 0', () => {
    const parsed = buildReport({
      brainDb: fixturePaths.brain,
      telemetryDb: fixturePaths.missingTelemetry,
      since: SINCE,
    });
    assert.deepEqual(parsed.ctm_attempts, { unavailable: 'missing' });
    assert.equal(parsed.identity.memories, 3);

    const run = runReportCli([
      '--brain', fixturePaths.brain,
      '--telemetry', fixturePaths.missingTelemetry,
      '--since', SINCE,
      '--json',
    ]);
    assert.equal(run.status, 0, run.stderr);
    const cliReport = JSON.parse(run.stdout);
    assert.deepEqual(cliReport.ctm_attempts, { unavailable: 'missing' });
  });

  it('no database at all degrades every section and never throws', () => {
    const report = buildReport({ brainDb: null, telemetryDb: null, since: SINCE });
    for (const name of SECTIONS) {
      // `index_hygiene` is dir-driven, not db-driven — with no `--memory-dir` it degrades to its
      // own closed reason rather than the db sections' 'missing'.
      const expected = name === 'index_hygiene' ? { unavailable: 'no memory dir' } : { unavailable: 'missing' };
      assert.deepEqual(report[name], expected, `${name} must degrade`);
    }
    assert.doesNotThrow(() => renderText(report));
  });

  it('a malformed --since is a usage error (exit 2), never a partial report', () => {
    const run = runCli(['--since', '11-10']);
    assert.equal(run.status, 2);
    assert.match(run.stderr, /--since must be a YYYY-MM-DD UTC day/);
  });

  it('every open is read-only — the fixtures are byte-identical afterwards, and a write is refused', () => {
    const before = fs.statSync(fixturePaths.brain);
    const beforeTelemetry = fs.statSync(fixturePaths.telemetry);

    buildReport({ brainDb: fixturePaths.brain, telemetryDb: fixturePaths.telemetry, since: SINCE });
    renderText(buildReport({ brainDb: fixturePaths.brain, telemetryDb: fixturePaths.telemetry, since: SINCE }));
    const run = runReportCli([
      '--brain', fixturePaths.brain,
      '--telemetry', fixturePaths.telemetry,
      '--since', SINCE,
      '--json',
    ]);
    assert.equal(run.status, 0, run.stderr);

    const after = fs.statSync(fixturePaths.brain);
    const afterTelemetry = fs.statSync(fixturePaths.telemetry);
    assert.equal(after.size, before.size, 'the brain fixture must not grow or shrink');
    assert.equal(after.mtimeMs, before.mtimeMs, 'the brain fixture mtime must not move');
    assert.equal(afterTelemetry.size, beforeTelemetry.size);
    assert.equal(afterTelemetry.mtimeMs, beforeTelemetry.mtimeMs);

    const db = openReadonly(fixturePaths.brain);
    try {
      assert.equal(db.readonly, true, 'the handle the report uses must be read-only');
      let refused = null;
      try {
        db.prepare('INSERT INTO brain_vv (origin_instance_id, max_seq) VALUES (?, ?)').run('evil', 1);
      } catch (error) {
        refused = error;
      }
      assert.ok(refused, 'a write through the report\'s handle must be refused');
      assert.match(String(refused.code || refused.message), /SQLITE_READONLY/);
    } finally {
      db.close();
    }
  });
});

// ── The `uptake` section ─────────────────────────────────────────────────────────────────────────
//
// The section is OBSERVATIONAL: the delivered arm against the pipeline's own shadow rows, over a
// FIXTURE ledger and a FIXTURE brain, so the numbers below are read off planted rows and never off the
// live databases. The two tests split the evidence the way the brief does — the CLI end-to-end run
// proving the section's SHAPE and its `observational` flag, and a direct call with the turn
// reader injected proving the agreement table's FOUR CELLS, which needs four planted
// uptake/judge pairs and is therefore stated by construction rather than read out of a transcript.
describe('the observational uptake section', () => {
  const UPTAKE_GENERATED_AT = new Date(Date.parse('2026-11-20T00:00:00Z'));
  const SECTION_KEYS = [
    'window', 'observational', 'arms', 'diff_r_treatment_minus_control', 'by_verdict', 'by_stratum',
    'judge_agreement', 'pull', 'daily', 'floor', 'sampled',
  ].sort();

  it('the JSON report carries sections.uptake with observational:true, and the text render says so', () => {
    const run = runReportCli([
      '--brain', fixturePaths.uptakeBrain,
      '--telemetry', fixturePaths.telemetry,
      '--since', SINCE,
      '--json',
    ]);
    assert.equal(run.status, 0, run.stderr);
    const parsed = JSON.parse(run.stdout);
    const uptake = parsed.uptake;
    assert.deepEqual(Object.keys(uptake).sort(), SECTION_KEYS);
    assert.equal(uptake.observational, true, 'the section never claims a randomised contrast');
    assert.deepEqual(uptake.window, { since: '2026-11-10T00:00:00.000Z', until: uptake.window.until });
    assert.match(uptake.window.until, /^\d{4}-\d{2}-\d{2}T/);

    // TREATMENT is the delivered arm (4 planted rows), CONTROL the shadow arm (1 planted row); all five
    // joined their turn through the PRODUCTION local reader over the fixture transcript.
    assert.equal(uptake.arms.treatment.n, 4);
    assert.equal(uptake.arms.treatment.readable, 4);
    assert.equal(uptake.arms.treatment.unreadable, 0);
    assert.equal(uptake.arms.control.n, 1);
    assert.equal(uptake.sampled.units_used, 5);
    assert.equal(uptake.sampled.turns_read, 5);

    // Every rate is a Wilson interval over its own readable denominator, and the difference carries both
    // its standard error and its unpooled two-proportion interval. The section publishes `ci` on the SAME
    // scale as `rate` (a fraction — the shared leaf's own percent pair is converted at the section
    // boundary; the study's output and its pinned test keep the percent pair), so the point estimate sits
    // in its own interval with no unit conversion.
    for (const arm of ['treatment', 'control']) {
      for (const rate of [uptake.arms[arm].r_uptake, uptake.arms[arm].b_uptake]) {
        assert.deepEqual(Object.keys(rate).sort(), ['ci', 'hit', 'n', 'rate']);
        assert.ok(rate.hit <= rate.n);
        assert.ok(rate.ci.lo >= 0 && rate.ci.hi <= 1, 'the CI is a fraction, like `rate`');
        assert.ok(rate.ci.lo <= rate.rate && rate.rate <= rate.ci.hi, 'the point estimate sits in its own CI');
      }
    }
    // The diff is over PAIRED days only (days where both arms carry units) — the fix for the
    // Simpson-type era confound. Its own object carries the paired-day count and the units on those days.
    assert.deepEqual(Object.keys(uptake.diff_r_treatment_minus_control).sort(),
      ['control_n', 'diff', 'hi', 'lo', 'paired_days', 'se', 'treatment_n']);
    // All five planted rows land on ONE UTC day, and both arms are present on it: 3/4 - 0/1 = 0.75.
    assert.equal(uptake.diff_r_treatment_minus_control.paired_days, 1);
    assert.equal(uptake.diff_r_treatment_minus_control.treatment_n, 4);
    assert.equal(uptake.diff_r_treatment_minus_control.control_n, 1);
    assert.equal(uptake.diff_r_treatment_minus_control.diff, 0.75);

    // The four strata are all present, each with every cell of its own vocabulary — an absent cell would
    // silently drop units from the denominator, so the `yes`/`no` cells are asserted to still add up.
    assert.deepEqual(Object.keys(uptake.by_stratum.in_index).sort(), ['no', 'unknown', 'yes']);
    assert.deepEqual(Object.keys(uptake.by_stratum.summary_cut).sort(), ['no', 'yes']);
    assert.deepEqual(Object.keys(uptake.by_stratum.was_truncated).sort(), ['no', 'yes']);
    assert.deepEqual(Object.keys(uptake.by_stratum.age_bucket).sort(), ['d1to7', 'd7to30', 'gt30d', 'lt1d']);
    assert.equal(uptake.by_stratum.in_index.unknown.n, 4, 'an agent-memory note has no memory-file index');
    assert.equal(uptake.by_stratum.summary_cut.no.n, 4, 'every planted summary is short or terminated');
    assert.equal(uptake.by_stratum.was_truncated.no.n, 4, 'no planted body is truncated');
    assert.equal(uptake.by_stratum.age_bucket.d1to7.n, 4, 'first_seen is 25h before every planted row');
    // A stratum cell is built by the same boundary, so its `ci` is on the `rate` scale too.
    const cellRate = uptake.by_stratum.summary_cut.no.r_uptake;
    assert.ok(cellRate.ci.lo >= 0 && cellRate.ci.hi <= 1, 'a stratum CI is a fraction, like `rate`');

    // The judge's own rubric-4 rows: n is the count of DELIVERED units carrying one (4 of the 5
    // judgment rows — the fifth is rubric 3, below the floor), and the four cells partition n.
    assert.equal(uptake.judge_agreement.n, 4);
    const cells = uptake.judge_agreement;
    assert.equal(cells.both_used + cells.uptake_only + cells.judge_only + cells.neither, cells.n);
    assert.deepEqual(uptake.pull.treatment, { turns: 4, turns_with_pull: 0 });
    assert.deepEqual(uptake.pull.control, { turns: 1, turns_with_pull: 0 });

    // 5 units is far under the floor's 50-delivered-days, and that is `insufficient` — never `ok`,
    // which would read as "the floor was checked and passed".
    assert.deepEqual(uptake.floor, {
      alarm: false, reason: 'no_day_reached_50_delivered', status: 'insufficient',
    });
    // One `daily` row per UTC day in the window; only the planted day carries units, and its rates are
    // read off the READABLE units of each arm (3-of-4 delivered, 0-of-1 shadow).
    const busy = uptake.daily.filter((day) => day.treatment.n || day.control.n);
    assert.deepEqual(busy, [{
      day: '2026-11-14',
      treatment: { n: 4, r_rate: 0.75 },
      control: { n: 1, r_rate: 0 },
    }]);
    assert.ok(uptake.daily.length > 1, 'the window is a multi-day series, not a single row');

    // The text render prints the section and its observability marker, and NOTHING from the notes,
    // prompts or replies — counts and rates only.
    const run2 = runReportCli([
      '--brain', fixturePaths.uptakeBrain,
      '--telemetry', fixturePaths.telemetry,
      '--since', SINCE,
    ]);
    assert.equal(run2.status, 0, run2.stderr);
    const section = run2.stdout.split('## uptake')[1].split('\n## ')[0];
    assert.match(section, /observational: true \(shadow control/);
    assert.match(section, /sampled: 5\/5 units from 5\/5 turns/);
    // The diff line names the paired-day count and prints the difference in PERCENTAGE
    // POINTS, so a small paired set is never read whole and no fraction sits beside a `%`.
    assert.match(section, /R-uptake difference \(treatment - control\): \+75\.0 pts 95% CI \[[^\]]*\] over 1 paired days/);
    assert.ok(!/R-uptake difference \(treatment - control\): 0\.75 /.test(section), 'no fractional diff line survives');
    assert.match(section, /floor: status=insufficient alarm=false/);
    assert.ok(!section.includes(NOTE_K1), 'no note text in the section');
    assert.ok(!section.includes('rcpt-'), 'no ledger ids in the section');
    assert.ok(!section.includes('before shipping'), 'no note body in the section');
  });

  it('judge_agreement counts both_used / uptake_only / judge_only / neither over rubric>=4 rows', async () => {
    // The two turns whose planted action echoes their own note's token score as uptake; the other two do
    // not. Combined with the fixture's judge labels (used / ignored / used / ignored) that is exactly one
    // delivered unit per cell. `readTurn` is the section's own seam, so no transcript is folded here.
    const tokenOf = { 'rcpt-1': NOTE_K1, 'rcpt-2': NOTE_K2 };
    const readTurn = async (unit) => ({
      turn: { prompt_text: 'please handle the release checklist' },
      actions: {
        ok: true,
        text: [],
        tools: tokenOf[unit.receiptId] ? [{ name: 'Bash', input: { command: `cat ${tokenOf[unit.receiptId]}` } }] : [],
      },
    });
    const section = await buildUptakeSection({
      injections: fixturePaths.ledger,
      brainDb: fixturePaths.uptakeBrain,
      since: SINCE,
      generatedAt: UPTAKE_GENERATED_AT,
      readTurn,
    });

    assert.deepEqual(section.judge_agreement, {
      both_used: 1, uptake_only: 1, judge_only: 1, neither: 1, n: 4,
    });
    // The proof that the rubric floor is doing work: the brain holds FIVE judgment rows, and the
    // rubric-3 one is not in the table.
    assert.equal(section.judge_agreement.n, 4);

    // The same four planted units, seen through the rest of the section: 2 of 4 delivered turns used the
    // record, the shadow row did not.
    assert.deepEqual(section.arms.treatment.r_uptake.hit, 2);
    assert.equal(section.arms.treatment.r_uptake.n, 4);
    assert.equal(section.arms.treatment.r_uptake.rate, 0.5);
    assert.equal(section.arms.control.r_uptake.hit, 0);
    assert.equal(section.diff_r_treatment_minus_control.diff, 0.5);
    assert.equal(section.diff_r_treatment_minus_control.paired_days, 1, 'all planted rows share one UTC day');
    assert.equal(section.by_verdict.relevant.n, 1);
    assert.equal(section.by_verdict.partial.n, 1);
    assert.equal(section.by_verdict.irrelevant.n, 2, 'the control arm is never in the treatment verdict split');
    assert.equal(section.by_verdict.unknown.n, 0);
    assert.equal(section.floor.status, 'insufficient');
  });
});

// ── The think tick's capture counts on the checkpoint ────────────────────────────────────────────
//
// This is a capture-count telemetry repair, not report rendering: the checkpoint's `capture` block is
// the answer to "does the background capture ever see an eligible row at all?", so it must hold
// THIS tick's counts and nothing else. The test lives in this owned integration-tier file because the
// only fixture it needs is a real brain, and the brief's unit-tier home for it
// (tests/think-batch-size.test.js) may not require the brain module (tools/tier-placement-lint.js
// classifies such a file as integration). Driven through the loop's own extraction seam, so the
// extractor response is the only variable.
describe('each think tick writes its own capture counts to the checkpoint', () => {
  const brain = require('../brain');
  const think = require('../loops/think');
  const { cloneDb } = require('../tests/helpers/temp-brain-db');
  let dir = null;
  let tick = 0;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mur-think-capture-'));
    cloneDb(dir);
    brain.setOwner('name', 'TestOwner');
  });

  after(() => {
    try { brain.closeDb(); } catch { /* expected: the fixture brain may already be closed by the runner */ }
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const checkpointCapture = () => JSON.parse(brain.getCheckpoint('think').metadata).capture;
  // Each tick needs its own pending row: a processed row is no longer extractable.
  const pendingRow = (suffix) => brain.insertMemory({
    source: 'memda-chat', memory_type: 'observation',
    content: `I prefer tabs over spaces in this repository (${suffix}).`,
    timestamp: `2026-11-19T10:0${tick++}:00.000Z`,
  });

  it('records capture inputs seen, candidates produced and notes recorded per tick', async () => {
    // Tick 1 — an extractor response with no capture candidates at all.
    pendingRow('none');
    await think.runOnce({ extractFn: async () => [] });
    assert.deepEqual(checkpointCapture(), { inputs_seen: 0, candidates_produced: 0, notes_recorded: 0 });

    // Tick 2 — the response carries TWO capture candidates and the planner refuses both (neither names
    // a source): the INPUT count moves while produced/recorded stay at what actually happened. A
    // hardcoded constant cannot satisfy ticks 1 and 2 at once.
    pendingRow('two');
    await think.runOnce({ extractFn: async () => Object.assign([], { _agentMemory: [{}, {}] }) });
    const metadata = JSON.parse(brain.getCheckpoint('think').metadata);
    assert.deepEqual(metadata.capture, { inputs_seen: 2, candidates_produced: 0, notes_recorded: 0 });
    assert.equal(metadata.capture.inputs_seen, metadata.agent_memory.candidates, 'the input count is the fact the agent-memory block already reports');
    assert.equal(metadata.capture.notes_recorded, metadata.agent_memory.captured, 'the recorded count is the commit\'s own captured total');
    assert.equal(metadata.agent_memory.plan_rejected, 2, 'both candidates were refused by the planner');

    // Tick 3 — back to zero: the block is THIS tick's, never carried over.
    pendingRow('reset');
    await think.runOnce({ extractFn: async () => [] });
    assert.deepEqual(checkpointCapture(), { inputs_seen: 0, candidates_produced: 0, notes_recorded: 0 });
  });
});
