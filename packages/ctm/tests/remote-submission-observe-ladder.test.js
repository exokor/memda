'use strict';
// A prompt typed while the agent is already generating
// must be confirmed ONLY by its on-screen echo (terminalSubmittedPromptState
// === 'echoed') or a durable transcript row — never by "status bus went
// busy" or "an agent progress line appeared", because both of those are true
// anyway mid-turn. This is the first test file to exercise
// _observeRemoteSubmission's ladder directly; no pre-existing harness for it
// was found (grepped tests/ for 'observing'/'enter_retry_sent' — only hits
// were unrelated status-string fixtures), so this follows the same
// brace-matched extractFunctionSource + vm sandbox pattern already used for
// _autoDriveBlockedSubmissions (tests/queue-autosend-truth.test.js) and
// submitPromptToSession (tests/submission-blocker-truth.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const remoteSubmissionObserver = require('../lib/remote-submission-observer');
const submissionAck = require('../lib/submission-ack');
const promptSubmissionContract = require('../lib/prompt-submission-contract');
const remoteRelayStore = require('../lib/remote-relay-store');
const remoteTerminalTarget = require('../lib/remote-terminal-target');
const rootDeliveryRuntime = require('../lib/root-delivery-runtime');
const instanceIdentityAccess = require('../lib/instance-identity-access');
const { AUTOMATED_SOURCES } = require('../lib/automated-submission-index');

const ROOT = path.join(__dirname, '..');
// Mirrors server/init/06.js's CTM_QUEUE_AUTOSEND_ALLOWED_REASONS — the set the sandbox's
// `_queueAutosendReasonAllowed` stub tests against (kept here so the server-side test can prove
// an allowed reason answers `server_autosend:true` and an unlisted one answers false).
const AUTOSEND_ALLOWED_REASONS = new Set([
  'session_input_in_flight', 'resume-blocked', 'slash_command_mid_turn', 'provider_not_ready',
  'terminal_input_pty_unavailable', 'terminal_input_transport_unavailable', 'lead_model_switching',
]);
const server = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + require('./helpers/source-slice').readLogicalSource(require('node:path').resolve(path.join(ROOT, 'lib', 'api', 'remote-sessions.js'))); // the remote handlers live in the module

function loadObserveRemoteSubmission(sandboxOverrides) {
  const { text: fnSource } = extractFunctionSource(server, '_observeRemoteSubmission', { kind: 'function' });
  const { text: lifetimeSource } = extractFunctionSource(server, '_remoteSubmissionObservationCurrent', { kind: 'function' });
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console,
    setTimeout,
    Promise,
    Date,
    Array,
    Number,
    String,
    JSON,
    remoteSubmissionObserver,
    rootDeliveryRuntime,
    _instanceIdentityAccess: instanceIdentityAccess,
    dbModule: { getDb: () => null },
    submissionAck,
    REMOTE_SUBMISSION_FINAL_STATUSES: new Set([
      'blocked', 'failed', 'needs_attention', 'accepted_by_terminal',
      'durable_user_message_seen', 'response_started', 'queued_by_agent',
    ]),
    REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS: 1000,
    _isWebPromptSubmission: (row) => String(row?.message_type || '') === 'web.submit_prompt',
    _isLiveTerminalSession: () => true,
    recordSessionDiagnostic: () => {},
    handleInput: () => {},
    _snapshotOutputMarker: () => 'marker-unchanged',
    _remoteSubmissionDurablePromptMatch: async () => ({ matched: false }),
  }, sandboxOverrides || {});
  ctx._deps = ctx; // the moved body reads its server.js deps as `_deps.<name>`
  vm.createContext(ctx);
  vm.runInContext(`${lifetimeSource}\n${fnSource}\nthis._fn = _observeRemoteSubmission;`, ctx);
  return { fn: ctx._fn, ctx };
}

// _snapshotOutputMarker is stubbed to always return 'marker-unchanged', so
// beforeMarker/beforeEnterMarker are seeded with that SAME value -- no marker
// ever looks like it "advanced", which keeps submissionAck.markerEvidence's
// accepted:true rung out of play so each test below isolates the ONE rung it
// names.
function baseContext(overrides) {
  return Object.assign({
    sessionId: 'sess-1',
    messageId: 'msg-1',
    text: 'fix the phone send issue',
    beforeMarker: 'marker-unchanged',
    beforeEnterMarker: 'marker-unchanged',
    startedAt: Date.now() - 5000,
  }, overrides || {});
}

test('observer scheduler rejects explicit invalid lifetimes and canonical IDs without a lifetime', () => {
  const { text: helperSource } = extractFunctionSource(server, '_remoteSubmissionObservationCurrent', { kind: 'function' });
  const { text: schedulerSource } = extractFunctionSource(server, '_scheduleRemoteSubmissionObservation', { kind: 'function' });
  const timers = [];
  const ctx = {
    console, Promise, Date, Array, Number, String, JSON,
    rootDeliveryRuntime, _instanceIdentityAccess: instanceIdentityAccess, dbModule: { getDb: () => null },
    remoteSubmissionObservers: new Map(), REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    setTimeout: callback => { timers.push(callback); return { unref() {} }; }, clearTimeout() {},
    _observeRemoteSubmission: async () => {}, _storeRemoteSubmissionStatus: async () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(`${helperSource}\n${schedulerSource}\nthis.schedule = _scheduleRemoteSubmissionObservation;`, ctx);
  for (const lifetime of [null, false, 0]) {
    ctx.schedule({ sessionId: 'session', messageId: 'ordinary-id', rootJobLifetime: lifetime });
  }
  ctx.schedule({ sessionId: 'session', messageId: `remote-v2:${'f'.repeat(64)}` });
  assert.equal(timers.length, 0, 'invalid explicit lifetime and private job without proof never schedule');
  ctx.schedule({ sessionId: 'session', messageId: 'legacy-phone-id' });
  assert.equal(timers.length, 1, 'legacy phone observation retains its scheduler path');
});

// A job submitted mid-turn
// (submittedWhileGenerating: true) whose screen shows agent progress and a
// FRESH busy stamp, but never echoes the submitted text and has no durable
// row, must land needs_attention and must NEVER pass through
// response_started OR accepted_by_terminal on the way there. The
// marker must be let to ADVANCE here (not stubbed to a constant) -- the
// agent's own mid-turn streaming moves `_outputBytesCounter` constantly, so
// `_snapshotOutputMarker` returning a value different from beforeEnterMarker
// on every call is the realistic case markerEvidence would otherwise
// (wrongly, pre-fix) read as "accepted".
test('mid-turn submission with no echo, no durable row, and an ADVANCING marker lands needs_attention, never response_started or accepted_by_terminal', async () => {
  const statuses = [];
  const scheduled = [];
  let markerTick = 0;
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: Date.now() }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _getHeadlessRows: async () => ([
      { text: 'Working (5s · esc to interrupt)' },
      { text: '❯' },
    ]),
    // Marker advances on every read -- the agent's own mid-turn streaming.
    _snapshotOutputMarker: () => `m-${(markerTick += 1)}`,
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: (context, attempt) => {
      scheduled.push({ context, attempt });
    },
  });

  // Exhaust every retry rung so the ladder is forced to its terminal outcome.
  await observe(baseContext({
    submittedWhileGenerating: true,
    enterRetried: true,
    beforeMarker: 'm-0',
    beforeEnterMarker: 'm-0',
    startedAt: Date.now() - 20000,
  }), submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.length);

  assert.ok(!statuses.some((s) => s.status === 'response_started'),
    'a mid-turn submission must never be confirmed by busy/progress evidence');
  assert.ok(!statuses.some((s) => s.status === 'accepted_by_terminal'),
    'a mid-turn submission must never be confirmed by the marker rung -- the agent\'s own streaming moves it constantly');
  assert.ok(statuses.some((s) => s.status === 'needs_attention'),
    'with no echo and no durable row, the ladder must exhaust to needs_attention');
});

// The queued half: the same job, but the terminal now shows the text
// echoed below the spinner -> queued_by_agent, and it must be reached WITHOUT
// ever passing through response_started.
test('mid-turn submission with the text echoed below the spinner lands queued_by_agent', async () => {
  const statuses = [];
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: Date.now() }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _getHeadlessRows: async () => ([
      { text: 'Working (5s · esc to interrupt)' },
      { text: 'fix the phone send issue' },
      { text: '❯' },
    ]),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: () => {},
  });

  await observe(baseContext({ submittedWhileGenerating: true }));

  assert.ok(!statuses.some((s) => s.status === 'response_started'));
  assert.strictEqual(statuses.length, 1);
  assert.strictEqual(statuses[0].status, 'queued_by_agent');
  assert.strictEqual(statuses[0].details.reason, 'agent_queue_echo');
});

// Mid-turn, the agent's own streaming moves the output
// marker on every read, so the pre-fix gate (`markerNow === beforeEnterMarker`)
// could never hold and the Enter-retry rung was unreachable -- a mid-turn
// composer read went straight to needs_attention without ever pressing Enter
// again. With the fix, the mid-turn retry is gated on the tri-state read
// (promptState === 'composer') and elapsed time ALONE. Real
// remoteSubmissionObserver module (not stubbed) against a real
// '❯ <submitted text>' composer row, with the marker advancing on every
// read exactly as it does mid-turn.
test('mid-turn submission still in the composer after Enter, with an ADVANCING marker, fires exactly one Enter retry before needs_attention', async () => {
  const statuses = [];
  const handleInputCalls = [];
  let markerTick = 0;
  const startedAt = Date.now() - 4000;
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: Date.now() }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _getHeadlessRows: async () => ([{ text: '❯ fix the phone send issue' }]),
    // Marker advances on every read -- the agent's own mid-turn streaming.
    _snapshotOutputMarker: () => `m-${(markerTick += 1)}`,
    handleInput: (auth, message) => { handleInputCalls.push(message.data); },
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: (context, attempt) => { nextCall = { context, attempt }; },
  });

  let nextCall = null;
  let ctx = baseContext({
    submittedWhileGenerating: true,
    startedAt,
    beforeMarker: 'm-0',
    beforeEnterMarker: 'm-0',
  });
  let attempt = 0;
  const delayCount = submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.length;
  for (let i = 0; i < delayCount + 2; i += 1) {
    nextCall = null;
    // eslint-disable-next-line no-await-in-loop
    await observe(ctx, attempt);
    if (!nextCall) break;
    ctx = nextCall.context;
    attempt = nextCall.attempt;
  }

  assert.strictEqual(handleInputCalls.length, 1, 'exactly one Enter retry must fire');
  assert.deepStrictEqual(handleInputCalls, ['\r']);
  assert.ok(!statuses.some((s) => s.status === 'response_started'));
  assert.ok(!statuses.some((s) => s.status === 'accepted_by_terminal'));
  assert.ok(statuses.some((s) => s.status === 'observing' && s.details.reason === 'enter_retry_sent'),
    'the mid-turn Enter retry rung must be reachable');
  assert.ok(statuses.some((s) => s.status === 'needs_attention'),
    'still stuck in the composer after the retry must land needs_attention');
});

// An idle job (submittedWhileGenerating:
// false) on a REAL Claude idle frame (prompt row + rule row + footer row,
// copied from tests/claude-ready-detector-frames.test.js's IDLE_FRAME shape)
// must reproduce the EXACT legacy status sequence, driven across every
// scheduled retry attempt to its terminal outcome -- not a single observe
// call asserting one status.
//
// The base tree's isPromptStartLine never recognized '❯' at all (only
// '›'/'>'), so on a REAL Claude frame the pre-change system always read
// promptStillVisible as false, regardless of whether text was stuck in the
// composer -- meaning neither the enter-retry rung nor the
// promptStillVisible-gated needs_attention rung could ever fire on this
// frame shape. The full sequence is therefore N (=DELAYS.length) 'observing'
// steps with reason 'waiting_for_confirmation' (never
// 'prompt_visible_waiting_for_agent', which requires promptStillVisible),
// then a final 'needs_attention' with reason 'no_acceptance_signal' (never
// 'prompt_still_visible_after_timeout'). This is the legacy sequence this
// legacy path must keep reproducing even though the NEW mid-turn tri-state
// (used only when submittedWhileGenerating) WOULD recognize '❯'.
test('an idle job on a real Claude idle frame (❯ composer + rule + footer) reproduces the legacy status sequence across every retry attempt', async () => {
  const statuses = [];
  let nextCall = null;
  const startedAt = Date.now() - 20000;
  const rows = [
    { text: '/model' },
    { text: '  ⎿  Set model to Fable 5 and saved as your default for new sessions' },
    { text: 'fix the phone send issue' },
    { text: '❯ ' },
    { text: '─'.repeat(48) },
    { text: '  ▶▶ auto mode on (shift+tab to cycle) · ← for agents' },
  ];
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: startedAt - 10000 }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _getHeadlessRows: async () => rows,
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: (context, attempt) => { nextCall = { context, attempt }; },
  });

  let ctx = baseContext({ submittedWhileGenerating: false, startedAt });
  let attempt = 0;
  const delayCount = submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.length;
  // Bounded drive of the full retry chain to its terminal outcome -- never
  // trust the ladder to terminate on its own (a runaway would hang the test).
  for (let i = 0; i < delayCount + 2; i += 1) {
    nextCall = null;
    // eslint-disable-next-line no-await-in-loop
    await observe(ctx, attempt);
    if (!nextCall) break;
    ctx = nextCall.context;
    attempt = nextCall.attempt;
  }

  assert.ok(!statuses.some((s) => s.status === 'response_started'));
  assert.ok(!statuses.some((s) => s.status === 'accepted_by_terminal'));
  assert.deepEqual(statuses.map((s) => s.status), [
    ...Array(delayCount).fill('observing'),
    'needs_attention',
  ]);
  assert.ok(statuses.slice(0, -1).every((s) => s.details.reason === 'waiting_for_confirmation'),
    'promptStillVisible must read false for a real ❯ frame on the legacy idle path -- the composer-specific reason must never appear');
  assert.strictEqual(statuses[statuses.length - 1].details.reason, 'no_acceptance_signal');
});

// An idle job whose screen shows the OLD "agent progress after the
// just-submitted prompt" pattern (text on the prompt row, spinner right
// after it) must still resolve response_started -- this is the exact rung
// The conversion must NOT delete for the idle (non-mid-turn) path.
test('an idle job with agent progress after the prompt still resolves response_started (unchanged rung)', async () => {
  const statuses = [];
  const startedAt = Date.now();
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: startedAt - 10000 }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _getHeadlessRows: async () => ([
      { text: '› fix the phone send issue' },
      { text: 'Working (12s • esc to interrupt)' },
    ]),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: () => {},
  });

  await observe(baseContext({ submittedWhileGenerating: false, startedAt: startedAt - 1000 }));

  assert.strictEqual(statuses.length, 1);
  assert.strictEqual(statuses[0].status, 'response_started');
  assert.strictEqual(statuses[0].details.reason, 'terminal_progress_after_prompt');
});

// Same real Claude idle-frame drive as above,
// but for the STUCK-IN-COMPOSER shape ('❯ <text>' + rule + idle footer) --
// the investigation named this exact frame (text on the composer line itself, not
// already-submitted-and-sitting-above-a-bare-composer). The base tree's
// isPromptStartLine never recognized '❯' either way, so the sequence must be
// identical to the already-submitted-shape test above.
test('an idle job on a real Claude STUCK-IN-COMPOSER frame (❯ <text> + rule + idle footer) reproduces the legacy status sequence across every retry attempt', async () => {
  const statuses = [];
  let nextCall = null;
  const startedAt = Date.now() - 20000;
  const rows = [
    { text: '/model' },
    { text: '  ⎿  Set model to Fable 5 and saved as your default for new sessions' },
    { text: '❯ fix the phone send issue' },
    { text: '─'.repeat(48) },
    { text: '  ▶▶ auto mode on (shift+tab to cycle) · ← for agents' },
  ];
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: startedAt - 10000 }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _getHeadlessRows: async () => rows,
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: (context, attempt) => { nextCall = { context, attempt }; },
  });

  let ctx = baseContext({ submittedWhileGenerating: false, startedAt });
  let attempt = 0;
  const delayCount = submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS.length;
  for (let i = 0; i < delayCount + 2; i += 1) {
    nextCall = null;
    // eslint-disable-next-line no-await-in-loop
    await observe(ctx, attempt);
    if (!nextCall) break;
    ctx = nextCall.context;
    attempt = nextCall.attempt;
  }

  assert.ok(!statuses.some((s) => s.status === 'response_started'));
  assert.ok(!statuses.some((s) => s.status === 'accepted_by_terminal'));
  assert.deepEqual(statuses.map((s) => s.status), [
    ...Array(delayCount).fill('observing'),
    'needs_attention',
  ]);
  assert.ok(statuses.slice(0, -1).every((s) => s.details.reason === 'waiting_for_confirmation'),
    'promptStillVisible must read false for a real ❯ frame on the legacy idle path -- the composer-specific reason must never appear');
  assert.strictEqual(statuses[statuses.length - 1].details.reason, 'no_acceptance_signal');
});

// ---------------------------------------------------------------------------
// A check-then-set race on the in-flight guard.
// Real body of _sendRemoteTerminalSubmission -- no pre-existing test exercised
// its real body (grepped tests/ for _sendRemoteTerminalSubmission; every hit
// stubs it, never extracts+runs it), so this adds a harness following the
// same extractFunctionSource + vm sandbox pattern as loadObserveRemoteSubmission
// above.
// ---------------------------------------------------------------------------
function loadSendRemoteTerminalSubmission(sandboxOverrides) {
  const { text: fnSource } = extractFunctionSource(server, '_sendRemoteTerminalSubmission', { kind: 'function' });
  const { text: processGenerationSource } = extractFunctionSource(server, '_terminalProcessGeneration', { kind: 'function' });
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console,
    setTimeout,
    Promise,
    Date,
    Array,
    Number,
    String,
    JSON,
    remoteTerminalTarget,
    remoteRelayStore,
    promptSubmissionContract,
    AUTOMATED_SOURCES,
    stripAnsi: remoteSubmissionObserver.stripAnsi,
    REMOTE_TERMINAL_SUBMIT_DELAY_MS: 10,
    REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 20,
    REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 5,
    _snapshotOutputMarker: () => 'marker-unchanged',
    _runtimeInputBaseForSession: () => ({}),
    _recordRuntimeInputAcceptedForSession: () => {},
    _recordRuntimeInputResultForSession: () => {},
    _runtimeInputFailureResultForError: (err) => err || 'blocked',
    _createRemoteSubmissionRecord: async (sessionId, text, options = {}) => ({
      message_id: options.messageId || options.message_id || options.message?.id,
      session_id: sessionId,
      message_type: options.messageType || options.message_type || options.message?.type || 'session.send_message',
      text_hash: remoteRelayStore.submissionTextHash(text),
    }),
    _storeRemoteSubmissionStatus: async () => {},
    _markQueueAutosendDirty: () => {},
    // `_sendRemoteTerminalSubmission` now reads this dep to answer `server_autosend`, so
    // the vm sandbox must provide it (the real one is server/parts/13-remote-terminal.js
    // `_queueAutosendReasonAllowed`, over the same allowed set as _markQueueAutosendDirty).
    _queueAutosendReasonAllowed: (reason) => AUTOSEND_ALLOWED_REASONS.has(String(reason || '')),
    recordSessionDiagnostic: () => {},
    telemetry: { track: () => {} },
    _remoteTerminalSubmissionText: (text) => String(text || ''),
    _remoteTerminalSubmissionWritePayload: (session, data) => data,
    _providerActivelyGenerating: () => false,
    _isLiveTerminalSession: () => true,
    _waitForTerminalRenderSettle: async () => {},
    _scheduleRemoteSubmissionObservation: () => {},
    handleInput: () => {},
  }, sandboxOverrides || {});
  ctx._deps = ctx; // the moved body reads its server.js deps as `_deps.<name>`
  vm.createContext(ctx);
  vm.runInContext(`${processGenerationSource}\nthis._terminalProcessGeneration = _terminalProcessGeneration;`, ctx);
  vm.runInContext(`${fnSource}\nthis._fn = _sendRemoteTerminalSubmission;`, ctx);
  return { fn: ctx._fn, ctx };
}

test('two concurrent _sendRemoteTerminalSubmission calls: the second is blocked by the in-flight guard, exactly one PTY write happens', async (t) => {
  // Test hygiene: mock timers instead of a real 300ms wall-clock sleep.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const writes = [];
  const executorCalls = [];
  const session = { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false };
  const actualExecutor = promptSubmissionContract.executeTerminalWriteSequence;
  const { fn: send } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', session]]),
    // Mirrors the real blocker's very first ownership check -- exactly the
    // guard under test here, not the blocker's other rules (covered
    // elsewhere in tests/submission-blocker-truth.test.js).
    _remoteTerminalSubmissionBlocker: (id, s) => (s._remoteTerminalSubmissionInFlight
      ? { ok: false, error: 'session_input_in_flight', retryable: true, message: 'Another prompt is already being delivered to this session.' }
      : null),
    // The slow step the race exploited: 300ms viewport read between the
    // blocker check and (pre-fix) the in-flight flag being set.
    _getHeadlessViewportRead: () => new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true, text: '' }), 300);
    }),
    promptSubmissionContract: {
      ...promptSubmissionContract,
      executeTerminalWriteSequence: (...args) => {
        executorCalls.push('execute');
        return actualExecutor(...args);
      },
    },
    handleInput: (request, message) => {
      writes.push(message.data);
      return { durableInputPhase: 'accepted' };
    },
  });

  // Fired back-to-back, not one-at-a-time: with the fix, call 1 runs
  // synchronously through the blocker check AND the in-flight flag set
  // before yielding at the first `await` (the slow viewport read) -- so
  // call 2's blocker check (which only runs once call 2 itself starts)
  // always sees the flag already set. Before the fix, the flag set sat
  // AFTER that same await, so call 2 could start and pass the blocker
  // check while call 1 was still awaiting.
  const p1 = send({ ctmAuth: {} }, 'sess-1', 'first prompt', {});
  const p2 = send({ ctmAuth: {} }, 'sess-1', 'second prompt', {});
  t.mock.timers.tick(300);
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.strictEqual(executorCalls.length, 1, 'the actual write-sequence executor must run once for the admitted submission');
  assert.deepEqual(writes, ['first prompt', '\r'], 'the one admitted submission must send its text and Enter, with no second prompt');
  assert.strictEqual(r1.ok, true, 'the first call must succeed');
  assert.strictEqual(r2.ok, false, 'the second call must be blocked');
  assert.strictEqual(r2.error, 'session_input_in_flight');
  assert.strictEqual(session._remoteTerminalSubmissionInFlight, false, 'the guard must be cleared once the first call finishes');
});

// The phone-lane blocked store (the very first
// _remoteTerminalSubmissionBlocker branch in _sendRemoteTerminalSubmission,
// before the in-flight guard is even set) dropped `retryable` off the
// _storeRemoteSubmissionStatus call, so a slash-command-mid-turn
// deferral stored/broadcast retryable:false even though the blocker itself
// says retryable:true -- the client would then show it as a dead end
// instead of "stays queued".
test("a blocked verdict from the phone lane's initial preflight stores retryable per the blocker's own verdict", async () => {
  const storedStatuses = [];
  const session = { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false };
  const { fn: send } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', session]]),
    _remoteTerminalSubmissionBlocker: () => ({
      ok: false,
      error: 'command_deferred_until_idle',
      reason: 'slash_command_mid_turn',
      retryable: true,
      message: 'This will be sent once the agent is idle.',
    }),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      storedStatuses.push({ sessionId, messageId, status, details });
    },
  });

  const result = await send({ ctmAuth: {} }, 'sess-1', '/compact', { messageId: 'msg-phone-1' });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(storedStatuses.length, 1);
  assert.strictEqual(storedStatuses[0].status, 'blocked');
  assert.strictEqual(storedStatuses[0].details.retryable, true,
    'the blocked store must carry retryable through from the blocker verdict');
});

// ---------------------------------------------------------------------------
// The server answers the phone with an explicit `server_autosend`
// flag, true ONLY when it stored the refusal as a `blocked` row AND marked it dirty for its own drain
// (non-canonical root + a reason in CTM_QUEUE_AUTOSEND_ALLOWED_REASONS). The phone parks (`server_owned`)
// on this field alone; a stored-but-not-drained refusal -- e.g. session_resume_not_ready with reason
// `resume-prompt-navigation` -- carries false, so the phone keeps its normal bounded re-mint instead of
// parking on a promise the server will not keep.
// ---------------------------------------------------------------------------
test('the blocked verdict answers server_autosend:true for an allowed reason and false for one the drain will not re-drive', async () => {
  const session = () => ({ id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false });

  const allowedSession = session();
  const { fn: allowedSend } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', allowedSession]]),
    _remoteTerminalSubmissionBlocker: () => ({ ok: false, error: 'provider_not_ready', reason: 'provider_not_ready', retryable: true, message: 'The agent is still starting.' }),
  });
  const allowed = await allowedSend({ ctmAuth: {} }, 'sess-1', 'hello', { messageId: 'msg-allowed' });
  assert.strictEqual(allowed.submission_status, 'blocked');
  assert.strictEqual(allowed.server_autosend, true, 'an allowed reason is marked dirty for the drain -> server_autosend:true');

  const navSession = session();
  const { fn: navSend } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', navSession]]),
    _remoteTerminalSubmissionBlocker: () => ({ ok: false, error: 'session_resume_not_ready', reason: 'resume-prompt-navigation', retryable: true, message: 'The session is still restoring.' }),
  });
  const nav = await navSend({ ctmAuth: {} }, 'sess-1', 'hello', { messageId: 'msg-nav' });
  assert.strictEqual(nav.submission_status, 'blocked');
  assert.strictEqual(nav.server_autosend, false, 'a reason the drain will not re-drive must NOT claim server ownership');
});

// ---------------------------------------------------------------------------
// `server_autosend` is true only when the
// server really marked the row dirty. The lib field
// (lib/api/remote-sessions/parts/01-functions.js) reads only the reason, so the
// switch has to live in the dep the wiring hands it: `_markQueueAutosendDirty`
// (server/parts/13-remote-terminal.js) returns early when
// `S.CTM_QUEUE_AUTOSEND_ENABLED` is false (server/init/06.js, env
// CTM_QUEUE_AUTOSEND=0), so with autosend off the phone would otherwise park a
// row the server never drives.
//
// No harness boots server/init/14.js (its configure() call needs the whole S
// graph), so this test reads the dep EXPRESSION out of the real source and
// evaluates it in a vm with a switch and a reason set of its own -- the wiring
// as written, not a copy of it. Pre-fix the expression was the bare
// `remoteTerminal._queueAutosendReasonAllowed`, whose answer ignores the switch.
// ---------------------------------------------------------------------------
const INIT_14_SOURCE = fs.readFileSync(path.join(ROOT, 'server', 'init', '14.js'), 'utf8');

// Reads the value of one `key: <expr>,` pair out of a deps object literal by balanced-bracket scan
// (depth 0 `,` ends it), so the test evaluates the exact expression the file wires.
function depExpression(source, key) {
  const at = source.indexOf(`${key}:`);
  assert.notEqual(at, -1, `${key} must be wired in server/init/14.js`);
  let depth = 0;
  let quote = '';
  let i = at + key.length + 1;
  for (; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '(' || ch === '[' || ch === '{') { depth += 1; continue; }
    if (ch === ')' || ch === ']' || ch === '}') { depth -= 1; continue; }
    if (ch === ',' && depth === 0) break;
  }
  return source.slice(at + key.length + 1, i).trim();
}

function wiredQueueAutosendReasonAllowed(autosendEnabled) {
  const expr = depExpression(INIT_14_SOURCE, '_queueAutosendReasonAllowed');
  const ctx = {
    S: { CTM_QUEUE_AUTOSEND_ENABLED: autosendEnabled },
    remoteTerminal: { _queueAutosendReasonAllowed: (reason) => AUTOSEND_ALLOWED_REASONS.has(String(reason || '')) },
  };
  vm.createContext(ctx);
  return vm.runInContext(`(${expr})`, ctx);
}

test('the init/14 dep makes `server_autosend` honour the autosend switch: an allowed reason is dirty only while CTM_QUEUE_AUTOSEND is on', async () => {
  const on = wiredQueueAutosendReasonAllowed(true);
  assert.strictEqual(typeof on, 'function', 'the dep must stay a per-reason function the lib can call');
  assert.strictEqual(on('provider_not_ready'), true);
  assert.strictEqual(on('session_input_in_flight'), true);
  assert.strictEqual(on('resume-prompt-navigation'), false, 'an unlisted reason stays false');
  assert.strictEqual(on(undefined), false, 'a missing reason stays false');

  const off = wiredQueueAutosendReasonAllowed(false);
  assert.strictEqual(typeof off, 'function');
  assert.strictEqual(off('provider_not_ready'), false,
    'CTM_QUEUE_AUTOSEND=0 marks nothing dirty, so `server_autosend` must be false for every reason');
  assert.strictEqual(off('session_input_in_flight'), false);

  // And the field itself, driven by that wired dep: with autosend off, an allowed reason's stored
  // refusal must not claim server ownership -- otherwise the phone parks on a row nothing drains.
  const { fn: offSend } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false }]]),
    _queueAutosendReasonAllowed: off,
    _remoteTerminalSubmissionBlocker: () => ({ ok: false, error: 'provider_not_ready', reason: 'provider_not_ready', retryable: true, message: 'The agent is still starting.' }),
  });
  const offVerdict = await offSend({ ctmAuth: {} }, 'sess-1', 'hello', { messageId: 'msg-autosend-off' });
  assert.strictEqual(offVerdict.submission_status, 'blocked');
  assert.strictEqual(offVerdict.server_autosend, false,
    'CTM_QUEUE_AUTOSEND=0: the phone must keep its own bounded re-mint, never park on an undrained row');

  const { fn: onSend } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false }]]),
    _queueAutosendReasonAllowed: on,
    _remoteTerminalSubmissionBlocker: () => ({ ok: false, error: 'provider_not_ready', reason: 'provider_not_ready', retryable: true, message: 'The agent is still starting.' }),
  });
  const onVerdict = await onSend({ ctmAuth: {} }, 'sess-1', 'hello', { messageId: 'msg-autosend-on' });
  assert.strictEqual(onVerdict.server_autosend, true, 'switch on + allowed reason -> the drain owns the row');
});

// ---------------------------------------------------------------------------
// A write refused by handleInput (e.g. an
// admission rejection surfaced as terminal_input_<reason>) must never be
// treated as delivered. Runs the REAL promptSubmissionContract module (not a
// stub) against a handleInput stub that returns a rejection, so this proves
// the wrapper _sendRemoteTerminalSubmission builds around handleInput's
// result actually observes the outcome end to end.
// ---------------------------------------------------------------------------
test('a write refused with terminal_input_<reason> stores a blocked status with that reason and never schedules the observer', async () => {
  const statuses = [];
  const scheduled = [];
  const session = { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false };
  const { fn: send } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', session]]),
    _remoteTerminalSubmissionBlocker: () => null,
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    promptSubmissionContract,
    handleInput: () => ({ durableInputPhase: 'refused', reason: 'terminal_input_pty_unavailable' }),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: (...args) => { scheduled.push(args); },
  });

  const result = await send({ ctmAuth: {} }, 'sess-1', 'prompt text', { messageId: 'msg-1' });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'terminal_input_refused');
  assert.strictEqual(result.reason, 'terminal_input_pty_unavailable');
  assert.deepEqual(scheduled, [], 'the observer must never be scheduled for a refused write -- there is nothing to observe');
  const blocked = statuses.find((s) => s.status === 'blocked');
  assert.ok(blocked, 'a refused write must store status blocked, not fall through to needs_attention');
  assert.strictEqual(blocked.details.reason, 'terminal_input_pty_unavailable');
  assert.strictEqual(blocked.details.retryable, true, 'pty_unavailable is retryable');
});

test('a write refused with terminal_input_read_only stores a blocked, non-retryable status', async () => {
  const statuses = [];
  const session = { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false };
  const { fn: send } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', session]]),
    _remoteTerminalSubmissionBlocker: () => null,
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    promptSubmissionContract,
    handleInput: () => ({ durableInputPhase: 'refused', reason: 'terminal_input_read_only' }),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
  });

  const result = await send({ ctmAuth: {} }, 'sess-1', 'prompt text', { messageId: 'msg-1' });
  assert.strictEqual(result.ok, false);
  const blocked = statuses.find((s) => s.status === 'blocked');
  assert.ok(blocked);
  assert.strictEqual(blocked.details.retryable, false, 'read_only must not be marked retryable');
});

// A refused ENTER write (after the TEXT write
// already succeeded) is NOT the same as a refused text write -- the text
// landed, so retrying would re-type the whole prompt ON TOP of it. This
// must land needs_attention (never retryable, never the observer), not
// blocked. The handleInput stub below succeeds on the paste (any payload
// containing the prompt text) and refuses only the bare '\r' Enter write.
test('a write refused only on the ENTER stage (text already landed) stores needs_attention, not blocked, and never schedules the observer', async () => {
  const statuses = [];
  const scheduled = [];
  const session = { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false };
  const { fn: send } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', session]]),
    _remoteTerminalSubmissionBlocker: () => null,
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    promptSubmissionContract,
    handleInput: (ws, msg) => (msg.data === '\r'
      ? { durableInputPhase: 'refused', reason: 'terminal_input_pty_unavailable' }
      : { durableInputPhase: 'accepted' }),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: (...args) => { scheduled.push(args); },
  });

  const result = await send({ ctmAuth: {} }, 'sess-1', 'prompt text', { messageId: 'msg-1' });

  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.error, 'enter_refused_after_text');
  assert.strictEqual(result.retryable, false);
  assert.match(result.message, /CTM could not press Enter/);
  assert.deepEqual(scheduled, [], 'the observer must never be scheduled when Enter was refused');
  assert.ok(statuses.some((s) => s.status === 'typed_to_pty'), 'the text write must still be recorded as landed');
  const needsAttention = statuses.find((s) => s.status === 'needs_attention');
  assert.ok(needsAttention, 'an enter-stage refusal must land needs_attention, not blocked');
  assert.strictEqual(needsAttention.details.reason, 'enter_refused_after_text');
  assert.strictEqual(needsAttention.details.retryable, false);
  assert.ok(!statuses.some((s) => s.status === 'blocked'), 'must never store blocked for an enter-stage refusal');
});

// ANY durableInputPhase 'refused' counts, not just
// ones already carrying the raw-admission `terminal_input_` marker -- the
// old `.startsWith('terminal_input_')` filter let session_resume_not_ready/
// pty-missing/resume_mouse_report/etc. fall through as if the write had
// succeeded. `reason` is normalized: any `terminal_input_` prefix stripped,
// hyphens to underscores, then re-prefixed by the caller.
test('any refused reason (not just a terminal_input_-prefixed one) is observed, normalized, and reprefixed', async () => {
  const statuses = [];
  const session = { id: 'sess-1', ptyProcess: {}, status: 'running', _remoteTerminalSubmissionInFlight: false };
  const { fn: send } = loadSendRemoteTerminalSubmission({
    sessions: new Map([['sess-1', session]]),
    _remoteTerminalSubmissionBlocker: () => null,
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    promptSubmissionContract,
    handleInput: () => ({ durableInputPhase: 'refused', reason: 'pty-missing' }),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
  });

  const result = await send({ ctmAuth: {} }, 'sess-1', 'prompt text', { messageId: 'msg-1' });
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.reason, 'terminal_input_pty_missing');
  assert.strictEqual(result.retryable, true);
  const blocked = statuses.find((s) => s.status === 'blocked');
  assert.ok(blocked, 'pty-missing (no terminal_input_ prefix) must still be observed as a refusal');
  assert.strictEqual(blocked.details.reason, 'terminal_input_pty_missing');
  assert.strictEqual(blocked.details.retryable, true);
});

// Live: a prompt the agent took up 0.2 s after Enter stayed "Still confirming..."
// for 90 s, because the observer awaited the durable transcript match (resolveSessionFiles on a
// saturated read pool) before it looked at the in-memory busy stamp. An idle submission whose
// session went busy after submit is confirmed without waiting for the transcript lookup.
test('an idle job confirms from the busy stamp without waiting on the durable transcript lookup', async () => {
  const statuses = [];
  const startedAt = Date.now() - 1000;
  let durableCalls = 0;
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: startedAt + 200 }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _remoteSubmissionDurablePromptMatch: () => { durableCalls += 1; return new Promise(() => {}); },
    _getHeadlessRows: async () => [],
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: () => {},
  });

  // The durable lookup never settles, so an observer that awaits it first never returns. Every
  // other await here is an already-resolved stub, so the fixed observer finishes within the
  // microtask queue — before the next setImmediate turn — with no wall-clock bound involved.
  const outcome = await Promise.race([
    observe(baseContext({ submittedWhileGenerating: false, startedAt }), 0).then(() => 'returned'),
    new Promise((resolve) => setImmediate(() => resolve('blocked-on-durable-lookup'))),
  ]);

  assert.equal(outcome, 'returned');
  assert.equal(durableCalls, 0, 'the transcript lookup must not gate busy-stamp evidence');
  assert.deepEqual(statuses.map((s) => [s.status, s.details.reason]),
    [['response_started', 'session_marked_busy_after_submit']]);
});

test('a mid-turn job never confirms from the busy stamp, even before the durable lookup', async () => {
  const statuses = [];
  const startedAt = Date.now() - 1000;
  let durableCalls = 0;
  const { fn: observe } = loadObserveRemoteSubmission({
    sessions: new Map([['sess-1', { id: 'sess-1', _lastBusyStatusAt: startedAt + 200 }]]),
    _readPromptSubmissionByMessageId: async () => ({ status: 'observing', message_type: 'web.submit_prompt' }),
    _remoteSubmissionDurablePromptMatch: async () => { durableCalls += 1; return { matched: false }; },
    _getHeadlessRows: async () => [],
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status, details) => {
      statuses.push({ status, details });
    },
    _scheduleRemoteSubmissionObservation: () => {},
  });

  await observe(baseContext({ submittedWhileGenerating: true, startedAt }), 0);

  assert.equal(durableCalls, 1);
  assert.ok(!statuses.some((s) => s.status === 'response_started'));
});
