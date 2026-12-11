'use strict';

// The read-only lead census.
// Integration tier (it spawns the CLI). Everything here runs on SYNTHETIC fixtures under tests/fixtures/lead-wait-census/ — a hand-written
// Codex rollout, a hand-written Claude transcript and a throw-away pair of databases built in a temp
// directory. No real transcript line is copied, no real database is opened, and the CLI is spawned
// with HOME pointed at the temp tree so it cannot reach ~/.memda or ~/.codex.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const TOOL_PATH = path.join(__dirname, '..', 'bin', 'lead-wait-census.js');
const FIXTURE_DIR = path.join(__dirname, '..', 'tests', 'fixtures', 'lead-wait-census');
const LEAD_THREAD = '01a00000-0000-7000-8000-000000000001';
const WORKER_THREAD = '01a00000-0000-7000-8000-000000000002';
const REVIEW_ROUTED_WORKER = 'worker-fixture-routed-review';
const REVIEW_NATIVE_WORKER = 'worker-fixture-native-review';
const PLAIN_WORKER = 'worker-fixture-plain';
const CLAUDE_SESSION = 'fixture-claude-lead-session';
// A worker row with no runtime_json.providerThreadId (older rows carry none) and a native sub-agent
// thread: neither is a provider thread id, so only the agent_sessions rule excludes them.
const WORKER_NO_PROVIDER_THREAD = 'worker-fixture-no-provider-thread';
const WORKER_OLD_THREAD = 'fixture-worker-thread-without-provider-id';
const SUBAGENT_THREAD = 'fixture-subagent-thread';
const UNKNOWN_SESSION = 'fixture-session-not-in-agent-sessions';
const SINCE = '2026-10-02T00:00:00Z';
const UNTIL = '2026-10-03T00:00:00Z';
const W0 = Date.parse(SINCE);
const W1 = Date.parse(UNTIL);
const MARKER = 'SECRET-MARKER-123';
// The polled-command-run fixture is a rollout of its own, scanned in a throw-away tree so the
// fixture (and its asserted wait table) is untouched.
const COMMAND_LEAD_THREAD = '01a00000-0000-7000-8000-000000000009';
const COMMAND_FIXTURE = path.join(FIXTURE_DIR, 'rollout-lead-command-runs.jsonl.txt');

const census = require('../bin/lead-wait-census.js');

/** Byte offset of every line whose record matches `pick` (rollout line offsets, as the ledger stores them). */
function offsetsOf(text, pick) {
  const offsets = [];
  let offset = 0;
  for (const line of text.split('\n')) {
    if (line) {
      const record = JSON.parse(line);
      if (pick(record)) offsets.push(offset);
    }
    offset += Buffer.byteLength(line, 'utf8') + 1;
  }
  return offsets;
}

function createTables(db) {
  db.exec(`
    CREATE TABLE usage_calls (
      call_key TEXT PRIMARY KEY, provider TEXT, session_id TEXT, agent_id TEXT, ts INTEGER,
      model TEXT, cost_micros INTEGER, source_file_id INTEGER, line_offset INTEGER
    );
    CREATE TABLE usage_files (file_id INTEGER PRIMARY KEY, source_path TEXT);
    CREATE TABLE usage_delegations (
      session_id TEXT, call_id TEXT, worker_ctm_session_id TEXT, tool TEXT, ts INTEGER
    );
  `);
}

function buildTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-wait-census-'));
  const home = path.join(root, 'home');
  const dayDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
  fs.mkdirSync(dayDir, { recursive: true });
  const leadRollout = path.join(dayDir, `rollout-2026-10-02T09-00-00-${LEAD_THREAD}.jsonl`);
  const workerRollout = path.join(dayDir, `rollout-2026-10-02T09-30-00-${WORKER_THREAD}.jsonl`);
  fs.copyFileSync(path.join(FIXTURE_DIR, 'rollout-lead.jsonl.txt'), leadRollout);
  fs.copyFileSync(path.join(FIXTURE_DIR, 'rollout-worker.jsonl.txt'), workerRollout);
  const claudeTranscript = path.join(FIXTURE_DIR, 'claude-lead.jsonl.txt');
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);

  const leadText = fs.readFileSync(leadRollout, 'utf8');
  const workerText = fs.readFileSync(workerRollout, 'utf8');
  const claudeText = fs.readFileSync(claudeTranscript, 'utf8');
  const replyOffsets = offsetsOf(leadText, (r) => r.type === 'event_msg' && r.payload && r.payload.type === 'token_count');
  const claudeOffsets = offsetsOf(claudeText, (r) => r.type === 'assistant');
  const workerOffsets = offsetsOf(workerText, (r) => r.type === 'event_msg' && r.payload && r.payload.type === 'token_count');

  const usageDb = new DatabaseSync(path.join(dataDir, 'usage.db'));
  createTables(usageDb);
  const insertFile = usageDb.prepare('INSERT INTO usage_files (file_id, source_path) VALUES (?, ?)');
  insertFile.run(1, leadRollout);
  insertFile.run(2, claudeTranscript);
  insertFile.run(3, workerRollout);
  const insertCall = usageDb.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, ts, model, cost_micros, source_file_id, line_offset)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  replyOffsets.forEach((offset, i) => {
    insertCall.run(`codex-lead-${i}`, 'codex', LEAD_THREAD, '', W0 + 1000 + i, 'gpt-6.1-sol', 1500000, 1, offset);
  });
  // A subagent call inside a lead thread: non-empty agent_id, so it is not a lead call.
  insertCall.run('codex-subagent-1', 'codex', LEAD_THREAD, 'sub-agent-1', W0 + 2000, 'gpt-6.1-sol', 1500000, 1, replyOffsets[0]);
  // A worker's own calls: the session is a worker provider thread, so it is not a lead call.
  workerOffsets.forEach((offset, i) => {
    insertCall.run(`codex-worker-${i}`, 'codex', WORKER_THREAD, '', W0 + 3000 + i, 'gpt-6.1-sol', 1500000, 3, offset);
  });
  // A worker whose row carries no providerThreadId, a native sub-agent thread, and a session the
  // session index does not know: all three are excluded, and only the agent_sessions rule catches
  // the first two.
  [WORKER_OLD_THREAD, SUBAGENT_THREAD, UNKNOWN_SESSION].forEach((sessionId, i) => {
    for (const k of [0, 1]) {
      insertCall.run(`excluded-${i}-${k}`, i === 2 ? 'claude' : 'codex', sessionId, '', W0 + 6000 + i * 10 + k, 'gpt-6.1-sol', 1500000, 3, replyOffsets[k]);
    }
  });
  claudeOffsets.forEach((offset, i) => {
    insertCall.run(`claude-lead-${i}`, 'claude', CLAUDE_SESSION, '', W0 + 4000 + i, 'claude-opus-5-5', 1500000, 2, offset);
  });
  const insertDelegation = usageDb.prepare('INSERT INTO usage_delegations (session_id, call_id, worker_ctm_session_id, tool, ts) VALUES (?, ?, ?, ?, ?)');
  insertDelegation.run(LEAD_THREAD, 'd-1', REVIEW_ROUTED_WORKER, 'memda_delegate_implementation', W0 + 5000);
  insertDelegation.run(LEAD_THREAD, 'd-2', REVIEW_ROUTED_WORKER, 'memda_delegate_implementation', W0 + 5001);
  insertDelegation.run(LEAD_THREAD, 'd-3', REVIEW_NATIVE_WORKER, 'memda_delegate_implementation', W0 + 5002);
  insertDelegation.run(LEAD_THREAD, 'd-4', PLAIN_WORKER, 'memda_delegate_implementation', W0 + 5003);
  usageDb.close();

  const coreDb = new DatabaseSync(path.join(dataDir, 'core.db'));
  coreDb.exec(`CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, agent TEXT, route_alias TEXT,
    model TEXT, report_path TEXT, runtime_json TEXT, launch_json TEXT, created_at INTEGER
  );`);
  const insertWorker = coreDb.prepare(`INSERT INTO worker_sessions
    (ctm_session_id, parent_ctm_session_id, agent, route_alias, model, report_path, runtime_json, launch_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertWorker.run(REVIEW_ROUTED_WORKER, LEAD_THREAD, 'codex', 'portkey-int:fixture-route', 'gpt-6.1-sol', null, JSON.stringify({ providerThreadId: WORKER_THREAD }), JSON.stringify({ workerProfile: 'review' }), W0);
  insertWorker.run(REVIEW_NATIVE_WORKER, LEAD_THREAD, 'claude', null, 'claude-opus-5-5', null, JSON.stringify({ providerThreadId: '01a00000-0000-7000-8000-000000000003' }), JSON.stringify({ workerProfile: 'review' }), W0);
  insertWorker.run(PLAIN_WORKER, LEAD_THREAD, 'claude', null, 'claude-opus-5-5', null, JSON.stringify({ providerThreadId: '01a00000-0000-7000-8000-000000000004' }), JSON.stringify({ workerProfile: 'implement' }), W0);
  insertWorker.run(WORKER_NO_PROVIDER_THREAD, LEAD_THREAD, 'codex', null, 'gpt-6-sol', null, JSON.stringify({}), JSON.stringify({ workerProfile: 'implement' }), W0);
  coreDb.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
    parent_agent_session_id TEXT DEFAULT ''
  );`);
  const insertAgent = coreDb.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, provider, parent_agent_session_id) VALUES (?, ?, ?, ?)`);
  insertAgent.run(LEAD_THREAD, LEAD_THREAD, 'codex', '');
  insertAgent.run(CLAUDE_SESSION, CLAUDE_SESSION, 'claude', '');
  insertAgent.run(WORKER_THREAD, REVIEW_ROUTED_WORKER, 'codex', '');
  insertAgent.run(WORKER_OLD_THREAD, WORKER_NO_PROVIDER_THREAD, 'codex', '');
  insertAgent.run(SUBAGENT_THREAD, LEAD_THREAD, 'codex', LEAD_THREAD);
  coreDb.close();

  return { root, home, dataDir, leadRollout, workerRollout, claudeTranscript, replyOffsets, claudeOffsets };
}

/**
 * The command-run rollout's own throw-away tree: the synthetic rollout under a HOME of its own, a
 * usage.db that names its thread as a Codex lead, and a core.db whose `agent_sessions` row makes it a
 * lead.
 */
function buildCommandRunTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lead-wait-census-runs-'));
  const home = path.join(root, 'home');
  const dayDir = path.join(home, '.codex', 'sessions', '2026', '10', '02');
  fs.mkdirSync(dayDir, { recursive: true });
  fs.copyFileSync(COMMAND_FIXTURE, path.join(dayDir, `rollout-2026-10-02T09-00-00-${COMMAND_LEAD_THREAD}.jsonl`));
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir);

  const usageDb = new DatabaseSync(path.join(dataDir, 'usage.db'));
  createTables(usageDb);
  usageDb.prepare(`INSERT INTO usage_calls
    (call_key, provider, session_id, agent_id, ts, model, cost_micros, source_file_id, line_offset)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('command-lead-0', 'codex', COMMAND_LEAD_THREAD, '', W0 + 1000, 'gpt-6.1-sol', 1500000, 1, 0);
  usageDb.close();

  const coreDb = new DatabaseSync(path.join(dataDir, 'core.db'));
  coreDb.exec(`CREATE TABLE worker_sessions (
    ctm_session_id TEXT PRIMARY KEY, parent_ctm_session_id TEXT, agent TEXT, route_alias TEXT,
    model TEXT, report_path TEXT, runtime_json TEXT, launch_json TEXT, created_at INTEGER
  );`);
  coreDb.exec(`CREATE TABLE agent_sessions (
    agent_session_id TEXT PRIMARY KEY, ctm_session_id TEXT, provider TEXT,
    parent_agent_session_id TEXT DEFAULT ''
  );`);
  coreDb.prepare(`INSERT INTO agent_sessions
    (agent_session_id, ctm_session_id, provider, parent_agent_session_id) VALUES (?, ?, ?, ?)`)
    .run(COMMAND_LEAD_THREAD, COMMAND_LEAD_THREAD, 'codex', '');
  coreDb.close();
  return { root, home, dataDir };
}

/** The census CLI over the command-run tree. */
function spawnCommandCensus(extra) {
  return spawnSync(process.execPath, [
    TOOL_PATH, '--since', SINCE, '--until', UNTIL, '--data-dir', commandTree.dataDir, ...extra,
  ], { env: { ...process.env, HOME: commandTree.home }, encoding: 'utf8' });
}

let tree = null;
let commandTree = null;

test.before(() => { tree = buildTree(); commandTree = buildCommandRunTree(); });
test.after(() => {
  if (tree) fs.rmSync(tree.root, { recursive: true, force: true });
  if (commandTree) fs.rmSync(commandTree.root, { recursive: true, force: true });
});

function spawnCensus(extra) {
  return spawnSync(process.execPath, [
    TOOL_PATH, '--since', SINCE, '--until', UNTIL, '--data-dir', tree.dataDir, ...extra,
  ], { env: { ...process.env, HOME: tree.home }, encoding: 'utf8' });
}

/** The wait table as a label -> calls map, read back out of the CLI's own output. */
function parseWaitTable(stdout) {
  const rows = new Map();
  for (const line of stdout.split('\n')) {
    const match = /^(.+?)\s{2,}(\d+)\s{2,}\d+%/.exec(line);
    if (match) rows.set(match[1], Number(match[2]));
  }
  return rows;
}

function snapshot(root) {
  const entries = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else entries.push(`${path.relative(root, full)}:${fs.statSync(full).size}`);
    }
  };
  walk(root);
  return entries.sort();
}

function emptyReport() {
  const nextTools = new Map();
  const report = {
    rows: [], sleepDurations: [], nextTools, dropped: [],
    wait(call) { report.rows.push(call); },
    sleepDuration(ms) { report.sleepDurations.push(ms); },
    sleepNext(label) { nextTools.set(label, (nextTools.get(label) || 0) + 1); },
    droppedWait(reason) { report.dropped.push(reason); },
  };
  return report;
}

test('wake classification: one row per kind, per the classification rules', async () => {
  const report = emptyReport();
  await census.scanRolloutForWaits(tree.leadRollout, { w0: W0, w1: W1 }, report);

  // One row per wait tool call, classified NEWS or NOTHING by what the wake carried.
  assert.deepEqual(
    report.rows.map((row) => `${row.rowLabel} => ${row.outcome}`).sort(),
    [
      'mixed => NEWS: process exited',
      'mixed => NOTHING: cell still running',
      'sleep [direct] => NOTHING: slept',
      'wait_agent [direct] => NOTHING: timed out',
      'memda_worker_status [inside exec] => NEWS: report_ready',
      'memda_worker_wait [code-mode cell wait] => NOTHING: timeout',
      'memda_worker_wait [inside exec] => NOTHING: cell still running',
      'write_stdin poll [code-mode cell wait] => NOTHING: still running',
      'write_stdin poll [direct] => NEWS: process exited',
      'write_stdin poll [inside exec] => NOTHING: cell still running',
    ].sort(),
  );

  // A code-mode wait is attributed to the cell's script (the cell-wait row carries the script's
  // family), and the yield the script asked for is recorded on the script's own row.
  const cellWait = report.rows.find((row) => row.rowLabel === 'write_stdin poll [code-mode cell wait]');
  assert.equal(cellWait.labels[0], 'write_stdin poll');
  assert.equal(report.rows.find((row) => row.rowLabel === 'write_stdin poll [inside exec]').yieldMs, 1000);
  const workerWait = report.rows.find((row) => row.rowLabel === 'memda_worker_wait [code-mode cell wait]');
  assert.equal(workerWait.labels[0], 'memda_worker_wait');
  assert.equal(report.rows.find((row) => row.rowLabel === 'memda_worker_wait [inside exec]').yieldMs, 'default');

  // Sleep 30 s, and the tool the lead reached for next.
  assert.deepEqual(report.sleepDurations, [30000]);
  assert.equal(census.percentile([...report.sleepDurations].sort((a, b) => a - b), 0.5), 30000);
  assert.deepEqual([...report.nextTools], [['write_stdin poll', 1]]);

  // A script that mixes a wait with other work, and a write_stdin that carries input, are not waits.
  assert.deepEqual(report.dropped, ['not a wait script', 'not a wait script']);

  const table = census.tallyWaitRows(report.rows);
  let total = 0;
  let nothing = 0;
  for (const entry of table.values()) { total += entry.calls; nothing += entry.nothing; }
  assert.equal(total, 10);
  assert.equal(nothing, 7);
});

test('burst definition: runs of 3+, broken by any other call, gap or unreadable reply', () => {
  const call = (ts, category) => ({ sessionId: 's', ts, category, costMicros: 10 });
  const read = (ts) => call(ts, 'read / search');

  // run of exactly 3 is a burst; the first call is free, the other two count.
  assert.deepEqual(census.findBursts([read(1), read(2), read(3)]), { bursts: 1, callsAfterFirst: 2, costMicros: 20 });
  // run of exactly 2 is not a burst.
  assert.equal(census.findBursts([read(1), read(2)]).bursts, 0);
  // a run broken by an edit is two runs of 2 — neither is a burst.
  assert.equal(census.findBursts([read(1), read(2), call(3, 'edit code/tests'), read(4), read(5)]).bursts, 0);
  // two runs of 3 around an edit are two bursts.
  assert.equal(census.findBursts([read(1), read(2), read(3), call(4, 'run tests / gate'), read(5), read(6), read(7)]).bursts, 2);
  // a gap of 20 minutes or more breaks the run.
  assert.equal(census.findBursts([read(1), read(2), read(2 + 20 * 60e3)]).bursts, 0);
  assert.equal(census.findBursts([read(1), read(2), read(2 + 19 * 60e3)]).bursts, 1);
  // a call whose reply could not be read is not a read/search call, so it breaks the run.
  assert.equal(census.findBursts([read(1), read(2), call(3, null), read(4), read(5)]).bursts, 0);
  // runs are per session.
  assert.equal(census.findBursts([read(1), read(2), { ...read(3), sessionId: 'other' }]).bursts, 0);
});

test('lead/worker split: worker sessions, sub-agent threads and subagent calls are not lead calls', () => {
  const coreDb = census.openReadOnlyDb(path.join(tree.dataDir, 'core.db'));
  const usageDb = census.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    const { threadIds, workerLaneById, leadSessions } = census.readWorkerIndex(coreDb);
    assert.equal(threadIds.has(WORKER_THREAD), true);
    assert.deepEqual(workerLaneById.get(REVIEW_ROUTED_WORKER), { routed: true, review: true });
    assert.deepEqual(workerLaneById.get(REVIEW_NATIVE_WORKER), { routed: false, review: true });
    assert.deepEqual(workerLaneById.get(PLAIN_WORKER), { routed: false, review: false });
    assert.deepEqual(workerLaneById.get(WORKER_NO_PROVIDER_THREAD), { routed: false, review: false });

    // The lead set is the agent_sessions rule: not a worker's ctm session, no parent agent session.
    assert.equal(leadSessions.has(LEAD_THREAD), true);
    assert.equal(leadSessions.has(CLAUDE_SESSION), true);
    assert.equal(leadSessions.has(WORKER_THREAD), false, "a worker's ctm_session_id is excluded");
    assert.equal(leadSessions.has(WORKER_OLD_THREAD), false, 'a worker row whose runtime_json has no providerThreadId is still excluded');
    assert.equal(leadSessions.has(SUBAGENT_THREAD), false, 'a session with a parent_agent_session_id is excluded');
    // ...and the provider-thread rule alone would have let the first two through:
    assert.equal(threadIds.has(WORKER_OLD_THREAD), false);
    assert.equal(threadIds.has(WORKER_THREAD), true);

    const calls = census.readLeadCalls(usageDb, { w0: W0, w1: W1 }, { leadSessions, threadIds });
    for (const excluded of [WORKER_THREAD, WORKER_OLD_THREAD, SUBAGENT_THREAD, UNKNOWN_SESSION]) {
      assert.equal(calls.some((c) => c.sessionId === excluded), false, `${excluded} is not a lead session`);
    }
    assert.deepEqual([...new Set(calls.map((c) => c.sessionId))].sort(), [CLAUDE_SESSION, LEAD_THREAD].sort());
    assert.equal(calls.length, 16);

    // The same ledger, with the old provider-thread rule alone: the extra sessions slip through.
    const loose = census.readLeadCalls(usageDb, { w0: W0, w1: W1 }, { leadSessions: null, threadIds });
    assert.equal(loose.length, 22);
    assert.equal(loose.some((c) => c.sessionId === WORKER_OLD_THREAD), true);

    const handOffs = census.reviewHandOffs(usageDb, workerLaneById, { w0: W0, w1: W1 });
    assert.equal(handOffs.get('routed'), 2);
    assert.equal(handOffs.get('native'), 1);
  } finally {
    usageDb.close();
    coreDb.close();
  }
});

test('tool families: the classification rules decide the call category', () => {
  const cat = (fill) => { const call = census.blankCall(); fill(call); return census.categoryOf(call, false); };

  // A read/search command is recognized at the start (optionally after `cd X &&`).
  assert.equal(cat((r) => census.addTool('Bash', { command: 'cd /repo && rg -n foo lib' }, r)), 'read / search');
  assert.equal(cat((r) => census.addTool('Bash', { command: 'sed -n 1,20p lib/x.js' }, r)), 'read / search');
  assert.equal(cat((r) => census.addTool('exec_command', { cmd: 'grep -rn beta lib' }, r)), 'read / search');
  assert.equal(cat((r) => census.addTool('Bash', { command: 'npm ls --depth=0 && echo done' }, r)), 'other shell');
  assert.equal(cat((r) => census.addTool('Bash', { command: 'git diff HEAD~1 -- lib' }, r)), 'review diff / log');
  assert.equal(cat((r) => census.addTool('exec_command', { cmd: 'git commit -m x' }, r)), 'commit / merge');
  assert.equal(cat((r) => census.addTool('Bash', { command: 'node bin/run-test-suite.js --tier unit' }, r)), 'run tests / gate');
  // Read/Grep/Glob are reads; write_stdin and sleep are polls; both together are a wait.
  assert.equal(cat((r) => census.addTool('Grep', { pattern: 'x' }, r)), 'read / search');
  assert.equal(cat((r) => census.addTool('sleep', { duration_ms: 1000 }, r)), 'wait / poll');
  assert.equal(cat((r) => { census.addTool('write_stdin', { session_id: 's' }, r); census.addTool('mcp__memda__memda_worker_wait', { worker_id: 'w' }, r); }), 'wait / poll');
  assert.equal(cat((r) => census.addTool('mcp__memda__memda_worker_status', { worker_id: 'w' }, r)), 'wait / poll');
  // Delegation and hand-back families.
  assert.equal(cat((r) => census.addTool('memda_delegate_implementation', { brief_path: 'b.md' }, r)), 'brief / launch delegate');
  assert.equal(cat((r) => census.addTool('Agent', { prompt: 'go' }, r)), 'brief / launch delegate');
  assert.equal(cat((r) => census.addTool('send_message', { to: 'w' }, r)), 'send-back / steer delegate');
  assert.equal(cat((r) => census.addTool('SubagentHandback', {}, r)), 'reply to user');
  // Edits: `edit code/tests` needs added/removed lines in a code or test file.
  assert.equal(cat((r) => census.addTool('Edit', { file_path: '/repo/lib/x.js', old_string: 'a', new_string: 'b\nc' }, r)), 'edit code/tests');
  assert.equal(cat((r) => census.addTool('Edit', { file_path: '/repo/tests/x.test.js', old_string: 'a', new_string: 'b' }, r)), 'edit code/tests');
  assert.equal(cat((r) => census.addTool('Edit', { file_path: '/repo/README.md', old_string: 'a', new_string: 'b' }, r)), 'edit docs/other');
  assert.equal(cat((r) => census.addTool('Edit', { file_path: '/repo/.claude/briefs/r.md', old_string: 'a', new_string: 'b' }, r)), 'brief / launch delegate');
  assert.equal(cat((r) => census.addTool('apply_patch', { patch: '*** Begin Patch\n*** Update File: /repo/lib/x.js\n+const a = 1;\n*** End Patch' }, r)), 'edit code/tests');
  // Codex code-mode exec: the inner tools.<name>( calls are what count.
  assert.equal(cat((r) => census.addExec('const x = await tools.exec_command({cmd: "rg -n alpha lib"});\ntext(x.output);', r)), 'read / search');
  assert.equal(cat((r) => census.addExec('await tools.write_stdin({session_id: "s1", chars: ""});', r)), 'wait / poll');
  assert.equal(cat((r) => census.addExec('const t = await tools.clock__curr_time({});\ntext(t);', r)), 'wait / poll');
  // A code-mode exec script with no `tools.<name>(` call and no patch adds no tool call at all — it
  // has no implicit `bash` family — so such a reply has no tool call to classify.
  assert.equal(cat((r) => census.addExec('console.log("no tool call here");', r)), 'text only, mid-turn');
  // A reply with no tool call at all is never a read.
  assert.equal(cat(() => {}), 'text only, mid-turn');
  assert.equal(census.categoryOf(census.blankCall(), true), 'reply to user');
  // The file classes the classifier assigns.
  assert.deepEqual(
    ['/repo/lib/x.js', '/repo/tests/x.test.js', '/repo/README.md', '/repo/package.json', '/repo/.claude/briefs/r.md']
      .map((p) => census.fileClass(p)),
    ['code', 'test', 'doc', 'data', 'brief'],
  );
});

test('no command text, prompt text, transcript path or session id reaches stdout', () => {
  const result = spawnCensus([]);
  assert.equal(result.status, 0);
  const out = result.stdout;

  assert.equal(out.includes(MARKER), false, 'the command marker must never be printed');
  assert.equal(out.includes(LEAD_THREAD), false, 'a session id must never be printed');
  assert.equal(out.includes(CLAUDE_SESSION), false, 'a session id must never be printed');
  assert.equal(out.includes(tree.leadRollout), false, 'a transcript path must never be printed');
  assert.equal(out.includes('.codex'), false, 'a transcript path must never be printed');

  // ...and the aggregates it does print are the fixture's real numbers.
  assert.match(out, /Total\s+10\s+70% \(7\)/);
  const table = parseWaitTable(out);
  assert.deepEqual([...table.keys()].sort(), [
    'Total',
    'mixed',
    'sleep [direct]',
    'wait_agent [direct]',
    'memda_worker_status [inside exec]',
    'memda_worker_wait [code-mode cell wait]',
    'memda_worker_wait [inside exec]',
    'write_stdin poll [code-mode cell wait]',
    'write_stdin poll [direct]',
    'write_stdin poll [inside exec]',
  ].sort());
  assert.equal(table.get('Total'), 10);
  assert.equal(table.get('mixed'), 2);
  for (const [label, count] of table) assert.equal(count, label === 'Total' ? 10 : label === 'mixed' ? 2 : 1, label);
  assert.match(out, /sleep duration_ms p10 30000 p50 30000 p90 30000 \(n=1\)/);
});

test('every database is opened read-only and nothing is written without --json', () => {
  const source = fs.readFileSync(TOOL_PATH, 'utf8');
  assert.match(source, /readOnly: true/);
  assert.match(source, /new DatabaseSync\(dbPath, \{ readOnly: true \}\)/);

  // A read-only handle refuses a write and the file is unchanged.
  const db = census.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    assert.throws(() => db.prepare("INSERT INTO usage_files (file_id, source_path) VALUES (99, 'nope')").run());
  } finally {
    db.close();
  }
  const after = census.openReadOnlyDb(path.join(tree.dataDir, 'usage.db'));
  try {
    assert.equal(after.prepare('SELECT COUNT(*) AS n FROM usage_files').get().n, 3);
  } finally {
    after.close();
  }

  const before = snapshot(tree.root);
  const plain = spawnCensus([]);
  assert.equal(plain.status, 0);
  assert.deepEqual(snapshot(tree.root), before, 'a run without --json writes no file');

  // --json is the only file the tool may write.
  const jsonPath = path.join(tree.root, 'census.json');
  const withJson = spawnCensus(['--bursts', '--json', jsonPath]);
  assert.equal(withJson.status, 0);
  assert.deepEqual(snapshot(tree.root), [...before, `census.json:${fs.statSync(jsonPath).size}`].sort());
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(parsed.waits.total, 10);
  assert.equal(parsed.bursts.bursts, 3);
});

test('--bursts prints the burst section and the hand-off ratio by lane', () => {
  const result = spawnCensus(['--bursts']);
  assert.equal(result.status, 0);
  const out = result.stdout;
  assert.match(out, /exploration bursts \(runs of >=3 consecutive read\/search lead calls\)/);
  assert.match(out, /bursts 3/);
  assert.match(out, /lead calls inside bursts after the first 6/);
  assert.match(out, /lead cost of those calls \$9; lead_burst_usd \$3\.00/);
  assert.match(out, /review-profile hand-offs in window: routed 2 \(0\.667 per burst\) · native 1 \(0\.333 per burst\)/);
});

test('the CLI refuses a bad invocation instead of guessing', () => {
  const bad = spawnSync(process.execPath, [TOOL_PATH, '--since', SINCE], { encoding: 'utf8' });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--until is required/);

  const badDate = spawnSync(process.execPath, [TOOL_PATH, '--since', 'yesterday', '--until', UNTIL], { encoding: 'utf8' });
  assert.equal(badDate.status, 1);
  assert.match(badDate.stderr, /--since must be an ISO timestamp/);
});

/* ------------------------------------------------------------------ *
 * `--command-outcomes`
 * ------------------------------------------------------------------ */

test('runs: the ordering rule decides acted_on_partial on the synthetic runs', async () => {
  const tracker = census.createCommandRunTracker();
  const report = emptyReport();
  await census.scanRolloutForWaits(COMMAND_FIXTURE, { w0: W0, w1: W1, commandRuns: tracker }, report);
  const bySession = new Map(tracker.runs.map((run) => [run.sessionId, run]));
  assert.equal(tracker.runs.length, 7, 'one run per session the fixture opens');
  // The tracker rides along the existing stream and changes nothing about the wait pass.
  const plainReport = emptyReport();
  await census.scanRolloutForWaits(COMMAND_FIXTURE, { w0: W0, w1: W1 }, plainReport);
  assert.deepEqual(report.rows, plainReport.rows);
  assert.equal(report.rows.length, 13);

  // (1) two empty-chars polls then the exit poll: the next action after the last partial output is
  // another poll, so nothing acted on it. The duration runs from the originating call to the moment
  // the exit poll's output arrived.
  const a = bySession.get(1001);
  assert.equal(a.family, 'run tests / gate');
  assert.equal(a.pollsCount, 3);
  assert.equal(a.unfinished, false);
  assert.equal(a.acted, false);
  assert.equal(a.kill, false);
  assert.equal(a.durationMs, Date.parse('2026-10-02T09:01:06.000Z') - Date.parse('2026-10-02T09:00:01.000Z'));
  assert.equal(a.partialBytes, `${MARKER} still running\n`.length);

  // (2) an edit between the partial poll and the exit poll.
  const b = bySession.get(1002);
  assert.equal(b.family, 'run tests / gate');
  assert.equal(b.pollsCount, 2);
  assert.equal(b.acted, true);
  assert.equal(b.kill, false);
  assert.equal(b.durationMs, 61000);
  assert.equal(b.partialBytes, 'still failing\n'.length, 'only the polls before the exit poll count');

  // (3) a `write_stdin` carrying Ctrl-C acts on the run and sets the kill sub-flag; it is not a poll.
  const c = bySession.get(1003);
  assert.equal(c.family, 'other shell');
  assert.equal(c.pollsCount, 2);
  assert.equal(c.acted, true);
  assert.equal(c.kill, true);

  // (4) an unrelated read first: false.
  const d = bySession.get(1004);
  assert.equal(d.family, 'read / search');
  assert.equal(d.unfinished, false);
  assert.equal(d.acted, false);

  // A session that was started and never polled is not a run at all: a command run counts as
  // polled only when the empty-`chars` poll that follows it is seen.
  assert.equal(bySession.has(1007), false, 'a session with no poll is not a run');
  assert.equal(tracker.runs.filter((run) => run.pollsCount === 0).length, 0);

  // (5) no exit poll in the window.
  const e = bySession.get(1005);
  assert.equal(e.unfinished, true);
  assert.equal(e.durationMs, null);
  assert.equal(e.partialBytes, null);

  // The CLI's direct `exec_command`/`write_stdin` form is paired by `Process running with session ID`.
  const f = bySession.get(1006);
  assert.equal(f.family, 'review diff / log');
  assert.equal(f.pollsCount, 2);
  assert.equal(f.unfinished, false);
  assert.equal(f.acted, false);
  assert.equal(f.durationMs, 46000);

  // A script that polls one session AND starts another command is a single action whose result list
  // still pairs each result with its own call: the poll resolves, the new command opens no run.
  const h = bySession.get(1008);
  assert.equal(h.family, 'other shell');
  assert.equal(h.pollsCount, 2);
  assert.equal(h.unfinished, false);
  assert.equal(h.acted, false);
  assert.equal(h.durationMs, Date.parse('2026-10-02T09:16:01.000Z') - Date.parse('2026-10-02T09:14:00.000Z'));
  assert.equal(h.partialBytes, `${MARKER} half built\n`.length, 'the poll inside the mixed script carries its own bytes');

  // The rows aggregate those runs by family, and a run whose command text is a marker is only ever
  // represented by its family label.
  const rows = census.commandOutcomeRows(tracker.runs);
  // Rows sort by finished runs (descending), ties by family label.
  assert.deepEqual(rows.map((row) => row.family), ['other shell', 'run tests / gate', 'read / search', 'review diff / log', 'Total']);
  const rowByFamily = new Map(rows.map((row) => [row.family, row]));
  assert.deepEqual(
    [...rowByFamily].map(([family, row]) => [family, row.n, row.unfinished, row.acted, row.kill]),
    [['other shell', 2, 1, 1, 1], ['run tests / gate', 2, 0, 1, 0], ['read / search', 1, 0, 0, 0], ['review diff / log', 1, 0, 0, 0], ['Total', 6, 1, 2, 1]],
  );
  assert.equal(rowByFamily.get('run tests / gate').share, 50);
  assert.equal(rowByFamily.get('other shell').share, 50);
  assert.equal(rowByFamily.get('Total').dur_p50_s, 46);
  assert.equal(rowByFamily.get('Total').dur_p90_s, 65);
  assert.equal(rowByFamily.get('Total').partial_p50, 22);
  assert.equal(JSON.stringify(rows).includes(MARKER), false, 'a family label is the only thing a row carries');
});

test('CLI: --command-outcomes prints the table and never the command text', () => {
  const result = spawnCommandCensus(['--command-outcomes']);
  assert.equal(result.status, 0);
  const out = result.stdout;

  assert.match(out, /command outcomes \(polled code-mode command runs; did the lead act on partial output before exit\?\)/);
  assert.match(out, /^run tests \/ gate\s+2\s+0\s+1 \(50\.0%\)\s+0\s+\d+ \/ \d+\s+\d+$/m);
  assert.match(out, /^other shell\s+2\s+1\s+1 \(50\.0%\)\s+1\s+\d+ \/ \d+\s+\d+$/m);
  assert.match(out, /^Total\s+6\s+1\s+2 \(33\.3%\)\s+1\s+\d+ \/ \d+\s+\d+$/m);
  for (const family of ['run tests / gate', 'other shell', 'read / search', 'review diff / log']) {
    assert.equal(out.includes(family), true, `${family} is a row`);
  }

  // The marker convention: the marker sits inside a command string and inside partial output, and
  // neither the command text nor a session id or transcript path may reach stdout.
  assert.equal(out.includes(MARKER), false);
  assert.equal(out.includes(COMMAND_LEAD_THREAD), false);
  assert.equal(out.includes(commandTree.home), false);
  assert.equal(out.includes('run-test-suite.js'), false, 'only the family label is printed');

  // Without the flag the section is absent, and the run is still the same census.
  const plain = spawnCommandCensus([]);
  assert.equal(plain.status, 0);
  assert.equal(plain.stdout.includes('command outcomes'), false);

  // --json carries the same rows.
  const jsonPath = path.join(commandTree.root, 'command-outcomes.json');
  const withJson = spawnCommandCensus(['--command-outcomes', '--json', jsonPath]);
  assert.equal(withJson.status, 0);
  const parsed = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.deepEqual(parsed.command_outcomes.map((row) => row.family), ['other shell', 'run tests / gate', 'read / search', 'review diff / log', 'Total']);
  const jsonByFamily = new Map(parsed.command_outcomes.map((row) => [row.family, row]));
  assert.deepEqual(jsonByFamily.get('run tests / gate'), {
    family: 'run tests / gate', n: 2, unfinished: 0, acted_on_partial: 1, acted_on_partial_pct: 50, kill: 0, dur_p50_s: 61, dur_p90_s: 61, partial_p50: 14,
  });
  assert.deepEqual(jsonByFamily.get('other shell'), {
    family: 'other shell', n: 2, unfinished: 1, acted_on_partial: 1, acted_on_partial_pct: 50, kill: 1, dur_p50_s: 25, dur_p90_s: 25, partial_p50: 29,
  });
  assert.equal(jsonByFamily.get('Total').n, 6);
  assert.equal(JSON.stringify(parsed.command_outcomes).includes(MARKER), false);
});
