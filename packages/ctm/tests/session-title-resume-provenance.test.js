'use strict';

// Session-name / agent-title precedence.
// A `create` that RESUMES an existing provider session must never yield a tier-1
// (user) name. Every resume sender echoes the row's own DISPLAYED title back — the desktop sidebar
// Resume and the review/sidebar Resume both send `label: sessionDisplayText(s)`, the resume-blocked
// card sends the row meta's title, the phone POST /api/sessions/resume sends the `title` it
// displays, and a hub-forwarded create carries the same `label`/`title` across the wire — and an
// echo is not user intent. So a resume leaves no `new_session_title` stamp, runs no
// `_persistSessionRenameOnDbOwner` (the rename op + the Claude native-title mirror) and rewrites no
// provenance: on a resume of a row that already has a title, the row's `title`,
// `title_source`, `title_status` and `title_status_reason` survive byte-for-byte.
//
// Tier: UNIT, no server boot, no port, no PTY, no real transcript. The REAL resolver
// (`resolveCreateLaunchParams`) decodes the REAL argv; the REAL post-spawn finalizer
// (`finalizeProviderSession`, whose `_persistSessionRenameOnDbOwner` call is the rename-op/mirror
// seam) runs against injected deps; and the REAL Memda twin (`createMemdaSession`) — the
// no-PTY create path whose `upsertSession` payload is reachable in the unit tier — runs against
// injected deps, so it is asserted on the payload production code builds, not on a copy of it.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { detectAgentType } = require('../lib/agent-capabilities');
const { extractResumeTarget } = require('../lib/session-history');
const { resolveCreateLaunchParams, resolveWorkerLaunchParams } = require('../lib/create/resolve-launch-params');
// test-reach: require the declaring module, not lib/session-create/response.js, which re-exports
// finalizeProviderSession from ./response-finalize (:24 destructure, :1286 re-export).
const { finalizeProviderSession } = require('../lib/session-create/response-finalize');
const { configure: configureTranscript, createMemdaSession } = require('../lib/session-create/transcript');
const { filterRemoteCreateForward } = require('../lib/remote-machine-create');

const CTM_ID = '11111111-1111-4111-8111-111111111111';
const AGENT_ID = '22222222-2222-4222-8222-222222222222';
const CODEX_THREAD = '33333333-3333-4333-8333-333333333333';
const TIER3_TITLE = 'CTM Generated';
const CWD = '/work/proj';

// The row every resume here resumes: the incident's tier-3 shape — an agent-authored name
// CTM displays, so each client echoes it straight back on the next resume.
const TIER3_ROW = Object.freeze({ title: TIER3_TITLE, userRenamed: false });
// The same row AFTER a real user rename (tier 1, written by the rename op): its provenance is
// already correct, so a resume must not restamp it either.
const TIER1_ROW = Object.freeze({ title: 'My Name', userRenamed: true });

// server.js:36560 `_isResumeLaunch`, verbatim for the two agent types this path covers: a non-null
// resumeInfo IS a resume. resumeInfo itself is decoded from the REAL argv by extractResumeTarget
// inside the resolver, so this predicate reads argv — no test here hands it a boolean.
function isResumeLaunchFn(_agentType, _args, resumeInfo) {
  return !!resumeInfo;
}

function launchCtx(msg, overrides = {}) {
  return {
    msg,
    ws: null,
    id: CTM_ID,
    preparedLaunchPlan: { existingTitle: TIER3_ROW },
    serverConfig: { SHELL: '/bin/zsh', HOME: '/Users/example-tester' },
    cwd: CWD,
    PORT: 3456,
    isResumeLaunchFn,
    codexResumeCwdGuardEnabled: false,
    nativeAgentModelArgsEnabled: false,
    nativeModelArgsTraceEnabled: false,
    codexSandboxFlagEnabled: false,
    approvalHookSandboxFlagEnabled: false,
    wsSend: () => {},
    detachOwnerMutation: () => {},
    recordCodexResumeCwdMismatch: () => {},
    withCodexResumeCd: (args) => args,
    prependMemdaBinToSessionPath: () => {},
    executionLocalityEnv: () => ({}),
    recordSessionDiagnostic: () => {},
    isPrimaryInstance: false,
    // The `-n <title>` launch seed's read-through cache, pinned to "cache hit, no user title" so
    // this file never reaches the DB through db-owner-client.
    seedTitle: null,
    ...overrides,
  };
}

// The four resume senders, in the shape each one builds on the wire.
const RESUME_SHAPES = [
  ['desktop sidebar Resume (public/js/core/session-commands.js:819-826)', {
    type: 'create', id: CTM_ID, cmd: 'claude', args: ['--resume', AGENT_ID], cwd: CWD, label: TIER3_TITLE,
  }],
  ['resume-blocked card (the row meta\'s title rides back as label AND title)', {
    type: 'create', id: CTM_ID, cmd: 'claude', args: ['--resume', AGENT_ID], cwd: CWD,
    title: TIER3_TITLE, label: TIER3_TITLE,
  }],
  ['phone POST /api/sessions/resume (server.js:38045-38053)', {
    id: CTM_ID, title: TIER3_TITLE, label: TIER3_TITLE, cmd: 'claude', args: ['--resume', AGENT_ID],
    cwd: CWD, _skipProjectConfig: true,
  }],
  ['Codex resume echo (`codex resume <threadId>`)', {
    type: 'create', id: CTM_ID, cmd: 'codex', args: ['resume', CODEX_THREAD], cwd: CWD, label: TIER3_TITLE,
  }],
];

// The real finalizer's deps. `_persistSessionRenameOnDbOwner` is the rename-op + mirror seam;
// everything else is a recorded no-op so the finalize path runs unmodified.
function finalizeFixture(existingTitle) {
  const renameCalls = [];
  const runtime = {
    LAUNCH_PLAN_CACHE_ENABLED: false,
    _detachOwnerMutation: (_kind, fn) => fn(),
    _queueCodexSessionLink: async () => ({ linked: true, thread: { id: CODEX_THREAD } }),
    _materializeRestoredSessionIndex: () => {},
    _persistSessionRenameOnDbOwner: (...args) => { renameCalls.push(args); },
    _sessionPayload: () => ({}),
    _sessionStream: null,
    _wsSend: () => {},
    broadcastSessionList: () => {},
    dbModule: { updateStartupTaskClaudeSession: () => {} },
    detectAgentType,
    extractResumeTarget,
    getAgentCapabilities: () => ({ resume: true }),
    path,
    recordSessionDiagnostic: () => {},
    setupQueueForSession: () => {},
  };
  const state = (params, msg) => ({
    args: params.args,
    branch: '',
    cmd: params.cmd,
    createAgentType: params.createAgentType,
    cwd: params.cwd,
    existingTitle,
    hasExplicitClientTitle: params.hasExplicitClientTitle,
    id: CTM_ID,
    msg,
    preparedLaunchPlan: { existingTitle },
    ptyProcess: { pid: 4242 },
    session: {
      id: CTM_ID, cmd: params.cmd, args: params.args, cwd: params.cwd,
      title: params.title, label: params.label,
      // What the launcher publishes (provider-process.js:1136 / transcript.js:22): an existing user
      // rename OR this create's own explicit title.
      userRenamed: !!(existingTitle?.userRenamed || params.hasExplicitClientTitle),
      _claudeSessionId: params.claudeResumeId || params._injectedSessionId || null,
    },
    startupPersistence: Promise.resolve(true),
    title: params.title,
    ws: null,
  });
  return { runtime, renameCalls, state };
}

for (const [name, msg] of RESUME_SHAPES) {
  test(`${name}: no tier-1 name, no rename op, no mirror`, () => {
    const params = resolveCreateLaunchParams(launchCtx(msg, { preparedLaunchPlan: { existingTitle: TIER3_ROW } }));
    assert.equal(params.isResumeLaunch, true, 'the REAL argv is a resume (not a stubbed flag)');
    assert.equal(params.claudeResumeId, msg.cmd === 'codex' ? CODEX_THREAD : AGENT_ID,
      'the resume target comes from the forwarded argv');
    assert.equal(params.hasExplicitClientTitle, false, 'a resume never yields a tier-1 name');
    assert.equal(!!(TIER3_ROW.userRenamed || params.hasExplicitClientTitle), false,
      'the published session stays tier 3');
    const fixture = finalizeFixture(TIER3_ROW);
    finalizeProviderSession(fixture.runtime, fixture.state(params, msg));
    assert.deepEqual(fixture.renameCalls, [],
      'a resume must not run the rename op / mirror');
  });
}

test('hub-forwarded resume (lib/remote-machine-create.js allowlist shape, no _isRestore)', () => {
  // The hub's own create frame: everything a hub-side client sent, machine routing aside.
  const hubSide = {
    type: 'create', id: CTM_ID, cmd: 'claude', args: ['--resume', AGENT_ID], cwd: CWD,
    label: TIER3_TITLE, title: TIER3_TITLE, cols: 120, rows: 40,
    env: { CTM_SECRET: 'never-crosses' }, _isRestore: false, machine: 'box-1',
  };
  const boxSide = filterRemoteCreateForward(hubSide);
  assert.ok(!('_isRestore' in boxSide), 'the hub strips _isRestore');
  assert.deepEqual(boxSide.args, ['--resume', AGENT_ID], 'the resume argv IS forwarded — the box-side gate must see it');
  assert.equal(boxSide.title, TIER3_TITLE, 'and so is the echoed title');
  const params = resolveCreateLaunchParams(launchCtx({ ...boxSide, type: 'create' }, {
    preparedLaunchPlan: { existingTitle: TIER3_ROW },
  }));
  assert.equal(params.isResumeLaunch, true);
  assert.equal(params.hasExplicitClientTitle, false);
  assert.equal(params.claudeResumeId, AGENT_ID);
  const fixture = finalizeFixture(TIER3_ROW);
  finalizeProviderSession(fixture.runtime, fixture.state(params, { ...boxSide, type: 'create' }));
  assert.deepEqual(fixture.renameCalls, [], 'the box runs the rename op / mirror no more than the hub does');
});

test('a brand-new create carrying a title is still tier 1, and still runs the rename op', () => {
  // New Session modal shape (public/js/core/session-commands.js:607): a title, no resume argv.
  const msg = { type: 'create', id: CTM_ID, cmd: 'claude', args: [], cwd: CWD, label: 'my name' };
  const params = resolveCreateLaunchParams(launchCtx(msg, { preparedLaunchPlan: {} }));
  assert.equal(params.isResumeLaunch, false);
  assert.equal(params.hasExplicitClientTitle, true);
  const fixture = finalizeFixture(null);
  finalizeProviderSession(fixture.runtime, fixture.state(params, msg));
  assert.deepEqual(fixture.renameCalls, [[CTM_ID, CTM_ID, 'my name']],
    'a real title on a brand-new create still reaches the rename op');
});

// A CTM-COMPOSED label declares itself with `titleIntent:'default'`, and the
// resolver writes it at tier 3 — no rename op, no tier-1 stamp. Each frame below is verbatim the one
// its sender builds on the wire (file + line named per shape), so a sender that drops the mark fails
// here. Absent `titleIntent` keeps today's semantics: the same label on a fresh create is tier 1.
const COMPOSED_TITLE_SENDERS = [
  ['Shell: (public/index.html:32914 continueInShell)', { label: `Shell: ${CWD}`, cwd: CWD }, true],
  ['Folder: (public/index.html:33422 openFolder)', { label: `Folder: ${CWD}`, cwd: CWD, cmd: 'open', args: [CWD] }, true],
  ['review session (public/js/reviews.js:861)', { label: 'proj (review)', cwd: CWD, cmd: 'claude' }, true],
  ['Code Review / Doc Review (public/js/reviews.js:3020)', { label: 'Code Review: main', cwd: CWD }, true],
  ['best-of attempt (server.js:4903 `_bestOfAttemptTitle`)', { title: 'Best of 1/3: fix the flaky test', cwd: CWD }, true],
  // The fork ALSO carries the provider's resume argv (landed `--resume <forkSessionId>`), so it
  // is tier 3 with or without the mark; the mark is what asks the sender to declare anyway.
  ['Claude Desktop fork (public/js/terminal/runtime-21.js:602 `_launchResumedAgentSession`)',
    { label: 'Desktop fork', cwd: CWD, cmd: 'claude', args: ['--resume', AGENT_ID] }, false],
];

for (const [name, shape, isFreshCreateWithoutMark] of COMPOSED_TITLE_SENDERS) {
  test(`${name} with titleIntent:'default' lands tier 3`, () => {
    const composed = { type: 'create', id: CTM_ID, cmd: 'claude', args: [], ...shape, titleIntent: 'default' };
    const params = resolveCreateLaunchParams(launchCtx(composed, { preparedLaunchPlan: {} }));
    assert.equal(params.hasExplicitClientTitle, false, 'a CTM-composed label is not a user rename');
    assert.equal(!!(params.existingTitle?.userRenamed || params.hasExplicitClientTitle), false,
      'the published session stays tier 3 (user_renamed=0)');
    const fixture = finalizeFixture(null);
    finalizeProviderSession(fixture.runtime, fixture.state(params, composed));
    assert.deepEqual(fixture.renameCalls, [], 'and never reaches the rename op / mirror');

    // The mark is the ONLY difference: the same shape without it is still a real title,
    // so an old client that sends no titleIntent causes no regression.
    const unmarked = { type: 'create', id: CTM_ID, cmd: 'claude', args: [], ...shape };
    assert.equal(resolveCreateLaunchParams(launchCtx(unmarked, { preparedLaunchPlan: {} })).hasExplicitClientTitle,
      isFreshCreateWithoutMark, 'the mark is what makes the composed label a default');
  });
}

test('a delegate-worker create (delegate-worker.js:510-521) is still tier 1', () => {
  // The REAL worker argv: a leaf spawn with no resume form, so the worker create is not a resume.
  const worker = resolveWorkerLaunchParams({
    agent: 'claude', alias: 'anthropic-oauth', model: 'claude-sonnet-5', token: 'ctmw_' + '5'.repeat(32),
    proxyPort: 3459, briefPath: '/tmp/brief.md', cwd: CWD, reportPath: '/tmp/report.md',
  });
  const msg = {
    id: CTM_ID, cmd: worker.cmd, args: worker.args, cwd: CWD, title: 'fix-the-flaky-test',
    model_id: 'claude-sonnet-5', createCwd: false, _isRestore: false, agentRole: 'worker',
    workerRow: { agent_role: 'worker' },
  };
  const params = resolveCreateLaunchParams(launchCtx(msg, { preparedLaunchPlan: {} }));
  assert.equal(params.isResumeLaunch, false, 'a fresh worker spawn carries no resume argv');
  assert.equal(params.hasExplicitClientTitle, true, 'the worker brief title is a real title');
});

// On the reachable persistence seam: the Memda twin (`createMemdaSession`, transcript.js:120-130)
// indexes the session through the SAME `upsertSession` the Claude/Codex path uses, so its payload is
// asserted directly here instead of by re-deriving the SQL arms.
function memdaFixture(upserts) {
  return {
    logError: () => {},
    now: () => 1_700_000_000_000,
    hostname: 'test-host',
    resolveMemdaDefaultModelSelectionFromOwner: async () => ({ model_id: 'memda-model', model_provider: 'provider' }),
    memdaTranscriptPathForSession: () => '/tmp/ctm-memda-fixture/session.jsonl',
    memdaTranscript: {
      // The create/resume path resolves the transcript-store id through this seam
      // (lib/session-create/transcript.js:45,58, `stored chatSessionId || resolveSessionTranscriptId(...)`),
      // so the injected stub must carry it; the fixture keeps the rest of the I/O overridden so this
      // file still touches no real transcript.
      resolveSessionTranscriptId: (ctmSessionId) => (ctmSessionId ? `memda-${ctmSessionId}` : ''),
      ensureMemdaTranscriptPlain: async () => {},
      // `createMemdaSession` resolves the transcript-name id through this dep
      // (lib/session-create/transcript.js). In tools the id pair is the identity, so a bare CTM id
      // resolves to exactly `memda-<id>` (packages/shared/session-id.js resolveSessionAgentId).
      resolveSessionTranscriptId: (ctmSessionId) => `memda-${ctmSessionId}`,
      readSessionMeta: () => null,
      readLastEventInfo: () => null,
      createSession: () => ({ uuid: 'u1' }),
      seedConversation: () => ({ records: [], lastUuid: null }),
      readLastUuid: () => null,
    },
    memdaActivityRecencyEnabled: false,
    memdaActivityRecency: { durableActivitySeed: () => ({}) },
    smartRoutingManager: { normalizeAutoRoutingMode: (value) => value, normalizeAgentFilter: (value) => value },
    attentionMarkerMs: () => 0,
    setSessionAttentionFields: () => {},
    setSession: () => {},
    setupQueueForSession: () => {},
    telemetry: { track: () => {} },
    recordMemdaTranscriptAppend: () => {},
    detachOwnerMutation: (_kind, fn) => fn(),
    dbModule: { upsertSession: (_id, data) => { upserts.push(data); return true; } },
    addStartupTaskWithRetry: () => {},
    sendMemdaSessionCreated: () => {},
    sendMemdaSessionHistory: async () => {},
    sendMemdaHistoryErrorFrame: () => {},
    broadcastSessionList: () => {},
  };
}

async function runMemdaCreate(msg, existingTitle) {
  const upserts = [];
  configureTranscript(() => memdaFixture(upserts));
  const params = resolveCreateLaunchParams(launchCtx(msg, {
    preparedLaunchPlan: existingTitle ? { existingTitle } : {},
  }));
  await createMemdaSession({
    agentType: 'memda', cwd: CWD, id: CTM_ID, launchParams: params,
    msg, preparedLaunchPlan: existingTitle ? { existingTitle } : {}, ws: null,
  });
  assert.equal(upserts.length, 1, 'the Memda create path indexes the session exactly once');
  return { params, payload: upserts[0] };
}

for (const row of [TIER3_ROW, TIER1_ROW]) {
  test(`(Memda twin): a Memda resume of "${row.title}" sends no title provenance to upsertSession`, async () => {
    const { params, payload } = await runMemdaCreate(
      { id: CTM_ID, cmd: 'memda', args: [], cwd: CWD, resumeMemda: true, label: row.title },
      row,
    );
    assert.equal(params.hasExplicitClientTitle, false, 'reusing the transcript is not a rename');
    for (const key of ['title', 'userRenamed', 'titleSource', 'titleStatus', 'titleStatusReason']) {
      assert.ok(!(key in payload),
        `a resume must not send ${key} to upsertSession (got ${JSON.stringify(payload[key])})`);
    }
  });
}

test('(Memda twin) control: a brand-new Memda session still writes its own tier-1 name', async () => {
  const { payload } = await runMemdaCreate({ id: CTM_ID, cmd: 'memda', args: [], cwd: CWD, label: 'my name' }, null);
  assert.equal(payload.title, 'my name');
  assert.equal(payload.userRenamed, true);
  assert.equal(payload.titleSource, 'user');
  assert.equal(payload.titleStatus, 'user_renamed');
  assert.equal(payload.titleStatusReason, 'new_session_title');
});

// On the Claude/Codex persistence seam: `createProviderSession` builds the `sessionData` handed
// to `createSessionWithStartupTaskWithRetry` (provider-process.js:1446-1476). Driving it with a fake
// PTY (the tests/session-class.test.js fixture pattern) runs the REAL payload builder, so the claim
// "a resume does not restamp provenance" is asserted on the object production code passes to the
// atomic ctm_sessions write — the same write db.js's COALESCE/NULLIF arms read key-presence from.
function providerDeps(captured, overrides = {}) {
  return () => ({
    sessionInputAuthority: { observeProvider: () => {} },
    CODEX_RESUME_CWD_GUARD_ENABLED: false,
    RESUME_FIRSTBYTE_MS: 60_000,
    RESUME_LIFECYCLE_V2_ENABLED: true,
    _armResumeHardCeiling: () => {},
    _fireResumeFirstByteWatchdog: () => {},
    _fireResumeLoadingSafetyTimeout: () => {},
    _isAgentWorktreePath: () => false,
    _perfTracker: { runSyncProbed: (_n, fn) => fn() },
    _providerIdFromCmd: () => 'claude',
    _reportWorkerIpc: () => {},
    _resumeAttemptTracker: { begin: () => ({ attempt: 1 }) },
    _resumeLifecycleCoordinator: { begin: () => {} },
    _resumeLoadingAgentEnabled: () => true,
    _resumeLoadingMaxMs: () => 600_000,
    _resumeLoadingServerCore: () => true,
    _retireResumeGenerationLocalState: () => {},
    _sessionMcpProfileSetting: () => '',
    _setSessionAttentionFields: () => {},
    _spawnSessionPty: () => ({ pid: 4242, onData() {}, onExit() {}, kill() {} }),
    _providerRunningHoldMsForSession: () => 0,
    _stateSyncCreateSubscriptionOptions: () => ({}),
    _resyncViewingForSession: () => {},
    _stripAgentWorktreePath: (p) => p,
    _subscribeStateSyncClient: () => {},
    _useSessionHostProcessForPty: () => true,
    _viewerArbitration: () => {},
    _detachOwnerMutation: async () => {},
    _prepareScrollbackForSession: () => {},
    _wsSend: () => {},
    broadcastSessionList: () => {},
    createPtyStartupReservation: () => ({}),
    normalizeAgentType: (t) => t,
    resolveResumeGeneration: (g) => Number(g) || 1,
    _attentionMarkerMs: (v, fallback) => (Number(v) > 0 ? Number(v) : fallback),
    createSessionWithStartupTaskWithRetry: (args) => { captured.push(args); return Promise.resolve(true); },
    crypto: require('node:crypto'),
    dbModule: {},
    detectAgentType: () => 'claude',
    encodeClaudeProjectEntry: (c) => c,
    encodeProjectEntry: (c) => c,
    execFileCb: () => {},
    headlessWorker: { postMessage: () => {} },
    parseSessionStartMs: () => 0,
    path,
    recordSessionDiagnostic: () => {},
    restoreRuntime: { beginRestoreState: () => {} },
    _markRestoreInterruptionWaiting: () => {},
    seedClaudeModel: null,
    serverConfig: {},
    sessionEvents: { emit: () => {} },
    sessionHostManager: { isPooled: () => false },
    sessionRegistry: new Map(),
    statusHooks: { registerSession: () => {} },
    telemetry: { track: () => {} },
    claudeProjectDirForCwd: (c) => c,
    ...overrides,
  });
}

function driveProviderCreate(msg, stateOverrides = {}) {
  const captured = [];
  const providerProcess = require('../lib/session-create/provider-process');
  providerProcess.configure(providerDeps(captured));
  const id = 'sess-' + require('node:crypto').randomUUID();
  const state = {
    id, cmd: 'claude', args: ['--resume', AGENT_ID], cwd: CWD, cols: 80, rows: 24, env: {},
    createAgentType: 'claude', claudeResumeId: AGENT_ID,
    isResumeLaunch: true, title: TIER3_TITLE, label: TIER3_TITLE, model_id: 'm', model_provider: 'p',
    existingTitle: TIER3_ROW, hasExplicitClientTitle: false,
    preparedLaunchPlan: { cwdIsDirectory: false, generation: 1, resume: {} },
    ptyStartupAttempt: {}, restoreSeedSnapshot: null, restoreSeedPrepared: null,
    msg: { id, _isRestore: false, ...msg },
    ws: null,
    _launchParams: {},
    ...stateOverrides,
  };
  const out = providerProcess.createProviderSession(state);
  assert.ok(out && out.session, 'createProviderSession returned a session');
  for (const key of ['_resumeLoadingTimer', '_resumeFirstByteWatchdogTimer', '_resumeFirstFrameWatchdogTimer']) {
    clearTimeout(out.session[key]);
  }
  assert.equal(captured.length, 1, 'the non-restore create persists through exactly one startup-task write');
  return captured[0].sessionData;
}

test('(Claude/Codex path): a resume sessionData carries no title provenance', () => {
  const sessionData = driveProviderCreate({});
  for (const key of ['title', 'userRenamed', 'titleSource', 'titleStatus', 'titleStatusReason']) {
    assert.ok(!(key in sessionData),
      `a resume must not send ${key} to createSessionWithStartupTaskWithRetry (got ${JSON.stringify(sessionData[key])})`);
  }
  assert.equal(sessionData.provider, 'claude');
  assert.equal(sessionData.providerResumeId, '', 'the resume id is only mirrored for codex');
});

test('(Claude/Codex path) control: a brand-new create sessionData is still tier 1', () => {
  const sessionData = driveProviderCreate(
    { title: 'my name', label: 'my name' },
    {
      args: [], claudeResumeId: null, isResumeLaunch: false, title: 'my name', label: 'my name',
      existingTitle: null, hasExplicitClientTitle: true,
    },
  );
  assert.equal(sessionData.title, 'my name');
  assert.equal(sessionData.userRenamed, true);
  assert.equal(sessionData.titleSource, 'user');
  assert.equal(sessionData.titleStatus, 'user_renamed');
  assert.equal(sessionData.titleStatusReason, 'new_session_title');
});
