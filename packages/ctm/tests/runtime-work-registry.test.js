// @test-inputs: ../server/parts/44-session-payload.js
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { RuntimeWorkRegistry, buildRuntimeWorkSnapshot } = require('../lib/runtime-work-registry');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
// The producer's title fields come from the module-scope `_titleFieldsFor`, which now
// resolves through the payload-site wrapper `resolvePayloadTitleView` — injected into the sandbox
// below, never a stand-in.
const { resolvePayloadTitleView } = require('../lib/session-title/policy');
const { canonicalRowForHash } = require('../lib/session-list-delta');

test('goal continuation admission is exactly-once until consumed', () => {
  const registry = new RuntimeWorkRegistry();
  assert.equal(registry.enqueueGoalContinuation('goal-1', { sessionId: 'ctm-1' }), true);
  assert.equal(registry.enqueueGoalContinuation('goal-1', { sessionId: 'ctm-1' }), false);
  assert.deepEqual(registry.takeGoalContinuations(), [{ goalId: 'goal-1', sessionId: 'ctm-1' }]);
  assert.equal(registry.enqueueGoalContinuation('goal-1', { sessionId: 'ctm-1' }), true);
});

test('runtime work registry tracks Memda turn and shell task lifecycle', () => {
  let now = 1000;
  const persisted = [];
  const db = {
    listRuntimeTasks() { return []; },
    upsertRuntimeTask(task) {
      persisted.push({ ...task });
      return task;
    },
  };
  const registry = new RuntimeWorkRegistry({ db, now: () => now, logger: { warn() {} } });

  registry.startTurn({
    sessionId: 'ctm-1',
    agentSessionId: 'memda-1',
    turnId: 'turn-1',
    prompt: 'review local changes',
    provider: 'openai',
    model: 'gpt-test',
    workerScope: 'memda-daemon',
  });

  registry.applyMemdaProgress({
    sessionId: 'ctm-1',
    agentSessionId: 'memda-1',
    turnId: 'turn-1',
    event: {
      type: 'tool_call',
      id: 'shell-1',
      tool: 'run_shell',
      summary: 'Check status',
      args: { command: 'git status --short' },
    },
  });

  let snapshot = registry.snapshot('ctm-1');
  assert.equal(snapshot.counts.running, 2);
  assert.equal(snapshot.counts.shells, 1);
  assert.equal(snapshot.active.find((task) => task.kind === 'shell').toolName, 'run_shell');

  now = 2000;
  registry.applyMemdaProgress({
    sessionId: 'ctm-1',
    agentSessionId: 'memda-1',
    turnId: 'turn-1',
    event: {
      type: 'tool_result',
      id: 'shell-1',
      summary: 'Done',
      output: ' M app.js',
    },
  });

  snapshot = registry.snapshot('ctm-1');
  assert.equal(snapshot.counts.running, 1);
  assert.equal(snapshot.recent.find((task) => task.taskId.endsWith('shell-1')).kind, 'shell');
  assert.equal(snapshot.recent.find((task) => task.taskId.endsWith('shell-1')).status, 'completed');

  now = 3000;
  registry.completeTurn({ sessionId: 'ctm-1', turnId: 'turn-1', status: 'completed', summary: 'Completed' });
  snapshot = registry.snapshot('ctm-1');
  assert.equal(snapshot.counts.running, 0);
  assert.equal(snapshot.recent.filter((task) => task.status === 'completed').length, 2);
  assert.ok(persisted.length >= 4);
});

test('runtime work registry shows a permission-blocked tool as awaiting_permission, distinct from running', () => {
  let now = 1000;
  const registry = new RuntimeWorkRegistry({ now: () => now, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-perm', turnId: 'turn-p', prompt: 'inspect' });
  registry.applyMemdaProgress({
    sessionId: 'ctm-perm', turnId: 'turn-p',
    event: { type: 'tool_call', id: 'sh-1', tool: 'run_shell', summary: 'Running run_shell', args: { command: 'du -sh x' } },
  });

  // Tool blocks on approval → the SAME task (matched by id) flips to awaiting_permission.
  now = 1100;
  registry.applyMemdaProgress({
    sessionId: 'ctm-perm', turnId: 'turn-p',
    event: { type: 'permission_request', toolCallId: 'sh-1', tool: 'run_shell', permId: 'perm_abc', command: 'mkdir secret && du -sh x', reason: 'needs approval' },
  });
  let snap = registry.snapshot('ctm-perm');
  const tool = snap.tasks.find((t) => t.taskId.endsWith('sh-1'));
  assert.equal(tool.status, 'awaiting_permission', 'tool must be awaiting_permission, not running');
  assert.match(tool.summary, /Awaiting approval/);
  assert.equal(tool.metadata.permId, 'perm_abc');
  assert.ok(tool.controlCaps.includes('approve') && tool.controlCaps.includes('deny'), 'bar gets approve/deny caps');
  // Counted separately from running, and floated to the top of the snapshot.
  assert.equal(snap.counts.awaitingPermission, 1);
  assert.equal(snap.counts.running, 1, 'the turn task still runs; the shell is NOT counted as running');
  assert.equal(snap.tasks[0].status, 'awaiting_permission', 'the approval floats to the top');

  // Approved → back to running; resolves cleanly on the following tool_result.
  now = 1200;
  registry.applyMemdaProgress({
    sessionId: 'ctm-perm', turnId: 'turn-p',
    event: { type: 'permission_resolved', toolCallId: 'sh-1', tool: 'run_shell', permId: 'perm_abc', decision: 'allow' },
  });
  snap = registry.snapshot('ctm-perm');
  const after = snap.tasks.find((t) => t.taskId.endsWith('sh-1'));
  assert.equal(after.status, 'running');
  assert.equal(snap.counts.awaitingPermission, 0);
});

test('runtime work registry does not mint a phantom "tool" task for a bare id-only tool_call', () => {
  const registry = new RuntimeWorkRegistry({ now: () => 1000, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-bare', turnId: 'turn-b', prompt: 'x' });
  // Bare block open — id only, no name yet. Must NOT create a "Running tool" task.
  registry.applyMemdaProgress({ sessionId: 'ctm-bare', turnId: 'turn-b', event: { type: 'tool_call', id: 'tc-9' } });
  let snap = registry.snapshot('ctm-bare');
  assert.equal(snap.tasks.some((t) => t.taskId.endsWith('tc-9')), false, 'no phantom task for the bare event');
  // The named event (same id) creates it cleanly.
  registry.applyMemdaProgress({ sessionId: 'ctm-bare', turnId: 'turn-b', event: { type: 'tool_call', id: 'tc-9', tool: 'read_file', summary: 'Running read_file' } });
  snap = registry.snapshot('ctm-bare');
  const named = snap.tasks.find((t) => t.taskId.endsWith('tc-9'));
  assert.ok(named && named.toolName === 'read_file', 'named event creates the task');
});

test('runtime work registry marks active tasks as stopping before cancellation', () => {
  const registry = new RuntimeWorkRegistry({ now: () => 1000, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-2', turnId: 'turn-2', prompt: 'long task' });
  registry.applyMemdaProgress({
    sessionId: 'ctm-2',
    turnId: 'turn-2',
    event: { type: 'tool_call', id: 'agent-1', tool: 'subagent', summary: 'Delegate work' },
  });

  registry.requestStop('ctm-2');
  const snapshot = registry.snapshot('ctm-2');
  assert.equal(snapshot.counts.running, 2);
  assert.equal(snapshot.active.every((task) => task.status === 'stopping'), true);
});

test('runtime work registry treats blocked Memda turns as terminal', () => {
  const registry = new RuntimeWorkRegistry({ now: () => 1000, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-3', turnId: 'turn-3', prompt: 'fix app' });
  registry.applyMemdaProgress({
    sessionId: 'ctm-3',
    turnId: 'turn-3',
    event: { type: 'tool_call', id: 'read-1', tool: 'read_file', summary: 'Read app' },
  });

  registry.completeTurn({
    sessionId: 'ctm-3',
    turnId: 'turn-3',
    status: 'blocked',
    summary: 'coding_task_finished_without_changes',
  });

  const snapshot = registry.snapshot('ctm-3');
  assert.equal(snapshot.counts.running, 0);
  assert.equal(snapshot.recent.every((task) => task.status === 'blocked'), true);
});

test('runtime work registry does not count stale active markers as running work', () => {
  let now = 1000;
  const registry = new RuntimeWorkRegistry({ now: () => now, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-stale', turnId: 'turn-stale', prompt: 'old task' });

  now += 3 * 60 * 60 * 1000;
  const snapshot = registry.snapshot('ctm-stale');
  assert.equal(snapshot.counts.running, 0);
  assert.equal(snapshot.active.length, 0);
  assert.equal(snapshot.recent.length, 1);
  assert.equal(snapshot.recent[0].status, 'stopped');
  assert.equal(snapshot.recent[0].metadata.staleActiveMarker, true);
});

test('runtime work registry never retires a valid permission wait by execution age', () => {
  let now = 1000;
  const registry = new RuntimeWorkRegistry({ now: () => now, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-parked', turnId: 'turn-parked', prompt: 'needs approval' });
  registry.applyMemdaProgress({
    sessionId: 'ctm-parked', turnId: 'turn-parked',
    event: {
      type: 'permission_request', toolCallId: 'shell-parked', tool: 'run_shell',
      permId: 'perm_parked', command: 'rm scratch.txt', reason: 'needs approval',
      executionPhase: 'awaiting_permission', turnOpen: true, activeExecution: false,
      clock: { activeElapsedMs: 2500, approvalWaitMs: 0, remainingTurnMs: 1000, revision: 4 },
    },
  });

  now += 3 * 60 * 60 * 1000;
  const snapshot = registry.snapshot('ctm-parked');
  const parked = snapshot.tasks.find((task) => task.taskId.endsWith('shell-parked'));
  assert.equal(parked.status, 'awaiting_permission');
  assert.equal(parked.metadata.executionPhase, 'awaiting_permission');
  assert.equal(parked.metadata.activeExecution, false);
  assert.equal(snapshot.counts.awaitingPermission, 1);
});

test('requestStop with a turnId only flips that turn, not stale tasks from prior turns', () => {
  let now = 1000;
  const registry = new RuntimeWorkRegistry({ now: () => now, logger: { warn() {} } });
  // A leftover task from an earlier turn that never completed.
  registry.startTurn({ sessionId: 'ctm-scope', turnId: 'turn-old', prompt: 'old work' });
  now += 60 * 1000;
  registry.startTurn({ sessionId: 'ctm-scope', turnId: 'turn-new', prompt: 'new work' });

  registry.requestStop('ctm-scope', { turnId: 'turn-new' });

  const snapshot = registry.snapshot('ctm-scope');
  const byTurn = Object.fromEntries(snapshot.tasks.map((t) => [t.turnId, t.status]));
  assert.equal(byTurn['turn-new'], 'stopping');
  assert.notEqual(byTurn['turn-old'], 'stopping');
});

test('a stopping task that never completes ages out of the snapshot instead of pinning "Stopping"', () => {
  let now = 1000;
  const registry = new RuntimeWorkRegistry({ now: () => now, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-zombie', turnId: 'turn-z', prompt: 'hung work' });
  registry.requestStop('ctm-zombie');

  // Stop never completes. After the stopping-stale window the task must be
  // demoted to a terminal status (visible briefly as recent)...
  now += 11 * 60 * 1000;
  let snapshot = registry.snapshot('ctm-zombie');
  assert.equal(snapshot.counts.running, 0);
  assert.equal(snapshot.active.length, 0);
  assert.equal(snapshot.recent.length, 1);
  assert.equal(snapshot.recent[0].status, 'stopped');

  // ...and after the recent-completed window it must leave the snapshot
  // entirely (the old bug kept raw status 'stopping' forever, pinning the
  // work bar to "Stopping").
  now += 6 * 60 * 1000;
  snapshot = registry.snapshot('ctm-zombie');
  assert.equal(snapshot.tasks.length, 0);
  assert.equal(snapshot.recent.length, 0);
});

test('read-only work snapshots apply the stopping stale window without mutating storage', () => {
  const updatedAt = 1000;
  const snapshot = buildRuntimeWorkSnapshot('ctm-readonly-zombie', [{
    taskId: 'task-readonly-zombie', ctmSessionId: 'ctm-readonly-zombie', turnId: 'turn-z',
    kind: 'turn', label: 'Hung work', status: 'stopping', startedAt: updatedAt, updatedAt,
  }], { now: updatedAt + (11 * 60 * 1000) });
  assert.equal(snapshot.counts.running, 0);
  assert.equal(snapshot.active.length, 0);
  assert.equal(snapshot.recent[0].status, 'stopped');
  assert.equal(snapshot.recent[0].metadata.staleAfterMs, 10 * 60 * 1000);
});

test('stale running markers also age out of the snapshot after demotion', () => {
  let now = 1000;
  const registry = new RuntimeWorkRegistry({ now: () => now, logger: { warn() {} } });
  registry.startTurn({ sessionId: 'ctm-stale-2', turnId: 'turn-s2', prompt: 'old task' });

  now += 3 * 60 * 60 * 1000;
  let snapshot = registry.snapshot('ctm-stale-2');
  assert.equal(snapshot.recent.length, 1);

  now += 6 * 60 * 1000;
  snapshot = registry.snapshot('ctm-stale-2');
  assert.equal(snapshot.tasks.length, 0);
});

test('request-safe summary skips cold DB hydration without poisoning later snapshots', () => {
  let hydrationCalls = 0;
  const registry = new RuntimeWorkRegistry({
    db: {
      listRuntimeTasks() {
        hydrationCalls += 1;
        return [{
          taskId: 'task-hydrated',
          ctmSessionId: 'ctm-request-safe',
          kind: 'tool',
          label: 'Hydrated task',
          status: 'running',
          startedAt: 900,
          updatedAt: 900,
        }];
      },
    },
    now: () => 1000,
    logger: { warn() {} },
  });

  const requestSafe = registry.summary('ctm-request-safe', { hydrate: false });
  assert.equal(hydrationCalls, 0);
  assert.equal(requestSafe.running, 0);

  const hydrated = registry.summary('ctm-request-safe');
  assert.equal(hydrationCalls, 1);
  assert.equal(hydrated.running, 1);
});

test('boot interruption retires durable turn tasks without cold main-thread hydration', async () => {
  let hydrationCalls = 0;
  const retired = [];
  const registry = new RuntimeWorkRegistry({
    db: {
      listRuntimeTasks() {
        hydrationCalls += 1;
        throw new Error('cold hydration must not run during the boot sweep');
      },
      completeRuntimeTasksForTurn(sessionId, turnId, patch) {
        retired.push({ sessionId, turnId, patch });
        return Promise.resolve(2);
      },
    },
    now: () => 5000,
    logger: { warn() {} },
  });

  const result = registry.retireTurnWithoutHydration({
    sessionId: 'ctm-boot',
    turnId: 'turn-open',
    status: 'stopped',
    summary: 'Interrupted by CTM restart',
  });
  await result.persisted;

  assert.equal(hydrationCalls, 0);
  assert.deepEqual(retired, [{
    sessionId: 'ctm-boot',
    turnId: 'turn-open',
    patch: {
      status: 'stopped',
      summary: 'Interrupted by CTM restart',
      updatedAt: 5000,
      completedAt: 5000,
    },
  }]);
});

// The browser sends
// the CTM session id as codingRunId, but Memda's CodingRunController keys
// activeRuns/inputQueues by the per-turn runtimeTurnId. The snapshot must surface
// that id so the client can send the one Memda actually recognizes.
test('runtime work snapshot surfaces the active turn\'s runtimeTurnId, not the CTM session id', () => {
  const registry = new RuntimeWorkRegistry({ db: null, now: () => 1000, logger: { warn() {} } });

  // No active turn yet: nothing to steer, so no id.
  assert.equal(registry.snapshot('ctm-1').runtimeTurnId, '');

  registry.startTurn({
    sessionId: 'ctm-1',
    agentSessionId: 'memda-1',
    turnId: 'runtime-turn-abc',
    prompt: 'fix the bug',
    provider: 'openai',
    model: 'gpt-test',
  });
  registry.applyMemdaProgress({
    sessionId: 'ctm-1',
    agentSessionId: 'memda-1',
    turnId: 'runtime-turn-abc',
    event: { type: 'tool_call', id: 'shell-1', tool: 'run_shell', args: { command: 'ls' } },
  });

  const snapshot = registry.snapshot('ctm-1');
  assert.notEqual(snapshot.runtimeTurnId, 'ctm-1');
  assert.equal(snapshot.runtimeTurnId, 'runtime-turn-abc');

  registry.completeTurn({ sessionId: 'ctm-1', turnId: 'runtime-turn-abc', status: 'completed' });
  assert.equal(registry.snapshot('ctm-1').runtimeTurnId, '', 'a finished turn must not leave a stale steer target');
});


// The real row producer and registry have independently advancing clocks. Execute the complete
// shipped producer, replacing only unrelated collaborators; no server, DB or wall-time wait.
function buildClockTestRow(registry, rowAt, lightweight) {
  const source = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '44-session-payload.js'), 'utf8');
  const body = extractFunctionSource(source, '_sessionPayload').text;
  const titleFields = extractFunctionSource(source, '_titleFieldsFor').text;
  let rowClockReads = 0;
  const fileInfo = () => ({});
  const session = { id: 'projection-clock', type: 'pty', createdAt: 1000,
    lastActivity: 1000, _surfacePreferenceLoaded: true, _workerFailureLoaded: true };
  const sandbox = {
    session, options: { lightweight }, path,
    _ownerQuestionsSpread: () => ({}), // The owner-question store is an unrelated collaborator here
    _pendingGrantsSpread: () => ({}), // The pending-grant store is an unrelated collaborator here
    resolvePayloadTitleView, // `_titleFieldsFor`'s payload-site resolver, shipped not stubbed
    Date: class RowDate extends Date { static now() { rowClockReads += 1; return rowAt; } },
    S: {
      runtimeWorkRegistry: registry,
      normalizeAgentType: () => 'shell', detectAgentType: () => 'shell',
      getAgentCapabilities: () => ({ surfaces: [] }),
      restoreRuntime: { restoreStartingActive: () => false },
      _workspaceTrackingRuntime: { snapshot: () => null, gitSnapshot: () => null, landingView: () => null },
      projectSessionWorkspaceTracking: () => null, workspaceTrackingCompatibility: () => null,
      isMemdaOwnedSession: () => false, _approvalAttentionFrame: () => null,
      statusRuntime: { rowFields: () => ({}) }, waitProjection: () => null, normalizeStoreTurns: () => [],
    },
    pactiveSession: {
      _cachedActiveSessionFileInfo: fileInfo, _activeSessionFileInfo: fileInfo,
      _activeAgentSessionsForPayload: () => [], _sessionActivityIso: () => null,
      _activeSessionTitlePayload: () => ({ title: 'Clock fixture' }),
    },
    recentSession: { _apiAgentSessionIds: () => [] },
    markServer: {
      _serverObservedTimeMs: value => Number(value) || 0,
      _memdaPendingPermissionProjection: () => null,
      _standupLiveStatusWithReasonForSession: () => ({ status: 'idle', verdict: null }),
      _sessionHasOpenTurn: () => false, _activeTurnObservedMs: () => 0, _sessionPhaseProjection: () => null,
    },
    completeRestore: {
      _isRestoreInterruptedSession: () => false, _isServerWaitingForInput: () => false,
      _sessionAttentionMarkers: () => ({ dismissedAt: 0, dismissedInputAt: 0, lastInputAt: 0, active: false }),
    },
    remoteTerminal: { _isLiveTerminalSession: () => false },
    phandleKill: { _sessionWorktreeStatusPayload: () => null, _sessionWorkspaceBindingPayload: () => null },
    apiInstance: { _sessionOwnershipProjection: () => null },
    fireResume: { getSessionResumeBlocked: () => null },
    recordRuntime: { _remoteTerminalAgentType: () => 'shell' },
    resumeLifecycle: { _resumeLifecycleWireState: () => null },
    indexModel: { _sessionTokenSummary: () => null },
  };
  const row = vm.runInNewContext(`${body}\n${titleFields}\n_sessionPayload(session, options);`, sandbox);
  assert.equal(rowClockReads, 1, 'the row producer captures its clock once');
  return row;
}

test('runtime snapshots honor one projection clock without replacing task event timestamps', () => {
  let reads = 0;
  const registry = new RuntimeWorkRegistry({ now: () => 30_000 + (++reads * 13) });
  registry.startTurn({ sessionId: 'projection-clock', turnId: 'clock-turn', prompt: 'Inspect' });
  const eventAt = [...registry.sessions.get('projection-clock').values()][0].updatedAt;
  reads = 0;
  const snapshot = registry.snapshot('projection-clock', { hydrate: false, now: 40_000 });
  assert.equal(snapshot.updatedAt, 40_000);
  assert.equal(snapshot.tasks[0].updatedAt, eventAt, 'a task stamp is event truth, not the projection clock');
  assert.equal(reads, 0, 'an explicit projection does not read an unrelated clock');
  assert.equal(registry.summary('projection-clock', { hydrate: false, now: 0 }).updatedAt, 0,
    'zero is a finite injected clock, not a request to read Date.now');
  assert.equal(reads, 0);
  for (const now of [undefined, NaN, Infinity, 'not a clock']) {
    const prior = reads;
    const fallback = registry.snapshot('projection-clock', { hydrate: false, now });
    assert.equal(reads, prior + 1, 'an absent/nonfinite clock retains the existing registry clock');
    assert.equal(fallback.updatedAt, 30_000 + reads * 13);
    assert.equal(fallback.tasks[0].updatedAt, eventAt);
  }
});

test('real list and broadcast rows use the row clock for both runtime-work aliases', () => {
  let registryClockReads = 0;
  const registry = new RuntimeWorkRegistry({ now: () => 1000 + (++registryClockReads * 13) });
  registry.startTurn({ sessionId: 'projection-clock', turnId: 'clock-turn', prompt: 'Inspect' });
  const eventAt = [...registry.sessions.get('projection-clock').values()][0].updatedAt;
  registryClockReads = 0;
  const summaryCalls = [];
  const summary = registry.summary.bind(registry);
  registry.summary = (id, options) => { summaryCalls.push({ ...options }); return summary(id, options); };
  const rows = [buildClockTestRow(registry, 10_000, true), buildClockTestRow(registry, 20_000, false)];
  rows.forEach((row, index) => {
    const rowAt = (index + 1) * 10_000;
    assert.equal(row.liveStatusAt, rowAt);
    assert.equal(row.runtimeWork.updatedAt, rowAt);
    assert.equal(row.runtime_work.updatedAt, rowAt);
    assert.equal(row.runtimeWork, row.runtime_work, 'both spellings share the same projection');
    assert.equal(row.runtimeWork.running, 1);
    assert.deepEqual(summaryCalls[index], { hydrate: index === 1, now: rowAt },
      'request hydration policy is preserved while forwarding the captured row clock');
  });
  assert.equal(registryClockReads, 0, 'neither payload path samples the registry projection clock again');
  const canonical = rows.map(row => JSON.parse(JSON.stringify(canonicalRowForHash(row))));
  assert.deepEqual(canonical[0], canonical[1], 'identical facts built on two clocks have identical canonical rows');
  const snapshot = registry.snapshot('projection-clock', { hydrate: false, now: 20_000 });
  assert.equal(snapshot.tasks[0].updatedAt, eventAt, 'building rows never rewrites a genuine event stamp');
});
