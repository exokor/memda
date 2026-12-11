'use strict';

// Acceptance tests for the native-subagent sidebar rows. Every dependency is an injected fake --
// no server, no real DB, no real fs -- so this
// file stays unit-tiered and deterministic. `minIntervalMs: 0` + a driver that ticks the mocked
// 0 ms debounce keeps the coalescing tests fast without waiting on a wall clock.

const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const { createNativeSubagentRuntime } = require('../lib/native-subagent-runtime');
const { buildNativeSubagentList, createClaudeLifecycle, QUIET_MS, STALE_MS } = require('../lib/native-subagent-tree');
// The real-fixture cases below wait on REAL fs I/O; their wait is bounded by THIS file's
// own hang guard (tools/wait-for.js) rather than a fixed turn count -- see settleIoUntil.
const { hangGuardMsFor } = require('../../../tools/wait-for');

// Clock/load independence: the runtime's coalesced rebuild starts on a 0 ms debounce
// timer. Mock setTimeout once for the file so settle() drives that timer with tick(0) -- a test
// never waits on the wall clock for the coalescing to happen.
mock.timers.enable({ apis: ['setTimeout'] });

const HOUR_MS = 60 * 60 * 1000;

// A fresh mkdtempSync(os.tmpdir()) root, so the real-fixture tests write only to the temp dir.
function mkRuntimeFixtureDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nsrt-'));
}

// A fake clear store over a Map, mirroring lib/status-background-store.js's async read/write shape.
function makeClearStore(initial = new Map()) {
  const data = new Map(initial);
  return {
    data,
    read: async (id) => (data.has(id) ? data.get(id) : null),
    write: async (id, record) => {
      data.set(id, record);
      return { ok: true };
    },
  };
}

// A fake ledger: verdict()/backgroundSnapshot() are the only two members the runtime reads.
function makeLedger({ turnOpen = false, declared = null } = {}) {
  return {
    verdict: () => ({ turnOpen }),
    backgroundSnapshot: () => declared,
  };
}

function makeClaudeSession(overrides = {}) {
  return {
    id: overrides.id || 'L',
    cmd: overrides.cmd || 'claude --resume',
    sessionToken: overrides.sessionToken || 'tok-claude',
    jsonlPath: overrides.jsonlPath || '/tmp/lead.jsonl',
    _claudeHookTranscriptPath: overrides._claudeHookTranscriptPath,
    _statusLedger: overrides._statusLedger,
    ...overrides,
  };
}

// Drive the runtime's coalesced rebuild: tick() fires the mocked 0 ms debounce it armed (and any
// re-request that debounce schedules), then one event-loop turn drains the promise chain the tick
// started -- including any real I/O it awaits -- so the caller can assert on the settled state.
async function settle(times = 8) {
  for (let i = 0; i < times; i += 1) {
    mock.timers.tick(0);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function makeRuntime(opts = {}) {
  const sessions = opts.sessions || new Map();
  const clearStore = opts.clearStore || makeClearStore();
  const buildCalls = [];
  const diagnostics = [];
  const changed = [];
  let clock = opts.nowMs || 1_000_000;
  const runtime = createNativeSubagentRuntime({
    getSession: (id) => sessions.get(id),
    listSessions: () => sessions.entries(),
    detectAgentType: opts.detectAgentType || ((cmd) => {
      const s = String(cmd || '');
      if (s.includes('claude')) return 'claude';
      if (s.includes('codex')) return 'codex';
      return null;
    }),
    runReadPoolOp: opts.runReadPoolOp || (async () => ({ rows: [] })),
    clearStore,
    retainMs: HOUR_MS,
    // Injected by the per-project-override cases; undefined falls back to the 1 h constant.
    retainMsForLead: opts.retainMsForLead,
    bootAtMs: 500_000,
    now: () => clock,
    onChanged: (id) => changed.push(id),
    recordDiagnostic: (id, kind, payload) => diagnostics.push({ id, kind, payload }),
    minIntervalMs: opts.minIntervalMs === undefined ? 0 : opts.minIntervalMs,
    // The OS process-start reader is injected by the pid-cache cases; undefined falls back to
    // the real /proc or ps reader.
    readProcessStartTime: opts.readProcessStartTime,
    buildList: opts.buildList || (async (lead, deps) => {
      buildCalls.push({ lead, deps });
      return { items: [{ id: 'x1', key: 'claude:x1', provider: 'claude', status: 'running' }], truncated: 0 };
    }),
    // Injected by the timer/wiring cases; undefined falls back to the runtime defaults.
    armAt: opts.armAt,
    getReviewKeys: opts.getReviewKeys,
  });
  return {
    runtime, sessions, clearStore, buildCalls, diagnostics, changed,
    setClock: (value) => { clock = value; },
  };
}

// -------------------------------------------------------------------------------------------
// A Claude Agent tool hook opens then closes an item.

test('menu(Agent, T) opens tool_use T; PostToolUse(T) closes it; each triggers one build', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('menu', { ctm_id: 'L', tool_name: 'Agent', tool_use_id: 'T' });
  assert.equal(h.runtime.lifecycleOf('L').openToolUseIds.has('T'), true);
  await settle();
  assert.equal(h.buildCalls.length, 1, 'the PreToolUse hook causes exactly one build after the debounce');

  const builtWithOpen = h.buildCalls[0].lead.lifecycle;
  assert.equal(builtWithOpen.openToolUseIds.has('T'), true, 'the build saw the open tool_use');

  h.runtime.observeClaudeHook('PostToolUse', { ctm_id: 'L', tool_name: 'Agent', tool_use_id: 'T' });
  assert.equal(h.runtime.lifecycleOf('L').openToolUseIds.has('T'), false);
  await settle();
  assert.equal(h.buildCalls.length, 2, 'the PostToolUse hook causes a second build');
});

test('a non-Agent tool hook records no tool_use and triggers no build', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('menu', { ctm_id: 'L', tool_name: 'Read', tool_use_id: 'R' });
  await settle();
  assert.equal(h.runtime.lifecycleOf('L').openToolUseIds.has('R'), false);
  assert.equal(h.buildCalls.length, 0, 'only Agent/Task hooks refresh');
});

// -------------------------------------------------------------------------------------------
// A task-notification prompt records the terminal status.

test('start with a task-notification prompt_head records terminal.get(id).status', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const h = makeRuntime({ sessions });
  const promptHead = '<task-notification>\n<task-id>abc</task-id>\n<status>failed</status>\n</task-notification>';
  h.runtime.observeClaudeHook('start', { ctm_id: 'L', prompt_head: promptHead });
  const terminal = h.runtime.lifecycleOf('L').terminal.get('abc');
  assert.ok(terminal, 'the notification id is recorded');
  assert.equal(terminal.status, 'failed');
  await settle();
  assert.equal(h.buildCalls.length, 1, 'a start route always refreshes');
});

test('a non-notification prompt records nothing', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('start', { ctm_id: 'L', prompt_head: 'please refactor the parser' });
  assert.equal(h.runtime.lifecycleOf('L').terminal.size, 0);
});

// -------------------------------------------------------------------------------------------
// Stop sets lastStopAtMs only for a lead-authored (agent_id-less) hook.

test('stop without agent_id sets lastStopAtMs; with agent_id it does not', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('stop', { ctm_id: 'L', agent_id: 'agent-7' });
  assert.equal(h.runtime.lifecycleOf('L').lastStopAtMs, 0, 'a subagent Stop is ignored');

  h.setClock(2_000_000);
  h.runtime.observeClaudeHook('stop', { ctm_id: 'L' });
  assert.equal(h.runtime.lifecycleOf('L').lastStopAtMs, 2_000_000);
  await settle();
  // Both Stop routes request a refresh, but they arrive in the same tick, so the coalescer
  // collapses them into ONE build. The build count is not the contract here -- lastStopAtMs is.
  assert.equal(h.buildCalls.length, 1, 'the two Stop requests coalesce into one build');
});

// -------------------------------------------------------------------------------------------
// Codex rollout events resolve the lead by token and by a remembered child id.

test('observeCodexRolloutEvent(lead token) builds via the read-pool op; a child id maps back', async () => {
  const sessions = new Map([[
    'CX',
    { id: 'CX', cmd: 'codex exec', sessionToken: 'lead-thread', _statusLedger: null },
  ]]);
  const calls = [];
  const h = makeRuntime({
    sessions,
    runReadPoolOp: async (op, payload) => {
      calls.push({ op, payload });
      return { rows: [] };
    },
    buildList: async (lead) => ({ items: [{ id: 'c1', key: 'codex:c1', provider: 'codex', status: 'running' }], truncated: 0 }),
  });

  h.runtime.observeCodexRolloutEvent('lead-thread');
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].op, 'nativeSubagentCodexDescendants');
  assert.equal(calls[0].payload.rootThreadId, 'lead-thread');
  assert.equal(h.runtime._childToLeadForTests().get('c1'), 'CX', 'the child id remembers its lead');

  const before = calls.length;
  h.runtime.observeCodexRolloutEvent('c1');
  await settle();
  assert.equal(calls.length, before + 1, 'a child rollout append rebuilds the same lead');
});

test('an unknown thread with no remembered child is ignored', async () => {
  const sessions = new Map([['CX', { id: 'CX', cmd: 'codex exec', sessionToken: 'lead-thread' }]]);
  const calls = [];
  const h = makeRuntime({
    sessions,
    runReadPoolOp: async (op, payload) => { calls.push(op); return { rows: [] }; },
  });
  h.runtime.observeCodexRolloutEvent('never-seen');
  await settle();
  assert.equal(calls.length, 0);
});

// -------------------------------------------------------------------------------------------
// Coalescing meta-test -- at most two builds for 200 requests in one tick.

test('200 request() calls in one tick while a build is slow give at most 2 buildList calls', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let buildCount = 0;
  const h = makeRuntime({
    sessions,
    buildList: async () => {
      buildCount += 1;
      if (buildCount === 1) await gate;
      return { items: [], truncated: 0 };
    },
  });

  for (let i = 0; i < 200; i += 1) h.runtime.request('L');
  await settle();
  assert.equal(buildCount, 1, 'one build is in flight');

  release();
  await settle(20);
  assert.ok(buildCount <= 2, `at most 2 builds total, saw ${buildCount}`);
});

// -------------------------------------------------------------------------------------------
// A changed list bumps _nativeSubagentsRev and notifies once.

test('identical output notifies once and rev stays 1; a change bumps it to 2', async () => {
  const session = makeClaudeSession();
  const sessions = new Map([['L', session]]);
  let items = [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running' }];
  const h = makeRuntime({
    sessions,
    buildList: async () => ({ items, truncated: 0 }),
  });

  session._nativeSubagentsRev = 0;
  h.runtime.request('L');
  await settle();
  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagentsRev, 1, 'identical rebuild does not bump the rev');
  assert.equal(h.changed.length, 1, 'identical rebuild does not re-notify');

  items = [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'done' }];
  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagentsRev, 2);
  assert.equal(h.changed.length, 2);
  assert.deepEqual(session._nativeSubagents.items[0].status, 'done');
});

// -------------------------------------------------------------------------------------------
// The clear store round-trips and a fresh runtime loads it on the first build.

test('clear writes the v2 record, the build sees it, and a new runtime loads it', async () => {
  const session = makeClaudeSession();
  const sessions = new Map([['L', session]]);
  const store = makeClearStore();
  const h = makeRuntime({ sessions, clearStore: store });

  h.setClock(3_000_000);
  const result = await h.runtime.clear('L');
  assert.equal(result.clearedAtMs, 3_000_000);
  assert.deepEqual(store.data.get('L'), { v: 2, clearedAtMs: 3_000_000, hiddenKeys: {} });

  await settle();
  assert.ok(h.buildCalls.length >= 1, 'clear triggers a build');
  assert.equal(h.buildCalls[h.buildCalls.length - 1].lead.clearedAtMs, 3_000_000);

  // A brand-new runtime over the same store loads the cutoff on its first build.
  const h2 = makeRuntime({ sessions, clearStore: store });
  h2.runtime.request('L');
  await settle();
  assert.equal(h2.buildCalls[0].lead.clearedAtMs, 3_000_000);
});

test('legacy v1 record reads as a plain cutoff with no hidden keys', async () => {
  const session = makeClaudeSession();
  const sessions = new Map([['L', session]]);
  const store = makeClearStore(new Map([['L', { v: 1, clearedAtMs: 5_000 }]]));
  const h = makeRuntime({ sessions, clearStore: store });
  h.runtime.request('L');
  await settle();
  assert.equal(h.buildCalls[0].lead.clearedAtMs, 5_000, 'the legacy cutoff is honoured');
  assert.deepEqual([...h.buildCalls[0].deps.hiddenKeys], [], 'a v1 record carries no per-row hides');
});

test('clearing by key hides just those rows, persists them, and a new runtime re-hides them', async () => {
  const session = makeClaudeSession();
  const sessions = new Map([['L', session]]);
  const store = makeClearStore();
  const h = makeRuntime({ sessions, clearStore: store });

  h.setClock(1_000_000);
  const result = await h.runtime.clear('L', { keys: ['claude:a', 'claude:b'] });
  assert.equal(result.hidden, 2, 'both keys are reported hidden');
  assert.deepEqual(store.data.get('L'), {
    v: 2, clearedAtMs: 0, hiddenKeys: { 'claude:a': 1_000_000, 'claude:b': 1_000_000 },
  });

  await settle();
  assert.deepEqual([...h.buildCalls[h.buildCalls.length - 1].deps.hiddenKeys].sort(), ['claude:a', 'claude:b']);

  // A brand-new runtime over the same store must re-hide the same keys from its first build on.
  const h2 = makeRuntime({ sessions, clearStore: store });
  h2.runtime.request('L');
  await settle();
  assert.deepEqual([...h2.buildCalls[0].deps.hiddenKeys].sort(), ['claude:a', 'claude:b'],
    'the per-row hide survives runtime re-instantiation');
});

// The reader's own contract is `ps -o lstart=` (lib/host-registry.js): a locale-stable date STRING,
// '' when there is no reading. These stubs answer in that form; the runtime does the Date.parse.
test('the process start time is read once per pid, not once per build', async () => {
  const reads = [];
  const h = makeRuntime({
    sessions: new Map([['L', makeClaudeSession({ pid: 4242 })]]),
    readProcessStartTime: async (pid) => { reads.push(pid); return new Date(7_000).toISOString(); },
  });
  h.runtime.request('L'); await settle();
  h.runtime.request('L'); await settle();
  assert.equal(h.buildCalls.length, 2, 'two builds ran');
  assert.deepEqual(reads, [4242], 'one OS read for the pid, cached across builds');
  assert.equal(h.buildCalls[1].lead.leadProcess.startedAtMs, 7_000, 'the lstart string is parsed to epoch ms');
  assert.equal(h.buildCalls[1].lead.leadProcess.alive, true, 'a non-exited ledger vouches for the child');
});

test('an empty, unparseable or throwing reading is 0 (that half skipped), never a throw', async () => {
  for (const reader of [async () => '', async () => 'not a date', async () => { throw new Error('no ps'); }]) {
    const h = makeRuntime({ sessions: new Map([['L', makeClaudeSession({ pid: 7 })]]), readProcessStartTime: reader });
    h.runtime.request('L');
    await settle();
    assert.equal(h.buildCalls[0].lead.leadProcess.startedAtMs, 0, 'unknown start time');
    assert.equal(h.buildCalls[0].lead.leadProcess.alive, true, 'liveness is the ledger verdict, not the reader');
  }
});

test('an exited status ledger is passed through as leadProcess.alive false', async () => {
  const session = makeClaudeSession({
    pid: 99,
    _statusLedger: { verdict: () => ({ status: 'exited' }), backgroundSnapshot: () => null },
  });
  const h = makeRuntime({ sessions: new Map([['L', session]]), readProcessStartTime: async () => new Date(1).toISOString() });
  h.runtime.request('L');
  await settle();
  assert.equal(h.buildCalls[0].lead.leadProcess.alive, false);
  assert.equal(h.buildCalls[0].lead.leadProcess.startedAtMs, 1);
});

// -------------------------------------------------------------------------------------------
// A buildList throw is REPORTED and the previous list is kept.

test('a buildList throw reports native-subagents-build-failed and keeps the prior list', async () => {
  const session = makeClaudeSession();
  const sessions = new Map([['L', session]]);
  let mode = 'ok';
  const h = makeRuntime({
    sessions,
    buildList: async () => {
      if (mode === 'boom') { const err = new Error('kaboom'); err.code = 'E_TEST'; throw err; }
      return { items: [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running' }], truncated: 0 };
    },
  });

  h.runtime.request('L');
  await settle();
  const snapshot = JSON.parse(JSON.stringify(session._nativeSubagents));
  assert.equal(session._nativeSubagentsRev, 1);

  mode = 'boom';
  h.runtime.request('L');
  await settle();
  assert.deepEqual(session._nativeSubagents, snapshot, 'the previous list survives a failed build');
  assert.equal(session._nativeSubagentsRev, 1, 'a failed build never bumps the rev');

  const failed = h.diagnostics.filter((d) => d.kind === 'native-subagents-build-failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].id, 'L');
  assert.equal(failed[0].payload.code, 'E_TEST');
  assert.equal(failed[0].payload.message, 'kaboom');
});

// -------------------------------------------------------------------------------------------
// A non-claude/codex session is never built.

test('a shell session is never built and gets no _nativeSubagents', async () => {
  const sessions = new Map([['S', { id: 'S', cmd: 'bash', sessionToken: 'tok' }]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('stop', { ctm_id: 'S' });
  h.runtime.observeCodexRolloutEvent('tok');
  h.runtime.request('S');
  await settle();
  assert.equal(h.buildCalls.length, 0);
  assert.equal(sessions.get('S')._nativeSubagents, undefined);
});

test('a hook for an unknown ctm_id and no matching token is ignored', async () => {
  const sessions = new Map([['L', makeClaudeSession({ sessionToken: 'other' })]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('menu', { ctm_id: 'nope', session_id: 'unknown', tool_name: 'Agent', tool_use_id: 'T' });
  await settle();
  assert.equal(h.buildCalls.length, 0);
});

// -------------------------------------------------------------------------------------------
// Lead resolution: a hook without ctm_id resolves through sessionToken.

test('lead resolution: session_id matching sessionToken resolves the lead', async () => {
  const sessions = new Map([['L', makeClaudeSession({ sessionToken: 'tok-x' })]]);
  const h = makeRuntime({ sessions });
  h.runtime.observeClaudeHook('menu', { session_id: 'tok-x', tool_name: 'Task', tool_use_id: 'Z' });
  assert.equal(h.runtime.lifecycleOf('L').openToolUseIds.has('Z'), true);
  await settle();
  assert.equal(h.buildCalls.length, 1);
});

// -------------------------------------------------------------------------------------------
// The read-pool op honours __routeForTable (queryCodexDescendants).

test('queryCodexDescendants routes through db.__routeForTable', async () => {
  const { queryCodexDescendants } = require('../lib/native-subagent-tree');
  const rows = [{ agent_session_id: 'c1' }];
  let askedTable = '';
  const routed = {
    __routeForTable: (table) => { askedTable = table; return { prepare: () => ({ all: () => rows }) }; },
  };
  const out = queryCodexDescendants(routed, 'root-thread', { cutoffIso: '2026-10-13T00:00:00.000Z' });
  assert.equal(askedTable, 'agent_sessions');
  assert.deepEqual(out, rows);
});

// -------------------------------------------------------------------------------------------
// The runtime owns the lead identity without any hook (server-owned fields).

test('a claude lead with no hook-set sessionToken/transcript path builds from _claudeSessionId + _claudeProjectDir', async () => {
  const session = makeClaudeSession({
    id: 'L',
    cmd: 'claude --resume',
    _claudeSessionId: 'sid-1',
    _claudeProjectDir: '/tmp/proj',
    sessionToken: undefined,
    _claudeHookTranscriptPath: undefined,
  });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions });

  h.runtime.request('L');
  await settle();

  assert.equal(h.buildCalls.length, 1, 'the build runs without any hook-set field');
  const lead = h.buildCalls[0].lead;
  assert.equal(lead.transcriptPath, path.join('/tmp/proj', 'sid-1.jsonl'));
  assert.equal(lead.sessionToken, 'sid-1');
});

test('a hook whose session_id equals _claudeSessionId resolves the lead without ctm_id', async () => {
  const session = makeClaudeSession({
    id: 'L',
    cmd: 'claude --resume',
    _claudeSessionId: 'sid-1',
    _claudeProjectDir: '/tmp/proj',
    sessionToken: undefined,
    _claudeHookTranscriptPath: undefined,
  });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions });

  h.runtime.observeClaudeHook('stop', { session_id: 'sid-1' });
  await settle();

  assert.equal(h.buildCalls.length, 1, 'the hook resolves the lead through _claudeSessionId');
});



// -------------------------------------------------------------------------------------------
// The runtime keeps a PRIVATE per-lead source map bound to the
// provider root it was built from, and resolveReviewTarget is the only reader of it.

function sourceListFixture(items, sources) {
  return async () => ({ items, sources, truncated: 0 });
}

test('resolveReviewTarget returns the private source for a currently listed item', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: sourceListFixture(
    [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }],
    { 'claude:a': '/tmp/proj/subagents/agent-a.jsonl' },
  ) });

  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'no authority before the first build');
  h.runtime.request('L');
  await settle();

  const target = h.runtime.resolveReviewTarget('L', 'claude:a');
  assert.ok(target, 'a listed item has review authority');
  assert.equal(target.leadId, 'L');
  assert.equal(target.providerRoot, 'root-1');
  assert.equal(target.key, 'claude:a');
  assert.equal(target.provider, 'claude');
  assert.equal(target.transcriptPath, '/tmp/proj/subagents/agent-a.jsonl');
  assert.equal(target.item.id, 'a');
  assert.equal(JSON.stringify(session._nativeSubagents).includes('/tmp/proj/subagents'), false, 'the public payload never carries the path');
});

test('an unknown key, an unlisted key, a non-native lead and a missing source all fail closed', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([
    ['L', session],
    ['S', { id: 'S', cmd: 'bash', sessionToken: 'x' }],
  ]);
  const h = makeRuntime({ sessions, buildList: async () => ({
    items: [
      { id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 },
      { id: 'b', key: 'claude:b', provider: 'claude', status: 'done', lastActivityMs: 10 },
    ],
    sources: { 'claude:a': '/tmp/proj/agent-a.jsonl' },
    truncated: 0,
  }) });
  h.runtime.request('L');
  await settle();

  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:zzz'), null, 'unknown key');
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:b'), null, 'a listed item with NO source path is not a target');
  assert.equal(h.runtime.resolveReviewTarget('NOPE', 'claude:a'), null, 'unknown lead');
  h.runtime.request('S');
  await settle();
  assert.equal(h.runtime.resolveReviewTarget('S', 'claude:a'), null, 'a shell session has no review authority');
});

test('a changed provider root during the await discards the build authority', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: async () => {
    session.sessionToken = 'root-2'; // the lead was resumed while the build was in flight
    return {
      items: [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }],
      sources: { 'claude:a': '/tmp/proj/agent-a.jsonl' },
      truncated: 0,
    };
  } });
  h.runtime.request('L');
  await settle();
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'root moved under the build -> no authority');
});

test('resolveReviewTarget requires the CURRENT root to match the captured one', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: sourceListFixture(
    [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }],
    { 'claude:a': '/tmp/proj/agent-a.jsonl' },
  ) });
  h.runtime.request('L');
  await settle();
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'));
  session.sessionToken = 'root-2'; // resumed, no rebuild yet
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'stale root beats a cached source');
});

test('a rebuild drops the sources of keys no longer listed', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  let items = [
    { id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 },
    { id: 'b', key: 'claude:b', provider: 'claude', status: 'running', lastActivityMs: 20 },
  ];
  let sources = { 'claude:a': '/tmp/proj/agent-a.jsonl', 'claude:b': '/tmp/proj/agent-b.jsonl' };
  const h = makeRuntime({ sessions, buildList: async () => ({ items, sources, truncated: 0 }) });
  h.runtime.request('L');
  await settle();
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:b'));

  items = [items[0]];
  sources = { 'claude:a': '/tmp/proj/agent-a.jsonl' };
  h.runtime.request('L');
  await settle();
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'));
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:b'), null, 'the removed key lost its source');
});

test('clear fences ended targets immediately; running/quiet stay eligible', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: async () => ({
    items: [
      { id: 'ended', key: 'claude:ended', provider: 'claude', status: 'done', lastActivityMs: 1_000 },
      { id: 'running', key: 'claude:running', provider: 'claude', status: 'running', lastActivityMs: 1_000 },
      { id: 'quiet', key: 'claude:quiet', provider: 'claude', status: 'quiet', lastActivityMs: 1_000 },
    ],
    sources: {
      'claude:ended': '/tmp/proj/agent-ended.jsonl',
      'claude:running': '/tmp/proj/agent-running.jsonl',
      'claude:quiet': '/tmp/proj/agent-quiet.jsonl',
    },
    truncated: 0,
  }) });
  h.runtime.request('L');
  await settle();
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:ended'), 'eligible before any clear');

  h.setClock(2_000_000);
  h.runtime.clear('L');
  // No settle(): the clear cutoff must fence synchronously, before the async inventory rebuild lands.
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:ended'), null, 'the ended child lost authority at the clear cutoff');
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:running'), 'a running child stays eligible');
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:quiet'), 'a quiet (still live) child stays eligible');
});

test('a Codex lead binds authority to the root thread and exposes its rollout privately', async () => {
  const session = { id: 'CX', cmd: 'codex exec', sessionToken: 'thread-root' };
  const sessions = new Map([['CX', session]]);
  const h = makeRuntime({
    sessions,
    runReadPoolOp: async () => ({ rows: [] }),
    buildList: sourceListFixture(
      [{ id: 'child-1', key: 'codex:child-1', provider: 'codex', status: 'running', lastActivityMs: 10 }],
      { 'codex:child-1': '/tmp/rollouts/rollout-1.jsonl' },
    ),
  });
  h.runtime.observeCodexRolloutEvent('thread-root');
  await settle();
  const target = h.runtime.resolveReviewTarget('CX', 'codex:child-1');
  assert.ok(target);
  assert.equal(target.providerRoot, 'thread-root');
  assert.equal(target.provider, 'codex');
  assert.equal(target.transcriptPath, '/tmp/rollouts/rollout-1.jsonl');
  assert.equal(JSON.stringify(session._nativeSubagents).includes('/tmp/rollouts'), false);
});

test('an injected buildList without sources invents nothing', async () => {
  const session = makeClaudeSession();
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions }); // default fixture: items only, no `sources`
  h.runtime.request('L');
  await settle();
  assert.ok(session._nativeSubagents.items.length >= 1);
  assert.equal(h.runtime.resolveReviewTarget('L', session._nativeSubagents.items[0].key), null);
});

// -------------------------------------------------------------------------------------------
// Provider root must be captured BEFORE the first await, every async stage
// revalidates the captured session, and stale builds publish nothing.

test('the Codex descendant query uses the root captured at build start, and a root change during that query publishes nothing', async () => {
  const session = { id: 'CX', cmd: 'codex exec', sessionToken: 'root-1' };
  const sessions = new Map([['CX', session]]);
  const calls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const h = makeRuntime({
    sessions,
    runReadPoolOp: async (op, payload) => { calls.push({ op, payload }); await gate; return { rows: [] }; },
    buildList: async () => ({
      items: [{ id: 'c1', key: 'codex:c1', provider: 'codex', status: 'running', lastActivityMs: 10 }],
      sources: { 'codex:c1': '/tmp/rollouts/rollout-1.jsonl' },
      truncated: 0,
    }),
  });

  h.runtime.observeCodexRolloutEvent('root-1');
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.rootThreadId, 'root-1', 'the query used the root captured before the await');

  session.sessionToken = 'root-2'; // the lead was resumed while the descendant query was in flight
  release();
  await settle();

  assert.equal(session._nativeSubagents, undefined, 'no stale items were published');
  assert.equal(h.runtime.resolveReviewTarget('CX', 'codex:c1'), null, 'no stale authority survived');
});

test('a session REMOVED during the build publishes nothing and keeps no authority', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: async () => {
    sessions.delete('L'); // the session was closed/reaped mid-build
    return {
      items: [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }],
      sources: { 'claude:a': '/tmp/proj/agent-a.jsonl' },
      truncated: 0,
    };
  } });
  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagents, undefined, 'the removed session got no items');
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null);
});

test('a session REPLACED during the build leaves the old object unpublish and the new one unowned', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const replacement = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: async () => {
    sessions.set('L', replacement); // a new session object took the same id
    return {
      items: [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }],
      sources: { 'claude:a': '/tmp/proj/agent-a.jsonl' },
      truncated: 0,
    };
  } });
  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagents, undefined, 'the stale object was not published to');
  assert.equal(replacement._nativeSubagents, undefined, 'the replacement was not published to either');
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null);
});

// -------------------------------------------------------------------------------------------
// The clear fence must use the existing clear-retention semantics -- every
// status except running/unknown is "ended" (Codex idle/interrupted included).

test('clear fences idle and interrupted too, while running/quiet stay eligible', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const mk = (id, status) => ({ id, key: `claude:${id}`, provider: 'claude', status, lastActivityMs: 1_000 });
  const items = [mk('idle', 'idle'), mk('interrupted', 'interrupted'), mk('running', 'running'), mk('quiet', 'quiet')];
  const h = makeRuntime({ sessions, buildList: async () => ({
    items,
    sources: Object.fromEntries(items.map((item) => [item.key, `/tmp/proj/agent-${item.id}.jsonl`])),
    truncated: 0,
  }) });
  h.runtime.request('L');
  await settle();
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:idle'), 'eligible before the clear');

  h.setClock(2_000_000);
  h.runtime.clear('L');
  // No settle: the fence is synchronous, before the async inventory rebuild.
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:idle'), null, 'idle is ended');
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:interrupted'), null, 'interrupted is ended');
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:running'), 'running stays eligible');
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:quiet'), 'quiet stays eligible');
});

// -------------------------------------------------------------------------------------------
// The public getter refuses a removed / replaced / non-native session, and a
// removed last lead builds no new public list while its authority stays refused. These exercise the
// reader's CONTRACT only -- never the private map's size or enumeration.

test('the getter refuses a removed, replaced or non-native session', async () => {
  const items = [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }];
  const sources = { 'claude:a': '/tmp/proj/agent-a.jsonl' };

  // removed
  {
    const session = makeClaudeSession({ sessionToken: 'root-1' });
    const sessions = new Map([['L', session]]);
    const h = makeRuntime({ sessions, buildList: sourceListFixture(items, sources) });
    h.runtime.request('L');
    await settle();
    assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'), 'authority exists after a valid build');
    sessions.delete('L');
    assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'a removed session has no authority');
  }

  // replaced (same id and fields, new object)
  {
    const session = makeClaudeSession({ sessionToken: 'root-1' });
    const sessions = new Map([['L', session]]);
    const h = makeRuntime({ sessions, buildList: sourceListFixture(items, sources) });
    h.runtime.request('L');
    await settle();
    assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'));
    sessions.set('L', makeClaudeSession({ sessionToken: 'root-1' }));
    assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'a replaced session object has no authority');
  }

  // non-native
  {
    const session = makeClaudeSession({ sessionToken: 'root-1' });
    const sessions = new Map([['L', session]]);
    const h = makeRuntime({ sessions, buildList: sourceListFixture(items, sources) });
    h.runtime.request('L');
    await settle();
    assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'));
    session.cmd = 'bash';
    assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'a non-native session has no authority');
  }
});

test('the last lead removed, a new request builds no new public list and the getter stays refused', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  // A local counter: an INJECTED buildList never pushes makeRuntime's own buildCalls, so counting must
  // happen inside the injected function itself.
  let builds = 0;
  const h = makeRuntime({ sessions, buildList: async () => {
    builds += 1;
    return {
      items: [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }],
      sources: { 'claude:a': '/tmp/proj/agent-a.jsonl' },
      truncated: 0,
    };
  } });
  h.runtime.request('L');
  await settle();
  assert.equal(builds, 1, 'the first request built once');
  assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'), 'authority after the valid build');
  const published = JSON.parse(JSON.stringify(session._nativeSubagents));

  sessions.delete('L');
  h.runtime.request('L');
  await settle();

  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'authority stays refused');
  assert.equal(builds, 1, 'a request for a removed session runs no build');
  assert.deepEqual(session._nativeSubagents, published, 'no new public list was published on the removed session');
});

// -------------------------------------------------------------------------------------------
// An ambiguous inventory (two items with one key) never yields a source.

test('duplicate item keys are ambiguous and resolve to no target', async () => {
  const session = makeClaudeSession({ sessionToken: 'root-1' });
  const sessions = new Map([['L', session]]);
  const h = makeRuntime({ sessions, buildList: async () => ({
    items: [
      { id: 'dup', key: 'claude:dup', provider: 'claude', status: 'running', lastActivityMs: 10 },
      { id: 'dup', key: 'claude:dup', provider: 'claude', status: 'running', lastActivityMs: 10 },
    ],
    sources: { 'claude:dup': '/tmp/proj/agent-dup.jsonl' },
    truncated: 0,
  }) });
  h.runtime.request('L');
  await settle();
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:dup'), null, 'an ambiguous key has no authority');
});

test('a real workflow fixture with two files resolving to one child id is ambiguous', async () => {
  const root = mkRuntimeFixtureDir();
  const subagentsDir = path.join(root, 'S', 'subagents');
  const workflowsDir = path.join(subagentsDir, 'workflows', 'wf_a');
  fs.mkdirSync(workflowsDir, { recursive: true });
  fs.writeFileSync(path.join(root, 'S.jsonl'), '');
  const line = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [] } })}\n`;
  // Same child id in the direct dir and in a workflow dir: two paths, one key.
  for (const dir of [subagentsDir, workflowsDir]) {
    fs.writeFileSync(path.join(dir, 'agent-dup.jsonl'), line);
    fs.writeFileSync(path.join(dir, 'agent-dup.meta.json'), JSON.stringify({ agentType: 'general-purpose' }));
  }
  const list = await buildNativeSubagentList(
    { provider: 'claude', transcriptPath: path.join(root, 'S.jsonl'), leadRunning: false, clearedAtMs: 0, lifecycle: createClaudeLifecycle({ bootAtMs: Date.now() }) },
    { db: null, nowMs: Date.now(), retainMs: 4 * HOUR_MS, declared: null },
  );
  const dupKeys = list.items.filter((item) => item.key === 'claude:dup');
  if (dupKeys.length === 2) {
    // The inventory itself is ambiguous; the two paths differ, so no single source may be claimed.
    assert.equal(list.sources['claude:dup'] === undefined, true);
  } else {
    // The resolver de-duplicated (or never listed the workflow copy): then the key is unambiguous.
    assert.equal(typeof list.sources['claude:dup'], 'string');
  }
});

// -------------------------------------------------------------------------------------------
// The stored authority is bound to the exact captured session OBJECT and
// Claude root transcript path, not merely to "a native session on the same root". All three
// identity replacements must kill authority while the published list stays intact (so the failure
// is authority, never a missing list).

test('replaced session object, Claude->Codex switch and repointed Claude root path all kill authority', async () => {
  const items = [{ id: 'a', key: 'claude:a', provider: 'claude', status: 'running', lastActivityMs: 10 }];
  const sources = { 'claude:a': '/tmp/proj/agent-a.jsonl' };
  const build = () => sourceListFixture(items, sources);
  const listPresent = (session) => Array.isArray(session._nativeSubagents?.items)
    && session._nativeSubagents.items.some((entry) => entry.key === 'claude:a');

  // (1) the session OBJECT is replaced (same id, provider, root and transcript path).
  {
    const session = makeClaudeSession({ sessionToken: 'root-1' });
    const sessions = new Map([['L', session]]);
    const h = makeRuntime({ sessions, buildList: build() });
    h.runtime.request('L');
    await settle();
    assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'), 'authority exists after a valid build');

    const replacement = makeClaudeSession({ sessionToken: 'root-1' });
    replacement._nativeSubagents = JSON.parse(JSON.stringify(session._nativeSubagents));
    sessions.set('L', replacement);
    assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'a replaced session object has no authority');
    assert.ok(listPresent(replacement), 'the cloned list is still present -- only the authority was dropped');
  }

  // (2) the provider flips Claude -> Codex on the SAME provider root (same session object).
  {
    const session = makeClaudeSession({ sessionToken: 'root-1', cmd: 'claude --resume' });
    const sessions = new Map([['L', session]]);
    const h = makeRuntime({ sessions, buildList: build() });
    h.runtime.request('L');
    await settle();
    assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'), 'authority exists after a valid build');

    session.cmd = 'codex exec';
    assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'a Claude->Codex switch on the same root has no authority');
    assert.ok(listPresent(session), 'the published list is unchanged');
  }

  // (3) the Claude root transcript path is repointed under the same provider root and session object.
  {
    const session = makeClaudeSession({ sessionToken: 'root-1', jsonlPath: '/tmp/proj/lead.jsonl' });
    const sessions = new Map([['L', session]]);
    const h = makeRuntime({ sessions, buildList: build() });
    h.runtime.request('L');
    await settle();
    assert.ok(h.runtime.resolveReviewTarget('L', 'claude:a'), 'authority exists after a valid build');

    session._claudeHookTranscriptPath = '/tmp/proj/lead-2.jsonl';
    assert.equal(h.runtime.resolveReviewTarget('L', 'claude:a'), null, 'a repointed Claude root path has no authority');
    assert.ok(listPresent(session), 'the published list is unchanged');
  }
});

// -------------------------------------------------------------------------------------------
// Regression for the "Clear N finished" bug:
// a request only STARTS the rebuild; the build reads the main DB (statTranscript's manifest probe)
// and, inside the request zone, primary's default REQUEST_MODE='throw' refused it with
// CTM_MAIN_DB_REQUEST_FORBIDDEN. The rebuild must therefore run OUTSIDE the request zone. This test
// uses the REAL guard (maybeInstrument + runInRequestZone), not a stub of the zone, so it fails on
// the unfixed runtime in BOTH 'throw' (build throws -> diagnostic) and 'observe' (violation counted)
// modes.

test('an HTTP/WS-triggered rebuild runs outside the request zone (real guard)', async () => {
  const mainDbCensus = require('../lib/main-db-census');
  const Database = require('better-sqlite3');

  const prevTripwire = process.env.CTM_MAIN_DB_TRIPWIRE;
  let rawDb;
  try {
    // Arm the real tripwire for this test regardless of the ambient env (never mutate
    // process.env at module top level; restore in the finally below).
    process.env.CTM_MAIN_DB_TRIPWIRE = '1';
    rawDb = new Database(':memory:');
    const db = mainDbCensus.maybeInstrument(rawDb);
    assert.equal(mainDbCensus.isEnabled(), true, 'the real main-DB tripwire must be armed for this guard test');

    // The exact probe lib/transcript-source.js statTranscript runs: a main-DB read on the manifest.
    const probe = () => db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_archive_manifest'")
      .get();

    const sessionA = makeClaudeSession({ id: 'A', sessionToken: 'root-a' });
    const sessionB = makeClaudeSession({ id: 'B', sessionToken: 'root-b' });
    const sessions = new Map([['A', sessionA], ['B', sessionB]]);
    const h = makeRuntime({
      sessions,
      buildList: async (lead) => {
        probe(); // the build reads the main DB; inside the zone primary throws
        return {
          items: [{ id: lead.sessionToken, key: `claude:${lead.sessionToken}`, provider: 'claude', status: 'done', lastActivityMs: 10 }],
          truncated: 0,
        };
      },
    });

    const beforeViolations = mainDbCensus.getRequestGuard().violations;

    // (1) Clear is a POST: handleNativeSubagentsClear -> rt.clear(id) runs in the HTTP request zone.
    await mainDbCensus.runInRequestZone(
      { method: 'POST', pathname: '/api/sessions/A/native-subagents/clear' },
      () => h.runtime.clear('A'),
    );
    // (2) A rebuild is also started from WS /ws/message; a second lead keeps the debounce independent.
    mainDbCensus.runInRequestZone(
      { method: 'WS', pathname: '/ws/message' },
      () => h.runtime.request('B'),
    );

    await settle(20);

    assert.equal(
      h.diagnostics.filter((d) => d.kind === 'native-subagents-build-failed').length,
      0,
      'no build ran (and failed) inside the request zone',
    );
    assert.equal(
      mainDbCensus.getRequestGuard().violations,
      beforeViolations,
      'the rebuild issued no main-DB op inside the request zone (holds in throw AND observe modes)',
    );

    for (const [id, session] of [['A', sessionA], ['B', sessionB]]) {
      assert.ok(session._nativeSubagents, `lead ${id}: the built list was published`);
      assert.equal(session._nativeSubagents.items[0].status, 'done');
      assert.ok(h.changed.includes(id), `lead ${id}: onChanged broadcast the new list`);
    }
  } finally {
    try { if (rawDb) rawDb.close(); } catch { /* expected: already-closed handle */ }
    if (prevTripwire === undefined) delete process.env.CTM_MAIN_DB_TRIPWIRE;
    else process.env.CTM_MAIN_DB_TRIPWIRE = prevTripwire;
  }
});

// -------------------------------------------------------------------------------------------
// The published
// payload carries the lead's applied ROUTED delegate pick so a client can say when a child ran on
// some other model. Anything that is not a routed pick with a non-empty model is null.

test("_nativeSubagents.pick is the routed pick; every other pick is null", async () => {
  const cases = [
    ['routed', { kind: 'routed', model: 'm1', source: 'default', effort: 'high' }, { kind: 'routed', model: 'm1' }],
    ['native kind', { kind: 'native', model: 'm1', source: 'default' }, null],
    ['routed with an empty model', { kind: 'routed', model: '', source: 'default' }, null],
    ['no pick at all', undefined, null],
  ];
  for (const [name, pick, expected] of cases) {
    const session = makeClaudeSession(pick === undefined ? {} : { subagent_pick: pick });
    const h = makeRuntime({ sessions: new Map([['L', session]]) });
    h.runtime.request('L');
    await settle();
    assert.ok(session._nativeSubagents, `${name}: the list was published`);
    assert.deepEqual(session._nativeSubagents.pick, expected, `${name}: the payload's pick`);
  }
});

test("the pick rides the JSON-compare, so a pick change alone bumps the rev and re-notifies", async () => {
  const session = makeClaudeSession({ subagent_pick: { kind: 'routed', model: 'm1', source: 'default' } });
  const h = makeRuntime({ sessions: new Map([['L', session]]) });

  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagentsRev, 1, 'the first build publishes and bumps the rev');
  assert.equal(h.changed.length, 1);

  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagentsRev, 1, 'identical items AND pick do not bump the rev');

  session.subagent_pick = { kind: 'routed', model: 'm2', source: 'default' };
  h.runtime.request('L');
  await settle();
  assert.equal(session._nativeSubagentsRev, 2, 'a pick change alone is a new payload');
  assert.equal(h.changed.length, 2);
  assert.deepEqual(session._nativeSubagents.pick, { kind: 'routed', model: 'm2' });
});

// -------------------------------------------------------------------------------------------
// The RENDER half -- a native row whose served model is not the
// lead's routed pick is marked. Pure client markup; it loads public/js/core/worker-tree.js exactly
// as the program-groups tests do. PLACEMENT NOTE: these cases live here rather than in
// tests/program-groups.test.js, which sits exactly at its 1500-line maxFileLines ceiling and is NOT
// frozen, so growing it fails tools/file-size-lint.js ("exceeds maxFileLines 1500 (not frozen)").
// A dedicated tests/native-subagent-off-pick-marker.test.js would be the natural home; moving them
// there is one cut/paste.

const workerTree = require('../public/js/core/worker-tree.js');

// The REAL client escaper (public/js/core/01-util.js), so the title assertion covers escaping too --
// this markup is not DOMPurify-sanitised.
const _utilContext = {};
vm.createContext(_utilContext);
vm.runInContext(
  fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'core', '01-util.js'), 'utf8'),
  _utilContext,
  { filename: 'public/js/core/01-util.js' },
);
const _rowHelpers = { escHtml: _utilContext.escHtml };

const ROUTED_PICK = { kind: 'routed', model: 'deepseek-v4p1-flash' };

function nativeRowItem(over) {
  return Object.assign({
    id: 'x', key: 'claude:x', provider: 'claude', kind: 'task', status: 'running',
    label: 'helper', model: 'deepseek-v4p1-flash',
  }, over || {});
}

// The integration path the sidebar uses: the frame's `pick` rides each row.
function nativeRowHtml(item, pick) {
  const rows = workerTree.nativeSubagentRows('lead', { items: [item], pick });
  assert.equal(rows.length, 1, 'the fixture yields exactly one row');
  return { row: rows[0], html: workerTree.nativeSubagentRowHtml(rows[0], _rowHelpers) };
}

test('(1) a row that ran on the pick is byte-identical to the same row with no pick at all', () => {
  const item = nativeRowItem({ model: ROUTED_PICK.model });
  const onPick = nativeRowHtml(item, ROUTED_PICK);
  const noPick = nativeRowHtml(item, null);

  assert.deepEqual(onPick.row.pick, ROUTED_PICK, 'the row carries the frame pick');
  assert.equal(noPick.row.pick, null, 'no frame pick reads as null');
  assert.equal(onPick.html, noPick.html, 'matching model => byte-identical markup');
  assert.ok(!onPick.html.includes('model-chip--off-pick'), 'no off-pick class');
  assert.ok(!onPick.html.includes('data-native-off-pick'), 'no off-pick row attribute');
  assert.match(onPick.html, /<span class="model-chip">deepseek-v4p1-flash<\/span>/);
});

test('(2) a helper that ran on another model is marked, and names the pick it missed', () => {
  const { html } = nativeRowHtml(nativeRowItem({ model: 'claude-opus-5-5' }), ROUTED_PICK);

  assert.match(html, /<span class="model-chip model-chip--off-pick" title="Ran on claude-opus-5-5, not your delegate pick deepseek-v4p1-flash">claude-opus-5-5<\/span>/);
  assert.match(html, /data-native-off-pick="1"/);
  // the served model still prints: the chip is the model, the class is the warning.
  assert.match(html, /data-native-model="claude-opus-5-5"/);
});

test('(3) a fork is a deliberate copy, never an off-pick helper', () => {
  const { html } = nativeRowHtml(nativeRowItem({ kind: 'fork', model: 'claude-opus-5-5' }), ROUTED_PICK);

  assert.ok(!html.includes('model-chip--off-pick'), 'a fork is not marked');
  assert.ok(!html.includes('data-native-off-pick'), 'no row attribute on a fork');
  assert.match(html, /<span class="model-chip">claude-opus-5-5<\/span>/);
});

test('(4) with no pick (or a non-routed pick) nothing is marked, whatever the model', () => {
  for (const pick of [null, undefined, { kind: 'native', model: 'deepseek-v4p1-flash' }, { kind: 'unservable', reason: 'codex_lead_not_on_proxy' }]) {
    const { html } = nativeRowHtml(nativeRowItem({ model: 'claude-opus-5-5' }), pick);
    assert.ok(!html.includes('model-chip--off-pick'), `pick ${JSON.stringify(pick)}: no off-pick class`);
    assert.ok(!html.includes('data-native-off-pick'), `pick ${JSON.stringify(pick)}: no off-pick row attribute`);
  }
});

test('the title is escHtml\'d, so a hostile model id cannot break out of the attribute', () => {
  const { html } = nativeRowHtml(nativeRowItem({ model: 'x" onmouseover="boom()' }), ROUTED_PICK);

  assert.ok(!html.includes('onmouseover="boom()"'), 'the raw attribute break never survives');
  assert.ok(
    html.includes('<span class="model-chip model-chip--off-pick" title="Ran on x&quot; onmouseover=&quot;boom(), not your delegate pick deepseek-v4p1-flash">'),
    html,
  );
  assert.ok(html.includes('data-native-model="x&quot; onmouseover=&quot;boom()"'), html);
});

test('a row with no served model carries no chip and no marker', () => {
  const { html } = nativeRowHtml(nativeRowItem({ model: '' }), ROUTED_PICK);

  assert.ok(!html.includes('model-chip'), 'no chip without a model');
  assert.ok(!html.includes('data-native-off-pick'), 'and no marker');
});

// Phone parity: the phone draws native rows with homeNativeSubagentRowHtml, so the
// same off-pick rule marks the home row too.
function homeRowHtml(item, pick) {
  const rows = workerTree.nativeSubagentRows('lead', { items: [item], pick });
  return workerTree.homeNativeSubagentRowHtml(rows[0], { esc: _utilContext.escHtml });
}

test('phone: the home row is unmarked on the pick and byte-identical to no pick', () => {
  const item = nativeRowItem({ model: ROUTED_PICK.model });
  const html = homeRowHtml(item, ROUTED_PICK);
  assert.equal(html, homeRowHtml(item, null));
  assert.match(html, /<span class="model-chip">deepseek-v4p1-flash<\/span>/);
  assert.ok(!html.includes('data-native-off-pick'));
});

test('phone: the home row marks an off-pick helper, escaped, and never a fork', () => {
  const html = homeRowHtml(nativeRowItem({ model: 'x" onmouseover="boom()' }), ROUTED_PICK);
  assert.ok(html.includes('<span class="model-chip model-chip--off-pick" title="Ran on x&quot; onmouseover=&quot;boom(), not your delegate pick deepseek-v4p1-flash">'), html);
  assert.match(html, /data-native-off-pick="1"/);
  assert.ok(!html.includes('onmouseover="boom()"'));
  const fork = homeRowHtml(nativeRowItem({ kind: 'fork', model: 'claude-opus-5-5' }), ROUTED_PICK);
  assert.ok(!fork.includes('model-chip--off-pick') && !fork.includes('data-native-off-pick'));
});

// -------------------------------------------------------------------------------------------
// The auto-clear of finished subagents: the
// per-lead expiry one-shot and the review-reader wiring. The timer cases use the real clamped
// one-shot plus the file-wide mocked setTimeout, so a test advances the clock with tick() -- never
// a real sleep. `now` is always the injected clock.
const { armAt: realArmAt } = require('../lib/session-create/clamped-timer');

// A settle() variant for the real-fixture cases. The tree awaits real fs I/O, and a mocked
// setTimeout tick alone does not let libuv complete it (a bare setImmediate turn may race the
// threadpool). Each turn ticks the mocked debounce and then awaits a real fs op, which drains the
// pending I/O chain -- still no wall-clock sleep and no coupling to the injected clock.
//
// Condition-driven: a FIXED turn count is a bet on host scheduling -- under load libuv can
// still have the read in flight when the loop ends (exactly the flake this file has seen). The loop
// keeps draining until `predicate()` holds.
//
// That drain is bounded by THIS file's own hang guard (tools/wait-for.js hangGuardMsFor) --
// the repo's rule is "a test-side wait deadline is a HANG GUARD, not a verdict" -- and NOT by a turn
// count. A turn count is still a budget: it bets the awaited real read has landed within N event-loop
// turns, which stopped being true once the threadpool is loaded enough (flakes reproduced with exactly
// this shape on the older fixed-40 version, and later on this 2000-turn budget). The deadline sits just
// under the runner's per-file ceiling, so a genuinely stuck read still fails with this file's own name
// rather than an anonymous kill; it never fires on a host where the awaited state does arrive.
async function settleIoUntil(predicate) {
  const deadline = Date.now() + (hangGuardMsFor(__filename) ?? 10_000);
  for (;;) {
    mock.timers.tick(0);
    await fs.promises.stat(__filename);
    if (predicate()) return;
    if (Date.now() >= deadline) return;
  }
}

// One Claude fixture root (`<root>/S.jsonl` + `<root>/S/subagents/agent-<id>.jsonl|.meta.json`),
// mirroring the layout the tree's file resolver reads. The jsonl mtime is the item's end time.
function writeClaudeRuntimeFixture(root, items) {
  const subagentsDir = path.join(root, 'S', 'subagents');
  fs.mkdirSync(subagentsDir, { recursive: true });
  const transcriptPath = path.join(root, 'S.jsonl');
  fs.writeFileSync(transcriptPath, '');
  for (const item of items) {
    const jsonlPath = path.join(subagentsDir, `agent-${item.id}.jsonl`);
    fs.writeFileSync(jsonlPath, `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', model: 'claude-sonnet-4', content: [] } })}\n`);
    fs.writeFileSync(path.join(subagentsDir, `agent-${item.id}.meta.json`), JSON.stringify(item.meta || { agentType: 'general-purpose' }));
    if (Number.isFinite(item.mtimeMs)) fs.utimesSync(jsonlPath, new Date(item.mtimeMs), new Date(item.mtimeMs));
  }
  return transcriptPath;
}

// The clock is durable and self-rendering -- a live row arms its own
// QUIET_MS transition, and the row that crosses it arms the STALE_MS transition in its place. Both
// deadlines come from the real builder over a real fixture, and each is crossed with the mocked
// setTimeout (tick), never a wall-clock sleep.
test('a running row arms lastActivity + QUIET_MS; crossing it arms lastActivity + STALE_MS', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const root = mkRuntimeFixtureDir();
  const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'live', mtimeMs: end }]);
  const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
  const sessions = new Map([['L', session]]);
  const armTargets = [];
  const h = makeRuntime({
    sessions, buildList: buildNativeSubagentList, nowMs: end + 60_000,
    armAt: (target, opts) => { armTargets.push(target); return realArmAt(target, opts); },
  });

  h.runtime.request('L');
  await settleIoUntil(() => armTargets.length > 0 && session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.status), ['running'],
    'a minute of silence is running');
  assert.deepEqual(armTargets, [end + QUIET_MS], 'the next transition (running -> quiet) is the armed deadline');

  // Cross the quiet bound with no other event: the armed one-shot rebuilds and the row is now quiet,
  // so the deadline it arms in turn is the stale bound.
  armTargets.length = 0;
  h.setClock(end + QUIET_MS);
  mock.timers.tick(QUIET_MS);
  await settleIoUntil(() => armTargets.includes(end + STALE_MS));
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.status), ['quiet'],
    'at exactly lastActivity + QUIET_MS the row is quiet, not running');
  assert.deepEqual([...new Set(armTargets)], [end + STALE_MS], 'quiet arms the stale bound');
});

// Stale edge: past lastActivity + STALE_MS the row is stale -- there is no transition left to
// arm, so the deadline is the window's own (lastActivityMs + afterMs). The default 1 h window
// would have dropped the row at end+1 h, so this case gives the lead a 12 h window to keep it LISTED.
test('a stale row arms the window deadline, not a status transition', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const twelveHours = 12 * HOUR_MS;
  const root = mkRuntimeFixtureDir();
  const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'live', mtimeMs: end }]);
  const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
  const sessions = new Map([['L', session]]);
  const armTargets = [];
  const h = makeRuntime({
    sessions, buildList: buildNativeSubagentList, nowMs: end + STALE_MS + 1,
    retainMsForLead: () => twelveHours,
    armAt: (target, opts) => { armTargets.push(target); return realArmAt(target, opts); },
  });

  h.runtime.request('L');
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.status), ['stale']);
  assert.deepEqual(armTargets, [end + twelveHours], 'the armed deadline is the window close, not a status transition');
});

test('a done item is listed through end+59 min; the armed one-shot fires at end+1 h and rebuilds it away', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const root = mkRuntimeFixtureDir();
  const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'done', meta: { agentType: 'general-purpose', finished: true }, mtimeMs: end }]);
  const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
  const sessions = new Map([['L', session]]);
  const armTargets = [];
  const h = makeRuntime({
    sessions, buildList: buildNativeSubagentList, nowMs: end + 59 * 60 * 1000,
    armAt: (target, opts) => { armTargets.push(target); return realArmAt(target, opts); },
  });

  h.runtime.request('L');
  await settleIoUntil(() => armTargets.length > 0 && session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.id), ['done'], 'listed at end+59 min');
  assert.deepEqual(armTargets, [end + HOUR_MS], 'exactly one expiry armed, for end+1 h');

  // Cross the deadline: the armed one-shot fires request('L') with no other event.
  h.setClock(end + HOUR_MS);
  mock.timers.tick(HOUR_MS);
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 0);
  assert.deepEqual(session._nativeSubagents.items, [], 'gone at end+1 h, cleared by the expiry rebuild alone');
});

// The native wait is
// the PER-LEAD resolver's value (the lead's project `.ctm.json` `worker.retainMs`), not the 1 h
// constant -- so a project that clears its CTM workers after 2 min clears its native sub-agents then
// too. Same real-fixture/real-timer shape as the case above; the clock is injected, never slept.
test('a per-lead resolver of 2 min lists a done item at end+119 s and the one-shot clears it at end+120 s', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const twoMin = 120_000;
  const root = mkRuntimeFixtureDir();
  const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'done', meta: { agentType: 'general-purpose', finished: true }, mtimeMs: end }]);
  const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
  const sessions = new Map([['L', session]]);
  const armTargets = [];
  const seenLeadIds = [];
  const h = makeRuntime({
    sessions, buildList: buildNativeSubagentList, nowMs: end + 119_000,
    retainMsForLead: (leadId) => { seenLeadIds.push(leadId); return twoMin; },
    armAt: (target, opts) => { armTargets.push(target); return realArmAt(target, opts); },
  });

  h.runtime.request('L');
  await settleIoUntil(() => armTargets.length > 0 && session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.id), ['done'], 'still listed at end+119 s');
  assert.deepEqual(armTargets, [end + twoMin], 'the one-shot is armed at end+2 min, not end+1 h');
  assert.deepEqual(seenLeadIds, ['L'], 'the resolver is asked for THIS lead');

  // Cross the (2 min) deadline: the armed one-shot fires request('L') with no other event.
  h.setClock(end + twoMin);
  mock.timers.tick(twoMin);
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 0);
  assert.deepEqual(session._nativeSubagents.items, [], 'gone at end+2 min, cleared by the expiry rebuild alone');
});

test('with no resolver, or one that returns undefined, the 1 h source default still applies', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  for (const [label, resolver] of [['no resolver', undefined], ['resolver -> undefined', () => undefined]]) {
    const root = mkRuntimeFixtureDir();
    const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'done', meta: { agentType: 'general-purpose', finished: true }, mtimeMs: end }]);
    const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
    const sessions = new Map([['L', session]]);
    const armTargets = [];
    const h = makeRuntime({
      sessions, buildList: buildNativeSubagentList, nowMs: end + 59 * 60 * 1000,
      retainMsForLead: resolver,
      armAt: (target, opts) => { armTargets.push(target); return realArmAt(target, opts); },
    });

    h.runtime.request('L');
    await settleIoUntil(() => armTargets.length > 0 && session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
    assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.id), ['done'], `${label}: listed at end+59 min`);
    assert.deepEqual(armTargets, [end + HOUR_MS], `${label}: the one-shot is armed at end+1 h`);
  }
});

// Wiring: server/init/14.js hands the runtime a per-lead resolver built on the
// delegate-worker module's ONE `.ctm.json` reader (`_retainMsForSession`), so a native sub-agent
// honours the same project knob the CTM worker path does. The runtime takes the resolver as an
// injected dep, so the production binding is pinned here by SOURCE TEXT only -- deliberately NOT by
// requiring delegate-worker: that module drags the whole delegate/db graph into this file's test
// reach (test-reach-lint hubs perf-tracker.js/package.json/github-paths.js). The resolver's own
// behaviour is covered where delegate-worker is already reached --
// tests/worker-retention.test/init/04.js.
test('wiring: server/init/14.js wires the per-lead resolver to the shared delegate-worker reader', () => {
  const init14 = fs.readFileSync(path.join(__dirname, '..', 'server', 'init', '14.js'), 'utf8');
  assert.match(init14, /retainMsForLead:\s*\(leadId\)\s*=>\s*require\('\.\.\/\.\.\/lib\/session-create\/delegate-worker'\)\._retainMsForSession\(/,
    'server/init/14.js wires the runtime to that same shared reader');
});

test('repeated builds keep at most ONE armed expiry timer per lead (each build cancels the previous)', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const target = 1_000_000 + 60_000;
  const arms = [];
  const h = makeRuntime({
    sessions, nowMs: 1_000_000,
    buildList: async () => ({ items: [{ id: 'x1', key: 'claude:x1', provider: 'claude', status: 'done' }], truncated: 0, nextExpiryMs: target }),
    armAt: (t, opts) => { arms.push(t); if (opts.onArm) opts.onArm({ __fake: true }); },
  });
  const realClear = globalThis.clearTimeout;
  let clears = 0;
  // Count ONLY the runtime's own cancellation (it clears the token armAt handed back), never any
  // internal timer bookkeeping the mocked scheduler might do.
  globalThis.clearTimeout = (timer) => { if (timer && timer.__fake) clears += 1; return realClear(timer); };
  try {
    h.runtime.request('L'); await settle();
    h.runtime.request('L'); await settle();
    h.runtime.request('L'); await settle();
  } finally {
    globalThis.clearTimeout = realClear;
  }
  assert.equal(h.runtime._expiryTimersForTests().size, 1, 'one expiry state per lead');
  assert.equal(h.runtime._expiryTimersForTests().get('L').timer.__fake, true, 'the map holds the latest armed timer');
  assert.equal(arms.length, 3, 'each build (re)arms exactly once');
  assert.equal(clears, 2, 'builds 2 and 3 each cancelled the previous timer -- no stacking');
});

test('the reader opens a reader-held done item at end+2 h; after clear() the same key is refused', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const root = mkRuntimeFixtureDir();
  const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'done', meta: { agentType: 'general-purpose', finished: true }, mtimeMs: end }]);
  const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
  const sessions = new Map([['L', session]]);
  const held = new Set(['native:L:claude:done']);
  const h = makeRuntime({
    sessions, buildList: buildNativeSubagentList, nowMs: end + 2 * HOUR_MS,
    getReviewKeys: () => new Set(held),
  });

  h.runtime.request('L');
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.id), ['done'], 'the open reader holds it past the 1 h window');
  const target = h.runtime.resolveReviewTarget('L', 'claude:done');
  assert.ok(target, 'the reader opens the item at end+2 h -- its fence is the clear, not the time window');
  assert.equal(target.transcriptPath, path.join(root, 'S', 'subagents', 'agent-done.jsonl'), 'the reader resolves the item\'s own transcript');

  await h.runtime.clear('L');
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 0);
  assert.equal(h.runtime.resolveReviewTarget('L', 'claude:done'), null, 'at/before clearedAtMs the fence refuses the item');
  assert.deepEqual(session._nativeSubagents.items, [], 'the manual clear drops the reader-held item too');
});

test('after onReviewKeysChanged reports the reader let go, the next build drops the item', async () => {
  const end = Date.parse('2026-11-01T00:00:00.000Z');
  const root = mkRuntimeFixtureDir();
  const transcriptPath = writeClaudeRuntimeFixture(root, [{ id: 'done', meta: { agentType: 'general-purpose', finished: true }, mtimeMs: end }]);
  const session = makeClaudeSession({ sessionToken: 'root-1', _claudeHookTranscriptPath: transcriptPath });
  const sessions = new Map([['L', session]]);
  const held = new Set(['native:L:claude:done']);
  const h = makeRuntime({
    sessions, buildList: buildNativeSubagentList, nowMs: end + 2 * HOUR_MS,
    getReviewKeys: () => new Set(held),
  });

  h.runtime.request('L');
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 1);
  assert.deepEqual((session._nativeSubagents.items || []).map((item) => item.id), ['done'], 'held while the reader is open');

  held.clear();
  h.runtime.onReviewKeysChanged([], ['native:L:claude:done']);
  await settleIoUntil(() => session._nativeSubagents && (session._nativeSubagents.items || []).length === 0);
  assert.deepEqual(session._nativeSubagents.items, [], 'the released item is dropped by the rebuild the hook requested');
});

test('wiring: onReviewKeysChanged maps a native key back to its lead and rebuilds only that lead', async () => {
  const sessions = new Map([['L', makeClaudeSession()]]);
  const h = makeRuntime({ sessions });

  h.runtime.onReviewKeysChanged(['native:L:claude:x1'], []);
  await settle();
  assert.equal(h.buildCalls.length, 1, 'a gained native key rebuilds its lead');

  h.runtime.onReviewKeysChanged(['codex:not-native'], ['native:no-such-lead:claude:y']);
  await settle();
  assert.equal(h.buildCalls.length, 1, 'a non-native key (and a key for an absent lead) starts no build');
});
