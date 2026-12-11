'use strict';

// @test-inputs: ../lib/session-create/provider-process.js ../lib/agent-capabilities.js ../lib/session-create/provider-process/

// A NON-AGENT TERMINAL IS PERSISTED AS `provider='shell'`.
//
// The defect: `lib/session-create/provider-process.js` wrote
// `detectAgentType(cmd) || 'unknown'` into `ctm_sessions.provider`. Such rows are shells or sign-in
// terminals with 0 `agent_sessions` rows — a value no capability row exists for, which every reader
// had to special-case (the client normalized it to `claude`, so a Resume on an exited shell dialled
// `claude --resume` at the owning box and was refused deterministically with
// `missing_claude_transcript`).
//
// Tier: UNIT. No server boot, no port, no PTY, no port binding. The REAL `createProviderSession` is
// driven with an injected dependency getter (the tests/session-title-resume-provenance.test.js and
// tests/session-class.test.js fixture pattern) with the REAL `detectAgentType` from
// lib/agent-capabilities, and the assertion is made on the `sessionData` production code hands to the
// atomic ctm_sessions write — not on a copy of it.
//
// A create with `cmd` unset or `/bin/zsh` persists `provider='shell'`.
// The shell capability row carries the fields (review/historySurface/resume/resumeSpec).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const providerProcess = require('../lib/session-create/provider-process');
const {
  AGENT_CAPABILITIES,
  canResumeAgent,
  getAgentCapabilities,
  getResumeSpec,
} = require('../lib/agent-capabilities');
const { detectAgentType } = require('../lib/agent-capabilities');

const CWD = '/work/proj';
const PROVIDER_PROCESS_PATH = path.join(__dirname, '..', 'lib', 'session-create', 'provider-process.js');

// --- the create-path harness -------------------------------------------------------------------
// Every dep the real createProviderSession destructures; the ones this change is NOT about are
// inert, and the two that matter (`detectAgentType`, `createSessionWithStartupTaskWithRetry`) are
// the real classifier and a capture of the persistence call.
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
    _providerIdFromCmd: () => 'shell',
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
    crypto,
    dbModule: {},
    // The REAL classifier: `/bin/zsh`, `bash` and an omitted cmd must all read falsey here, which is
    // exactly the condition the write under test turns into `'shell'`.
    detectAgentType,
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

/** Drive the REAL createProviderSession up to the persistence call; return the persisted sessionData. */
function driveProviderCreate({ cmd, stateOverrides = {}, depOverrides = {} } = {}) {
  const captured = [];
  providerProcess.configure(providerDeps(captured, depOverrides));
  const id = `sess-${crypto.randomUUID()}`;
  const state = {
    id, cmd, args: [], cwd: CWD, cols: 80, rows: 24, env: {},
    createAgentType: '', claudeResumeId: '', _injectedSessionId: '',
    isResumeLaunch: false, title: 'shell', label: 'shell', model_id: '', model_provider: '',
    existingTitle: null, hasExplicitClientTitle: false,
    preparedLaunchPlan: { cwdIsDirectory: false, generation: 1, resume: {} },
    ptyStartupAttempt: {}, restoreSeedSnapshot: null, restoreSeedPrepared: null,
    msg: { id, _isRestore: false },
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

// --- -------------------------------------------------------------------------------------

test('a create whose cmd is not an agent CLI persists provider="shell" (never "unknown")', () => {
  for (const cmd of ['/bin/zsh', 'bash', '', undefined]) {
    const sessionData = driveProviderCreate({ cmd });
    assert.equal(sessionData.provider, 'shell',
      `cmd=${JSON.stringify(cmd)} must persist provider='shell'; got ${JSON.stringify(sessionData.provider)}`);
    // The rest of the row must be the ordinary non-agent shape: no provider resume id, no claude
    // project entry (the two claude/codex-only branches), and a plain project entry.
    assert.equal(sessionData.providerResumeId, '', 'a shell carries no provider resume id');
    assert.equal(sessionData.agentSessionId, '', 'a shell carries no agent session id');
    assert.equal(sessionData.projectEntry, CWD, 'the non-claude project-entry branch is used');
  }
});

test('(unchanged control): an agent cmd still persists its own provider', () => {
  const claude = driveProviderCreate({ cmd: 'claude', stateOverrides: { claudeResumeId: '' } });
  assert.equal(claude.provider, 'claude');
  const codex = driveProviderCreate({ cmd: 'codex' });
  assert.equal(codex.provider, 'codex');
});

test('enforcement: the bare `|| \'unknown\'` provider write is gone from the create path', () => {
  const source = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(PROVIDER_PROCESS_PATH));
  assert.equal(/detectAgentType\([^)]*\)\s*\|\|\s*'unknown'/.test(source), false,
    "provider-process.js must never again fall back to the literal 'unknown' for a provider");
  assert.match(source, /detectAgentType\(cmd\)\s*\|\|\s*'shell'/,
    "the create path persists 'shell' for a non-agent command");
});

// --- -------------------------------------------------------------------------------------
// The shell capability fields. `review` is TRUE but every shell-specific branch must gate on
// `historySurface === 'terminal'` — `review` alone also feeds the file-diff Code Review
// affordance, which needs no transcript.

test('the shell capability row carries the documented fields, and normalizes as its own key', () => {
  const caps = AGENT_CAPABILITIES.shell;
  assert.equal(caps.review, true, 'Review IS available for a shell (its surface is the terminal)');
  assert.equal(caps.historySurface, 'terminal', 'the shell history surface is the terminal, not a conversation');
  assert.equal(caps.resume, true, 'a shell is resumable');
  assert.equal(caps.structuredTranscript, false, 'a shell still has no structured transcript');
  assert.equal(getAgentCapabilities('shell'), caps, 'getAgentCapabilities resolves the shell row');
  assert.equal(getAgentCapabilities('unknown').historySurface, 'terminal',
    'an unnormalizable provider falls back to the shell row (and therefore to the terminal surface)');
});

test('the shell resume spec is empty-cmd/empty-args, and never pretends to be a CLI resume', () => {
  assert.deepEqual(AGENT_CAPABILITIES.shell.resumeSpec(''), { cmd: undefined, args: [] });
  assert.deepEqual(getResumeSpec('shell', 'some-ctm-id'), { cmd: undefined, args: [] });
  assert.equal(canResumeAgent('shell'), true);
  // The create omits `cmd` so the OWNER's serverConfig.SHELL runs — a spec that names a shell
  // binary would run the hub's shell on the box, which is the bug called out here.
  assert.equal(getResumeSpec('shell', 'some-ctm-id').cmd, undefined);
  // The pre-existing "no id, no spec" rule is unchanged for every provider.
  assert.equal(getResumeSpec('shell', ''), null);
});

test('every other provider row is untouched by the shell change', () => {
  assert.equal(AGENT_CAPABILITIES.claude.historySurface, undefined,
    'historySurface is a shell-only field today; conversation is the default when it is absent');
  assert.equal(AGENT_CAPABILITIES.memda.resume, false);
  assert.equal(AGENT_CAPABILITIES.dsh.resume, true);
  assert.equal(AGENT_CAPABILITIES.cursor.review, false);
});

// --- the launch account receipt --------
// The private `_githubAccountContext` is captured at the ACTUAL spawn point, from the ACTUAL spawn
// env, for EVERY native CLI -- and it is captured BEFORE the PTY starts, so a planned-vs-spawn
// mismatch REFUSES the launch instead of recording a bad fact after the fact. These drive the REAL
// createProviderSession with the same injected-dependency harness this file already uses; nothing
// here writes a HOME, spawns a real CLI, reads a credential or touches the network.

const { buildGithubSessionEnv, posixSingleQuote } = require('@memda/shared/github-session-env');

const GH_ACCOUNT = '11111111-1111-4111-8111-111111111111';
const GH_ACCOUNT_B = '22222222-2222-4222-8222-222222222222';
const GH_MACHINE = 'MINTED-1';
const GH_HELPER = '/Users/x/.memda/bin/ctm-gh-credential';
const GH_LOGIN = 'acme-user';

function githubSelection(overrides = {}) {
  return {
    accountId: GH_ACCOUNT, machineId: GH_MACHINE, login: GH_LOGIN, revision: 7,
    source: 'machine', helperPath: GH_HELPER, binDir: '/Users/x/.memda/bin', ...overrides,
  };
}

/** The token-free inputs the launch planner captured (never a caller-supplied selector). */
function githubLaunchInputs(overrides = {}) {
  return {
    enabled: true, ctmSessionId: 'sess', machineId: GH_MACHINE, ownerMachineId: GH_MACHINE,
    world: { revision: 7, accounts: [], bindings: { machine: null, projects: {} } },
    explicitAccountId: null, desiredSetting: null, helperPath: GH_HELPER, binDir: '/Users/x/.memda/bin',
    ...overrides,
  };
}

/** Drive the REAL createProviderSession; return the live session object it built. */
function driveProviderSession({ cmd = 'claude', env = {}, preparedLaunchPlan = {}, spawns = [] } = {}) {
  const captured = [];
  providerProcess.configure(providerDeps(captured, {
    _spawnSessionPty: (options) => { spawns.push(options); return { pid: 4242, onData() {}, onExit() {}, kill() {} }; },
  }));
  const id = `sess-${crypto.randomUUID()}`;
  const out = providerProcess.createProviderSession({
    id, cmd, args: [], cwd: CWD, cols: 80, rows: 24, env,
    createAgentType: 'claude', claudeResumeId: '', _injectedSessionId: '',
    isResumeLaunch: false, title: 'claude', label: 'claude', model_id: '', model_provider: '',
    existingTitle: null, hasExplicitClientTitle: false,
    preparedLaunchPlan: { cwdIsDirectory: false, generation: 1, resume: {}, ...preparedLaunchPlan },
    ptyStartupAttempt: {}, restoreSeedSnapshot: null, restoreSeedPrepared: null,
    msg: { id, _isRestore: false }, ws: null, _launchParams: {},
  });
  for (const key of ['_resumeLoadingTimer', '_resumeFirstByteWatchdogTimer', '_resumeFirstFrameWatchdogTimer']) {
    clearTimeout(out?.session?.[key]);
  }
  return out?.session || null;
}

test('a selected launch captures the token-free account receipt from the ACTUAL spawn env', () => {
  const selection = githubSelection();
  const env = buildGithubSessionEnv({ baseEnv: { HOME: '/Users/x' }, selection, helperPath: GH_HELPER });
  const session = driveProviderSession({
    env,
    preparedLaunchPlan: { githubLaunchInputs: githubLaunchInputs(), githubSelection: selection },
  });
  assert.ok(session, 'the launch spawned');
  // The SAME bounded six-field receipt captureGithubSessionContext produces: no token, no env, no path.
  assert.deepEqual(session._githubAccountContext, {
    machineId: GH_MACHINE, accountId: GH_ACCOUNT, revision: 7, source: 'machine',
    helperMode: 'https', environmentOverride: false,
  });
  // The owned helper entry is POSIX single-quoted exactly as the shared builder wrote it.
  assert.equal(env.GIT_CONFIG_VALUE_1, `!${posixSingleQuote(GH_HELPER)}`);
  // The private model-transition receipt carries the SAME spawn's safe account facts --
  // reference, metadata revision and helper mode, and nothing secret.
  assert.deepEqual(session._modelTransitionLaunchContext.githubAccount,
    { accountId: GH_ACCOUNT, revision: 7, helperMode: 'https' });
});

test('an UNBOUND owner generation is captured explicitly (accountId null), never omitted', () => {
  const env = buildGithubSessionEnv({ baseEnv: {}, selection: null, helperPath: null });
  const session = driveProviderSession({
    env,
    preparedLaunchPlan: { githubLaunchInputs: githubLaunchInputs(), githubSelection: null },
  });
  assert.ok(Object.prototype.hasOwnProperty.call(session, '_githubAccountContext'),
    'a zero-account owner launch still records that THIS process owns the launch, with no account');
  assert.deepEqual(session._githubAccountContext, {
    machineId: GH_MACHINE, accountId: null, revision: null, source: null, helperMode: 'none',
    environmentOverride: false,
  });
  assert.deepEqual(session._modelTransitionLaunchContext.githubAccount,
    { accountId: null, revision: null, helperMode: 'none' }, 'the unbound generation records no account');
});

test('a launch that never consulted the service carries NO account context at all', () => {
  const session = driveProviderSession({ preparedLaunchPlan: {} });
  assert.equal(Object.prototype.hasOwnProperty.call(session, '_githubAccountContext'), false,
    'a dev/test/worker host (or an older composition root) must never look like an owned capture');
});

test('a planned-vs-spawn mismatch refuses the launch BEFORE the PTY starts', () => {
  const env = buildGithubSessionEnv({ baseEnv: {}, selection: githubSelection(), helperPath: GH_HELPER });
  const spawns = [];
  // The spawn env names account A; the plan claims account B. That is a mismatch, not a launch.
  assert.throws(
    () => driveProviderSession({
      env,
      preparedLaunchPlan: {
        githubLaunchInputs: githubLaunchInputs(),
        githubSelection: githubSelection({ accountId: GH_ACCOUNT_B }),
      },
      spawns,
    }),
    (error) => error && error.code === 'context_unavailable',
  );
  assert.equal(spawns.length, 0, 'the mismatch is refused before _spawnSessionPty is ever called');
});

// EM977: the dependency getter is a supplied value, independent of a module/state receiver.
test('provider dependency getter stays unbound before any provider actions', async () => {
  const sentinel = new Error('EM977 dependency getter sentinel');
  const receivers = [];
  providerProcess.configure(function strictDependencyGetter() {
    'use strict';
    receivers.push(this);
    throw sentinel;
  });
  try {
    assert.throws(() => providerProcess.createProviderSession({}), (error) => error === sentinel);
    await assert.rejects(() => providerProcess.prepareProviderSession({}), (error) => error === sentinel);
    assert.deepEqual(receivers, [undefined, undefined]);
  } finally {
    providerProcess.configure(providerDeps([]));
  }
});
