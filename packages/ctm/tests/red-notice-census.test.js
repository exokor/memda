'use strict';

// @test-inputs: ../bin/red-notice-census.js

// The cost census script.
//
// The census CLI is exercised IN PROCESS through its real entry point, `main(argv, io)`, with
// in-memory sinks for stdout/stderr: this file is in the unit tier, which may not spawn a child
// process, and `main` returns its exit code instead of calling `process.exit`, so both the printed
// document and the code are asserted directly.
//
// Fixtures are built in this test's own tmpdir: a tiny `core.db` (`program_events`) and
// `usage.db` (`usage_calls`), plus three fix-request files (one legacy `session`, one
// `attempts`, one legacy woken `session`) and one torn file that must be skipped. The `--json`
// document must equal the hand-computed EXPECTED below, and the text output must carry the three
// sections. Two boundary rows pin the window exactly: a delivered notice with no following
// usage never counts as `with_turn`, and a call 301 s after delivery falls outside it while a call
// at exactly 300 s falls inside.
// Both database files are made mode 0444 (and the data dir mode 0555) and the run still
// succeeds and prints the same document — the script opens them read-only, never read-write.
// A further check snapshots the size/mtime of every fixture file before and after a run: the
//   census writes nothing.
//
// The fixtures contain invented ids only. Every read is of a file this test wrote into its own
// os.tmpdir() directory; nothing here touches ~/.memda/data or a port.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const Database = require('better-sqlite3');

const census = require('../bin/red-notice-census');

const SINCE = '2026-11-15';
const UNTIL = '2026-11-16';

let dir;
let dataDir;
let landingRoot;
let requestsDir;

const at = (iso) => Date.parse(iso);

// One `program_events` row. `payload` is {source, reason}, the two keys every read extracts.
function eventRow(id, { reason, source = 'landing', kind = 'attention' }, session, state, createdAt, deliveredAt) {
  return {
    id,
    program_id: 'prog-1',
    target_ctm_session_id: session,
    kind,
    payload_json: JSON.stringify({ source, reason }),
    state,
    last_error: null,
    created_at_ms: at(createdAt),
    delivered_at_ms: deliveredAt === null ? null : at(deliveredAt),
  };
}

// usage_calls with the four context columns the census sums; `ctx` is spread into those columns.
function callRow(callKey, session, ts, { cost, input = 0, cache_read = 0, cache_write_5m = 0, cache_write_1h = 0 }) {
  return {
    call_key: callKey, provider: 'anthropic', session_id: session, agent_id: null, prompt_id: null,
    ts: at(ts), model: 'claude-opus-5-5', input, output: 0, cache_read, cache_write_5m, cache_write_1h,
    reasoning: 0, output_final: 0, basis: 'reported', cost_micros: cost, price_version: 'v1',
    source_file_id: null, line_offset: 0, request_id: null, identity_conflict: 0,
  };
}

const EVENTS = [
  // landing:code_red — 5 rows in the window: two delivered with a turn, one with none, one whose
  // only call is 301 s late, one delivered at exactly 300 s, and one target_gone.
  eventRow(1, { reason: 'landing:code_red' }, 'sA', 'delivered', '2026-11-15T01:00:00Z', '2026-11-15T01:00:10Z'),
  eventRow(2, { reason: 'landing:code_red' }, 'sB', 'delivered', '2026-11-15T02:00:00Z', '2026-11-15T02:00:00Z'),
  eventRow(3, { reason: 'landing:code_red' }, 'sC', 'delivered', '2026-11-15T03:00:00Z', '2026-11-15T03:00:00Z'),
  eventRow(4, { reason: 'landing:code_red' }, 'sD', 'target_gone', '2026-11-15T04:00:00Z', null),
  eventRow(5, { reason: 'landing:code_red' }, 'sE', 'delivered', '2026-11-15T06:00:00Z', '2026-11-15T06:00:00Z'),
  eventRow(6, { reason: 'outcome:reverted' }, 'sA', 'delivered', '2026-11-15T07:00:00Z', '2026-11-15T07:00:00Z'),
  eventRow(7, { reason: 'outcome:landed' }, 'sF', 'delivered', '2026-11-15T08:00:00Z', '2026-11-15T08:00:00Z'),
  // Outside the window: created on the 14th. Must not appear in any section.
  eventRow(8, { reason: 'landing:code_red' }, 'sG', 'delivered', '2026-11-14T23:00:00Z', '2026-11-14T23:00:05Z'),
  // Not a landing attention: source is not 'landing' ...
  eventRow(9, { reason: 'landing:code_red', source: 'program' }, 'sH', 'delivered', '2026-11-15T09:00:00Z', '2026-11-15T09:00:05Z'),
  // ... and kind is not 'attention'.
  eventRow(10, { reason: 'landing:code_red', kind: 'lane.message' }, 'sI', 'delivered', '2026-11-15T10:00:00Z', '2026-11-15T10:00:05Z'),
];

const CALLS = [
  // sA: two calls inside the first code_red window (01:00:10 -> 01:05:10), one inside the
  // outcome:reverted window (07:00:00 -> 07:05:00).
  callRow('sA-1', 'sA', '2026-11-15T01:00:11Z', { cost: 1500000, input: 1000, cache_read: 200000, cache_write_5m: 1000 }),
  callRow('sA-2', 'sA', '2026-11-15T01:01:10Z', { cost: 2000000, input: 2000, cache_read: 297000, cache_write_1h: 1000 }),
  callRow('sA-3', 'sA', '2026-11-15T07:00:05Z', { cost: 500000, input: 100000 }),
  // sC: 301 s after its delivery — OUTSIDE the 5-min window (the boundary is inclusive at 300 s).
  callRow('sC-1', 'sC', '2026-11-15T03:05:01Z', { cost: 9000000, input: 900000 }),
  // sE: exactly 300 s after delivery — INSIDE the window.
  callRow('sE-1', 'sE', '2026-11-15T06:05:00Z', { cost: 3000000, input: 400000 }),
  // The fixer sessions of section 3 (spawned: fix-a, fix-b; woken culprit: fix-c).
  callRow('fa-1', 'fix-a', '2026-11-15T05:01:30Z', { cost: 1000000, input: 10000 }),
  callRow('fa-2', 'fix-a', '2026-11-15T05:02:00Z', { cost: 2000000, input: 20000 }),
  callRow('fb-1', 'fix-b', '2026-11-15T06:31:30Z', { cost: 5000000, input: 30000 }),
  callRow('fc-1', 'fix-c', '2026-11-14T20:01:30Z', { cost: 4000000, input: 40000 }),
  callRow('fc-2', 'fix-c', '2026-11-14T20:02:00Z', { cost: 3000000, input: 50000 }),
  callRow('fc-3', 'fix-c', '2026-11-14T20:03:00Z', { cost: 2000000, input: 60000 }),
];

function createDb(file, ddl, rows, insertSql, columns) {
  const db = new Database(file);
  db.exec(ddl);
  const insert = db.prepare(insertSql);
  for (const row of rows) insert.run(...columns.map((column) => row[column]));
  db.close();
}

function buildFixtures() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'red-notice-census-'));
  dataDir = path.join(dir, 'data');
  landingRoot = path.join(dir, 'landing');
  requestsDir = path.join(landingRoot, 'fix-requests');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(requestsDir, { recursive: true });

  const eventColumns = ['id', 'program_id', 'target_ctm_session_id', 'kind', 'payload_json', 'state',
    'last_error', 'created_at_ms', 'delivered_at_ms'];
  const eventTypes = { id: 'integer', created_at_ms: 'integer', delivered_at_ms: 'integer' };
  createDb(
    path.join(dataDir, 'core.db'),
    `create table program_events (${eventColumns.map((column) => `${column} ${eventTypes[column] || 'text'}`).join(', ')})`,
    EVENTS,
    `insert into program_events (${eventColumns.join(',')}) values (${eventColumns.map(() => '?').join(',')})`,
    eventColumns,
  );

  const callColumns = ['call_key', 'provider', 'session_id', 'agent_id', 'prompt_id', 'ts', 'model',
    'input', 'output', 'cache_read', 'cache_write_5m', 'cache_write_1h', 'reasoning', 'output_final',
    'basis', 'cost_micros', 'price_version', 'source_file_id', 'line_offset', 'request_id',
    'identity_conflict'];
  const callTypes = { ts: 'integer', input: 'integer', output: 'integer', cache_read: 'integer',
    cache_write_5m: 'integer', cache_write_1h: 'integer', reasoning: 'integer', output_final: 'integer',
    cost_micros: 'integer', line_offset: 'integer', identity_conflict: 'integer' };
  createDb(
    path.join(dataDir, 'usage.db'),
    `create table usage_calls (${callColumns.map((column) => `${column} ${callTypes[column] || 'text'}`).join(', ')})`,
    CALLS,
    `insert into usage_calls (${callColumns.join(',')}) values (${callColumns.map(() => '?').join(',')})`,
    callColumns,
  );

  // legacy record: `session: {id, op, at}` — a SPAWN
  fs.writeFileSync(path.join(requestsDir, 'a-code-red.json'), `${JSON.stringify({
    contract: 1, id: 'a-code-red', kind: 'code_red', createdAt: '2026-11-15T05:00:00.000Z',
    session: { id: 'fix-a', op: 'spawn', at: '2026-11-15T05:01:00.000Z' },
  })}\n`);
  // The newer record: `attempts[]` with their own sessionId — an attempt is a spawn whatever its outcome
  fs.writeFileSync(path.join(requestsDir, 'b-main-red.json'), `${JSON.stringify({
    contract: 1, id: 'b-main-red', kind: 'main_red', createdAt: '2026-11-15T06:30:00.000Z',
    attempts: [{ sessionId: 'fix-b', attempt: 1, at: '2026-11-15T06:31:00.000Z', outcome: 'failed', why: 'budget' }],
  })}\n`);
  // legacy record spelling the id as `sessionId`, op `wake` — a WOKEN culprit, never a fixer spawn
  fs.writeFileSync(path.join(requestsDir, 'c-fix-forward.json'), `${JSON.stringify({
    contract: 1, id: 'c-fix-forward', kind: 'fix_forward', createdAt: '2026-11-14T20:00:00.000Z',
    session: { sessionId: 'fix-c', op: 'wake', at: '2026-11-14T20:01:00.000Z' },
  })}\n`);
  // a torn record: skipped and named, never fatal
  fs.writeFileSync(path.join(requestsDir, 'd-torn.json'), '{"contract": 1, "id": "d-torn"\n');
  fs.writeFileSync(path.join(requestsDir, 'notes.txt'), 'not a request\n');
}

function rmFixture() {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
}

/** Run the CLI in process; `io` sinks collect both streams. */
async function run(argv) {
  let out = '';
  let err = '';
  const code = await census.main(argv, {
    stdout: { write: (text) => { out += text; } },
    stderr: { write: (text) => { err += text; } },
  });
  return { code, out, err };
}

/** size+mtime of every regular file under a root, keyed by path. */
function snapshot(root) {
  const seen = {};
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const stat = fs.statSync(full);
        seen[full] = `${stat.size}:${stat.mtimeMs}`;
      }
    }
  };
  walk(root);
  return seen;
}

const EXPECTED = {
  window: { since: at('2026-11-15T00:00:00Z'), until: at('2026-11-16T00:00:00Z') },
  data_dir: null,
  landing_root: null,
  landing_attentions: {
    reasons: [
      { reason: 'landing:code_red', rows: 5, sessions: 5, delivered: 4, target_gone: 1 },
      { reason: 'outcome:landed', rows: 1, sessions: 1, delivered: 1, target_gone: 0 },
      { reason: 'outcome:reverted', rows: 1, sessions: 1, delivered: 1, target_gone: 0 },
    ],
    totals: { rows: 7, sessions: 6, delivered: 6, target_gone: 1 },
  },
  induced_turns: {
    window_ms: 300000,
    upper_bound: true,
    reasons: [
      { reason: 'landing:code_red', delivered: 4, with_turn: 2, calls: 3, usd: 6.5, avg_max_context: 350000 },
      { reason: 'outcome:reverted', delivered: 1, with_turn: 1, calls: 1, usd: 0.5, avg_max_context: 100000 },
    ],
  },
  fixer_attempts: {
    dir: null,
    requests: {
      total: 3,
      by_kind: { code_red: 1, main_red: 1, fix_forward: 1 },
      by_day: { '2026-11-14': 1, '2026-11-15': 2 },
    },
    // All named sessions: fix-a (spawn, 2 calls), fix-b (attempt, 1 call), fix-c (wake, 3 calls).
    sessions: { distinct: 3, with_usage: 3, max_calls: 3, median_calls: 2, total_calls: 6, total_usd: 17 },
    // Spawned fixers only — the woken culprit fix-c (3 calls) is not a fixer attempt.
    fixer_sessions: { distinct: 2, with_usage: 2, max_calls: 2, median_calls: 1.5, total_calls: 3, total_usd: 8 },
    spawns_by_day: { '2026-11-15': 2 },
    spawns_total: 2,
    skipped: null,
  },
};

before(() => {
  buildFixtures();
  EXPECTED.data_dir = dataDir;
  EXPECTED.landing_root = landingRoot;
  EXPECTED.fixer_attempts.dir = requestsDir;
  EXPECTED.fixer_attempts.skipped = [path.join(requestsDir, 'd-torn.json')];
});

after(() => {
  // Restore the modes removes, so the tmpdir can be torn down.
  for (const file of [path.join(dataDir, 'core.db'), path.join(dataDir, 'usage.db')]) {
    if (fs.existsSync(file)) fs.chmodSync(file, 0o644);
  }
  if (fs.existsSync(dataDir)) fs.chmodSync(dataDir, 0o755);
  rmFixture();
});

// -------------------------------------------------------------------------------------------------
// the document
// -------------------------------------------------------------------------------------------------

test('--json carries the three sections with the hand-computed numbers', async () => {
  const { code, out, err } = await run(['--json', '--since', SINCE, '--until', UNTIL,
    '--data-dir', dataDir, '--landing-root', landingRoot]);
  assert.equal(code, 0, `exit code (stderr: ${err})`);
  assert.equal(err, '');
  assert.deepEqual(JSON.parse(out), EXPECTED);
});

test('the default text output carries the three sections and the same numbers', async () => {
  const { code, out } = await run(['--since', SINCE, '--until', UNTIL,
    '--data-dir', dataDir, '--landing-root', landingRoot]);
  assert.equal(code, 0);
  assert.match(out, /section 1 — landing attentions/);
  assert.match(out, /section 2 — induced turns, upper bound \(5-min window after delivery\)/);
  assert.match(out, /section 3 — fixer attempts/);
  // The boundary rows: code_red has 4 delivered notices but only 2 induced a turn, over 3 calls.
  assert.match(out, /landing:code_red\s+5\s+5\s+4\s+1/);
  assert.match(out, /landing:code_red\s+4\s+2\s+3\s+6\.50\s+350000/);
  assert.match(out, /outcome:reverted\s+1\s+1\s+1\s+0\.50\s+100000/);
  assert.match(out, /requests by kind: 3 total — code_red 1, fix_forward 1, main_red 1/);
  assert.match(out, /requests by createdAt day: 2026-11-14 1 {2}2026-11-15 2/);
  assert.match(out, /spawned fixer sessions: 2 distinct, 2 with usage rows; calls max 2 median 1\.5 total 3; usd total 8\.00/);
  assert.match(out, /spawns per UTC day: 2026-11-15 2 {2}\(total 2\)/);
});

test('no --since/--until is an open window (the 14th is then included)', async () => {
  const { code, out } = await run(['--json', '--data-dir', dataDir, '--landing-root', landingRoot]);
  assert.equal(code, 0);
  const doc = JSON.parse(out);
  assert.deepEqual(doc.window, { since: null, until: null });
  // The 14th's code_red row joins, leaving two code_reds on different days.
  const codeRed = doc.landing_attentions.reasons.find((row) => row.reason === 'landing:code_red');
  assert.deepEqual(codeRed, { reason: 'landing:code_red', rows: 6, sessions: 6, delivered: 5, target_gone: 1 });
});

test('--reason selects the reasons section 2 measures', async () => {
  const { code, out } = await run(['--json', '--reason', 'outcome:landed', '--since', SINCE, '--until', UNTIL,
    '--data-dir', dataDir, '--landing-root', landingRoot]);
  assert.equal(code, 0);
  const doc = JSON.parse(out);
  assert.deepEqual(doc.induced_turns.reasons.map((row) => row.reason),
    ['outcome:landed', 'landing:code_red', 'outcome:reverted']);
  // sF has no usage rows at all, so its one delivered notice produced no turn.
  assert.deepEqual(doc.induced_turns.reasons[0],
    { reason: 'outcome:landed', delivered: 1, with_turn: 0, calls: 0, usd: 0, avg_max_context: 0 });
});

// -------------------------------------------------------------------------------------------------
// read-only
// -------------------------------------------------------------------------------------------------

test('both databases mode 0444 — the run still succeeds with the same document', async () => {
  const coreFile = path.join(dataDir, 'core.db');
  const usageFile = path.join(dataDir, 'usage.db');
  fs.chmodSync(coreFile, 0o444);
  fs.chmodSync(usageFile, 0o444);
  try {
    const { code, out, err } = await run(['--json', '--since', SINCE, '--until', UNTIL,
      '--data-dir', dataDir, '--landing-root', landingRoot]);
    assert.equal(code, 0, `exit code (stderr: ${err})`);
    assert.equal(err, '');
    assert.deepEqual(JSON.parse(out), EXPECTED);
  } finally {
    fs.chmodSync(coreFile, 0o644);
    fs.chmodSync(usageFile, 0o644);
  }
});

test('read-only: a run writes no file under the data dir or the landing root', async () => {
  const before = { ...snapshot(dataDir), ...snapshot(landingRoot) };
  const { code } = await run(['--since', SINCE, '--until', UNTIL,
    '--data-dir', dataDir, '--landing-root', landingRoot]);
  assert.equal(code, 0);
  assert.deepEqual({ ...snapshot(dataDir), ...snapshot(landingRoot) }, before);
});

// -------------------------------------------------------------------------------------------------
// failure modes
// -------------------------------------------------------------------------------------------------

test('a missing database file is one line on stderr and exit 2', async () => {
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'red-notice-census-empty-'));
  try {
    const { code, out, err } = await run(['--data-dir', empty, '--landing-root', landingRoot]);
    assert.equal(code, 2);
    assert.equal(out, '');
    assert.equal(err, `missing database file ${path.join(empty, 'core.db')}\n`);
    assert.equal(err.trimEnd().includes('\n'), false, 'one line only');
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});

test('a bad argument is a usage error on stderr and exit 1', async () => {
  const { code, err } = await run(['--since', '11/15', '--data-dir', dataDir, '--landing-root', landingRoot]);
  assert.equal(code, 1);
  assert.equal(err, '--since must be YYYY-MM-DD\n');
});

// -------------------------------------------------------------------------------------------------
// pure pieces
// -------------------------------------------------------------------------------------------------

test('recordSessions reads both id spellings and both record shapes', () => {
  assert.deepEqual(census.recordSessions({ session: { id: 'x', op: 'spawn', at: 'A' } }),
    [{ session_id: 'x', at: 'A', spawn: true }]);
  assert.deepEqual(census.recordSessions({ session: { sessionId: 'y', op: 'wake', at: 'B' } }),
    [{ session_id: 'y', at: 'B', spawn: false }]);
  assert.deepEqual(census.recordSessions({
    attempts: [{ sessionId: 'z', at: 'C', outcome: 'failed' }, { session_id: 'w', at: 'D' }],
  }), [{ session_id: 'z', at: 'C', spawn: true }, { session_id: 'w', at: 'D', spawn: true }]);
  // A live `fixer` stamp whose session is not yet in attempts[] is one spawn, counted once.
  assert.deepEqual(census.recordSessions({ fixer: { sessionId: 'q', at: 'E' } }),
    [{ session_id: 'q', at: 'E', spawn: true }]);
  assert.deepEqual(census.recordSessions({}), []);
});

test('inducedReasons puts --reason first and keeps the defaults once', () => {
  assert.deepEqual(census.inducedReasons([]), ['landing:code_red', 'outcome:reverted']);
  assert.deepEqual(census.inducedReasons(['outcome:reverted', 'gate_failed']),
    ['outcome:reverted', 'gate_failed', 'landing:code_red']);
});
