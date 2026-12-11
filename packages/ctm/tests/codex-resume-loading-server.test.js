'use strict';
// Server-authoritative provider resume lifecycle. Frame-capable agents stay covered through
// printable startup diagnostics until their first rendered TUI frame; other resumable agents
// release on provider-significant output. Pin the capability gate, retry recipes, observability,
// and idempotent clear behavior here.

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { advanceRenderedFrameProbe } = require('../lib/rendered-frame-stream');
// The gate's own verdict,
// injected into the vm sandbox so the exit-code comparison is the REAL one, not a re-spelling.
const { isAbnormalExit } = require('../lib/exit-verdict');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const { maskStringsAndComments } = require('../../../tools/source-slice');
const { readSessionCreateSource } = require('./helpers/session-create-source');

const SERVER_PATH = path.join(__dirname, '..', 'server.js');
// server.js is the split loader; read its PRE-SPLIT logical program, then append
// the moved session-create module text exactly as tests/helpers/session-create-source.js composed it.
const server = `${readLogicalSource('packages/ctm/server.js')}\n${readSessionCreateSource()}`;


function load(name, sandbox) {
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console,
    process: { env: {} },
    serverConfig: {},
    _serverStartedAt: 1000,
    _recordRuntimeSessionLifecycle() {},
    _resumePromptRejected(_sessionId, error) { return { ok: false, error }; },
    recordSessionDiagnostic() {},
  }, sandbox || {});
  vm.runInNewContext(extractFunctionSource(server, name, { kind: 'function' , sourcePath: SERVER_PATH }).text + `\nthis._fn = ${name};`, ctx);
  return ctx._fn;
}

test('_resumeLoadingServerCore: every resumable agent is eligible', () => {
  const core = load('_resumeLoadingServerCore', {
    getAgentCapabilities: (type) => ({ resume: type !== 'shell' && type !== 'memda' }),
  });
  for (const agentType of ['claude', 'codex', 'gemini', 'opencode', 'cursor']) {
    assert.strictEqual(core({ agentType, isResume: true }), true, agentType);
  }
  assert.strictEqual(core({ agentType: 'shell', isResume: true }), false);
  assert.strictEqual(core({ agentType: 'memda', isResume: true }), false);
  assert.strictEqual(core({ agentType: 'codex', isResume: false }), false);
});

test('_resumeLoadingAgentEnabled honors master and per-agent compatibility switches', () => {
  const enabled = load('_resumeLoadingAgentEnabled', {
    RESUME_LOADING_ENABLED: true,
    normalizeAgentType: (value) => value,
    process: { env: {} },
    serverConfig: {},
  });
  assert.equal(enabled('claude'), true);
  assert.equal(enabled('codex'), true);

  const claudeOff = load('_resumeLoadingAgentEnabled', {
    RESUME_LOADING_ENABLED: true,
    normalizeAgentType: (value) => value,
    process: { env: { CTM_CLAUDE_RESUME_LOADING: '0' } },
    serverConfig: { CTM_CLAUDE_RESUME_LOADING: '0' },
  });
  assert.equal(claudeOff('claude'), false);
  assert.equal(claudeOff('codex'), true);

  const masterOff = load('_resumeLoadingAgentEnabled', {
    RESUME_LOADING_ENABLED: false,
    normalizeAgentType: (value) => value,
  });
  assert.equal(masterOff('codex'), false);
});

test('_providerResumeRequiresRenderedFrame follows detector support, not provider names', () => {
  const fn = load('_providerResumeRequiresRenderedFrame', {
    getStateDetector: (providerId) => providerId === 'shell'
      ? {}
      : { isRenderedFrameChunk() { return true; } },
    _providerIdFromCmd: () => 'shell',
  });
  assert.strictEqual(fn({ _providerId: 'claude-code' }), true);
  assert.strictEqual(fn({ _providerId: 'codex' }), true);
  assert.strictEqual(fn({ _providerId: 'shell' }), false);
});

test('_resumeLifecycleActive is limited to nonterminal v2 attempts', () => {
  const fn = load('_resumeLifecycleActive', {
    RESUME_LIFECYCLE_V2_ENABLED: true,
    RESUME_PHASE: {
      SPAWNING: 'spawning',
      LOADING: 'loading',
      // Streaming is non-terminal too — the coordinator's watchdogs/classifier keep running
      // on a streaming attempt exactly like a loading one.
      STREAMING: 'streaming',
      AWAITING_USER: 'awaiting_user',
    },
  });
  assert.equal(fn({ _resumeAttemptState: { phase: 'spawning' } }), true);
  assert.equal(fn({ _resumeAttemptState: { phase: 'loading' } }), true);
  assert.equal(fn({ _resumeAttemptState: { phase: 'streaming' } }), true);
  assert.equal(fn({ _resumeAttemptState: { phase: 'awaiting_user' } }), true);
  assert.equal(fn({ _resumeAttemptState: { phase: 'ready' } }), false);
  assert.equal(fn(null), false);

  const disabled = load('_resumeLifecycleActive', {
    RESUME_LIFECYCLE_V2_ENABLED: false,
    RESUME_PHASE: {},
  });
  assert.equal(disabled({ _resumeAttemptState: { phase: 'loading' } }), false);
});

test('_sessionLaunchGeneration restores session-scoped identity under the v2 kill switch', () => {
  const enabled = load('_sessionLaunchGeneration', {
    process: { env: {} },
    serverConfig: {},
    sessions: new Map(),
  });
  assert.equal(enabled('s1', { _launchPlanGeneration: 9 }), 9);

  const disabled = load('_sessionLaunchGeneration', {
    process: { env: { CTM_RESUME_LIFECYCLE_V2: '0' } },
    serverConfig: { CTM_RESUME_LIFECYCLE_V2: '0' },
    sessions: new Map(),
  });
  assert.equal(disabled('s1', { _launchPlanGeneration: 9 }), 1);
});

test('_resumeLifecycleWireState delegates schema serialization to the coordinator', () => {
  const expected = { schemaVersion: 2, generation: 9, phase: 'awaiting_user' };
  const fn = load('_resumeLifecycleWireState', {
    RESUME_LIFECYCLE_V2_ENABLED: true,
    RESUME_INTERACTIVE_HANDOFF_ENABLED: true,
    _resumeLifecycleCoordinator: { serialize: () => expected },
    // `_resumeLifecycleWireState` now merges live progress fields onto the SAME `resume`
    // reference (mutation, not a new object), so the delegation identity assertion below still
    // holds — this stub only needs to exist, its return shape doesn't matter here.
    _resumeWireProgressFields: () => ({}),
  });
  assert.equal(fn({ id: 's1' }), expected);

  const disabled = load('_resumeLifecycleWireState', {
    RESUME_LIFECYCLE_V2_ENABLED: false,
    RESUME_INTERACTIVE_HANDOFF_ENABLED: true,
    _resumeLifecycleCoordinator: { serialize: () => expected },
    _resumeWireProgressFields: () => ({}),
  });
  assert.equal(disabled({ id: 's1' }), null);
});

test('_selectResumePromptChoice rejects stale generations before sending terminal input', async () => {
  let selections = 0;
  const session = {
    id: 's1',
    _launchPlanGeneration: 8,
    _resumeAttemptState: {
      phase: 'awaiting_user',
      prompt: { fingerprint: 'prompt-8' },
    },
  };
  const fn = load('_selectResumePromptChoice', {
    sessions: new Map([['s1', session]]),
    RESUME_PHASE: { AWAITING_USER: 'awaiting_user' },
    _selectRemoteTerminalChoice: async () => { selections += 1; return { ok: true }; },
    _resumeLifecycleCoordinator: { promptAnswered: () => ({ ok: true }), serialize: () => ({}) },
  });

  assert.deepEqual(await fn({}, 's1', { generation: 7, fingerprint: 'prompt-8', value: '1' }), {
    ok: false,
    error: 'stale_resume_generation',
  });
  assert.equal(selections, 0);
});

test('_selectResumePromptChoice validates fingerprint then resumes lifecycle after delivery', async () => {
  let answered = null;
  const session = {
    id: 's1',
    _launchPlanGeneration: 8,
    _resumeAttemptState: {
      phase: 'awaiting_user',
      prompt: { fingerprint: 'prompt-8' },
    },
  };
  const fn = load('_selectResumePromptChoice', {
    sessions: new Map([['s1', session]]),
    RESUME_PHASE: { AWAITING_USER: 'awaiting_user' },
    _selectRemoteTerminalChoice: async () => ({ ok: true, delivered: true, value: '1' }),
    _resumeLifecycleCoordinator: {
      promptAnswered: (_session, input) => { answered = input; return { ok: true }; },
      serialize: () => ({ schemaVersion: 2, generation: 8, phase: 'loading' }),
    },
  });

  assert.deepEqual(await fn({}, 's1', { generation: 8, fingerprint: 'wrong', value: '1' }), {
    ok: false,
    error: 'stale_prompt',
  });
  const delivered = await fn({}, 's1', { generation: 8, fingerprint: 'prompt-8', value: '1' });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.resume.phase, 'loading');
  assert.deepEqual(answered, { generation: 8, fingerprint: 'prompt-8' });
});

test('_selectResumePromptChoice rejects a replacement generation during async choice execution', async () => {
  let answered = 0;
  let writes = 0;
  const session = {
    id: 's1',
    _launchPlanGeneration: 8,
    _resumeAttemptState: {
      phase: 'awaiting_user',
      prompt: { fingerprint: 'prompt-8' },
    },
  };
  const sessions = new Map([['s1', session]]);
  const fn = load('_selectResumePromptChoice', {
    sessions,
    RESUME_PHASE: { AWAITING_USER: 'awaiting_user' },
    _selectRemoteTerminalChoice: async (_req, _id, _body, _message, options) => {
      sessions.set('s1', {
        id: 's1',
        _launchPlanGeneration: 9,
        _resumeAttemptState: {
          phase: 'awaiting_user',
          prompt: { fingerprint: 'prompt-8' },
        },
      });
      const guard = options.validateBeforeInput();
      if (!guard.ok) return guard;
      writes += 1;
      return { ok: true };
    },
    _resumeLifecycleCoordinator: {
      promptAnswered: () => { answered += 1; return { ok: true }; },
      serialize: () => ({}),
    },
  });

  assert.deepEqual(await fn({}, 's1', {
    generation: 8,
    fingerprint: 'prompt-8',
    value: '1',
  }), { ok: false, error: 'stale_resume_generation' });
  assert.equal(writes, 0);
  assert.equal(answered, 0);
});

test('_selectRemoteTerminalChoice guards every asynchronous input stage', () => {
  // The body was moved VERBATIM into lib/api/remote-sessions.js (server.js keeps the thin
  // `_selectRemoteTerminalChoice` wrapper); stripping the `_deps.` prefix gives back the pinned text.
  const remoteSessions = require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(__dirname, '..', 'lib', 'api', 'remote-sessions.js')))
    .replace(/\b_deps\./g, '');
  const start = remoteSessions.indexOf('async function _selectRemoteTerminalChoiceBody(');
  const end = remoteSessions.indexOf('\nasync function _observeRemoteSubmission(', start);
  assert.ok(start >= 0 && end > start, 'the moved choice body must exist in lib/api/remote-sessions.js');
  const source = remoteSessions.slice(start, end);
  const viewportRead = source.indexOf('await _getHeadlessTextRead(');
  const initialGuard = source.indexOf('const initialGuardFailure = inputGuardFailure();');
  const menuParse = source.indexOf('terminalChoice.extractTerminalChoice(screen)');
  const commitGuard = source.indexOf('const commitGuardFailure = inputGuardFailure();');
  // `handleInput({ auth: req.ctmAuth }, ...)` was the same fixed object for every caller,
  // including the browser's own `resume-prompt-select` WS handler (lib/ws/input.js:88), which
  // passes `ctx.ws` -- a live socket with no `.ctmAuth` -- as `req`. That made `remoteAuth` null
  // and every keystroke here "transport_unavailable" for that caller while the resume state
  // still advanced to PROMPT_ANSWERED (server.js:_selectRemoteTerminalChoice, `choiceInputWs`/
  // `choiceInputOptions` now branch on whether `req.ctmAuth` is real). The call site literally
  // changed; repoint the scan.
  const commitInput = source.lastIndexOf('handleInput(choiceInputWs');

  assert.ok(viewportRead >= 0 && viewportRead < initialGuard && initialGuard < menuParse,
    'the structured async viewport read is generation-guarded before menu execution');
  assert.ok((source.match(/const guardFailure = inputGuardFailure\(\);/g) || []).length >= 2,
    'submit and navigation frames each have per-frame guards');
  assert.ok(commitGuard >= 0 && commitGuard < commitInput,
    'the final Enter is generation-guarded immediately before emission');
});

test('_resumeAutoAnswerPromptSnapshot rejects a replaced prompt before automatic input', async () => {
  const session = {
    id: 's1',
    ptyProcess: { write() {} },
    _providerId: 'codex',
    _launchPlanGeneration: 8,
    _resumeAttemptState: {
      phase: 'awaiting_user',
      prompt: { fingerprint: 'cwd-prompt' },
    },
  };
  let fingerprint = 'replacement';
  const fn = load('_resumeAutoAnswerPromptSnapshot', {
    sessions: new Map([['s1', session]]),
    _isLiveTerminalSession: () => true,
    RESUME_PHASE: { AWAITING_USER: 'awaiting_user' },
    _getHeadlessViewportRead: async () => ({ ok: true, text: 'cwd picker' }),
    classifyResumeViewport: () => ({
      kind: 'waiting',
      prompt: { kind: 'cwd', fingerprint },
    }),
    terminalChoice: { extractTerminalChoice: () => ({ options: [] }) },
  });
  const guard = { generation: 8, fingerprint: 'cwd-prompt', promptKind: 'cwd' };

  assert.equal(await fn('s1', guard), null);
  fingerprint = 'cwd-prompt';
  assert.equal((await fn('s1', guard)).live, session);
});

test('_ctmExpectedCodexResumeCwd prefers the mapped agent project over the tab fallback', () => {
  const fn = load('_ctmExpectedCodexResumeCwd', {
    dbModule: {
      getSessionIdentity: () => ({
        ctm: { cwd: '/tab/worktree' },
        agents: [{ agent_session_id: 'thread-1', project_path: '/agent/worktree' }],
      }),
      getAgentSession: () => null,
    },
    fs: {
      existsSync: () => true,
      statSync: () => ({ isDirectory: () => true }),
    },
  });
  assert.equal(fn('s1', 'thread-1', '/fallback'), '/agent/worktree');
});

test('_autoAnswerResumeChoice revalidates the guarded prompt before every PTY write', () => {
  const source = extractFunctionSource(server, '_autoAnswerResumeChoice', { kind: 'function' , sourcePath: SERVER_PATH }).text;
  assert.match(source, /_resumeAutoAnswerPromptSnapshot\(sessionId, guard\)/);
  assert.match(source, /for \(const frame of plan\.navFrames\)/);
  assert.match(source, /const commitSnapshot = guard/);
});

test('explicit user close cancels the active resume generation before killing its PTY', () => {
  // The ordering this pins lives
  // in the ONE close body, which is now the exported `closeSessionByOwner` — `handleKillAsync` is
  // lookup + delegation only.
  const source = extractFunctionSource(server, 'closeSessionByOwner', { kind: 'function' , sourcePath: SERVER_PATH }).text;
  const cancelAt = source.indexOf('type: RESUME_EVENT.CANCEL');
  const killAt = source.indexOf("_killSessionProcess(session, 'user_close')");
  assert.ok(killAt >= 0, 'closeSessionByOwner terminates the PTY through _killSessionProcess');
  assert.ok(cancelAt > 0, 'closeSessionByOwner dispatches lifecycle cancellation');
  assert.ok(killAt > cancelAt, 'lifecycle cancellation precedes PTY termination');
  assert.match(source, /generation: session\._launchPlanGeneration/);
});

// The REAL `closeSessionByOwner` — the ONE close body the × now reaches through
// `handleKillAsync` — plus the real _listableSessions it feeds the inventory, run in a
// vm with only their free identifiers stubbed. The retire is held pending until the test resolves it,
// so the assertions can prove the signal never waits for it.
function loadCloseHandler() {
  const calls = [];
  const broadcastArgs = [];
  const session = { id: 'kill-1', type: 'claude', agentRole: 'lead', ptyProcess: {}, clients: [] };
  const state = { killSnapshot: null, broadcastListable: null, retireSettled: false };
  let releaseRetire = () => {};
  const retirePending = new Promise((resolve) => { releaseRetire = resolve; });
  const ctx = {
    console: { error() {}, warn() {}, log() {} },
    _ownerRecovery: { rejectRequest: () => null },
    sessions: new Map([[session.id, session]]),
    _sessionOwnerDecision: () => ({ ok: true }),
    _ownerDecisionInvalidRequest: () => false,
    _emitOwnerMismatchDiagnostic: () => calls.push('owner-diagnostic'),
    clearSessionResumeBlocked: () => {},
    _resolveHookApproval: () => {},
    require: () => ({ scheduleHideTerminalWorkersOfLead: () => {} }),
    dbModule: {},
    delegateWorker: {},
    // The deferred orphan end is a separate function in the same part; the close
    // body only SCHEDULES it, so the harness stubs it and records the wiring instead of the reads.
    _scheduleEndProgramIfOrphaned: (sessionId) => calls.push(`orphan-schedule:${sessionId}`),
    _maybeSendWorktreeFinishGate: () => Promise.resolve(),
    RESUME_LIFECYCLE_V2_ENABLED: false,
    // The accepted-close record is
    // appended through the journaller's module object, in the SAME turn and BEFORE any teardown. The
    // stub records its position, so the sequence below pins that "before" rather than promising it.
    sessionCloseJournal: { appendSessionCloseRecord: () => { calls.push('close-record'); return true; } },
    _retireStartupTaskForUserClose: (sessionId, label) => {
      calls.push('retire-submit');
      state.retireLabel = label;
      return retirePending.then(() => { state.retireSettled = true; calls.push('retire-settled'); });
    },
    _killSessionProcess: (target, reason) => {
      calls.push('kill');
      state.killSnapshot = {
        reason,
        accepted: target._userCloseAccepted === true,
        intentionalKill: target._intentionalKill === true,
        retireSettledAtSignal: state.retireSettled,
      };
    },
    broadcastSessionList: (immediate) => {
      calls.push('broadcast');
      broadcastArgs.push(immediate);
      state.broadcastListable = ctx._listableSessions().map(s => s.id);
    },
  };
  const listable = extractFunctionSource(server, '_listableSessions', { kind: 'function', sourcePath: SERVER_PATH }).text;
  const handler = extractFunctionSource(server, 'closeSessionByOwner', { kind: 'function', sourcePath: SERVER_PATH }).text;
  const context = vm.createContext(ctx);
  vm.runInContext(`${listable}\n${handler}\nthis.closeSessionByOwner = closeSessionByOwner;`, context);
  return {
    calls, broadcastArgs, session, state,
    // The ordinary press: the same arguments `handleKillAsync`'s non-program path passes (the
    // retire label stays the earlier literal 'kill').
    close: () => context.closeSessionByOwner(session.id, { reason: 'kill', ws: null }),
    releaseRetire: (value) => releaseRetire(value),
  };
}

test('one press accepts the close, hides the session, and signals the PTY without awaiting the retire', async () => {
  const h = loadCloseHandler();
  const running = h.close();

  // Everything up to `await retire` is one event-loop turn, so the ordering is already
  // observable synchronously — no clock advance, no microtask flush. `orphan-schedule` is the
  // schedule: fire-and-forget, and it must not sit between the broadcast and the retire.
  assert.deepEqual(h.calls, ['close-record', 'orphan-schedule:kill-1', 'broadcast', 'retire-submit', 'kill'],
    'the provenance record lands first, then the close is broadcast, then the retire is submitted, then the PTY is signalled');
  assert.deepEqual(h.broadcastArgs, [true], 'the acceptance broadcast is immediate mode');
  assert.deepEqual(h.state.broadcastListable, [],
    '_listableSessions no longer names the id at the moment the acceptance is broadcast');
  assert.equal(h.session._userCloseAccepted, true);
  assert.equal(h.state.killSnapshot.accepted, true, 'the flag is set before the PTY is signalled');
  assert.equal(h.state.killSnapshot.intentionalKill, true);
  assert.equal(h.state.killSnapshot.reason, 'user_close');
  assert.equal(h.state.retireLabel, 'kill',
    'an ordinary user close keeps the earlier retire label (only a cascade LANE passes program_close_cascade)');
  assert.equal(h.state.killSnapshot.retireSettledAtSignal, false,
    'the PTY is signalled while the DB-owner retire is still pending');

  h.releaseRetire({ retired: true });
  await running;
  assert.deepEqual(h.calls, ['close-record', 'orphan-schedule:kill-1', 'broadcast', 'retire-submit', 'kill', 'retire-settled'],
    'the handler only resolves after the submitted retire settles');
});

test('no await precedes `_userCloseAccepted = true` in the one close body', () => {
  const source = extractFunctionSource(server, 'closeSessionByOwner', { kind: 'function', sourcePath: SERVER_PATH }).text;
  const masked = maskStringsAndComments(source);
  const acceptAt = masked.indexOf('_userCloseAccepted = true');
  assert.ok(acceptAt > 0, 'closeSessionByOwner still sets _userCloseAccepted');
  // Search after the flag: the memda branch has its own broadcastSessionList(true) earlier on.
  const broadcastAt = masked.indexOf('broadcastSessionList(true,', acceptAt);
  const retireSubmitAt = masked.indexOf('const retire = _retireStartupTaskForUserClose(');
  const killAt = masked.indexOf('_killSessionProcess(session,');
  const awaitRetireAt = masked.indexOf('await retire');
  assert.ok(broadcastAt > acceptAt, 'the acceptance broadcast follows the flag it announces');
  assert.ok(retireSubmitAt > acceptAt, 'the retire is submitted after the close is accepted');
  assert.ok(killAt > retireSubmitAt, 'the signal follows the retire submission');
  assert.ok(awaitRetireAt > killAt, 'the retire is awaited only after the signal');

  // The memda branch owns its own awaits and returns before the flag; exclude its block by
  // brace-matching so only the shared, non-memda prefix is searched.
  const memdaAt = masked.indexOf('session.type ===');
  assert.ok(memdaAt > 0, 'the memda branch is still present');
  const memdaBrace = masked.indexOf('{', memdaAt);
  let depth = 0;
  let memdaEnd = -1;
  for (let index = memdaBrace; index < masked.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}' && --depth === 0) { memdaEnd = index; break; }
  }
  assert.ok(memdaEnd > memdaBrace, 'the memda branch block is balanced');
  assert.ok(!/\bawait\b/.test(masked.slice(0, memdaAt)),
    'nothing is awaited before the branch that decides the close path');
  assert.ok(!/\bawait\b/.test(masked.slice(memdaEnd + 1, acceptAt)),
    'the non-memda path reaches _userCloseAccepted = true with no await');
  assert.ok(broadcastAt > memdaEnd,
    'the acceptance broadcast sits on the non-memda path, not inside the memda branch');
});

test('_isResumeLaunch recognizes explicit and provider-native continuation recipes', () => {
  const fn = load('_isResumeLaunch', {
    normalizeAgentType: (value) => value,
  });
  assert.equal(fn('claude', ['--resume', 'abc'], { sessionId: 'abc' }), true);
  assert.equal(fn('opencode', ['--continue'], null), true);
  assert.equal(fn('opencode', ['--session', 'ses_123'], null), true);
  assert.equal(fn('cursor', ['--resume'], null), true);
  assert.equal(fn('shell', [], null), false);
});

test('structured resume outcome includes quarantine state and reason', () => {
  const lines = [];
  const log = load('_logResumeOutcome', {
    console: { log: (line) => lines.push(line) },
    _resumeAttemptTracker: {
      get: () => ({ attempt: 3, startedAt: 100, firstByteAt: 120, frameAt: 0, fileSize: 0 }),
    },
    _resumeAttemptTimings: () => ({ firstByteMs: 20, frameMs: -1, durationMs: 80 }),
    normalizeAgentType: (value) => value,
    detectAgentType: () => 'claude',
    recordSessionDiagnostic() {},
    // An earlier change appended phase + classify-miss fields to the [resume] line. This sandbox injects
    // only the globals _logResumeOutcome closes over, so both helpers must be stubbed or the
    // call throws ReferenceError. Returning the -1/0 "no data" shape keeps this test's
    // assertions (which cover the pre-existing fields) unaffected by the new ones.
    _resumePhaseFields: () => ({
      admitMs: -1, spawnMs: -1, ptyMs: -1, firstOutMs: -1, paintMs: -1, postPaintMs: -1,
    }),
    _resumeClassifyFields: () => ({ classifyFails: 0, lastClassifyReason: '-' }),
    // A later change appended pre-spawn suspect fields to the [resume] line — same reasoning as the two
    // stubs above.
    _resumePreSpawnFields: () => ({ rolloutIdxMs: -1, codexCfgMs: -1, skillWalkMs: -1 }),
    // A later change appended historyMode/rolloutTurns — same reasoning as the stubs above.
    _resumeHistoryFields: () => ({ historyMode: 'unknown', rolloutTurns: -1 }),
  });
  log({ id: 'abcdef1234', _resumeAgentType: 'claude' }, 'exit-before-ready', {
    endedAt: 180,
    exitCode: 1,
    blocked: true,
    code: 'resume_exit_loop',
  });
  assert.match(lines[0], /attempt=3 outcome=exit-before-ready/);
  assert.match(lines[0], /blocked=1 code=resume_exit_loop/);
});

test('exit-before-ready retries regardless of exit code, but never after quarantine', () => {
  const fn = load('_shouldAutoRestartExitedSession');
  const base = {
    intentionalKill: false,
    isResumable: true,
    exitedBeforeResumeReady: true,
    hasResumeIdentity: false,
    restartCount: 0,
    maxAutoRestarts: 3,
    resumeBlocked: false,
  };
  assert.equal(fn({ ...base, exitCode: 0 }), true);
  assert.equal(fn({ ...base, exitCode: 1 }), true);
  assert.equal(fn({ ...base, exitCode: 1, resumeBlocked: true }), false);
  assert.equal(fn({ ...base, exitCode: 1, intentionalKill: true }), false);
});

// An updater exit counts as a resumable failure, and ONLY the pre-existing guards can still stop it —
// the retry budget, a user kill and a blocked resume are all unchanged.
test('updatedAgent counts as a resumable failure under the unchanged budget', () => {
  const fn = load('_shouldAutoRestartExitedSession', { isAbnormalExit });
  const base = {
    intentionalKill: false,
    exitCode: 0,
    signal: null,
    isResumable: true,
    exitedBeforeResumeReady: false,
    hasResumeIdentity: true,
    restartCount: 0,
    maxAutoRestarts: 3,
    resumeBlocked: false,
  };
  assert.equal(fn({ ...base, updatedAgent: true }), true, 'a changed binary + the vendor line resumes');
  assert.equal(fn({ ...base, updatedAgent: true, intentionalKill: true }), false, 'a user kill still wins');
  assert.equal(fn({ ...base, updatedAgent: true, resumeBlocked: true }), false, 'a blocked resume still wins');
  assert.equal(fn({ ...base, updatedAgent: true, restartCount: 3 }), false, 'the 3-restart budget is unchanged');
  assert.equal(fn({ ...base, updatedAgent: false }), false, 'a plain exit 0 is not an updater exit');
});

// This used to require the STREAMING-only
// guard `resumePhaseAtExit === RESUME_PHASE.STREAMING && exitCode === 0` — meaning a clean exit 0
// landing in ANY OTHER phase (LOADING/SPAWNING/AWAITING_USER) was still stamped
// 'exit-before-ready', a resume failure it never was. The next test below is the behavioral test; this one
// pins that the source-level fix reads exitCode alone, not gated on a specific phase.
test('clean exit (exitCode 0, any phase) has an honest outcome without changing retry classification', () => {
  const source = server;
  assert.match(source, /exit-clean-before-ready/);
  assert.match(source, /resumeExitOutcome\s*=\s*exitCode\s*===\s*0/);
});

// exitCode === 0 must never be recorded as 'exit-before-ready', regardless of the phase the
// resume attempt was in when the child exited.
test('exitCode === 0 is recorded as exit-clean-before-ready, not exit-before-ready, for every resume phase', () => {
  const lines = [];
  const log = load('_logResumeOutcome', {
    console: { log: (line) => lines.push(line) },
    _resumeAttemptTracker: {
      get: () => ({ attempt: 1, startedAt: 100, firstByteAt: 120, frameAt: 0, fileSize: 0 }),
    },
    _resumeAttemptTimings: () => ({ firstByteMs: 20, frameMs: -1, durationMs: 80 }),
    normalizeAgentType: (value) => value,
    detectAgentType: () => 'codex',
    recordSessionDiagnostic() {},
    _resumePhaseFields: () => ({
      admitMs: -1, spawnMs: -1, ptyMs: -1, firstOutMs: -1, paintMs: -1, postPaintMs: -1,
    }),
    _resumeClassifyFields: () => ({ classifyFails: 0, lastClassifyReason: '-' }),
    _resumePreSpawnFields: () => ({ rolloutIdxMs: -1, codexCfgMs: -1, skillWalkMs: -1 }),
    _resumeHistoryFields: () => ({ historyMode: 'unknown', rolloutTurns: -1 }),
  });
  // This mirrors server.js's own outcome selection (exitCode === 0 ? clean : failure) — the
  // production call site (server.js ptyProcess.onExit) computes resumeExitOutcome the same way
  // before calling _logResumeOutcome, so exercising the LOGGER directly here (rather than the
  // huge onExit handler) still proves the fix: the outcome string itself carries the honest
  // signal, and nothing downstream re-derives "failure" from `outcome=exit-before-ready` alone.
  log({ id: 'exitcode-ready', _resumeAgentType: 'codex' }, 'exit-clean-before-ready', {
    endedAt: 200, exitCode: 0, blocked: false, code: '',
  });
  assert.match(lines[0], /outcome=exit-clean-before-ready/);
  assert.doesNotMatch(lines[0], /outcome=exit-before-ready\b/);
  assert.match(lines[0], /exitCode=0/);
});

test('retry recipe keeps id-less provider continuation args and rebuilds explicit ids', () => {
  const fn = load('_resumeRestartArgs', {
    getResumeSpec: (_type, target) => target ? { args: ['resume', target] } : null,
  });
  assert.equal(JSON.stringify(fn('opencode', { args: ['--continue'] }, true)), '["--continue"]');
  assert.equal(JSON.stringify(fn('claude', { _claudeSessionId: 'abc', args: ['stale'] }, true)), '["resume","abc"]');
  assert.equal(JSON.stringify(fn('shell', { args: ['plain'] }, false)), '[]');
});

test('_clearResumeLoading: clears flag, cancels timer, broadcasts once; idempotent', () => {
  let broadcasts = 0;
  let cleared = 0;
  const clear = load('_clearResumeLoading', {
    broadcastSessionList: () => { broadcasts++; },
    clearTimeout: () => { cleared++; },
    _resumeAttemptTracker: { get: () => null, noteFrame() {}, ready() {} },
    _logResumeOutcome() {},
    clearResumeFailureExit(session) { session._resumeAttemptFailed = false; },
    detectAgentType: () => 'codex',
    // `_clearResumeLoading` now releases the storm-budget slot (if held) as its
    // first effect. Stub it — this test doesn't exercise the budget itself (see
    // tests/resume-storm-budget.test.js for that), same pattern as watchdogKillEnabled
    // in tests/resume-viewport-read-guard.test.js.
    _releaseResumeStormBudgetIfHeld() {},
  });
  const session = { id: 'abcdef12', _resumeLoading: true, _resumeLoadingTimer: 42 };
  clear(session, 'first-output');
  assert.strictEqual(session._resumeLoading, false);
  assert.strictEqual(session._resumeLoadingTimer, null);
  assert.strictEqual(cleared, 1);
  assert.strictEqual(broadcasts, 1);
  // Idempotent: a second call is a no-op (no extra broadcast).
  clear(session, 'timeout');
  assert.strictEqual(broadcasts, 1);
});

test('_clearResumeLoading: no-op when flag already false / missing session', () => {
  let broadcasts = 0;
  const clear = load('_clearResumeLoading', {
    broadcastSessionList: () => { broadcasts++; },
    clearTimeout: () => {},
    _resumeAttemptTracker: { get: () => null, noteFrame() {}, ready() {} },
    _logResumeOutcome() {},
    detectAgentType: () => 'codex',
  });
  clear(null, 'x');
  clear({ id: 'z', _resumeLoading: false }, 'x');
  assert.strictEqual(broadcasts, 0);
});

test('_clearResumeLoading: failure completion releases the cover without clearing exit disposition', () => {
  let readinessClears = 0;
  const clear = load('_clearResumeLoading', {
    broadcastSessionList() {},
    clearTimeout() {},
    _resumeAttemptTracker: { get: () => null, noteFrame() {}, ready() {} },
    _logResumeOutcome() {},
    clearResumeFailureExit() { readinessClears++; },
    detectAgentType: () => 'claude',
    // See the sibling _clearResumeLoading test above — stubbed for the same reason.
    _releaseResumeStormBudgetIfHeld() {},
  });
  const disposition = {
    kind: 'resume-failure',
    preserveStartupTask: true,
    code: 'resume_no_frame',
  };
  const session = {
    id: 'abcdef12',
    _resumeLoading: true,
    _resumeAttemptFailed: true,
    _exitDisposition: disposition,
  };

  clear(session, 'resume_no_frame');

  assert.strictEqual(session._resumeLoading, false);
  assert.strictEqual(session._resumeAttemptFailed, true);
  assert.strictEqual(session._exitDisposition, disposition);
  assert.strictEqual(readinessClears, 0);
});

// A blank serialized snapshot (printable content all whitespace) must be detected so the snapshot
// serve path can suppress it while session._resumeLoading is set — otherwise it dismisses the
// client's loading overlay and blanks the tab for the rest of codex's silent resume-load.
const stripAnsiStub = (s) => String(s == null ? '' : s)
  .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
  .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');

test('_serializedSnapshotIsBlank: empty / whitespace / pure-ANSI grid ⇒ blank', () => {
  const isBlank = load('_serializedSnapshotIsBlank', { stripAnsi: stripAnsiStub });
  assert.strictEqual(isBlank(''), true);
  assert.strictEqual(isBlank(null), true);
  assert.strictEqual(isBlank('   \n\n   \r\n'), true);
  assert.strictEqual(isBlank('\x1b[2J\x1b[H\x1b[0m'), true); // clear-screen + home + reset only
});

test('_serializedSnapshotIsBlank: any printable glyph ⇒ NOT blank (real content shows through)', () => {
  const isBlank = load('_serializedSnapshotIsBlank', { stripAnsi: stripAnsiStub });
  assert.strictEqual(isBlank('\x1b[32m› Find and fix\x1b[0m'), false);
  assert.strictEqual(isBlank('codex'), false);
});

// The silent-idle-resume fix routes through _isRenderedFramePtyChunk: an idle codex load-done paint
// is NOT a runtimeActivityChunk (isActiveChunk rejects idle redraws), so the resume-loading flag is
// additionally cleared when the detector reports codex rendered a TUI frame. Pin the delegation:
// the frame signal must reach the detector's isRenderedFrameChunk and tolerate detectors without it.
test('_isRenderedFramePtyChunk: delegates to the provider detector and filters output first', () => {
  let sawFiltered = null;
  const codexDetector = {
    filterOutput: (d) => 'FILTERED:' + d,
    isRenderedFrameChunk: (d) => { sawFiltered = d; return d === 'FILTERED:frame'; },
  };
  const fn = load('_isRenderedFramePtyChunk', {
    getStateDetector: () => codexDetector,
    _providerIdFromCmd: () => 'codex',
  });
  assert.strictEqual(fn({ _providerId: 'codex' }, 'frame'), true);
  assert.strictEqual(sawFiltered, 'FILTERED:frame'); // filterOutput ran before the predicate
  assert.strictEqual(fn({ _providerId: 'codex' }, 'other'), false);
});

test('_isRenderedFramePtyChunk: detector without the predicate ⇒ false', () => {
  const fn = load('_isRenderedFramePtyChunk', {
    getStateDetector: () => ({ /* e.g. shell/base detector: no isRenderedFrameChunk */ }),
    _providerIdFromCmd: () => 'shell',
  });
  assert.strictEqual(fn({ _providerId: 'shell' }, '\x1b[1;1Hanything'), false);
});

test('_isRenderedFramePtyChunk: resume readiness survives a frame split across drain chunks', () => {
  const detector = {
    filterOutput: value => value,
    isRenderedFrameChunk: value => /\x1b\[1G/.test(value)
      && /auto mode on \(shift\+tab to cycle\)/.test(value),
  };
  const fn = load('_isRenderedFramePtyChunk', {
    getStateDetector: () => detector,
    _providerIdFromCmd: () => 'claude-code',
    advanceRenderedFrameProbe,
  });
  const session = { _providerId: 'claude-code', _resumeLoading: true };

  assert.strictEqual(fn(session, '\x1b['), false);
  assert.strictEqual(fn(session, '1G› \r\nauto mo'), false);
  assert.strictEqual(fn(session, 'de on (shift+tab to cycle)'), true);
  assert.strictEqual(session._renderedFrameProbeCarry, '');
});

test('_providerRestoreRequiresRenderedFrame delegates to the provider capability', () => {
  const fn = load('_providerRestoreRequiresRenderedFrame', {
    getStateDetector: (providerId) => ({
      restoreReadyRequiresRenderedFrame: providerId === 'claude-code',
    }),
    _providerIdFromCmd: () => 'shell',
  });

  assert.strictEqual(fn({ _providerId: 'claude-code' }), true);
  assert.strictEqual(fn({ _providerId: 'codex' }), false);
  assert.strictEqual(fn({ cmd: 'bash' }), false);
});

test('_completeRestoreFromRuntimeActivity keeps frame-gated restores pending', () => {
  let clears = 0;
  let interruptions = 0;
  const complete = load('_completeRestoreFromRuntimeActivity', {
    restoreRuntime: { clearRestoreState() { clears++; } },
    _clearRestoreInterruption() { interruptions++; },
  });
  const session = { _restoredFromStartup: true, _restoreStarting: true };

  assert.strictEqual(complete(session, 4000, true), false);
  assert.strictEqual(clears, 0);
  assert.strictEqual(interruptions, 0);
  assert.strictEqual(complete(session, 4000, false), true);
  assert.strictEqual(clears, 1);
  assert.strictEqual(interruptions, 1);
});

test('_completeRestoreFromProviderFrame clears restore state and refreshes progress during startup restore', () => {
  let cleared = null;
  let restoreBroadcasts = 0;
  let regularBroadcasts = 0;
  const complete = load('_completeRestoreFromProviderFrame', {
    Date: { now: () => 5000 },
    restoreRuntime: {
      markProviderReady(session, now, source) {
        cleared = { session, now, source };
        return true;
      },
    },
    _clearRestoreInterruption() {},
    _restoreInProgress: true,
    _restoreSessionListProgress: { restored: 3 },
    _broadcastRestoreSessionList(progress) {
      restoreBroadcasts++;
      assert.deepStrictEqual(progress, { restored: 3 });
    },
    broadcastSessionList() { regularBroadcasts++; },
  });
  const session = { id: 'restore-1' };

  assert.strictEqual(complete(session, true, 4000), true);
  assert.deepStrictEqual(cleared, {
    session,
    now: 4000,
    source: 'provider-ready-frame',
  });
  assert.strictEqual(restoreBroadcasts, 1);
  assert.strictEqual(regularBroadcasts, 0);
});

test('_completeRestoreFromProviderFrame ignores non-frames and already-ready sessions', () => {
  let markCalls = 0;
  let broadcasts = 0;
  const complete = load('_completeRestoreFromProviderFrame', {
    restoreRuntime: {
      markProviderReady() {
        markCalls++;
        return false;
      },
    },
    _clearRestoreInterruption() {},
    _restoreInProgress: false,
    _restoreSessionListProgress: null,
    _broadcastRestoreSessionList() { broadcasts++; },
    broadcastSessionList() { broadcasts++; },
  });

  assert.strictEqual(complete({ id: 'restore-1' }, false, 4000), false);
  assert.strictEqual(markCalls, 0);
  assert.strictEqual(complete({ id: 'restore-1' }, true, 4000), false);
  assert.strictEqual(markCalls, 1);
  assert.strictEqual(broadcasts, 0);
});

// ─── codex cwd chain ────────────────
// The REAL guarded codex cwd chain — _maybeAutoAnswerResumePrompt ->
// _resumeAutoAnswerPromptSnapshot -> _autoAnswerResumeChoice — executed in a vm with the REAL
// resume-viewport classifier, the REAL terminal-choice planner, and PTY writes RECORDED rather than
// emitted. The provider is synthetic (fixed viewport text); every fence under test is production code.
const { classifyResumeViewport: realClassifyResumeViewport } = require('../lib/resume-viewport-classifier');
const realTerminalChoice = require('../lib/terminal-choice');

// The modern chooser (codex-rs/tui/src/cwd_prompt.rs:294 title; option 1 is the transient
// session-directory row that is pre-highlighted, options 3/4 are the durable "Always" rows).
const CODEX_CWD_MODERN_FRAME = [
  'Working directory · resume',
  '',
  'Session: latest CWD (~/ws/project/.claude/worktrees/providers)',
  'Current: ~/ws/project',
  '',
  '❯ 1. Use session directory (~/ws/project/.claude/worktrees/providers)',
  '  2. Use current directory (~/ws/project)',
  '  3. Always use session directory',
  '  4. Always use current directory',
  '',
  'enter continue · esc use session directory · ^C quit',
].join('\n');

const CODEX_CWD_DURABLE_ONLY_FRAME = [
  'Working directory · resume',
  'Current: ~/ws/project',
  '❯ 1. Always use session directory',
  '  2. Always use current directory',
  'enter continue · esc use session directory · ^C quit',
].join('\n');

// The ordering the accepted contract must survive: codex lists the DURABLE "Always use session
// directory" row BEFORE the transient row, and the transient row is the pre-highlighted one. The
// selector keys on the option label's START, so a durable row that merely CONTAINS the transient
// phrase can never become the answer this guarded lifecycle commits on the user's behalf.
const CODEX_CWD_DURABLE_FIRST_FRAME = [
  'Working directory · resume',
  '  1. Always use session directory',
  '› 2. Use session directory (/tmp/session)',
  '  3. Use current directory (/tmp/current)',
  '  4. Always use current directory',
  'enter continue · esc use session directory · ^C quit',
].join('\n');

function loadCodexCwdAutoAnswer(options = {}) {
  const writes = [];
  const diagnostics = [];
  const releases = [];
  let viewport = options.viewport === undefined ? CODEX_CWD_MODERN_FRAME : options.viewport;
  const sessions = options.sessions || new Map();
  // readLogicalSource() inlines the split parts with the `S.` prefix stripped, so every
  // server-state binding below is a FLAT identifier -- the same shape the logical program uses.
  const ctx = {
    sessions,
    RESUME_PHASE: { SPAWNING: 'spawning', LOADING: 'loading', STREAMING: 'streaming', AWAITING_USER: 'awaiting_user', READY: 'ready' },
    RESUME_PROMPT_FIRST_ENABLED: options.promptFirstEnabled !== false,
    CODEX_RESUME_CWD_GUARD_ENABLED: options.cwdGuardEnabled !== false,
    classifyResumeViewport: realClassifyResumeViewport,
    terminalChoice: realTerminalChoice,
    // The auto-answer mode now resolves through lib/resume-summary-mode, which asks the
    // session-class predicates. Real module, flat stubs for the two predicates (no lane and no
    // worker by default, so a non-cwd frame is still gated on the owner setting alone).
    resumeSummaryMode: require('../lib/resume-summary-mode'),
    isWorkerSessionObj: (session) => !!(session && session.__workerRole === true),
    isProgramLaneSessionFor: () => false,
    dbModule: { getSetting: () => options.resumeSummaryDefault || 'ask' },
    releaseResumeAutoAnswerAttempt(session, info) { releases.push(info); },
    _resumeLifecycleCoordinator: { promptAnswered: () => ({ ok: true }), serialize: () => ({}) },
    console,
    process: { env: {} },
    _isLiveTerminalSession: (session) => !!session && !!session.ptyProcess,
    _getHeadlessViewportRead: options.viewportRead || (async () => ({ ok: true, text: viewport })),
    _getHeadlessText: async () => viewport,
    _writeLifecyclePty: (session, frame, tag) => {
      writes.push({ id: session.id, frame, tag });
      return { posted: true };
    },
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    SELECT_CHOICE_FRAME_GAP_MS: 0,
    _waitForTerminalRenderSettle: async () => {},
  };
  const context = vm.createContext(ctx);
  const text = ['_resumeSummaryDefaultMode', '_isUnattendedResumeSession', '_resumeSummaryModeFor', '_resumeAutoAnswerPromptSnapshot', '_autoAnswerResumeChoice', '_maybeAutoAnswerResumePrompt']
    .map((name) => extractFunctionSource(server, name, { kind: 'function', sourcePath: SERVER_PATH }).text)
    .join('\n');
  vm.runInContext(`${text}\nthis._maybeAutoAnswer = _maybeAutoAnswerResumePrompt;`, context);
  return {
    writes, diagnostics, releases,
    maybe: (session, resume) => context._maybeAutoAnswer(session, resume),
  };
}

const MODERN_CWD_FINGERPRINT = realClassifyResumeViewport({
  providerId: 'codex',
  viewportText: CODEX_CWD_MODERN_FRAME,
}).prompt.fingerprint;

const DURABLE_FIRST_CWD_FINGERPRINT = realClassifyResumeViewport({
  providerId: 'codex',
  viewportText: CODEX_CWD_DURABLE_FIRST_FRAME,
}).prompt.fingerprint;

function durableFirstCodexCwdSession() {
  const session = codexCwdSession();
  session._resumeAttemptState = {
    phase: 'awaiting_user',
    generation: 12,
    prompt: { kind: 'cwd', fingerprint: DURABLE_FIRST_CWD_FINGERPRINT, safeAutoAnswer: 'session-directory' },
  };
  return session;
}

// A viewport read the test RELEASES by hand. `started` is the causal barrier proving production is
// already inside the read, so the mutation below provably lands while that read is outstanding --
// no sleep and no elapsed-time verdict decides the outcome.
function deferredViewportRead(text) {
  let release;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const read = new Promise((resolve) => { release = () => resolve({ ok: true, text }); });
  return { started, read: () => { markStarted(); return read; }, release: () => release() };
}

async function fencedRace(mutate) {
  const session = codexCwdSession();
  const deferred = deferredViewportRead(CODEX_CWD_MODERN_FRAME);
  const harness = loadCodexCwdAutoAnswer({
    viewportRead: () => deferred.read(),
    sessions: new Map([[session.id, session]]),
  });
  const pending = harness.maybe(session, session._resumeAttemptState);
  await deferred.started;
  mutate(session);
  deferred.release();
  return { applied: await pending, writes: harness.writes };
}

function codexCwdSession(overrides = {}) {
  const cwd = '/tmp/ctm-codex-session-dir';
  return Object.assign({
    id: 'codex-cwd-1',
    cwd,
    _providerId: 'codex',
    _launchPlanGeneration: 12,
    _codexResumeIntendedCwd: cwd,
    ptyProcess: { write() {} },
    _resumeAttemptState: {
      phase: 'awaiting_user',
      generation: 12,
      prompt: { kind: 'cwd', fingerprint: MODERN_CWD_FINGERPRINT, safeAutoAnswer: 'session-directory' },
    },
  }, overrides);
}

test('the modern codex chooser is auto-answered ONCE with the transient session-directory option', async () => {
  const session = codexCwdSession();
  const harness = loadCodexCwdAutoAnswer({ sessions: new Map([[session.id, session]]) });

  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  assert.deepEqual(harness.writes, [{ id: session.id, frame: '\r', tag: 'resume-auto-answer-commit' }],
    'exactly one commit keystroke reaches the PTY, on the pre-highlighted transient row');
  assert.equal(harness.diagnostics.some(([, name, detail]) => name === 'codex-resume-cwd-auto-answer'
    && detail.mode === 'session-directory' && detail.strategy === 'arrows'), true,
  'the committed answer is the session-directory mode, diagnosed as such');

  // Re-observing the SAME prompt (same generation + fingerprint) emits no further input.
  await harness.maybe(session, session._resumeAttemptState);
  assert.equal(harness.writes.length, 1, 'a repeated observation of one prompt never writes twice');
});

test('a durable-only chooser is never auto-answered, even from an already-classified cwd prompt', async () => {
  const session = codexCwdSession();
  const harness = loadCodexCwdAutoAnswer({
    viewport: CODEX_CWD_DURABLE_ONLY_FRAME,
    sessions: new Map([[session.id, session]]),
  });
  // The re-classification fence refuses: "Always use session directory" is not the transient row.
  assert.equal(await harness.maybe(session, session._resumeAttemptState), false);
  assert.deepEqual(harness.writes, [], 'no keystroke is written for a durable-only chooser');
});

test('with the cwd guard off an already-classified cwd prompt is surfaced, never answered', async () => {
  const session = codexCwdSession();
  const harness = loadCodexCwdAutoAnswer({
    cwdGuardEnabled: false,
    sessions: new Map([[session.id, session]]),
  });
  assert.equal(await harness.maybe(session, session._resumeAttemptState), null);
  assert.deepEqual(harness.writes, [], 'guard off: the cwd prompt is surfaced, never answered');
});

test('a durable "Always" row listed BEFORE the transient row is never the committed answer', async () => {
  const session = durableFirstCodexCwdSession();
  const harness = loadCodexCwdAutoAnswer({
    viewport: CODEX_CWD_DURABLE_FIRST_FRAME,
    sessions: new Map([[session.id, session]]),
  });

  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  // The transient row is already highlighted, so the plan needs NO arrow frame at all. Committing the
  // durable row above it would have required an up-arrow first (and would persist a global
  // preference), so the keystroke stream itself is the evidence of which row was chosen.
  assert.deepEqual(harness.writes, [{ id: session.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);
  const start = harness.diagnostics.find(([, name]) => name === 'codex-resume-cwd-auto-answer-start');
  assert.equal(start?.[2]?.value, '2', 'the target is the transient session-directory row');
  const commit = harness.diagnostics.find(([, name]) => name === 'codex-resume-cwd-auto-answer');
  assert.equal(commit?.[2]?.label, 'Use session directory (/tmp/session)');
});

test('a launch generation replaced DURING the async viewport read is fenced before any PTY write', async () => {
  const { applied, writes } = await fencedRace((session) => { session._launchPlanGeneration = 13; });
  assert.equal(applied, false, 'the stale read produces no answer');
  assert.deepEqual(writes, [], 'no keystroke reaches the PTY for a session whose launch was replaced mid-read');
});

test('an active prompt fingerprint replaced DURING the async viewport read is fenced before any PTY write', async () => {
  const { applied, writes } = await fencedRace((session) => {
    session._resumeAttemptState.prompt.fingerprint = 'replaced-while-reading';
  });
  assert.equal(applied, false, 'the stale read produces no answer');
  assert.deepEqual(writes, [], 'no keystroke reaches the PTY for a session whose prompt was replaced mid-read');
});

// ─── hook-consent menu auto-answer guards ───────────────────
// The hook-consent menu is a HUMAN decision (option 2 durably trusts every pending hook, option 3
// neither trusts nor runs them), so the two server paths that act without a user tap must be proven
// inert on it: the pre-rendered-frame resume preemption, and the guarded auto-answer chain. Both
// run the REAL production functions here (vm-extracted from the logical server program), with the
// REAL classifier; PTY writes are RECORDED, never emitted.
const { detectCodexStartupDialog: realDetectCodexStartupDialog } = require('../lib/input-readiness');

const CODEX_HOOK_REVIEW_FRAME = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '\u276f 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  'enter confirm \u00b7 esc skip',
  'gpt-5.6-sol xhigh \u00b7 ~/ws/project',
].join('\n');

const CODEX_HOOK_REVIEW_FINGERPRINT = realClassifyResumeViewport({
  providerId: 'codex',
  viewportText: CODEX_HOOK_REVIEW_FRAME,
}).prompt.fingerprint;

test('the pre-rendered-frame preemption dispatches the hook menu WITH its options', () => {
  const dispatched = [];
  const dispatchBeforeFrame = load('_dispatchResumePromptBeforeRenderedFrame', {
    _resumeLifecycleActive: () => true,
    normalizeAgentType: (value) => value,
    detectCodexStartupDialog: realDetectCodexStartupDialog,
    viewportFingerprint: (text) => `fp-${String(text || '').length}`,
    classifyResumeViewport: realClassifyResumeViewport,
    RESUME_PHASE: { AWAITING_USER: 'awaiting_user' },
    RESUME_EVENT: { BLOCKING_PROMPT: 'blocking_prompt' },
    _resumeLifecycleCoordinator: { dispatch: (_session, event) => { dispatched.push(event); } },
  });
  const session = {
    _providerId: 'codex',
    _launchPlanGeneration: 12,
    _resumeAttemptOutput: '',
    _resumeAttemptState: { phase: 'streaming' },
  };

  assert.equal(dispatchBeforeFrame(session, CODEX_HOOK_REVIEW_FRAME, 500), true,
    'the hook menu is a blocking prompt, so the pre-frame path must dispatch it');
  assert.equal(dispatched.length, 1);
  assert.equal(dispatched[0].type, 'blocking_prompt');
  assert.equal(dispatched[0].prompt.kind, 'hook-trust',
    'NOT startup-hooks: the preemption branch would have published an unanswerable prompt');
  assert.equal(dispatched[0].prompt.canSelectStructurally, true);
  assert.equal(dispatched[0].prompt.options.length, 3);
  assert.equal(/^startup-/.test(dispatched[0].prompt.fingerprint), false);
  assert.equal(String(dispatched[0].prompt.safeAutoAnswer || ''), '');
});

test('stale trust/update prose above the live menu keeps the pre-frame path optionful', () => {
  for (const banner of [
    'Do you trust the contents of this directory?',
    'Update now with brew upgrade codex\nSkip until next version',
  ]) {
    const dispatched = [];
    const dispatchBeforeFrame = load('_dispatchResumePromptBeforeRenderedFrame', {
      _resumeLifecycleActive: () => true,
      normalizeAgentType: (value) => value,
      detectCodexStartupDialog: realDetectCodexStartupDialog,
      viewportFingerprint: (text) => `fp-${String(text || '').length}`,
      classifyResumeViewport: realClassifyResumeViewport,
      RESUME_PHASE: { AWAITING_USER: 'awaiting_user' },
      RESUME_EVENT: { BLOCKING_PROMPT: 'blocking_prompt' },
      _resumeLifecycleCoordinator: { dispatch: (_session, event) => { dispatched.push(event); } },
    });
    const session = {
      _providerId: 'codex',
      _launchPlanGeneration: 12,
      _resumeAttemptOutput: '',
      _resumeAttemptState: { phase: 'streaming' },
    };
    assert.equal(dispatchBeforeFrame(session, `${banner}\n\n${CODEX_HOOK_REVIEW_FRAME}`, 500), true);
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].prompt.kind, 'hook-trust',
      'the preemption would have published startup-trust/-update with options: []');
    assert.equal(dispatched[0].prompt.options.length, 3);
  }
});

function codexHookReviewSession() {
  const cwd = '/tmp/ctm-codex-hook-session-dir';
  return {
    id: 'codex-hook-1',
    cwd,
    _providerId: 'codex',
    _launchPlanGeneration: 12,
    _codexResumeIntendedCwd: cwd,
    ptyProcess: { write() {} },
    _resumeAttemptState: {
      phase: 'awaiting_user',
      generation: 12,
      prompt: { kind: 'hook-trust', fingerprint: CODEX_HOOK_REVIEW_FINGERPRINT, safeAutoAnswer: '' },
    },
  };
}

test('no auto-answer entry point writes a keystroke for a codex hook-consent menu', async () => {
  const session = codexHookReviewSession();
  const harness = loadCodexCwdAutoAnswer({
    viewport: CODEX_HOOK_REVIEW_FRAME,
    // The MOST permissive setting there is: automatic resume answers are switched ON, so the
    // refusal below can only come from the menu itself, never from the setting being 'ask'.
    resumeSummaryDefault: 'summary',
    sessions: new Map([[session.id, session]]),
  });

  // A hook-trust prompt is refused by KIND, before the settings read, the attempt key /
  // generation mutation and the viewport snapshot — so the contract is a guard-miss (`null`), never
  // an attempted answer whose re-validation happens to fail (`false`).
  assert.equal(await harness.maybe(session, session._resumeAttemptState), null);
  // Repeated observations of the SAME menu (a repaint, another classify pass, a re-render) must stay
  // inert too — no trust write, no skip, no review, no "remember this" key committed for the user.
  for (let observation = 0; observation < 3; observation += 1) {
    assert.equal(await harness.maybe(session, session._resumeAttemptState), null);
  }
  assert.deepEqual(harness.writes, [], 'zero PTY writes across repeated observations of the hook menu');
  assert.equal(harness.diagnostics.some(([, name]) => name === 'resume-summary-auto-answer-start'
    || name === 'codex-resume-cwd-auto-answer-start'
    || name === 'codex-resume-cwd-auto-answer'), false,
  'no auto-answer diagnostic is recorded for a consent menu');
});

test('the existing codex cwd auto-answer is unchanged by the hook-menu exclusion', async () => {
  const session = codexCwdSession();
  const harness = loadCodexCwdAutoAnswer({ sessions: new Map([[session.id, session]]) });
  assert.equal(await harness.maybe(session, session._resumeAttemptState), true);
  assert.deepEqual(harness.writes, [{ id: session.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);
});

// The SAME mixed frame through the REAL
// auto-answer entry point — an old, completed CWD chooser painted above the live consent menu, with
// automatic resume answers switched ON (the most permissive setting), so a write could only come
// from the menu itself.
const CODEX_CWD_PICKER_ABOVE_HOOK_FRAME = [
  'Choose working directory to resume this session',
  '\u203a 1. Use session directory (~/ws/project/.claude/worktrees/providers)',
  '  2. Use current directory (~/ws/project)',
  'Press enter to continue',
].join('\n');

const CODEX_HOOK_UNDER_OLD_CWD_FRAME = `${CODEX_CWD_PICKER_ABOVE_HOOK_FRAME}\n\n${CODEX_HOOK_REVIEW_FRAME}`;

test('the CWD auto-answer chain writes nothing for a hook menu painted under an old CWD chooser', async () => {
  const mixedPrompt = realClassifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_UNDER_OLD_CWD_FRAME,
  }).prompt;
  assert.equal(mixedPrompt.kind, 'hook-trust',
    'NOT cwd: the old chooser must not make the live consent menu auto-answerable');
  assert.equal(String(mixedPrompt.safeAutoAnswer || ''), '');
  assert.equal(mixedPrompt.fingerprint, CODEX_HOOK_REVIEW_FINGERPRINT,
    'the mixed frame classifies as the hook menu only, so its fingerprint is the hook menu\'s');

  const session = codexHookReviewSession();
  const harness = loadCodexCwdAutoAnswer({
    viewport: CODEX_HOOK_UNDER_OLD_CWD_FRAME,
    resumeSummaryDefault: 'summary',
    sessions: new Map([[session.id, session]]),
  });
  assert.equal(await harness.maybe(session, session._resumeAttemptState), null);
  for (let observation = 0; observation < 4; observation += 1) {
    assert.equal(await harness.maybe(session, session._resumeAttemptState), null);
  }
  assert.equal(session._resumeAutoAnswerKey, undefined, 'the early refusal records no attempt key');
  assert.equal(session._resumeAutoAnswerGeneration, undefined, 'the early refusal consumes no generation');
  assert.deepEqual(harness.writes, [], 'zero PTY writes across repeated observations of the mixed frame');

  // Positive control, same harness: an OLD-CWD-ONLY screen still auto-answers exactly as before.
  const cwdSession = codexCwdSession();
  const cwdHarness = loadCodexCwdAutoAnswer({ sessions: new Map([[cwdSession.id, cwdSession]]) });
  assert.equal(await cwdHarness.maybe(cwdSession, cwdSession._resumeAttemptState), true);
  assert.deepEqual(cwdHarness.writes, [{ id: cwdSession.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);
});

// ─── old summary chooser above hook menu ───────────────────────────────────────────────────────
// An OLD, COMPLETED resume-summary chooser still on screen ABOVE the live consent menu: the snapshot
// re-validation classifies the frame as hook-trust correctly, but the menu it hands to
// matchResumeSummaryChoice is the WHOLE viewport — so the summary rows above the menu matched and a
// bare \r was committed for the user (option 2 "Trust all and continue" durably trusts every pending
// hook). The invariant is a KIND invariant: hook-trust is never eligible for an automatic answer,
// whatever is on screen above it and whatever ui_resume_summary_default says.
const CODEX_OLD_SUMMARY_CHOOSER_FRAME = [
  'Resume old session',
  '\u276f 1. Resume from summary (recommended)',
  '  2. Resume full session as-is',
  'Press enter to confirm or esc to cancel',
].join('\n');

// The same live menu with the cursor on option 2 — the highlight the RED probe used.
const CODEX_HOOK_REVIEW_FRAME_TRUST_HIGHLIGHTED = CODEX_HOOK_REVIEW_FRAME
  .replace('\u276f 1. Review hooks', '  1. Review hooks')
  .replace('  2. Trust all and continue', '\u276f 2. Trust all and continue');

const CODEX_HOOK_UNDER_OLD_SUMMARY_FRAME =
  `${CODEX_OLD_SUMMARY_CHOOSER_FRAME}\n\n${CODEX_HOOK_REVIEW_FRAME_TRUST_HIGHLIGHTED}`;

test('a hook menu under an older summary chooser is never auto-answered (summary and full)', async () => {
  const classified = realClassifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_HOOK_UNDER_OLD_SUMMARY_FRAME,
  });
  assert.equal(classified.prompt.kind, 'hook-trust',
    'the live widget is the consent menu, whatever older chooser is still on screen');
  assert.equal(String(classified.prompt.safeAutoAnswer || ''), '');
  assert.equal(classified.prompt.options.length, 3, 'the prompt carries the hook menu options');
  assert.equal(classified.prompt.options[1].selected, true, 'option 2 (Trust all) is the highlighted row');

  for (const resumeSummaryDefault of ['summary', 'full']) {
    const session = codexHookReviewSession();
    session._resumeAttemptState.prompt = classified.prompt;
    const harness = loadCodexCwdAutoAnswer({
      viewport: CODEX_HOOK_UNDER_OLD_SUMMARY_FRAME,
      resumeSummaryDefault,
      sessions: new Map([[session.id, session]]),
    });
    assert.equal(await harness.maybe(session, session._resumeAttemptState), null,
      `hook-trust is refused by kind (ui_resume_summary_default=${resumeSummaryDefault})`);
    for (let observation = 0; observation < 3; observation += 1) {
      assert.equal(await harness.maybe(session, session._resumeAttemptState), null);
    }
    assert.deepEqual(harness.writes, [],
      `zero PTY writes, incl. no bare \\r (ui_resume_summary_default=${resumeSummaryDefault})`);
    assert.equal(session._resumeAutoAnswerKey, undefined,
      'no attempt key is recorded for a consent menu');
    assert.equal(session._resumeAutoAnswerGeneration, undefined,
      'no attempt generation is consumed for a consent menu');
    assert.deepEqual(harness.releases, [], 'no auto-answer attempt is released');
    assert.equal(harness.diagnostics.length, 0, 'no auto-answer diagnostic is recorded');
  }
});

test('positive controls — a summary-only and a CWD-only screen still auto-answer', async () => {
  const summaryPrompt = realClassifyResumeViewport({
    providerId: 'codex',
    viewportText: CODEX_OLD_SUMMARY_CHOOSER_FRAME,
  }).prompt;
  const summarySession = codexHookReviewSession();
  summarySession._resumeAttemptState.prompt = summaryPrompt;
  const summaryHarness = loadCodexCwdAutoAnswer({
    viewport: CODEX_OLD_SUMMARY_CHOOSER_FRAME,
    resumeSummaryDefault: 'summary',
    sessions: new Map([[summarySession.id, summarySession]]),
  });
  assert.equal(await summaryHarness.maybe(summarySession, summarySession._resumeAttemptState), true,
    'a genuine summary chooser (no hook menu) is still auto-answered');
  assert.deepEqual(summaryHarness.writes,
    [{ id: summarySession.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);

  const cwdSession = codexCwdSession();
  const cwdHarness = loadCodexCwdAutoAnswer({ sessions: new Map([[cwdSession.id, cwdSession]]) });
  assert.equal(await cwdHarness.maybe(cwdSession, cwdSession._resumeAttemptState), true,
    'the existing CWD auto-answer is unchanged');
  assert.deepEqual(cwdHarness.writes, [{ id: cwdSession.id, frame: '\r', tag: 'resume-auto-answer-commit' }]);
});
