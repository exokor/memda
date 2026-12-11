'use strict';

// @test-inputs: ../bin/claude-burn-census.js

//
// The census's new `--telemetry-db` input and the two tables that read it:
//   * table P (policy coverage) — which compaction window each main-thread Claude call actually ran
//     with, taken from the newest `lead-policy-applied` diagnostic at or before the call, per role ×
//     bucket, plus the sessions whose LAST call in the window ran with no policy (`none`) or with no
//     record at all (`unrecorded`) — the refresh candidates;
//   * table L — the A/B is now judged on what RAN: a lane whose recorded window differs
//     from its hash arm's window is `contaminated` and cannot help `verdict_ready`, while a lane with
//     no record keeps the hash assignment and is counted `unrecorded`.
//
// Like its sibling tests/claude-burn-census.test.js this file drives the CLI IN PROCESS through its
// real entry point (`main(argv, io)` with in-memory sinks), so it is unit-tier and spawns nothing.
// Every fixture is written into this test's own os.tmpdir(); the diagnostics rows are invented and
// no real transcript text is read.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const Database = require('better-sqlite3');

const census = require('../bin/claude-burn-census');

const SINCE = '2026-11-15';
const UNTIL = '2026-11-17';
const ARMS_SINCE = '2026-11-15';

// --- fixtures ------------------------------------------------------------------------------------

const USAGE_DDL = `create table usage_calls (
    call_key text primary key, provider text not null, session_id text not null, agent_id text not null default '',
    prompt_id text, ts integer not null, model text, input integer not null, output integer not null,
    cache_read integer not null, cache_write_5m integer not null, cache_write_1h integer not null,
    reasoning integer not null default 0, output_final integer not null, basis text not null default 'record',
    cost_micros integer, price_version text, source_file_id integer not null, line_offset integer not null)`;

const CORE_DDL = `create table program_members (
      ctm_session_id text primary key, program_id text not null, role text not null, ticket_id text,
      rulings_seen_version integer not null default 0, joined_at text not null);
    create table worker_sessions (ctm_session_id text primary key);
    create table ctm_sessions (id text primary key, title text default '');
    create table agent_sessions (agent_session_id text primary key, ctm_session_id text, provider text default 'claude',
      jsonl_path text default '', provider_resume_id text default '');
    create table program_lanes (
      ticket_id text primary key, program_id text not null, slug text not null, title text not null,
      lane_class text not null, why_session text not null, scope_md text not null, source_md text not null,
      repo_root text not null, ctm_session_id text, harness text, model_choice_json text not null,
      created_at text not null, updated_at text not null, join_state text not null default 'active');`;

const TELEMETRY_DDL = `create table session_diagnostics (
    id integer primary key autoincrement, session_id text not null, event text not null,
    details_json text not null default '{}', created_at text default (datetime('now')))`;

// `openUsage(file)` → { db, add(sessionId, agentId, tsIso, usd) }; micros are the census's own unit.
function openUsage(file) {
  const db = new Database(file);
  db.exec(USAGE_DDL);
  const insert = db.prepare(
    'insert into usage_calls (call_key,provider,session_id,agent_id,prompt_id,ts,model,input,output,cache_read,'
    + 'cache_write_5m,cache_write_1h,output_final,cost_micros,source_file_id,line_offset) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  let calls = 0;
  const add = (sessionId, agentId, tsIso, usd) => {
    calls += 1;
    insert.run(`c${calls}`, 'claude', sessionId, agentId, `p${calls}`, Date.parse(tsIso), 'claude-opus-5-5',
      100, 10, 50000, 0, 0, 10, Math.round(usd * 1e6), 1, calls);
  };
  return { db, add };
}

function openCore(file) {
  const db = new Database(file);
  db.exec(CORE_DDL);
  return db;
}

/** The `lead-policy-applied` writer's row: details_json is the object the spawn side records. */
function addPolicyRow(db, sessionId, createdAt, details) {
  db.prepare('insert into session_diagnostics (session_id, event, details_json, created_at) values (?,?,?,?)')
    .run(sessionId, census.POLICY_EVENT, JSON.stringify(details), createdAt);
}

const insertLaneSql = 'insert into program_lanes (ticket_id,program_id,slug,title,lane_class,why_session,'
  + 'scope_md,source_md,repo_root,ctm_session_id,harness,model_choice_json,created_at,updated_at,join_state) '
  + 'values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';

function insertLane(core, ticket, session) {
  core.prepare(insertLaneSql).run(
    ticket, 'prog-1', ticket, ticket, 'implementation', 'repo_home', 'scope', 'source',
    '/repo', session, 'claude-code', '{}', `${ARMS_SINCE}T00:00:00Z`, `${ARMS_SINCE}T00:00:00Z`, 'active',
  );
}

function mkdirs(...dirs) {
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
}

// --- the table-P fixture -------------------------------------------------------------------------
//
// Four main-thread sessions plus one whose usage rows carry an agent_session_id that maps to a CTM id:
//   s-pol-a  tl    $1.00 at 09:00 (BEFORE its 10:00 row) + $2.00 at 11:00 → 400000 $2 / unrecorded $1
//   s-pol-b  em    $4.00 at 12:00, row 600000 at 11:30 → 600000 $4
//   s-pol-c  lead  $5.00 at 2026-11-16T01:00, row window null source 'lead' → none $5
//   s-pol-d  tl    $1.50 + $2.50, no row at all → unrecorded $4
//   s-pol-e  em    $3.00 at 16:00 under usage session id 'agent-thread-x', row 400000 on the CTM id
// Its own tmpdirs, so no other file's expectations move.

let dir;
let dataDir;
let root;

function buildPolicyFixture() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-policy-'));
  dataDir = path.join(dir, 'data');
  root = path.join(dir, 'projects');
  mkdirs(dataDir, root);

  const usage = openUsage(path.join(dataDir, 'usage.db'));
  usage.add('s-pol-a', '', '2026-11-15T09:00:00Z', 1);
  usage.add('s-pol-a', '', '2026-11-15T11:00:00Z', 2);
  usage.add('s-pol-b', '', '2026-11-15T12:00:00Z', 4);
  usage.add('s-pol-c', '', '2026-11-16T01:00:00Z', 5);
  usage.add('s-pol-d', '', '2026-11-15T15:00:00Z', 1.5);
  usage.add('s-pol-d', '', '2026-11-16T02:00:00Z', 2.5);
  usage.add('agent-thread-x', '', '2026-11-15T16:00:00Z', 3);
  // A sub-agent call (agent_id non-empty) is not a main-thread call and must be out of table P.
  usage.add('s-pol-a', 'sub-agent-1', '2026-11-15T11:30:00Z', 99);
  usage.db.close();

  const core = openCore(path.join(dataDir, 'core.db'));
  const member = core.prepare('insert into program_members values (?,?,?,?,?,?)');
  member.run('s-pol-a', 'prog-1', 'tl', null, 0, '2026-11-15T00:00:00Z');
  member.run('s-pol-b', 'prog-1', 'em', null, 0, '2026-11-15T00:00:00Z');
  member.run('s-pol-c', 'prog-1', 'lead', null, 0, '2026-11-15T00:00:00Z');
  member.run('s-pol-d', 'prog-1', 'tl', null, 0, '2026-11-15T00:00:00Z');
  member.run('s-pol-e', 'prog-1', 'em', null, 0, '2026-11-15T00:00:00Z');
  core.prepare('insert into agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path) values (?,?,?,?)')
    .run('agent-thread-x', 's-pol-e', 'claude', '');
  core.close();

  const telemetry = new Database(path.join(dataDir, 'telemetry.db'));
  telemetry.exec(TELEMETRY_DDL);
  // The row is written AFTER s-pol-a's first call, so that call is `unrecorded` and the later one is
  // `400000`: the newest-row-at-or-before-the-call rule, measured rather than assumed.
  addPolicyRow(telemetry, 's-pol-a', '2026-11-15 10:00:00', {
    window: 400000, mcp_background_ms: 600000, arm: 'A', ticket_id: 'lane-1', source: 'mark', spawn: 'create',
  });
  addPolicyRow(telemetry, 's-pol-b', '2026-11-15 11:30:00', {
    window: 600000, mcp_background_ms: 600000, arm: null, ticket_id: null, source: 'lead', spawn: 'create',
  });
  addPolicyRow(telemetry, 's-pol-c', '2026-11-16 00:00:00', {
    window: null, mcp_background_ms: null, arm: null, ticket_id: null, source: 'lead', spawn: 'create',
  });
  addPolicyRow(telemetry, 's-pol-e', '2026-11-15 15:30:00', {
    window: 400000, mcp_background_ms: 600000, arm: 'A', ticket_id: 'lane-2', source: 'adopted-proc', spawn: 'adopt',
  });
  // Another event, and another session's rows: neither may leak into table P.
  telemetry.prepare('insert into session_diagnostics (session_id, event, details_json, created_at) values (?,?,?,?)')
    .run('s-pol-a', 'other-event', '{"window":250000}', '2026-11-15 10:30:00');
  telemetry.close();
}

// The whole table P for that fixture, hand-computed from the calls above. s-pol-a is NOT stale: its
// 11:00 call is bucketed 400000 (only its earlier 09:00 call is unrecorded, and it is the LAST call
// that decides staleness).
const EXPECTED_P = {
  by_role: {
    em: {
      400000: { calls: 1, sessions: 1, usd: 3 },
      600000: { calls: 1, sessions: 1, usd: 4 },
    },
    lead: {
      none: { calls: 1, sessions: 1, usd: 5 },
    },
    tl: {
      400000: { calls: 1, sessions: 1, usd: 2 },
      unrecorded: { calls: 3, sessions: 2, usd: 5 },
    },
  },
  stale_sessions: [
    { bucket: 'none', role: 'lead', session: 's-pol-c', usd: 5 },
    { bucket: 'unrecorded', role: 'tl', session: 's-pol-d', usd: 4 },
  ],
  totals: {
    400000: { calls: 2, sessions: 2, usd: 5 },
    600000: { calls: 1, sessions: 1, usd: 4 },
    none: { calls: 1, sessions: 1, usd: 5 },
    unrecorded: { calls: 3, sessions: 2, usd: 5 },
  },
};

// --- the table-L fixture -------------------------------------------------------------------------

let armsDir;
let armsData;
let armsRoot;
let armsLanes;

const armOf = (ticketId) => {
  const h = crypto.createHash('sha256').update(String(ticketId)).digest('hex');
  return (parseInt(h.slice(-1), 16) % 2 === 0) ? 'A' : 'B';
};

/** `count` ticket ids per arm, deterministically (`tk-000`, `tk-001`, ... in id order). */
function pickTickets(count) {
  const picked = { A: [], B: [] };
  for (let index = 0; picked.A.length < count || picked.B.length < count; index += 1) {
    const ticket = `tk-${String(index).padStart(3, '0')}`;
    const arm = armOf(ticket);
    if (picked[arm].length < count) picked[arm].push(ticket);
  }
  return picked;
}

function buildArmsFixture() {
  armsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-policy-arms-'));
  armsData = path.join(armsDir, 'data');
  armsRoot = path.join(armsDir, 'projects');
  mkdirs(armsData, armsRoot);

  const tickets = pickTickets(2);
  armsLanes = [
    { ticket: tickets.A[0], session: 'pol-lane-a1' },
    { ticket: tickets.A[1], session: 'pol-lane-a2' },
    { ticket: tickets.B[0], session: 'pol-lane-b1' },
    { ticket: tickets.B[1], session: 'pol-lane-b2' },
  ];

  const usage = openUsage(path.join(armsData, 'usage.db'));
  usage.add('pol-lane-a1', '', '2026-11-15T00:00:00Z', 10);
  usage.add('pol-lane-a2', '', '2026-11-15T00:00:00Z', 10);
  usage.add('pol-lane-b1', '', '2026-11-15T00:00:00Z', 7);
  usage.add('pol-lane-b2', '', '2026-11-15T00:00:00Z', 10);
  usage.db.close();

  const core = openCore(path.join(armsData, 'core.db'));
  const member = core.prepare('insert into program_members values (?,?,?,?,?,?)');
  for (const lane of armsLanes) {
    insertLane(core, lane.ticket, lane.session);
    member.run(lane.session, 'prog-1', 'tl', lane.ticket, 0, `${ARMS_SINCE}T00:00:00Z`);
  }
  core.close();

  const telemetry = new Database(path.join(armsData, 'telemetry.db'));
  telemetry.exec(TELEMETRY_DDL);
  const [a1, a2, b1, b2] = armsLanes;
  addPolicyRow(telemetry, a1.session, '2026-11-15 00:00:00', { window: 400000, source: 'mark', arm: 'A' });
  // a2 has no row at all → `unrecorded`, hash assignment kept.
  addPolicyRow(telemetry, b1.session, '2026-11-15 00:00:00', { window: 600000, source: 'lead', arm: null });
  addPolicyRow(telemetry, b2.session, '2026-11-15 00:00:00', { window: 250000, source: 'membership', arm: 'B' });
  telemetry.close();
}

// --- the stale-session cap fixture ---------------------------------------------------------------

let capDir;
let capData;
let capRoot;

function buildCapFixture() {
  capDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-policy-cap-'));
  capData = path.join(capDir, 'data');
  capRoot = path.join(capDir, 'projects');
  mkdirs(capData, capRoot);

  const usage = openUsage(path.join(capData, 'usage.db'));
  const core = openCore(path.join(capData, 'core.db'));
  const member = core.prepare('insert into program_members values (?,?,?,?,?,?)');
  // 32 sessions, no diagnostic row anywhere: pairs share a $ so the id tiebreak is exercised, and
  // the 31st/32nd ($1) fall off the 30-entry list.
  for (let index = 0; index < 32; index += 1) {
    const session = `cap-${String(index).padStart(2, '0')}`;
    usage.add(session, '', '2026-11-15T00:00:00Z', 16 - Math.floor(index / 2));
    member.run(session, 'prog-1', 'tl', null, 0, '2026-11-15T00:00:00Z');
  }
  usage.db.close();
  core.close();

  const telemetry = new Database(path.join(capData, 'telemetry.db'));
  telemetry.exec(TELEMETRY_DDL);
  telemetry.close();
}

// --- helpers -------------------------------------------------------------------------------------

function runCensus(args) {
  const stdout = [];
  const stderr = [];
  return census.main(args, {
    stdout: { write: (chunk) => { stdout.push(chunk); return true; } },
    stderr: { write: (chunk) => { stderr.push(chunk); return true; } },
  }).then((code) => ({ code, stdout: stdout.join(''), stderr: stderr.join('') }));
}

const policyArgs = (extra = []) => ['--since', SINCE, '--until', UNTIL, '--data-dir', dataDir, '--root', root, ...extra];
const armsArgs = (extra = []) => [
  '--since', ARMS_SINCE, '--until', UNTIL, '--data-dir', armsData, '--root', armsRoot,
  '--arms-since', ARMS_SINCE, ...extra,
];

before(() => {
  buildPolicyFixture();
  buildArmsFixture();
  buildCapFixture();
});
after(() => {
  for (const base of [dir, armsDir, capDir]) {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  }
});

// --- Table P -----------------------------------------------------------------------------

test('--json table P buckets every main-thread call by its session\'s newest record', async () => {
  const result = await runCensus(policyArgs(['--json']));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout).P, EXPECTED_P);
});

test('a record newer than a call leaves the earlier call unrecorded and the later one in-window', async () => {
  const P = JSON.parse((await runCensus(policyArgs(['--json']))).stdout).P;
  // s-pol-a's 09:00 call predates its 10:00 row (the $1.00, in `unrecorded`), and its 11:00 call does
  // not (the $2.00, in `400000`). Its last call is in-window, so it is not a stale session.
  assert.deepEqual(P.by_role.tl['400000'], { calls: 1, sessions: 1, usd: 2 });
  assert.deepEqual(P.by_role.tl.unrecorded, { calls: 3, sessions: 2, usd: 5 });
  assert.equal(P.stale_sessions.some((row) => row.session === 's-pol-a'), false);
  // The $99 sub-agent call is not a main-thread call: nothing in P carries it.
  assert.equal(P.totals['400000'].usd, 5);
});

test('stale_sessions is exactly the none/unrecorded sessions, $ desc then session id', async () => {
  const P = JSON.parse((await runCensus(policyArgs(['--json']))).stdout).P;
  assert.deepEqual(P.stale_sessions.map((row) => [row.session, row.bucket]), [
    ['s-pol-c', 'none'],
    ['s-pol-d', 'unrecorded'],
  ]);
  // s-pol-b ran 600000 and s-pol-e 400000: neither is a refresh candidate.
  assert.equal(P.stale_sessions.some((row) => row.session === 's-pol-b' || row.session === 's-pol-e'), false);
});

test('stale_sessions is capped at 30, ties broken by session id', async () => {
  const result = await runCensus(['--since', SINCE, '--until', UNTIL, '--data-dir', capData, '--root', capRoot, '--json']);
  assert.equal(result.code, 0);
  const stale = JSON.parse(result.stdout).P.stale_sessions;
  assert.equal(stale.length, 30);
  assert.deepEqual(stale.slice(0, 4).map((row) => [row.session, row.usd]), [
    ['cap-00', 16], ['cap-01', 16], ['cap-02', 15], ['cap-03', 15],
  ]);
  assert.equal(stale.some((row) => row.session === 'cap-30' || row.session === 'cap-31'), false);
  assert.equal(stale[stale.length - 1].session, 'cap-29');
});

test('the text output renders P in the house style', async () => {
  const result = await runCensus(policyArgs());
  assert.equal(result.code, 0);
  const lines = result.stdout.split('\n');
  assert.ok(lines.includes('P_policy'), 'P header');
  assert.ok(lines.includes('    tl       400000     usd=2 calls=1 sessions=1'), 'role × bucket row');
  assert.ok(lines.includes('    600000     usd=4 calls=1 sessions=1'), 'totals row');
  assert.ok(lines.includes('    s-pol-c  role=lead usd=5 bucket=none'), 'stale session row');
});

// --- The omitted cases -------------------------------------------------------------------

test('with no telemetry db at the default path, P is absent and one note line is printed', async () => {
  // The same ledger as the policy fixture, but with no telemetry.db beside it: the ordinary state of
  // a box whose diagnostics writer has not shipped yet.
  const noTelemetry = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-policy-none-'));
  try {
    const data = path.join(noTelemetry, 'data');
    const projects = path.join(noTelemetry, 'projects');
    mkdirs(data, projects);
    fs.copyFileSync(path.join(dataDir, 'usage.db'), path.join(data, 'usage.db'));
    fs.copyFileSync(path.join(dataDir, 'core.db'), path.join(data, 'core.db'));
    const args = ['--since', SINCE, '--until', UNTIL, '--data-dir', data, '--root', projects];
    const json = await runCensus([...args, '--json']);
    assert.equal(json.code, 0, json.stderr);
    assert.equal(Object.keys(JSON.parse(json.stdout)).includes('P'), false, 'P must be omitted entirely');
    const text = await runCensus(args);
    assert.equal(text.code, 0);
    assert.equal(
      text.stdout.includes(`P_policy  omitted: no telemetry db at ${path.join(data, 'telemetry.db')}`),
      true,
      'the note line must name the path it looked for',
    );
  } finally {
    fs.rmSync(noTelemetry, { recursive: true, force: true });
  }
});

test('--telemetry-db naming a missing/unreadable/table-less db reports why and exits 0', async () => {
  const missing = path.join(dir, 'nope', 'telemetry.db');
  const missingRun = await runCensus(policyArgs(['--json', '--telemetry-db', missing]));
  assert.equal(missingRun.code, 0);
  assert.deepEqual(JSON.parse(missingRun.stdout).P, { omitted: `no telemetry db at ${missing}` });

  const garbage = path.join(dir, 'garbage.db');
  fs.writeFileSync(garbage, 'this is not a sqlite database\n');
  const garbageRun = await runCensus(policyArgs(['--json', '--telemetry-db', garbage]));
  assert.equal(garbageRun.code, 0);
  assert.match(JSON.parse(garbageRun.stdout).P.omitted, /^telemetry db unreadable: /);

  const tableless = path.join(dir, 'tableless.db');
  const empty = new Database(tableless);
  empty.exec('create table something_else (id integer primary key)');
  empty.close();
  const tablelessRun = await runCensus(policyArgs(['--json', '--telemetry-db', tableless]));
  assert.equal(tablelessRun.code, 0);
  assert.deepEqual(JSON.parse(tablelessRun.stdout).P, { omitted: `no session_diagnostics table in ${tableless}` });

  // ... and the text form of the same omission is one line.
  const textRun = await runCensus(policyArgs(['--telemetry-db', missing]));
  assert.equal(textRun.code, 0);
  assert.equal(textRun.stdout.split('\n').filter((line) => line.startsWith('P_policy')).length, 1);
});

test('tables A–G are byte-identical with and without table P', async () => {
  const withP = JSON.parse((await runCensus(policyArgs(['--json']))).stdout);
  const withoutP = JSON.parse((await runCensus(policyArgs(['--json', '--telemetry-db', path.join(dir, 'gone.db')]))).stdout);
  assert.notDeepEqual(withP.P, withoutP.P);
  delete withP.P;
  delete withoutP.P;
  assert.deepEqual(withP, withoutP);
});

test('two --json runs are byte-identical and the top-level keys are sorted', async () => {
  const first = await runCensus(policyArgs(['--json']));
  const second = await runCensus(policyArgs(['--json']));
  assert.equal(first.stdout, second.stdout);
  const topLevel = Object.keys(JSON.parse(first.stdout));
  assert.deepEqual(topLevel, [...topLevel].sort());
  assert.equal(topLevel.includes('P'), true);
});

test('--telemetry-db with no value is a usage error, like every other flag', async () => {
  const result = await runCensus(policyArgs(['--telemetry-db']));
  assert.equal(result.code, 1);
  assert.match(result.stderr, /--telemetry-db needs a value/);
});

// --- Table L on what ran -----------------------------------------------------------------

test('an arm-B lane recorded at 600000 is contaminated, excluded, and its $ stays visible', async () => {
  const result = await runCensus(armsArgs(['--json']));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const L = JSON.parse(result.stdout).L;
  // The fixture's own split: a1/a2 hash to A, b1/b2 to B.
  assert.deepEqual(armsLanes.map((lane) => armOf(lane.ticket)), ['A', 'A', 'B', 'B']);
  assert.equal(L.B.contaminated, 1, 'b1 recorded 600000, not arm B\'s 250000');
  assert.equal(L.B.contaminated_usd, 7, 'its $7 is reported, not dropped');
  assert.equal(L.B.lanes, 1, 'only b2 (recorded 250000) counts');
  assert.equal(L.B.verdict_ready, false);
  // Arm A: a1 recorded 400000 (clean), a2 has no row at all → unrecorded, still counted.
  assert.equal(L.A.lanes, 2);
  assert.equal(L.A.contaminated, 0);
  assert.equal(L.A.contaminated_usd, 0);
  assert.equal(L.A.unrecorded, 1);
  assert.equal(L.B.unrecorded, 0);
  // Both lanes have a single call at the same instant, so each is the 1/24 lane-day floor: the arm's
  // $20 over 2/24 lane-days is $240, and its $7-contaminated lane is NOT part of that division.
  assert.equal(L.B.usd_per_landed_job, null);
  assert.equal(L.B.usd_per_lane_day, 10 * 24);
  assert.equal(L.A.usd_per_lane_day, 20 * 12);
});

test('lanePolicyVerdict is the verdict rule, one case per row', () => {
  const row = (window, source = 'mark') => [{ ms: 1, window, source }];
  assert.deepEqual(census.ARM_WINDOWS, { A: 400000, B: 250000 });
  assert.deepEqual(census.lanePolicyVerdict('B', row(250000)), { arm: 'B', contaminated: false, unrecorded: false });
  assert.deepEqual(census.lanePolicyVerdict('A', row(400000)), { arm: 'A', contaminated: false, unrecorded: false });
  assert.deepEqual(census.lanePolicyVerdict('B', row(600000, 'lead')), { arm: 'B', contaminated: true, unrecorded: false });
  assert.deepEqual(census.lanePolicyVerdict('A', row(null, 'lead')), { arm: 'A', contaminated: true, unrecorded: false });
  assert.deepEqual(census.lanePolicyVerdict('A', row(null, 'adopted-unknown')), { arm: 'A', contaminated: true, unrecorded: false });
  // No record at all: today's hash assignment, counted as unrecorded (never as clean evidence).
  assert.deepEqual(census.lanePolicyVerdict('A', []), { arm: 'A', contaminated: false, unrecorded: true });
  assert.deepEqual(census.lanePolicyVerdict('B', null), { arm: 'B', contaminated: false, unrecorded: true });
});

test('the text output carries the contaminated / unrecorded columns', async () => {
  const result = await runCensus(armsArgs());
  assert.equal(result.code, 0);
  assert.equal(
    result.stdout.includes('  B  lanes=1 usd_per_lane_day=240 usd_per_landed_job=null reread_ratio=null '
      + 'reopen_count=0 verdict_ready=false contaminated=1 contaminated_usd=7 unrecorded=0'),
    true,
  );
});

test('without a telemetry db table L keeps the hash arms and reads zero contamination', async () => {
  const result = await runCensus(armsArgs(['--json', '--telemetry-db', path.join(armsDir, 'gone.db')]));
  assert.equal(result.code, 0, result.stderr);
  const L = JSON.parse(result.stdout).L;
  assert.equal(L.A.lanes, 2);
  assert.equal(L.B.lanes, 2);
  assert.equal(L.A.contaminated, 0);
  assert.equal(L.B.contaminated, 0);
  assert.equal(L.A.contaminated_usd, 0);
  assert.equal(L.B.contaminated_usd, 0);
  assert.equal(L.A.unrecorded, 0);
  assert.equal(L.B.unrecorded, 0);
});

// --- the parsing rules the buckets rest on -------------------------------------------------------

test('table P: created_at is read as UTC, and the buckets are pinned to UTC boundaries', () => {
  // SQLite's datetime('now') is UTC; reading it as local time would move calls across their records.
  assert.equal(census.parseDiagnosticTs('2026-11-15 10:00:00'), Date.parse('2026-11-15T10:00:00Z'));
  assert.equal(census.parseDiagnosticTs('2026-11-15T10:00:00Z'), Date.parse('2026-11-15T10:00:00Z'));
  assert.equal(census.parseDiagnosticTs('2026-11-15T10:00:00'), Date.parse('2026-11-15T10:00:00Z'));
  assert.equal(census.parseDiagnosticTs('not a timestamp'), null);
  assert.equal(census.parseDiagnosticTs(null), null);

  const rows = [
    { ms: 1000, window: 400000, source: 'mark' },
    { ms: 2000, window: null, source: 'owner-env' },
  ];
  assert.equal(census.policyBucketAt(rows, 500), 'unrecorded', 'before the first row');
  assert.equal(census.policyBucketAt(rows, 1000), '400000', 'at the row');
  assert.equal(census.policyBucketAt(rows, 1500), '400000', 'between rows');
  assert.equal(census.policyBucketAt(rows, 2000), 'none', 'a null window is `none`, not `unknown`');
  assert.equal(census.policyBucketAt([{ ms: 1, window: null, source: 'adopted-unknown' }], 2), 'unknown');
  assert.equal(census.policyBucketAt(null, 2), 'unrecorded');
  // A numeric string in details_json is still the number; anything else is not a window.
  assert.equal(census.policyWindow({ window: '400000' }), 400000);
  assert.equal(census.policyWindow({ window: 'wide' }), null);
  assert.equal(census.policyWindow({}), null);
});
