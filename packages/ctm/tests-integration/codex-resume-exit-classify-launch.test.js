'use strict';
// @test-inputs: ../lib/session-create/response.js ../lib/session-create/codex-resume-exit-classify.js ../lib/session-create/codex-update-exit.js
//
// The classifier itself is pinned in tests/codex-resume-exit-classify.test.js. What these
// cases prove is the WIRING: they never copy the exit handler — they slice the REAL
// `const onPtyExit = async (exitEvent) => {` out of lib/session-create/response.js, cut it at the
// auto-restart decision, and run it against stubbed collaborators. So a classifier that is present
// but never consulted (or consulted after the restart decision) fails here.
//
// The slice is `new Function`-built from the file's own text, so it is a source-drift alarm too:
// the markers below throw if the handler is renamed or the decision moves.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RESPONSE_PATH = path.join(__dirname, '..', 'lib', 'session-create', 'response.js');
const RESPONSE_SRC = fs.readFileSync(RESPONSE_PATH, 'utf8');
const { classifyCodexResumeExit } = require('../lib/session-create/codex-resume-exit-classify');
const { codexProviderMissingMessage } = require('../lib/session-create/codex-native-provider-gate');
// The provider-missing block now lives in `_blockCodexProviderMissingResumeExit`, a
// sibling of `onPtyExit` — extracted by name below so the slice still runs the REAL block, and the
// two leaf functions the exit handler now calls.
const { extractFunctionSource } = require('../tests/helpers/source-slice');
const { detectCodexUpdateExit, reportCodexUpdateExit } = require('../lib/session-create/codex-update-exit');

// The create-path exit handler (response.js) is the create path's twin of server.js's adopted
// `onPtyExit`. It is an arrow const inside installResponseRuntime, so it is sliced by marker
// rather than extracted by name. The slice ends where the ordinary exit-persistence path begins —
// i.e. it covers the classifier call AND the whole auto-restart decision + restart timer.
const START_MARKER = 'const onPtyExit = async (exitEvent) => {';
const END_MARKER = 'const exitPersistence = sessionExitPersistenceDecision({';

// Every free identifier the sliced region reads, plus the two the region's own preamble defines in
// production (`agentType`, `exitedBeforeResumeReady`). Passing them as one env object keeps the
// call sites readable; nothing here is a copy of production logic — they are spies/stubs.
const FREE_IDENTIFIERS = [
  'runtime',
  'console',
  'setTimeout',
  'clearTimeout',
  'setImmediate',
  'Promise',
  'MarkdownIt',
  'sessionPolicy',
  'canResumeAgent',
  '_shouldAutoRestartExitedSession',
  'isSessionResumeBlocked',
  'markSessionResumeBlocked',
  'classifyCodexResumeExit',
  'codexProviderMissingMessage',
  // The two leaf functions the exit handler gained. (`_blockCodexProviderMissingResumeExit`
  // is NOT here — its own source is run inside this same function body, below.)
  'detectCodexUpdateExit',
  'reportCodexUpdateExit',
  'handleCreatePrepared',
  'getAgentCapabilities',
  'resumeExitContext',
  'resumeFailureDetail',
  'markResumeFailureExit',
  '_logResumeOutcome',
  '_blockResumeAttempt',
  '_clearResumeLoading',
  '_resumeAttemptTracker',
  '_resumeLifecycleCoordinator',
  '_resumeRestartArgs',
  'queueEngine',
  'cleanAutoApprovalBuffer',
  'cleanIdleNotify',
  'isEarlyExit',
  'resolveLaunchFallback',
  '_runReadPoolOp',
  'dbModule',
  '_detachOwnerMutation',
  'mirrorSessionTitle',
  '_forceFlowResume',
  '_flushCodexComposerSemanticHold',
  '_flushInteractiveSyncFrameBuffer',
  '_flushScrollbackToDb',
  'flushOutput',
  '_approvalTransitionSnapshotPendingForExit',
  '_clearApprovalTransitionSnapshotTimer',
  '_reportWorkerIpc',
  '_releaseResumeStormBudgetIfHeld',
  '_executeGeometryRevokeGraceForSession',
  'processPtyData',
  '_revokeWorkerTokenOnCreatePathExit',
  'oauthProxySupervisor',
  'releaseAdmissionOnExit',
  'retireWorkerOnExit',
  'recordSessionExit',
  'RESUME_LIFECYCLE_V2_ENABLED',
  'RESUME_PHASE',
  'leadRouteCleanup',
  '_isShuttingDown',
  'require',
];

function buildOnPtyExit() {
  const start = RESPONSE_SRC.indexOf(START_MARKER);
  assert.ok(start > 0, `create-path onPtyExit not found in response.js (marker drifted): ${START_MARKER}`);
  const end = RESPONSE_SRC.indexOf(END_MARKER, start);
  assert.ok(end > start, `exit-persistence decision not found after onPtyExit (marker drifted): ${END_MARKER}`);
  const slice = RESPONSE_SRC.slice(start, end);
  // The provider-missing block moved into `_blockCodexProviderMissingResumeExit`, declared beside
  // `onPtyExit` rather than inside it. Its own source is evaluated in this same body so the slice's
  // call reaches the production implementation — a stub here would stop proving the block's
  // arguments (the classifier, the block code, the message).
  const helper = extractFunctionSource(RESPONSE_SRC, '_blockCodexProviderMissingResumeExit', {
    kind: 'function', sourcePath: RESPONSE_PATH,
  }).text;
  // Close the arrow right after the (complete) auto-restart block and surface what it decided, so a
  // test can assert the decision itself instead of only its side effects.
  // `codexProviderMissingExit` is the classification the helper returns (null when nothing matched).
  const body = `${helper}\n${slice}\n      return { reachedDecision: false, shouldAutoRestart,`
    + ` codexProviderMissingExit: typeof codexProviderMissingExit === 'undefined' ? null : codexProviderMissingExit };\n    };\n    return onPtyExit;`;
  const factory = new Function('env', `const __env = env;
${FREE_IDENTIFIERS.map((name) => `const ${name} = __env[${JSON.stringify(name)}];`).join('\n')}
${body}`);
  return factory;
}

function makeHarness({ output = '', agentType = 'codex', exitedBeforeResumeReady = true, restartCount = 0 } = {}) {
  const log = [];
  const blocked = new Map();
  const restarts = [];
  const diagnostics = [];
  const consoleLines = [];
  const session = {
    id: 'codex-exit-1',
    label: 'codex-exit-1',
    agentRole: 'lead',
    cmd: 'codex resume 01a15e69-0000-7000-8000-000000000000',
    args: ['resume', '01a15e69-0000-7000-8000-000000000000'],
    clients: [],
    _resumeAttemptOutput: output,
    _autoRestartCount: restartCount,
    _resumeAttemptState: { generation: 3, phase: 'loading' },
    _ptyExitLifecycle: { stage: '' },
  };
  const runtime = {
    id: session.id,
    session,
    sessionEvents: { emit: (name, payload) => log.push(`event:${name}`) },
    detectAgentType: () => agentType,
    recordSessionDiagnostic: (id, name, data) => diagnostics.push({ id, name, data }),
    _getHeadlessViewportText: async () => '',
    sessionInputAuthority: { observeProvider: () => log.push('observeProvider') },
    outputFlushTimer: null,
    _scrollbackDbTimer: null,
    _flushInteractiveSyncFrameBuffer: () => {},
    _flushCodexComposerSemanticHold: () => {},
    _flushScrollbackToDb: () => {},
    _wsSend: () => {},
  };
  const env = {
    runtime,
    console: { log: (line) => consoleLines.push(String(line)) },
    setTimeout: (fn, delay) => { restarts.push({ fn, delay }); return { unref() {} }; },
    clearTimeout: () => {},
    setImmediate: (fn) => { fn(); return 0; },
    Promise,
    sessionPolicy: () => ({ relaunchFromRestore: true, deferOnAbnormalExit: true }),
    canResumeAgent: () => true,
    // The REAL decision function (server.js:36536) is injected by the caller in production; the
    // harness reproduces its exact contract so a restart is only ever scheduled for the same inputs.
    _shouldAutoRestartExitedSession: ({ intentionalKill, exitCode, isResumable, exitedBeforeResumeReady: before, hasResumeIdentity, restartCount: count, maxAutoRestarts, resumeBlocked, updatedAgent }) => {
      const failedResume = before === true;
      const resumableFailure = isResumable === true && (failedResume || updatedAgent === true || Number(exitCode) !== 0);
      const hasRetryRecipe = !!hasResumeIdentity || failedResume;
      return !intentionalKill && resumableFailure && hasRetryRecipe
        && Number(count || 0) < Number(maxAutoRestarts || 0) && !resumeBlocked;
    },
    isSessionResumeBlocked: (id) => blocked.has(id),
    markSessionResumeBlocked: (id, info) => { blocked.set(id, info); log.push(`blocked:${info.code}`); },
    classifyCodexResumeExit,
    codexProviderMissingMessage,
    // The real leaf functions (the detector is inert here — the harness session records no
    // spawn identity, so every exit classifies as `binary_unchanged` and the reporter is a no-op).
    detectCodexUpdateExit,
    reportCodexUpdateExit,
    handleCreatePrepared: (...args) => { log.push('handleCreatePrepared'); return args; },
    getAgentCapabilities: () => ({ label: 'Codex' }),
    resumeExitContext: () => ({ failedBeforeReady: exitedBeforeResumeReady, preserveStartupTask: true, code: '', source: '' }),
    resumeFailureDetail: () => 'detail',
    markResumeFailureExit: () => log.push('markResumeFailureExit'),
    _logResumeOutcome: () => log.push('_logResumeOutcome'),
    _blockResumeAttempt: () => log.push('_blockResumeAttempt'),
    _clearResumeLoading: () => log.push('_clearResumeLoading'),
    _resumeAttemptTracker: {
      fail: () => ({ blocked: false, failures: 1 }),
      noteFirstByte: () => null,
    },
    _resumeLifecycleCoordinator: { onExit: () => log.push('coordinator.onExit'), dispatch: () => {} },
    _resumeRestartArgs: () => ['resume', '01a15e69-0000-7000-8000-000000000000'],
    queueEngine: { onSessionExit: () => log.push('queueEngine.onSessionExit') },
    cleanAutoApprovalBuffer: () => {},
    cleanIdleNotify: () => {},
    isEarlyExit: () => false,
    resolveLaunchFallback: () => null,
    _runReadPoolOp: () => ({ then: (fn) => { fn({}); return { catch: () => {} }; } }),
    dbModule: { getDbPath: () => '/tmp/none.db', setSessionTitleNew: () => {} },
    _detachOwnerMutation: (name, fn) => fn(),
    mirrorSessionTitle: () => ({ catch: () => {} }),
    _forceFlowResume: () => log.push('_forceFlowResume'),
    _flushCodexComposerSemanticHold: () => {},
    _flushInteractiveSyncFrameBuffer: () => {},
    _flushScrollbackToDb: () => {},
    flushOutput: () => {},
    _approvalTransitionSnapshotPendingForExit: () => false,
    _clearApprovalTransitionSnapshotTimer: () => {},
    _reportWorkerIpc: () => {},
    _releaseResumeStormBudgetIfHeld: () => {},
    _executeGeometryRevokeGraceForSession: () => {},
    processPtyData: () => {},
    _revokeWorkerTokenOnCreatePathExit: () => {},
    oauthProxySupervisor: { revokeWorkerToken: () => Promise.resolve() },
    releaseAdmissionOnExit: () => {},
    retireWorkerOnExit: () => {},
    recordSessionExit: () => {},
    RESUME_LIFECYCLE_V2_ENABLED: true,
    RESUME_PHASE: { READY: 'ready', CANCELLED: 'cancelled', BLOCKED: 'blocked' },
    leadRouteCleanup: null,
    _isShuttingDown: false,
    require: (spec) => { throw new Error(`unexpected require('${spec}') in the create-path onPtyExit slice`); },
  };
  const onPtyExit = buildOnPtyExit()(env);
  return { onPtyExit, session, runtime, blocked, restarts, diagnostics, consoleLines, log, env, exitedBeforeResumeReady };
}

test('a Codex exit before ready that names an unresolvable provider blocks once and never restarts', async () => {
  const failure = 'thread/resume failed: failed to load configuration: Model provider `ctm-lead` not found (code -32600)';
  const h = makeHarness({ output: `${failure}\n` });
  const decision = await h.onPtyExit({ exitCode: 1, signal: null });
  // Pre-fix this handler returned from the restart branch, so `decision` was undefined — that IS
  // the regression these cases pin.
  assert.ok(decision, 'the handler fell through the auto-restart branch instead of taking it');
  assert.equal(decision.shouldAutoRestart, false, 'the auto-restart decision itself is false');
  assert.deepEqual(decision.codexProviderMissingExit, { code: 'codex_provider_missing', provider: 'ctm-lead', line: failure });

  // Exactly one block, with the expected code, the matched LINE as detail, and deterministic:true.
  assert.equal(h.blocked.size, 1, 'markSessionResumeBlocked ran for this session');
  const record = h.blocked.get('codex-exit-1');
  assert.ok(record, 'the session is resume-blocked');
  assert.equal(record.code, 'codex_provider_missing');
  assert.equal(record.detail, failure, 'detail is the matched line');
  assert.equal(record.agentType, 'codex');
  assert.equal(record.deterministic, true);
  assert.match(record.message, /gateway provider `ctm-lead`/);
  assert.match(record.message, /pick a model for this session to relaunch it/);
  assert.equal(
    h.log.filter((entry) => entry === 'blocked:codex_provider_missing').length,
    1,
    'blocked exactly once (the ordinary defer path must not re-mark it)',
  );

  // The diagnostic is emitted once with the provider + exit code.
  assert.equal(h.diagnostics.length, 1);
  assert.equal(h.diagnostics[0].name, 'codex-provider-missing-exit');
  assert.deepEqual(h.diagnostics[0].data, { provider: 'ctm-lead', exitCode: 1 });

  // No restart: no timer armed, no auto-restarting line, handleCreatePrepared never reached.
  assert.equal(h.restarts.length, 0, 'no restart timer was armed');
  assert.equal(h.log.includes('handleCreatePrepared'), false, 'handleCreatePrepared was never called');
  assert.equal(
    h.consoleLines.some((line) => line.includes('auto-restarting')),
    false,
    'no "auto-restarting" console line',
  );
  assert.equal(h.session._restartTimer, undefined, 'no _restartTimer on the session');
});

test('the block wins even when the attempt had restarts left (never spends the budget)', async () => {
  const h = makeHarness({
    output: 'resume failed: Model provider `portkey-int-x-modal` not found (code -32600)',
    restartCount: 0,
  });
  await h.onPtyExit({ exitCode: 1, signal: null });
  assert.equal(h.restarts.length, 0);
  assert.equal(h.blocked.get('codex-exit-1').code, 'codex_provider_missing');
  assert.match(h.blocked.get('codex-exit-1').message, /portkey-int-x-modal/);
});

test('an exit before ready with other output keeps today\'s path — restart 1/3, 2 s backoff', async () => {
  const h = makeHarness({ output: 'Stream error: request timed out\n' });
  // The restart branch returns before the slice's epilogue, so the evidence here is its effects:
  // one armed timer + the log line, and no block on the session.
  await h.onPtyExit({ exitCode: 1, signal: null });

  assert.equal(h.blocked.size, 0, 'nothing is blocked for a transient startup fault');
  assert.equal(h.restarts.length, 1, 'exactly one restart was armed');
  assert.equal(h.restarts[0].delay, 2000, 'first restart backoff is 2 s');
  assert.ok(
    h.consoleLines.some((line) => /auto-restarting \(attempt 1\/3\)/.test(line)),
    `the "auto-restarting (attempt 1/3)" line is still logged; got: ${JSON.stringify(h.consoleLines)}`,
  );
  // The restart itself is a timer (2 s), so handleCreatePrepared is not reached synchronously.
  assert.equal(h.log.includes('handleCreatePrepared'), false);
});

test('an exit AFTER ready is unaffected — and an old attempt\'s phrase is gone (buffer reset per attempt)', async () => {
  // Same runtime shape, but the attempt reached READY before this exit, and the per-attempt buffer
  // was reset on the new attempt, so the earlier config-failure text is NOT in it.
  const h = makeHarness({ output: '', exitedBeforeResumeReady: false });
  h.session._resumeAttemptState = { generation: 4, phase: 'ready' };
  await h.onPtyExit({ exitCode: 0, signal: null });

  assert.equal(h.blocked.size, 0, 'a post-ready exit is never classified as a provider miss');
  assert.equal(h.diagnostics.length, 0, 'no codex-provider-missing-exit diagnostic');
  assert.equal(h.restarts.length, 0, 'a clean post-ready exit does not restart');
});

test('a post-ready crash with the phrase present in an OLD attempt buffer does not classify', async () => {
  // This is the exact hazard the per-attempt buffer removes: `_resumeAttemptOutput` still holds an
  // earlier attempt's text (it is only reset when the NEXT attempt starts writing), but the exit is
  // after ready. The handler gates on `exitedBeforeResumeReady`, so it must not read it.
  const h = makeHarness({
    output: 'old attempt: Model provider `ctm-lead` not found (code -32600)\n',
    exitedBeforeResumeReady: false,
  });
  h.session._resumeAttemptState = { generation: 4, phase: 'ready' };
  await h.onPtyExit({ exitCode: 1, signal: null });

  assert.equal(h.blocked.size, 0, 'the stale phrase is not a match for a post-ready exit');
  assert.equal(h.diagnostics.length, 0);
  // A post-ready resumable crash still takes the ordinary path (here: persistence decides, and the
  // harness's defer branch is outside the slice, so no restart timer is armed by the classifier).
  assert.equal(h.restarts.length, 0);
});

test('the classifier is only consulted for codex — a Claude lead with the same text is untouched', async () => {
  const h = makeHarness({
    output: 'Model provider `ctm-lead` not found (code -32600)\n',
    agentType: 'claude',
  });
  await h.onPtyExit({ exitCode: 1, signal: null });

  assert.equal(h.blocked.size, 0, 'a Claude lead is never classified by the Codex phrase');
  assert.equal(h.diagnostics.length, 0);
  assert.equal(h.restarts.length, 1, 'Claude keeps today\'s restart budget');
  assert.equal(h.restarts[0].delay, 2000);
});

test('the classifier call sits BEFORE the auto-restart decision in the real source', () => {
  // The provider-missing block moved into `_blockCodexProviderMissingResumeExit`, a sibling of `onPtyExit`
  // in the real source. The order that matters is unchanged — classify, then decide — so the anchors
  // follow the block: the helper declares the classifier, the exit handler calls the helper, and the
  // auto-restart decision comes after that call.
  const helper = extractFunctionSource(RESPONSE_SRC, '_blockCodexProviderMissingResumeExit', {
    kind: 'function', sourcePath: RESPONSE_PATH,
  });
  const helperIdx = helper.start;
  const classifyIdx = RESPONSE_SRC.indexOf('classifyCodexResumeExit(runtime.session._resumeAttemptOutput');
  // Searched from the END of the helper, so this is the exit handler's call, not the declaration.
  const callIdx = RESPONSE_SRC.indexOf('_blockCodexProviderMissingResumeExit(agentType, exitedBeforeResumeReady, exitCode)', helper.end);
  const decisionIdx = RESPONSE_SRC.indexOf('const shouldAutoRestart = sessionPolicy(runtime.session).relaunchFromRestore');
  assert.ok(helperIdx > 0, 'the extracted provider-missing helper is present in the real source');
  assert.ok(classifyIdx > helperIdx, 'the classifier call lives inside the extracted helper');
  assert.ok(callIdx > classifyIdx, 'the exit handler calls the helper');
  assert.ok(decisionIdx > callIdx, 'the classifier runs before the auto-restart decision');
  // and the restart is suppressed by the block the classifier wrote (the decision reads the block)
  assert.match(RESPONSE_SRC, /resumeBlocked: isSessionResumeBlocked\(runtime\.id\)/);
});
