'use strict';

// The module under test: `bin/lead-work-census.js`.
//
// The whole test runs on a SYNTHETIC data dir under `os.tmpdir()`: three hand-written SQLite tables
// (usage.db) and two hand-written rollout files. No real database is opened, `~/.memda` is never
// touched (the point of `--data-dir`), no real transcript line is copied, and nothing is written
// inside the repository (`--json` and `--write-constants` are pointed at the temp tree).
//
//   the bucket sum equals an independent `SUM(cost_micros)` over the window
//   `--write-constants` writes { breakEvenCalls: { claude, codex }, workerCallUsd,
//           measuredWindow }, N = H_narrow p50 + 1 per harness, and a harness under 20 H samples
//           keeps the other harness's N and is named in `fallback`
//   neither stdout nor the JSON document carries a uuid, an absolute path, prompt text or
//           command text (the fixture deliberately uses uuids and an absolute temp path, so a leak
//           would be caught)
//
// The two rollouts exercise both harnesses: a Claude transcript (one JSONL line per content block,
// grouped by `message.id`) and a Codex rollout (response items + the usage record the ledger's offset
// points at).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const census = require('../bin/lead-work-census.js');
const { WORKER_CLASSES } = require('@memda/shared/lead-work-class.js');

const SINCE = '2026-11-01T00:00:00Z';
const UNTIL = '2026-11-15T00:00:00Z';
const W0 = Date.parse(SINCE);
// 20 delegate hand-offs: enough H samples for the claude harness to clear MIN_H_SAMPLES.
const DELEGATE_CALLS = 20;

// Deliberately uuid-shaped, so the leak scan would catch any of them reaching the output.
const CLAUDE_LEAD_SESSION = '11111111-1111-4111-8111-111111111111';
const CLAUDE_LEAD_CTM = '22222222-2222-4222-8222-222222222222';
const CODEX_LEAD_SESSION = '33333333-3333-4333-8333-333333333333';
const CODEX_LEAD_CTM = '44444444-4444-4444-8444-444444444444';
const WORKER_ID = '55555555-5555-4555-8555-555555555555';
// Other shapes: a prompt/command sentinel, and the temp dir (an absolute path).
const COMMAND_SENTINEL = 'PROMPT-SENTINEL-npm-test-9f';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const ABS_PATH_RE = /\/(Users|home|private|var)\//;

let root = null;
let dataDir = null;
let constantsPath = null;
let expected = null;

/* ------------------------------------------------------------------ *
 * the synthetic transcripts
 * ------------------------------------------------------------------ */

/** Appends one line and returns its absolute byte offset (what `usage_calls.line_offset` holds). */
function appendLine(lines, record) {
  const offset = lines.reduce((sum, line) => sum + Buffer.byteLength(line, 'utf8') + 1, 0);
  lines.push(JSON.stringify(record));
  return offset;
}

function claudeToolUse(messageId, toolUseId, name, input) {
  return { type: 'assistant', message: { id: messageId, content: [{ type: 'tool_use', id: toolUseId, name, input }] } };
}

/**
 * The Claude lead transcript: DELEGATE_CALLS delegate calls (each with its own usage record), then
 * one call per remaining class, then the worker-tool result of the wait call.
 */
function buildClaudeTranscript() {
  const lines = [];
  const calls = [];
  const push = (name, input, ts, costMicros) => {
    const index = calls.length + 1;
    const messageId = `msg_${String(index).padStart(4, '0')}`;
    const offset = appendLine(lines, claudeToolUse(messageId, `tu_${index}`, name, input));
    calls.push({ callKey: `claude:${CLAUDE_LEAD_SESSION}::${messageId}`, ts, costMicros, lineOffset: offset });
  };

  for (let index = 0; index < DELEGATE_CALLS; index += 1) {
    push('memda_delegate_implementation', { brief_path: 'brief.md' }, W0 + 1000 * (index + 1), 100000);
  }
  const later = W0 + 1000 * (DELEGATE_CALLS + 1);
  push('Read', { file_path: 'src/alpha.js' }, later + 1000, 50000);
  push('Edit', { file_path: 'src/alpha.js' }, later + 2000, 40000);
  push('Bash', { command: `npm test ${COMMAND_SENTINEL}` }, later + 3000, 30000);
  push('Bash', { command: 'git commit -m "x"' }, later + 4000, 20000);
  push('Bash', { command: 'node bin/build.js' }, later + 5000, 20000);
  push('memda_worker_wait', { ctm_session_id: WORKER_ID }, later + 6000, 60000);
  // A text-only reply: no tool call at all -> 'talk'.
  const talkOffset = appendLine(lines, { type: 'assistant', message: { id: 'msg_talk', content: [{ type: 'text', text: 'done' }] } });
  calls.push({ callKey: `claude:${CLAUDE_LEAD_SESSION}::msg_talk`, ts: later + 7000, costMicros: 10000, lineOffset: talkOffset });
  // The wait call's result (T6): the payload the lead's own context received.
  appendLine(lines, {
    type: 'user',
    message: {
      content: [{
        type: 'tool_result',
        tool_use_id: `tu_${6 + DELEGATE_CALLS}`,
        content: JSON.stringify({ ctm_session_id: WORKER_ID, generation: 1, report_text: 'REPORT-SENTINEL' }),
      }],
    },
  });
  return { lines, calls };
}

/** The Codex lead rollout: one code-mode `exec` command, then the usage record the ledger points at. */
function buildCodexTranscript() {
  const lines = [];
  const offset = appendLine(lines, {
    type: 'response_item',
    payload: { type: 'custom_tool_call', name: 'exec', call_id: 'codex-call-1', input: `const r = await tools.exec_command({cmd: "npm test"});\ntext(r.output);` },
  });
  appendLine(lines, { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'codex-call-1', output: 'ok' } });
  const usageOffset = appendLine(lines, { type: 'event_msg', payload: { type: 'token_count' } });
  return {
    lines,
    // One ledger row for the codex reply, and one whose transcript does not exist at all
    // ('unclassified': it must be absent from readLeadCallClasses and present in T2).
    calls: [
      { callKey: `codex:${CODEX_LEAD_SESSION}::codex-reply-1`, ts: W0 + 500000, costMicros: 70000, lineOffset: usageOffset },
      { callKey: 'codex:missing::codex-reply-2', ts: W0 + 501000, costMicros: 30000, lineOffset: offset, missingSource: true },
    ],
  };
}

/* ------------------------------------------------------------------ *
 * the synthetic databases
 * ------------------------------------------------------------------ */

function buildUsageDb(file, claude, codex) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE usage_files (file_id INTEGER PRIMARY KEY, source_path TEXT NOT NULL, provider TEXT NOT NULL, session_id TEXT);
      CREATE TABLE usage_calls (call_key TEXT PRIMARY KEY, provider TEXT NOT NULL, session_id TEXT NOT NULL, agent_id TEXT NOT NULL DEFAULT '',
        ts INTEGER NOT NULL, model TEXT, cost_micros INTEGER, source_file_id INTEGER NOT NULL, line_offset INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE usage_delegations (session_id TEXT NOT NULL, call_id TEXT NOT NULL, prompt_id TEXT,
        worker_ctm_session_id TEXT NOT NULL, generation INTEGER NOT NULL, tool TEXT NOT NULL, ts INTEGER NOT NULL,
        PRIMARY KEY(session_id, call_id)) WITHOUT ROWID;
    `);
    db.prepare('INSERT INTO usage_files (file_id, source_path, provider, session_id) VALUES (?, ?, ?, ?)').run(1, claude.transcriptPath, 'claude', CLAUDE_LEAD_SESSION);
    db.prepare('INSERT INTO usage_files (file_id, source_path, provider, session_id) VALUES (?, ?, ?, ?)').run(2, codex.transcriptPath, 'codex', CODEX_LEAD_SESSION);
    const insertCall = db.prepare('INSERT INTO usage_calls (call_key, provider, session_id, agent_id, ts, model, cost_micros, source_file_id, line_offset) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const call of claude.calls) insertCall.run(call.callKey, 'claude', CLAUDE_LEAD_SESSION, '', call.ts, 'claude-opus-5-5', call.costMicros, 1, call.lineOffset);
    for (const call of codex.calls) {
      insertCall.run(call.callKey, 'codex', CODEX_LEAD_SESSION, '', call.ts, 'gpt-5-codex', call.costMicros, call.missingSource ? 99 : 2, call.lineOffset);
    }
    // A worker session of its own, and a native sub-agent call (agent_id != ''), so T1 has three
    // buckets to split. Both sit on source_file_id 3 (no usage_files row): their ledger location is
    // never read (they are not lead calls), and reusing a real rollout offset would collide in the
    // (source_file_id, line_offset) -> call_key map the message-id recovery is built from.
    insertCall.run('worker:call-1', 'claude', WORKER_ID, '', W0 + 600000, 'glm-5-3', 250000, 3, 0);
    insertCall.run('subagent:call-1', 'claude', CLAUDE_LEAD_SESSION, 'agent-x', W0 + 700000, 'glm-5-3', 150000, 3, 1);
    const insertDelegation = db.prepare('INSERT INTO usage_delegations (session_id, call_id, prompt_id, worker_ctm_session_id, generation, tool, ts) VALUES (?, ?, ?, ?, ?, ?, ?)');
    for (let index = 0; index < DELEGATE_CALLS; index += 1) {
      insertDelegation.run(CLAUDE_LEAD_SESSION, `delegate-${index}`, 'p1', WORKER_ID, 1, 'delegate', W0 + 1000 * (index + 1));
    }
  } finally {
    db.close();
  }
}

function buildCoreDb(file) {
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      CREATE TABLE worker_sessions (ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, created_at TEXT, terminal_at TEXT,
        route_alias TEXT, runtime_json TEXT, launch_json TEXT);
      CREATE TABLE agent_sessions (agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, parent_agent_session_id TEXT, provider TEXT, model TEXT);
    `);
    // The worker's terminal is its last delegate call, so the H samples over 20 delegate calls are
    // 20, 19, ... 1 -> p50 = sorted[floor(0.5 * 19)] = 10 and N = 11.
    db.prepare('INSERT INTO worker_sessions (ctm_session_id, parent_ctm_session_id, created_at, terminal_at, route_alias, runtime_json, launch_json) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(WORKER_ID, CLAUDE_LEAD_CTM, new Date(W0 + 1000).toISOString(), new Date(W0 + 1000 * DELEGATE_CALLS).toISOString(), 'champion', '{}', '{"workerProfile":"impl"}');
    const insertAgent = db.prepare('INSERT INTO agent_sessions (agent_session_id, ctm_session_id, parent_agent_session_id, provider, model) VALUES (?, ?, ?, ?, ?)');
    insertAgent.run(CLAUDE_LEAD_SESSION, CLAUDE_LEAD_CTM, null, 'claude', 'claude-opus-5-5');
    insertAgent.run(CODEX_LEAD_SESSION, CODEX_LEAD_CTM, null, 'codex', 'gpt-5-codex');
  } finally {
    db.close();
  }
}

test.before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-work-census-'));
  dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  constantsPath = path.join(root, 'lead-work-constants.json');

  const claudeTranscript = buildClaudeTranscript();
  const codexTranscript = buildCodexTranscript();
  const claude = { ...claudeTranscript, transcriptPath: path.join(root, 'claude-lead.jsonl') };
  const codex = { ...codexTranscript, transcriptPath: path.join(root, 'codex-lead.jsonl') };
  fs.writeFileSync(claude.transcriptPath, `${claude.lines.join('\n')}\n`);
  fs.writeFileSync(codex.transcriptPath, `${codex.lines.join('\n')}\n`);

  buildUsageDb(path.join(dataDir, 'usage.db'), claude, codex);
  buildCoreDb(path.join(dataDir, 'core.db'));

  const independentMicros = [...claude.calls, ...codex.calls].reduce((sum, call) => sum + call.costMicros, 0) + 250000 + 150000;
  expected = {
    independentMicros,
    leadCalls: claude.calls.length + codex.calls.length,
    classes: {
      delegate: DELEGATE_CALLS,
      read: 1,
      edit: 1,
      test: 2,
      'git-write': 1,
      'shell-other': 1,
      wait: 1,
      talk: 1,
      unclassified: 1,
    },
  };
});

test.after(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

/**
 * Runs the census in-process and returns its rendered stdout (through the module's own `io.stdout`
 * seam, never by replacing `process.stdout` -- that is also the test runner's TAP stream) plus the
 * JSON document it wrote to the temp tree.
 *
 * `args.constantsPath` is the second seam: `--write-constants` writes
 * `packages/shared/lead-work-constants.json`, and this redirects it into the temp tree, so the test never
 * writes inside the repository.
 */
async function runCensus(extra = []) {
  const jsonPath = path.join(root, `census-${Math.random().toString(16).slice(2)}.json`);
  const args = census.parseArgs(['--since', SINCE, '--until', UNTIL, '--data-dir', dataDir, '--json', jsonPath, ...extra]);
  args.constantsPath = constantsPath;
  let stdout = '';
  const report = await census.run(args, { stdout: (chunk) => { stdout += chunk; } });
  return { stdout, report, json: fs.readFileSync(jsonPath, 'utf8') };
}

test('the bucket sum equals the independent SUM(cost_micros) of the window', async () => {
  const { report } = await runCensus();
  const t1 = report.tables.T1;
  assert.equal(t1.independent_rows, expected.leadCalls + 2, 'every window row is counted once');
  assert.equal(t1.delta_usd, 0, 'bucket sum - independent sum');
  assert.equal(t1.bucket_sum_usd, t1.independent_sum_usd);
  // The three buckets the fixture populates, and the two it never can.
  assert.equal(t1.buckets.lead.calls, expected.leadCalls);
  assert.equal(t1.buckets.impl.calls, 1);
  assert.equal(t1.buckets.subagent.calls, 1);
  assert.equal(t1.buckets.unknown.calls, 0);
});

test('T2 classifies every lead call of the window from its own transcript', async () => {
  const { report } = await runCensus();
  const t2 = report.tables.T2;
  assert.equal(t2.total.calls, expected.leadCalls);
  for (const [cls, calls] of Object.entries(expected.classes)) {
    assert.equal(t2.by_class[cls].calls, calls, `class ${cls}`);
  }
  // The codex reply came from a code-mode exec script, so it is a `test` call too.
  assert.equal(t2.by_harness['codex|test'].calls, 1);
  assert.equal(t2.transcript_match.none, 1, 'one call has no transcript on disk');
  assert.equal(
    t2.transcript_match.offset + t2.transcript_match.message_id,
    expected.leadCalls - 1,
    'every other call was matched against its own rollout line',
  );
});

test('worker-class share counts exactly the WORKER_CLASSES dollars', async () => {
  const { report } = await runCensus();
  const byClass = report.tables.T2.by_class;
  const workerUsd = [...WORKER_CLASSES].reduce((sum, cls) => sum + byClass[cls].usd, 0);
  assert.equal(report.tables.T2.worker_class_share_pct, Number(((100 * workerUsd) / report.tables.T2.total.usd).toFixed(1)));
});

test('readLeadCallClasses answers per usage_calls row and omits what no transcript answered', async () => {
  const classes = await census.readLeadCallClasses({ dataDir, since: SINCE, until: UNTIL, home: root });
  assert.equal(classes.size, expected.leadCalls - 1, 'the call with no transcript is absent');
  assert.equal(classes.get(`claude:${CLAUDE_LEAD_SESSION}::msg_0001`), 'delegate');
  assert.equal(classes.get(`claude:${CLAUDE_LEAD_SESSION}::msg_talk`), 'talk');
  assert.equal(classes.has('codex:missing::codex-reply-2'), false);
  for (const value of classes.values()) {
    assert.ok(WORKER_CLASSES.has(value) || ['delegate', 'wait', 'git-write', 'talk'].includes(value), `unexpected class ${value}`);
  }
});

test('--write-constants writes the documented shape with the H_narrow + 1 rule', async () => {
  const { report } = await runCensus(['--write-constants']);
  const t7 = report.tables.T7.by_harness.claude;
  assert.equal(t7.n, DELEGATE_CALLS, 'one H sample per delegation');
  // 20 delegate calls and a terminal at the last one: the H samples are 20..1, so p50 = 10 and N = 11.
  assert.equal(t7.h_narrow_p50, 10);
  const written = JSON.parse(fs.readFileSync(constantsPath, 'utf8'));
  assert.deepEqual(Object.keys(written).sort(), ['breakEvenCalls', 'fallback', 'measuredWindow', 'workerCallUsd']);
  assert.deepEqual(Object.keys(written.breakEvenCalls).sort(), ['claude', 'codex']);
  assert.equal(written.breakEvenCalls.claude, t7.h_narrow_p50 + 1);
  // The codex harness has no H sample at all: it keeps claude's N and says so.
  assert.equal(written.breakEvenCalls.codex, written.breakEvenCalls.claude);
  assert.match(written.fallback.codex, /H samples < 20/);
  assert.equal(written.fallback.claude, undefined);
  // T1's routed worker $/call, to 4 dp.
  assert.equal(written.workerCallUsd, report.tables.T1.buckets.impl.usd_per_call);
  assert.deepEqual(written.measuredWindow, { since: SINCE, until: UNTIL, boxes: ['hub'] });
});

test('buildConstants falls back to null when neither harness reaches 20 H samples', () => {
  const report = { tables: { T1: { buckets: { impl: { usd_per_call: 0.0021 } } }, T7: { by_harness: { claude: { n: 3, h_narrow_p50: 2 } } } } };
  const constants = census.buildConstants(report, { since: SINCE, until: UNTIL, box: 'box-b' });
  assert.deepEqual(constants.breakEvenCalls, { claude: null, codex: null });
  assert.match(constants.fallback.claude, /neither harness reached 20/);
  assert.match(constants.fallback.codex, /neither harness reached 20/);
  assert.deepEqual(constants.measuredWindow.boxes, ['box-b']);
});

test('neither stdout nor the JSON carries a uuid, an absolute path, or the command text', async () => {
  const { report, stdout, json } = await runCensus();
  assert.equal(report.self_check.uuid_matches, 0, 'the census self-check counts no uuid');
  assert.equal(report.self_check.absolute_path_matches, 0, 'and no absolute path');
  for (const text of [stdout, json]) {
    assert.equal(UUID_RE.test(text), false, 'no uuid in the output');
    assert.equal(ABS_PATH_RE.test(text), false, `no absolute path in the output: ${JSON.stringify((text.match(ABS_PATH_RE) || [])[0])} near ${JSON.stringify((text.match(ABS_PATH_RE) || []).index)}`);
    assert.equal(text.includes(COMMAND_SENTINEL), false, 'no command text in the output');
    assert.equal(text.includes('REPORT-SENTINEL'), false, 'no worker report text in the output');
  }
});

test('the census opens every database read-only and writes only what it was told to', async () => {
  const before = fs.readdirSync(dataDir).sort();
  await runCensus();
  assert.deepEqual(fs.readdirSync(dataDir).sort(), before, 'the data dir is untouched: --json writes elsewhere');
  const usageDb = new DatabaseSync(path.join(dataDir, 'usage.db'), { readOnly: true });
  try {
    assert.equal(usageDb.prepare('SELECT COUNT(*) AS c FROM usage_calls').get().c, expected.leadCalls + 2);
  } finally {
    usageDb.close();
  }
});

test('a missing --data-dir db is a clean failure with no partial report', async () => {
  const jsonPath = path.join(root, 'never-written.json');
  const args = census.parseArgs(['--since', SINCE, '--until', UNTIL, '--data-dir', path.join(root, 'nope'), '--json', jsonPath]);
  let printed = '';
  await assert.rejects(() => census.run(args, { stdout: (chunk) => { printed += chunk; } }));
  assert.equal(printed, '', 'nothing is rendered before the databases open');
  assert.equal(fs.existsSync(jsonPath), false);
});
