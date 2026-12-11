'use strict';

// @test-inputs: ../bin/claude-burn-census.js ../bin/claude-burn-census-mix.js

// The `--lanes`
// table M-lanes, the TL-lane router readout. Like its siblings this file drives the CLI IN PROCESS
// through `main(argv, io)` with in-memory sinks (unit tier: no child process), and asserts the printed
// document, the `--json` document and the exit code directly.
//
// A fixture core.db / usage.db pair, built with the REAL `program_lanes` / `program_events`
// columns, holds: lanes of four classes across both tiers (one with a `model_choice_json` that is
// not an object, so it reads as `unknown`), open and ended lanes, a lane with no session at all, one
//   usage row stamped with the provider's own session id (which must fold onto the lane's CTM id), a
//   usage row belonging to no lane, a lane and a settlement created BEFORE the window, `landing.settled`
//   rows in `landed` / `failed` state, an escalation recorded on `model_choice.source`, one recorded by
//   a `lane.stage` event, and one lane whose REPORT merely says the word "escalation" (which must NOT
//   count). EXPECTED below is hand-computed from those rows — the arithmetic is in the comments.
// All THREE verdicts are covered: `insufficient` (< 10 ended economy implementation lanes), `keep`
// (<= 30% escalating) and `narrow` (> 30%).
// PRIVACY: a canary string sits in a lane's `scope_md` and in a report summary, and must appear
// in NO output, text or `--json`.
// Read-only: the fixture files' size and mtime are unchanged by a run, and every DB handle this
// file opens is closed.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const Database = require('better-sqlite3');

const census = require('../bin/claude-burn-census');

const SINCE = '2026-11-10';
// The window's lower bound, in epoch ms: the same calendar day rule `--since` uses.
const SINCE_MS = Date.parse(`${SINCE}T00:00:00Z`);
const NOW_MS = Date.parse('2026-11-16T12:00:00Z');
// 7 days before NOW_MS, in UTC — what `--lanes` defaults its `--since` to.
const DEFAULT_SINCE = '2026-11-09';
const CANARY = 'CANARY-l4n3s-7be1';

let dir;
let dataDir;
let keepDir;
let narrowDir;

// --- fixture schema ------------------------------------------------------------------------------

// The live columns, verbatim from `sqlite3 "file:<data>/core.db?mode=ro" ".schema program_lanes"`.
const PROGRAM_LANES_DDL = `create table program_lanes (
  ticket_id         TEXT PRIMARY KEY,
  program_id        TEXT NOT NULL,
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
  created_at        TEXT NOT NULL, updated_at TEXT NOT NULL, join_state TEXT NOT NULL DEFAULT 'active' CHECK (join_state IN ('joining','active','join_failed')), member_revision INTEGER NOT NULL DEFAULT 1,
  UNIQUE (program_id, slug)
);
create index program_lanes_program on program_lanes(program_id, ended_json);`;

// The live columns, verbatim from `.schema program_events`.
const PROGRAM_EVENTS_DDL = `create table program_events (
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
);
create index program_events_due on program_events(state, next_retry_at_ms);`;

// The census's own tables: only the columns table M-lanes reads (the map it folds a usage row
// through, and the four `program_lanes` lookups share this file).
const CORE_MAP_DDL = `create table program_members (ctm_session_id text primary key, program_id text not null, role text not null);
  create table worker_sessions (ctm_session_id text primary key);
  create table ctm_sessions (id text primary key, title text default '');
  create table agent_sessions (agent_session_id text primary key, ctm_session_id text, provider text default 'claude',
    jsonl_path text default '', provider_resume_id text default '');`;

const USAGE_DDL = `create table usage_calls (
    call_key text primary key, provider text not null, session_id text not null, agent_id text not null default '',
    prompt_id text, ts integer not null, model text, input integer not null, output integer not null,
    cache_read integer not null, cache_write_5m integer not null, cache_write_1h integer not null,
    reasoning integer not null default 0, output_final integer not null, basis text not null default 'record',
    cost_micros integer, price_version text, source_file_id integer not null, line_offset integer not null)`;

// --- fixture builders ---------------------------------------------------------------------------

/** A lane's `model_choice_json`, in the shape `lib/program/lane-model.js` writes. */
const choice = (tier, source) => JSON.stringify({
  tier, model: 'x', route: null, effort: null, reason: 'fixture', source,
});

function openFixture(file, ddl) {
  const db = new Database(file);
  db.exec(ddl);
  return db;
}

/** `core.db`: the real program tables plus the session-id map. */
function makeCore(file, { lanes, events, mappings = [] }) {
  const db = new Database(file);
  db.exec(CORE_MAP_DDL);
  db.exec(PROGRAM_LANES_DDL);
  db.exec(PROGRAM_EVENTS_DDL);
  const addLane = db.prepare('insert into program_lanes (ticket_id,program_id,slug,title,lane_class,'
    + 'why_session,scope_md,source_md,repo_root,ctm_session_id,model_choice_json,ended_json,created_at,updated_at)'
    + ' values (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  for (const lane of lanes) {
    addLane.run(lane.ticket, lane.program || 'prg-fixture', lane.slug, lane.title || lane.slug,
      lane.laneClass, 'multi_wp', lane.scope || `${CANARY} scope`, 'source', '/repo', lane.ctm || null,
      lane.modelChoice, lane.ended === undefined ? null : lane.ended, lane.created || `${SINCE}T01:00:00.000Z`,
      `${SINCE}T01:00:00.000Z`);
  }
  const addEvent = db.prepare('insert into program_events (program_id,target_ctm_session_id,kind,payload_json,'
    + 'state,next_retry_at_ms,created_at_ms) values (?,?,?,?,?,?,?)');
  for (const event of events || []) {
    addEvent.run(event.program || 'prg-fixture', event.target || 'em-session', event.kind,
      JSON.stringify(event.payload), 'delivered', event.at, event.at);
  }
  const addMap = db.prepare('insert into agent_sessions (agent_session_id,ctm_session_id,provider) values (?,?,?)');
  for (const [agent, ctm] of mappings) addMap.run(agent, ctm, 'claude');
  db.close();
}

/** `usage.db`: `calls` is a list of `[session_id, epoch_ms, cost_micros]`. */
function makeUsage(file, calls) {
  const db = new Database(file);
  db.exec(USAGE_DDL);
  const insert = db.prepare('insert into usage_calls (call_key,provider,session_id,agent_id,prompt_id,ts,model,'
    + 'input,output,cache_read,cache_write_5m,cache_write_1h,output_final,cost_micros,source_file_id,line_offset)'
    + ' values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  calls.forEach(([session, ts, micros], index) => insert.run(`k${index}`, 'claude', session, '', null, ts,
    'claude-opus-5-5', 0, 0, 0, 0, 0, 0, micros, 1, index));
  db.close();
}

const landed = (slug, state, at, verdict) => ({
  kind: 'landing.settled', at, payload: { job_id: `job-${slug}-${at}`, state, verdict, reason: 'merge_first', slug },
});
const stage = (payload, at) => ({ kind: 'lane.stage', at, payload });

// --- fixture A: every column, every edge ---------------------------------------------------------

// program_lanes (all created inside the window unless stated):
// design/default 2 lanes: des-1 ended, des-2 open (usage $0.20 + $0.10, 1 landing)
// fanout/economy 2 lanes: fan-1 ended, fan-2 open — BOTH with ctm_session_id NULL, i.e.
// never launched: no session, no $, and no per-lane mean
// implementation/economy 5 lanes: impl-1 ended, impl-2 open, impl-3 ended (no session)
// impl-4 ended, impl-5 open (never ran)
// mechanical/economy 1 lane: mech-1 ended (usage $0.25, no landing)
// risky/unknown 1 lane: risk-1 open, `model_choice_json` not an object
// old-1 created BEFORE the window — excluded
//
// usage (ts inside the window; the last row belongs to no lane)
//   sess-impl-1  1 call  $0.40      sess-impl-2  1 call  $0.10
//   agent-thr-a  1 call  $0.10 (maps to sess-impl-1, so impl-1 is $0.50 over 2 calls)
//   sess-impl-4  3 calls $0.30      sess-des-1   1 call  $0.20
//   sess-des-2   2 calls $0.10      sess-mech-1  1 call  $0.25
//   sess-other   1 call  $9.00 (not a lane — must not appear)   + 1 row before the window (excluded)
//
// => implementation/economy: lanes 5, open 2, ended 3, never_launched 1 (impl-3), $0.90
//    (0.40+0.10+0.30+0.10), $/LAUNCHED lane 0.22 (0.90/4, NOT 0.18 = 0.90/5),
//    calls 6 (2+1+3), calls/lane 1.5 (6/4), landed 3 (impl-1 x2, impl-2 x1), $/landed 0.30,
//    escalated 1 (impl-1's `source:'escalation'`), rate 20%
//    (impl-4's report merely says "escalation" — not counted)
// => design/default: lanes 2, open 1, ended 1, never_launched 0, $0.30, $/lane 0.15, calls 3,
//    calls/lane 1.5, landed 1, $/landed 0.30, escalated 1 (the lane.stage event names des-2), rate 50%
// => fanout/economy: lanes 2, open 1, ended 1, never_launched 2, $0, $/lane null (`-`), calls 0,
//    calls/lane null (`-`), landed 0, escalated 0, rate 0%
// => mechanical/economy: lanes 1, open 0, ended 1, never_launched 0, $0.25, $/lane 0.25, calls 1,
//    calls/lane 1.0, landed 0 -> no $/landed job, escalated 0, rate 0%
// => risky/unknown: lanes 1, open 1, ended 0, never_launched 0, $0, $/lane 0, calls 0, calls/lane 0
// landed 0, escalated 0, rate 0%
// => verdict: 4 launched lanes, 2 of them ended (impl-3 ended
// but never launched, so it is not evidence), 1 launched escalation -> 25%, < 10 ended -> insufficient
const EXPECTED_A = {
  since: SINCE,
  rows: [
    {
      lane_class: 'design', tier: 'default', lanes: 2, open: 1, ended: 1, never_launched: 0, usd: 0.3,
      usd_per_lane: 0.15, calls_per_lane: 1.5, landed_jobs: 1, usd_per_landed_job: 0.3,
      escalated: 1, escalation_rate: 50,
    },
    {
      lane_class: 'fanout', tier: 'economy', lanes: 2, open: 1, ended: 1, never_launched: 2, usd: 0,
      usd_per_lane: null, calls_per_lane: null, landed_jobs: 0, usd_per_landed_job: null,
      escalated: 0, escalation_rate: 0,
    },
    {
      lane_class: 'implementation', tier: 'economy', lanes: 5, open: 2, ended: 3, never_launched: 1,
      usd: 0.9, usd_per_lane: 0.22, calls_per_lane: 1.5, landed_jobs: 3, usd_per_landed_job: 0.3,
      escalated: 1, escalation_rate: 20,
    },
    {
      lane_class: 'mechanical', tier: 'economy', lanes: 1, open: 0, ended: 1, never_launched: 0,
      usd: 0.25, usd_per_lane: 0.25, calls_per_lane: 1, landed_jobs: 0, usd_per_landed_job: null,
      escalated: 0, escalation_rate: 0,
    },
    {
      lane_class: 'risky', tier: 'unknown', lanes: 1, open: 1, ended: 0, never_launched: 0, usd: 0,
      usd_per_lane: 0, calls_per_lane: 0, landed_jobs: 0, usd_per_landed_job: null,
      escalated: 0, escalation_rate: 0,
    },
  ],
  verdict: {
    row: 'economy_implementation', lanes: 4, ended: 2, escalation_rate: 25, verdict: 'insufficient',
  },
};

function buildFixtureA() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-lanes-'));
  dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const endedJson = JSON.stringify({ at: `${SINCE}T09:00:00.000Z`, by: 'em', outcome: 'completed', reason: 'done' });
  makeCore(path.join(dataDir, 'core.db'), {
    mappings: [['agent-thr-a', 'sess-impl-1']],
    lanes: [
      { ticket: 'lane-des-1', slug: 'des-1', laneClass: 'design', ctm: 'sess-des-1', modelChoice: choice('default', 'rule'), ended: endedJson },
      { ticket: 'lane-des-2', slug: 'des-2', laneClass: 'design', ctm: 'sess-des-2', modelChoice: choice('default', 'rule') },
      // A class whose lanes never launched: the launch produced no session at all.
      { ticket: 'lane-fan-1', slug: 'fan-1', laneClass: 'fanout', ctm: null, modelChoice: choice('economy', 'rule'), ended: endedJson },
      { ticket: 'lane-fan-2', slug: 'fan-2', laneClass: 'fanout', ctm: null, modelChoice: choice('economy', 'rule') },
      { ticket: 'lane-impl-1', slug: 'impl-1', laneClass: 'implementation', ctm: 'sess-impl-1', modelChoice: choice('economy', 'escalation'), ended: endedJson, scope: `${CANARY} implementation scope` },
      { ticket: 'lane-impl-2', slug: 'impl-2', laneClass: 'implementation', ctm: 'sess-impl-2', modelChoice: choice('economy', 'rule') },
      { ticket: 'lane-impl-3', slug: 'impl-3', laneClass: 'implementation', ctm: null, modelChoice: choice('economy', 'em_override'), ended: endedJson },
      { ticket: 'lane-impl-4', slug: 'impl-4', laneClass: 'implementation', ctm: 'sess-impl-4', modelChoice: choice('economy', 'rule'), ended: endedJson },
      { ticket: 'lane-impl-5', slug: 'impl-5', laneClass: 'implementation', ctm: 'sess-impl-5', modelChoice: choice('economy', 'rule') },
      { ticket: 'lane-mech-1', slug: 'mech-1', laneClass: 'mechanical', ctm: 'sess-mech-1', modelChoice: choice('economy', 'rule'), ended: endedJson },
      { ticket: 'lane-risk-1', slug: 'risk-1', laneClass: 'risky', ctm: 'sess-risk-1', modelChoice: '"not-an-object"' },
      { ticket: 'lane-old-1', slug: 'old-1', laneClass: 'implementation', ctm: 'sess-old-1', modelChoice: choice('economy', 'rule'), created: '2026-11-01T00:00:00.000Z' },
    ],
    events: [
      landed('impl-1', 'landed', SINCE_MS + 3600000, 'ADMITTED'),
      landed('impl-1', 'landed', SINCE_MS + 7200000, 'PASS'),
      landed('impl-2', 'landed', SINCE_MS + 3600000, 'ADMITTED'),
      landed('impl-3', 'failed', SINCE_MS + 3600000, 'REJECTED'),
      landed('des-1', 'landed', SINCE_MS + 3600000, 'ADMITTED'),
      landed('old-1', 'landed', SINCE_MS - 86400000, 'ADMITTED'), // before the window: excluded
      // An escalation the router recorded: the structural `reason` carries the word.
      stage({ reason: 'economy_escalation', trigger: 'T1', lane: 'des-2', model: 'tl_default' }, SINCE_MS + 1000),
      // ...and a REPORT that merely says the word, on a lane that escalated no other way: not counted.
      stage({ slug: 'impl-4', stage: 'working', report: { state: 'progress', summary: 'no escalation needed' } }, SINCE_MS + 2000),
      // A `lane.stage` outside the window, naming a lane that is in it: excluded.
      stage({ reason: 'economy_escalation', lane: 'impl-2' }, SINCE_MS - 86400000),
    ],
  });
  makeUsage(path.join(dataDir, 'usage.db'), [
    ['sess-impl-1', SINCE_MS + 1000, 400000],
    ['agent-thr-a', SINCE_MS + 2000, 100000],
    ['sess-impl-2', SINCE_MS + 3000, 100000],
    ['sess-impl-4', SINCE_MS + 4000, 100000],
    ['sess-impl-4', SINCE_MS + 5000, 100000],
    ['sess-impl-4', SINCE_MS + 6000, 100000],
    ['sess-des-1', SINCE_MS + 7000, 200000],
    ['sess-des-2', SINCE_MS + 8000, 50000],
    ['sess-des-2', SINCE_MS + 9000, 50000],
    ['sess-mech-1', SINCE_MS + 10000, 250000],
    ['sess-other', SINCE_MS + 11000, 9000000],
    ['sess-impl-1', SINCE_MS - 86400000, 7000000], // before the window: excluded
  ]);
}

/** Fixtures B and C: `count` economy implementation lanes, `escalated` of them escalated. */
function buildVerdictFixture(target, count, escalated, ended) {
  fs.mkdirSync(target, { recursive: true });
  const ends = ended === undefined ? count : ended;
  const lanes = [];
  for (let index = 0; index < count; index += 1) {
    lanes.push({
      ticket: `lane-v-${index}`, slug: `v-${index}`, laneClass: 'implementation', ctm: `sess-v-${index}`,
      modelChoice: choice('economy', index < escalated ? 'escalation' : 'rule'),
      ended: index < ends ? JSON.stringify({ at: `${SINCE}T09:00:00.000Z`, outcome: 'completed' }) : null,
    });
  }
  makeCore(path.join(target, 'core.db'), { lanes, events: [] });
  makeUsage(path.join(target, 'usage.db'), lanes.map((lane) => [lane.ctm, SINCE_MS + 1000, 100000]));
}

// --- helpers ------------------------------------------------------------------------------------

function runCensus(args) {
  const stdout = [];
  const stderr = [];
  return census.main(args, {
    stdout: { write: (chunk) => { stdout.push(chunk); return true; } },
    stderr: { write: (chunk) => { stderr.push(chunk); return true; } },
  }).then((code) => ({ code, stdout: stdout.join(''), stderr: stderr.join('') }));
}

const lanesArgs = (dataDirectory, extra = []) => ['--lanes', '--since', SINCE, '--data-dir', dataDirectory,
  '--now-ms', String(NOW_MS), ...extra];

function snapshotFiles(directory) {
  const seen = {};
  for (const name of fs.readdirSync(directory).sort()) {
    const stat = fs.statSync(path.join(directory, name));
    seen[name] = `${stat.size}:${stat.mtimeMs}`;
  }
  return seen;
}

before(() => {
  buildFixtureA();
  keepDir = path.join(dir, 'keep');
  narrowDir = path.join(dir, 'narrow');
  buildVerdictFixture(keepDir, 12, 2); // 16.7% escalating, 12 ended -> keep
  buildVerdictFixture(narrowDir, 12, 5); // 41.7% escalating, 12 ended -> narrow
});
after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

// The document

test('--lanes --json equals the hand-computed table', async () => {
  const result = await runCensus(lanesArgs(dataDir, ['--json']));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), { L_lanes: EXPECTED_A });
});

test('--lanes prints one LANE row per class x tier, then the verdict line', async () => {
  const result = await runCensus(lanesArgs(dataDir));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^M_lanes {2}since=2026-11-10 {2}lanes=11$/m);
  assert.match(result.stdout, /^LANE design default lanes=2 open=1 ended=1 never_launched=0 usd=0\.3 usd_per_lane=0\.15 calls_per_lane=1\.5 landed_jobs=1 usd_per_landed_job=0\.3 escalated=1 escalation_rate=50%$/m);
  assert.match(result.stdout, /^LANE fanout economy lanes=2 open=1 ended=1 never_launched=2 usd=0 usd_per_lane=- calls_per_lane=- landed_jobs=0 usd_per_landed_job=- escalated=0 escalation_rate=0%$/m);
  assert.match(result.stdout, /^LANE implementation economy lanes=5 open=2 ended=3 never_launched=1 usd=0\.9 usd_per_lane=0\.22 calls_per_lane=1\.5 landed_jobs=3 usd_per_landed_job=0\.3 escalated=1 escalation_rate=20%$/m);
  assert.match(result.stdout, /^LANE mechanical economy lanes=1 open=0 ended=1 never_launched=0 usd=0\.25 usd_per_lane=0\.25 calls_per_lane=1 landed_jobs=0 usd_per_landed_job=- escalated=0 escalation_rate=0%$/m);
  assert.match(result.stdout, /^LANE risky unknown lanes=1 open=1 ended=0 never_launched=0 usd=0 usd_per_lane=0 calls_per_lane=0 landed_jobs=0 usd_per_landed_job=- escalated=0 escalation_rate=0%$/m);
  assert.match(result.stdout, /^economy_implementation lanes=4 escalation_rate=25% verdict=insufficient$/m);
});

test('two runs are byte-identical', async () => {
  const first = await runCensus(lanesArgs(dataDir));
  const second = await runCensus(lanesArgs(dataDir));
  assert.equal(first.stdout, second.stdout);
});

test('--lanes needs no --since (7 days before the pinned clock) and takes --since as given', async () => {
  const defaults = await runCensus(['--lanes', '--data-dir', dataDir, '--now-ms', String(NOW_MS), '--json']);
  assert.equal(defaults.code, 0, defaults.stderr);
  assert.equal(JSON.parse(defaults.stdout).L_lanes.since, DEFAULT_SINCE);
  assert.equal(census.parseArgs(['--lanes']).lanes, true, '--lanes is parsed on its own');
  assert.equal(census.parseArgs(['--lanes', '--since', SINCE]).since, SINCE);
});

test('a window that excludes every lane still prints the table and a verdict row', async () => {
  // The same fixture, --since after every lane was created: no rows, and reads `insufficient`.
  const result = await runCensus(['--lanes', '--since', '2026-12-01', '--data-dir', dataDir,
    '--now-ms', String(NOW_MS), '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    L_lanes: {
      since: '2026-12-01',
      rows: [],
      verdict: { row: 'economy_implementation', lanes: 0, ended: 0, escalation_rate: 0, verdict: 'insufficient' },
    },
  });
});

// A lane that never launched, and an instant `--since`

test('a lane with no ctm_session_id is counted as never_launched, never priced as $0', async () => {
  const result = await runCensus(lanesArgs(dataDir, ['--json']));
  assert.equal(result.code, 0, result.stderr);
  const doc = JSON.parse(result.stdout).L_lanes;

  // The group that never launched: its per-lane means are `-` (null), not the 0 a failed launch
  // would otherwise read as.
  const fanout = doc.rows.find((row) => row.lane_class === 'fanout');
  assert.deepEqual(fanout, {
    lane_class: 'fanout', tier: 'economy', lanes: 2, open: 1, ended: 1, never_launched: 2, usd: 0,
    usd_per_lane: null, calls_per_lane: null, landed_jobs: 0, usd_per_landed_job: null,
    escalated: 0, escalation_rate: 0,
  });
  assert.match((await runCensus(lanesArgs(dataDir))).stdout,
    /^LANE fanout economy lanes=2 open=1 ended=1 never_launched=2 usd=0 usd_per_lane=- calls_per_lane=- /m);

  // A group with one never-launched lane divides by the launched ones (0.90/4 = 0.225 -> 0.22, not
  // 0.90/5 = 0.18), and the verdict reads launched, ended lanes only: impl-3 ENDED but never
  // launched, so the verdict's base is 4 launched lanes with 2 of them ended — not 5 and 3.
  const impl = doc.rows.find((row) => row.lane_class === 'implementation');
  assert.equal(impl.lanes, 5);
  assert.equal(impl.never_launched, 1);
  assert.equal(impl.usd_per_lane, 0.22);
  assert.equal(impl.calls_per_lane, 1.5);
  assert.deepEqual(doc.verdict, {
    row: 'economy_implementation', lanes: 4, ended: 2, escalation_rate: 25, verdict: 'insufficient',
  });
});

test('--lanes takes an ISO-8601 instant as --since, not only a day', async () => {
  // Every fixture lane is created at `SINCE`T01:00:00Z, and every usage row is at SINCE T00:00:01Z
  // ..T00:00:11Z: an instant halfway through that first minute scopes BOTH reads by the instant.
  const instant = `${SINCE}T00:30:00Z`;
  const result = await runCensus(['--lanes', '--since', instant, '--data-dir', dataDir,
    '--now-ms', String(NOW_MS), '--json']);
  assert.equal(result.code, 0, result.stderr);
  const doc = JSON.parse(result.stdout).L_lanes;
  assert.equal(doc.since, `${SINCE}T00:30:00.000Z`, 'the instant is normalised to canonical UTC');
  assert.equal(doc.rows.reduce((sum, row) => sum + row.lanes, 0), 11, 'the lanes are all inside it');
  assert.deepEqual(doc.rows.map((row) => row.usd), [0, 0, 0, 0, 0], 'their calls are all before it');

  // An instant after every lane was created leaves the table empty — a day rule could not say this.
  const after = `${SINCE}T02:00:00Z`;
  const empty = await runCensus(['--lanes', '--since', after, '--data-dir', dataDir,
    '--now-ms', String(NOW_MS), '--json']);
  assert.equal(empty.code, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout).L_lanes, {
    since: `${SINCE}T02:00:00.000Z`,
    rows: [],
    verdict: { row: 'economy_implementation', lanes: 0, ended: 0, escalation_rate: 0, verdict: 'insufficient' },
  });

  // A value that is neither a day nor an instant is still the usage error it was.
  const bad = await runCensus(['--lanes', '--since', 'yesterday', '--data-dir', dataDir,
    '--now-ms', String(NOW_MS)]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--since needs YYYY-MM-DD/);
  assert.match(bad.stderr, /got yesterday/);
});

// All three verdicts

test('Verdicts — insufficient under 10 ended lanes, keep at <= 30%, narrow above it', async () => {
  const insufficient = await runCensus(lanesArgs(dataDir));
  assert.match(insufficient.stdout, /^economy_implementation lanes=4 escalation_rate=25% verdict=insufficient$/m);

  const keep = await runCensus(lanesArgs(keepDir));
  assert.equal(keep.code, 0, keep.stderr);
  assert.match(keep.stdout, /^economy_implementation lanes=12 escalation_rate=16\.7% verdict=keep$/m);

  const narrow = await runCensus(lanesArgs(narrowDir));
  assert.equal(narrow.code, 0, narrow.stderr);
  assert.match(narrow.stdout, /^economy_implementation lanes=12 escalation_rate=41\.7% verdict=narrow$/m);

  // The 10-ended floor is the rule's, not the rate's: 11 lanes at 54.5% with only 9 ENDED is still
  // `insufficient` — a rate off nine lanes is not the evidence the rule asks for.
  const young = path.join(dir, 'young');
  buildVerdictFixture(young, 11, 6, 9);
  const youngResult = await runCensus(lanesArgs(young));
  assert.equal(youngResult.code, 0, youngResult.stderr);
  assert.match(youngResult.stdout, /^economy_implementation lanes=11 escalation_rate=54\.5% verdict=insufficient$/m);
});

test('the keep/narrow boundary is 30% itself — exactly 30% keeps the rule', async () => {
  // 10 lanes, 3 escalated = exactly 30%: narrows only ABOVE 30%, so this is `keep`.
  const boundary = path.join(dir, 'boundary');
  buildVerdictFixture(boundary, 10, 3);
  const result = await runCensus(lanesArgs(boundary));
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /^economy_implementation lanes=10 escalation_rate=30% verdict=keep$/m);
});

// Privacy and read-only

test('the canary in a lane scope and a report summary never reaches stdout', async () => {
  const text = await runCensus(lanesArgs(dataDir));
  const json = await runCensus(lanesArgs(dataDir, ['--json']));
  for (const output of [text.stdout, json.stdout]) {
    assert.equal(output.includes(CANARY), false, 'the canary must never be printed');
    assert.equal(output.includes('CANARY'), false, 'and not even the canary tag');
    assert.equal(output.includes('implementation scope'), false, 'nor a lane scope');
    assert.equal(output.includes('no escalation needed'), false, 'nor a report summary');
  }
});

test('a run writes nothing — every fixture file keeps its size and mtime', async () => {
  const before_ = snapshotFiles(dataDir);
  const result = await runCensus(lanesArgs(dataDir, ['--json']));
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(snapshotFiles(dataDir), before_);
});

// The CLI contract

test('--help lists --lanes, and an unknown argument is still a usage error', async () => {
  const help = await runCensus(['--help']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /--lanes \[--since <YYYY-MM-DD\|ISO-8601 instant>\] \[--json\]/);
  assert.match(help.stdout, /never_launched/);
  assert.match(help.stdout, /^usage:/);

  const bad = await runCensus(['--lanes', '--nope']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /unknown argument --nope/);
});

test('an unreadable data dir exits 2 and names the file', async () => {
  const missing = await runCensus(['--lanes', '--since', SINCE, '--data-dir', path.join(dir, 'nope'),
    '--now-ms', String(NOW_MS)]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /cannot open .*core\.db/);
});
