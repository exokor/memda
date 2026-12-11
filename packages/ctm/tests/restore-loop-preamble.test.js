'use strict';

// On every boot the restore loop's
// `_restoreSessionsAsync` opened with `await _refreshLaunchReadiness()` — a maintenance-only
// refresh (CLI/codex-config rollout index warmup) with no bearing on what the loop needs to
// classify/restore a startup task. The loop did not call
// `listStartupTasks()` (and so never printed "Restoring N session(s)") until that refresh timed
// out at 15s. Fix: fire-and-forget the refresh so the loop's own work starts immediately.
//
// This test vm-slices `_restoreSessionsAsync` out of server.js (same pattern as
// tests/terminal-bootstrap-rebootstrap-keeps-authority.test.js), stubs `_refreshLaunchReadiness`
// to a promise that never resolves, and checks explicit list/refresh signals and
// their order — startup discovery must not be gated behind the hung refresh.
//
// The server.js path is overridable via CTM_TEST_SERVER_JS_PATH so this file can be re-run,
// unmodified, against a pre-fix copy of server.js to capture RED.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { waitFor } = require('../../../tools/wait-for');
const { createNativeWorkspaceActivityIngress } = require('../lib/native-workspace-activity-ingress');
// The two pure selected-identity gates are the REAL module exports. The vm-sliced loop must agree with the
// extracted linker on exactly one implementation of "does this live binding conflict with the
// selection" and "does this resolution still name the selection" -- re-typing either here would let
// the two copies drift apart, which is the failure these tests exist to catch.
const {
  liveSessionConflictsWithSelectedCodexIdentity: _liveSessionConflictsWithSelectedCodexIdentity,
  codexLinkMatchesSelectedIdentity: _codexLinkMatchesSelectedIdentity,
} = require('../lib/codex-restore-linker');
// The deferred-restore slice validates a supplied launch plan through the runtime's own
// pure `suppliedPlanGeneration`. The fixture injects the REAL runtime (see deferredRestoreRunner),
// so this dependency is the module itself -- never a re-typed validator.
const { createCodingSessionGenerationRuntime } = require('../lib/coding-session-generation-runtime');

const SERVER_JS_PATH = process.env.CTM_TEST_SERVER_JS_PATH
  || path.join(__dirname, '..', 'server.js');
// A source read built from a path goes through the logical-source reader;
// an unsplit file (or an override outside the repo) still reads as the plain file.
const readRepoSource = (absPath) => require('./helpers/source-slice').readLogicalSource(
  path.relative(path.resolve(__dirname, '..', '..', '..'), absPath).split(path.sep).join('/'));
const server = readRepoSource(SERVER_JS_PATH);

function sliceFunction(source, name) {
  let start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `missing function ${name}`);
  if (source.slice(Math.max(0, start - 6), start) === 'async ') start -= 6;
  const paramsOpen = source.indexOf('(', start);
  let paramsDepth = 0;
  let paramsClose = -1;
  for (let index = paramsOpen; index < source.length; index += 1) {
    if (source[index] === '(') paramsDepth += 1;
    if (source[index] === ')') {
      paramsDepth -= 1;
      if (paramsDepth === 0) {
        paramsClose = index;
        break;
      }
    }
  }
  assert.notEqual(paramsClose, -1, `unterminated parameters for ${name}`);
  const brace = source.indexOf('{', paramsClose);
  let depth = 0;
  for (let index = brace; index < source.length; index += 1) {
    if (source[index] === '{') depth += 1;
    if (source[index] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, index + 1);
    }
  }
  throw new Error(`unterminated function ${name}`);
}

const pendingTimers = new Set();

test.afterEach(() => {
  for (const timer of pendingTimers) clearTimeout(timer);
  pendingTimers.clear();
});

function buildHarness({ hangLaunchReadiness, tasks = [], codex = false, agentType = codex ? 'codex' : null, choice = null, cwdChoice = { changed: false }, selectionError = null, skipEarlyAdopt = false, classify = null, preBound = null, ensureCodexLink = null, linkedSources = [], startupReadFailure = null }) {
  const sessions = new Map();
  const calls = { startupReadAttempts: 0, emptyRestoreReasons: [], clearedIdentities: [], listStartupTasks: false, broadcastToAll: [], order: [], codexLink: [], selection: [], invalidDeleted: [], interruption: [], startupFallback: [], spawn: [], stampedWorkerMarkers: [] };
  const mark = (name) => calls.order.push(name);
  let listCalled, refreshReached, interruptionReached, bindingReached, restoreFinished;
  const signals = {
    listCalled: new Promise((resolve) => { listCalled = resolve; }),
    refreshReached: new Promise((resolve) => { refreshReached = resolve; }),
    interruptionReached: new Promise((resolve) => { interruptionReached = resolve; }),
    bindingReached: new Promise((resolve) => { bindingReached = resolve; }),
    restoreFinished: new Promise((resolve) => { restoreFinished = resolve; }),
  };

  const dbModule = {
    listStartupTasks() {
      calls.startupReadAttempts += 1;
      calls.listStartupTasks = true; mark('listStartupTasks'); listCalled();
      const failure = startupReadFailure?.(calls.startupReadAttempts);
      if (failure) throw failure;
      return tasks.map((t) => ({ ...t }));
    },
    getSetting() { return undefined; },
    setSetting() {},
    findSessionsMissingStartupTask() { return []; },
    addSessionDiagnostic() {},
    clearScrollbackIdentities: async () => { calls.clearedIdentities.push(true); },
    cleanupOrphanScrollbackIdentities: async () => {},
    getDomainDb() { return {}; },
    deleteAgentSessionForCtm: async (...args) => { calls.invalidDeleted.push(args); return null; },
    updateStartupTaskCwd: async () => { mark('updateStartupCwd'); },
    // The restore loop's own catch records a fallback startup task when a task genuinely fails to
    // restore. It is a real production dependency (not a stand-in for a missing one): the normal
    // path never reaches it, and the tests assert `calls.startupFallback` stays empty there.
    addStartupTask(...args) { calls.startupFallback.push(args); },
  };

  const context = {
    _ownerRecovery: { beforeRestore: async () => {}, afterAdopt: async () => {}, protectsSession: () => false },
    _reconcileAgentBundleDrift: async () => ({}), // agent-bundle drift: a no-op here; the reconciler has its own tests
    module: { exports: null },
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms) => {
      const timer = setTimeout(fn, ms);
      pendingTimers.add(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      pendingTimers.delete(timer);
      clearTimeout(timer);
    },
    Date,
    fs,
    path,
    Math,
    Number,
    Promise,

    // The real exported gates, injected as vm dependencies instead of being
    // sliced out of server.js as private copies.
    _codexLinkMatchesSelectedIdentity,
    _liveSessionConflictsWithSelectedCodexIdentity,


    // Under test.
    _refreshLaunchReadiness: hangLaunchReadiness
      ? () => { mark('refreshLaunchReadiness'); refreshReached(); return new Promise(() => {}); } // never resolves/rejects
      : async () => { mark('refreshLaunchReadiness'); refreshReached(); },

    // Preamble deps — resolve trivially so the test reaches (or would reach, pre-fix, after
    // 15s) the listStartupTasks() call without exercising unrelated behavior.
    _restoreAdmission: { markTierAActive() {}, markTierADrained() {} },
    _auditRelinkOffThread: async () => { mark('auditRelink'); return null; },
    applyRelinkRepairBatches: async () => ({ fixed: 0, actions: [] }),
    DB_OWNER_PAYLOAD_LIMITS: { relinkAuditTabs: 50 },
    _runCtmDbWorkerOp: async () => ({}),
    _orderStartupTasksForRestore: (tasks) => tasks,
    hiddenWorkerReconcile: require('../lib/session-create/hidden-worker-reconcile'),
    bootRestore: require('../lib/boot-restore-state'),
    dbModule,
    _restoreWindowVerdict: { fillRestorePendingIds() {}, clearAtRestoreEnd() {} },
    MEMDA_ACTIVITY_RECENCY_ENABLED: false,
    _memdaTranscriptPathForSession: () => '',
    RESTORE_MISSING_STARTUP_TASK_DIAGNOSTIC_CAP: 4,
    _detachOwnerMutation: (name, cb) => cb(),
    // `_linkedNativeSourcePath` is now a thin server wrapper (sliced from the real
    // server below) that delegates to this REAL production ingress factory. The factory reads the
    // live SessionStream's CURRENT link for one exact CTM <-> provider pair through its
    // `getSessionStream` dependency — same narrow frozen
    // `{ctmSessionId, providerSessionId, filePath}` shape as the production `getLinkedSource`; an
    // unconfigured/wrong pair resolves to null, so the restore path falls back to the real
    // off-thread resolver. The remaining dependencies are unreachable on this path and are safe
    // no-ops here. No filesystem or temp transcript.
    ingress: createNativeWorkspaceActivityIngress({
      getSession: () => null,
      findLiveSessionByAnyId: () => null,
      getSessionStream: () => ({
        getLinkedSource(ctmSessionId, providerSessionId) {
          const ctm = String(ctmSessionId || '');
          const provider = String(providerSessionId || '');
          if (!ctm || !provider) return null;
          const hit = linkedSources.find((entry) => entry
            && String(entry.ctmSessionId) === ctm
            && String(entry.providerSessionId) === provider
            && typeof entry.filePath === 'string' && entry.filePath);
          return hit
            ? Object.freeze({ ctmSessionId: ctm, providerSessionId: provider, filePath: hit.filePath })
            : null;
        },
      }),
      recordSessionDiagnostic: () => {},
      scheduleBranchRecheck: () => {},
      observeNativeActivity: () => Promise.resolve({ accepted: true }),
    }),
    _cacheSessionOwnershipProjection() { mark('cacheOwnership'); },
    _hydrateCanonicalAgentEventCaches: async () => { mark('hydrate'); },
    _recordRuntimeSessionLifecycle() {},
    _serverStartedAt: Date.now(),
    _resumeShadowAfterBoot(reason) { calls.emptyRestoreReasons.push(reason); },
    broadcastToAll: (msg) => { calls.broadcastToAll.push(msg); if (msg && msg.type === 'server-ready') { mark('server-ready'); restoreFinished(); } },
    _restoreInProgress: false,
    _restoreCompletedAt: 0,
    _standupExpectedSessionCount: 0,
    _schedulePostRestoreHarvest() {},

    // Rest-of-loop deps — unreachable with an empty startup-task list (early return), kept
    // only so the sliced source has no dangling references if control ever reaches them.
    _prebuildRestoreProjectsIndex: async () => { mark('projectsIndex'); },
    detectAgentType: () => agentType,
    normalizeAgentType: (x) => x,
    canResumeAgent: () => agentType !== null,
    _mainTranscriptReads: { prepareRestoreSelection: async (task, agentType) => {
      calls.selection.push({ task, agentType });
      if (selectionError) throw selectionError;
      return { choice: choice || (codex ? {
        source: 'agent_sessions',
        agentSessionId: 'thread-1',
        resumeSessionId: 'thread-1',
        args: ['resume', 'thread-1'],
        row: { jsonl_path: '/tmp/x/rollout-thread-1.jsonl' },
        invalidAgentSessionIds: [],
      } : { args: [] }), cwdChoice };
    } },
    resolveRestoreArgsFromAgentSessions: () => { mark('syncRestoreArgs'); return choice || (codex ? {
      source: 'agent_sessions', agentSessionId: 'thread-1', resumeSessionId: 'thread-1', args: ['resume', 'thread-1'],
      row: { jsonl_path: '/tmp/x/rollout-thread-1.jsonl' }, invalidAgentSessionIds: [],
    } : { args: [] }); },
    // The Codex link branch rebuilds launch args only through this spec; a deterministic spec makes
    // the launched resume target observable (the production spec is the real CLI resume args).
    getResumeSpec: (agentType, resumeSessionId) => ({ args: ['resume', resumeSessionId] }),
    // The boot loop's post-resolution publication rebuilds the launch args
    // through the REAL session-restore helper -- the same one production imports at module scope.
    // Without it the boot loop throws a ReferenceError on a target-consistent resolution, and the
    // per-task catch swallows it before any startup-pointer publication (the pinned order below).
    resolveCodexLinkRestoreArgs: require('../lib/session-restore').resolveCodexLinkRestoreArgs,
    _isKnownCodexThreadId: () => true,
    resolveRestoreCwdFromAgentSession: () => { mark('syncRestoreCwd'); return cwdChoice; },
    _startupWorktreePathForCwd: () => null,
    serverConfig: { HOME: '/tmp', CLAUDE_CONFIG_DIR: '' },
    _persistStartupTaskAgentResume() { mark('persistAgentResume'); },
    _projectDirFromAgentRow: (row) => require('node:path').dirname(row.jsonl_path),
    rowCursorRegistry: { remove() {} },
    prebuildCodexRolloutIndex: async () => { mark('codexIndex'); },
    _reloadWorkerSessionMarkersAtBoot() { mark('reloadWorkerMarkers'); },
    _reconcileSurvivingHostsForRestore: async (list) => {
      mark('reconcile');
      const aliveHostIndex = new Map(list.map((t) => [t.session_id, { record: { hostId: `h-${t.session_id}` } }]));
      return { aliveHostIndex: tasks.length ? aliveHostIndex : new Map(), hostRecordsById: new Map() };
    },
    errorSink: { report() {} },
    _restoreSpawnGapMs: () => 3000,
    _perfWrap: (name, fn) => fn,
    _adoptedHostDials: { clear() {} },
    _invalidateRecentSessionsCache() {},
    broadcastSessionList() {},
    _sampleLifecycleResources: async () => {},
    _autoResumeDeferredSessions() {},
    telemetry: { track() {} },
    recordSessionDiagnostic() {},
    classifyStartupTaskRestore: classify || ((task, ordinal, fast, aliveIndex) => (aliveIndex && aliveIndex.has(task.session_id) ? 'adopt' : 'eager')),
    _isPrimaryInstance: true,
    RESTORE_FAST_SESSION_COUNT: 0,
    RESTORE_DEFERRED_PLACEHOLDER_GAP_MS: 0,
    _adoptStartupTaskSession: async (task) => {
      mark(`adopt:${task.session_id}`);
      // skipEarlyAdopt: the pre-loop (early) adoption fails once, so the restore loop itself adopts.
      if (skipEarlyAdopt && !calls.order.includes('earlyAdoptSkipped')) { mark('earlyAdoptSkipped'); return null; }
      const session = { id: task.session_id, ...(preBound || {}) };
      sessions.set(task.session_id, session);
      mark(`announce:${task.session_id}`); // the real function announces (_announceRestoredSessionLive) before returning
      return session;
    },
    _recordHostAdoptionOutcome() {},
    _hostAdoptionRollup: { markRestoreStarted() {} }, hostHealth: {}, _hostHandoffOrchestrator: { runUpgradePendingHandoffs: async () => [] },
    evacuateStalledAdoptedHosts: () => new Set(), _evacuateStalledHost: async () => 'evacuated', // globals the sliced upgrade pass reads
    sessionHostManager: { releasePreDialed() {}, dialHostState: async () => ({ ok: false, reason: 'pid-dead' }), ownsHostId: () => false, shutdownSession: async () => true, hostCompatibility: new Map() },
    _restartOutcomeTruth: { recordAdoptFallback() {}, recordEagerRevive() {}, appendRestoreCompleteLedger() {}, recordReconcileNonAdopt() { return 'stale-record'; }, recordCrashCapRows() {}, recordLingerEntered() {} },
    _bootBuildSha: 'test-sha',
    _hostAdoptionMetricsSummary: () => ({}),
    // Both restore branches wait for the proxy's adoption
    // decision before ledgering restore_complete; no proxy runs in this sandbox, so the wait answers false.
    oauthProxySupervisor: { waitForHealth: async () => false },
    // Records the id of the ACTUAL session object production hands to the marker stamp. The
    // codex-unavailable boot site creates its placeholder, seeds the selected identity onto it and
    // stamps that same object -- a fact only the EXECUTED boot flow can show (tests/restore-
    // prepare-retry.test.js no longer pins the source spelling of that call).
    _stampWorkerMarkers(session) { calls.stampedWorkerMarkers.push(session && session.id); },
    // Mirrors the production placeholder's retention contract: the retained restore task carries
    // the selected Codex target into the deferred retry.
    _createDeferredRestoreSession(task, restoreArgs) {
      mark('createDeferred');
      const session = { id: task.session_id, args: restoreArgs, _restoreDeferred: true, _restoreTask: { ...task, args: restoreArgs } };
      sessions.set(task.session_id, session);
      return session;
    },
    _broadcastRestoreSessionList() {},
    _detectRestoreInterruptionOffThread: async (input) => { calls.interruption.push(input); interruptionReached(); return { interrupted: false }; },
    gateRestoreInterruption: (result) => result,
    _prevBootShutdownMarker: null, RESTORE_INTERRUPTION_STALE_MS: 300000,
    _signalRestoreBinding: () => bindingReached(),
    _ensureCodexThreadLinkOffThread: async (id, source, opts = {}) => {
      // Copied into this realm: the target object is built inside the vm context, and
      // deepStrictEqual compares prototypes.
      const target = opts.selectedIdentity;
      calls.codexLink.push({ id, source, ...(target ? { selectedIdentity: {
        agentSessionId: target.agentSessionId, resumeSessionId: target.resumeSessionId,
      } } : {}) });
      mark('codexLink');
      return ensureCodexLink ? ensureCodexLink(id, source, opts) : {};
    },
    handleCreatePrepared: async (ws, payload) => { calls.spawn.push(payload); mark('spawn'); },
    sessions,
    parseSessionStartMs: () => 0,
    _queueRestoredScrollbackForSession: async () => 0,
  };
  vm.createContext(context);

  const source = [
    sliceFunction(server, '_linkedNativeSourcePath'),
    sliceFunction(server, '_seedCodexBindingFromRestoreChoice'),
    'const _realRestoreBinding = _seedCodexBindingFromRestoreChoice; _seedCodexBindingFromRestoreChoice = function(...args) { const result = _realRestoreBinding(...args); _signalRestoreBinding(); return result; };',
    sliceFunction(server, '_restoreSessionsAsync'),
    'module.exports = { _restoreSessionsAsync };',
  ].join('\n\n');

  vm.runInContext(source, context);

  return { ...context.module.exports, calls, sessions, signals };
}

test('boot preamble does not block listStartupTasks() on a hung launch-readiness refresh', async () => {
  const harness = buildHarness({ hangLaunchReadiness: true });

  const restore = harness._restoreSessionsAsync();
  await Promise.race([harness.signals.refreshReached, restore]);
  assert.strictEqual(harness.calls.listStartupTasks, true, 'startup discovery precedes the unresolved maintenance refresh');
  await harness.signals.listCalled;
  assert.ok(harness.calls.order.indexOf('listStartupTasks') < harness.calls.order.indexOf('refreshLaunchReadiness'));
  await restore;
});

test('restore loop prepares selection off-thread once and preserves healed file_size when applying cwd choice', async () => {
  const choice = { source: 'agent_sessions', agentSessionId: 'thread', resumeSessionId: 'thread', args: ['resume', 'thread'], row: { jsonl_path: '/tmp/x/thread.jsonl', file_size: 640 }, invalidAgentSessionIds: [] };
  const h = buildHarness({ tasks: [{ session_id: 's', cmd: 'codex', args: ['old'], cwd: '/old', file_size: 2 }], codex: true,
    choice, cwdChoice: { changed: true, cwd: '/new' } });
  await h._restoreSessionsAsync();
  await h.signals.interruptionReached;
  assert.equal(h.calls.selection.length, 1);
  assert.equal(h.calls.order.includes('syncRestoreArgs'), false);
  assert.equal(h.calls.order.includes('syncRestoreCwd'), false);
  assert.equal(h.calls.interruption[0].task.file_size, 640);
  assert.equal(h.calls.interruption[0].task.cwd, '/new');
  assert.ok(h.calls.order.includes('updateStartupCwd'));
});

test('unavailable restore selection preserves startup arguments and cannot delete an identity row', async () => {
  const h = buildHarness({ tasks: [{ session_id: 's', cmd: 'codex', args: ['saved'], cwd: '/old', file_size: 2 }], codex: true,
    selectionError: Object.assign(new Error('worker unavailable'), { code: 'READ_POOL_UNAVAILABLE', statusCode: 503 }),
    choice: { source: 'agent_sessions', agentSessionId: 'wrong', resumeSessionId: 'wrong', args: ['wrong'], row: { jsonl_path: '/tmp/x/wrong', file_size: 900 }, invalidAgentSessionIds: ['invalid'] } });
  await h._restoreSessionsAsync();
  await h.signals.interruptionReached;
  assert.equal(h.calls.selection.length, 1);
  assert.equal(h.calls.invalidDeleted.length, 0);
  assert.equal(h.calls.order.includes('persistAgentResume'), false);
  assert.deepEqual(h.calls.interruption[0].task.args, ['saved']);
  assert.equal(h.calls.interruption[0].task.file_size, 2);
});


// Adoption runs FIRST, before every preamble step.
const FIVE_TASKS = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ session_id: `sess-${id}`, label: id, cmd: 'claude', args: [], type: 'pty' }));
const PREAMBLE_STEPS = ['auditRelink', 'hydrate', 'projectsIndex', 'codexIndex', 'refreshLaunchReadiness'];

test('all 5 alive-host tasks are adopted and announced before any preamble step, even with a hung launch-readiness refresh', async () => {
  const harness = buildHarness({ hangLaunchReadiness: true, tasks: FIVE_TASKS });
  await harness._restoreSessionsAsync();
  const order = harness.calls.order;
  const lastAdopt = Math.max(...FIVE_TASKS.map((t) => order.indexOf(`adopt:${t.session_id}`)));
  for (const t of FIVE_TASKS) {
    assert.ok(order.includes(`adopt:${t.session_id}`), `${t.session_id} adopted`);
    assert.ok(order.indexOf(`announce:${t.session_id}`) > order.indexOf(`adopt:${t.session_id}`), 'announce follows its adopt');
    assert.ok(order.indexOf(`announce:${t.session_id}`) < order.indexOf('auditRelink'), 'announce precedes the relink audit');
  }
  assert.ok(order.indexOf('reconcile') < order.indexOf(`adopt:${FIVE_TASKS[0].session_id}`), 'reconcile precedes adoption');
  for (const step of PREAMBLE_STEPS.filter((s) => order.includes(s))) {
    assert.ok(order.indexOf(step) > lastAdopt, `${step} must run after every adoption (order: ${order.join(',')})`);
  }
});

test('relink audit, hydration and the projects index still run after adoption (and an early-adopted task is not re-adopted by the loop)', async () => {
  const harness = buildHarness({ hangLaunchReadiness: true, tasks: FIVE_TASKS });
  await harness._restoreSessionsAsync();
  const order = harness.calls.order;
  for (const step of ['auditRelink', 'hydrate', 'projectsIndex', 'refreshLaunchReadiness']) {
    assert.ok(order.includes(step), `${step} must still run`);
  }
  assert.equal(order.filter((e) => e.startsWith('adopt:')).length, 5, 'the restore loop must not adopt an already-adopted task again');
});


// Codex model chip (host-handoff restore): adoption ran BEFORE this loop from the raw
// startup_tasks row, which never carries the agent id — so the live adopted session had no
// _claudeSessionId, and model-sync's (deleted) newest-thread fallback stamped every adopted
// Codex tab with the model of whatever thread was created LAST on the machine (25/25 tabs
// wrong, live). The restore loop's agent_sessions block is the one place that knows the
// resolved thread id — it must link it onto the already-adopted live session.
test('the agent_sessions restore block links the resolved thread id onto an early-adopted live codex session', async () => {
  const harness = buildHarness({
    hangLaunchReadiness: false,
    tasks: [{ session_id: 's1', label: 'codex-tab', cmd: 'codex', args: [], created_at: 1_700_000_000_000 }],
    codex: true,
  });
  await harness._restoreSessionsAsync();
  await harness.signals.bindingReached;

  const adopted = harness.sessions.get('s1');
  assert.ok(adopted, 'the harness adopted the codex task early (sessions has s1)');
  assert.equal(adopted._claudeSessionId, 'thread-1', 'the resolved agent id must be linked onto the adopted live session');
  assert.equal(adopted._claudeProjectDir, '/tmp/x', 'the project dir comes from the agent row jsonl path');
  assert.equal(adopted._providerResumeId, '', 'resume id equal to the agent id resolves to the empty provider-resume sentinel');
});

// The thread binding is a creation invariant for every function that puts a
// Codex session into `sessions`, and the restore-time off-thread link runs only when no agent
// row was resolved.
// _restoreSessionsAsync resolves after early adoption and the preamble; the per-task loop is
// paced by timers, so wait until it has put the task's session into `sessions` in-loop.
async function runLoop(harness) {
  await harness._restoreSessionsAsync();
  await waitFor(() => harness.sessions.has('s1') && harness.calls.order.includes('earlyAdoptSkipped'), { label: 'restore loop reached s1' });
  await new Promise((resolve) => setImmediate(resolve)); // let the post-adoption seed microtasks settle
}

const CODEX_TASK = [{ session_id: 's1', label: 'codex-tab', cmd: 'codex', args: [], created_at: 1_700_000_000_000 }];
const AGENT_ROW_CHOICE = {
  source: 'agent_sessions', agentSessionId: 'thread-1', resumeSessionId: 'resume-9', args: ['resume', 'thread-1'],
  row: { jsonl_path: '/tmp/x/rollout-thread-1.jsonl' }, invalidAgentSessionIds: [],
};

test('a codex task adopted INSIDE the restore loop (not early) ends with all three binding fields', async () => {
  const harness = buildHarness({ hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, skipEarlyAdopt: true });
  await runLoop(harness);
  const adopted = harness.sessions.get('s1');
  assert.ok(adopted, 'the loop adopted s1');
  assert.equal(harness.calls.order.filter((e) => e === 'adopt:s1').length, 2, 'early adoption failed, the loop adopted');
  assert.equal(adopted._claudeSessionId, 'thread-1');
  assert.equal(adopted._providerResumeId, 'resume-9');
  assert.equal(adopted._claudeProjectDir, '/tmp/x');
});

test('an adopted codex session inherits model_source/model_observed_at from the agent row, never model_id', async () => {
  const withModel = { ...AGENT_ROW_CHOICE, row: { ...AGENT_ROW_CHOICE.row, model: 'example-gpt-model', model_source: 'codex:state-db', model_observed_at: 1791409581964 } };
  const harness = buildHarness({ hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: withModel, skipEarlyAdopt: true });
  await runLoop(harness);
  const adopted = harness.sessions.get('s1');
  assert.equal(adopted.model_source, 'codex:state-db');
  assert.equal(adopted.model_observed_at, 1791409581964);
  const plain = buildHarness({ hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, skipEarlyAdopt: true });
  await runLoop(plain);
  assert.equal(plain.sessions.get('s1').model_source, undefined);
});

test('a deferred placeholder carries the binding when an agent row resolved', async () => {
  const harness = buildHarness({ hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, classify: () => 'defer', skipEarlyAdopt: true });
  await runLoop(harness);
  const placeholder = harness.sessions.get('s1');
  assert.equal(placeholder._claudeSessionId, 'thread-1');
  assert.equal(placeholder._claudeProjectDir, '/tmp/x');
});

test('a startup_args choice (no agent row) binds nothing and runs the off-thread link', async () => {
  const harness = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, skipEarlyAdopt: true,
    choice: { source: 'startup_args', args: [], invalidAgentSessionIds: [] },
  });
  await runLoop(harness);
  const adopted = harness.sessions.get('s1');
  assert.ok(adopted);
  assert.equal(adopted._claudeSessionId, undefined);
  assert.equal(adopted._providerResumeId, undefined);
  assert.equal(adopted._claudeProjectDir, undefined);
  assert.deepEqual(harness.calls.codexLink, [{ id: 's1', source: 'restore-codex' }], 'link runs when no row resolved');
});

test('an existing _claudeSessionId is never overwritten by the seed', async () => {
  const harness = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, preBound: { _claudeSessionId: 'already-bound' }, skipEarlyAdopt: true,
  });
  await runLoop(harness);
  const adopted = harness.sessions.get('s1');
  assert.equal(adopted._claudeSessionId, 'already-bound');
  assert.equal(adopted._providerResumeId, undefined);
});

// An agent_sessions CHOICE proves the provider-thread
// IDENTITY only — it cannot prove a source FILE. So a resolved agent row whose CTM <-> provider
// pair has no CURRENT live source link must still run the off-thread resolver. The old
// "never called when an agent row resolved" expectation was exactly the second-restart bug: the
// tab came back with its thread id but no linked stream, and nothing re-linked it.
test('the restore-codex off-thread link runs when an agent row resolved but no source is currently linked', async () => {
  const harness = buildHarness({ hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, skipEarlyAdopt: true });
  await runLoop(harness);
  assert.deepEqual(harness.calls.codexLink, [{ id: 's1', source: 'restore-codex',
    selectedIdentity: { agentSessionId: 'thread-1', resumeSessionId: 'resume-9' } }],
    'an unlinked current pair still resolves the Codex thread, now carrying the selected pair');
  assert.deepEqual(harness.calls.startupFallback, [], 'the normal path never falls into the restore fallback');
});

test('the restore-codex off-thread link is skipped when the EXACT CTM <-> provider pair is currently linked', async () => {
  const harness = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, skipEarlyAdopt: true,
    linkedSources: [{ ctmSessionId: 's1', providerSessionId: 'thread-1', filePath: AGENT_ROW_CHOICE.row.jsonl_path }],
  });
  await runLoop(harness);
  assert.deepEqual(harness.calls.codexLink, [], 'an already-linked exact pair skips the expensive resolver');
  assert.deepEqual(harness.calls.startupFallback, []);
});

test('a link for a different provider thread or a different CTM owner does not satisfy the current pair', async () => {
  const wrongProvider = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, skipEarlyAdopt: true,
    linkedSources: [{ ctmSessionId: 's1', providerSessionId: 'thread-OTHER', filePath: AGENT_ROW_CHOICE.row.jsonl_path }],
  });
  await runLoop(wrongProvider);
  assert.deepEqual(wrongProvider.calls.codexLink, [{ id: 's1', source: 'restore-codex',
    selectedIdentity: { agentSessionId: 'thread-1', resumeSessionId: 'resume-9' } }],
    'a link for a different provider thread is not this pair');

  const wrongOwner = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: AGENT_ROW_CHOICE, skipEarlyAdopt: true,
    linkedSources: [{ ctmSessionId: 's-other', providerSessionId: 'thread-1', filePath: AGENT_ROW_CHOICE.row.jsonl_path }],
  });
  await runLoop(wrongOwner);
  assert.deepEqual(wrongOwner.calls.codexLink, [{ id: 's1', source: 'restore-codex',
    selectedIdentity: { agentSessionId: 'thread-1', resumeSessionId: 'resume-9' } }],
    'a link owned by another CTM session is not this pair');
});

test('boot restore skips a stale held Codex resolution without recreating a placeholder, adopting or spawning', async () => {
  for (const replace of [false, true]) {
    let signal, release;
    const requested = new Promise((resolve) => { signal = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    const harness = buildHarness({ hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, skipEarlyAdopt: true,
      choice: { source: 'startup_args', args: [], invalidAgentSessionIds: [] }, classify: () => 'defer',
      ensureCodexLink: async () => { signal(); await held; return { status: 'stale' }; } });
    await harness._restoreSessionsAsync();
    await requested;
    const beforeAdopts = harness.calls.order.filter((entry) => entry.startsWith('adopt:')).length;
    const replacement = { id: 's1', _claudeSessionId: 'replacement' };
    if (replace) harness.sessions.set('s1', replacement);
    else harness.sessions.delete('s1');
    release();
    await harness.signals.restoreFinished;
    assert.equal(harness.calls.order.includes('createDeferred'), false, 'stale resolution cannot resurrect the removed task');
    assert.equal(harness.calls.order.includes('spawn'), false);
    assert.equal(harness.calls.order.filter((entry) => entry.startsWith('adopt:')).length, beforeAdopts);
    assert.equal(harness.sessions.get('s1'), replace ? replacement : undefined);
  }
});

// The boot loop must hand the SELECTED canonical/alias pair to the
// linker as an argument, keep it on the placeholder the unavailable path creates, and never let a
// resolution for another thread become this tab's launch args.
const SELECTED_CHOICE = {
  source: 'agent_sessions', agentSessionId: 'thread-newer', resumeSessionId: 'resume-newer',
  args: ['resume', 'resume-newer'], row: { jsonl_path: '/tmp/x/rollout-thread-newer.jsonl' },
  invalidAgentSessionIds: [],
};
const SELECTED_TARGET = { agentSessionId: 'thread-newer', resumeSessionId: 'resume-newer' };
// Objects the restored session carries were built inside the vm context; deepStrictEqual compares
// prototypes, so cross-realm values are compared as plain data.
const plain = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
// The nearer/older rollout the generic cwd+creation-time resolver answers with (the incident's
// older conversation): a DIFFERENT canonical id AND a DIFFERENT resume alias.
const OLDER_DISCOVERY_RESULT = {
  status: 'linked', agentSessionId: 'thread-older', providerResumeId: 'resume-older',
  rolloutPath: '/tmp/x/rollout-thread-older.jsonl', fileSize: 9,
};

test('boot passes the copied selected Codex target to the linker and keeps the selected resume args', async () => {
  const h = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE, skipEarlyAdopt: true,
    classify: () => 'eager',
    ensureCodexLink: async () => OLDER_DISCOVERY_RESULT,
  });
  await h._restoreSessionsAsync();
  await waitFor(() => h.calls.spawn.length === 1, { label: 'boot spawn for s1' });
  assert.deepEqual(h.calls.codexLink, [{ id: 's1', source: 'restore-codex', selectedIdentity: SELECTED_TARGET }],
    'the selected pair is an argument, never reconstructed from the startup pointer');
  assert.deepEqual(h.calls.spawn[0].args, ['resume', 'resume-newer'],
    'a resolution for another thread never becomes the launch target');
});

test('an unavailable selected Codex resolution retains the target on the placeholder and seeds the chosen binding', async () => {
  const h = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE, skipEarlyAdopt: true,
    ensureCodexLink: async () => ({ status: 'unavailable', reason: 'invalid_resolver_result' }),
  });
  await h._restoreSessionsAsync();
  await waitFor(() => h.sessions.has('s1'), { label: 'deferred placeholder for s1' });
  assert.deepEqual(h.calls.codexLink, [{ id: 's1', source: 'restore-codex', selectedIdentity: SELECTED_TARGET }]);
  const placeholder = h.sessions.get('s1');
  // The placeholder THIS boot site created is the object production stamps -- exactly
  // once, by the id it was created for. Executed evidence for the codex-unavailable marker pin
  // (tests/restore-prepare-retry.test.js no longer asserts the call's source spelling); removing the
  // stamp from production fails here.
  assert.deepEqual(h.calls.stampedWorkerMarkers, [placeholder.id],
    'the boot-loop placeholder is stamped exactly once, for the id it was created for');
  assert.equal(placeholder._restoreDeferred, true);
  assert.equal(placeholder._restoreTask._codexLinkDeferred, true, 'the deferred retry marker is retained');
  assert.deepEqual(plain(placeholder._restoreTask._codexRestoreTarget), SELECTED_TARGET,
    'the placeholder retains the copied target for the retry');
  assert.deepEqual(placeholder.args, ['resume', 'resume-newer'], 'the selection keeps its own launch args');
  assert.equal(placeholder._claudeSessionId, 'thread-newer', 'the placeholder is seeded from the restore choice');
  assert.equal(placeholder._providerResumeId, 'resume-newer');
});

// The initial generic startup-pointer write is deferred for a Codex selection
// whose source still has to be prepared -- it is queued through _detachOwnerMutation, so it can
// land DURING exact preparation and invalidate the raw-task fence that turns this same restore
// into a stale no-op. The linked fast path and every other provider keep their initial write.
test('boot publishes the Codex startup pointer only after a selected resolution, never before it', async () => {
  const published = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE, skipEarlyAdopt: true,
    classify: () => 'defer',
    ensureCodexLink: async () => ({ status: 'linked', agentSessionId: 'thread-newer', providerResumeId: 'resume-newer',
      rolloutPath: '/tmp/x/rollout-thread-newer.jsonl', fileSize: 4 }),
  });
  await published._restoreSessionsAsync();
  await waitFor(() => published.calls.order.includes('persistAgentResume'), { label: 'pointer publication for s1' });
  const order = published.calls.order;
  assert.ok(order.indexOf('codexLink') < order.indexOf('persistAgentResume'),
    `the selected resolution must complete before any pointer write (order: ${order.join(',')})`);
  assert.equal(order.filter((entry) => entry === 'persistAgentResume').length, 1,
    'the deferred initial write is not duplicated on top of the post-resolution publication');
  assert.deepEqual(published.calls.spawn, []);

  const rejected = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE, skipEarlyAdopt: true,
    ensureCodexLink: async () => ({ status: 'unavailable', reason: 'invalid_resolver_result' }),
  });
  await rejected._restoreSessionsAsync();
  await waitFor(() => rejected.sessions.has('s1'), { label: 'deferred placeholder for s1' });
  assert.equal(rejected.calls.order.includes('persistAgentResume'), false,
    'an unavailable/mismatched selection never publishes the startup pointer');

  const fastPath = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE, skipEarlyAdopt: true,
    classify: () => 'defer',
    linkedSources: [{ ctmSessionId: 's1', providerSessionId: 'thread-newer', filePath: SELECTED_CHOICE.row.jsonl_path }],
  });
  await fastPath._restoreSessionsAsync();
  await waitFor(() => fastPath.calls.order.includes('persistAgentResume'), { label: 'fast-path pointer repair' });
  assert.deepEqual(fastPath.calls.codexLink, [], 'the already-linked exact pair still skips the resolver');

  const otherProvider = buildHarness({
    hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, agentType: 'claude', skipEarlyAdopt: true,
    classify: () => 'defer',
    choice: { source: 'agent_sessions', agentSessionId: 'claude-thread', resumeSessionId: 'claude-thread',
      args: ['resume', 'claude-thread'], row: { jsonl_path: '/tmp/x/claude-thread.jsonl' }, invalidAgentSessionIds: [] },
  });
  await otherProvider._restoreSessionsAsync();
  await waitFor(() => otherProvider.calls.order.includes('persistAgentResume'), { label: 'other-provider pointer write' });
  assert.equal(otherProvider.calls.order.includes('codexLink'), false);
  assert.equal(otherProvider.sessions.get('s1')._restoreTask._codexRestoreTarget, undefined,
    'no Codex target is invented for another provider');
});

// The already-linked fast path is an IDENTITY claim too, not only a claim
// about a source FILE. An adopted live session that already holds the selected canonical but a DIFFERENT
// nonempty alias (or a different canonical) is not the selected canonical/alias pair, even when a rollout
// for the selected canonical is linked -- taking the fast path there would publish the selected startup pointer and skip the
// linker's own conflict refusal. The conflict cases must therefore fall through to the resolver and
// publish nothing; the matching/blank-alias cases keep the fast path.
const FAST_PATH_HAS_SOURCE = [{
  ctmSessionId: 's1', providerSessionId: SELECTED_CHOICE.agentSessionId, filePath: SELECTED_CHOICE.row.jsonl_path,
}];

// The REAL extracted orchestration, adapted onto this harness: for a refusal test the refusing
// function must be the production module's, not a stub of it. Every dependency a refusal never
// reaches throws, so an unexpected call is a failure rather than silently tolerated behaviour.
function realCodexRestoreLinker(getHarness) {
  const poison = (what) => () => { throw new Error(`no ${what} may run while the selection is refused`); };
  const { createCodexRestoreLinker } = require('../lib/codex-restore-linker');
  return createCodexRestoreLinker({
    getReadPoolClient: () => ({}),
    getSession: (id) => getHarness().sessions.get(id),
    getStartupTask: () => null,
    getLiveSessionIds: () => [...getHarness().sessions.keys()],
    runReadPoolOp: poison('read-pool operation'),
    getMainTranscriptReads: poison('main transcript read'),
    getDbPath: () => '/db',
    upsertSession: poison('owner write'),
    getHomeDir: () => '/tmp',
    memdaSessionsDir: '/memda',
    memdaProjectEntry: 'memda',
    getResolveTimeoutMs: () => 1_000,
    existingAgentOwner: () => null,
    shouldReclaimStandaloneAgentOwner: () => false,
    recordIdentityMismatch: poison('identity-mismatch record'),
    runOwnerMutation: poison('owner mutation'),
    persistStartupTaskResume: poison('startup pointer write'),
    getSessionStream: () => null,
    threadTitle: () => '',
    logger: { warn() {}, error() {} },
  }).ensure;
}

test('a conflicting live canonical or nonempty alias never takes the selected fast path', async () => {
  for (const [label, preBound] of [
    ['a different canonical', { _claudeSessionId: 'thread-elsewhere', _providerResumeId: '' }],
    ['a different nonempty alias', { _claudeSessionId: SELECTED_CHOICE.agentSessionId, _providerResumeId: 'resume-conflicting' }],
  ]) {
    let harness;
    harness = buildHarness({
      // NOT skipEarlyAdopt: the hazard is an EARLY-ADOPTED live session, so the adoption must
      // succeed before the loop and leave its binding in `sessions` for the guard to inspect.
      hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE,
      classify: () => 'eager', linkedSources: FAST_PATH_HAS_SOURCE, preBound,
      ensureCodexLink: (id, source, opts) => realCodexRestoreLinker(() => harness)(id, source, opts),
    });
    await harness._restoreSessionsAsync();
    await waitFor(() => harness.calls.codexLink.length === 1, { label: `${label}: refusal reached the linker` });
    assert.deepEqual(harness.calls.codexLink, [{ id: 's1', source: 'restore-codex', selectedIdentity: SELECTED_TARGET }],
      `${label}: the conflict drops the fast path and re-prepares the selected pair`);
    assert.equal(harness.calls.order.includes('persistAgentResume'), false,
      `${label}: no startup pointer is published for a binding that is not the selection`);
    assert.deepEqual(harness.calls.spawn, [], `${label}: the refusal stops this restore before launch admission`);
    const bound = harness.sessions.get('s1');
    assert.equal(bound._claudeSessionId, preBound._claudeSessionId, `${label}: the canonical binding is never re-pointed`);
    assert.equal(bound._providerResumeId, preBound._providerResumeId, `${label}: the explicit alias is never re-pointed`);
  }
});

test('a live binding that already matches the selection keeps the fast path and its pointer repair', async () => {
  for (const [label, preBound] of [
    ['the same alias', { _claudeSessionId: SELECTED_CHOICE.agentSessionId, _providerResumeId: SELECTED_CHOICE.resumeSessionId }],
    ['a blank alias', { _claudeSessionId: SELECTED_CHOICE.agentSessionId, _providerResumeId: '' }],
    ['no alias yet', { _claudeSessionId: SELECTED_CHOICE.agentSessionId }],
  ]) {
    const harness = buildHarness({
      // The early adoption must succeed so the live binding exists when the guard runs; the default
      // classification then keeps that same adopted session in `sessions` for the assertions below
      // rather than replacing it with a later placeholder's copy.
      hangLaunchReadiness: false, tasks: CODEX_TASK, codex: true, choice: SELECTED_CHOICE,
      linkedSources: FAST_PATH_HAS_SOURCE, preBound,
    });
    await harness._restoreSessionsAsync();
    await waitFor(() => harness.calls.order.includes('persistAgentResume'), { label: `${label}: fast-path pointer repair` });
    assert.deepEqual(harness.calls.codexLink, [], `${label}: an already-linked exact pair still skips the resolver`);
    const bound = harness.sessions.get('s1');
    assert.equal(bound._claudeSessionId, SELECTED_CHOICE.agentSessionId, `${label}: the matched canonical is kept`);
    assert.equal(bound._providerResumeId, preBound._providerResumeId, `${label}: nothing is invented into the alias`);
  }
});

// The deferred retry re-uses the retained pair through
// the exact operation, and only a target-consistent result may replace launch args.
const STOP_AFTER_CODEX_LINK = 'STOP_AFTER_CODEX_LINK';

function deferredRestoreRunner(ensureCodexLink, calls) {
  const deps = {
    // The sliced function's own `require('./lib/...')` is served by ONE static literal map -- never a
    // dynamic require expression. The deferred retry reaches exactly this module before the
    // deliberate STOP sentinel; any other id is a fixture defect and must fail loudly rather than
    // silently resolve.
    require: (id) => {
      if (id === './lib/lead-model-restore-reconciliation') {
        return require('../lib/lead-model-restore-reconciliation');
      }
      throw new Error(`unexpected fixture require: ${id}`);
    },
    _ownerRecovery: { admissionResult: () => null },
    getSessionResumeBlocked: () => null, _noteWakeSkip: () => {},
    _ensureCodexThreadLinkOffThread: ensureCodexLink,
    resolveCodexLinkRestoreArgs: require('../lib/session-restore').resolveCodexLinkRestoreArgs,
    getResumeSpec: (agentType, resumeSessionId) => ({ args: ['resume', resumeSessionId] }),
    // The sliced deferred retry resolves the rollout dir with node:path; a `new Function` body has
    // no module scope, so the real module object is a declared dependency (never a re-implementation).
    path: require('node:path'),
    _persistStartupTaskAgentResume: (id, fields) => { calls.push(['persist', id, fields]); },
    recordSessionDiagnostic: (id, kind) => { calls.push(['diagnostic', id, kind]); },
    _recordRuntimeSessionLifecycle: () => {},
    // The real target-consistency gate: the sliced function's module scope is not available to a
    // `new Function` body, so the actual exported helper is evaluated beside it -- never a copy.
    _codexLinkMatchesSelectedIdentity,
    // The sliced function validates a SUPPLIED launch plan with the runtime's own pure
    // `suppliedPlanGeneration` before it claims the placeholder and reaches this fixture's sentinel
    // below. A `new Function` body has no module scope, so the REAL runtime is a declared
    // dependency -- never a stub that always approves, and never a copy of the validator. It is
    // constructed with only its required `requestOwner` sink, which no path in this fixture may
    // reach: the deferred retry here supplies no plan, so the absent-plan branch returns before any
    // durable allocation, and a call means the slice ran past the deliberate STOP.
    _codingSessionGenerationRuntime: createCodingSessionGenerationRuntime({
      requestOwner: () => assert.fail('unexpected durable allocation before deferred Codex fixture stop'),
    }),
    // The Codex block is the unit under test: stop deterministically at the first launch-admission
    // step after it instead of dragging the whole deferred launch pipeline into this file.
    _setDeferredRestoreStarting: () => { throw new Error(STOP_AFTER_CODEX_LINK); },
  };
  const { extractFunctionSource } = require('./helpers/source-slice');
  const text = extractFunctionSource(server, '_startDeferredRestoreSessionNow').text;
  return new Function(...Object.keys(deps), `${text}\nreturn _startDeferredRestoreSessionNow;`)(...Object.values(deps));
}

// The sliced function is stopped by the fixture's own _setDeferredRestoreStarting sentinel, so a
// "stopped after the Codex block" outcome must stay distinguishable from a real return value
// (the unavailable path returns false) -- collapsing both into null hides which branch ran.
async function runDeferredCodexRetry(runner, session) {
  try { return { stopped: false, value: await runner(session, { source: 'attach' }) }; }
  catch (error) { return { stopped: true, error: error.message }; }
}

function deferredCodexSession(target) {
  const task = { session_id: 's1', _codexLinkDeferred: true, cmd: 'codex', args: ['resume', 'resume-newer'],
    _codexRestoreTarget: target };
  return { task, session: { id: 's1', _restoreDeferred: true, _restoreTask: task, args: task.args } };
}

test('a deferred Codex retry re-uses the retained target and refuses a result for another thread', async () => {
  const calls = [];
  const { task, session } = deferredCodexSession(SELECTED_TARGET);
  const runner = deferredRestoreRunner(async (id, source, opts) => {
    calls.push(['ensure', id, source, opts.selectedIdentity]);
    return OLDER_DISCOVERY_RESULT;
  }, calls);
  assert.deepEqual(await runDeferredCodexRetry(runner, session), { stopped: true, error: STOP_AFTER_CODEX_LINK },
    'the Codex block completed and the fixture sentinel stopped the run before launch admission');
  assert.deepEqual(calls[0], ['ensure', 's1', 'deferred-restore-codex', SELECTED_TARGET]);
  assert.deepEqual(task.args, ['resume', 'resume-newer'], 'a non-selected resolution is not accepted');
  assert.deepEqual(session.args, ['resume', 'resume-newer']);
  assert.deepEqual(calls.filter((entry) => entry[0] === 'persist'), [],
    'nothing is published for a non-selected resolution');
  assert.deepEqual(calls.filter((entry) => entry[0] === 'diagnostic').map((entry) => entry[2]),
    ['codex-resolution-target-mismatch']);
});

test('a target-consistent deferred Codex retry applies the selected pair while an unavailable retry keeps the target', async () => {
  const calls = [];
  const { task, session } = deferredCodexSession(SELECTED_TARGET);
  const runner = deferredRestoreRunner(async (id, source, opts) => {
    calls.push(['ensure', id, source, opts.selectedIdentity]);
    return { status: 'linked', agentSessionId: 'thread-newer', providerResumeId: 'resume-newer',
      rolloutPath: '/tmp/x/rollout-thread-newer.jsonl', fileSize: 4 };
  }, calls);
  assert.deepEqual(await runDeferredCodexRetry(runner, session), { stopped: true, error: STOP_AFTER_CODEX_LINK });
  assert.deepEqual(calls.filter((entry) => entry[0] === 'persist').map((entry) => entry[2].agentSessionId),
    ['thread-newer']);
  assert.deepEqual(task.args, ['resume', 'resume-newer']);

  const unavailableCalls = [];
  const retry = deferredCodexSession(SELECTED_TARGET);
  const unavailableRunner = deferredRestoreRunner(async (id, source, opts) => {
    unavailableCalls.push(['ensure', id, source, opts.selectedIdentity]);
    return { status: 'unavailable', reason: 'invalid_resolver_result' };
  }, unavailableCalls);
  assert.deepEqual(await runDeferredCodexRetry(unavailableRunner, retry.session), { stopped: false, value: false },
    'an unavailable resolution returns false instead of reaching launch admission');
  assert.deepEqual(unavailableCalls[0], ['ensure', 's1', 'deferred-restore-codex', SELECTED_TARGET]);
  assert.equal(retry.task._codexLinkDeferred, true, 'the retry marker survives an unavailable resolution');
  assert.deepEqual(retry.task._codexRestoreTarget, SELECTED_TARGET, 'the selected pair survives the retry');
  assert.deepEqual(retry.task.args, ['resume', 'resume-newer']);
});

test('deferred restore preserves its deferred task and stops before launch admission on stale held Codex resolution', async () => {
  let signal, release;
  const requested = new Promise((resolve) => { signal = resolve; });
  const held = new Promise((resolve) => { release = resolve; });
  const task = { session_id: 's1', _codexLinkDeferred: true, cmd: 'codex', args: ['resume', 'saved'] };
  const session = { id: 's1', _restoreDeferred: true, _restoreTask: task, args: task.args };
  let admissions = 0;
  const context = {
    _ownerRecovery: { admissionResult: () => null }, getSessionResumeBlocked: () => null, _noteWakeSkip: () => {},
    _ensureCodexThreadLinkOffThread: async () => { signal(); await held; return { status: 'stale' }; },
    _setDeferredRestoreStarting: () => { admissions += 1; assert.fail('stale Codex result reached launch admission'); },
    getSession: () => session, recordSessionDiagnostic() {}, _recordRuntimeSessionLifecycle() {},
  };
  const text = require('./helpers/source-slice').extractFunctionSource(server, '_startDeferredRestoreSessionNow').text;
  const run = new Function(...Object.keys(context), `${text}\nreturn _startDeferredRestoreSessionNow;`)(...Object.values(context));
  const pending = run(session, { source: 'attach' });
  await requested;
  assert.equal(task._codexLinkDeferred, true);
  release();
  assert.equal(await pending, false);
  assert.equal(task._codexLinkDeferred, true, 'stale resolution does not clear the existing retry marker');
  assert.equal(admissions, 0);
  assert.deepEqual(task.args, ['resume', 'saved']);
});

test('worker markers, quota holds and lead notices reload exactly once per boot in the empty-restore branch and the full branch', async () => {
  const empty = buildHarness({ hangLaunchReadiness: false, tasks: [] });
  await empty._restoreSessionsAsync();
  assert.equal(empty.calls.order.filter((e) => e === 'reloadWorkerMarkers').length, 1, 'empty branch reloads once');
  assert.ok(empty.calls.order.indexOf('reloadWorkerMarkers') < empty.calls.order.indexOf('server-ready'), 'reload precedes server-ready');
  // The full branch finishes later (restoreNext); pin it by source: the reload sits at restore completion, once.
  const restoreSrc = sliceFunction(server, '_restoreSessionsAsync');
  assert.equal(restoreSrc.split('_reloadWorkerSessionMarkersAtBoot()').length - 1, 2, 'one call per branch');
  assert.ok(restoreSrc.indexOf("markTierADrained('restore-complete')") < restoreSrc.lastIndexOf('_reloadWorkerSessionMarkersAtBoot()'));
});

// The shutdown in-flight collector lists open-turn and background-work sessions only.
test('_collectInFlightSessionsForShutdown lists open-turn + background sessions, omits idle and deferred', () => {
  const sessions = new Map([
    ['open', { id: 'open', _activeTurnOpen: true, _activeTurnStartedAt: 111, _activeTurnSource: 'prompt' }],
    ['bg', { id: 'bg', _activeTurnOpen: false, verdictBackground: [{ id: 'task1' }] }],
    ['idle', { id: 'idle', _activeTurnOpen: false }],
    ['deferred', { id: 'deferred', _activeTurnOpen: true, _restoreDeferred: true }],
  ]);
  const context = {
    _ownerRecovery: { beforeRestore: async () => {}, afterAdopt: async () => {}, protectsSession: () => false },
    _reconcileAgentBundleDrift: async () => ({}), // agent-bundle drift: a no-op here; the reconciler has its own tests
    module: { exports: null },
    sessions,
    _standupLiveStatusWithReasonForSession: (s) => ({ status: 'idle', verdict: s.verdictBackground ? { background: s.verdictBackground } : {} }),
    Date, Array,
  };
  vm.createContext(context);
  vm.runInContext(`${sliceFunction(server, '_collectInFlightSessionsForShutdown')}\nmodule.exports = _collectInFlightSessionsForShutdown;`, context);
  assert.deepEqual(JSON.parse(JSON.stringify(context.module.exports(1000))), [
    { id: 'open', since: 111, source: 'prompt' },
    { id: 'bg', since: null, source: 'background' },
  ]);
});

// ---------------------------------------------------------------------------------------------
// A deferred restore that cannot prove it names the journal SOURCE --
// because `startup_tasks.model_id` was rewritten to the TARGET model by the target's own transcript
// identity -- must not refuse forever. An unconfirmed target with no live process is "presumed
// aborted" and the SOURCE recipe is restored through the actors boot adoption already uses.
//
// The 64k-line server is never booted here: the DECISION is the real exported
// `classifyDeferredTransitionRestore`, and the ACTION SEQUENCE is the real exported
// `runPresumedAbort` driven with stubs. server.js calls exactly these two -- the guard's own
// call sites are pinned below by source text.
const {
  classifyDeferredTransitionRestore,
  runPresumedAbort,
} = require('../lib/lead-model-restore-reconciliation');
const { projectDeferredRestoreLaunch } = require('../lib/lead-model-restore-reconciliation');

const ACTIVE_JOURNAL_STATES = ['queued', 'preparing', 'compacting', 'verified', 'handing_off', 'awaiting_turn'];

test('classifyDeferredTransitionRestore -- claim, exact source, nested recovery, presumed abort, unknown', () => {
  // A restore that CARRIES the controller's journal claim is the live target's own restore.
  assert.equal(classifyDeferredTransitionRestore({ transition: { state: 'awaiting_turn' },
    options: { leadModelTransition: { transitionId: 't1' } }, exactSource: false }), 'controller-claim');
  // The other spelling of the same claim (the controller passes `source: 'lead-model'`).
  assert.equal(classifyDeferredTransitionRestore({ transition: { state: 'awaiting_turn' },
    options: { source: 'lead-model' }, exactSource: false }), 'controller-claim');
  // The claim outranks exact-source: the live target owns the restore either way.
  assert.equal(classifyDeferredTransitionRestore({ transition: { state: 'awaiting_turn' },
    options: { source: 'lead-model' }, exactSource: true }), 'controller-claim');

  assert.equal(classifyDeferredTransitionRestore({ transition: { state: 'awaiting_turn' },
    options: {}, exactSource: true }), 'exact-source');

  // A restore carrying `expectedProviderThreadId` is a NESTED source recovery: it must refuse, never
  // recurse into another presumed abort.
  assert.equal(classifyDeferredTransitionRestore({ transition: { state: 'awaiting_turn' },
    options: { expectedProviderThreadId: 'thread-src' }, exactSource: false }), 'source-recovery-mismatch');

  for (const state of ACTIVE_JOURNAL_STATES) {
    assert.equal(classifyDeferredTransitionRestore({ transition: { state }, options: {}, exactSource: false }),
      'presumed-abort', `${state} is active: an unowned unconfirmed target is presumed aborted`);
  }
  // A journal state the controller already settled stays 'unknown' -- today's refusal, not a repair.
  for (const state of ['failed', 'committed', 'cancelled', '']) {
    assert.equal(classifyDeferredTransitionRestore({ transition: { state }, options: {}, exactSource: false }),
      'unknown', `${state || '<empty>'} is not active: the controller owns it`);
  }
  assert.equal(classifyDeferredTransitionRestore(), 'unknown', 'no arguments is not a presumed abort');
});

function presumedAbortStubs({ abandonOk }) {
  const calls = [];
  const transition = { transition_id: 'aabbccddeeff00112233', state: 'awaiting_turn', revision: 4 };
  const fresh = { transition_id: transition.transition_id, state: 'awaiting_turn', revision: 4 };
  const leadModelSwitch = {
    get: (id) => { calls.push(['get', id]); return abandonOk ? { state: 'awaiting_turn' } : null; },
    abandonUnconfirmedTarget: (id, reason) => { calls.push(['abandon', id, reason]);
      return abandonOk ? { ok: true, state: 'failed' } : { ok: false, reason: 'not_awaiting' }; },
    recoverUnownedTransition: async (args) => { calls.push(['recover', args]); return { ok: true }; },
    reconcileUnownedTransition: async (args) => { calls.push(['reconcile', args]); return { ok: true }; },
  };
  const collaborators = {
    sessionId: 's1', transition, stagedToken: { token: 'staged-1' }, leadModelSwitch,
    getActiveTransition: async (id) => { calls.push(['getActive', id]); return fresh; },
    sourceLaunchContext: { providerThreadId: 'thread-src', processGeneration: 3 },
    recordDiagnostic: (id, kind, fields) => { calls.push(['diagnostic', id, kind, fields]); },
    clearRestoreLatch: () => { calls.push(['latch-clear']); },
  };
  return { calls, transition, leadModelSwitch, collaborators };
}

test('presumed abort with no controller entry recovers the journal through the unowned actors', async () => {
  const { calls, transition, collaborators } = presumedAbortStubs({ abandonOk: false });
  const result = await runPresumedAbort(collaborators);
  assert.equal(result.action, 'recovered');

  const kinds = calls.map((entry) => entry[0]);
  assert.deepEqual(kinds, ['get', 'diagnostic', 'latch-clear', 'abandon', 'recover', 'getActive', 'reconcile']);
  // (a) the start diagnostic names the journal row, its state and that no in-memory controller holds it.
  assert.deepEqual(calls[1].slice(1), ['s1', 'lead-transition-presumed-abort',
    { transition_id: 'aabbccddeeff0011', state: 'awaiting_turn', controller: 'none' }]);
  // (b) THE LATCH IS CLEARED BEFORE RECOVERY: the nested restore the recovery issues must not read the
  // latch as "a restore is already starting" and bail.
  assert.ok(kinds.indexOf('latch-clear') < kinds.indexOf('recover'), 'latch cleared before recovery starts');
  assert.ok(kinds.indexOf('latch-clear') < kinds.indexOf('abandon'), 'latch cleared before the abandon call');
  // (c) the controller is given its chance first, with the shared reason.
  assert.deepEqual(calls[3], ['abandon', 's1', 'target_unconfirmed_presumed_abort']);
  // (d) the journal row -- not a re-read -- and `actual: null` (no started target).
  assert.equal(calls[4][1].transition, transition);
  assert.equal(calls[4][1].actual, null);
  assert.equal(calls[4][1].sessionId, 's1');
  assert.equal(calls[4][1].sourceLaunchContext, collaborators.sourceLaunchContext);
  // ... then the FRESH journal row is reconciled under the presumed-abort reason with the staged token.
  assert.equal(calls[6][1].transition.transition_id, transition.transition_id);
  assert.equal(calls[6][1].reason, 'target_unconfirmed_presumed_abort');
  assert.equal(calls[6][1].stagedToken.token, 'staged-1');
});

test('a REFUSED recovery is reported and the journal is STILL terminalized', async () => {
  // `recoverSource` reports these without throwing (lib/lead-model-switch-runtime.js:767-783); the
  // helper ignored the result and claimed `recovered`, leaving no trace of why the source did not come
  // back. A presumed abort must never leave the deadlock in place: the journal is terminalized anyway,
  // and the next plain restore launches the session's own pinned/default model.
  const { calls, transition, collaborators } = presumedAbortStubs({ abandonOk: false });
  collaborators.leadModelSwitch.recoverUnownedTransition = async (args) => {
    calls.push(['recover', args]); return { ok: false, reason: 'source_launch_environment_unavailable' };
  };
  const result = await runPresumedAbort(collaborators);
  assert.deepEqual(result, { action: 'terminalized', reason: 'source_launch_environment_unavailable',
    relaunch: false }, 'the stub journal is still active, so no relaunch');

  const refused = calls.filter((entry) => entry[0] === 'diagnostic'
    && entry[2] === 'lead-transition-presumed-abort-recovery-refused');
  assert.equal(refused.length, 1, 'the refusal is reported, not swallowed');
  assert.deepEqual(refused[0].slice(1), ['s1', 'lead-transition-presumed-abort-recovery-refused',
    { reason: 'source_launch_environment_unavailable' }]);
  // The terminalization still runs, exactly once, under the presumed-abort reason.
  const reconciles = calls.filter((entry) => entry[0] === 'reconcile');
  assert.equal(reconciles.length, 1);
  assert.equal(reconciles[0][1].transition.transition_id, transition.transition_id);
  assert.equal(reconciles[0][1].reason, 'target_unconfirmed_presumed_abort');
  assert.equal(reconciles[0][1].stagedToken.token, 'staged-1');
  // An untyped/missing reason still yields a terminalized row, with a bounded placeholder.
  const untyped = presumedAbortStubs({ abandonOk: false });
  untyped.collaborators.leadModelSwitch.recoverUnownedTransition = async () => ({ ok: false });
  assert.deepEqual(await runPresumedAbort(untyped.collaborators), { action: 'terminalized', reason: 'unknown',
    relaunch: false });
  assert.equal(untyped.calls.filter((entry) => entry[0] === 'reconcile').length, 1);
});

test('a refused recovery after a CTM restart asks for the plain restore NOW', async () => {
  // Observed live: a session logged `lead-transition-presumed-abort` then
  // `...-recovery-refused {reason:'source_launch_context_unavailable'}` (the in-memory launch context
  // does not survive a restart), the journal went to `failed`, and the session stayed deferred with the
  // terminal on "Synchronizing terminal..." because nothing re-ran the restore.
  const { calls, collaborators } = presumedAbortStubs({ abandonOk: false });
  let terminal = false;
  collaborators.leadModelSwitch.recoverUnownedTransition = async (args) => {
    calls.push(['recover', args]); return { ok: false, reason: 'source_launch_context_unavailable' };
  };
  collaborators.leadModelSwitch.reconcileUnownedTransition = async (args) => {
    calls.push(['reconcile', args]); terminal = true; return { ok: true };
  };
  collaborators.getActiveTransition = async (id) => {
    calls.push(['getActive', id]);
    return terminal ? null : { transition_id: 'aabbccddeeff00112233', state: 'awaiting_turn', revision: 4 };
  };
  const result = await runPresumedAbort(collaborators);
  assert.deepEqual(result, { action: 'terminalized', reason: 'source_launch_context_unavailable', relaunch: true });
  const kinds = calls.map((entry) => entry[0]);
  assert.deepEqual(kinds.slice(-3), ['getActive', 'reconcile', 'getActive'],
    'relaunch is decided by a re-read AFTER the terminalization');

  // A recovered source never asks for a relaunch (its nested restore already launched the source).
  const recovered = presumedAbortStubs({ abandonOk: false });
  assert.equal((await runPresumedAbort(recovered.collaborators)).relaunch, undefined);
});

test('presumed abort with a live controller entry lets the controller own the recovery', async () => {
  const { calls, collaborators } = presumedAbortStubs({ abandonOk: true });
  const result = await runPresumedAbort(collaborators);
  assert.equal(result.action, 'controller-abandoned');
  const kinds = calls.map((entry) => entry[0]);
  assert.deepEqual(kinds, ['get', 'diagnostic', 'latch-clear', 'abandon']);
  assert.equal(calls[1][3].controller, 'entry', 'the diagnostic says the controller held the entry');
  assert.equal(kinds.includes('recover'), false, 'no unowned recovery beside the controller owner');
  assert.equal(kinds.includes('reconcile'), false);
});

test('a reconcile that is no longer the same journal row is skipped, and a thrown recovery is reported', async () => {
  // A recovery that terminalizes the row leaves nothing for reconcileUnownedTransition.
  const moved = presumedAbortStubs({ abandonOk: false });
  moved.collaborators.getActiveTransition = async (id) => { moved.calls.push(['getActive', id]); return null; };
  assert.equal((await runPresumedAbort(moved.collaborators)).action, 'recovered');
  assert.equal(moved.calls.some((entry) => entry[0] === 'reconcile'), false, 'no reconcile for a row that moved on');

  const other = presumedAbortStubs({ abandonOk: false });
  other.collaborators.getActiveTransition = async (id) => { other.calls.push(['getActive', id]);
    return { transition_id: 'some-other-transition' }; };
  assert.equal((await runPresumedAbort(other.collaborators)).action, 'recovered');
  assert.equal(other.calls.some((entry) => entry[0] === 'reconcile'), false, 'a different row is never reconciled here');

  // HANDLE: a thrown recovery is reported to the diagnostic ring and never swallowed.
  const failing = presumedAbortStubs({ abandonOk: false });
  failing.collaborators.leadModelSwitch.recoverUnownedTransition = async () => { throw new Error('recovery exploded'); };
  const failed = await runPresumedAbort(failing.collaborators);
  assert.equal(failed.action, 'failed');
  assert.equal(failed.error.message, 'recovery exploded');
  const failure = failing.calls.find((entry) => entry[0] === 'diagnostic' && entry[2] === 'lead-transition-presumed-abort-failed');
  assert.ok(failure, 'the failure is recorded, not silently caught');
  assert.equal(failure[3].message, 'recovery exploded');
});

test('projectDeferredRestoreLaunch rewrites the startup task model to the SOURCE recipe model', () => {
  // A live example: the startup task was rewritten to the TARGET model by the
  // target's own transcript identity, while the journal source is the plain CLI id.
  const startupTask = { session_id: 's1', model_id: 'anthropic.example-opus-model', args: ['--resume', 'target-thread'] };
  const projection = projectDeferredRestoreLaunch({ task: startupTask,
    options: { expectedProviderThreadId: 'source-thread', launchArgsOverride: ['--resume', 'source-thread'],
      launchModelOverride: 'example-opus-model' } });
  assert.equal(projection.task.model_id, 'example-opus-model', 'the projected task names the SOURCE model');
  assert.deepEqual(projection.task.args, ['--resume', 'source-thread']);
  assert.equal(startupTask.model_id, 'anthropic.example-opus-model', 'the durable row is not mutated in place');

  // ...and the guard reads THAT projected task: server.js rebinds `task` from the projection and the
  // exactSource comparison reads `task.model_id`.
  const guardStart = server.indexOf('const restoreLaunchProjection = restoreReconciliation.projectDeferredRestoreLaunch({');
  assert.notEqual(guardStart, -1, 'the projection call site is present');
  const rebind = server.indexOf('task = restoreLaunchProjection.task;', guardStart);
  const guardRead = server.indexOf("String(sourceRecipe.wireModelId || sourceRecipe.sourceModelId || '') === String(task.model_id || '')", guardStart);
  assert.notEqual(rebind, -1, 'the projection rebinds `task`');
  assert.notEqual(guardRead, -1, 'the guard compares against task.model_id');
  assert.ok(guardStart < rebind && rebind < guardRead, 'the guard reads the PROJECTED task, after the rebind');
});

test('the source-recovery-mismatch class keeps the durable refusal (no recursion) and the guard calls the classifier', () => {
  // A nested source recovery is never classified as a presumed abort...
  const restoreClass = classifyDeferredTransitionRestore({ transition: { state: 'awaiting_turn' },
    options: { expectedProviderThreadId: 'source-thread', launchArgsOverride: ['--resume', 'source-thread'] },
    exactSource: false });
  assert.equal(restoreClass, 'source-recovery-mismatch');
  assert.notEqual(restoreClass, 'presumed-abort');

  // ...and the guard's refusal for every non-presumed-abort class is unchanged on disk: the
  // diagnostic and the wake-skip token, in the guard block, at the same indentation.
  const guard = server.slice(server.indexOf('const restoreClass = require('),
    server.indexOf('const reconciled = await leadModelSwitch.reconcileUnownedTransition('));
  assert.match(guard, /if \(restoreClass === 'presumed-abort'\) \{/);
  assert.ok(guard.includes("recordSessionDiagnostic(task.session_id, 'lead-transition-source-restore-refused', {\n"
    + "          transition_id: String(pendingTransition.transition_id || '').slice(0, 16),\n"
    + "          reason: 'startup_task_not_exact_source',\n        });"));
  assert.ok(guard.includes("_setDeferredRestoreStarting(session, false, 'LeadTransitionSourceOwnerMismatch');"));
  assert.ok(guard.includes('classifyDeferredTransitionRestore({'));
  assert.ok(guard.includes('.runPresumedAbort({'));
  // The terminalized-without-recovery arm re-enters the restore instead of waiting for another activation.
  assert.ok(guard.includes("return aborted?.relaunch === true ? _startDeferredRestoreSessionNow(session, opts) : false;"));
  // The latch release and the wake-skip token the presumed abort uses are both in the closed vocabulary.
  assert.ok(guard.includes("_setDeferredRestoreStarting(session, false, 'LeadTransitionPresumedAbort')"));
  const { WAKE_SKIP_REASONS } = require('../lib/wake-skip-reasons');
  assert.ok(WAKE_SKIP_REASONS.includes('LeadTransitionPresumedAbort'));
  assert.ok(WAKE_SKIP_REASONS.includes('LeadTransitionSourceOwnerMismatch'));
});


// Exercise the real post-beforeRestore read through the existing VM seam. The
// bootstrap getTasks callback is outside this slice and is deliberately unchanged.
test('restore discovery retries busy reads before adopting the saved task', async (t) => {
  for (const code of ['SQLITE_WRITE_LOCK_BUSY', 'SQLITE_BUSY', 'SQLITE_LOCKED']) {
    await t.test(code, async () => {
      const failure = Object.assign(new Error('controlled busy startup read'), { code });
      const h = buildHarness({ tasks: [{ session_id: 'saved-reader-task', cmd: 'claude', args: [], type: 'pty' }],
        startupReadFailure: attempt => attempt === 1 ? failure : null });
      await h._restoreSessionsAsync();
      assert.equal(h.calls.startupReadAttempts, 2);
      assert.ok(h.calls.order.includes('adopt:saved-reader-task'));
      assert.equal(h.calls.emptyRestoreReasons.includes('no-sessions'), false);
      assert.deepEqual(h.calls.clearedIdentities, []);
    });
  }
});

test('exhausted busy startup reads preserve the failure and cannot become an empty restore', async () => {
  const failure = Object.assign(new Error('controlled exhausted startup read'), { code: 'SQLITE_BUSY' });
  const h = buildHarness({ startupReadFailure: () => failure });
  await assert.rejects(h._restoreSessionsAsync(), error => error === failure);
  assert.equal(h.calls.startupReadAttempts, 3, 'the existing shared default permits two retries');
  assert.equal(h.calls.order.includes('reconcile'), false);
  assert.equal(h.calls.emptyRestoreReasons.includes('no-sessions'), false);
  assert.deepEqual(h.calls.clearedIdentities, []);
  assert.deepEqual(h.calls.broadcastToAll, []);
});

test('hard startup read errors surface unchanged without empty-state cleanup or retries', async (t) => {
  for (const code of ['SQLITE_ERROR', 'SQLITE_CORRUPT', 'SQLITE_READONLY']) {
    await t.test(code, async () => {
      const failure = Object.assign(new Error('controlled hard startup read'), { code });
      const h = buildHarness({ startupReadFailure: () => failure });
      await assert.rejects(h._restoreSessionsAsync(), error => error === failure);
      assert.equal(h.calls.startupReadAttempts, 1);
      assert.equal(h.calls.order.includes('reconcile'), false);
      assert.deepEqual(h.calls.emptyRestoreReasons, []);
      assert.deepEqual(h.calls.clearedIdentities, []);
      assert.deepEqual(h.calls.broadcastToAll, []);
    });
  }
});

test('an authoritative empty startup list retains normal empty-restore cleanup', async () => {
  const h = buildHarness({ tasks: [] });
  await h._restoreSessionsAsync();
  assert.equal(h.calls.startupReadAttempts, 1);
  assert.ok(h.calls.emptyRestoreReasons.includes('no-sessions'));
  assert.deepEqual(h.calls.clearedIdentities, [true]);
  assert.ok(h.calls.broadcastToAll.some(message => message.type === 'server-ready'));
});


test('startup discovery is joined before hidden-worker filtering and retirement', async () => {
  const { loadAndRetireHiddenWorkerTasks } = require('../lib/session-create/hidden-worker-reconcile');
  const calls = [];
  let release;
  const loaded = new Promise(resolve => { release = resolve; });
  const saved = { session_id: 'saved' };
  const pending = loadAndRetireHiddenWorkerTasks({
    listTasks: () => { calls.push('read'); return loaded; },
    listHiddenIds: () => { calls.push('hidden'); return ['worker']; },
    retire: async (id, reason) => { calls.push([id, reason]); return { retired: true }; },
    log() {},
  });
  assert.deepEqual(calls, ['read'], 'a pending discovery cannot filter or retire tasks');
  release([{ session_id: 'worker' }, saved]);
  assert.deepEqual(await pending, [saved]);
  assert.deepEqual(calls, ['read', 'hidden', ['worker', 'hidden-worker-boot']]);
});
