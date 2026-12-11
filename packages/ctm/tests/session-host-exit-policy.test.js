'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { pooledKillAction } = require('../lib/session-host-exit-policy');
const { listenSecureControlServer } = require('../workers/secure-control-listener');
const {
  modelExecutionRecipeFromEnv,
  modelExecutionRecipeMetadata,
} = require('../lib/model-execution-recipe-metadata');
const { extractFunctionSource } = require('./helpers/source-slice');

// parkSession + its five private helpers moved VERBATIM out of server.js into
// lib/session-park.js, where they read server.js bindings as `_deps.<name>`; append the module
// with that seam prefix stripped so the extractFunctionSource anchors below still resolve against
// the moved bodies. Every assertion is unchanged.
const SERVER_SOURCE = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-park.js'), 'utf8').replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '').replace(/require\('\.\//g, "require('./lib/");

const NATIVE_RECIPE = {
  version: 1,
  ctmSessionId: 'session-native',
  processGeneration: 3,
  harness: 'codex-cli',
  providerThreadId: '5e55a944-5e55-485d-873d-bc49d5ee4bda',
  routeId: null,
  wireModelId: null,
  profileFingerprint: null,
  factsRevision: null,
  transitionId: null,
};

test('host recipe parser accepts native and routed launch receipts and returns sanitized metadata', () => {
  const native = modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(NATIVE_RECIPE) });
  assert.deepEqual(native, NATIVE_RECIPE);
  assert.deepEqual(modelExecutionRecipeMetadata(native), { modelExecutionRecipe: NATIVE_RECIPE });
  assert.notEqual(modelExecutionRecipeMetadata(native).modelExecutionRecipe, native);

  const routed = {
    ...NATIVE_RECIPE,
    harness: 'claude-code',
    providerThreadId: null,
    routeId: 'route-7',
    wireModelId: '@provider/model-canonical-v2',
    profileFingerprint: 'a'.repeat(64),
    factsRevision: 'b'.repeat(64),
    transitionId: 'transition-42',
  };
  assert.deepEqual(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(routed) }), routed);
  assert.deepEqual(modelExecutionRecipeFromEnv({}), undefined);
  assert.deepEqual(modelExecutionRecipeMetadata(native, { sessionId: 'other-session', processGeneration: 3 }), {});
  assert.deepEqual(modelExecutionRecipeMetadata(native, { sessionId: NATIVE_RECIPE.ctmSessionId, processGeneration: 4 }), {});
});

test('host recipe keeps only the optional nonsecret source-environment availability reference', () => {
  for (const reference of ['captured-empty', 'private-owner-required']) {
    const recipe = { ...NATIVE_RECIPE, sourceEnvironmentReference: reference };
    assert.deepEqual(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(recipe) }), recipe);
    assert.deepEqual(modelExecutionRecipeMetadata(recipe, { sessionId: recipe.ctmSessionId,
      processGeneration: recipe.processGeneration }), { modelExecutionRecipe: recipe });
  }
  assert.deepEqual(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify(NATIVE_RECIPE) }), NATIVE_RECIPE,
    'legacy recipes without a marker remain valid and distinguishable from captured-empty');
  for (const value of ['unknown', '', null, { key: 'secret' }]) {
    assert.equal(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: JSON.stringify({
      ...NATIVE_RECIPE, sourceEnvironmentReference: value,
    }) }), undefined);
  }
});

test('host recipe parser rejects malformed, oversized, mismatched, and secret-bearing receipts without throwing', () => {
  const invalid = [
    '{',
    JSON.stringify({ ...NATIVE_RECIPE, processGeneration: 0 }),
    JSON.stringify({ ...NATIVE_RECIPE, unexpected: 'extra' }),
    JSON.stringify({ ...NATIVE_RECIPE, token: 'secret' }),
    JSON.stringify({ ...NATIVE_RECIPE, prompt: 'private prompt' }),
    'x'.repeat(4097),
  ];
  for (const value of invalid) {
    assert.doesNotThrow(() => modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: value }));
    assert.equal(modelExecutionRecipeFromEnv({ CTM_MODEL_EXECUTION_RECIPE: value }), undefined);
  }
  assert.deepEqual(modelExecutionRecipeMetadata({ token: 'secret' }), {});
});

function runParkAuditBranch(procCount, auditFailed = false, survivorPids = []) {
  const parkStart = SERVER_SOURCE.indexOf('async function parkSession(');
  assert.ok(parkStart >= 0, 'parkSession source anchor must exist');
  // Bound precisely the audit IfStatement, excluding the SIGKILL wait before it
  // and the newly fenced physical verification after it.
  const branchStart = SERVER_SOURCE.indexOf('  if (!exited) {\n    const queueBeforeAudit', parkStart);
  const branchEnd = SERVER_SOURCE.indexOf('\n\n  const queueBeforeVerification', branchStart);
  assert.ok(branchStart > parkStart && branchEnd > branchStart,
    'parkSession process-audit branch anchors must exist');
  const providerStates = [];
  const auditCalls = [];
  const sandbox = {
    exited: false,
    exitPromise: new Promise(() => {}),
    pgid: 42,
    rssBeforeMB: 12,
    // parkSession now captures the agent's descendant pid set before the signal and
    // forwards it to this audit call site; the sliced branch reads that binding.
    descendantPidsBefore: [101],
    decision: { reason: 'idle' },
    session: {
      id: 'audit-clean', ptyProcess: { pid: 42 }, _parking: true,
      _parkingPromise: Promise.resolve(), _lifecycleState: 'parking', _exited: false, _parkingInputQueue: [],
    },
    _auditParkedProcessGroup: async (...args) => { auditCalls.push(args); return { procCount, auditFailed, survivorPids }; },
    postSignalCurrent: () => true,
    finishStaleAfterSignal: () => assert.fail('current audit policy fixture must not enter stale-lifetime cleanup'),
    _signalLifecycleProcessGroup: () => true,
    _lifecycleConfig: { parkTermGraceMs: 0 },
    setTimeout: (callback) => { callback(); return {}; },
    sessionInputAuthority: { observeProvider: ({ status }) => providerStates.push(status) },
    finishTransition: (value) => value,
    finishParkAttempt: (value) => value,
  };
  vm.createContext(sandbox);
  const branch = SERVER_SOURCE.slice(branchStart, branchEnd);
  vm.runInContext(`async function exercise() {\n${branch}\nreturn { continued: true, exited, session };\n}\nthis.exercise = exercise;`, sandbox, {
    filename: 'server.js#parkSession-process-audit',
  });
  return sandbox.exercise().then(result => ({ result, providerStates, session: sandbox.session, auditCalls }));
}

async function runParkPostCensusBoundary(scenario) {
  const parkStart = SERVER_SOURCE.indexOf('async function parkSession(');
  assert.ok(parkStart >= 0, 'parkSession source anchor must exist');
  const boundaryStart = SERVER_SOURCE.indexOf('  let descendantPidsBefore = [];', parkStart);
  const signalStart = SERVER_SOURCE.indexOf('  session._parkingSignalSent = true;', boundaryStart);
  const boundaryEnd = SERVER_SOURCE.indexOf('\n  // The grace timer is cleared the moment the race settles', signalStart);
  assert.ok(boundaryStart > parkStart && signalStart > boundaryStart && boundaryEnd > signalStart,
    'post-census parking boundary anchors must exist');
  const pty = { pid: 42 };
  const session = { id: 'census-owner', ptyProcess: pty, _launchPlanGeneration: 7,
    _parking: true, _parkingPromise: {}, _parkingSignalSent: false, _parkingAbortRequested: false,
    _parkingInputQueue: [], _parkingInputGeneration: 1, _parkExitedAt: 0,
    _lifecycleState: 'parking', _lifecycleInputInFlight: false };
  const parkingTransition = session._parkingPromise;
  const lifetime = { ptyProcess: pty, generation: 7 };
  let activeSession = session;
  let finishCensus;
  let announceCensusStarted;
  const censusStarted = new Promise((resolve) => { announceCensusStarted = resolve; });
  const broadcasts = [];
  const snapshots = [];
  const signals = [];
  const replacement = { id: session.id, ptyProcess: { pid: 84 }, _launchPlanGeneration: 8,
    _parking: false, _parkingPromise: null, _parkingInputQueue: [], _lifecycleState: 'live' };
  const replacementBefore = { ...replacement, ptyProcess: replacement.ptyProcess };
  const sandbox = {
    _sessionResourceSampler: { sampleDescendants: async () => {
      announceCensusStarted();
      return new Promise((resolve) => { finishCensus = () => resolve({ descendantPids: [101] }); });
    } },
    console: { warn() {} }, session, pgid: 42, resolveParkingTransition: () => {}, parkingTransition,
    lifetime, getSession: () => activeSession,
    lifetimeMatches: () => activeSession === session && session.ptyProcess === pty && session._launchPlanGeneration === 7,
    parkOwnerMatches: () => activeSession === session,
    decision: { protections: [] }, inputGeneration: 1, reason: 'idle',
    drainDeferredInputs: () => ({ data: [], entries: [], stale: [] }),
    _writeLifecyclePty() {}, _promoteDeferredRuntimeInputs() {}, _dropDeferredRuntimeInputs() {},
    broadcastToSession: (_id, _session, payload) => broadcasts.push(payload.type),
    broadcastSessionList: () => broadcasts.push('session-list'),
    finishParkAttempt: (result) => result,
    _lifecycleConfig: { parkPreSignalGraceMs: 0 }, setTimeout(callback) { callback(); return {}; },
    _lifecycleTranscriptStat: async () => ({ unknown: false }),
    _snapshotSessionScrollbackToFile: async () => { snapshots.push('snapshot'); return true; },
    _readScrollbackSnapshotForRestoreAsync: async () => ({ data: 'snapshot' }),
    parkDecision: () => ({ eligible: true, protections: [] }),
    _signalLifecycleProcessGroup: () => { signals.push('signal'); return true; },
    Date,
  };
  vm.createContext(sandbox);
  const source = SERVER_SOURCE.slice(boundaryStart, boundaryEnd);
  vm.runInContext(`async function exercise() {\n${source}\nreturn { session, descendantPidsBefore };\n}\nthis.exercise = exercise;`, sandbox, {
    filename: 'server.js#parkSession-post-census-boundary',
  });
  const pending = sandbox.exercise();
  await censusStarted;
  if (scenario === 'replacement') activeSession = replacement;
  else if (scenario === 'abort') session._parkingAbortRequested = true;
  else if (scenario === 'early-exit') session._parkExitedAt = Date.now();
  finishCensus();
  const result = await pending;
  assert.equal(broadcasts.includes('session-parking'), false, `${scenario}: no stale parking event is published`);
  assert.deepEqual(snapshots, [], `${scenario}: no snapshot work follows a failed post-census fence`);
  assert.deepEqual(signals, [], `${scenario}: no process-group signal follows a failed post-census fence`);
  if (scenario === 'replacement') assert.deepEqual(replacement, replacementBefore, 'the replacement registry owner is unchanged');
  return result;
}

function createSecureControlServer() {
  const calls = [];
  return {
    calls,
    listen(socketPath, callback) {
      calls.push(['listen', socketPath]);
      callback();
    },
    close() { calls.push(['close']); },
  };
}

function createSecureControlFakeTimers() {
  const pending = [];
  return {
    setTimeoutFn(callback, delay) {
      const timer = { callback, delay, cleared: false };
      pending.push(timer);
      return timer;
    },
    clearTimeoutFn(timer) { timer.cleared = true; },
    pending,
  };
}

test('pooled kill cannot cancel the only pending PTY exit notification', () => {
  assert.equal(pooledKillAction({
    ptyProcess: {},
    ptyClosed: true,
    exitFinalizeTimer: {},
  }), 'await-exit-finalize');
});

test('pooled kill terminates a live PTY and cleans an already-finalized mirror', () => {
  assert.equal(pooledKillAction({
    ptyProcess: {},
    ptyClosed: false,
    exitFinalizeTimer: null,
  }), 'kill-pty');
  assert.equal(pooledKillAction({
    ptyProcess: {},
    ptyClosed: true,
    exitFinalizeTimer: null,
  }), 'cleanup');
  assert.equal(pooledKillAction(null), 'absent');
});

// The 'linger' trigger is what the pool worker asks
// on control loss / {shutdown, intent:'restart'} -- a live PTY must be left alone
// (not killed), while every other state collapses to the same action as the default
// 'kill' trigger, because there is no live PTY left to linger for.
test('linger trigger leaves a live PTY session alone instead of killing it', () => {
  assert.equal(pooledKillAction({
    ptyProcess: {},
    ptyClosed: false,
    exitFinalizeTimer: null,
  }, { trigger: 'linger' }), 'linger');
});

test('linger trigger still defers to the pending exit finalizer', () => {
  assert.equal(pooledKillAction({
    ptyProcess: {},
    ptyClosed: true,
    exitFinalizeTimer: {},
  }, { trigger: 'linger' }), 'await-exit-finalize');
});

test('linger trigger cleans up a session whose PTY already fully exited', () => {
  assert.equal(pooledKillAction({
    ptyProcess: {},
    ptyClosed: true,
    exitFinalizeTimer: null,
  }, { trigger: 'linger' }), 'cleanup');
  assert.equal(pooledKillAction(null, { trigger: 'linger' }), 'absent');
});

test('a process audit that finds no survivors continues the successful park path', async () => {
  const { result, providerStates } = await runParkAuditBranch(0);
  assert.equal(result.continued, true,
    'an audit-clean process group must not return process_exit_timeout');
  assert.equal(result.exited, true);
  assert.equal(result.session._lifecycleState, 'exited');
  assert.equal(result.session.ptyProcess, null);
  assert.equal(result.session._parking, true, 'the successful transaction owns parking cleanup later');
  assert.deepEqual(providerStates, ['exited']);
});

test('a process audit that finds survivors preserves the timeout failure and live lifecycle', async () => {
  const { result, providerStates, session } = await runParkAuditBranch(1);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'process_exit_timeout');
  assert.equal(result.statusCode, 500);
  assert.equal(session._lifecycleState, 'live');
  assert.equal(session._parking, false);
  assert.equal(session._parkingPromise, null);
  assert.deepEqual(providerStates, []);
});

test('a failed process audit never converts unknown process state into a successful park', async () => {
  const { result, providerStates, session } = await runParkAuditBranch(0, true);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'process_exit_timeout');
  assert.equal(result.statusCode, 500);
  assert.equal(session._lifecycleState, 'live');
  assert.equal(session.ptyProcess?.pid, 42);
  assert.equal(session._exited, false);
  assert.equal(session._parking, false);
  assert.equal(session._parkingPromise, null);
  assert.deepEqual(providerStates, []);
});

// The pre-signal descendant census captured by parkSession must reach this audit call
// site as the 4th argument -- otherwise the survivor census never sees the pids to look for.
// A survivor outside the agent's pgid is reported, never a reason to refuse the park -- the
// timeout branch keeps asking only whether the agent's OWN group is gone.
test('a surviving out-of-group descendant does not turn a clean group audit into process_exit_timeout', async () => {
  const { result } = await runParkAuditBranch(1, false, [101]);
  assert.notEqual(result?.code, 'process_exit_timeout',
    'procCount 1 made up entirely of survivorPids must read as an empty agent group');
});

test('parkSession forwards the pre-signal descendant set into the process audit', async () => {
  const { auditCalls } = await runParkAuditBranch(0);
  assert.deepEqual(auditCalls, [['audit-clean', 42, 12, [101]]]);
});

test('held descendant census fences replacement, abort request, and early exit before parking publication', async () => {
  for (const scenario of ['replacement', 'abort', 'early-exit']) {
    await runParkPostCensusBoundary(scenario);
  }
});

// The REAL _auditParkedProcessGroup, sliced out of server.js, must (a) forward the pre-signal descendant
// set to the sampler as its second argument, and (b) surface the sampler's survivorPids on the
// park-orphan diagnostic while keeping the pgid rollup's existing log/diagnostic shapes.
function loadAuditParkedProcessGroup(sandbox) {
  const ctx = Object.assign({ console }, sandbox);
  vm.runInNewContext(
    extractFunctionSource(SERVER_SOURCE, '_auditParkedProcessGroup', { kind: 'function' }).text
      + '\nthis._fn = _auditParkedProcessGroup;',
    ctx,
  );
  return ctx;
}

// The sliced function runs in a vm realm, so its objects/arrays have that realm's prototypes and
// fail a strict deep-equal against host-realm literals. Normalize through JSON before comparing.
const plain = (value) => JSON.parse(JSON.stringify(value));

function auditSandbox(group) {
  const sampleCalls = [];
  const diagnostics = [];
  const warnings = [];
  return {
    sampleCalls,
    diagnostics,
    warnings,
    ctx: loadAuditParkedProcessGroup({
      console: { warn: (...parts) => warnings.push(parts.join(' ')), log: () => {} },
      _sessionResourceSampler: {
        sampleProcessGroup: async (...args) => {
          sampleCalls.push(args);
          return typeof group === 'function' ? group(...args) : group;
        },
      },
      _lifecycleOrphanGroups: new Map(),
      _lifecycleOrphanEvents: 0,
      recordSessionDiagnostic: (...args) => diagnostics.push(args),
    }),
  };
}

test('the park audit forwards the pre-signal descendant set and reports survivorPids', async () => {
  const harness = auditSandbox({ pgid: 100, rssMB: 12, cpuPct: 0, procCount: 1, pids: [101], survivorPids: [101] });
  const result = await harness.ctx._fn('session-abc', 100, 7, [101, 102, 103]);

  assert.deepEqual(harness.sampleCalls, [[100, [101, 102, 103]]],
    'the 4th _auditParkedProcessGroup argument must reach sampleProcessGroup as its 2nd');
  assert.equal(harness.ctx._lifecycleOrphanGroups.size, 1);
  assert.deepEqual(plain(harness.ctx._lifecycleOrphanGroups.get(100)),
    { pgid: 100, rssMB: 12, cpuPct: 0, procCount: 1, pids: [101], survivorPids: [101] },
    'the sampler group as returned (carrying survivorPids) is what is stored');
  assert.equal(harness.ctx._lifecycleOrphanEvents, 1);
  assert.ok(
    harness.warnings.some(line => line.startsWith('[lifecycle] park-orphan ') && line.includes('pids=101')),
    `expected a park-orphan warn line naming pids=101, got ${JSON.stringify(harness.warnings)}`,
  );
  assert.deepEqual(plain(harness.diagnostics), [['session-abc', 'park-orphan',
    { pgid: 100, pids: [101], orphanMB: 12, victimRssMB: 7, survivorPids: [101] }]]);
  assert.equal(result.procCount, 1);
  assert.equal(result.orphanMB, 12);
  assert.equal(result.victimRssMB, 7);
});

test('a clean audit still records park-process-group-gone unchanged', async () => {
  const harness = auditSandbox({ pgid: 100, rssMB: 0, cpuPct: 0, procCount: 0, pids: [] });
  const result = await harness.ctx._fn('session-abc', 100, 12, [101, 102, 103]);

  assert.deepEqual(harness.ctx._lifecycleOrphanGroups.size, 0, 'a gone group leaves no orphan entry');
  assert.equal(harness.ctx._lifecycleOrphanEvents, 0);
  assert.equal(harness.warnings.length, 0, 'no park-orphan warn on the clean path');
  assert.deepEqual(plain(harness.diagnostics), [['session-abc', 'park-process-group-gone',
    { pgid: 100, orphanMB: 0, victimRssMB: 12 }]]);
  assert.equal(result.procCount, 0);
});

// Secure host boot termination: a permission-failure listener is closed before its
// owner-formatted error is flushed, and every fatal path exits exactly once.
test('secure control listener prepares permissions before ready', () => {
  const server = createSecureControlServer();
  const calls = server.calls;
  listenSecureControlServer(server, '/tmp/ctm/control.sock', () => calls.push(['ready']), () => {}, {
    mkdirSync: (dir, options) => calls.push(['mkdir', dir, options.mode]),
    chmodSync: (target, mode) => calls.push(['chmod', target, mode]),
    unlinkSync: (target) => calls.push(['unlink', target]),
    exit: (code) => calls.push(['exit', code]),
  });
  assert.deepEqual(calls, [
    ['mkdir', '/tmp/ctm', 0o700],
    ['chmod', '/tmp/ctm', 0o700],
    ['unlink', '/tmp/ctm/control.sock'],
    ['listen', '/tmp/ctm/control.sock'],
    ['chmod', '/tmp/ctm/control.sock', 0o600],
    ['ready'],
  ]);
});

test('secure control listener closes before reporting and waits for report completion before exit', () => {
  const server = createSecureControlServer();
  const calls = server.calls;
  const timers = createSecureControlFakeTimers();
  const exits = [];
  let complete;
  listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), (error, stage, done) => {
    calls.push(['report', error.message, stage]);
    complete = done;
  }, {
    mkdirSync() {},
    chmodSync(target) {
      if (target.endsWith('.sock')) throw new Error('socket chmod denied');
    },
    unlinkSync() {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  });
  assert.deepEqual(calls, [
    ['listen', '/tmp/ctm/control.sock'],
    ['close'],
    ['report', 'socket chmod denied', 'socket'],
  ]);
  assert.equal(exits.length, 0);
  assert.equal(timers.pending.length, 1);
  assert.equal(timers.pending[0].delay, 1000);
  complete();
  complete();
  assert.deepEqual(exits, [1]);
  assert.equal(timers.pending[0].cleared, true);
});

test('secure control listener exits when the report completion callback never fires', () => {
  const server = createSecureControlServer();
  const timers = createSecureControlFakeTimers();
  const exits = [];
  listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), () => {}, {
    mkdirSync() {},
    chmodSync(target) {
      if (target.endsWith('.sock')) throw new Error('socket chmod denied');
    },
    unlinkSync() {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  });
  assert.deepEqual(exits, []);
  timers.pending[0].callback();
  timers.pending[0].callback();
  assert.deepEqual(exits, [1]);
});

test('secure control listener exits once when report completion is synchronous', () => {
  const server = createSecureControlServer();
  const timers = createSecureControlFakeTimers();
  const exits = [];
  listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), (error, stage, done) => {
    assert.equal(stage, 'socket');
    assert.match(error.message, /socket chmod denied/);
    done();
    done();
  }, {
    mkdirSync() {},
    chmodSync(target) {
      if (target.endsWith('.sock')) throw new Error('socket chmod denied');
    },
    unlinkSync() {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  });
  assert.deepEqual(exits, [1]);
  assert.equal(timers.pending[0].cleared, true);
});

test('secure control listener exits when only the reporter throws', () => {
  const server = createSecureControlServer();
  const timers = createSecureControlFakeTimers();
  const exits = [];
  assert.throws(() => listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), () => {
    throw new Error('reporter failed');
  }, {
    mkdirSync() {},
    chmodSync(target) {
      if (target.endsWith('.sock')) throw new Error('socket chmod denied');
    },
    unlinkSync() {},
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  }), /reporter failed/);
  assert.deepEqual(exits, [1]);
  assert.equal(timers.pending[0].cleared, true);
});

test('secure control listener exits after permission failure even if reporter and close throw', () => {
  const server = createSecureControlServer();
  server.close = () => { server.calls.push(['close']); throw new Error('close failed'); };
  const exits = [];
  assert.throws(() => listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), () => {
    throw new Error('reporter failed');
  }, {
    mkdirSync() {},
    chmodSync() { throw Object.assign(new Error('chmod denied'), { code: 'EACCES' }); },
    unlinkSync() {},
    exit: (code) => exits.push(code),
  }), /reporter failed/);
  assert.deepEqual(server.calls, [['close']]);
  assert.deepEqual(exits, [1]);
});

test('secure control listener exits after socket permission failure when close throws', () => {
  const server = createSecureControlServer();
  server.close = () => { throw new Error('close failed'); };
  const reports = [];
  const exits = [];
  assert.throws(() => listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), (error, stage) => {
    reports.push([error.message, stage]);
  }, {
    mkdirSync() {},
    chmodSync(target) {
      if (target.endsWith('.sock')) throw new Error('socket chmod denied');
    },
    unlinkSync() {},
    exit: (code) => exits.push(code),
  }), /close failed/);
  assert.deepEqual(reports, [
    ['socket chmod denied', 'socket'],
  ]);
  assert.deepEqual(exits, [1]);
});

test('secure control listener does not listen after directory preparation fails', () => {
  const server = createSecureControlServer();
  const reports = [];
  const exits = [];
  const timers = createSecureControlFakeTimers();
  listenSecureControlServer(server, '/tmp/ctm/control.sock', () => assert.fail('ready must not run'), (error, stage) => {
    reports.push([error.message, stage]);
  }, {
    mkdirSync() { throw new Error('mkdir denied'); },
    chmodSync() { assert.fail('chmod must not run'); },
    unlinkSync() { assert.fail('unlink must not run'); },
    setTimeoutFn: timers.setTimeoutFn,
    clearTimeoutFn: timers.clearTimeoutFn,
    exit: (code) => exits.push(code),
  });
  assert.deepEqual(reports, [['mkdir denied', 'directory']]);
  assert.deepEqual(server.calls, [['close']]);
  assert.deepEqual(exits, []);
  timers.pending[0].callback();
  assert.deepEqual(exits, [1]);
});

test('secure control listener lets ready callback failures propagate', () => {
  const server = createSecureControlServer();
  const exits = [];
  assert.throws(() => listenSecureControlServer(server, '/tmp/ctm/control.sock', () => {
    throw new Error('ready callback failed');
  }, () => assert.fail('ready callback failure must not be reported as permission failure'), {
    mkdirSync() {},
    chmodSync() {},
    unlinkSync() {},
    exit: (code) => exits.push(code),
  }), /ready callback failed/);
  assert.deepEqual(exits, []);
});

// _lifecycleBackgroundLease reads the status ledger's non-leased background entries and
// folds them into the one receipt shape the park journal and /api/diagnostics/lifecycle
// both carry. It is a pure read of the ledger; a session without one yields null.
function loadSlicedFunction(name) {
  const ctx = { console };
  vm.runInNewContext(
    extractFunctionSource(SERVER_SOURCE, name, { kind: 'function' }).text
      + `\nthis._fn = ${name};`,
    ctx,
  );
  return ctx;
}

test('_lifecycleBackgroundLease folds shell + task entries into one summary', () => {
  const entries = [
    { id: 'sh1', type: 'shell', label: 'sleep 600', firstSeenAt: 1000, expiresAt: 9000, renewedAt: 5000, renewals: 2, capCrossedAt: 2000 },
    { id: 'tk1', type: 'task', label: 'build', firstSeenAt: 500, expiresAt: 7000 },
  ];
  const ctx = loadSlicedFunction('_lifecycleBackgroundLease');
  ctx._statusLedgerFor = () => ({ backgroundSnapshot: () => ({ declared: true, observedAt: 42, entries }) });

  assert.deepEqual(plain(ctx._fn({ id: 's1' }, 12_345)), {
    shells: 1, tasks: 1, firstSeenAt: 500, renewedAt: 5000, expiresAt: 7000, renewals: 2, capCrossed: 1,
    quiet: 0, activeAt: 0, // a stub ledger has no backgroundQuiet, so nothing is quiet
  });
  assert.equal(ctx._fn({ id: 's1' }, 12_345).renewals, 2, 'renewals sums across entries');
});

test('_lifecycleBackgroundLease is null without entries or without a ledger', () => {
  const ctx = loadSlicedFunction('_lifecycleBackgroundLease');

  ctx._statusLedgerFor = () => ({ backgroundSnapshot: () => ({ declared: false, observedAt: 0, entries: [] }) });
  assert.equal(ctx._fn({ id: 's1' }), null, 'an empty entry list yields null');

  ctx._statusLedgerFor = () => ({ backgroundSnapshot: () => null });
  assert.equal(ctx._fn({ id: 's1' }), null, 'a null snapshot yields null');

  ctx._statusLedgerFor = () => undefined;
  assert.equal(ctx._fn({ id: 's1' }), null, '_statusLedgerFor undefined yields null');

  ctx._statusLedgerFor = () => null;
  assert.equal(ctx._fn({ id: 's1' }), null, '_statusLedgerFor null yields null');

  ctx._statusLedgerFor = () => assert.fail('a null session must not reach _statusLedgerFor');
  assert.equal(ctx._fn(null), null, 'a null session yields null');
});

test('_lifecycleJournalGate keeps its nine keys and appends background last', () => {
  const ctx = loadSlicedFunction('_lifecycleJournalGate');
  const lease = { shells: 1, tasks: 0, firstSeenAt: 7, renewedAt: 8, expiresAt: 9, renewals: 3, capCrossed: 1 };
  ctx._sessionLifecycleView = () => ({
    cpuPct: 4, lastPtyOutputAt: 5, isActiveTab: true, visibilityGraceUntil: 6, liveStatus: 'idle',
  });
  ctx._lifecycleBackgroundLease = (session) => (session ? lease : null);

  const gate = ctx._fn({ id: 's1' }, { protections: ['background-shell'], idleMs: 100, trueIdleMs: 90 }, 'idle');
  assert.deepEqual(Object.keys(gate), [
    'protections', 'idleMs', 'trueIdleMs', 'cpuPct', 'lastPtyOutputAt', 'isActiveTab',
    'visibilityGraceUntil', 'liveStatus', 'config', 'background',
  ], 'the nine existing keys keep their order and background is appended last');
  assert.deepEqual(plain(gate), {
    protections: ['background-shell'], idleMs: 100, trueIdleMs: 90, cpuPct: 4, lastPtyOutputAt: 5,
    isActiveTab: true, visibilityGraceUntil: 6, liveStatus: 'idle', config: 'idle', background: lease,
  });
  assert.equal(ctx._fn(null, {}, 'cap').background, null, 'a null session round-trips a null background');
});
