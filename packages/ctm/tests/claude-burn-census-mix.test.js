'use strict';

// @test-inputs: ../bin/claude-burn-census.js

// `--mix`. Like its sibling tests this file drives the CLI IN PROCESS through `main(argv,`
// io)` with in-memory sinks (unit tier: no child process), and asserts the printed document and the
// exit code directly.
//
// A fixture `usage.db` (four in-window Claude sessions — two opus, one fable, one sonnet that
// must NOT be selected — plus one opus session outside the window) and two fixture transcripts under
// `<projects-dir>/<project>/<session_id>.jsonl`, hand-built to hit every category, every trigger,
//   the `cache_creation.ephemeral_*` path AND its flat `cache_creation_input_tokens` fallback, the
//   Bash-`sleep` waiting rule, a two-tool call, a call with no tool at all, a `message.id` repeated
// across two records, an injected `<system-reminder>`, and one session with no transcript at all.
// EXPECTED below is hand-computed from those records (the arithmetic is in the comments).
// Canary string: it sits in a prompt, in a Bash tool input and inside a tool_result — and it
// must appear in NO output, text or `--json`.
// `--help` exits 0 and prints the usage; an unknown argument is still a usage error.
// No `process.env` is set at the top level and every DB handle this file opens is closed.
//
// Every fixture id and string is invented. Nothing here touches ~/.claude, the real data dir or a
// port; every read is of a file written into this test's own os.tmpdir() directory.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, before, after } = require('node:test');
const Database = require('better-sqlite3');

const census = require('../bin/claude-burn-census');

// The run's clock is pinned through the CLI's own internal seam (`--now-ms`), so the 24-hour window
// is a fixed interval and the run cannot race the wall clock.
const NOW = Date.parse('2026-11-16T12:00:00Z');
const BASE = Date.parse('2026-11-16T00:00:00Z');
const HOURS = 24;
const TOP = 5;
const at = (seconds) => new Date(BASE + seconds * 1000).toISOString();

// The canary is 18 chars: it is placed in a prompt, in a tool input and in a tool result.
const CANARY = 'CANARY-c4n4ry-9f3a';

let dir;
let dataDir;
let projectsDir;

// --- fixture builders ----------------------------------------------------------------------------

// usage.db: only the four columns the mix query reads.
const USAGE_DDL = `create table usage_calls (
    session_id text not null, ts integer not null, model text, cost_micros integer)`;

function openUsageFixture(file) {
  const db = new Database(file);
  db.exec(USAGE_DDL);
  const insert = db.prepare('insert into usage_calls (session_id,ts,model,cost_micros) values (?,?,?,?)');
  return { db, add: (session, tsIso, model, costMicros) => insert.run(session, Date.parse(tsIso), model, costMicros) };
}

// The three usage shapes the calls use. `U` carries the ephemeral pair (0/0); `Uflat` carries ONLY
// the flat `cache_creation_input_tokens`, which must be priced as the 1h class ($8/MTok).
const U = (cacheRead, output) => ({
  input_tokens: 0,
  cache_read_input_tokens: cacheRead,
  cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 0 },
  output_tokens: output,
});
const Uflat = (cacheRead, flatW1, output) => ({
  input_tokens: 0,
  cache_read_input_tokens: cacheRead,
  cache_creation_input_tokens: flatW1,
  output_tokens: output,
});

const assistant = (ts, id, usage, tools = []) => ({
  type: 'assistant',
  timestamp: at(ts),
  message: {
    id,
    role: 'assistant',
    model: 'claude-opus-5-5',
    content: tools.length === 0
      ? [{ type: 'text', text: 'ok' }]
      : tools.map((tool) => ({ type: 'tool_use', id: tool.id, name: tool.name, input: tool.input || {} })),
    usage,
  },
});
const ownerText = (ts, text) => ({ type: 'user', timestamp: at(ts), message: { role: 'user', content: text } });
const toolResult = (ts, toolUseId, content) => ({
  type: 'user',
  timestamp: at(ts),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
});
const emitTranscript = (sessionId, records) => {
  const project = path.join(projectsDir, '-home-fixture-project');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, `${sessionId}.jsonl`), `${records.map((r) => JSON.stringify(r)).join('\n')}\n`);
};

// lead0001 — 11 calls, every category and both trigger kinds.
//
//   a1  delegation  cr 1.0M + out 100k = $0.2 + $2.00 = 2,200,000 u   trig owner/plain-text (a turn)
//   a2  waiting     cr 0.5M + out  50k = $0.1 + $1.00 = 1,100,000 u   trig tool_result
//   a3  program     cr 0    + flat 100k = $0.8         =   800,000 u   trig tool_result
//   a4  messaging   cr 0    + out  10k = $0.2         =   200,000 u   trig tool_result
//   a5  worker-class cr 2.0M            = $0.4        =   400,000 u   trig tool_result
//   a6  harness     cr 0    + out   1k = $0.02        =    20,000 u   trig tool_result
//   a7  other-tool  cr 0    + out   2k = $0.04        =    40,000 u   trig tool_result
//   a8  waiting     cr 0    + out   3k = $0.06        =    60,000 u   trig tool_result (Bash sleep)
//   a9  text-only   cr 0    + out   4k = $0.08        =    80,000 u   trig tool_result
//   a10 harness     cr 0    + out   5k = $0.10        =   100,000 u   trig inj:system-reminder (a turn)
//   a11 worker-class cr 0   + out   6k = $0.12        =   120,000 u   trig tool_result (two tools)
//
//   => calls 11, $5.12 (rounds to 5.1 at 1 dp), turns 2, calls/turn 5.5, worker-class 2/11 = 18%.
function lead0001Records() {
  return [
    ownerText(1, `owner: start ${CANARY} — review the lane`),
    assistant(2, 'a1', U(1000000, 100000), [{ id: 'tu-a1', name: 'mcp__memda__memda_delegate_implementation' }]),
    toolResult(3, 'tu-a1', `${CANARY}${'x'.repeat(500)}`), // 518 chars, and the canary
    assistant(4, 'a2', U(500000, 50000), [{ id: 'tu-a2', name: 'mcp__memda__memda_worker_wait' }]),
    toolResult(5, 'tu-a2', 'y'.repeat(200)),
    assistant(6, 'a3', Uflat(0, 100000, 0), [{ id: 'tu-a3', name: 'mcp__memda__memda_program_report' }]),
    toolResult(7, 'tu-a3', 'z'.repeat(100)),
    assistant(8, 'a4', U(0, 10000), [{ id: 'tu-a4', name: 'mcp__memda__memda_session_ask' }]),
    toolResult(9, 'tu-a4', 'q'.repeat(80)),
    assistant(10, 'a5', U(2000000, 0), [{ id: 'tu-a5', name: 'Read' }]),
    toolResult(11, 'tu-a5', 'w'.repeat(60)),
    assistant(12, 'a6', U(0, 1000), [{ id: 'tu-a6', name: 'ToolSearch' }]),
    toolResult(13, 'tu-a6', 'e'.repeat(40)),
    assistant(14, 'a7', U(0, 2000), [{ id: 'tu-a7', name: 'WebFetch' }]),
    toolResult(15, 'tu-a7', 'r'.repeat(20)),
    // The Bash input carries the canary: `lstrip().startswith('sleep')` is what makes it `waiting`.
    assistant(16, 'a8', U(0, 3000), [{ id: 'tu-a8', name: 'Bash', input: { command: `sleep 300 ${CANARY}` } }]),
    toolResult(17, 'tu-a8', 't'.repeat(30)),
    assistant(18, 'a9', U(0, 4000)),
    ownerText(19, `<system-reminder>${CANARY} injected reminder</system-reminder>`),
    assistant(20, 'a10', U(0, 5000), [{ id: 'tu-a10', name: 'Skill' }]),
    toolResult(21, 'tu-a10', 'u'.repeat(10)),
    assistant(22, 'a11', U(0, 6000), [
      { id: 'tu-a11', name: 'Grep' },
      { id: 'tu-a11b', name: 'Glob' },
    ]),
  ];
}

// lead0002 — 2 calls: one delegation (its own turn) and one plain-Bash worker-class call.
//   b1 $0.02 = 20,000 u  ·  b2 $0.04 = 40,000 u  =>  calls 2, $0.06 (0.1 at 1 dp), turns 1.
function lead0002Records() {
  return [
    ownerText(60, `owner: resume ${CANARY}`),
    assistant(61, 'b1', U(0, 1000), [{ id: 'tu-b1', name: 'mcp__memda__memda_resume_worker' }]),
    toolResult(62, 'tu-b1', 'r'.repeat(1000)),
    assistant(63, 'b2', U(0, 2000), [{ id: 'tu-b2', name: 'Bash', input: { command: 'git status --short' } }]),
    toolResult(64, 'tu-b2', 's'.repeat(50)),
  ];
}

function buildFixtures() {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-burn-census-mix-'));
  dataDir = path.join(dir, 'data');
  projectsDir = path.join(dir, 'projects');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projectsDir, { recursive: true });

  const usage = openUsageFixture(path.join(dataDir, 'usage.db'));
  usage.add('lead0001', '2026-11-16T00:00:00Z', 'claude-opus-5-5', 4000000);
  usage.add('lead0001', '2026-11-16T01:00:00Z', 'claude-opus-5-5', 2000000); // 6,000,000 total
  usage.add('lead0002', '2026-11-16T02:00:00Z', 'claude-fable-5-2', 3000000);
  usage.add('lead0003', '2026-11-16T03:00:00Z', 'claude-opus-5-5', 1000000); // no transcript
  // Excluded: a non-opus/fable model.
  usage.add('sonnet0001', '2026-11-16T04:00:00Z', 'claude-sonnet-5-5', 9000000);
  // Excluded: before the 24 h window (the pinned clock is 2026-11-16T12:00:00Z).
  usage.add('old0001', '2026-11-14T00:00:00Z', 'claude-opus-5-5', 99000000);
  usage.db.close();

  emitTranscript('lead0001', lead0001Records());
  emitTranscript('lead0002', lead0002Records());
}

// --- the hand-computed document ----------------------------------------------------------
//
// Categories are ordered by `$` descending, ties by first appearance (delegation, waiting, program
// messaging, worker-class, harness, other-tool, text-only). Result rows are ordered by TOTAL
// characters descending — the ranking uses the char sum, not the count printed beside it — ties by
// first appearance.
const EXPECTED = {
  M_mix: {
    hours: HOURS,
    top: TOP,
    sessions: [
      { session: 'lead0001', calls: 11, usd: 5.1, turns: 2, calls_per_turn: 5.5, worker_pct: 18, deleg: 1, wait: 2 },
      { session: 'lead0002', calls: 2, usd: 0.1, turns: 1, calls_per_turn: 2, worker_pct: 50, deleg: 1, wait: 0 },
      { session: 'lead0003', note: 'no-transcript' },
    ],
    categories: [
      // $2.22 · ctx 1.0M/2 = 500k · out 101k/2 = 50,500 · tools 2/2 = 1.00 · one-tool 2/2 = 100%
      { category: 'delegation', calls: 2, usd: 2.2, ctx_k: 500, out: 50500, tools_per_call: 1, one_tool_pct: 100 },
      // $1.16 · ctx 0.5M/2 = 250k · out 53k/2 = 26,500 (a2 worker_wait + a8 Bash sleep)
      { category: 'waiting', calls: 2, usd: 1.2, ctx_k: 250, out: 26500, tools_per_call: 1, one_tool_pct: 100 },
      // $0.80 · the flat cache_creation_input_tokens priced as 1h: 100k/1 = 100k ctx
      { category: 'program', calls: 1, usd: 0.8, ctx_k: 100, out: 0, tools_per_call: 1, one_tool_pct: 100 },
      // $0.56 → 0.6 · ctx 2.0M/3 = 666,666 → 666k · out 8k/3 = 2,666 · tools 4/3 = 1.33 · one 2/3 = 66%
      { category: 'worker-class', calls: 3, usd: 0.6, ctx_k: 666, out: 2666, tools_per_call: 1.33, one_tool_pct: 66 },
      { category: 'messaging', calls: 1, usd: 0.2, ctx_k: 0, out: 10000, tools_per_call: 1, one_tool_pct: 100 },
      // $0.12 → 0.1 · out 6k/2 = 3,000 (ToolSearch + Skill)
      { category: 'harness', calls: 2, usd: 0.1, ctx_k: 0, out: 3000, tools_per_call: 1, one_tool_pct: 100 },
      { category: 'text-only', calls: 1, usd: 0.1, ctx_k: 0, out: 4000, tools_per_call: 0, one_tool_pct: 0 },
      { category: 'other-tool', calls: 1, usd: 0, ctx_k: 0, out: 2000, tools_per_call: 1, one_tool_pct: 100 },
    ],
    // Owner text opened 2 calls (a1, b1), a tool_result opened 10 (a2..a9, a11, b2), one injected.
    triggers: { 'owner/plain-text': 2, tool_result: 10, injected: 1 },
    turn_openers: [['owner/plain-text', 2], ['inj:system-reminder', 1]],
    result_chars: {
      top: [
        ['memda_resume_worker', 1, 1000], // ranked by TOTAL chars, so the 1,000-char result leads
        ['memda_delegate_implementation', 1, 518], // CANARY (18) + 500
        ['memda_worker_wait', 1, 200],
        ['memda_program_report', 1, 100],
        ['memda_session_ask', 1, 80], // the 80-char tie with Bash goes to the earlier appearance
        ['Bash', 2, 40], // 30 (a8) + 50 (b2), 80/2
        ['Read', 1, 60],
        ['ToolSearch', 1, 40],
        ['WebFetch', 1, 20],
        ['Skill', 1, 10],
      ],
      total_chars: 2108,
    },
  },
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

function mixArgs(extra = []) {
  return ['--mix', '--hours', String(HOURS), '--top', String(TOP), '--data-dir', dataDir,
    '--projects-dir', projectsDir, '--now-ms', String(NOW), ...extra];
}

before(() => {
  buildFixtures();
});
after(() => {
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------

test('--mix --json equals the hand-computed document', async () => {
  const result = await runCensus(mixArgs(['--json']));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), EXPECTED);
});

test('--mix prints the three tables and one row per session', async () => {
  const result = await runCensus(mixArgs());
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^M_mix {2}hours=24 {2}top=5 {2}sessions=3$/m);
  assert.match(result.stdout, /^CAT delegation\s+calls\s+2 usd\s+2\.2 ctx_k\s+500 out\s+50500 tools\/call 1\.00 one-tool% 100$/m);
  assert.match(result.stdout, /^CAT waiting\s+calls\s+2 usd\s+1\.2 ctx_k\s+250 out\s+26500 tools\/call 1\.00 one-tool% 100$/m);
  assert.match(result.stdout, /^CAT worker-class\s+calls\s+3 usd\s+0\.6 ctx_k\s+666 out\s+2666 tools\/call 1\.33 one-tool% 66$/m);
  assert.match(result.stdout, /^CAT other-tool\s+calls\s+1 usd\s+0\.0 ctx_k\s+0 out\s+2000 tools\/call 1\.00 one-tool% 100$/m);
  assert.ok(result.stdout.includes('TRIGGER {"owner/plain-text":2,"tool_result":10,"injected":1}'), result.stdout);
  assert.ok(result.stdout.includes('TURN-OPENERS [["owner/plain-text",2],["inj:system-reminder",1]]'), result.stdout);
  assert.ok(result.stdout.includes('total_chars 2108'), result.stdout);
  assert.match(result.stdout, /^S lead0001 calls 11 usd 5\.1 turns 2 calls\/turn 5\.5 worker% 18 deleg 1 wait 2$/m);
  assert.match(result.stdout, /^S lead0002 calls 2 usd 0\.1 turns 1 calls\/turn 2\.0 worker% 50 deleg 1 wait 0$/m);
  assert.match(result.stdout, /^S lead0003 no-transcript$/m);
});

test('the defaults are --hours 24 and --top 15', async () => {
  const result = await runCensus(['--mix', '--data-dir', dataDir, '--projects-dir', projectsDir,
    '--now-ms', String(NOW), '--json']);
  assert.equal(result.code, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(census.MIX_DEFAULT_HOURS, 24);
  assert.equal(census.MIX_DEFAULT_TOP, 15);
  assert.equal(parsed.M_mix.hours, 24);
  assert.equal(parsed.M_mix.top, 15);
  assert.deepEqual(parsed.M_mix.categories, EXPECTED.M_mix.categories);
});

test('two runs are byte-identical', async () => {
  const first = await runCensus(mixArgs());
  const second = await runCensus(mixArgs());
  assert.equal(first.stdout, second.stdout);
});

// ---------------------------------------------------------------------------------------

test('the canary in a prompt, a tool input and a tool result never reaches stdout', async () => {
  const text = await runCensus(mixArgs());
  const json = await runCensus(mixArgs(['--json']));
  // The fixture really does carry the canary in all three places (the tool-result clone included).
  assert.ok(lead0001Records().some((record) => JSON.stringify(record).includes(CANARY)));
  for (const output of [text.stdout, json.stdout]) {
    assert.equal(output.includes(CANARY), false, 'the canary must never be printed');
    assert.equal(output.includes('CANARY'), false, 'and not even the canary tag');
    assert.equal(output.includes('x'.repeat(20)), false, 'nor tool-result content');
  }
  // ...while the analysis itself did run: the injected tag NAME is reported, and nothing else of it.
  assert.ok(json.stdout.includes('"inj:system-reminder"'), 'the injected tag name must be reported');
  assert.equal(json.stdout.includes('injected reminder'), false, 'the injected text must not be');
});

// `--since` is the window START, the alternative to --hours

test('--mix takes --since (a day or an instant) as the window start instead of --hours', async () => {
  // The fixture's usage rows are at 00:00, 01:00, 02:00 (lead0001 x2, lead0002) and 03:00
  // (lead0003); sonnet0001 is never selected and old0001 is a day earlier.
  const result = await runCensus(['--mix', '--since', '2026-11-16T01:30:00Z', '--top', String(TOP),
    '--data-dir', dataDir, '--projects-dir', projectsDir, '--now-ms', String(NOW), '--json']);
  assert.equal(result.code, 0, result.stderr);
  const mix = JSON.parse(result.stdout).M_mix;
  assert.equal(mix.since, '2026-11-16T01:30:00.000Z', 'the window start, normalised to canonical UTC');
  assert.equal(mix.hours, undefined, 'the window is named by --since, not by a --hours span');
  assert.equal(mix.top, TOP);
  assert.deepEqual(mix.sessions.map((row) => row.session), ['lead0002', 'lead0003'],
    'lead0001 has no call at or after the instant');

  // The text form names the window it used.
  const text = await runCensus(['--mix', '--since', '2026-11-16T01:30:00Z', '--data-dir', dataDir,
    '--projects-dir', projectsDir, '--now-ms', String(NOW)]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^M_mix {2}since=2026-11-16T01:30:00\.000Z {2}top=15 {2}sessions=2$/m);

  // A bare day still works, and it is midnight UTC (the calendar-day rule).
  const day = await runCensus(['--mix', '--since', '2026-11-15', '--data-dir', dataDir,
    '--projects-dir', projectsDir, '--now-ms', String(NOW), '--json']);
  assert.equal(day.code, 0, day.stderr);
  assert.equal(JSON.parse(day.stdout).M_mix.since, '2026-11-15');
  assert.deepEqual(JSON.parse(day.stdout).M_mix.sessions.map((row) => row.session),
    ['lead0001', 'lead0002', 'lead0003'], 'a bare day is its midnight UTC, so the 16th is included');
});

test('--mix refuses --since and --hours together, naming both', async () => {
  const both = await runCensus(['--mix', '--since', '2026-11-16T01:30:00Z', '--hours', '24',
    '--data-dir', dataDir, '--projects-dir', projectsDir, '--now-ms', String(NOW)]);
  assert.equal(both.code, 1);
  assert.equal(both.stdout, '');
  assert.match(both.stderr, /--since/);
  assert.match(both.stderr, /--hours/);
  assert.match(both.stderr, /not both/);
  assert.throws(() => census.parseArgs(['--mix', '--since', '2026-11-16T01:30:00Z', '--hours', '6']),
    /--mix takes --since or --hours, not both/);

  // --hours alone is untouched (its default is still recorded), and --since alone is not a conflict.
  assert.equal(census.parseArgs(['--mix', '--hours', '6']).hours, 6);
  assert.equal(census.parseArgs(['--mix', '--hours', '6']).hoursGiven, true);
  assert.equal(census.parseArgs(['--mix']).hoursGiven, false);
  assert.equal(census.parseArgs(['--mix', '--since', '2026-11-15']).since, '2026-11-15');
});

// ---------------------------------------------------------------------------------------

test('--help exits 0 and prints the usage', async () => {
  const result = await runCensus(['--help']);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.match(result.stdout, /^usage:/);
  assert.match(result.stdout, /--mix \[--hours 24 \| --since <YYYY-MM-DD\|ISO-8601 instant>\] \[--top 15\]/);
  assert.match(result.stdout, /exit 0 printed/);
});

test('an unknown argument is still a usage error (exit 1)', async () => {
  const result = await runCensus(['--mix', '--nope']);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /unknown argument --nope/);
});

test('--mix does not need --since or --until, and an unreadable --projects-dir is exit 2', async () => {
  assert.equal((await runCensus(mixArgs())).code, 0);
  const missing = await runCensus(['--mix', '--data-dir', dataDir, '--projects-dir',
    path.join(dir, 'nope'), '--now-ms', String(NOW)]);
  assert.equal(missing.code, 2);
  assert.match(missing.stderr, /--projects-dir is unreadable/);
});

test('--hours/--top validate their values', async () => {
  const parsed = census.parseArgs(['--mix', '--hours', '6', '--top', '3']);
  assert.equal(parsed.hours, 6);
  assert.equal(parsed.top, 3);
  assert.throws(() => census.parseArgs(['--mix', '--hours', 'nope']), /--hours needs a positive number/);
  assert.throws(() => census.parseArgs(['--mix', '--top', '2.5']), /--top needs a positive integer/);
  assert.throws(() => census.parseArgs(['--hours', '1']), /--since YYYY-MM-DD is required/);
});

// --- the classifiers, directly (they are the whole taxonomy) -------------------------------------

test('mixCategory follows the reference precedence: delegation › program › messaging › waiting › worker-class › harness', () => {
  assert.equal(census.mixCategory([], false), 'text-only');
  assert.equal(census.mixCategory(['mcp__memda__memda_delegate_implementation'], false), 'delegation');
  assert.equal(census.mixCategory(['mcp__memda__memda_program_report'], false), 'program');
  assert.equal(census.mixCategory(['mcp__memda__memda_session_ask'], false), 'messaging');
  assert.equal(census.mixCategory(['mcp__memda__memda_worker_wait'], false), 'waiting');
  assert.equal(census.mixCategory(['Bash'], true), 'waiting');
  assert.equal(census.mixCategory(['Bash'], false), 'worker-class');
  assert.equal(census.mixCategory(['ToolSearch'], false), 'harness');
  assert.equal(census.mixCategory(['WebFetch'], false), 'other-tool');
  // Precedence: a call holding both a delegating and a worker tool is delegation.
  assert.equal(census.mixCategory(['mcp__memda__memda_resume_worker', 'Read'], false), 'delegation');
});

test('mixTrigger reports the kind and the injected tag NAME only', () => {
  assert.equal(census.mixTrigger({ message: { content: `${CANARY} an owner prompt` } }), 'owner/plain-text');
  assert.equal(census.mixTrigger({ message: { content: [{ type: 'tool_result', content: 'x' }] } }), 'tool_result');
  assert.equal(census.mixTrigger({ message: { content: `<system-reminder>${CANARY}</system-reminder>` } }), 'inj:system-reminder');
  // The tag pattern is `<` + `[a-zA-Z_-]+` with no closing `>` required; a non-letter
  // right after the `<` is the only `?`.
  assert.equal(census.mixTrigger({ message: { content: '<not a tag' } }), 'inj:not');
  assert.equal(census.mixTrigger({ message: { content: '<123' } }), 'inj:?');
  assert.equal(census.mixTrigger({ message: { content: [{ type: 'text', text: '  \n<cross-session-message>x' }] } }), 'inj:cross-session-message');
});
