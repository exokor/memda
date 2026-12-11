'use strict';
const S = require('../state');
const pmkFixture = require('../parts/01-mk-fixture');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');



// Acceptance tests.
// Fixtures live in a fresh os.tmpdir() directory (H-7: no in-tree writes); Codex tests use an
// in-memory better-sqlite3 handle (no file-backed DB, so this file stays unit-tiered).









{ const __split_t = require('../../../lib/native-subagent-tree'); S.createClaudeLifecycle = __split_t.createClaudeLifecycle; S.onClaudeToolHook = __split_t.onClaudeToolHook; S.onClaudeTaskNotification = __split_t.onClaudeTaskNotification; S.onClaudeSessionStart = __split_t.onClaudeSessionStart; S.onClaudeStop = __split_t.onClaudeStop; S.claudeItemStatus = __split_t.claudeItemStatus; S.codexStatusFromTail = __split_t.codexStatusFromTail; S.readTail = __split_t.readTail; S.listClaudeItems = __split_t.listClaudeItems; S.queryCodexDescendants = __split_t.queryCodexDescendants; S.resolveCodexChildModel = __split_t.resolveCodexChildModel; S.buildNativeSubagentList = __split_t.buildNativeSubagentList; S.TAIL_BYTES = __split_t.TAIL_BYTES; S.MAX_ITEMS = __split_t.MAX_ITEMS; S.MAX_DEPTH = __split_t.MAX_DEPTH; S._memoSizesForTests = __split_t._memoSizesForTests; S._resetMemosForTests = __split_t._resetMemosForTests; S.QUIET_MS = __split_t.QUIET_MS; S.STALE_MS = __split_t.STALE_MS; S._isItemListed = __split_t._isItemListed; S._isEndedItemStatus = __split_t._isEndedItemStatus; S._nextExpiryMs = __split_t._nextExpiryMs; }
S.transcriptSource = require('../../../lib/transcript-source');
{ const __split_t = require('../../../lib/codex-harness-qualification'); S.LATEST_QUALIFIED_CODEX_VERSION = __split_t.LATEST_QUALIFIED_CODEX_VERSION; }

S.HOUR_MS = 60 * 60 * 1000;
S.AGENT_SESSION_COLUMNS = 'agent_session_id, ctm_session_id, provider, parent_agent_session_id, '
  + 'thread_source, agent_nickname, agent_role, model, jsonl_path, modified_at';

S.tmpDir = '';
S.fixtureSeq = 0;
S.openDbs = [];

test.before(() => {
  S.tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nst-'));
});

test.after(() => {
  while (S.openDbs.length) {
    const db = S.openDbs.pop();
    try {
      db.close();
    } catch {
      // expected: a test already closed this handle
    }
  }
  fs.rmSync(S.tmpDir, { recursive: true, force: true });
});

test('the fixture gives 4 claude items with the parent link, depth and label precedence', async () => {
  const { transcriptPath } = pmkFixture.buildClaudeTranscriptFixture();
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: Date.now() }) },
    { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null },
  );
  assert.equal(list.items.length, 4);
  assert.equal(list.truncated, 0);
  assert.equal(list.diagnostics.skipped, 0);
  const byId = new Map(list.items.map((item) => [item.id, item]));
  const ccc = byId.get('ccc');
  assert.equal(ccc.parentId, 'aaa');
  assert.equal(ccc.depth, 2);
  assert.equal(byId.get('aaa').label, 'Desc A');
  assert.equal(byId.get('bbb').label, 'Named B');
  assert.equal(byId.get('ccc').label, 'general-purpose');
  assert.equal(byId.get('wf1').label, 'workflow-subagent');
  assert.equal(byId.get('bbb').kind, 'Explore');
  assert.equal(byId.get('bbb').model, 'claude-opus-2', 'the LAST assistant line wins');
  assert.equal(byId.get('aaa').key, 'claude:aaa');
  assert.equal(byId.get('aaa').provider, 'claude');
  for (const item of list.items) {
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'shape'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'toolUseId'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(item, 'transcriptPath'), false);
  }
});

test('listClaudeItems reports { items, skipped } and a missing subagents dir is empty', async () => {
  const { transcriptPath } = pmkFixture.buildClaudeTranscriptFixture();
  const { items, skipped } = await S.listClaudeItems({ transcriptPath, cutoffMs: 0 });
  assert.equal(items.length, 4);
  assert.equal(skipped, 0);
  const missing = await S.listClaudeItems({ transcriptPath: path.join(S.tmpDir, 'nope', 'X.jsonl'), cutoffMs: 0 });
  assert.deepEqual(missing, { items: [], skipped: 0 });
});

test('an unparseable meta is skipped and counted', async () => {
  const root = pmkFixture.mkFixture('ac0a-bad-');
  const subagentsDir = path.join(root, 'S', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  pmkFixture.writeJsonl(path.join(subagentsDir, 'agent-good.jsonl'), [pmkFixture.assistantLine('m')]);
  pmkFixture.writeMeta(path.join(subagentsDir, 'agent-good.meta.json'), { agentType: 'general-purpose' });
  fs.writeFileSync(path.join(subagentsDir, 'agent-bad.jsonl'), '');
  fs.writeFileSync(path.join(subagentsDir, 'agent-bad.meta.json'), '{not json');
  const { items, skipped } = await S.listClaudeItems({ transcriptPath: path.join(root, 'S.jsonl'), cutoffMs: 0 });
  assert.deepEqual(items.map((item) => item.id), ['good']);
  assert.equal(skipped, 1);
});

// ---------------------------------------------------------------------------------------------
// The durable status rule.
// First match wins, a Claude item is NEVER `unknown` (an honest count), and the old
// `leadRunning` / declared-set / open-tool_use running sources are gone.

// One Claude fixture root (`<root>/S.jsonl` + `<root>/S/subagents/*.jsonl|.meta.json`), built through
// the shared pair helper so the file resolver sees exactly what production writes.
function buildClaudeTreeFixture(items) {
  const root = pmkFixture.mkFixture('wp12-');
  const subagentsDir = path.join(root, 'S', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  const transcriptPath = path.join(root, 'S.jsonl');
  fs.writeFileSync(transcriptPath, '');
  for (const item of items) {
    pmkFixture.makeClaudeItemPair(subagentsDir, `agent-${item.id}`, item.meta || { agentType: 'general-purpose' },
      [pmkFixture.assistantLine('claude-sonnet-4')], item.mtimeMs);
  }
  return { transcriptPath, subagentsDir };
}

test('status-rule table: terminal/stoppedByUser, finished, lead generation, (e) sessionStart, activity', () => {
  const boot = 1_800_000_000_000;
  const lc = () => S.createClaudeLifecycle({ bootAtMs: boot });

  // (a) a task-notification the lead received for this agent id decides outright.
  for (const [status, expected] of [['completed', 'done'], ['failed', 'failed'], ['killed', 'stopped'], ['stopped', 'stopped']]) {
    const lifecycle = lc();
    assert.equal(S.onClaudeTaskNotification(lifecycle, { id: 'x', status, atMs: 10 }), true, `notification ${status} is recorded`);
    assert.equal(S.claudeItemStatus({ id: 'x', finished: false }, { lifecycle, nowMs: boot }), expected, `${status}`);
  }
  const noTerminal = lc();
  assert.equal(S.onClaudeTaskNotification(noTerminal, { id: 'x', status: 'running', atMs: 10 }), false);

  // (b) the meta sidecar says the user stopped it.
  assert.equal(S.claudeItemStatus({ id: 'a', stoppedByUser: true, lastActivityMs: boot }, { lifecycle: lc(), nowMs: boot }), 'stopped');

  // The sidecar's durable end fact wins over every running rule -- even an ancient row, even a
  // lead generation that started after it.
  assert.equal(S.claudeItemStatus({ id: 'a', finished: true, startedAtMs: boot, lastActivityMs: 0 },
    { lifecycle: lc(), nowMs: boot + 100 * S.STALE_MS, leadProcess: { alive: true, startedAtMs: boot + 1 } }), 'done');

  // The lead's agent process is gone.
  const deadLead = { id: 'a', finished: false, startedAtMs: boot, lastActivityMs: boot };
  assert.equal(S.claudeItemStatus(deadLead, { lifecycle: lc(), nowMs: boot + 1000, leadProcess: { alive: false, startedAtMs: 0 } }), 'stopped');
  assert.equal(deadLead.endReason, 'lead_ended', 'records why the row stopped');

  // The lead process now running started AFTER this item -- a resumed lead is a new generation.
  const resumedLead = { id: 'b', finished: false, startedAtMs: boot, lastActivityMs: boot };
  assert.equal(S.claudeItemStatus(resumedLead, { lifecycle: lc(), nowMs: boot + 1000, leadProcess: { alive: true, startedAtMs: boot + 500 } }), 'stopped');
  assert.equal(resumedLead.endReason, 'lead_ended');

  // Both halves are SKIPPED, never fired, on an unknown input (0 / absent).
  assert.equal(S.claudeItemStatus({ id: 'c', finished: false, startedAtMs: 0, lastActivityMs: boot },
    { lifecycle: lc(), nowMs: boot + 1, leadProcess: { alive: true, startedAtMs: boot + 500 } }), 'running', 'startedAtMs 0 skips the generation half');
  assert.equal(S.claudeItemStatus({ id: 'c', finished: false, startedAtMs: boot, lastActivityMs: boot },
    { lifecycle: lc(), nowMs: boot + 1, leadProcess: {} }), 'running', 'a missing alive flag is not a stop');

  // (e): the lead started a NEW session (startup/resume) after this item existed.
  const resumedSession = lc();
  assert.equal(S.onClaudeSessionStart(resumedSession, { source: 'resume', atMs: boot + 5000 }), true);
  assert.equal(S.claudeItemStatus({ id: 'a', finished: false, startedAtMs: boot + 1000, lastActivityMs: boot + 5000 }, { lifecycle: resumedSession, nowMs: boot + 5001 }), 'stopped');
  assert.equal(S.claudeItemStatus({ id: 'a', finished: false, startedAtMs: boot + 6000, lastActivityMs: boot + 6000 }, { lifecycle: resumedSession, nowMs: boot + 6001 }), 'running');
  assert.equal(S.onClaudeSessionStart(resumedSession, { source: 'clear', atMs: boot + 9000 }), false);

  // Silence grades a non-finished row the lead still vouches for.
  const at = (delta) => S.claudeItemStatus({ id: 'a', finished: false, lastActivityMs: boot }, { lifecycle: lc(), nowMs: boot + delta });
  assert.equal(at(14 * 60 * 1000), 'running', '14 min');
  assert.equal(at(S.QUIET_MS), 'quiet', 'exactly the quiet bound');
  assert.equal(at(16 * 60 * 1000), 'quiet', '16 min');
  assert.equal(at(S.STALE_MS), 'stale', 'exactly the stale bound');
  assert.equal(at(S.STALE_MS + 1), 'stale', 'stale + 1 ms');
  assert.equal(S.claudeItemStatus({ id: 'a', finished: false, lastActivityMs: boot + 1 }, { lifecycle: lc(), nowMs: boot + S.QUIET_MS }), 'running', 'new activity revives a quiet row');
  assert.equal(S.QUIET_MS, 15 * 60 * 1000, 'QUIET_MS is 15 min');
  assert.equal(S.STALE_MS, 6 * 60 * 60 * 1000, 'STALE_MS is 6 h');
});

test('(11-30 regression): 26 finished items silent 42 h with an open lead turn are all done and none is listed', async () => {
  const nowMs = Date.parse('2026-11-30T12:00:00Z');
  const old = nowMs - 42 * S.HOUR_MS;
  const items = [];
  for (let i = 0; i < 26; i += 1) items.push({ id: `f${i}`, mtimeMs: old, meta: { agentType: 'general-purpose', finished: true } });
  const { transcriptPath } = buildClaudeTreeFixture(items);
  // The lead's turn is still OPEN and the lifecycle is EMPTY: neither may resurrect the rows.
  const lifecycle = S.createClaudeLifecycle({ bootAtMs: nowMs });
  S.onClaudeToolHook(lifecycle, { phase: 'pre', toolName: 'Agent', toolUseId: 'open-1' });
  const raw = await S.listClaudeItems({ transcriptPath, cutoffMs: 0 });
  assert.equal(raw.items.length, 26, 'all 26 sidecars are inventoried');
  const statuses = raw.items.map((item) => S.claudeItemStatus(item, { lifecycle, nowMs }));
  assert.equal(statuses.filter((value) => value === 'done').length, 26, 'every row is done');
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: 0, lifecycle },
    { db: null, nowMs, afterMs: S.HOUR_MS },
  );
  assert.deepEqual(list.items, [], 'none is listed after the 1 h rule');
  assert.equal(list.nextExpiryMs, null, 'nothing time-limited is left to arm');
});

test('the status boundaries hold through the real builder (14 min running, 16 min quiet, 6 h+1 ms stale, new activity running)', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const statusesAt = async (deltaMs) => {
    const { transcriptPath } = buildClaudeTreeFixture([{ id: 'x', mtimeMs: end, meta: { agentType: 'general-purpose' } }]);
    const list = await S.buildNativeSubagentList(
      { provider: 'claude', transcriptPath, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: end + deltaMs }) },
      { db: null, nowMs: end + deltaMs, afterMs: S.HOUR_MS },
    );
    return list.items.map((item) => item.status);
  };
  assert.deepEqual(await statusesAt(14 * 60 * 1000), ['running'], '14 min -> running, listed');
  assert.deepEqual(await statusesAt(16 * 60 * 1000), ['quiet'], '16 min -> quiet, listed');
  assert.deepEqual(await statusesAt(5 * S.HOUR_MS + 59 * 60 * 1000), ['quiet'], '5 h 59 m -> still quiet');
  assert.deepEqual(await statusesAt(S.STALE_MS + 1), [], '6 h + 1 ms -> stale, aged out of the list');

  const { transcriptPath } = buildClaudeTreeFixture([{ id: 'x', mtimeMs: end + 1, meta: { agentType: 'general-purpose' } }]);
  const revived = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: end + S.QUIET_MS }) },
    { db: null, nowMs: end + S.QUIET_MS, afterMs: S.HOUR_MS },
  );
  assert.deepEqual(revived.items.map((item) => item.status), ['running'], 'new activity -> running again');
});

test('an unfinished row with recent activity is running and listed, and arms lastActivity + QUIET_MS', async () => {
  const nowMs = Date.parse('2026-11-30T12:00:00Z');
  const items = [];
  for (let i = 0; i < 26; i += 1) items.push({ id: `r${i}`, mtimeMs: nowMs - 60 * 1000, meta: { agentType: 'general-purpose' } });
  const { transcriptPath } = buildClaudeTreeFixture(items);
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: nowMs }) },
    { db: null, nowMs, afterMs: S.HOUR_MS },
  );
  assert.equal(list.items.length, 26, 'all 26 live rows are listed');
  assert.equal(list.items.every((item) => item.status === 'running'), true);
  assert.equal(list.nextExpiryMs, (nowMs - 60 * 1000) + S.QUIET_MS, 'the armed transition is the quiet bound');
});

test('a lead whose agent process is gone stops its rows and records endReason lead_ended', async () => {
  const nowMs = Date.parse('2026-11-30T12:00:00Z');
  const { transcriptPath } = buildClaudeTreeFixture([{ id: 'z', mtimeMs: nowMs - 60 * 1000, meta: { agentType: 'general-purpose' } }]);
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: nowMs }), leadProcess: { alive: false, startedAtMs: 0 } },
    { db: null, nowMs, afterMs: S.HOUR_MS },
  );
  assert.equal(list.items.length, 1, 'the ended row is still built');
  assert.equal(list.items[0].status, 'stopped');
  assert.equal(list.items[0].endReason, 'lead_ended', 'marks the built row');
});

test('invariants: no Claude row is unknown, and every status is clearable by a cutoff or a key', () => {
  // (i) the status rule never emits `unknown`, whatever the lifecycle / lead / activity inputs are.
  const base = 1_800_000_000_000;
  const lifecycles = [
    S.createClaudeLifecycle({ bootAtMs: base }),
    S.createClaudeLifecycle({}),
    (() => { const l = S.createClaudeLifecycle({ bootAtMs: base }); S.onClaudeStop(l, { atMs: base }); return l; })(),
    (() => { const l = S.createClaudeLifecycle({ bootAtMs: base }); S.onClaudeSessionStart(l, { source: 'resume', atMs: base }); return l; })(),
  ];
  const leadProcesses = [null, {}, { alive: true, startedAtMs: 0 }, { alive: false, startedAtMs: 0 }, { alive: true, startedAtMs: base + 1 }];
  const seen = new Set();
  for (const lifecycle of lifecycles) {
    for (const leadProcess of leadProcesses) {
      for (const finished of [false, true]) {
        for (const lastActivityMs of [base, base - 30 * 60 * 1000, 0]) {
          for (const startedAtMs of [0, base - 10 * 60 * 1000]) {
            const status = S.claudeItemStatus(
              { id: 'a', shape: 'foreground', toolUseId: 'T', finished, stoppedByUser: false, startedAtMs, lastActivityMs },
              { lifecycle, nowMs: base, leadProcess },
            );
            seen.add(status);
            assert.notEqual(status, 'unknown', `no unknown for ${JSON.stringify({ finished, lastActivityMs, startedAtMs })}`);
          }
        }
      }
    }
  }
  assert.deepEqual([...seen].sort(), ['done', 'quiet', 'running', 'stale', 'stopped'], 'exactly the five durable statuses are reachable');

  // (ii) every status value is clearable: a per-row key always works; a cutoff works for all but a
  // running row (which only the key form can hide -- clearing clears any row).
  for (const status of ['running', 'quiet', 'done', 'failed', 'stopped', 'stale']) {
    const entry = { status, key: `claude:${status}`, lastActivityMs: 1000 };
    assert.equal(S._isItemListed(entry, { clearedAtMs: 0, nowMs: 1000 + S.HOUR_MS, afterMs: S.HOUR_MS, hiddenKeys: new Set([entry.key]) }), false, `${status} is clearable by a key`);
    if (status === 'running') {
      assert.equal(S._isItemListed(entry, { clearedAtMs: 9e9, nowMs: 9e9, afterMs: S.HOUR_MS }), true, 'a cutoff cannot hide a running row');
    } else {
      assert.equal(S._isItemListed(entry, { clearedAtMs: 9e9, nowMs: 9e9, afterMs: S.HOUR_MS }), false, `${status} is clearable by a cutoff`);
    }
  }
  assert.equal(S._isEndedItemStatus('running'), false);
  assert.equal(S._isEndedItemStatus('quiet'), false);
  for (const ended of ['done', 'failed', 'stopped', 'stale', 'idle', 'interrupted']) {
    assert.equal(S._isEndedItemStatus(ended), true, `${ended} is ended`);
  }
});

test('onClaudeToolHook normalises the tool name and ignores other tools or empty ids', () => {
  const lifecycle = S.createClaudeLifecycle({ bootAtMs: 1 });
  assert.equal(S.onClaudeToolHook(lifecycle, { phase: 'pre', toolName: '  TASK ', toolUseId: 'a' }), true);
  assert.equal(S.onClaudeToolHook(lifecycle, { phase: 'pre', toolName: 'agent', toolUseId: 'b' }), true);
  assert.equal(S.onClaudeToolHook(lifecycle, { phase: 'pre', toolName: 'Read', toolUseId: 'c' }), false);
  assert.equal(S.onClaudeToolHook(lifecycle, { phase: 'pre', toolName: 'Agent', toolUseId: '' }), false);
  assert.equal(S.onClaudeToolHook(lifecycle, { phase: 'other', toolName: 'Agent', toolUseId: 'd' }), false);
  assert.equal(S.onClaudeToolHook(lifecycle, { phase: 'post_failure', toolName: 'agent', toolUseId: 'a' }), true);
  assert.deepEqual([...lifecycle.openToolUseIds], ['b']);
});

// ---------------------------------------------------------------------------------------------
// codexStatusFromTail.

test('started/completed/aborted map to running/idle/interrupted', () => {
  const line = (type) => JSON.stringify({ type: 'event_msg', payload: { type } });
  assert.equal(S.codexStatusFromTail(line('task_started')), 'running');
  assert.equal(S.codexStatusFromTail(line('task_complete')), 'idle');
  assert.equal(S.codexStatusFromTail(line('turn_aborted')), 'interrupted');
});

test('no boundary gives unknown', () => {
  assert.equal(S.codexStatusFromTail(''), 'unknown');
  assert.equal(S.codexStatusFromTail(JSON.stringify({ type: 'response_item', payload: { type: 'message' } })), 'unknown');
});

test('the last boundary wins', () => {
  const text = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
  ].join('\n');
  assert.equal(S.codexStatusFromTail(text), 'idle');
  const again = [
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }),
  ].join('\n');
  assert.equal(S.codexStatusFromTail(again), 'running');
});

test('a truncated, unparseable first line is ignored', () => {
  const text = `{"type":"event_msg","payload":{"type":"tas\n${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })}`;
  assert.equal(S.codexStatusFromTail(text), 'idle');
});

// ---------------------------------------------------------------------------------------------
// queryCodexDescendants.

test('returns depth-1 and depth-2 rows and needs a root id', () => {
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'c1', parent_agent_session_id: 'R', modified_at: '2026-10-13T02:00:00.000Z' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'c2', parent_agent_session_id: 'c1', modified_at: '2026-10-13T02:10:00.000Z' });
  const rows = S.queryCodexDescendants(db, 'R');
  assert.deepEqual(rows.map((row) => [row.agent_session_id, row.depth]), [['c1', 1], ['c2', 2]]);
  assert.deepEqual(S.queryCodexDescendants(db, ''), []);
});

test('a row with a ctm_session_id, and that row children, are excluded', () => {
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'owned', parent_agent_session_id: 'R', ctm_session_id: 'CTM1' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'below', parent_agent_session_id: 'owned' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'free', parent_agent_session_id: 'R' });
  const ids = S.queryCodexDescendants(db, 'R').map((row) => row.agent_session_id);
  assert.deepEqual(ids.sort(), ['free']);
});

test('a non-subagent thread_source is excluded', () => {
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'main', parent_agent_session_id: 'R', thread_source: 'main' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'sub', parent_agent_session_id: 'R', thread_source: 'subagent' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'otherprovider', parent_agent_session_id: 'R', provider: 'claude' });
  assert.deepEqual(S.queryCodexDescendants(db, 'R').map((row) => row.agent_session_id), ['sub']);
});

test('cutoffIso keeps only rows modified at or after it', () => {
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'old', parent_agent_session_id: 'R', modified_at: '2026-10-13T01:00:00.000Z' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'new', parent_agent_session_id: 'R', modified_at: '2026-10-13T03:00:00.000Z' });
  const rows = S.queryCodexDescendants(db, 'R', { cutoffIso: '2026-10-13T02:00:00.000Z' });
  assert.deepEqual(rows.map((row) => row.agent_session_id), ['new']);
});

test('a two-row cycle terminates', () => {
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'A', parent_agent_session_id: 'B' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'B', parent_agent_session_id: 'A' });
  const rows = S.queryCodexDescendants(db, 'A');
  assert.deepEqual(rows.map((row) => [row.agent_session_id, row.depth]), [['B', 1], ['A', 2]]);
});

test('maxDepth caps the walk', () => {
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'c1', parent_agent_session_id: 'R' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'c2', parent_agent_session_id: 'c1' });
  pmkFixture.insertAgentRow(db, { agent_session_id: 'c3', parent_agent_session_id: 'c2' });
  const rows = S.queryCodexDescendants(db, 'R', { maxDepth: 2 });
  assert.deepEqual(rows.map((row) => row.agent_session_id), ['c1', 'c2']);
});

// ---------------------------------------------------------------------------------------------
// resolveCodexChildModel.

test('a turn_context behind a 1.5 MB line resolves the model', async () => {
  const dir = pmkFixture.mkFixture('ac0e-');
  const rolloutPath = path.join(dir, 'rollout-a.jsonl');
  const big = JSON.stringify({ type: 'world_state', payload: { blob: 'x'.repeat(1.5 * 1024 * 1024) } });
  pmkFixture.writeJsonl(rolloutPath, [
    { type: 'session_meta', payload: { id: 'a' } },
    JSON.parse(big),
    { type: 'turn_context', payload: { model: 'gpt-x' } },
  ]);
  assert.equal(await S.resolveCodexChildModel(rolloutPath), 'gpt-x');
  assert.equal(await S.resolveCodexChildModel(rolloutPath), 'gpt-x', 'memoized on the second call');
});

test('a rollout with no turn_context gives an empty model', async () => {
  const dir = pmkFixture.mkFixture('ac0e-none-');
  const rolloutPath = path.join(dir, 'rollout-b.jsonl');
  pmkFixture.writeJsonl(rolloutPath, [{ type: 'session_meta', payload: { id: 'b' } }]);
  assert.equal(await S.resolveCodexChildModel(rolloutPath), '');
  assert.equal(await S.resolveCodexChildModel(path.join(dir, 'missing.jsonl')), '');
});

test('readTail returns the last bytes and is empty for a missing file', async () => {
  const dir = pmkFixture.mkFixture('ac0e-tail-');
  const filePath = path.join(dir, 'rollout-c.jsonl');
  pmkFixture.writeJsonl(filePath, [{ type: 'event_msg', payload: { type: 'task_started' } }]);
  const tail = await S.readTail(filePath);
  assert.match(tail, /task_started/);
  assert.equal(await S.readTail(path.join(dir, 'nope.jsonl')), '');
  assert.equal(S.TAIL_BYTES, 64 * 1024);
  assert.equal(S.MAX_DEPTH, 8);
});

test(`${S.MAX_ITEMS} items plus truncated, newest first`, async () => {
  const { transcriptPath, now } = pmkFixture.buildManyClaudeItems(60);
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: now }) },
    { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null },
  );
  assert.equal(list.items.length, 50);
  assert.equal(list.truncated, 10);
  for (let index = 1; index < list.items.length; index += 1) {
    assert.ok(list.items[index - 1].lastActivityMs >= list.items[index].lastActivityMs, 'sorted newest first');
  }
});

test('an item ended before clearedAtMs is excluded', async () => {
  const now = Date.now();
  // The case means ENDED rows, so the sidecars carry `finished: true`.
  const { transcriptPath } = buildClaudeTreeFixture([
    { id: 'm000', mtimeMs: now, meta: { agentType: 'general-purpose', finished: true } },
    { id: 'm001', mtimeMs: now - 1000, meta: { agentType: 'general-purpose', finished: true } },
    { id: 'm002', mtimeMs: now - 2000, meta: { agentType: 'general-purpose', finished: true } },
  ]);
  const clearedAtMs = now - 1500;
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, clearedAtMs, lifecycle: S.createClaudeLifecycle({ bootAtMs: now }) },
    { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS },
  );
  assert.equal(list.items.length, 2);
  for (const item of list.items) assert.ok(item.lastActivityMs >= clearedAtMs);
});

test('a codex row with an empty model gets it from the rollout and reports it', async () => {
  const dir = pmkFixture.mkFixture('ac0f-codex-');
  const rolloutPath = path.join(dir, 'rollout-d.jsonl');
  pmkFixture.writeJsonl(rolloutPath, [
    { type: 'session_meta', payload: { id: 'd' } },
    { type: 'turn_context', payload: { model: 'gpt-x' } },
    { type: 'event_msg', payload: { type: 'task_complete' } },
  ]);
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'child-d', parent_agent_session_id: 'R', jsonl_path: rolloutPath, modified_at: '2026-10-13T02:16:07.177Z' });
  const now = Date.parse('2026-10-13T02:20:00.000Z');
  const list = await S.buildNativeSubagentList(
    { provider: 'codex', sessionToken: 'R', leadRunning: true, clearedAtMs: 0, lifecycle: null },
    { db, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null },
  );
  assert.equal(list.items.length, 1);
  assert.equal(list.items[0].model, 'gpt-x');
  assert.equal(list.items[0].status, 'idle');
  assert.equal(list.items[0].key, 'codex:child-d');
  assert.equal(list.items[0].label, 'child-d');
  assert.deepEqual(list.resolvedModels, [{ agentSessionId: 'child-d', model: 'gpt-x' }]);
});

test('deps.codexRows is used instead of the db query', async () => {
  const dir = pmkFixture.mkFixture('ac0f-rows-');
  const rolloutPath = path.join(dir, 'rollout-e.jsonl');
  pmkFixture.writeJsonl(rolloutPath, [{ type: 'event_msg', payload: { type: 'task_started' } }]);
  const rows = [
    { agent_session_id: 'e1', parent_agent_session_id: 'R', agent_nickname: 'Nick', agent_role: 'explore', model: 'gpt-y', jsonl_path: rolloutPath, modified_at: '2026-10-13T02:00:00.000Z', depth: 1 },
    { agent_session_id: 'e2', parent_agent_session_id: 'e1', model: '', jsonl_path: rolloutPath, modified_at: '2026-10-13T01:00:00.000Z', depth: 2 },
  ];
  const now = Date.parse('2026-10-13T03:00:00.000Z');
  const list = await S.buildNativeSubagentList(
    { provider: 'codex', sessionToken: 'R', leadRunning: true, clearedAtMs: 0, lifecycle: null },
    { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null, codexRows: rows },
  );
  assert.deepEqual(list.items.map((item) => item.id), ['e1', 'e2'], 'sorted by modified_at desc');
  const e1 = list.items[0];
  assert.equal(e1.label, 'Nick');
  assert.equal(e1.kind, 'explore');
  assert.equal(e1.model, 'gpt-y');
  assert.equal(e1.status, 'running');
  assert.equal(e1.parentId, null);
  assert.equal(list.items[1].parentId, 'e1');
  assert.equal(list.items[1].label, 'e2', 'falls back to the first 8 chars of the id');
  assert.equal(list.items[1].status, 'running');
});

test('a missing sessionToken or transcriptPath gives an empty list', async () => {
  const now = Date.now();
  const deps = { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null };
  assert.deepEqual((await S.buildNativeSubagentList({ provider: 'claude', transcriptPath: '', lifecycle: null }, deps)).items, []);
  assert.deepEqual((await S.buildNativeSubagentList({ provider: 'codex', sessionToken: '' }, deps)).items, []);
  assert.deepEqual((await S.buildNativeSubagentList({ provider: 'other' }, deps)).items, []);
});

test('claudeItemStatus is reachable end-to-end through buildNativeSubagentList', async () => {
  const { transcriptPath } = pmkFixture.buildClaudeTranscriptFixture();
  const lifecycle = S.createClaudeLifecycle({ bootAtMs: Date.now() });
  S.onClaudeToolHook(lifecycle, { phase: 'pre', toolName: 'Agent', toolUseId: 'toolu_B' });
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: true, clearedAtMs: 0, lifecycle },
    { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null },
  );
  const byId = new Map(list.items.map((item) => [item.id, item]));
  assert.equal(byId.get('bbb').status, 'running', 'foreground open tool_use');
  assert.equal(byId.get('aaa').status, 'running', 'background, no declared set, lead running (rule d4)');
});

test('an unchanged file is not re-read on the next build', async () => {
  S._resetMemosForTests();
  const root = pmkFixture.mkFixture('ac0i-');
  const subagentsDir = path.join(root, 'S', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  const transcriptPath = path.join(root, 'S.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [{ type: 'user', message: { role: 'user', content: 'lead' } }]);
  const now = Date.now();
  pmkFixture.makeClaudeItemPair(subagentsDir, 'agent-i1', { agentType: 'general-purpose' }, [pmkFixture.assistantLine('claude-sonnet-4')], now - 2000);
  pmkFixture.makeClaudeItemPair(subagentsDir, 'agent-i2', { agentType: 'Explore' }, [pmkFixture.assistantLine('claude-haiku-1')], now - 1000);
  const lead = { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: now }) };
  const deps = { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null };
  const first = await S.buildNativeSubagentList(lead, deps);
  assert.equal(first.items.length, 2);
  const spy = pmkFixture.spyReadTranscriptTail();
  try {
    const second = await S.buildNativeSubagentList(lead, deps);
    assert.equal(second.items.length, 2);
    assert.equal(spy.count, 0, 'the second build never reads a tail');
    assert.deepEqual(second.items.map((item) => item.model), first.items.map((item) => item.model));
  } finally {
    spy.restore();
  }
});

test('a grown rollout is re-read and its status follows', async () => {
  S._resetMemosForTests();
  const dir = pmkFixture.mkFixture('ac0j-');
  const rolloutPath = path.join(dir, 'rollout.jsonl');
  pmkFixture.writeJsonl(rolloutPath, [
    { type: 'session_meta', payload: { id: 'j' } },
    { type: 'event_msg', payload: { type: 'task_started' } },
  ]);
  const rows = [{
    agent_session_id: 'child-j', parent_agent_session_id: 'R', model: 'gpt-x',
    jsonl_path: rolloutPath, modified_at: new Date().toISOString(), depth: 1,
  }];
  const lead = { provider: 'codex', sessionToken: 'R', leadRunning: true, clearedAtMs: 0, lifecycle: null };
  const deps = { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null, codexRows: rows };
  const first = await S.buildNativeSubagentList(lead, deps);
  assert.equal(first.items.length, 1);
  assert.equal(first.items[0].status, 'running');
  fs.appendFileSync(rolloutPath, `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })}\n`);
  const second = await S.buildNativeSubagentList(lead, deps);
  assert.equal(second.items[0].status, 'idle', 'a grown rollout invalidates the memo and is re-read');
});

test('the memo cap evicts the oldest entry', async () => {
  S._resetMemosForTests();
  const dir = pmkFixture.mkFixture('ac0k-');
  const modifiedAt = new Date().toISOString();
  const rows = [];
  const line = `${JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } })}\n`;
  for (let index = 0; index < 2001; index += 1) {
    const rolloutPath = path.join(dir, `rollout-${index}.jsonl`);
    fs.writeFileSync(rolloutPath, line);
    rows.push({
      agent_session_id: `k${index}`, parent_agent_session_id: 'R', model: 'gpt-x',
      jsonl_path: rolloutPath, modified_at: modifiedAt, depth: 1,
    });
  }
  const lead = { provider: 'codex', sessionToken: 'R', leadRunning: true, clearedAtMs: 0, lifecycle: null };
  // MAX_ITEMS is 50, so one build only touches 50 rows; walk 50-row slices to fill (and overfill)
  // the 2000-entry cap.
  for (let start = 0; start < rows.length; start += 50) {
    const deps = { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null, codexRows: rows.slice(start, start + 50) };
    await S.buildNativeSubagentList(lead, deps);
  }
  assert.equal(S._memoSizesForTests().tail, 2000);
  const spy = pmkFixture.spyReadTranscriptTail();
  try {
    const deps = { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null, codexRows: [rows[0]] };
    await S.buildNativeSubagentList(lead, deps);
    assert.equal(spy.count, 1, 'the first path was evicted, so its tail is read again');
  } finally {
    spy.restore();
  }
});


// ---------------------------------------------------------------------------------------------
// Private source authority. buildNativeSubagentList returns `sources` keyed by item.key
// for the KEPT items only; no public item ever carries a transcript path.

test('sources map the kept items to their transcript paths, and public items stay path-free', async () => {
  const { transcriptPath } = pmkFixture.buildClaudeTranscriptFixture();
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: Date.now() }) },
    { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null },
  );
  assert.ok(list.sources && typeof list.sources === 'object', 'build returns a private sources map');
  const keys = Object.keys(list.sources).sort();
  assert.deepEqual(keys, list.items.map((item) => item.key).sort(), 'exactly the kept items are keyed');
  for (const item of list.items) {
    assert.equal(typeof list.sources[item.key], 'string');
    assert.ok(list.sources[item.key].endsWith(`${item.id}.jsonl`), `source for ${item.key} names the child transcript`);
    assert.equal(JSON.stringify(item).includes('transcriptPath'), false, `public item ${item.key} carries no path`);
    assert.equal(JSON.stringify(item).includes(list.sources[item.key]), false, `public item ${item.key} never contains its source path`);
  }
});

test('a workflow child is keyed in sources too (resolver inventory, not cwd guessing)', async () => {
  const { transcriptPath } = pmkFixture.buildClaudeTranscriptFixture();
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: Date.now() }) },
    { db: null, nowMs: Date.now(), retainMs: 4 * S.HOUR_MS, declared: null },
  );
  const wf = list.items.find((item) => item.id === 'wf1');
  assert.ok(wf, 'the workflow subagent is listed');
  assert.equal(list.sources[wf.key], path.join(path.dirname(transcriptPath), 'S', 'subagents', 'workflows', 'wf_1', 'agent-wf1.jsonl'));
});

test('a codex row keys sources by its rollout path and exposes nothing publicly', async () => {
  const dir = pmkFixture.mkFixture('ac0s5-codex-');
  const rolloutPath = path.join(dir, 'rollout-s5.jsonl');
  pmkFixture.writeJsonl(rolloutPath, [{ type: 'session_meta', payload: { id: 's5' } }]);
  const db = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(db, { agent_session_id: 'child-s5', parent_agent_session_id: 'R', jsonl_path: rolloutPath });
  const now = Date.parse('2026-10-13T02:20:00.000Z');
  const list = await S.buildNativeSubagentList(
    { provider: 'codex', sessionToken: 'R', leadRunning: true, clearedAtMs: 0, lifecycle: null },
    { db, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null },
  );
  assert.equal(list.items.length, 1);
  assert.deepEqual(Object.keys(list.sources), ['codex:child-s5']);
  assert.equal(list.sources['codex:child-s5'], rolloutPath);
  assert.equal(JSON.stringify(list.items[0]).includes(rolloutPath), false);
});

test('only the kept (capped) items are keyed, and an empty provider gives an empty map', async () => {
  const { transcriptPath, now } = pmkFixture.buildManyClaudeItems(60);
  const list = await S.buildNativeSubagentList(
    { provider: 'claude', transcriptPath, leadRunning: false, clearedAtMs: 0, lifecycle: S.createClaudeLifecycle({ bootAtMs: now }) },
    { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null },
  );
  assert.equal(list.items.length, 50);
  assert.equal(Object.keys(list.sources).length, 50, 'the 10 dropped rows are NOT keyed');
  const deps = { db: null, nowMs: now, retainMs: 4 * S.HOUR_MS, declared: null };
  const empty = await S.buildNativeSubagentList({ provider: 'claude', transcriptPath: '', lifecycle: null }, deps);
  assert.deepEqual(empty.sources, {});
  assert.deepEqual((await S.buildNativeSubagentList({ provider: 'other' }, deps)).sources, {});
});

// Claude semantic rows — user + assistant text with reasoning/tool-call/tool-result blocks —
// parse through the existing parser; a malformed line is COUNTED, never republished as raw text.
test('reader parses Claude user/assistant/reasoning/tool rows and counts the malformed line', async () => {
  const dir = pmkFixture.mkFixture('np-claude-');
  const transcriptPath = path.join(dir, 'agent-aaa.jsonl');
  const lines = [
    { type: 'user', message: { role: 'user', content: 'please review this' }, uuid: 'u1', timestamp: '2026-10-13T02:00:00.000Z' },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-sonnet-4',
        content: [
          { type: 'thinking', thinking: 'consider the failure mode' },
          { type: 'text', text: 'Here is my analysis.' },
          { type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: '/etc/hosts' } },
        ],
      },
      uuid: 'a1',
      timestamp: '2026-10-13T02:00:01.000Z',
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'RESULT-MARKER' }] }, uuid: 'r1', timestamp: '2026-10-13T02:00:02.000Z' },
  ];
  fs.writeFileSync(transcriptPath, `${lines.map((l) => JSON.stringify(l)).join('\n')}\nnot-json-MALFORMED-marker\n`);
  const target = pmkFixture.claudeTarget({ transcriptPath });

  const page = await pmkFixture.loadPageModule().readNativeSubagentReviewPage(target, { cursor: '', cursorSecret: pmkFixture.pageSecret('c1') });
  assert.equal(page.version, 1);
  assert.equal(page.readOnly, true);
  assert.equal(page.state, 'ready');
  assert.equal(page.child.provider, 'claude');
  assert.equal(page.child.id, 'agent-aaa');
  assert.equal(page.child.key, 'claude:agent-aaa');
  assert.equal(JSON.stringify(page.child).includes(transcriptPath), false, 'the child DTO never carries a path');
  const wire = JSON.stringify(page);
  assert.ok(wire.includes('please review this'), 'the user prompt text is present');
  assert.ok(wire.includes('Here is my analysis.'), 'the assistant text is present');
  assert.ok(wire.includes('RESULT-MARKER'), 'the tool result text is present');
  // The malformed line is COUNTED, never republished as raw bytes and never silently dropped.
  assert.equal(wire.includes('not-json-MALFORMED-marker'), false, 'the malformed record is never published');
  assert.equal(page.coverage.malformedRecords, 1, 'the malformed record is counted');
  assert.equal(page.coverage.skippedRecords, 0, 'a malformed record is not also a skipped record');
  assert.ok(wire.includes('/etc/hosts') || wire.includes('toolu_1'), 'the tool call is represented');
  for (const message of page.messages) {
    assert.equal(typeof message.id, 'string');
    assert.ok(message.id.length > 0, 'every message has a stable id');
    assert.ok(['user', 'assistant', 'system', 'tool'].includes(message.role), `role ${message.role} is a known role`);
  }
  assert.ok(page.range && Number.isFinite(page.range.startByte) && Number.isFinite(page.range.endByte));
  assert.equal(page.range.endByte, page.range.snapshotBytes, 'the page consumed every byte of the snapshot');
});

test('an empty transcript is an exact empty result, and a missing source is source_missing', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-empty-');
  const emptyPath = path.join(dir, 'agent-empty.jsonl');
  fs.writeFileSync(emptyPath, '');
  const empty = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-empty', transcriptPath: emptyPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('c2') });
  assert.equal(empty.state, 'empty');
  assert.deepEqual(empty.messages, []);
  assert.equal(empty.nextCursor, null);

  const missing = await readNativeSubagentReviewPage(pmkFixture.claudeTarget({ id: 'agent-missing', transcriptPath: path.join(dir, 'nope.jsonl') }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('c3') });
  assert.equal(missing.state, 'source_missing');
  assert.equal(JSON.stringify(missing).includes('nope.jsonl'), false, 'the missing path is not echoed');
});

// ---------------------------------------------------------------------------------------------
// The reader skips
// and COUNTS every non-conversation record instead of publishing raw provider bytes, and it carries
// the two conversation fields (top-level provenance, kind:'context_note') the log renderer needs.

// A Claude fixture that is mostly bookkeeping. Only the 4 conversation rows are published; each
// bookkeeping record is counted once and not one of its bytes reaches the wire.
test('bookkeeping records are skipped and counted, conversation rows are published', async () => {
  const dir = pmkFixture.mkFixture('np-bookkeep-');
  const transcriptPath = path.join(dir, 'agent-bookkeep.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [
    { type: 'api-request', requestId: 'req_1', body: { model: 'claude-sonnet-4', marker: 'API-REQUEST-BODY-MARKER' }, uuid: 'b1' },
    { type: 'user', message: { role: 'user', content: 'CONVO-USER-1' }, uuid: 'u1' },
    { type: 'attachment', attachment: { type: 'file', path: 'ATTACHMENT-MARKER' }, uuid: 'b2' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'CONVO-ASSISTANT-1' }] }, uuid: 'a1' },
    { type: 'agent-setting', setting: 'model', value: 'AGENT-SETTING-MARKER', uuid: 'b3' },
    { type: 'last-prompt', prompt: 'LAST-PROMPT-MARKER', uuid: 'b4' },
    { type: 'user', message: { role: 'user', content: 'CONVO-USER-2' }, uuid: 'u2' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'CONVO-ASSISTANT-2' }] }, uuid: 'a2' },
  ]);
  const { pages } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-bookkeep', transcriptPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('bookkeep') });

  assert.deepEqual(pages.flatMap((page) => page.messages.map((m) => m.text)),
    ['CONVO-USER-1', 'CONVO-ASSISTANT-1', 'CONVO-USER-2', 'CONVO-ASSISTANT-2'],
    'exactly the 4 conversation rows are published, in file order');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 4, malformedRecords: 0 },
    'the 4 bookkeeping records (api-request, attachment, agent-setting, last-prompt) are counted, not shown');
  const wire = JSON.stringify(pages);
  for (const marker of ['API-REQUEST-BODY-MARKER', 'ATTACHMENT-MARKER', 'AGENT-SETTING-MARKER', 'LAST-PROMPT-MARKER']) {
    assert.equal(wire.includes(marker), false, `not one byte of ${marker} reaches the wire`);
  }
  const lastPage = pages[pages.length - 1];
  assert.equal(lastPage.range.endByte, lastPage.range.snapshotBytes, 'the walk consumed every byte of the snapshot');
  assert.equal(lastPage.coverage.atSnapshotEnd, true);
  assert.equal(lastPage.coverage.partialTail, false, 'the snapshot ends at a record boundary');
});

// An oversized record between two messages. The reader never decodes it, so its bytes cannot be
// published; it is counted exactly ONCE, on the page whose byte range contains its terminating newline.
test('an oversized world_state record is skipped across pages and counted exactly once', async () => {
  const dir = pmkFixture.mkFixture('np-worldstate-');
  const transcriptPath = path.join(dir, 'rollout-worldstate.jsonl');
  const filler = 'W'.repeat(300 * 1024);
  const worldState = JSON.stringify({ type: 'world_state', payload: { blob: filler } });
  assert.ok(Buffer.byteLength(worldState, 'utf8') > 128 * 1024, 'the record is larger than one body window');
  // Real Codex rollout lines: response_item rows around one 300 KB world_state.
  fs.writeFileSync(transcriptPath, `${[
    JSON.stringify({ timestamp: '2026-10-18T01:00:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'BEFORE-OVERSIZE' }] } }),
    worldState,
    JSON.stringify({ timestamp: '2026-10-18T01:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'AFTER-OVERSIZE' }] } }),
  ].join('\n')}\n`);
  // Served through the WORKER route (the exited-worker production path).
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-worldstate', 'codex', 'exited');
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-worldstate-thread', ctm_session_id: 'w-worldstate', provider: 'codex', jsonl_path: transcriptPath });

  const { pages, text } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.workerTargetFor(db, 'w-worldstate'),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('worldstate'), db });
  assert.ok(pages.length > 1, 'the oversized record forces paging across it');
  assert.equal(text.includes('BEFORE-OVERSIZE'), true, 'the message before the oversized record arrives');
  assert.equal(text.includes('AFTER-OVERSIZE'), true, 'the message after the oversized record arrives');
  assert.equal(text.includes('WWWW'), false, 'no byte of the oversized record is published as message text');
  assert.equal(JSON.stringify(pages).includes(filler.slice(0, 200)), false, 'no fragment of the oversized record reaches the wire');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 },
    'the whole oversized record is counted exactly once');
});

// A record that is not JSON is MALFORMED, and a pinned snapshot that ends mid-line reports
// partialTail — neither publishes a message, and neither is ever republished as raw bytes.
test('a non-JSON record is malformed and an unsealed tail is partialTail, both unpublished', async () => {
  const dir = pmkFixture.mkFixture('np-ac0d-');
  const notJsonPath = path.join(dir, 'agent-notjson.jsonl');
  fs.writeFileSync(notJsonPath, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'AC0D-KEPT' }, uuid: 'u1' })}\nNOT-JSON-MARKER {{{\n`);
  const { pages, text } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-notjson', transcriptPath: notJsonPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('ac0d') });
  assert.equal(text, 'AC0D-KEPT', 'only the well-formed record is published');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 0, malformedRecords: 1 },
    'the non-JSON line is counted as malformed, not as a skipped record');
  assert.equal(JSON.stringify(pages).includes('NOT-JSON-MARKER'), false, 'the malformed bytes are never published');

  // A pinned snapshot with NO trailing newline: the record is unsealed, so nothing is published for it.
  const unsealedPath = path.join(dir, 'agent-unsealed.jsonl');
  const sealed = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'AC0D-SEALED' }, uuid: 'u2' })}\n`;
  const unsealed = JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'UNSEALED-TAIL-MARKER' }] }, uuid: 'a2' });
  fs.writeFileSync(unsealedPath, Buffer.from(`${sealed}${unsealed}`, 'utf8'));
  const tailPage = await pmkFixture.loadPageModule().readNativeSubagentReviewPage(
    pmkFixture.claudeTarget({ id: 'agent-unsealed', transcriptPath: unsealedPath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('unsealed') },
  );
  assert.equal(tailPage.coverage.partialTail, true, 'the pinned snapshot ends mid-line');
  assert.equal(tailPage.coverage.skippedRecords, 0, 'an unsealed tail is not a skipped record');
  assert.equal(tailPage.coverage.malformedRecords, 0, 'an unsealed tail is not a malformed record');
  assert.equal(JSON.stringify(tailPage).includes('UNSEALED-TAIL-MARKER'), false, 'the unsealed tail is never published');
  assert.deepEqual(tailPage.messages.map((m) => m.text), ['AC0D-SEALED'], 'only the sealed record is published');
});

// top-level provenance + the context-note rule. A Codex harness preamble is a context
// note; a routed worker's brief (provenance 'subagent') and a human prompt stay PROMPT rows.
test('provenance reaches the wire and only non-human, non-subagent user rows are context notes', async () => {
  const dir = pmkFixture.mkFixture('np-prov-');
  const transcriptPath = path.join(dir, 'rollout-prov.jsonl');
  pmkFixture.writeJsonl(transcriptPath, [
    { timestamp: '2026-10-18T01:00:00.000Z', type: 'session_meta', payload: { id: 'child-prov', originator: 'codex_exec', source: 'exec' } },
    { timestamp: '2026-10-18T01:00:01.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /tmp/x\n\nHARNESS-BODY' }] } },
    { timestamp: '2026-10-18T01:00:02.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'HUMAN-PROMPT' }] } },
    { timestamp: '2026-10-18T01:00:03.000Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PROV-ANSWER' }] } },
  ]);
  const db = pmkFixture.makeWorkerDb();
  pmkFixture.insertWorkerRow(db, 'w-prov', 'codex', 'exited');
  pmkFixture.insertAgentRow(db, { agent_session_id: 'w-prov-thread', ctm_session_id: 'w-prov', provider: 'codex', jsonl_path: transcriptPath });
  const { pages } = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.workerTargetFor(db, 'w-prov'),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('prov'), db });
  const rows = pages.flatMap((page) => page.messages);

  const harness = rows.find((m) => m.text.includes('HARNESS-BODY'));
  assert.ok(harness, 'the harness preamble row is published');
  assert.equal(harness.provenance, 'harness_context', 'the Codex harness preamble carries provenance harness_context');
  assert.equal(harness.kind, 'context_note', 'a harness_context user row is a context note, not a prompt turn');

  const human = rows.find((m) => m.text === 'HUMAN-PROMPT');
  assert.ok(human, 'the human prompt row is published');
  assert.equal(human.provenance, 'human', 'a plain user message is provenance human');
  assert.equal('kind' in human, false, 'a human user row has no kind');

  const answer = rows.find((m) => m.text === 'PROV-ANSWER');
  assert.equal('kind' in answer, false, 'an assistant row never gets a kind');
  assert.equal('provenance' in answer, false, 'an assistant row carries no provenance here');

  // A Claude routed-worker row: provenance 'subagent' (the reader asserts the subagent info itself), so
  // the worker's own brief stays a PROMPT row (a subagent is not a context note).
  const claudePath = path.join(dir, 'agent-prov.jsonl');
  pmkFixture.writeJsonl(claudePath, [
    { type: 'user', message: { role: 'user', content: 'ROUTED-WORKER-BRIEF' }, uuid: 'u1' },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'SUBAGENT-ANSWER' }] }, uuid: 'a1' },
  ]);
  const claudePages = await pmkFixture.readPagesExpectingNoRaw(pmkFixture.claudeTarget({ id: 'agent-prov', transcriptPath: claudePath }),
    { cursor: '', cursorSecret: pmkFixture.pageSecret('prov2') });
  const brief = claudePages.pages.flatMap((page) => page.messages).find((m) => m.text === 'ROUTED-WORKER-BRIEF');
  assert.ok(brief, 'the subagent prompt row is published');
  assert.equal(brief.provenance, 'subagent', 'a Claude subagent row carries provenance subagent');
  assert.equal('kind' in brief, false, 'a subagent user row is a prompt turn, never a context note');
});

// A cursor minted INSIDE a skipped record (raw:true = skip mode) resumes there and
// completes the skip without republishing a byte of it; a forged emission index is still refused.
test('a mid-skip cursor resumes and completes the skip, a forged emission index is refused', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const dir = pmkFixture.mkFixture('np-midskip-');
  const transcriptPath = path.join(dir, 'agent-midskip.jsonl');
  const filler = 'S'.repeat(300 * 1024);
  const skipped = JSON.stringify({ type: 'api-request-blob', body: { marker: 'MID-SKIP-BODY-MARKER', filler } });
  const kept = JSON.stringify({ type: 'user', message: { role: 'user', content: 'AFTER-MID-SKIP' }, uuid: 'u1' });
  fs.writeFileSync(transcriptPath, `${skipped}\n${kept}\n`);

  const target = pmkFixture.claudeTarget({ id: 'agent-midskip', transcriptPath });
  const secret = pmkFixture.pageSecret('midskip');
  const keptStart = Buffer.byteLength(`${skipped}\n`, 'utf8');
  const insideSkip = 4096; // 4 KiB into the skipped record: mid-record, 0x0a-free bytes
  const cursor = pmkFixture.mintPageCursor({ target, secret, off: insideSkip, em: 0, raw: true });

  // Walk from the mid-skip cursor to the end. The first page publishes NOTHING (a legal page: zero
  // messages with a non-null nextCursor) and stays in skip mode; the record is counted exactly once,
  // on the page whose byte range contains its terminating newline.
  const { pages, text } = await pmkFixture.readPagesExpectingNoRaw(target, { cursor, cursorSecret: secret });
  assert.equal(pages[0].range.startByte, insideSkip, 'the walk resumed exactly at the cursor offset');
  assert.deepEqual(pages[0].messages, [], 'a page that only consumed skipped bytes publishes no message');
  assert.ok(pages[0].nextCursor, 'and it continues in skip mode');
  assert.equal(text, 'AFTER-MID-SKIP', 'the record after the skipped one is parsed normally');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 },
    'the skipped record is counted exactly once across the resumed walk');
  const lastPage = pages[pages.length - 1];
  assert.equal(lastPage.coverage.atSnapshotEnd, true, 'the walk reached the snapshot end');
  assert.equal(JSON.stringify(pages).includes('MID-SKIP-BODY-MARKER'), false, 'no byte of the skipped record is published');

  // A forged (but correctly signed) emission index inside a record that emits ONE message is refused:
  // a resume index is only ever produced mid-record for a record with more emissions than the index.
  const forged = pmkFixture.mintPageCursor({ target, secret, off: keptStart, em: 7, raw: false });
  await assert.rejects(readNativeSubagentReviewPage(target, { cursor: forged, cursorSecret: secret }),
    (err) => { pmkFixture.assertTypedError(err, ['cursor_expired']); return true; });
});

test('Codex reader follows the exact depth-2 ancestry to providerRoot and parses its rollout', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const { db, transcriptPath } = pmkFixture.codexChainFixture();
  const page = await readNativeSubagentReviewPage(pmkFixture.codexTarget({ transcriptPath }), { cursor: '', cursorSecret: pmkFixture.pageSecret('x1'), db });
  assert.equal(page.state, 'ready');
  assert.equal(page.child.provider, 'codex');
  assert.equal(page.child.id, 'child-c');
  assert.equal(JSON.stringify(page.child).includes(transcriptPath), false, 'no child path in the DTO');
  const wire = JSON.stringify(page);
  assert.ok(wire.includes('codex child prompt') || wire.includes('codex child answer'), 'rollout semantics are parsed');
});

test('a wrong parent chain, a cycle, and a repointed path are all refused before any open', async () => {
  const { readNativeSubagentReviewPage } = pmkFixture.loadPageModule();
  const { db, transcriptPath } = pmkFixture.codexChainFixture();
  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);

  // Wrong parent: the selected row's chain never reaches the target providerRoot.
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.codexTarget({ transcriptPath, providerRoot: 'NOT-THE-ROOT' }),
      { cursor: '', cursorSecret: pmkFixture.pageSecret('x2'), db, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found', 'review_unavailable']); return true; },
  );

  // Cycle: child -> P -> child, so the walk must stop via its cycle set.
  const cyc = pmkFixture.makeCodexDb();
  pmkFixture.insertAgentRow(cyc, { agent_session_id: 'A', parent_agent_session_id: 'B', provider: 'codex', jsonl_path: path.join(path.dirname(transcriptPath), 'a.jsonl') });
  pmkFixture.insertAgentRow(cyc, { agent_session_id: 'B', parent_agent_session_id: 'A', provider: 'codex', jsonl_path: path.join(path.dirname(transcriptPath), 'b.jsonl') });
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.codexTarget({ id: 'A', transcriptPath: path.join(path.dirname(transcriptPath), 'a.jsonl'), providerRoot: 'R' }),
      { cursor: '', cursorSecret: pmkFixture.pageSecret('x3'), db: cyc, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found', 'review_unavailable']); return true; },
  );

  // Repointed path: the row's jsonl_path no longer equals target.transcriptPath.
  await assert.rejects(
    readNativeSubagentReviewPage(pmkFixture.codexTarget({ transcriptPath: path.join(path.dirname(transcriptPath), 'somewhere-else.jsonl') }),
      { cursor: '', cursorSecret: pmkFixture.pageSecret('x4'), db, fileOps: fileOps.ops }),
    (err) => { pmkFixture.assertTypedError(err, ['child_not_found', 'review_unavailable']); return true; },
  );

  assert.equal(fileOps.calls.open, 0, 'no source is ever opened for a refused ownership check');
  assert.equal(fileOps.calls.read, 0, 'no bytes are read for a refused ownership check');
});

// A >=2 MiB single JSONL record is SKIPPED across bounded pages (UTF-8 safe), counted once, and
// the following semantic record is still parsed. Message ids stay unique across pages.
test('a >=2 MiB Unicode record is skipped across pages and the next record still parses', async () => {
  const dir = pmkFixture.mkFixture('np-large-');
  const transcriptPath = path.join(dir, 'agent-large.jsonl');
  const filler = '漢'.repeat(800 * 1024); // 2,457,600 bytes of 3-byte codepoints, split mid-line below
  const largeText = `HEAD-SENTINEL-${filler}-TAIL-SENTINEL`;
  const largeRecord = JSON.stringify({ type: 'user', message: { role: 'user', content: largeText } });
  assert.ok(Buffer.byteLength(largeRecord, 'utf8') >= 2 * 1024 * 1024, 'fixture record is at least 2 MiB');
  const followRecord = JSON.stringify({ type: 'user', message: { role: 'user', content: 'FOLLOW-RECORD-MARKER' } });
  fs.writeFileSync(transcriptPath, `${largeRecord}\n${followRecord}\n`);
  const target = pmkFixture.claudeTarget({ id: 'agent-large', transcriptPath });

  const fileOps = pmkFixture.instrumentFileOps(S.transcriptSource.fileOps);
  const perPageReads = [];
  let lastSnapshot = fileOps.snapshot();
  const { pages, text } = await pmkFixture.readPagesExpectingNoRaw(target, {
    cursor: '', cursorSecret: pmkFixture.pageSecret('l1'), fileOps: fileOps.ops,
    onPage: () => { const now = fileOps.snapshot(); perPageReads.push(now.bytes - lastSnapshot.bytes); lastSnapshot = now; },
  });
  assert.ok(pages.length > 1, 'the oversized record spans more than one page');
  for (const total of perPageReads) {
    assert.ok(total <= 128 * 1024 + 1024, `EACH page requests at most 128 KiB + 1024 fence bytes (saw ${total})`);
  }
  const seen = new Set();
  for (const page of pages) {
    // The published wire is UTF-8: measure bytes, not UTF-16 code units, and include the cursor token.
    const wireBytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
    assert.ok(wireBytes <= 768 * 1024, `each wire page is under the 768 KiB cap (saw ${wireBytes})`);
    assert.ok((page.messages || []).length <= 100, 'each page carries at most 100 items');
    assert.equal(JSON.stringify(page).includes('\uFFFD'), false, 'no replacement character at a page seam');
    for (const message of page.messages || []) {
      assert.equal(seen.has(message.id), false, `message id ${message.id} is unique across pages`);
      seen.add(message.id);
    }
  }
  // The oversized record is never published, and it is counted EXACTLY once (on the page whose
  // byte range contains its terminating newline), while the record after it still arrives.
  assert.equal(JSON.stringify(pages).includes('HEAD-SENTINEL'), false, 'the oversized record is not published');
  assert.equal(JSON.stringify(pages).includes('TAIL-SENTINEL'), false, 'no fragment of the oversized record is published');
  assert.deepEqual(pmkFixture.coverageTotals(pages), { skippedRecords: 1, malformedRecords: 0 },
    'the whole 2 MiB record is one counted skip');
  assert.ok(text.includes('FOLLOW-RECORD-MARKER'), 'the following semantic record is parsed');
  assert.equal(text.includes('\uFFFD'), false, 'the reconstructed text has no replacement characters');
  const lastPage = pages[pages.length - 1];
  assert.equal(lastPage.range.endByte, lastPage.range.snapshotBytes, 'the walk consumed every byte of the snapshot');
});

// ONE record whose assistant content array carries MORE than 100 text blocks. The existing
// parser emits one message per block, so this exercises the reader's emissionIndex (mid-record
// resume) rather than 150 trivially-separate records.
test('>100 emissions from a single record are all retained across pages, with unique ids', async () => {
  const dir = pmkFixture.mkFixture('np-many-');
  const transcriptPath = path.join(dir, 'agent-many.jsonl');
  const total = 150;
  // Reasoning (thinking) blocks each emit their own row; text blocks would join into ONE assistant row.
  const blocks = [];
  for (let i = 0; i < total; i += 1) blocks.push({ type: 'thinking', thinking: `block-${i}` });
  const single = {
    type: 'assistant',
    message: { role: 'assistant', model: 'claude-sonnet-4', content: blocks },
    uuid: 'a-many',
    timestamp: '2026-10-13T02:00:00.000Z',
  };
  fs.writeFileSync(transcriptPath, `${JSON.stringify(single)}\n`);
  const { pages, text } = await pmkFixture.readAllPages(pmkFixture.claudeTarget({ id: 'agent-many', transcriptPath }), { cursor: '', cursorSecret: pmkFixture.pageSecret('m1') });
  const ids = new Set();
  for (const page of pages) for (const message of page.messages || []) ids.add(message.id);
  assert.ok(ids.size >= total, `all ${total} emitted messages from ONE record are retained (got ${ids.size})`);
  assert.equal(text.includes('block-149'), true, 'the last emitted block is present');
  assert.ok(pages.length > 1, 'one record emitting >100 items still paginates');
});