'use strict';
// The durable-only follow-up for a `queued_by_agent` submission. A queued_by_agent row is an
// acknowledgement, not an end state — the transcript writes the identical text a few seconds later.
// These cover the writer/reporting contract, the nextFollowupDelayMs pacing table,
// and two meta contracts: horizon parity with the phone cap, and the ≤33-step /
// zero-timer load bound.
//
// The pure module (lib/remote-submission-queued-followup.js) has no I/O of its own, so the cases
// drive runQueuedFollowupStep with injected deps. The load-bound meta test drives the REAL
// server scheduler (server/parts/13-remote-terminal.js#_scheduleQueuedFollowup) inside a vm sandbox
// with a controllable clock, so the pacing/stop contract is exercised, not re-implemented.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource } = require('./helpers/source-slice');
const followup = require('../lib/remote-submission-queued-followup');

const ROOT = path.join(__dirname, '..');
// Resolve the logical entry through its own path, not a layout literal (layout-literal-lint):
// readLogicalSource() normalizes an absolute entry against the repository root.
const server = require('./helpers/source-slice').readLogicalSource(path.resolve(__dirname, '..', 'server.js'));

const T0 = 1_700_000_000_000;
const PREVIEW_CUT = 'The upload stalls on larger files. [Image #1: "/tmp/ctm-images/scr';

function queuedRow(overrides = {}) {
  return Object.assign({
    message_id: 'remote-v2:abc',
    session_id: 'sess-1',
    status: 'queued_by_agent',
    attempts: 0,
    created_at: T0,
    accepted_at: T0,
    text_preview: PREVIEW_CUT,
    result: { source: 'remote-api' },
  }, overrides);
}

function makeDeps(overrides = {}) {
  const calls = { store: [], diagnostics: [], match: [], readFullText: [] };
  const deps = Object.assign({
    readRow: async () => queuedRow(),
    readFullText: async (messageId) => { calls.readFullText.push(messageId); return null; },
    match: async (sessionId, text, options) => { calls.match.push({ sessionId, text, options }); return { matched: false }; },
    store: async (...args) => { calls.store.push(args); return { message_id: args[1], status: args[2] }; },
    recordDiagnostic: (...args) => calls.diagnostics.push(args),
    now: () => T0,
  }, overrides);
  return { deps, calls };
}

test('a queued row is promoted on the step after the transcript gains the full text', async () => {
  const FULL = `${PREVIEW_CUT}atch-01.png"]`;
  let seen = false;
  const { deps, calls } = makeDeps({
    readFullText: async (messageId) => { calls.readFullText.push(messageId); return FULL; },
    match: async (sessionId, text, options) => {
      calls.match.push({ sessionId, text, options });
      return seen ? { matched: true, evidenceSource: 'message-index' } : { matched: false };
    },
    now: () => (seen ? T0 + 15000 : T0 + 5000),
  });
  const target = { sessionId: 'sess-1', messageId: 'remote-v2:abc' };

  const first = await followup.runQueuedFollowupStep(target, deps); // t+5s: the user line is not written yet
  assert.equal(first, 'not_yet');
  assert.equal(calls.store.length, 0);

  seen = true; // the transcript wrote the line at ~t+14s, so the t+15s step matches
  const second = await followup.runQueuedFollowupStep(target, deps);
  assert.equal(second, 'promoted');
  assert.equal(calls.store.length, 1, 'exactly one status write');
  const [sessionId, messageId, status, details] = calls.store[0];
  assert.equal(sessionId, 'sess-1');
  assert.equal(messageId, 'remote-v2:abc');
  assert.equal(status, 'durable_user_message_seen');
  assert.equal(details.reason, 'queued_prompt_transcript_match');
  assert.equal(details.message, 'The agent transcript now contains this prompt.');
  assert.equal(details.evidenceSource, 'message-index');
  assert.equal(details.source, 'remote-api');
  // The FULL text is matched (never the 240-char preview), with created_at + 120 s tolerance.
  assert.equal(calls.match.at(-1).text, FULL);
  assert.deepEqual(calls.match.at(-1).options, { minTimestampMs: T0, timestampToleranceMs: 120000 });
});

test('the 240-char preview is only a fallback when the full-text row is missing', async () => {
  const { deps, calls } = makeDeps();
  await followup.runQueuedFollowupStep({ sessionId: 'sess-1', messageId: 'm' }, deps);
  assert.equal(calls.match.length, 1);
  assert.equal(calls.match[0].text, PREVIEW_CUT);
});

test('no match by the horizon expires the row with one diagnostic and no write', async () => {
  const { deps, calls } = makeDeps({ now: () => T0 + followup.QUEUED_FOLLOWUP_HORIZON_MS + 1 });
  const outcome = await followup.runQueuedFollowupStep({ sessionId: 'sess-1', messageId: 'm2' }, deps);
  assert.equal(outcome, 'expired');
  assert.equal(calls.store.length, 0, 'expiry writes nothing');
  assert.equal(calls.match.length, 0, 'no transcript read once past the horizon');
  assert.equal(calls.diagnostics.length, 1, 'exactly one expired diagnostic');
  assert.deepEqual(calls.diagnostics[0].slice(0, 2), ['sess-1', 'remote-submission-queued-followup-expired']);
  assert.equal(calls.diagnostics[0][2].messageId, 'm2');
  // Past the horizon the scheduler stops: no further delay is offered.
  assert.equal(followup.nextFollowupDelayMs(0, T0, T0 + followup.QUEUED_FOLLOWUP_HORIZON_MS + 1), null);
});

test('a row in another status is row_moved, writes nothing, and never types into the terminal', async () => {
  let handleInputCalls = 0;
  const { deps, calls } = makeDeps({
    readRow: async () => queuedRow({ status: 'durable_user_message_seen' }),
    // The follow-up must never reach the terminal input path; a throwing stub proves it is not called.
    handleInput: () => { handleInputCalls += 1; throw new Error('the follow-up must never type into the terminal'); },
  });
  const outcome = await followup.runQueuedFollowupStep({ sessionId: 'sess-1', messageId: 'm3' }, deps);
  assert.equal(outcome, 'row_moved');
  assert.equal(calls.store.length, 0);
  assert.equal(handleInputCalls, 0);
});

test('a missing row is session_gone (no write, no diagnostic)', async () => {
  const { deps, calls } = makeDeps({ readRow: async () => null });
  assert.equal(await followup.runQueuedFollowupStep({ sessionId: 'sess-1', messageId: 'gone' }, deps), 'session_gone');
  assert.equal(calls.store.length, 0);
  assert.equal(calls.diagnostics.length, 0);
});

// The full-text read and the transcript match are awaited, so the row can move
// between the first read and the write, and deps.store is last-writer-wins. The step re-reads the row
// immediately before writing and refuses to clobber a row that is no longer promotable.
test('a row that moves during the match is not clobbered (re-read before the write)', async () => {
  const reads = [];
  const { deps, calls } = makeDeps({
    readRow: async (messageId) => {
      reads.push(messageId);
      // 1st read: promotable. 2nd read (after match): the row settled as needs_attention underneath us.
      return reads.length === 1 ? queuedRow() : queuedRow({ status: 'needs_attention' });
    },
    readFullText: async () => 'the full text',
    match: async () => ({ matched: true, evidenceSource: 'message-index' }),
  });
  const outcome = await followup.runQueuedFollowupStep({ sessionId: 'sess-1', messageId: 'm-race' }, deps);
  assert.equal(outcome, 'row_moved');
  assert.equal(calls.store.length, 0, 'a moved row is never rewritten');
  assert.equal(reads.length, 2, 'the row is read again right before the write');
});

test('a row that disappears during the match is not written either', async () => {
  let reads = 0;
  const { deps, calls } = makeDeps({
    readRow: async () => { reads += 1; return reads === 1 ? queuedRow() : null; },
    readFullText: async () => 'the full text',
    match: async () => ({ matched: true }),
  });
  assert.equal(await followup.runQueuedFollowupStep({ sessionId: 'sess-1', messageId: 'm-gone' }, deps), 'row_moved');
  assert.equal(calls.store.length, 0);
});

test('nextFollowupDelayMs: [5,10,20,30]s, then 60s steady, null past the horizon', () => {
  assert.deepEqual([...followup.QUEUED_FOLLOWUP_DELAYS_MS], [5000, 10000, 20000, 30000]);
  assert.equal(followup.QUEUED_FOLLOWUP_STEADY_MS, 60000);
  assert.equal(followup.QUEUED_FOLLOWUP_HORIZON_MS, 30 * 60 * 1000);
  assert.deepEqual([...followup.QUEUED_PROMOTABLE_STATUSES], ['queued_by_agent']);
  assert.equal(followup.nextFollowupDelayMs(0, T0, T0), 5000);
  assert.equal(followup.nextFollowupDelayMs(3, T0, T0), 30000);
  assert.equal(followup.nextFollowupDelayMs(4, T0, T0), 60000);
  assert.equal(followup.nextFollowupDelayMs(32, T0, T0 + 1745000), 60000);
  assert.equal(followup.nextFollowupDelayMs(0, T0, T0 + followup.QUEUED_FOLLOWUP_HORIZON_MS), 5000);
  assert.equal(followup.nextFollowupDelayMs(0, T0, T0 + followup.QUEUED_FOLLOWUP_HORIZON_MS + 1), null);
});

test('meta: the server horizon equals the phone REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS cap', () => {
  const appSource = fs.readFileSync(path.join(ROOT, 'public/m/app.js'), 'utf8');
  assert.match(appSource, /REMOTE_SUBMISSION_PROMPT_ECHO_MAX_AGE_MS\s*=\s*30 \* 60 \* 1000\s*;/,
    'the phone cap literal must not change shape without this test');
  assert.equal(followup.QUEUED_FOLLOWUP_HORIZON_MS, 30 * 60 * 1000,
    'the server horizon and the phone cap must be the same bound');
});

// --- The status writer is the ONE place a queued_by_agent row starts the follow-up ---------------
//
// The call site lives in _storeRemoteSubmissionStatus, not in
// _observeRemoteSubmission (whose content is frozen and must not grow). The contract is therefore
// "every writer of queued_by_agent starts exactly one follow-up, and no other status starts any".

function buildWriterSandbox({ calls }) {
  // readLogicalSource reconstructs the pre-split server.js, where the split parts' `S.`/`wsOutbound.`
  // prefixes are stripped back to bare module-scope names — so the sandbox provides those names.
  const writer = async (sessionId, messageId, status) => ({ session_id: sessionId, message_id: messageId, status });
  const ctx = {
    console,
    _remoteSubmissionStatusWriter: undefined,
    createRemoteSubmissionStatusWriter: () => writer,
    dbModule: { getDb: () => ({}), getDbPath: () => '' },
    _instanceIdentityAccess: { getCachedInstanceId: () => 'iid' },
    sessions: { get: () => null },
    remoteRelayStore: { updateRemoteSubmission: () => {} },
    _remoteSubmissionPublic: () => ({}),
    _remoteCommandRuntime: {
      remoteSubmissionIdentity: () => ({}),
      broadcastSubmissionStatus: () => {},
      broadcastLegacyLoopbackStatus: () => {},
    },
    _isWebPromptSubmission: () => false,
    promptSubmissionSubmitters: new Map(),
    submissionAck: { redactSubmissionPreview: payload => payload },
    _promptSubmissionStatusPayload: () => ({}),
    _broadcastPromptSubmissionStatus: () => {},
    promptSubmissionCounters: {},
    promptSubmissionContract: { runtimeResultForSubmissionStatus: () => null },
    _recordRuntimeInputResultForSession: () => {},
    recordSessionDiagnostic: () => {},
    _wsSend: () => {},
    wss: { clients: new Set() },
    broadcastToAll: () => {},
    errorSink: {},
    rootDeliveryRuntime: { isRootDeliveryJobLifetimeCurrent: () => true },
    REMOTE_SUBMISSION_FINAL_STATUSES: new Set(['queued_by_agent', 'durable_user_message_seen']),
    rootPromptFlow: { releaseReadOnlyLifetime: () => {} },
    // A thenable that THROWS if it is awaited: scheduling is fire-and-forget, so the status write must
    // never wait on the follow-up (and a `return await` of the wrong shape fails loudly here).
    _scheduleQueuedFollowup: (target) => {
      calls.push(target);
      return { then() { throw new Error('the status writer must not await the follow-up'); } };
    },
  };
  vm.createContext(ctx);
  const source = extractFunctionSource(server, '_storeRemoteSubmissionStatus', { kind: 'function' }).text;
  return vm.runInContext(`${source}\n_storeRemoteSubmissionStatus;`, ctx);
}

test('the status writer schedules exactly one follow-up for queued_by_agent and none for any other status', async () => {
  const scheduled = [];
  const store = buildWriterSandbox({ calls: scheduled });
  const stored = await store('sess-1', 'remote-v2:abc', 'queued_by_agent', { reason: 'agent_queue_echo' });
  assert.equal(stored.status, 'queued_by_agent');
  assert.equal(scheduled.length, 1, 'exactly one follow-up per queued_by_agent write');
  assert.equal(scheduled[0].sessionId, 'sess-1');
  assert.equal(scheduled[0].messageId, 'remote-v2:abc');
  for (const status of ['durable_user_message_seen', 'response_started', 'accepted_by_terminal', 'needs_attention', 'failed']) {
    await store('sess-1', 'remote-v2:abc', status, {});
  }
  assert.equal(scheduled.length, 1, 'only queued_by_agent starts a follow-up');
});

// --- controllable clock + real-scheduler sandbox (the load meta test) ----------------------------

function makeFakeClock(startMs) {
  let nowMs = startMs;
  let seq = 0;
  let firedCount = 0;
  const pending = new Map();
  return {
    now: () => nowMs,
    setTimeout: (fn, delay) => { const id = ++seq; pending.set(id, { at: nowMs + Math.max(0, Number(delay) || 0), fn, id }); return id; },
    clearTimeout: (id) => { pending.delete(id); },
    pendingCount: () => pending.size,
    firedCount: () => firedCount,
    async advanceTo(targetMs) {
      await flushMicrotasks();
      for (;;) {
        const next = [...pending.values()].filter((timer) => timer.at <= targetMs)
          .sort((a, b) => a.at - b.at || a.id - b.id)[0];
        if (!next) break;
        nowMs = Math.max(nowMs, next.at);
        pending.delete(next.id);
        firedCount += 1;
        next.fn();
        await flushMicrotasks();
      }
      if (targetMs > nowMs) nowMs = targetMs;
      await flushMicrotasks();
    },
  };
}

async function flushMicrotasks() {
  for (let i = 0; i < 12; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

function buildSchedulerSandbox({ clock, rows, stepCounts }) {
  const diagnostics = [];
  // readLogicalSource reconstructs the pre-split server.js, where the split parts' `S.`/`wsOutbound.`
  // prefixes are stripped back to bare module-scope names — so the sandbox provides those names.
  const ctx = {
    console,
    Date: { now: () => clock.now() },
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    queuedFollowup: followup,
    remoteSubmissionObservers: new Map(),
    dbModule: { getDb: () => ({}) },
    remoteRelayStore: { getSubmissionText: () => '' },
    recordSessionDiagnostic: (...args) => diagnostics.push(args),
    _readPromptSubmissionByMessageId: (messageId) => rows.get(messageId) || null,
    _remoteSubmissionDurablePromptMatch: async () => ({ matched: false }),
    _storeRemoteSubmissionStatus: async (...args) => ({ message_id: args[1], status: args[2] }),
    stepCounts,
  };
  vm.createContext(ctx);
  const depsSource = extractFunctionSource(server, '_queuedFollowupDeps', { kind: 'function' }).text;
  const stepSource = extractFunctionSource(server, '_runQueuedFollowupStep', { kind: 'function' }).text;
  const scheduleSource = extractFunctionSource(server, '_scheduleQueuedFollowup', { kind: 'function' }).text;
  const schedule = vm.runInContext(`
${depsSource}
${stepSource}
const __realRunStep = _runQueuedFollowupStep;
_runQueuedFollowupStep = function (target, overrides) {
  stepCounts.set(target.messageId, (stepCounts.get(target.messageId) || 0) + 1);
  return __realRunStep(target, overrides);
};
${scheduleSource}
_scheduleQueuedFollowup;
`, ctx);
  return { schedule, diagnostics };
}

test('meta: 50 queued rows each take ≤33 steps and leave zero timers after the horizon', async () => {
  const clock = makeFakeClock(T0);
  const rows = new Map();
  const stepCounts = new Map();
  const ROW_COUNT = 50;
  for (let i = 0; i < ROW_COUNT; i += 1) {
    const id = `remote-v2:${String(i).padStart(4, '0')}`;
    rows.set(id, queuedRow({ message_id: id }));
    stepCounts.set(id, 0);
  }
  const { schedule } = buildSchedulerSandbox({ clock, rows, stepCounts });

  for (const id of rows.keys()) schedule({ sessionId: 'sess-1', messageId: id }, 0);
  await flushMicrotasks();
  assert.equal(clock.pendingCount(), ROW_COUNT, 'every queued row has exactly one pending timer');

  await clock.advanceTo(T0 + followup.QUEUED_FOLLOWUP_HORIZON_MS + followup.QUEUED_FOLLOWUP_STEADY_MS);

  assert.equal(clock.pendingCount(), 0, 'no timer may outlive the horizon');
  assert.equal(clock.firedCount(), [...stepCounts.values()].reduce((a, b) => a + b, 0));
  for (const [id, steps] of stepCounts) {
    assert.ok(steps >= 1, `${id} must be observed at least once`);
    assert.ok(steps <= 33, `${id} took ${steps} steps (> 33)`);
  }
});

// Giving up between attempts is observable. The schedule path (delay == null) records
// the same single diagnostic the step path records, and the two never both fire for one give-up.

test('scheduling a row that is already past the horizon records exactly one expired diagnostic', async () => {
  const clock = makeFakeClock(T0);
  const id = 'remote-v2:late';
  const rows = new Map([[id, queuedRow({ message_id: id, accepted_at: T0 - followup.QUEUED_FOLLOWUP_HORIZON_MS - 1 })]]);
  const { schedule, diagnostics } = buildSchedulerSandbox({ clock, rows, stepCounts: new Map() });

  await schedule({ sessionId: 'sess-1', messageId: id }, 0);
  await flushMicrotasks();

  const expired = diagnostics.filter(args => args[1] === 'remote-submission-queued-followup-expired');
  assert.equal(expired.length, 1, 'a give-up between attempts must be observable, exactly once');
  assert.equal(expired[0][0], 'sess-1');
  assert.equal(expired[0][2].messageId, id);
  assert.equal(expired[0][2].source, 'schedule');
  assert.equal(clock.pendingCount(), 0, 'a giving-up schedule leaves no timer behind');
});

test('an in-horizon row yields exactly one expired diagnostic across the whole timer chain', async () => {
  const clock = makeFakeClock(T0);
  const id = 'remote-v2:chain';
  const rows = new Map([[id, queuedRow({ message_id: id })]]);
  const { schedule, diagnostics } = buildSchedulerSandbox({ clock, rows, stepCounts: new Map() });

  await schedule({ sessionId: 'sess-1', messageId: id }, 0);
  await flushMicrotasks();
  assert.equal(clock.pendingCount(), 1, 'the first rung is pending');
  assert.equal(diagnostics.length, 0, 'nothing is reported while the follow-up is still trying');

  await clock.advanceTo(T0 + followup.QUEUED_FOLLOWUP_HORIZON_MS + followup.QUEUED_FOLLOWUP_STEADY_MS);

  assert.equal(clock.pendingCount(), 0, 'no timer outlives the horizon');
  const expired = diagnostics.filter(args => args[1] === 'remote-submission-queued-followup-expired');
  assert.equal(expired.length, 1, 'the step path and the schedule path must not both emit for one give-up');
});
