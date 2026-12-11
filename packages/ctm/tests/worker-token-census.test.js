'use strict';

// @test-inputs: ../bin/worker-token-census.js

// (worker token efficiency). Everything
// here runs on FIXTURE databases in a private temp dir and on FIXTURE transcripts -- never on the
// real data dir, never near ports 3456/3457. Three things are proved:
//
//   1. the carry arithmetic -- an item costs `chars x the number of model calls made after it`, and
//      a compaction resets that count to zero, for both harnesses;
//   2. the ledger aggregation behind the per-section totals and the worker join;
//   3. the privacy contract -- a sentinel planted in a tool result, a user message, a Read
//      `file_path` and a session id is absent from stdout, stderr and the `--json` document.
//      the exit code 2 is checked on the same fixtures.
//
// The CLI is exercised IN PROCESS through its real entry point, `main(argv, io)`, with in-memory
// sinks for stdout/stderr: this file is in the unit tier, which may not spawn a child process, and
// `main` returns its exit code instead of calling `process.exit`, so both the printed text and the
// code are asserted directly. The scanners are called the same way (they are pure over a `report`
// object and write nothing).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, after } = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const census = require('../bin/worker-token-census');

// A string that must never survive into any output, whatever field it is planted in.
const SENTINEL = 'SENTINEL_9c1f_never_print_me';

const SINCE = '2026-11-01T00:00:00Z';
const UNTIL = '2026-11-02T00:00:00Z';
const T0 = Date.parse('2026-11-01T10:00:00Z');
// Fixture DATA only: the model id written into the fixture rows. The tool itself has no default
// model (tools/lint-model-roles.js R-4), so every ledger test that wants a filtered view passes
// `--model` explicitly -- see runArgs()/baseArgs() below.
const MODEL = 'deepseek-v4p1-flash';

// Item sizes, named so the carry assertions read as arithmetic rather than magic numbers.
const RESULT_TEXT = `${SENTINEL}0123456789`; // a tool result that carries the sentinel
const USER_TEXT = `${SENTINEL} please continue`; // a user message that carries the sentinel
const ATTACHMENT = { type: 'instructions', text: 'attachment-body' };
const ATTACHMENT_CHARS = JSON.stringify(ATTACHMENT).length;
const REASONING_TEXT = '12345';
const CODEX_USER_TEXT = `${SENTINEL} ab`;

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

function tempRoot(label) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `worker-token-census-${label}-`));
  roots.push(root);
  return root;
}

function writeLines(filePath, lines) {
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`);
  return filePath;
}

/* ------------------------------------------------------------------ *
 * fixture transcripts
 * ------------------------------------------------------------------ */

const READ_PATH = `/tmp/${SENTINEL}/fixture.txt`;

function claudeLine(type, extra) {
  return JSON.stringify({ type, timestamp: new Date(T0).toISOString(), ...extra });
}

function claudeAssistant(id, content) {
  return claudeLine('assistant', {
    message: {
      id,
      usage: { input_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content,
    },
  });
}

/**
 * One Claude transcript. Event order (a `compact` entry is the `system`/`compact_boundary` record):
 *
 *   call m1 | out:tool_use_input Read(SENTINEL path) | res:Read(RESULT_TEXT) | user:text(USER_TEXT)
 *   call m2 | out:text | call m3 | out:text | [compact] | call m4 | user:attachment | out:text
 *   call m5 | out:text
 *
 * Calls after each item, counted backwards and zeroed at the compaction: res:Read -> 2 (m2, m3),
 * user:text -> 2, user:attachment -> 1 (m5). Drop the compaction record and res:Read carries 4
 * calls instead of 2 -- that difference is the reset.
 */
function claudeFixtureLines({ compact = true } = {}) {
  const lines = [
    claudeAssistant('m1', [{ type: 'tool_use', id: 'tu1', name: 'Read', input: { file_path: READ_PATH } }]),
    claudeLine('user', {
      message: {
        content: [
          { type: 'tool_result', tool_use_id: 'tu1', content: RESULT_TEXT },
          { type: 'text', text: USER_TEXT },
        ],
      },
    }),
    claudeAssistant('m2', [{ type: 'text', text: 'ok' }]),
    claudeAssistant('m3', [{ type: 'text', text: 'ok' }]),
  ];
  if (compact) lines.push(claudeLine('system', { subtype: 'compact_boundary', content: 'compacted' }));
  lines.push(
    claudeAssistant('m4', [{ type: 'text', text: 'ok' }]),
    claudeLine('attachment', { attachment: ATTACHMENT }),
    claudeAssistant('m5', [{ type: 'text', text: 'ok' }]),
  );
  return lines;
}

function codexLine(type, payload) {
  return JSON.stringify({ type, timestamp: new Date(T0).toISOString(), payload });
}

function codexCall(input, cached, total) {
  return codexLine('event_msg', {
    type: 'token_count',
    info: {
      model_context_window: 258400,
      last_token_usage: { input_tokens: input, cached_input_tokens: cached, total_tokens: total },
    },
  });
}

/**
 * One Codex rollout:
 *
 *   call | out:reasoning(REASONING_TEXT) | call | [compacted] | msg:user(CODEX_USER_TEXT) | call
 *
 * Calls after each item: reasoning -> 1 (the call after the compaction), msg:user -> 1 (the last
 * call). Without the compaction record the reasoning item carries 2 calls instead of 1.
 */
function codexFixtureLines({ compact = true } = {}) {
  const lines = [
    codexLine('session_meta', { id: 'rollout-fixture' }),
    codexCall(100, 0, 100),
    codexLine('response_item', { type: 'reasoning', content: [{ type: 'text', text: REASONING_TEXT }] }),
    codexCall(100, 0, 100),
  ];
  if (compact) lines.push(JSON.stringify({ type: 'compacted', timestamp: new Date(T0).toISOString() }));
  lines.push(
    codexLine('response_item', { type: 'message', role: 'user', content: [{ type: 'text', text: CODEX_USER_TEXT }] }),
    codexCall(60, 40, 100),
  );
  return lines;
}

/* ------------------------------------------------------------------ *
 * fixture databases
 * ------------------------------------------------------------------ */

const USAGE_DDL = `
  CREATE TABLE usage_calls (
    call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL,
    agent_id TEXT NOT NULL DEFAULT '', prompt_id TEXT, ts INTEGER NOT NULL, model TEXT,
    input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
    cache_write_5m INTEGER NOT NULL, cache_write_1h INTEGER NOT NULL,
    source_file_id INTEGER NOT NULL, line_offset INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TABLE usage_files (
    file_id INTEGER PRIMARY KEY, source_path TEXT NOT NULL UNIQUE, provider TEXT NOT NULL,
    session_id TEXT, agent_id TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'current'
  );
`;

const CORE_DDL = `
  CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT);
  CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, agent TEXT NOT NULL DEFAULT '', model TEXT NOT NULL DEFAULT '',
    generation INTEGER NOT NULL DEFAULT 1, terminal_status TEXT NOT NULL DEFAULT '',
    launch_json TEXT NOT NULL DEFAULT ''
  );
`;

/**
 * A data dir with both databases. `usage_calls` carries four rows -- two Claude worker calls
 * (100 context each), one Codex worker call (200) and one LEAD call (20) that must stay out of the
 * worker rollups. The session id, the `usage_files.session_id` and the launch_json all carry the
 * sentinel; the transcript files themselves do too (a Read file_path, a tool result, a user text).
 */
function writeFixture(root, { withTranscripts }) {
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const claudePath = path.join(root, 'claude-fixture.jsonl');
  const codexPath = path.join(root, 'codex-fixture.jsonl');
  if (withTranscripts) {
    writeLines(claudePath, claudeFixtureLines());
    writeLines(codexPath, codexFixtureLines());
  }

  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec(USAGE_DDL);
  const insertFile = usage.prepare('INSERT INTO usage_files (file_id, source_path, provider, session_id, status) VALUES (?,?,?,?,?)');
  insertFile.run(1, claudePath, 'claude', `session-${SENTINEL}`, 'current');
  insertFile.run(2, codexPath, 'codex', `session-${SENTINEL}`, 'current');
  const insertCall = usage.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, ts, model, input, output, cache_read, cache_write_5m, cache_write_1h, source_file_id, line_offset)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  insertCall.run('k1', 'claude', 'w-claude', '', T0, MODEL, 40, 5, 60, 0, 0, 1, 0);
  insertCall.run('k2', 'claude', 'w-claude', '', T0 + 1000, MODEL, 40, 5, 60, 0, 0, 1, 1);
  insertCall.run('k3', 'codex', 'w-codex', '', T0 + 2000, MODEL, 50, 7, 150, 0, 0, 2, 2);
  insertCall.run('k4', 'claude', 'lead-1', '', T0 + 3000, MODEL, 10, 1, 10, 0, 0, 1, 3);
  usage.close();

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(CORE_DDL);
  const insertSession = core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?,?)');
  insertSession.run('w-claude', 'ctm-claude');
  insertSession.run('w-codex', 'ctm-codex');
  insertSession.run('lead-1', 'ctm-lead');
  const insertWorker = core.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, model, generation, terminal_status, launch_json) VALUES (?,?,?,?,?,?)');
  insertWorker.run('ctm-claude', 'claude', MODEL, 1, 'report_ready', JSON.stringify({ workerProfile: 'implementation', brief: SENTINEL }));
  insertWorker.run('ctm-codex', 'codex', MODEL, 4, 'exited', JSON.stringify({ workerProfile: 'review' }));
  core.close();
  return { dataDir, claudePath, codexPath };
}

/** The window + data dir, with no model decision at all (the tool has no default model). */
function baseArgs(dataDir) {
  return ['--since', SINCE, '--until', UNTIL, '--data-dir', dataDir];
}

/** Ledger assertions pin the filter explicitly: an omitted `--model` means "every model". */
function runArgs(dataDir, extra = []) {
  return [...baseArgs(dataDir), '--model', MODEL, ...extra];
}

/** An in-memory writable sink -- `main` only ever calls `write` on its `io` streams. */
function sink() {
  const chunks = [];
  return {
    write(chunk) { chunks.push(String(chunk)); return true; },
    text() { return chunks.join(''); },
  };
}

/**
 * Drive the real entry point in process. `main` returns the exit code and writes only to the two
 * sinks, so no child process is spawned (the unit tier forbids it) and the runner's TAP stream is
 * never patched.
 */
async function runCli(args) {
  const stdout = sink();
  const stderr = sink();
  const code = await census.main(args, { stdout, stderr });
  return { status: code, stdout: stdout.text(), stderr: stderr.text() };
}

function newClaudeReport() {
  return {
    files: 0, sessions: 0, calls: 0, compactions: 0, compacted_sessions: 0, call_context_total: 0,
    counter: { chars: new Map(), items: new Map(), carry: new Map(), big: new Map() },
    first_call_context: [], compact_before: [], compact_after: [],
    // The per-transcript peak contexts the alarm reads.
    peak_context: [],
    read_paths_total: 0, read_paths_repeat: 0, read_repeat_carry: 0,
  };
}

function newCodexReport() {
  return {
    ...newClaudeReport(),
    visible_ratio: [], context_windows: [], peak_context: [], compact_before_consumed: 0,
  };
}

/* ------------------------------------------------------------------ *
 * 1. carry = chars x remaining calls, reset at a compaction
 * ------------------------------------------------------------------ */

test('claude: carry = chars x the calls after the item, zeroed by a compaction', async () => {
  const root = tempRoot('claude');
  const compacted = writeLines(path.join(root, 'with.jsonl'), claudeFixtureLines());
  const plain = writeLines(path.join(root, 'without.jsonl'), claudeFixtureLines({ compact: false }));

  const withCompact = newClaudeReport();
  await census.scanClaudeTranscript(compacted, '2026-11-01', withCompact);
  assert.equal(withCompact.calls, 5, 'five distinct assistant message ids');
  assert.equal(withCompact.compactions, 1, 'one compact_boundary record');
  assert.equal(withCompact.compacted_sessions, 1);
  assert.equal(withCompact.counter.carry.get('res:Read'), RESULT_TEXT.length * 2);
  assert.equal(withCompact.counter.carry.get('user:text'), USER_TEXT.length * 2);
  assert.equal(withCompact.counter.carry.get('user:attachment'), ATTACHMENT_CHARS * 1);
  // m2 carries 1 call, m3 carries none (the compaction drops it), m4 carries 1, m5 none.
  assert.equal(withCompact.counter.carry.get('out:text'), 2 + 0 + 2 + 0);
  assert.equal(withCompact.counter.items.get('res:Read'), 1);
  assert.equal(withCompact.counter.chars.get('user:attachment'), ATTACHMENT_CHARS);
  // The read path is counted (never printed).
  assert.equal(withCompact.read_paths_total, 1);
  assert.equal(withCompact.read_paths_repeat, 0);

  const noCompact = newClaudeReport();
  await census.scanClaudeTranscript(plain, '2026-11-01', noCompact);
  assert.equal(noCompact.calls, 5);
  assert.equal(noCompact.compactions, 0);
  // Without the reset the same tool result rides on four calls instead of two.
  assert.equal(noCompact.counter.carry.get('res:Read'), RESULT_TEXT.length * 4);
  assert.equal(noCompact.counter.carry.get('user:text'), USER_TEXT.length * 4);
});

test('codex: carry = chars x the calls after the item, zeroed by a compaction', async () => {
  const root = tempRoot('codex');
  const compacted = writeLines(path.join(root, 'with.jsonl'), codexFixtureLines());
  const plain = writeLines(path.join(root, 'without.jsonl'), codexFixtureLines({ compact: false }));

  const withCompact = newCodexReport();
  await census.scanCodexTranscript(compacted, withCompact);
  assert.equal(withCompact.calls, 3, 'three non-zero token_count events');
  assert.equal(withCompact.compactions, 1, 'one compacted record with a completed call before it');
  assert.equal(withCompact.counter.carry.get('out:reasoning'), REASONING_TEXT.length * 1);
  assert.equal(withCompact.counter.carry.get('msg:user'), CODEX_USER_TEXT.length * 1);
  // visible/real = total_tokens / real context: 100/100 three times.
  assert.equal(census.q([...withCompact.visible_ratio].sort((a, b) => a - b), 0.5), 1);
  assert.deepEqual(withCompact.peak_context, [100]);
  assert.deepEqual(withCompact.context_windows, ['258400', '258400', '258400']);

  const noCompact = newCodexReport();
  await census.scanCodexTranscript(plain, noCompact);
  assert.equal(noCompact.compactions, 0);
  assert.equal(noCompact.counter.carry.get('out:reasoning'), REASONING_TEXT.length * 2);
});

/* ------------------------------------------------------------------ *
 * 2. the ledger aggregation
 * ------------------------------------------------------------------ */

test('the totals, the harness split and the worker join', async () => {
  const root = tempRoot('totals');
  const { dataDir } = writeFixture(root, { withTranscripts: false });
  const { status, stdout } = await runCli(runArgs(dataDir));
  assert.equal(status, 0, stdout);

  // 4 calls, 420 context tokens (100 + 100 + 200 + 20), 18 output tokens.
  assert.match(stdout, /\| 4 \| 0\.0M \| 66\.7% \| 0\.0M \| 95\.2% \(2 workers, 3 calls\) \|/);
  // claude: 3 calls / 220 ctx / mean 73; codex: 1 call / 200 ctx / mean 200.
  assert.match(stdout, /\| claude \| 2 \| 3 \| 0\.00B \| 73 \| 20 \/ 100 \/ 100 \| n\/a \(needs --transcripts\) \|/);
  assert.match(stdout, /\| codex \| 1 \| 1 \| 0\.00B \| 200 \| 200 \/ 200 \/ 200 \| n\/a \(needs --transcripts\) \|/);
  // Both workers sit in the <25 calls bucket; generation 1 vs 4+ split the tokens evenly;
  // the codex worker is the review profile (profile=review, terminal=exited).
  assert.match(stdout, /\| <25 \| 2 \| 0\.00B \| 100\.0% \|/);
  assert.match(stdout, /\| 1 \| 1 \| 0\.00B \| 50\.0% \|/);
  assert.match(stdout, /\| 4\+ \| 1 \| 0\.00B \| 50\.0% \|/);
  assert.match(stdout, /\| report_ready \| 1 \| 0\.00B \|/);
  assert.match(stdout, /Review profile: 1 workers, 0\.00B \(50\.0%\)/);
  // Context buckets run over every call of the window, leads included. Every fixture call is a few
  // hundred tokens, so all four land in the first bucket; the boundaries themselves are covered by
  // the table13 unit test below.
  assert.match(stdout, /\| <50k \| 4 \| 0\.00B \|/);
  assert.match(stdout, /\| 200k\+ \| 0 \| 0\.00B \|/);
});

test('table13 cuts the context buckets and the 30M worker line where the doc does', () => {
  const worker = (calls, context, generation, terminalStatus, profile) => ({
    calls, context, generation, terminalStatus, profile, providers: new Set(), sessions: new Set(),
  });
  const byWorker = new Map([
    ['a', worker(1, 49999, 1, 'exited', 'implementation')],
    ['b', worker(1, 50000, 2, 'report_ready', 'review')],
    ['c', worker(1, 99999, 3, 'failed', 'review')],
    ['d', worker(1, 100000, 4, 'exited', 'implementation')],
    ['e', worker(1, 150000, 4, 'exited', 'review')],
    ['f', worker(1, 200000, 4, 'exited', 'implementation')],
    ['g', worker(1, 30e6 + 1, 1, 'exited', 'implementation')],
  ]);
  const calls = [...byWorker.values()].map((entry) => ({ context: entry.context }));
  const shape = census.table13(byWorker, calls, null);
  const buckets = Object.fromEntries(shape.context_buckets.map((row) => [row.bucket, row.calls]));
  assert.deepEqual(buckets, { '<50k': 1, '50-100k': 2, '100-150k': 1, '150-200k': 1, '200k+': 2 });
  const generations = Object.fromEntries(shape.generation.map((row) => [row.bucket, row.workers]));
  assert.deepEqual(generations, { 1: 2, '2-3': 2, '4+': 3 });
  // Only the >30M worker counts, and its share is its own context over the worker total.
  assert.equal(shape.per_worker_tokens.over_30m_workers, 1);
  assert.equal(shape.per_worker_tokens.max, 30e6 + 1);
  // Review profile = workerProfile 'review' AND terminal status exited|report_ready: b
  // (review + report_ready) and e (review + exited) qualify; a/c/d/f/g are implementations and
  // c is a failed review, which does not.
  assert.equal(shape.review_profile.workers, 2);
  assert.equal(shape.review_profile.context_tokens, 50000 + 150000);
});

test('--model filters, and no --model (or `all`) counts every model', async () => {
  const root = tempRoot('model-all');
  const { dataDir } = writeFixture(root, { withTranscripts: false });
  const filtered = await runCli([...baseArgs(dataDir), '--model', 'gpt-5.1-codex']);
  assert.equal(filtered.status, 0);
  assert.match(filtered.stdout, /^\| 0 \|/m, 'no call carries that model');
  assert.match(filtered.stdout, /model=gpt-5\.1-codex$/m);
  const all = await runCli([...baseArgs(dataDir), '--model', 'all']);
  assert.equal(all.status, 0);
  assert.match(all.stdout, /\| 4 \| 0\.0M \|/);
  // The default is "no filter": same numbers, and the header spells it `model=all`.
  const none = await runCli(baseArgs(dataDir));
  assert.equal(none.status, 0);
  assert.match(none.stdout, /model=all$/m);
  assert.equal(none.stdout, all.stdout, 'no --model and --model all are the same report');
});

/* ------------------------------------------------------------------ *
 * 3. --json
 * ------------------------------------------------------------------ */

test('--json prints one object with the same numbers and the carry intact', async () => {
  const root = tempRoot('json');
  const { dataDir } = writeFixture(root, { withTranscripts: true });

  const bare = await runCli([...runArgs(dataDir), '--transcripts', '--json']);
  assert.equal(bare.status, 0, bare.stderr);
  const doc = JSON.parse(bare.stdout);
  assert.equal(doc.totals.calls, 4);
  assert.equal(doc.totals.worker_calls, 3);
  assert.equal(doc.totals.worker_sessions, 2);
  assert.deepEqual(doc.by_harness.map((row) => row.harness), ['claude', 'codex']);
  assert.equal(doc.shape.per_worker_tokens.workers, 2);
  // Reached both transcripts through usage_files.source_path.
  assert.equal(doc.transcripts.claude.transcripts, 1);
  assert.equal(doc.transcripts.claude.calls, 5);
  assert.equal(doc.transcripts.codex.rollouts, 1);
  assert.equal(doc.transcripts.codex.calls, 3);
  const claudeRows = Object.fromEntries(doc.transcripts.claude.categories.map((row) => [row.category, row]));
  assert.equal(claudeRows['res:Read'].carried, RESULT_TEXT.length * 2);
  assert.equal(claudeRows['user:text'].carried, USER_TEXT.length * 2);
  assert.equal(claudeRows['user:attachment'].carried, ATTACHMENT_CHARS);
  assert.equal(claudeRows['user:attachment'].items, 1);
  const codexRows = Object.fromEntries(doc.transcripts.codex.categories.map((row) => [row.category, row]));
  assert.equal(codexRows['out:reasoning'].carried, REASONING_TEXT.length);
  assert.equal(codexRows['msg:user'].carried, CODEX_USER_TEXT.length);
  // The compaction column is a transcript-side fact and is filled in by the --transcripts pass.
  assert.equal(doc.by_harness.find((row) => row.harness === 'claude').compactions, 1);
  assert.equal(doc.by_harness.find((row) => row.harness === 'codex').compactions, 1);

  // --json <file> writes the object and leaves the markdown on stdout.
  const outPath = path.join(root, 'census.json');
  const toFile = await runCli([...runArgs(dataDir), '--json', outPath]);
  assert.equal(toFile.status, 0);
  assert.match(toFile.stdout, /## 1\.1 Totals/);
  const written = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(written.totals.calls, 4);
  assert.equal(written.transcripts, null, 'no transcript pass without --transcripts');
  assert.match(toFile.stdout, /## 1\.4 Context attribution: skipped \(pass --transcripts\)/);
});

/* ------------------------------------------------------------------ *
 * 4. privacy: the sentinel never reaches stdout, stderr or --json
 * ------------------------------------------------------------------ */

test('a sentinel in a tool result, a user message, a file path and a session id is never printed', async () => {
  const root = tempRoot('sentinel');
  const { dataDir } = writeFixture(root, { withTranscripts: true });

  const markdown = await runCli([...runArgs(dataDir), '--transcripts']);
  assert.equal(markdown.status, 0, markdown.stderr);
  assert.ok(!markdown.stdout.includes(SENTINEL), 'markdown stdout carries no sentinel');
  assert.ok(!markdown.stderr.includes(SENTINEL), 'markdown stderr carries no sentinel');
  assert.ok(markdown.stdout.includes('res:Read'), 'the category label itself is printed');
  assert.ok(markdown.stdout.includes('user:attachment'));

  const jsonOut = path.join(root, 'census.json');
  const json = await runCli([...runArgs(dataDir), '--transcripts', '--json', jsonOut]);
  assert.equal(json.status, 0, json.stderr);
  assert.ok(!json.stdout.includes(SENTINEL), 'JSON stdout carries no sentinel');
  const written = fs.readFileSync(jsonOut, 'utf8');
  assert.ok(!written.includes(SENTINEL), 'the --json file carries no sentinel');
  assert.ok(!written.includes(root), 'and no absolute path');
  assert.equal(JSON.parse(written).totals.calls, 4);

  const bare = await runCli([...runArgs(dataDir), '--transcripts', '--json']);
  assert.equal(bare.status, 0);
  assert.ok(!bare.stdout.includes(SENTINEL), 'bare --json carries no sentinel');
});

/* ------------------------------------------------------------------ *
 * 5. exit codes
 * ------------------------------------------------------------------ */

test('a missing usage.db exits 2 with a one-line message', async () => {
  const root = tempRoot('missing');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const { status, stdout, stderr } = await runCli(runArgs(dataDir));
  assert.equal(status, 2);
  assert.equal(stdout, '');
  assert.equal(stderr.trim().split('\n').length, 1);
  assert.match(stderr, /^worker-token-census: usage\.db not found under the data dir$/m);
});

test('a missing core.db exits 2 as well', async () => {
  const root = tempRoot('missing-core');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'usage.db'), '');
  const { status, stderr } = await runCli(runArgs(dataDir));
  assert.equal(status, 2);
  assert.match(stderr, /core\.db not found/);
});

test('a database without the tables reports zeros instead of throwing', async () => {
  const root = tempRoot('schema-less');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  // A valid but empty sqlite file (no usage_calls) and a core.db with only the join tables.
  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec('CREATE TABLE unrelated (x INTEGER)');
  usage.close();
  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(CORE_DDL);
  core.close();
  const { status, stdout, stderr } = await runCli(runArgs(dataDir));
  assert.equal(status, 0, stderr);
  assert.match(stdout, /\| 0 \| 0\.0M \| n\/a \| 0\.0M \| n\/a \(0 workers, 0 calls\) \|/);
});

/* ------------------------------------------------------------------ *
 * 6. argv and the sub-categorizers
 * ------------------------------------------------------------------ */

test('parseArgs defaults --since to seven days before --until and rejects bad input', () => {
  const now = Date.parse('2026-11-11T00:00:00Z');
  const parsed = census.parseArgs(['--until', '2026-11-11T00:00:00Z'], now);
  assert.equal(parsed.since, '2026-11-04T00:00:00.000Z');
  // No default model: an omitted `--model` filters nothing, and `all` normalises to the same null.
  assert.equal(parsed.model, null);
  assert.equal(census.parseArgs(['--model', 'all']).model, null);
  assert.equal(census.parseArgs(['--model', 'gpt-5.1-codex']).model, 'gpt-5.1-codex');
  assert.equal(parsed.transcripts, false);
  // `--json` with no value means stdout; a value means that file.
  assert.equal(parsed.json, null);
  assert.equal(census.parseArgs(['--json']).json, true);
  assert.equal(census.parseArgs(['--json', 'out.json']).json, 'out.json');
  assert.equal(census.parseArgs(['--json', '--transcripts']).json, true);
  assert.throws(() => census.parseArgs(['--since', 'nonsense', '--until', SINCE]), census.UsageError);
  assert.throws(() => census.parseArgs(['--until', SINCE, '--since', UNTIL]), census.UsageError);
  assert.throws(() => census.parseArgs(['--nope']), census.UsageError);
  assert.equal(census.parseArgs(['--help']).help, true);
});

test('the sub-categorizers match the reference scripts', () => {
  assert.equal(census.bashCategory('npm test'), 'bash:test');
  assert.equal(census.bashCategory('cd /x && git status'), 'bash:git');
  assert.equal(census.bashCategory('rg foo'), 'bash:grep');
  assert.equal(census.bashCategory('cat a.txt'), 'bash:cat/sed');
  assert.equal(census.bashCategory('ls -la'), 'bash:ls/find');
  assert.equal(census.bashCategory('node -e 1'), 'bash:node-other');
  assert.equal(census.bashCategory('echo hi'), 'bash:other');
  assert.equal(census.shellCategory('bash -lc "cat a.txt"'), 'shell:cat/sed');
  assert.equal(census.shellCategory('git log'), 'shell:git');
  assert.equal(census.shellCategory('echo hi'), 'shell:other');
});

/* ------------------------------------------------------------------ *
 * 7. the resume generations
 * ------------------------------------------------------------------ */

// The launch-edge table the section reads (lib/usage-ledger/schema.js v6). `ts` is ms, like usage_calls.
const DELEGATION_DDL = `
  CREATE TABLE usage_delegations (
    session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT,
    worker_ctm_session_id TEXT NOT NULL, generation INTEGER NOT NULL,
    tool TEXT NOT NULL, ts INTEGER NOT NULL,
    source_file_id INTEGER NOT NULL, line_offset INTEGER NOT NULL,
    PRIMARY KEY(session_id, call_id)
  ) WITHOUT ROWID;
`;

// Worker X's generation boundaries: delegated at T1, resumed at T2 (generation 2) and T3 (3).
const T1 = T0;
const T2 = T0 + 10000;
const T3 = T0 + 20000;

/**
 * The fixture -- the two shapes the section must tell apart:
 *
 *   worker X -- three `usage_delegations` rows, generations 1/2/3 at T1/T2/T3. Calls: two before T2
 *               (context 1000 / 2000, cache_read 600 / 1500), three in [T2, T3) (5000 / 6000 /
 *               7000, cache_read 4000 / 0 / 6000) and one at/after T3 (3000, cache_read 0). The
 *               first call sits at T1+100, after its own row but BEFORE any resume.
 *   worker Y -- NO `usage_delegations` row on this box (its lead lives elsewhere): both calls
 *               (context 500 / 700, cache_read 0 / 600) count as generation 1, and Y is the
 *               "generation source missing" worker.
 *   lead-1   -- a call belonging to no worker; the section must not see it.
 *
 * Worker context total = 25200 tokens over 8 calls, all of them main-agent (`agent_id = ''`).
 */
function writeGenerationFixture(root) {
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec(USAGE_DDL);
  usage.exec(DELEGATION_DDL);
  const insertCall = usage.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, ts, model, input, output, cache_read, cache_write_5m, cache_write_1h, source_file_id, line_offset)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  // call_key, provider, session, agent_id, ts, model, input, output, cache_read, cw5m, cw1h, file, offset
  insertCall.run('x1', 'claude', 'w-x', '', T1 + 100, MODEL, 400, 1, 600, 0, 0, 1, 0);   // gen 1, ctx 1000
  insertCall.run('x2', 'claude', 'w-x', '', T1 + 200, MODEL, 500, 1, 1500, 0, 0, 1, 1);  // gen 1, ctx 2000
  insertCall.run('x3', 'claude', 'w-x', '', T2 + 100, MODEL, 1000, 1, 4000, 0, 0, 1, 2); // gen 2 first, ctx 5000
  insertCall.run('x4', 'claude', 'w-x', '', T2 + 200, MODEL, 6000, 1, 0, 0, 0, 1, 3);     // gen 2, ctx 6000
  insertCall.run('x5', 'claude', 'w-x', '', T2 + 300, MODEL, 1000, 1, 6000, 0, 0, 1, 4); // gen 2, ctx 7000
  insertCall.run('x6', 'codex', 'w-x', '', T3 + 100, MODEL, 3000, 1, 0, 0, 0, 1, 5);      // gen 3 first, ctx 3000
  insertCall.run('y1', 'codex', 'w-y', '', T1 + 300, MODEL, 500, 1, 0, 0, 0, 1, 6);      // (no row) gen 1
  insertCall.run('y2', 'codex', 'w-y', '', T1 + 400, MODEL, 100, 1, 600, 0, 0, 1, 7);    // (no row) gen 1
  insertCall.run('l1', 'claude', 'lead-1', '', T1 + 500, MODEL, 20, 1, 0, 0, 0, 1, 8);   // not a worker
  const insertEdge = usage.prepare(`INSERT INTO usage_delegations
    (session_id, call_id, worker_ctm_session_id, generation, tool, ts, source_file_id, line_offset)
    VALUES (?,?,?,?,?,?,?,?)`);
  insertEdge.run('lead-1', 'd1', 'ctm-x', 1, 'delegate', T1, 1, 0);
  insertEdge.run('lead-1', 'd2', 'ctm-x', 2, 'resume', T2, 1, 1);
  insertEdge.run('lead-1', 'd3', 'ctm-x', 3, 'resume', T3, 1, 2);
  usage.close();

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(CORE_DDL);
  const insertSession = core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?,?)');
  insertSession.run('w-x', 'ctm-x');
  insertSession.run('w-y', 'ctm-y');
  insertSession.run('lead-1', 'ctm-lead');
  const insertWorker = core.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, model, generation, terminal_status, launch_json) VALUES (?,?,?,?,?,?)');
  insertWorker.run('ctm-x', 'claude', MODEL, 3, 'report_ready', JSON.stringify({ workerProfile: 'implementation' }));
  insertWorker.run('ctm-y', 'codex', MODEL, 1, 'exited', JSON.stringify({ workerProfile: 'implementation' }));
  core.close();
  return dataDir;
}

test('splits main-agent calls into generations and measures the resume start', async () => {
  const root = tempRoot('generations');
  const dataDir = writeGenerationFixture(root);
  const { status, stdout } = await runCli([...runArgs(dataDir), '--json']);
  assert.equal(status, 0, stdout);
  const section = JSON.parse(stdout).byGeneration;
  const buckets = Object.fromEntries(section.buckets.map((row) => [row.generation, row]));

  // Bucket 1 holds X's two pre-resume calls plus BOTH of Y's (Y has no ledger row: generation 1).
  assert.deepEqual(section.buckets.map((row) => row.generation), ['1', '2', '3', '4', '5-9', '10+']);
  assert.equal(buckets['1'].workers, 2);
  assert.equal(buckets['1'].calls, 4);
  assert.equal(buckets['1'].context_tokens, 1000 + 2000 + 500 + 700);
  assert.equal(buckets['1'].mean_context_per_call, 1050);
  // Generation 2 is X's three calls between T2 and T3.
  assert.equal(buckets['2'].workers, 1);
  assert.equal(buckets['2'].calls, 3);
  assert.equal(buckets['2'].context_tokens, 5000 + 6000 + 7000);
  assert.equal(buckets['2'].mean_context_per_call, 6000);
  // Generation 3 is the single call after the third row.
  assert.equal(buckets['3'].workers, 1);
  assert.equal(buckets['3'].calls, 1);
  assert.equal(buckets['3'].context_tokens, 3000);
  for (const label of ['4', '5-9', '10+']) {
    assert.equal(buckets[label].workers, 0, label);
    assert.equal(buckets[label].calls, 0, label);
    assert.equal(buckets[label].first_call_context_p50, null, label);
    assert.equal(buckets[label].mean_context_per_call, null, label);
  }

  // The RESUME START SIZE: the context of the first call of each generation. Generation 1's is the
  // first call overall (1000 for X, 500 for Y) -- it is NOT a resume and never enters the probe.
  assert.equal(buckets['1'].first_call_context_p50, 1000);
  assert.equal(buckets['2'].first_call_context_p50, 5000);
  assert.equal(buckets['2'].first_call_context_p90, 5000);
  assert.equal(buckets['3'].first_call_context_p50, 3000);

  // The two prefix-cache probes. Resumed first calls: X's 5000 (cache_read 4000) and 3000 (0).
  assert.deepEqual(section.resume_first_call, { calls: 2, context_tokens: 8000, cache_read: 4000, cache_hit_share: 0.5 });
  // Everything else: 1000/2000/6000/7000 of X plus 500/700 of Y.
  assert.deepEqual(section.other_calls, { calls: 6, context_tokens: 17200, cache_read: 8700, cache_hit_share: 0.5058 });

  // One worker on this box has no launch edge at all; the lead's call is not in the section.
  assert.equal(section.generation_source_missing_workers, 1);
  assert.equal(section.workers, 2);
  assert.equal(section.calls, 8);
  assert.equal(section.context_tokens, 25200);
  assert.equal(buckets['1'].share, 0.1667);
  assert.equal(buckets['2'].share, 0.7143);
  // The section total is the worker total: same calls, same tokens (the consistency check, in fixture).
  const doc = JSON.parse(stdout);
  assert.equal(section.context_tokens, doc.totals.worker_context_tokens);
  assert.equal(section.calls, doc.totals.worker_calls);
});

test('renders the table and the two cache-hit probes', async () => {
  const root = tempRoot('generations-text');
  const dataDir = writeGenerationFixture(root);
  const { status, stdout } = await runCli(runArgs(dataDir));
  assert.equal(status, 0, stdout);
  assert.match(stdout, /## 1\.5 By generation/);
  assert.match(stdout, /^\| generation \| workers reaching it \| calls \| context tokens \| share of tokens \| first-call ctx p50 \/ p90 \| mean ctx \/ call \|$/m);
  assert.match(stdout, /^\| 1 \| 2 \| 4 \| 0\.00B \| 16\.7% \| 1000 \/ 1000 \| 1050 \|$/m);
  assert.match(stdout, /^\| 2 \| 1 \| 3 \| 0\.00B \| 71\.4% \| 5000 \/ 5000 \| 6000 \|$/m);
  assert.match(stdout, /^\| 3 \| 1 \| 1 \| 0\.00B \| 11\.9% \| 3000 \/ 3000 \| 3000 \|$/m);
  assert.match(stdout, /^\| 10\+ \| 0 \| 0 \| 0\.00B \| 0\.0% \| n\/a \/ n\/a \| n\/a \|$/m);
  assert.match(stdout, /Generation source missing: 1 workers with no usage_delegations row on this box/);
  assert.match(stdout, /Cache-hit share of the first call of a resumed generation \(g >= 2\): 50\.0% \(2 calls, 0\.00B\)/);
  assert.match(stdout, /Cache-hit share of every other call: 50\.6% \(6 calls, 0\.00B\)/);
});

test('treats a worker with no ledger rows as generation 1 and counts it once', async () => {
  const root = tempRoot('generations-missing');
  const dataDir = writeGenerationFixture(root);
  // Drop the launch edges: every worker is then "generation source missing" and all calls are
  // generation 1, so the resume probe is EMPTY (no first call of a resumed generation exists).
  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec('DELETE FROM usage_delegations');
  usage.close();
  const { status, stdout } = await runCli([...runArgs(dataDir), '--json']);
  assert.equal(status, 0, stdout);
  const section = JSON.parse(stdout).byGeneration;
  assert.equal(section.generation_source_missing_workers, 2);
  assert.deepEqual(section.buckets.map((row) => [row.generation, row.calls]), [['1', 8], ['2', 0], ['3', 0], ['4', 0], ['5-9', 0], ['10+', 0]]);
  assert.deepEqual(section.resume_first_call, { calls: 0, context_tokens: 0, cache_read: 0, cache_hit_share: null });
  assert.equal(section.other_calls.calls, 8);
  assert.equal(section.other_calls.context_tokens, 25200);
});

test('table15 reads the generation boundary the ledger row states', () => {
  // A tiny direct call: the call before `start(1)` is generation 1, the one between the two starts
  // is still generation 1, and only the call at/after `start(2)` is generation 2.
  const index = { workers: new Map([['ctm-a', {}]]), sessionToCtm: new Map([['s-a', 'ctm-a']]) };
  const edges = new Map([['ctm-a', new Map([[1, 100], [2, 200]])]]);
  const call = (ts, context, cacheRead) => ({ sessionId: 's-a', agentId: '', ts, context, cacheRead });
  const section = census.table15([call(50, 10, 0), call(180, 20, 5), call(250, 30, 6)], index, edges);
  const buckets = Object.fromEntries(section.buckets.map((row) => [row.generation, row]));
  assert.deepEqual(section.buckets.map((row) => [row.generation, row.calls]), [['1', 2], ['2', 1], ['3', 0], ['4', 0], ['5-9', 0], ['10+', 0]]);
  assert.equal(buckets['1'].context_tokens, 30, 'the pre-resume calls are generation 1');
  assert.equal(buckets['1'].first_call_context_p50, 10, 'the first call overall starts generation 1');
  assert.equal(buckets['2'].context_tokens, 30);
  assert.equal(buckets['2'].first_call_context_p50, 30);
  assert.equal(section.resume_first_call.cache_hit_share, 6 / 30);
  assert.equal(section.other_calls.calls, 2);
  assert.equal(census.generationIndexAt([[1, 100]], 99), 1);
  assert.equal(census.generationIndexAt([[1, 100], [2, 200]], 200), 2);
});

test('readDelegationEdges opens a generation at its earliest row', () => {
  const root = tempRoot('generation-edges');
  const dataDir = writeGenerationFixture(root);
  // A RETRIED resume: a second generation-2 row carrying an earlier ts. The earliest row wins, so
  // the call between the two retry rows is generation 2, not generation 1.
  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.prepare(`INSERT INTO usage_delegations
    (session_id, call_id, worker_ctm_session_id, generation, tool, ts, source_file_id, line_offset)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run('lead-1', 'd2-retry', 'ctm-x', 2, 'resume', T2 - 5000, 1, 9);
  usage.close();
  const db = new DatabaseSync(path.join(dataDir, 'usage.db'), { readOnly: true });
  try {
    const starts = census.readDelegationEdges(db).get('ctm-x');
    assert.deepEqual([...starts.entries()].sort((a, b) => a[0] - b[0]), [[1, T1], [2, T2 - 5000], [3, T3]]);
  } finally {
    db.close();
  }
  // An absent table is an empty edge map, never a throw.
  assert.equal(census.readDelegationEdges({ prepare() { throw new Error('no db'); } }).size, 0);
});

/* ------------------------------------------------------------------ *
 * The non-compaction alarm
 * ------------------------------------------------------------------ */

/**
 * A fixture data dir with `count` Claude worker transcripts and no other rows. Each transcript has
 * ONE completed call at `peak` context; with `compact` it also carries the
 * `system`/`compact_boundary` record, which is what a healthy harness writes.
 */
function writeAlarmFixture(root, { count, peak, compact }) {
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });

  const usage = new DatabaseSync(path.join(dataDir, 'usage.db'));
  usage.exec(USAGE_DDL);
  const insertFile = usage.prepare('INSERT INTO usage_files (file_id, source_path, provider, session_id, status) VALUES (?,?,?,?,?)');
  const insertCall = usage.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, ts, model, input, output, cache_read, cache_write_5m, cache_write_1h, source_file_id, line_offset)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  for (let i = 0; i < count; i += 1) {
    const fileId = i + 1;
    const transcriptPath = path.join(root, `claude-${i}.jsonl`);
    const lines = [JSON.stringify({
      type: 'assistant',
      timestamp: new Date(T0).toISOString(),
      message: {
        id: `m-${i}`,
        usage: { input_tokens: peak, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        content: [{ type: 'text', text: 'ok' }],
      },
    })];
    if (compact) lines.push(claudeLine('system', { subtype: 'compact_boundary', content: 'compacted' }));
    writeLines(transcriptPath, lines);
    insertFile.run(fileId, transcriptPath, 'claude', 'w-claude', 'current');
    insertCall.run(`k-${i}`, 'claude', 'w-claude', '', T0 + i, MODEL, peak, 5, 0, 0, 0, fileId, 0);
  }
  usage.close();

  const core = new DatabaseSync(path.join(dataDir, 'core.db'));
  core.exec(CORE_DDL);
  core.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id) VALUES (?,?)').run('w-claude', 'ctm-claude');
  core.prepare('INSERT INTO worker_sessions (ctm_session_id, agent, model, generation, terminal_status, launch_json) VALUES (?,?,?,?,?,?)')
    .run('ctm-claude', 'claude', MODEL, 1, 'report_ready', JSON.stringify({ workerProfile: 'implementation' }));
  core.close();
  return dataDir;
}

test('Non-compaction alarm: a harness with 20 non-compacting transcripts past the window warns once', async () => {
  const root = tempRoot('alarm-warn');
  const dataDir = writeAlarmFixture(root, { count: 20, peak: 300000, compact: false });
  const { status, stdout } = await runCli(runArgs(dataDir, ['--transcripts']));
  assert.equal(status, 0, stdout);
  const warnLines = stdout.split('\n').filter((line) => line.startsWith('WARN '));
  assert.equal(warnLines.length, 1, 'exactly one WARN line');
  assert.match(warnLines[0], /^WARN Claude harness:/);
  assert.match(warnLines[0], /20 worker transcripts/);
  assert.match(warnLines[0], /0 compactions/);
  assert.match(warnLines[0], /300000/);
  assert.match(warnLines[0], new RegExp(String(census.WORKER_CONTEXT_POLICY.claude.autoCompactWindow)));
  // Aggregates only: the fixture's own paths and session ids never reach the line.
  assert.ok(!warnLines[0].includes(root), 'no path on the WARN line');
  assert.ok(!warnLines[0].includes('w-claude'), 'no session id on the WARN line');
});

test('Non-compaction alarm: a compacting harness prints no WARN line', async () => {
  const root = tempRoot('alarm-silent');
  const dataDir = writeAlarmFixture(root, { count: 20, peak: 300000, compact: true });
  const { status, stdout } = await runCli(runArgs(dataDir, ['--transcripts']));
  assert.equal(status, 0, stdout);
  assert.equal(stdout.split('\n').filter((line) => line.startsWith('WARN ')).length, 0);
});

test('alarm: the claude section now reports per-transcript peak context', async () => {
  const root = tempRoot('alarm-peaks');
  const dataDir = writeAlarmFixture(root, { count: 3, peak: 123456, compact: false });
  const { status, stdout } = await runCli(runArgs(dataDir, ['--transcripts', '--json']));
  assert.equal(status, 0, stdout);
  const section = JSON.parse(stdout).transcripts.claude;
  assert.equal(section.peak_context_p50, 123456);
  assert.equal(section.peak_context_p90, 123456);
  assert.equal(section.peak_context_max, 123456);
});

test('Non-compaction alarm: the thresholds are aggregates-only and edge-exact', () => {
  const claude = (over) => ({ claude: { transcripts: 20, compactions: 0, peak_context_p90: 200001, ...over } });
  // 20 transcripts is enough; 19 is not.
  assert.equal(census.compactionAlarmWarnings(claude()).length, 1);
  assert.equal(census.compactionAlarmWarnings(claude({ transcripts: 19 })).length, 0);
  // p90 must EXCEED the window, not equal it.
  assert.equal(census.compactionAlarmWarnings(claude({ peak_context_p90: 200000 })).length, 0);
  // A harness that compacted at all is never warned about.
  assert.equal(census.compactionAlarmWarnings(claude({ compactions: 1 })).length, 0);
  // No peak sample (e.g. no usage) is not a warning.
  assert.equal(census.compactionAlarmWarnings(claude({ peak_context_p90: null })).length, 0);
  // The Codex harness uses its own catalog limit.
  assert.equal(census.compactionAlarmWarnings({ codex: { rollouts: 30, compactions: 0, peak_context_p90: 250000 } }).length, 1);
  assert.equal(census.compactionAlarmWarnings({ codex: { rollouts: 30, compactions: 0, peak_context_p90: 244800 } }).length, 0);
  // No transcript pass at all -> silent.
  assert.deepEqual(census.compactionAlarmWarnings(null), []);
  assert.deepEqual(census.compactionAlarmWarnings(undefined), []);
});
