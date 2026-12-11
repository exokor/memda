'use strict';

// @test-inputs: ../bin/claude-burn-census.js ../bin/claude-burn-census-deferred.js

//
// The census CLI is exercised IN PROCESS through its real entry point, `main(argv, io)`, with
// in-memory sinks for stdout/stderr: this file is in the unit tier, which may not spawn a child
// process, and `main` returns its exit code instead of calling `process.exit`, so both the printed
// document and the code are asserted directly.
//
// Fixtures are built in this test's own tmpdir: a tiny `usage.db` (usage_calls) and `core.db`
//   (program_members / worker_sessions / ctm_sessions / agent_sessions) plus three synthetic
//   transcripts -- one TL lane carrying a background-Bash wake and a backgrounded-MCP
//   acknowledgement, one EM and one lead. `--json` must equal the hand-computed EXPECTED document
//   below for tables A, B and G, and two runs must be byte-identical.
// A meta-test: the TL lane's context climbs past 400k, so its replayed cost at 400k is lower
//   than at infinity, and the replay at infinity equals the lane's measured transcript total
//   (`usd_est`).
// The CLI writes no file: the mtime and size of every file under the data dir, the root
//   and the landing jobs dir are snapshotted before and after a run and compared.
// A second, self-contained fixture ("the arms fixture") holds four
//   program lanes created on/after ARMS_SINCE — two per arm, picked by computing the arm rule HERE
//   — with one compaction per transcript (b1 has two), a pre-split lane that must be excluded, one
//   usage row from a session that is not a lane, and a landing dir with landed / failed / non-lane
//   / pre-split jobs. Its expected per-arm numbers are hand-computed under EXPECTED_L. A third,
//   lane-only fixture has 20 lanes per arm and proves the verdict line disappears.
//
// The fixtures contain invented ids only and no real transcript text. Every read is of a file this
// test wrote into its own os.tmpdir() directory; nothing here touches ~/.claude, the real data dir,
// or a port.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const Database = require('better-sqlite3');

const census = require('../bin/claude-burn-census');

const SINCE = '2026-11-14';
const UNTIL = '2026-11-16';
// Table L's window for the arms fixture (a lane's calls at 00:00 on the 15th and the 16th are both
// inside it), and the split date every in-scope lane is created on or after.
const ARMS_SINCE = '2026-11-15';
const ARMS_UNTIL = '2026-11-17';

let dir;
let dataDir;
let root;
let landingDir;

// --- fixtures ------------------------------------------------------------------------------------

const T0 = Date.parse('2026-11-14T00:00:00Z');
const at = (seconds) => new Date(T0 + seconds * 1000).toISOString();
const userRecord = (ts, text) => ({ type: 'user', timestamp: at(ts), message: { role: 'user', content: text } });
const toolResultRecord = (ts, text) => ({
  type: 'user',
  timestamp: at(ts),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] },
});
const assistantRecord = (ts, id, ctx, output, content) => ({
  type: 'assistant',
  timestamp: at(ts),
  message: {
    id,
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: content || [{ type: 'text', text: 'ok' }],
    usage: { input_tokens: 0, cache_read_input_tokens: ctx, cache_creation_input_tokens: 0, output_tokens: output },
  },
});
const emitTranscriptTo = (base, name, records) => {
  fs.writeFileSync(path.join(base, name), `${records.map((record) => JSON.stringify(record)).join('\n')}\n`);
};
const emitTranscript = (name, records) => emitTranscriptTo(root, name, records);

// usage_calls: the real ledger's columns the census selects (DDL copied from the fixture).
const USAGE_DDL = `create table usage_calls (
    call_key text primary key, provider text not null, session_id text not null, agent_id text not null default '',
    prompt_id text, ts integer not null, model text, input integer not null, output integer not null,
    cache_read integer not null, cache_write_5m integer not null, cache_write_1h integer not null,
    reasoning integer not null default 0, output_final integer not null, basis text not null default 'record',
    cost_micros integer, price_version text, source_file_id integer not null, line_offset integer not null)`;

function openUsageFixture(file) {
  const db = new Database(file);
  db.exec(USAGE_DDL);
  const insert = db.prepare(
    'insert into usage_calls (call_key,provider,session_id,agent_id,prompt_id,ts,model,input,output,cache_read,'
    + 'cache_write_5m,cache_write_1h,output_final,cost_micros,source_file_id,line_offset) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
  );
  let calls = 0;
  const add = (sessionId, model, tsIso, costMicros, promptId, input, cacheRead, output) => {
    calls += 1;
    insert.run(`c${calls}`, 'claude', sessionId, '', promptId, Date.parse(tsIso), model, input, output, cacheRead, 0, 0, output, costMicros, 1, calls);
  };
  return { db, add };
}

// core.db's identity tables (program_members / worker_sessions / ctm_sessions / agent_sessions)
// plus program_lanes, whose only columns table L reads are ticket_id, ctm_session_id, created_at.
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

const insertLaneSql = 'insert into program_lanes (ticket_id,program_id,slug,title,lane_class,why_session,'
  + 'scope_md,source_md,repo_root,ctm_session_id,harness,model_choice_json,created_at,updated_at,join_state) '
  + 'values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)';

// telemetry.db's diagnostics table: the census reads `lead-policy-applied` rows from it to
// decide which compaction window a session actually ran with. The arms fixture gets the table and NO
// rows, so every lane is `unrecorded` and keeps the hash assignment — today's behaviour on old data.
const TELEMETRY_DDL = `create table session_diagnostics (
    id integer primary key autoincrement, session_id text not null, event text not null,
    details_json text not null default '{}', created_at text default (datetime('now')))`;

function openTelemetryFixture(file) {
  const db = new Database(file);
  db.exec(TELEMETRY_DDL);
  return db;
}

function insertLane(core, ticket, session, createdAt) {
  core.prepare(insertLaneSql).run(
    ticket, 'prog-1', ticket, ticket, 'implementation', 'repo_home', 'scope', 'source',
    '/repo', session, 'claude-code', '{}', createdAt, createdAt, 'active',
  );
}

const writeJob = (base, name, job) => fs.writeFileSync(path.join(base, name), `${JSON.stringify(job)}\n`);

function buildFixtures() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-'));
  dataDir = path.join(dir, 'data');
  root = path.join(dir, 'projects');
  landingDir = path.join(dir, 'landing-jobs');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(landingDir, { recursive: true });

  // TL lane: a background-Bash wake, a backgrounded-MCP acknowledgement, then a context that climbs
  // to 900k and plateaus (that lane).
  const tl = [
    userRecord(0, 'owner: start the lane'),
    assistantRecord(1, 'tl-a1', 100000, 10),
    userRecord(5, '<task-notification>\n<task-id>t1</task-id>\n<summary>Background command npm test completed</summary>\n</task-notification>'),
    assistantRecord(6, 'tl-a2', 200000, 20),
    toolResultRecord(7, 'MCP tool memda_worker_wait moved to the background; it will notify you when it finishes'),
    assistantRecord(8, 'tl-a3', 300000, 30, [{ type: 'tool_use', id: 'tu1', name: 'Bash', input: { command: 'git status --short' } }]),
  ];
  [400000, 500000, 600000, 700000, 800000, 900000].forEach((ctx, index) => {
    tl.push(assistantRecord(9 + index, `tl-g${index}`, ctx, 5));
  });
  for (let index = 0; index < 30; index += 1) tl.push(assistantRecord(20 + index, `tl-p${index}`, 900000, 5));
  tl.push(userRecord(90, 'owner: done'));
  emitTranscript('tl.jsonl', tl);

  emitTranscript('em.jsonl', [
    userRecord(0, 'em: coordinate'),
    assistantRecord(1, 'em-a1', 5000000, 10),
    userRecord(5, '<task-notification>\n<summary>MCP task 42 (mcp/memda_worker_wait) completed</summary>\n</task-notification>'),
    assistantRecord(6, 'em-a2', 5000000, 20),
  ]);

  emitTranscript('lead.jsonl', [
    userRecord(0, 'lead: review'),
    assistantRecord(1, 'lead-a1', 7000000, 15),
  ]);

  const usageFx = openUsageFixture(path.join(dataDir, 'usage.db'));
  const addCall = usageFx.add;
  addCall('tl-alpha', 'claude-opus-5-5', '2026-11-14T00:00:00Z', 15000000, 'p1', 100, 50000, 2000);
  addCall('tl-alpha', 'claude-opus-5-5', '2026-11-14T06:00:00Z', 6000000, 'p2', 50, 20000, 1000);
  addCall('em-beta', 'claude-sonnet-5-5', '2026-11-14T01:00:00Z', 7000000, 'p3', 10, 5000, 500);
  addCall('lead-gamma', 'claude-opus-5-5', '2026-11-15T02:00:00Z', 8000000, 'p4', 20, 10000, 700);
  addCall('tl-alpha', 'claude-opus-5-5', '2026-11-10T03:00:00Z', 12000000, 'p0', 5, 1000, 100);
  usageFx.db.close();

  const core = new Database(path.join(dataDir, 'core.db'));
  core.exec(CORE_DDL);
  const insertMember = core.prepare('insert into program_members values (?,?,?,?,?,?)');
  insertMember.run('tl-alpha', 'prog-1', 'tl', null, 0, '2026-11-14T00:00:00Z');
  insertMember.run('em-beta', 'prog-1', 'em', null, 0, '2026-11-14T00:00:00Z');
  const insertTitle = core.prepare('insert into ctm_sessions values (?,?)');
  insertTitle.run('tl-alpha', 'TL alpha lane');
  insertTitle.run('em-beta', 'EM beta');
  insertTitle.run('lead-gamma', 'Lead gamma');
  const insertAgent = core.prepare('insert into agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path) values (?,?,?,?)');
  insertAgent.run('ag-tl', 'tl-alpha', 'claude', path.join(root, 'tl.jsonl'));
  insertAgent.run('ag-em', 'em-beta', 'claude', path.join(root, 'em.jsonl'));
  insertAgent.run('ag-lead', 'lead-gamma', 'claude', path.join(root, 'lead.jsonl'));
  // One lane created one day BEFORE the split: it belongs to neither arm, so a run WITH
  // --arms-since on this fixture must report two empty arms (and the job below lands for it).
  insertLane(core, 'lane-presplit', 'tl-alpha', '2026-11-14T12:00:00Z');
  core.close();

  writeJob(landingDir, 'presplit-landed.json', {
    id: 'presplit-landed', contract: 1, state: 'landed',
    submittedBy: { session: 'tl-alpha', pid: 1, cwd: dir },
  });
  writeJob(landingDir, 'half-written.json', { id: 'half-written', contract: 1, state: 'queued' });
  fs.writeFileSync(path.join(landingDir, 'notes.txt'), 'not a job\n');
}

// --- the table-L fixtures ---------------------------------------------------------
//
// Its own tmpdirs, so the tables A/B/C/G expectations above stay untouched. The arm rule is
// computed HERE, from node:crypto directly, and the fixture's ticket ids are chosen by it: a drift
// in the census's own copy of the rule shows up as the wrong lane counts per arm.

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

// One lane transcript from a step list: 'compact' is a compaction record (`isCompactSummary`,
// the census's own detector), null is an assistant call that reads nothing, 'bash <cmd>' is a Bash
// call (whose `cat` the re-read metric must NOT count), and anything else is a Read of that path.
function emitLane(base, name, steps) {
  const records = [userRecord(0, `${name}: start the lane`)];
  let ts = 1;
  for (const step of steps) {
    const id = `${name}-a${ts}`;
    if (step === 'compact') {
      records.push({
        type: 'user',
        isCompactSummary: true,
        timestamp: at(ts),
        message: { role: 'user', content: `${name}: compaction summary` },
      });
    } else if (step === null) {
      records.push(assistantRecord(ts, id, 1000, 1));
    } else if (step.startsWith('bash ')) {
      records.push(assistantRecord(ts, id, 1000, 1, [{ type: 'tool_use', id: `tu-${id}`, name: 'Bash', input: { command: step.slice(5) } }]));
    } else {
      records.push(assistantRecord(ts, id, 1000, 1, [{ type: 'tool_use', id: `tu-${id}`, name: 'Read', input: { file_path: step } }]));
    }
    ts += 1;
  }
  emitTranscriptTo(base, `${name}.jsonl`, records);
}

// The arms fixture's four lanes: arm A = a1/a2, arm B = b1/b2 (their tickets come from
// pickTickets, so which id lands in which arm is decided by the rule itself).
function armsLaneSpecs() {
  const tickets = pickTickets(2);
  return [
    {
      ticket: tickets.A[0],
      session: 'ctm-lane-a1',
      transcript: 'lane-a1.jsonl',
      // Pre-compaction reads: one.js, two.js, four.js. After it: 20 counted calls — call 1 re-reads
      // one.js, call 2 reads three.js, calls 3..19 read nothing, call 20 re-reads two.js (so the
      // 20th call IS inside the window) — then call 21 re-reads four.js, which is a pre-compaction
      // path that is NOT in the window's set: counting it would move the ratio to 4/6, so the
      // 20-call boundary is pinned by the numbers rather than by the code alone.
      steps: [
        '/repo/one.js', '/repo/two.js', '/repo/four.js', 'compact',
        '/repo/one.js', '/repo/three.js', ...Array(17).fill(null), '/repo/two.js',
        '/repo/four.js', null,
      ],
    },
    {
      ticket: tickets.A[1],
      session: 'ctm-lane-a2',
      transcript: 'lane-a2.jsonl',
      steps: ['/repo/a.js', 'compact', '/repo/a.js', '/repo/b.js'],
    },
    {
      ticket: tickets.B[0],
      session: 'ctm-lane-b1',
      transcript: 'lane-b1.jsonl',
      // Two compactions: the first window covers 20 calls (x re-read, then y/z/w new), the second
      // re-reads y and reads n.
      steps: [
        '/repo/x.js', 'compact',
        '/repo/x.js', '/repo/y.js', '/repo/z.js', '/repo/w.js', ...Array(16).fill(null),
        'compact', '/repo/y.js', '/repo/n.js',
      ],
    },
    {
      ticket: tickets.B[1],
      session: 'ctm-lane-b2',
      transcript: 'lane-b2.jsonl',
      // The Bash `cat` of a pre-compaction path is not a counted read (Read tool only).
      steps: ['/repo/p.js', 'compact', '/repo/q.js', '/repo/r.js', 'bash cat /repo/p.js'],
    },
  ];
}

let armsDir;
let armsData;
let armsRoot;
let armsLanding;
let armsEmptyLanding;
let armsLanes;
let verdictDir;
let verdictData;
let verdictRoot;
let verdictLanding;

// The deferred-table fixture state, clock and args: declared up here with the other fixtures,
// because the runner starts this file's first test before the file's tail is evaluated.
const CENSUS_NOW = Date.parse('2026-11-16T12:00:00Z');
const CENSUS_SINCE = '2026-11-15';
const CENSUS_UNTIL = '2026-11-17';

// `datetime('now')`'s own shape, in UTC: 'YYYY-MM-DD HH:MM:SS'.
const sqliteTs = (ms) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const censusIso = (ms) => new Date(ms).toISOString();
const minutesBefore = (minutes) => CENSUS_NOW - minutes * 60000;

let deferredDir;
let deferredData;
let deferredRoot;
let spentDir;
let spentData;
let spentRoot;

const censusArgs = (data, rootDir, extra) => [
  '--since', CENSUS_SINCE, '--until', CENSUS_UNTIL, '--data-dir', data, '--root', rootDir,
  '--now-ms', String(CENSUS_NOW), ...extra,
];

function buildArmsFixture() {
  armsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-arms-'));
  armsData = path.join(armsDir, 'data');
  armsRoot = path.join(armsDir, 'projects');
  armsLanding = path.join(armsDir, 'landing-jobs');
  armsEmptyLanding = path.join(armsDir, 'landing-empty');
  for (const base of [armsData, armsRoot, armsLanding, armsEmptyLanding]) fs.mkdirSync(base, { recursive: true });

  armsLanes = armsLaneSpecs();
  for (const lane of armsLanes) emitLane(armsRoot, lane.transcript.replace(/\.jsonl$/, ''), lane.steps);

  // Costs: a1 $20 over exactly one day (00:00 on the 15th -> 00:00 on the 16th); a2 $20 in a single
  // call (the 1/24 lane-day floor); b1 $10 over one day; b2 $10 in a single call. The pre-split
  // lane's $99 and the non-lane session's $7 are in the window and must appear in NEITHER arm.
  const usageFx = openUsageFixture(path.join(armsData, 'usage.db'));
  usageFx.add('ctm-lane-a1', 'claude-opus-5-5', '2026-11-15T00:00:00Z', 10000000, 'pa1', 100, 50000, 2000);
  usageFx.add('ctm-lane-a1', 'claude-opus-5-5', '2026-11-16T00:00:00Z', 10000000, 'pa2', 100, 50000, 2000);
  usageFx.add('ctm-lane-a2', 'claude-opus-5-5', '2026-11-15T00:00:00Z', 20000000, 'pa3', 100, 50000, 2000);
  usageFx.add('ctm-lane-b1', 'claude-opus-5-5', '2026-11-15T00:00:00Z', 5000000, 'pb1', 100, 50000, 2000);
  usageFx.add('ctm-lane-b1', 'claude-opus-5-5', '2026-11-16T00:00:00Z', 5000000, 'pb2', 100, 50000, 2000);
  usageFx.add('ctm-lane-b2', 'claude-opus-5-5', '2026-11-15T00:00:00Z', 10000000, 'pb3', 100, 50000, 2000);
  usageFx.add('ctm-lane-old', 'claude-opus-5-5', '2026-11-15T00:00:00Z', 99000000, 'po1', 100, 50000, 2000);
  usageFx.add('other-session', 'claude-opus-5-5', '2026-11-15T00:00:00Z', 7000000, 'px1', 100, 50000, 2000);
  usageFx.db.close();

  const core = new Database(path.join(armsData, 'core.db'));
  core.exec(CORE_DDL);
  // The telemetry db the census would read `lead-policy-applied` rows from. It exists (so the
  // no-write snapshot covers it) and it is empty, so table L reports every lane `unrecorded` and the
  // pre-existing hash assignment stands.
  const telemetry = openTelemetryFixture(path.join(armsData, 'telemetry.db'));
  telemetry.close();
  const insertAgent = core.prepare('insert into agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path) values (?,?,?,?)');
  for (const lane of armsLanes) {
    // created_at is exactly ARMS_SINCE: the boundary is inclusive.
    insertLane(core, lane.ticket, lane.session, `${ARMS_SINCE}T00:00:00Z`);
    insertAgent.run(`ag-${lane.session}`, lane.session, 'claude', path.join(armsRoot, lane.transcript));
  }
  insertLane(core, 'lane-presplit', 'ctm-lane-old', '2026-11-14T23:59:59Z');
  core.close();

  const byArm = (arm) => armsLanes.filter((lane) => armOf(lane.ticket) === arm);
  writeJob(armsLanding, 'a1-landed.json', {
    id: 'a1-landed', contract: 1, state: 'landed', submittedBy: { session: byArm('A')[0].session, pid: 1, cwd: armsDir },
  });
  writeJob(armsLanding, 'a2-landed-culprit.json', {
    id: 'a2-landed-culprit', contract: 1, state: 'landed', submittedBy: { session: byArm('A')[1].session },
    postMergeCulprit: { at: '2026-11-16T01:00:00Z', rerun: 'npm test', wake: 'your commit broke a test' },
  });
  writeJob(armsLanding, 'b1-failed.json', {
    id: 'b1-failed', contract: 1, state: 'failed', submittedBy: { session: byArm('B')[0].session },
  });
  writeJob(armsLanding, 'b2-landed.json', {
    id: 'b2-landed', contract: 1, state: 'landed', submittedBy: { session: byArm('B')[1].session },
  });
  writeJob(armsLanding, 'b2-landed-culprit.json', {
    id: 'b2-landed-culprit', contract: 1, state: 'landed', submittedBy: { session: byArm('B')[1].session },
    postMergeCulprit: { at: '2026-11-16T02:00:00Z' },
  });
  // A landed job by a session that is no lane at all, and one by the pre-split lane: both excluded.
  writeJob(armsLanding, 'stranger-landed.json', {
    id: 'stranger-landed', contract: 1, state: 'landed', submittedBy: { session: 'not-a-lane' },
  });
  writeJob(armsLanding, 'presplit-landed.json', {
    id: 'presplit-landed', contract: 1, state: 'landed', submittedBy: { session: 'ctm-lane-old' },
  });
  fs.writeFileSync(path.join(armsLanding, 'half-written.json'), '{"id":"half-written"');
}

// The other half: 20 lanes in each arm is the first lane count that earns a verdict, and the
// "insufficient lanes" line must then be gone. No usage rows, no transcripts: only the count and
// the verdict flag are under test here.
function buildVerdictFixture() {
  verdictDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-verdict-'));
  verdictData = path.join(verdictDir, 'data');
  verdictRoot = path.join(verdictDir, 'projects');
  verdictLanding = path.join(verdictDir, 'landing-empty');
  for (const base of [verdictData, verdictRoot, verdictLanding]) fs.mkdirSync(base, { recursive: true });
  const usageFx = openUsageFixture(path.join(verdictData, 'usage.db'));
  usageFx.db.close();
  const tickets = pickTickets(20);
  const core = new Database(path.join(verdictData, 'core.db'));
  core.exec(CORE_DDL);
  let index = 0;
  for (const arm of ['A', 'B']) {
    for (const ticket of tickets[arm]) {
      index += 1;
      insertLane(core, ticket, `ctm-verdict-${index}`, `${ARMS_SINCE}T00:00:00Z`);
    }
  }
  core.close();
}

// --- table L's hand-computed expectation -------------------------------------------------
//
// Arm A: $20 (a1, one lane-day) + $20 (a2, one call -> 1/24 lane-day) = $40 over 1 + 1/24 = 25/24
//   lane-days -> 40 * 24/25 = 38.4 $/lane-day. Two landed jobs (a1-landed, a2-landed-culprit) ->
//   40/2 = 20 $/landed job, one of them reopened. Re-reads: a1's window reads {one,three,two} = 3
//   with 2 re-reads (four.js is read before the compaction and again on call 21, outside the
//   window), a2's reads {a,b} = 2 with 1 -> 3/5 = 0.6.
// Arm B: $10 (b1, one lane-day) + $10 (b2, 1/24 lane-day) = $20 over 25/24 lane-days -> 19.2.
//   Two landed jobs (b2-landed, b2-landed-culprit; b1-failed is not landed) -> 20/2 = 10, one
//   reopened. Re-reads: b1's first window (4 reads, 1 re-read) + its second (2 reads, 1 re-read)
//   + b2's (2 reads, 0) = 2/8 = 0.25.
// Excluded: the pre-split lane's $99 and its landed job, the non-lane session's $7 and its job, the
// failed job, and everything in the files that are not jobs.
// Adds `contaminated`, `contaminated_usd` and `unrecorded` to each arm. The arms fixture's
// telemetry.db has no `lead-policy-applied` row at all, so no lane is contaminated and all four are
// `unrecorded`: the new columns read 0 except `unrecorded`, and every pre-existing number is unchanged.
const EXPECTED_L = {
  A: {
    contaminated: 0,
    contaminated_usd: 0,
    lanes: 2,
    reread_ratio: 0.6,
    reopen_count: 1,
    unrecorded: 2,
    usd_per_landed_job: 20,
    usd_per_lane_day: 38.4,
    verdict_ready: false,
  },
  B: {
    contaminated: 0,
    contaminated_usd: 0,
    lanes: 2,
    reread_ratio: 0.25,
    reopen_count: 1,
    unrecorded: 2,
    usd_per_landed_job: 10,
    usd_per_lane_day: 19.2,
    verdict_ready: false,
  },
  arms_since: ARMS_SINCE,
  rule: 'sha256(ticket_id) last hex digit parity: even=A',
};

// --- the hand-computed expectation (canonical, sorted-key JSON document) -------------------------
//
// Every number below is derived from the fixture by hand (role/family sums for A, the $>=5 and
// $>=10 filters for B, and the segment/replay arithmetic for G).

const EXPECTED = {
  A_daily: {
    '2026-11-10': { 'tl/opus': 12, tl_sessions_gt5: 1, total: 12 },
    '2026-11-14': { 'tl/opus': 21, tl_sessions_gt5: 1, total: 28 },
    '2026-11-15': { tl_sessions_gt5: 0, total: 8 },
  },
  B_roles: [
    ['tl', 'main', 'claude-opus-5-5', 2, 21],
    ['lead', 'main', 'claude-opus-5-5', 1, 8],
    ['em', 'main', 'claude-sonnet-5-5', 1, 7],
  ],
  B_tokens: {
    'claude-opus-5-5': { calls: 3, crB: 0, inM: 0, meanctxk: 27, outM: 0, usd: 29, w1M: 0, w5M: 0 },
  },
  C_top: [
    [21, 'tl', 2, 2, 35, 6, 'TL alpha lane'],
    [8, 'lead', 1, 1, 10, 0, 'Lead gamma'],
    [7, 'em', 1, 1, 5, 0, 'EM beta'],
  ],
  G_em: {
    compactions: 0,
    ctx_bands_pct: [0, 0, 0, 0, 0, 100],
    first_ctx_p50: 5000000,
    gaps_lt5_5to60_gt60: [1, 0, 0],
    mcp_bg_ack_calls: 0,
    mcp_bg_ack_usd: 0,
    peak_max: 5000000,
    peak_p50: 5000000,
    replay: { '200k': 2, '300k': 2, '400k': 2, '600k': 2, inf: 2 },
    tools: [['(text)', 2, 100]],
    transcripts: 1,
    triggers: [
      ['tn:mcp:memda_worker_wait', 1, 1, 50, 1, 1, 1, 1],
      ['other-user', 1, 1, 50, 1, 1, 1, 1],
    ],
    ttl5m_net_usd: 0,
    usd_est: 2,
  },
  G_lead: {
    compactions: 0,
    ctx_bands_pct: [0, 0, 0, 0, 0, 100],
    first_ctx_p50: 7000000,
    gaps_lt5_5to60_gt60: [0, 0, 0],
    mcp_bg_ack_calls: 0,
    mcp_bg_ack_usd: 0,
    peak_max: 7000000,
    peak_p50: 7000000,
    replay: { '200k': 2, '300k': 2, '400k': 2, '600k': 2, inf: 1 },
    tools: [['(text)', 1, 100]],
    transcripts: 1,
    triggers: [['other-user', 1, 1, 100, 1, 1.4, 1, 1]],
    ttl5m_net_usd: 0,
    usd_est: 1,
  },
  G_tl: {
    compactions: 0,
    ctx_bands_pct: [0, 0.3, 0.6, 1, 2.9, 95.2],
    first_ctx_p50: 100000,
    gaps_lt5_5to60_gt60: [38, 0, 0],
    mcp_bg_ack_calls: 1,
    mcp_bg_ack_usd: 0,
    peak_max: 900000,
    peak_p50: 900000,
    replay: { '200k': 4, '300k': 4, '400k': 3, '600k': 3, inf: 6 },
    tools: [['(text)', 6, 99], ['Bash:git', 0, 1]],
    transcripts: 1,
    triggers: [
      ['tn:bash', 1, 6, 99.7, 38, 0.04, 0, 0],
      ['other-user', 2, 0, 0.3, 0.5, 0.01, 2, 0],
    ],
    ttl5m_net_usd: 0,
    usd_est: 6,
  },
  files: { em: 1, lead: 1, tl: 1 },
};

// --- helpers -------------------------------------------------------------------------------------

function runCensus(args) {
  const stdout = [];
  const stderr = [];
  return census.main(args, {
    stdout: { write: (chunk) => { stdout.push(chunk); return true; } },
    stderr: { write: (chunk) => { stderr.push(chunk); return true; } },
  }).then((code) => ({ code, stdout: stdout.join(''), stderr: stderr.join('') }));
}

function baseArgs(extra = []) {
  return ['--since', SINCE, '--until', UNTIL, '--data-dir', dataDir, '--root', root, ...extra];
}

function armsArgs({ landing = null, extra = [] } = {}) {
  return [
    '--since', ARMS_SINCE, '--until', ARMS_UNTIL, '--data-dir', armsData, '--root', armsRoot,
    '--arms-since', ARMS_SINCE, '--landing-dir', landing === null ? armsLanding : landing, ...extra,
  ];
}

function walkFiles(base, acc) {
  for (const name of fs.readdirSync(base)) {
    const full = path.join(base, name);
    const stat = fs.statSync(full);
    if (stat.isDirectory()) walkFiles(full, acc);
    else acc[full] = `${stat.mtimeMs}:${stat.size}`;
  }
  return acc;
}

before(() => {
  buildFixtures();
  buildArmsFixture();
  buildVerdictFixture();
  buildDeferredFixture();
  buildSpentRulingsFixture();
});
after(() => {
  for (const base of [dir, armsDir, verdictDir, deferredDir, spentDir]) {
    if (base) fs.rmSync(base, { recursive: true, force: true });
  }
});

// --- tables A, B and G ---------------------------------------------------------------------

test('--json equals the hand-computed document for tables A, B and G', async () => {
  const result = await runCensus(baseArgs(['--json']));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed, EXPECTED);
});

test('two --json runs are byte-identical and keys are sorted', async () => {
  const first = await runCensus(baseArgs(['--json']));
  const second = await runCensus(baseArgs(['--json']));
  assert.equal(first.stdout, second.stdout);
  const topLevel = Object.keys(JSON.parse(first.stdout));
  assert.deepEqual(topLevel, [...topLevel].sort());
});

test('Bash splits into git / grep-read / test-gate / land / sleep-poll / other', () => {
  assert.equal(census.toolName({ name: 'Bash', input: { command: 'cd /x && git status' } }), 'Bash:git');
  assert.equal(census.toolName({ name: 'Bash', input: { command: 'rg foo src' } }), 'Bash:grep-read');
  assert.equal(census.toolName({ name: 'Bash', input: { command: 'bash tools/test-gate.sh' } }), 'Bash:test-gate');
  assert.equal(census.toolName({ name: 'Bash', input: { command: 'bash bin/land.sh submit' } }), 'Bash:land');
  assert.equal(census.toolName({ name: 'Bash', input: { command: 'sleep 30' } }), 'Bash:sleep-poll');
  assert.equal(census.toolName({ name: 'Bash', input: { command: 'echo hi' } }), 'Bash:other');
  assert.equal(census.toolName({ name: 'Read', input: {} }), 'Read');
});

// --- (meta-test) ---------------------------------------------------------------------------

test('a lane past 400k replays cheaper at 400k than at infinity, and infinity equals usd_est', async () => {
  const result = await runCensus(baseArgs(['--json']));
  const tl = JSON.parse(result.stdout).G_tl;
  assert.ok(tl.peak_max > 400000, `the fixture lane must pass 400k, peak was ${tl.peak_max}`);
  assert.ok(tl.replay['400k'] < tl.replay.inf, `400k ${tl.replay['400k']} !< inf ${tl.replay.inf}`);
  assert.equal(tl.replay.inf, tl.usd_est);
});

// --- the no-write snapshot -----------------------------------------------------------------

test('the CLI writes no file under the data dir, the root or the landing dir', async () => {
  // The arms fixture's telemetry.db is part of the snapshot, so a run that wrote to (or
  // touched) a diagnostics db would fail this test, not just a run that wrote to usage/core.db.
  const snapshot = () => ({
    ...walkFiles(dataDir, {}),
    ...walkFiles(root, {}),
    ...walkFiles(landingDir, {}),
    ...walkFiles(armsData, {}),
  });
  const before = snapshot();
  const result = await runCensus(baseArgs(['--json']));
  assert.equal(result.code, 0);
  // ... and the same with table L switched on, which reads the landing dir and program_lanes.
  const arms = await runCensus(baseArgs(['--json', '--arms-since', ARMS_SINCE, '--landing-dir', landingDir]));
  assert.equal(arms.code, 0);
  // ... and once more against the fixture that HAS a telemetry db, so table P and table L both read it.
  const withTelemetry = await runCensus(armsArgs({ extra: ['--json'] }));
  assert.equal(withTelemetry.code, 0);
  const after = snapshot();
  assert.deepEqual(after, before);
  assert.ok(Object.keys(before).length >= 7, 'fixture should expose the two DBs, three transcripts and the landing dir');
  assert.ok(
    Object.keys(before).includes(path.join(armsData, 'telemetry.db')),
    'the snapshot must cover the telemetry db',
  );
});

// --- Table L ------------------------------------------------------

test('--json --arms-since equals the hand-computed per-arm document', async () => {
  const result = await runCensus(armsArgs({ extra: ['--json'] }));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout).L, EXPECTED_L);
});

test('the arm rule is the spawn side rule, and the re-read window is 20 calls', () => {
  // Real-shaped lane tickets plus the fixture's own ids: the census must agree with the rule
  // computed here (node:crypto), which is also how the fixture picked its arms.
  for (const ticket of ['lane_00000000000000c1', 'lane_00000000000000c2', 'tk-000', 'tk-001', 'tk-002', 'tk-003']) {
    assert.equal(census.armForTicket(ticket), armOf(ticket), ticket);
  }
  // Number(sha256('tk-000').slice(-1)) parity: pin the fixture's own split, so EXPECTED_L's arm
  // names cannot silently swap.
  assert.deepEqual(armsLanes.map((lane) => armOf(lane.ticket)), ['A', 'A', 'B', 'B']);
  assert.equal(census.REREAD_CALLS, 20);
  assert.equal(census.ARMS_VERDICT_MIN, 20);
});

test('fewer than 20 lanes per arm prints "insufficient lanes ... no verdict"', async () => {
  const result = await runCensus(armsArgs());
  assert.equal(result.code, 0);
  const lines = result.stdout.split('\n');
  assert.ok(lines.includes(`L_arms  arms_since=${ARMS_SINCE}  rule=${EXPECTED_L.rule}`), 'L_arms header');
  assert.ok(lines.includes('  A  lanes=2 usd_per_lane_day=38.4 usd_per_landed_job=20 reread_ratio=0.6 '
    + 'reopen_count=1 verdict_ready=false contaminated=0 contaminated_usd=0 unrecorded=2'), 'arm A line');
  assert.ok(lines.includes('  B  lanes=2 usd_per_lane_day=19.2 usd_per_landed_job=10 reread_ratio=0.25 '
    + 'reopen_count=1 verdict_ready=false contaminated=0 contaminated_usd=0 unrecorded=2'), 'arm B line');
  assert.ok(
    result.stdout.includes('insufficient lanes (2 < 20 per arm); no verdict'),
    'the no-verdict line must be under the table',
  );
});

test('20 lanes in each arm earns a verdict and drops the line', async () => {
  const args = [
    '--since', ARMS_SINCE, '--until', ARMS_UNTIL, '--data-dir', verdictData, '--root', verdictRoot,
    '--arms-since', ARMS_SINCE, '--landing-dir', verdictLanding,
  ];
  const result = await runCensus(args);
  assert.equal(result.code, 0);
  const L = JSON.parse((await runCensus([...args, '--json'])).stdout).L;
  assert.deepEqual([L.A.lanes, L.B.lanes], [20, 20]);
  assert.equal(L.A.verdict_ready, true);
  assert.equal(L.B.verdict_ready, true);
  assert.equal(result.stdout.includes('insufficient lanes'), false, 'no verdict line above 20 lanes per arm');
});

test('with no landed job in the arm the $ per landed job is null, never a 0', async () => {
  const result = await runCensus(armsArgs({ landing: armsEmptyLanding, extra: ['--json'] }));
  assert.equal(result.code, 0);
  const L = JSON.parse(result.stdout).L;
  assert.deepEqual([L.A.lanes, L.B.lanes], [2, 2]);
  assert.equal(L.A.usd_per_landed_job, null);
  assert.equal(L.B.usd_per_landed_job, null);
  assert.equal(L.A.reopen_count, 0);
  assert.equal(L.B.reopen_count, 0);
  // The re-read metric does not depend on the landing dir.
  assert.equal(L.A.reread_ratio, 0.6);
  assert.equal(L.A.usd_per_lane_day, 38.4);
});

test('lanes created before --arms-since are in neither arm, and L is absent without the flag', async () => {
  // The main fixture's only lane predates ARMS_SINCE, as does its single landed job: both arms are
  // empty and every ratio is null/0 rather than a number built from the pre-split lane.
  const withFlag = await runCensus(baseArgs(['--json', '--arms-since', ARMS_SINCE, '--landing-dir', landingDir]));
  assert.equal(withFlag.code, 0);
  assert.deepEqual(JSON.parse(withFlag.stdout).L, {
    A: {
      contaminated: 0, contaminated_usd: 0, lanes: 0, reread_ratio: null, reopen_count: 0, unrecorded: 0,
      usd_per_landed_job: null, usd_per_lane_day: null, verdict_ready: false,
    },
    B: {
      contaminated: 0, contaminated_usd: 0, lanes: 0, reread_ratio: null, reopen_count: 0, unrecorded: 0,
      usd_per_landed_job: null, usd_per_lane_day: null, verdict_ready: false,
    },
    arms_since: ARMS_SINCE,
    rule: EXPECTED_L.rule,
  });

  // Without --arms-since the document is the earlier one: no L key at all (the deepEqual
  // against EXPECTED, which has no L, is the byte-for-byte form of the same guarantee), and two
  // runs are byte-identical.
  const without = await runCensus(baseArgs(['--json']));
  const again = await runCensus(baseArgs(['--json']));
  assert.equal(without.code, 0);
  assert.equal(Object.keys(JSON.parse(without.stdout)).includes('L'), false);
  assert.equal(without.stdout, again.stdout);
});

// --- exit codes ----------------------------------------------------------------------------------

test('exit 1 on a usage error, naming the problem', async () => {
  const missing = await runCensus(['--until', UNTIL]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--since/);

  const bad = await runCensus(['--since', SINCE, '--until', 'nope']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /YYYY-MM-DD/);

  const unknown = await runCensus([...baseArgs(), '--wat']);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /unknown argument/);

  const badArms = await runCensus([...baseArgs(), '--arms-since', 'yesterday']);
  assert.equal(badArms.code, 1);
  assert.match(badArms.stderr, /--arms-since needs YYYY-MM-DD/);

  const noArmsValue = await runCensus([...baseArgs(), '--arms-since']);
  assert.equal(noArmsValue.code, 1);
  assert.match(noArmsValue.stderr, /--arms-since needs a value/);
});

// --- `--since` takes an instant, not only a day ------------------------------------------

test('--since takes a day or an ISO-8601 instant, normalised to canonical UTC', () => {
  // A bare day keeps the calendar-day meaning it always had (midnight UTC), byte for byte.
  assert.equal(census.parseSince('2026-11-14'), '2026-11-14');
  assert.equal(census.parseArgs(['--since', SINCE, '--until', UNTIL]).since, SINCE);
  assert.equal(census.sinceMs('2026-11-14'), Date.parse('2026-11-14T00:00:00Z'));

  // An instant, with or without milliseconds, and with an offset as well as `Z`.
  assert.equal(census.parseSince('2026-11-16T21:50:00Z'), '2026-11-16T21:50:00.000Z');
  assert.equal(census.parseSince('2026-11-16T21:50:00.250Z'), '2026-11-16T21:50:00.250Z');
  assert.equal(census.parseSince('2026-11-16T21:50:00+00:00'), '2026-11-16T21:50:00.000Z');
  assert.equal(census.parseSince('2026-11-16T22:50:00+01:00'), '2026-11-16T21:50:00.000Z');
  assert.equal(census.parseArgs(['--since', '2026-11-16T21:50:00Z', '--until', UNTIL]).since,
    '2026-11-16T21:50:00.000Z');
  assert.equal(census.sinceMs('2026-11-16T21:50:00Z'), Date.parse('2026-11-16T21:50:00Z'));

  // One parser, every mode: `--mix` and `--lanes` read `--since` through exactly this one.
  assert.equal(census.parseArgs(['--mix', '--since', '2026-11-16T21:50:00Z']).since, '2026-11-16T21:50:00.000Z');
  assert.equal(census.parseArgs(['--lanes', '--since', '2026-11-16T22:50:00+01:00']).since, '2026-11-16T21:50:00.000Z');

  // `--until` and `--arms-since` are window BOUNDS, not a readout's start: they stay days.
  assert.throws(() => census.parseArgs(['--since', SINCE, '--until', '2026-11-16T21:50:00Z']),
    /--until needs YYYY-MM-DD/);
  assert.throws(() => census.parseArgs([...baseArgs(), '--arms-since', '2026-11-16T21:50:00Z']),
    /--arms-since needs YYYY-MM-DD/);
});

test('a --since that is neither a day nor an instant is still the usage error it was', async () => {
  for (const value of ['yesterday', '2026-11-16T21:50', '2026-11-16 21:50:00', '2026-13-40T99:99:99Z', '']) {
    assert.throws(() => census.parseSince(value), /--since needs YYYY-MM-DD or an ISO-8601 instant/, value);
  }
  const bad = await runCensus(['--since', '2026-11-16T21:50:00', '--until', UNTIL,
    '--data-dir', dataDir, '--root', root]);
  assert.equal(bad.code, 1);
  assert.equal(bad.stdout, '');
  assert.match(bad.stderr, /--since needs YYYY-MM-DD/);
  assert.match(bad.stderr, /got 2026-11-16T21:50:00/);
});

test('an instant --since starts the document at the instant, not at that day', async () => {
  // tl-alpha has a $15 call at 2026-11-14T00:00:00Z and a $6 call at 06:00:00Z, em-beta a $7 call
  // at 01:00:00Z. Starting at 06:00:00Z on the 14th keeps the $6 call only: $8 (Lead gamma) then $6.
  const result = await runCensus(['--since', '2026-11-14T06:00:00Z', '--until', UNTIL,
    '--data-dir', dataDir, '--root', root, '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const doc = JSON.parse(result.stdout);
  assert.deepEqual(doc.C_top.map((row) => [row[0], row[6]]),
    [[8, 'Lead gamma'], [6, 'TL alpha lane']]);
  // ...and the same run with the day it falls in is a different document — the instant is doing work.
  const day = await runCensus(['--since', '2026-11-14', '--until', UNTIL,
    '--data-dir', dataDir, '--root', root, '--json']);
  assert.equal(day.code, 0, day.stderr);
  assert.deepEqual(JSON.parse(day.stdout).C_top.map((row) => [row[0], row[6]]),
    [[21, 'TL alpha lane'], [8, 'Lead gamma'], [7, 'EM beta']]);
});

test('exit 2 when a DB or the root is unreadable, naming it', async () => {
  const noDb = await runCensus(['--since', SINCE, '--until', UNTIL, '--data-dir', path.join(dir, 'missing'), '--root', root]);
  assert.equal(noDb.code, 2);
  assert.match(noDb.stderr, /usage\.db|core\.db/);

  const noRoot = await runCensus(['--since', SINCE, '--until', UNTIL, '--data-dir', dataDir, '--root', path.join(dir, 'nope')]);
  assert.equal(noRoot.code, 2);
  assert.match(noRoot.stderr, /--root/);
});

// --- Table P's `deferred` ------------------------------------------------------------------
//
// Its own tmpdirs and its own CLOCK: `--now-ms` is the clock seam, so "deferred 2 h"
// and "deferred 10 min" are fixed numbers rather than a race against the wall clock. The diagnostic
// rows are written the way the producer writes them — SQLite `datetime('now')`, UTC — and the payload
// field names are the ones `lib/lead-policy-drift-relaunch.js` records, not guessed ones:
//   lead-policy-drift             {case, applied_window, expected_window}
//   lead-policy-relaunch-deferred {protections}
//   lead-policy-relaunch          {attempt, started}      (only started:true is a relaunch)
//   lead-policy-drift-gave-up     {attempts}
// Invented ids only, all longer than 8 characters, so the `session.slice(0, 8)` rule is measured.

function addDiagnostic(db, sessionId, event, ms, details) {
  db.prepare('insert into session_diagnostics (session_id, event, details_json, created_at) values (?,?,?,?)')
    .run(sessionId, event, JSON.stringify(details), sqliteTs(ms));
}

// S1 is deferred 2 h by a background shell and burns $7 in 2 Claude calls after that first deferral
// (a $1 call BEFORE it and a $9 non-Claude call after it must both stay out); S2 is deferred 10 min
// (too young to be stuck); S3 was deferred and then RELAUNCHED.
function buildDeferredFixture() {
  deferredDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-deferred-'));
  deferredData = path.join(deferredDir, 'data');
  deferredRoot = path.join(deferredDir, 'projects');
  fs.mkdirSync(deferredData, { recursive: true });
  fs.mkdirSync(deferredRoot, { recursive: true });

  const usageFx = openUsageFixture(path.join(deferredData, 'usage.db'));
  usageFx.add('defer1-stale-lead-01', 'claude-opus-5-5', censusIso(minutesBefore(180)), 1000000, 'p1', 10, 100, 10);
  usageFx.add('defer1-stale-lead-01', 'claude-opus-5-5', censusIso(minutesBefore(90)), 5000000, 'p2', 10, 100, 10);
  usageFx.add('defer1-stale-lead-01', 'claude-sonnet-5-5', censusIso(minutesBefore(30)), 2000000, 'p3', 10, 100, 10);
  usageFx.add('defer1-stale-lead-01', 'gpt-5-codex', censusIso(minutesBefore(45)), 9000000, 'p4', 10, 100, 10);
  usageFx.db.close();

  const core = new Database(path.join(deferredData, 'core.db'));
  core.exec(CORE_DDL);
  const member = core.prepare('insert into program_members values (?,?,?,?,?,?)');
  member.run('defer1-stale-lead-01', 'prog-1', 'lead', null, 0, '2026-11-15T00:00:00Z');
  member.run('defer2-young-lead-02', 'prog-1', 'lead', null, 0, '2026-11-15T00:00:00Z');
  member.run('defer3-relaunched-lead-03', 'prog-1', 'em', null, 0, '2026-11-15T00:00:00Z');
  const title = core.prepare('insert into ctm_sessions values (?,?)');
  title.run('defer1-stale-lead-01', 'stale lead one');
  title.run('defer2-young-lead-02', 'young lead two');
  title.run('defer3-relaunched-lead-03', 'relaunched lead three');
  core.close();

  const telemetry = openTelemetryFixture(path.join(deferredData, 'telemetry.db'));
  addDiagnostic(telemetry, 'defer1-stale-lead-01', 'lead-policy-drift', minutesBefore(125),
    { case: 'window-mismatch', applied_window: 1000000, expected_window: 600000 });
  addDiagnostic(telemetry, 'defer1-stale-lead-01', 'lead-policy-relaunch-deferred', minutesBefore(120),
    { protections: ['background-shell'] });
  addDiagnostic(telemetry, 'defer2-young-lead-02', 'lead-policy-relaunch-deferred', minutesBefore(10),
    { protections: ['background-shell'] });
  addDiagnostic(telemetry, 'defer3-relaunched-lead-03', 'lead-policy-relaunch-deferred', minutesBefore(180),
    { protections: ['recent-activity-5m'] });
  addDiagnostic(telemetry, 'defer3-relaunched-lead-03', 'lead-policy-relaunch', minutesBefore(150),
    { attempt: 1, started: true });
  telemetry.close();
}

// The rulings fixture. S4 is deferred, then has a SPENT attempt (`started:false`) — it is
// still stuck — and its `last_protections` is the NEWEST deferral's set; one of its two counted calls
// is stamped with the PROVIDER session id and resolves through `agent_sessions` (`maps.a2c`). S5 was
// relaunched five hours ago and deferred again two hours ago: the rule lists it on the later
// deferral, where the literal "first deferral ever" reading would hide it behind that old relaunch.
function buildSpentRulingsFixture() {
  spentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-spent-'));
  spentData = path.join(spentDir, 'data');
  spentRoot = path.join(spentDir, 'projects');
  fs.mkdirSync(spentData, { recursive: true });
  fs.mkdirSync(spentRoot, { recursive: true });

  const usageFx = openUsageFixture(path.join(spentData, 'usage.db'));
  usageFx.add('ag-spent-4', 'claude-opus-5-5', censusIso(minutesBefore(110)), 3000000, 'px1', 10, 100, 10);
  usageFx.add('spent4-attempt-04', 'claude-opus-5-5', censusIso(minutesBefore(30)), 1000000, 'px2', 10, 100, 10);
  usageFx.db.close();

  const core = new Database(path.join(spentData, 'core.db'));
  core.exec(CORE_DDL);
  const member = core.prepare('insert into program_members values (?,?,?,?,?,?)');
  member.run('spent4-attempt-04', 'prog-1', 'tl', null, 0, '2026-11-15T00:00:00Z');
  member.run('episode5-lead-05', 'prog-1', 'lead', null, 0, '2026-11-15T00:00:00Z');
  const title = core.prepare('insert into ctm_sessions values (?,?)');
  title.run('spent4-attempt-04', 'spent attempt four');
  title.run('episode5-lead-05', 'episode lead five');
  core.prepare('insert into agent_sessions (agent_session_id,ctm_session_id,provider,jsonl_path) values (?,?,?,?)')
    .run('ag-spent-4', 'spent4-attempt-04', 'claude', '');
  core.close();

  const telemetry = openTelemetryFixture(path.join(spentData, 'telemetry.db'));
  addDiagnostic(telemetry, 'spent4-attempt-04', 'lead-policy-relaunch-deferred', minutesBefore(120),
    { protections: ['background-shell'] });
  addDiagnostic(telemetry, 'spent4-attempt-04', 'lead-policy-relaunch', minutesBefore(100),
    { attempt: 1, started: false });
  addDiagnostic(telemetry, 'spent4-attempt-04', 'lead-policy-relaunch-deferred', minutesBefore(90),
    { protections: ['recent-activity-5m'] });
  addDiagnostic(telemetry, 'episode5-lead-05', 'lead-policy-relaunch', minutesBefore(300),
    { attempt: 1, started: true });
  addDiagnostic(telemetry, 'episode5-lead-05', 'lead-policy-relaunch-deferred', minutesBefore(120),
    { protections: ['background-shell'] });
  telemetry.close();
}

test('P.deferred holds only a session deferred >= 30 min with no relaunch after it', async () => {
  const result = await runCensus(censusArgs(deferredData, deferredRoot, ['--json']));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout).P.deferred, [
    {
      applied_window: 1000000,
      calls_since_first_deferral: 2,
      expected_window: 600000,
      first_deferred_at: censusIso(minutesBefore(120)),
      last_protections: ['background-shell'],
      relaunched_at: null,
      role: 'lead',
      session: 'defer1-s',
      title: 'stale lead one',
      usd_since_first_deferral: 7,
    },
  ]);
});

test('the text output carries one stale-policy line under table P', async () => {
  const result = await runCensus(censusArgs(deferredData, deferredRoot, []));
  assert.equal(result.code, 0);
  assert.ok(result.stdout.includes(
    'stale policy: defer1-s stale lead one window 1000000→600000, deferred 2h by background-shell, $7 since',
  ), result.stdout);
});

test('a spent started:false attempt and a pre-episode relaunch still list', async () => {
  const result = await runCensus(censusArgs(spentData, spentRoot, ['--json']));
  assert.equal(result.code, 0);
  const rows = JSON.parse(result.stdout).P.deferred;
  assert.deepEqual(rows.map((row) => row.session), ['spent4-a', 'episode5']);
  assert.deepEqual(rows[0], {
    applied_window: null,
    calls_since_first_deferral: 2,
    expected_window: null,
    first_deferred_at: censusIso(minutesBefore(120)),
    last_protections: ['recent-activity-5m'],
    relaunched_at: null,
    role: 'tl',
    session: 'spent4-a',
    title: 'spent attempt four',
    usd_since_first_deferral: 4,
  });
  assert.deepEqual(rows[1], {
    applied_window: null,
    calls_since_first_deferral: 0,
    expected_window: null,
    first_deferred_at: censusIso(minutesBefore(120)),
    last_protections: ['background-shell'],
    relaunched_at: null,
    role: 'lead',
    session: 'episode5',
    title: 'episode lead five',
    usd_since_first_deferral: 0,
  });
});

test('with none of these rows, table P is what it was (no key, no line, same bytes)', async () => {
  const plain = await runCensus(armsArgs({ extra: ['--json'] }));
  assert.equal(plain.code, 0);
  const parsed = JSON.parse(plain.stdout);
  assert.deepEqual(Object.keys(parsed.P).sort(), ['by_role', 'stale_sessions', 'totals'],
    'no deferred key without a stuck session');
  assert.ok(!plain.stdout.includes('stale policy'), 'no stale-policy line');

  // The arms fixture's telemetry.db is EMPTY, so one unrelated diagnostic row cannot move a byte of
  // the document: the pre-existing document is what both of these runs print.
  const withOther = path.join(deferredDir, 'unrelated-telemetry.db');
  const other = openTelemetryFixture(withOther);
  addDiagnostic(other, 'ctm-lane-a1', 'other-event', minutesBefore(60), { window: 250000 });
  addDiagnostic(other, 'ctm-lane-a1', 'lead-policy-drift-skipped', minutesBefore(30), { reason: 'ended-lane' });
  other.close();
  const withEmpty = path.join(deferredDir, 'empty-telemetry.db');
  openTelemetryFixture(withEmpty).close();
  const first = await runCensus(armsArgs({ extra: ['--json', '--telemetry-db', withOther] }));
  const second = await runCensus(armsArgs({ extra: ['--json', '--telemetry-db', withEmpty] }));
  assert.equal(first.stdout, second.stdout);
});

test('--now-ms takes epoch milliseconds, and says so when it does not', async () => {
  const missing = await runCensus(baseArgs(['--now-ms']));
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /--now-ms needs a value/);
  const bad = await runCensus(baseArgs(['--now-ms', 'soon']));
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--now-ms needs epoch milliseconds, got soon/);
});
