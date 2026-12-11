'use strict';

// The restore loop paced EVERY startup task
// with the same RESTORE_BACKGROUND_SPAWN_GAP_MS (3000ms) gap via `scheduleRestoreNext()` with
// no override, even for tasks that never spawn a PTY: a Memda native restore (agentType
// 'memda', no `.pty`), a Codex thread already owned by another CTM (skip), and a startup task
// whose `handleCreatePrepared` call was rejected (create failed, no session in `sessions`).
// Measured on the primary: six Memda native restores per boot each paid the full 3s gap for
// no reason. Fix: only a real PTY-backed, non-memda session earns the full spawn gap; every
// other outcome charges RESTORE_DEFERRED_PLACEHOLDER_GAP_MS (0 by default) instead.
//
// This test vm-slices `_restoreSessionsAsync` out of server.js (same pattern as
// tests/terminal-bootstrap-rebootstrap-keeps-authority.test.js), drives it over a fixture of
// four startup tasks, and records every delay passed to `scheduleRestoreNext` (captured by
// intercepting the `setTimeout` the sliced source calls into) via `Number(delayOverrideMs)`.
//
// The server.js path is overridable via CTM_TEST_SERVER_JS_PATH so this file can be re-run,
// unmodified, against a copy of server.js from the pre-fix base to capture RED.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { waitFor } = require('../../../tools/wait-for');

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

const PLACEHOLDER_GAP_MS = 0; // RESTORE_DEFERRED_PLACEHOLDER_GAP_MS default
const BACKGROUND_SPAWN_GAP_MS = 3000; // RESTORE_BACKGROUND_SPAWN_GAP_MS default

// Fixture: four startup tasks exercising each of the gap-charging sites.
//   1. memda-native   -- type 'memda', handleCreatePrepared creates a session with no .pty.
//   2. skip           -- Codex thread already owned by another CTM (codexLink.blocked).
//   3. rejected       -- handleCreatePrepared "succeeds" but leaves no session in `sessions`.
//   4. real-pty-spawn -- handleCreatePrepared creates a real PTY-backed session.
const TASKS = [
  { session_id: 'memda-native', label: 'memda-native', type: 'memda', cmd: undefined, args: [] },
  { session_id: 'skip', label: 'skip', type: 'terminal', cmd: 'codex', args: [] },
  { session_id: 'rejected', label: 'rejected', type: 'terminal', cmd: undefined, args: [] },
  { session_id: 'real-pty-spawn', label: 'real-pty-spawn', type: 'terminal', cmd: undefined, args: [] },
];

function buildHarness() {
  const sessions = new Map();
  const scheduledDelays = [];

  const dbModule = {
    listStartupTasks() { return TASKS.map((t) => ({ ...t })); },
    getSetting() { return undefined; },
    setSetting() {},
    findSessionsMissingStartupTask() { return []; },
    addSessionDiagnostic() {},
    clearScrollbackIdentities: async () => {},
    cleanupOrphanScrollbackIdentities: async () => {},
    getDomainDb() { return {}; },
  };

  const context = {
    _ownerRecovery: { beforeRestore: async () => {}, afterAdopt: async () => {}, protectsSession: () => false },
    _reconcileAgentBundleDrift: async () => ({}), // agent-bundle drift: a no-op here; the reconciler has its own tests
    module: { exports: null },
    console: { log() {}, warn() {}, error() {} },
    // Fire every scheduled restoreNext() immediately (delay=0) but RECORD the requested delay
    // — the test only cares about which gap value was charged, not real wall-clock pacing.
    setTimeout: (fn, ms) => {
      scheduledDelays.push(ms);
      const timer = setTimeout(fn, 0);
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

    _refreshLaunchReadiness: async () => {},
    _restoreAdmission: { markTierAActive() {}, markTierADrained() {} },
    _auditRelinkOffThread: async () => null,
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
    _cacheSessionOwnershipProjection() {},
    _hydrateCanonicalAgentEventCaches: async () => {},
    _recordRuntimeSessionLifecycle() {},
    _serverStartedAt: Date.now(),
    _resumeShadowAfterBoot() {},
    broadcastToAll() {},
    _restoreInProgress: false,
    _restoreCompletedAt: 0,
    _standupExpectedSessionCount: 0,
    _schedulePostRestoreHarvest() {},

    _prebuildRestoreProjectsIndex: async () => {},
    // Only the 'skip' fixture's cmd resolves to Codex; everything else has no cmd.
    detectAgentType: (cmd) => (cmd === 'codex' ? 'codex' : null),
    prebuildCodexRolloutIndex: async () => {},
    _reconcileSurvivingHostsForRestore: async () => ({ aliveHostIndex: new Map(), hostRecordsById: new Map() }),
    errorSink: { report() {} },
    _restoreSpawnGapMs: () => BACKGROUND_SPAWN_GAP_MS,
    _perfWrap: (name, fn) => fn,
    _adoptedHostDials: { clear() {} },
    _invalidateRecentSessionsCache() {},
    broadcastSessionList() {},
    _reloadWorkerSessionMarkersAtBoot() {},
    _sampleLifecycleResources: async () => {},
    _autoResumeDeferredSessions() {},
    // Never take the agent_sessions-resume branch — irrelevant to gap charging.
    canResumeAgent: () => false,
    telemetry: { track() {} },
    recordSessionDiagnostic() {},
    // No adopt/defer classification in this fixture — every task reaches the eager
    // (handleCreatePrepared) path or is intercepted earlier (the Codex-skip branch).
    classifyStartupTaskRestore: () => 'eager',
    _isPrimaryInstance: true,
    RESTORE_FAST_SESSION_COUNT: 0,
    RESTORE_DEFERRED_PLACEHOLDER_GAP_MS: PLACEHOLDER_GAP_MS,
    _adoptStartupTaskSession: async () => null,
    _recordHostAdoptionOutcome() {},
    _hostAdoptionRollup: { markRestoreStarted() {} }, hostHealth: {}, _hostHandoffOrchestrator: { runUpgradePendingHandoffs: async () => [] },
    evacuateStalledAdoptedHosts: () => new Set(), _evacuateStalledHost: async () => 'evacuated', // globals the sliced upgrade pass reads
    sessionHostManager: { releasePreDialed() {}, dialHostState: async () => ({ ok: false, reason: 'pid-dead' }), ownsHostId: () => false, shutdownSession: async () => true, hostCompatibility: new Map() },
    _restartOutcomeTruth: { recordAdoptFallback() {}, recordEagerRevive() {}, appendRestoreCompleteLedger() {}, recordReconcileNonAdopt() { return 'stale-record'; }, recordCrashCapRows() {}, recordLingerEntered() {} },
    _announceRestoredSessionLive() {},
    _stampWorkerMarkers() {},
    copyWorkerMarkers() { return false; },
    _bootBuildSha: 'test-sha',
    _hostAdoptionMetricsSummary: () => ({}),
    // Both restore branches wait for the proxy's adoption decision before ledgering
    // restore_complete; no proxy runs in this sandbox, so the wait answers false.
    oauthProxySupervisor: { waitForHealth: async () => false },
    _createDeferredRestoreSession() {},
    _broadcastRestoreSessionList() {},
    _detectRestoreInterruptionOffThread: async () => ({ interrupted: false }),
    // Only consulted for the 'skip' task (restoreAgentType === 'codex').
    _ensureCodexThreadLinkOffThread: async () => ({
      blocked: true,
      agentSessionId: 'agent-owned-elsewhere',
      ownerCtmSessionId: 'other-ctm',
    }),
    resolveCodexLinkRestoreArgs: () => null,
    handleCreatePrepared: async (ws, msg) => {
      if (msg.id === 'memda-native') {
        sessions.set(msg.id, { id: msg.id, type: 'memda', ptyProcess: null });
      } else if (msg.id === 'rejected') {
        // Simulate a rejected create: no session ever lands in `sessions`.
      } else if (msg.id === 'real-pty-spawn') {
        // The real session field is `ptyProcess` (server.js sets it in handleCreatePrepared) —
        // `pty` is not a field any session ever carries. A stub using the wrong field name
        // masked the gap-charging bug this test guards (spawnedPty always false).
        sessions.set(msg.id, { id: msg.id, type: 'terminal', ptyProcess: { pid: 4242 } });
      }
      // 'skip' never reaches handleCreatePrepared (intercepted by the Codex-blocked branch).
    },
    sessions,
    parseSessionStartMs: () => 0,
    _queueRestoredScrollbackForSession: async () => 0,
  };
  vm.createContext(context);

  const source = [
    sliceFunction(server, '_restoreSessionsAsync'),
    'module.exports = { _restoreSessionsAsync };',
  ].join('\n\n');

  vm.runInContext(source, context);

  return { ...context.module.exports, sessions, scheduledDelays };
}

test('scheduleRestoreNext charges the full gap only after a real PTY is spawned', async () => {
  const harness = buildHarness();

  let restoreError = null;
  const restore = harness._restoreSessionsAsync().catch(error => { restoreError = error; });

  await waitFor(() => restoreError || harness.scheduledDelays.length >= TASKS.length, {
    intervalMs: 5,
    label: `${TASKS.length} scheduleRestoreNext delays`,
  });
  await restore;
  if (restoreError) throw restoreError;

  assert.deepEqual(
    harness.scheduledDelays.slice(0, TASKS.length),
    [PLACEHOLDER_GAP_MS, PLACEHOLDER_GAP_MS, PLACEHOLDER_GAP_MS, BACKGROUND_SPAWN_GAP_MS],
    'memda-native, skip, and rejected-create must charge the placeholder gap; only the real PTY spawn charges the full background gap',
  );
});
