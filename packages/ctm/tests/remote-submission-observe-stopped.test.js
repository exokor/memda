'use strict';

// Every place the remote-submission observer stops WITHOUT writing a
// status, and every place a status write is refused by its delivery lifetime, records exactly one
// `remote-submission-observe-stopped` naming the exit (with `lifetime` when a delivery lifetime is in
// play). The diagnostic is instrument-only: same returns, same statuses, same timing. It fires even
// where the pre-existing `observe-skip` note is fenced off (a retired root-delivery lifetime), which
// is exactly the silence a lifetime-scoped observer leaves when it stops with nothing recorded.
//
// 'not_current'  02-functions.js _observeRemoteSubmission entry
// 'not_current' / 'row_missing' / 'final_status'  the row-read gate (with `status` on final)
// 'row_identity'  the lifetime-scoped row identity mismatch
// 'private_without_lifetime'  a canonical remote-v2 id with no lifetime
//     ('not_current' also covers every later bare `!isCurrent()` exit in the fn)
// 'schedule_not_current'  server/parts/13-remote-terminal.js scheduler (with `lifetime`)
// 'write_lifetime_refused'  lib/remote-submission-status.js (with `status` + `lifetime`)
//
// Two deliberate SILENCES, both because a record written from the wrong identity would land in the
// wrong database:
//   * the observer/scheduler stay silent when `explain().committed === false` (the DB/instance itself
//     moved). An absent `explain()` is not that case: the exit is still named, with `lifetime` omitted;
//   * the writer stays silent on `committed === false` OR an unavailable `explain()`, and its own
//     `!isCurrent()` refusal is reverted outright -- that
//     silence is pinned by tests/submission-blocker-truth.01.test.js:340/460.
// The return made right after the `session_exited_during_observation` 'failed' write is an OUTCOME,
// not a stop, and records nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const remoteSubmissionObserver = require('../lib/remote-submission-observer');
const submissionAck = require('../lib/submission-ack');
const promptSubmissionContract = require('../lib/prompt-submission-contract');
const remoteTerminalTarget = require('../lib/remote-terminal-target');
const remoteCommandStore = require('../lib/remote-command-store');
const rootPromptIntent = require('../lib/root-prompt-intent');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');
const { normalizeSubmissionSource } = require('../lib/prompt-submission-contract');

const ROOT = path.join(__dirname, '..');
const SERVER = readLogicalSource(path.join(ROOT, 'server.js'))
  + '\n' + readLogicalSource(path.join(ROOT, 'lib', 'api', 'remote-sessions.js'));

const FINAL_STATUSES = new Set([
  'blocked', 'failed', 'needs_attention', 'accepted_by_terminal',
  'durable_user_message_seen', 'response_started', 'queued_by_agent',
]);

// A lifetime whose DB/instance identity is still the writer's own: its refusals are attributable.
const committedLifetime = (overrides = {}) => Object.assign({
  isCurrent: () => false,
  explain: () => ({
    retired: true, committed: true, targetSession: false, targetProcess: false,
    targetGeneration: false, retiredJob: false, retiredTarget: false,
  }),
}, overrides);

// ---------------------------------------------------------------------------
// Observer harness: the REAL _observeRemoteSubmission body, extracted from the
// logical source, over fake deps. Mirrors tests/remote-submission-observe-ladder.test.js.
// The stopped recorder is a closure inside the function's own `skip` lambda, so
// extracting the one function brings it along -- no extra shard binding to inject.
// ---------------------------------------------------------------------------
function loadObserver(overrides = {}) {
  const { text: fnSource } = extractFunctionSource(SERVER, '_observeRemoteSubmission', { kind: 'function' });
  const diagnostics = [];
  const ctx = Object.assign({
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    console, setTimeout, Promise, Date, Array, Number, String, JSON, Object, Math,
    remoteSubmissionObserver, submissionAck, remoteTerminalTarget, promptSubmissionContract,
    _instanceIdentityAccess: { getCachedInstanceId: () => 'inst' },
    dbModule: { getDb: () => null },
    REMOTE_SUBMISSION_FINAL_STATUSES: FINAL_STATUSES,
    REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS: 1000,
    _isWebPromptSubmission: row => String(row?.message_type || '') === 'web.submit_prompt',
    _isLiveTerminalSession: () => true,
    sessions: new Map(),
    handleInput: () => {},
    _snapshotOutputMarker: () => 'marker-unchanged',
    _getHeadlessRows: async () => [],
    _remoteSubmissionDurablePromptMatch: async () => ({ matched: false }),
    _readPromptSubmissionByMessageId: async () => null,
    _storeRemoteSubmissionStatus: async () => {},
    _scheduleRemoteSubmissionObservation: () => {},
    recordSessionDiagnostic: (sessionId, type, details) => { diagnostics.push({ sessionId, type, details }); },
  }, overrides);
  ctx._deps = ctx; // the moved body reads its server.js deps as `_deps.<name>`
  ctx.S = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${fnSource}\nthis._fn = _observeRemoteSubmission;`, ctx);
  return { fn: ctx._fn, diagnostics, ctx };
}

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

const stoppedEvents = diagnostics => diagnostics.filter(d => d.type === 'remote-submission-observe-stopped');
const stoppedExits = diagnostics => stoppedEvents(diagnostics).map(d => d.details.exit);
const skipEvents = diagnostics => diagnostics.filter(d => d.type === 'remote-submission-observe-skip');

test('a lifetime-scoped observation that is no longer current records exactly one observe-stopped exit not_current, with lifetime', async () => {
  // The stale case: a root-delivery job (rootJobLifetime present) whose observation went stale. The
  // pre-existing skip note is fenced for a retired lifetime, so on base this exit was silent.
  const lifetime = committedLifetime();
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => false,
  });
  await fn(baseContext({ rootJobLifetime: lifetime }), 0);

  assert.deepEqual(stoppedExits(diagnostics), ['not_current'], 'exactly one stopped exit, named not_current');
  assert.deepEqual(skipEvents(diagnostics), [], 'the skip note is fenced for a retired lifetime -- the stopped note is the only record');
  assert.deepEqual(stoppedEvents(diagnostics)[0].details.lifetime, lifetime.explain(),
    'a lifetime-scoped stop carries the failing-part breakdown');
});

test('a lifetime whose DB/instance identity ITSELF moved stays silent -- the record would land in the wrong database', async () => {
  const lifetime = committedLifetime({
    explain: () => ({
      retired: true, committed: false, targetSession: true, targetProcess: true,
      targetGeneration: true, retiredJob: true, retiredTarget: false,
    }),
  });
  const { fn, diagnostics } = loadObserver({ _remoteSubmissionObservationCurrent: () => false });
  await fn(baseContext({ rootJobLifetime: lifetime }), 0);

  assert.deepEqual(diagnostics, [], 'neither an observe-skip nor an observe-stopped record is written');
});

test('a lifetime with no explain() records the exit but omits `lifetime` (nothing can be attributed)', async () => {
  const { fn, diagnostics } = loadObserver({ _remoteSubmissionObservationCurrent: () => false });
  await fn(baseContext({ rootJobLifetime: { isCurrent: () => false, databaseHandle: {}, instanceId: 'inst' } }), 0);

  assert.deepEqual(stoppedExits(diagnostics), ['not_current']);
  assert.equal('lifetime' in stoppedEvents(diagnostics)[0].details, false, 'an unattributable lifetime is omitted, not guessed');
});

test('a missing row records exit row_missing', async () => {
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => true,
    _readPromptSubmissionByMessageId: async () => null,
  });
  await fn(baseContext(), 0);
  assert.deepEqual(stoppedExits(diagnostics), ['row_missing']);
});

test('a row already at a final status records exit final_status and the status', async () => {
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => true,
    _readPromptSubmissionByMessageId: async () => ({
      status: 'needs_attention', message_type: 'web.submit_prompt', message_id: 'msg-1', session_id: 'sess-1',
    }),
  });
  await fn(baseContext(), 4);
  assert.deepEqual(stoppedExits(diagnostics), ['final_status']);
  assert.equal(stoppedEvents(diagnostics)[0].details.status, 'needs_attention');
});

test('a lifetime-scoped row whose identity does not match records exit row_identity', async () => {
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => true,
    _readPromptSubmissionByMessageId: async () => ({
      status: 'observing', message_type: 'session.send_message', message_id: 'msg-1', session_id: 'sess-1',
    }),
  });
  await fn(baseContext({ rootJobLifetime: committedLifetime({ isCurrent: () => true }) }), 0);
  assert.deepEqual(stoppedExits(diagnostics), ['row_identity']);
});

test('a canonical remote-v2 id with no lifetime records exit private_without_lifetime', async () => {
  const privateId = `remote-v2:${'a'.repeat(64)}`;
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => true,
    _readPromptSubmissionByMessageId: async () => ({
      status: 'observing', message_type: 'web.submit_prompt', message_id: privateId, session_id: 'sess-1',
    }),
  });
  await fn(baseContext({ messageId: privateId }), 0);
  assert.deepEqual(stoppedExits(diagnostics), ['private_without_lifetime']);
});

test('(other bare !isCurrent() exits): an observation lost after the durable match records exit not_current', async () => {
  // entry(1) and the row-read gate(2) are current; the post-await re-check(3) is not.
  let checks = 0;
  const session = { id: 'sess-1', _lastBusyStatusAt: 0 };
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => { checks += 1; return checks <= 2; },
    sessions: new Map([['sess-1', session]]),
    _readPromptSubmissionByMessageId: async () => ({
      status: 'observing', message_type: 'web.submit_prompt', message_id: 'msg-1', session_id: 'sess-1',
    }),
    _remoteSubmissionDurablePromptMatch: async () => ({ matched: false }),
  });
  await fn(baseContext({ startedAt: Date.now() - 5000 }), 0);
  assert.deepEqual(stoppedExits(diagnostics), ['not_current']);
});

test('the return after the session_exited failure is an outcome, not a stop: it records nothing', async () => {
  // entry(1) + row-read gate(2) current, so the row is accepted; the post-'failed' re-check(3) is not.
  let checks = 0;
  const stored = [];
  const { fn, diagnostics } = loadObserver({
    _remoteSubmissionObservationCurrent: () => { checks += 1; return checks <= 2; },
    _isLiveTerminalSession: () => false,
    _readPromptSubmissionByMessageId: async () => ({
      status: 'observing', message_type: 'web.submit_prompt', message_id: 'msg-1', session_id: 'sess-1',
    }),
    _storeRemoteSubmissionStatus: async (sessionId, messageId, status) => { stored.push(status); },
  });
  await fn(baseContext(), 1);

  assert.deepEqual(stored, ['failed'], 'the session_exited failure status is still written');
  assert.deepEqual(diagnostics, [], 'an outcome return is not a stop -- no observe-skip, no observe-stopped');
});

// ---------------------------------------------------------------------------
// Scheduler harness: the REAL _scheduleRemoteSubmissionObservation body.
// ---------------------------------------------------------------------------
function loadScheduler(overrides = {}) {
  const { text: currentSource } = extractFunctionSource(SERVER, '_remoteSubmissionObservationCurrent', { kind: 'function' });
  const { text: schedulerSource } = extractFunctionSource(SERVER, '_scheduleRemoteSubmissionObservation', { kind: 'function' });
  const diagnostics = [];
  const timers = [];
  const ctx = Object.assign({
    console, Promise, Date, Array, Number, String, JSON, Object, Math,
    rootDeliveryRuntime: { isRootDeliveryJobLifetimeCurrent: () => true },
    _instanceIdentityAccess: { getCachedInstanceId: () => 'inst' },
    dbModule: { getDb: () => ({}) },
    sessions: new Map(),
    remoteSubmissionObservers: new Map(),
    REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    setTimeout: cb => { timers.push(cb); return { unref() {} }; },
    clearTimeout: () => {},
    recordSessionDiagnostic: (sessionId, type, details) => { diagnostics.push({ sessionId, type, details }); },
    remoteSessionsApi: { _observeRemoteSubmission: async () => {} },
    _storeRemoteSubmissionStatus: async () => {},
  }, overrides);
  ctx._deps = ctx; // the moved body reads its shard bindings as bare identifiers
  ctx.S = ctx;
  vm.createContext(ctx);
  vm.runInContext(`${currentSource}\n${schedulerSource}\nthis.schedule = _scheduleRemoteSubmissionObservation;`, ctx);
  return { schedule: ctx.schedule, diagnostics, timers, ctx };
}

test('the scheduler not-current early return records exit schedule_not_current with lifetime', () => {
  const lifetime = committedLifetime();
  const { schedule, diagnostics, timers } = loadScheduler();
  schedule({ sessionId: 'sess-1', messageId: 'legacy-phone-id', rootJobLifetime: lifetime }, 0);

  assert.equal(timers.length, 0, 'a not-current observation never schedules a timer');
  assert.deepEqual(stoppedExits(diagnostics), ['schedule_not_current']);
  assert.deepEqual(stoppedEvents(diagnostics)[0].details.lifetime, lifetime.explain());
});

test('a scheduler lifetime whose identity moved stays silent', () => {
  const lifetime = committedLifetime({
    explain: () => ({
      retired: true, committed: false, targetSession: false, targetProcess: false,
      targetGeneration: false, retiredJob: true, retiredTarget: false,
    }),
  });
  const { schedule, diagnostics, timers } = loadScheduler();
  schedule({ sessionId: 'sess-1', messageId: 'legacy-phone-id', rootJobLifetime: lifetime }, 0);

  assert.equal(timers.length, 0);
  assert.deepEqual(diagnostics, [], 'a moved identity records neither observe-skip nor observe-stopped');
});

test('the scheduler timer re-check records exit schedule_not_current when the observation went stale', () => {
  let current = true;
  const dbHandle = {};
  const session = { id: 'sess-1' };
  const lifetime = {
    databaseHandle: dbHandle, instanceId: 'inst', session,
    isCurrent: () => current,
    // The DB/instance never moved here -- only the observation went stale.
    explain: () => ({
      retired: false, committed: true, targetSession: true, targetProcess: true,
      targetGeneration: true, retiredJob: false, retiredTarget: false,
    }),
  };
  const { schedule, diagnostics, timers } = loadScheduler({
    rootDeliveryRuntime: { isRootDeliveryJobLifetimeCurrent: () => current },
    dbModule: { getDb: () => dbHandle },
    sessions: new Map([['sess-1', session]]),
  });
  schedule({ sessionId: 'sess-1', messageId: 'legacy-phone-id', rootJobLifetime: lifetime }, 0);
  assert.equal(timers.length, 1, 'a current observation schedules exactly one timer');
  assert.deepEqual(stoppedExits(diagnostics), [], 'a current schedule records no stopped exit');

  current = false;
  timers[0]();
  assert.deepEqual(stoppedExits(diagnostics), ['schedule_not_current']);
});

// ---------------------------------------------------------------------------
// Writer: lib/remote-submission-status.js
// ---------------------------------------------------------------------------
function loadWriter(overrides = {}) {
  const diagnostics = [];
  const writer = createRemoteSubmissionStatusWriter(Object.assign({
    getDb: () => ({}), getDbPath: () => '/fixture/task-manager.db', getInstanceId: () => 'inst',
    getSession: () => ({ id: 'sess-1' }),
    updateRemoteSubmission: async () => ({}),
    publicSubmission: row => row,
    remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: async () => {},
    broadcastLegacyLoopbackStatus: async () => {},
    isWebPromptSubmission: () => false,
    submitterMap: new Map(),
    redact: payload => payload,
    buildPromptStatus: () => ({ status: 'accepted' }),
    broadcastPromptStatus: () => ({ status: 'accepted' }),
    counters: { increment: () => {} },
    runtimeResultForStatus: () => null,
    recordRuntimeInputResult: () => {},
    recordSessionDiagnostic: (sessionId, type, details) => { diagnostics.push({ sessionId, type, details }); },
    send: () => {},
    clients: () => [],
    broadcastAll: () => {},
    errorSink: { report: () => {} },
    isRootDeliveryJobLifetimeCurrent: () => true,
  }, overrides));
  return { writer, diagnostics };
}

test('a write refused by its lifetime records exit write_lifetime_refused with status and lifetime', async () => {
  const { writer, diagnostics } = loadWriter({ isRootDeliveryJobLifetimeCurrent: () => false });
  const lifetime = committedLifetime({
    explain: () => ({
      retired: false, committed: true, targetSession: false, targetProcess: false,
      targetGeneration: false, retiredJob: false, retiredTarget: false,
    }),
  });
  const row = await writer('sess-1', 'msg-lifetime', 'received', {}, lifetime);

  assert.equal(row, null, 'the refused write stores nothing');
  assert.deepEqual(stoppedExits(diagnostics), ['write_lifetime_refused']);
  const stopped = stoppedEvents(diagnostics)[0].details;
  assert.equal(stopped.status, 'received');
  assert.ok(stopped.lifetime, 'a lifetime-refused write carries the breakdown');
  assert.ok(Object.values(stopped.lifetime).some(value => value === false), 'the first failing part is false');
});

test('a refusal whose lifetime identity ITSELF moved records nothing', async () => {
  const { writer, diagnostics } = loadWriter({ isRootDeliveryJobLifetimeCurrent: () => false });
  const lifetime = committedLifetime({
    explain: () => ({
      retired: true, committed: false, targetSession: true, targetProcess: true,
      targetGeneration: true, retiredJob: false, retiredTarget: false,
    }),
  });
  const row = await writer('sess-1', 'msg-lifetime', 'received', {}, lifetime);

  assert.equal(row, null);
  assert.deepEqual(diagnostics, [], 'committed:false is silent -- the record would land in the wrong database');
});

test('a refusal whose lifetime exposes no explain() records nothing', async () => {
  const { writer, diagnostics } = loadWriter({ isRootDeliveryJobLifetimeCurrent: () => false });
  const row = await writer('sess-1', 'msg-lifetime', 'received', {}, { databaseHandle: {}, instanceId: 'inst' });

  assert.equal(row, null);
  assert.deepEqual(diagnostics, [], 'an unattributable refusal is silent');
});

test('an explicit null/false/zero lifetime still refuses silently, exactly as before', async () => {
  for (const value of [null, false, 0]) {
    const { writer, diagnostics } = loadWriter({ isRootDeliveryJobLifetimeCurrent: () => false });
    assert.equal(await writer('sess-1', 'msg-lifetime', 'received', {}, value), null);
    assert.deepEqual(diagnostics, [], `lifetime ${String(value)} refuses silently`);
  }
});

test('(reverted): a write refused because the writer identity moved is silent, as submission-blocker-truth.01 pins', async () => {
  const db = {};
  let dbCalls = 0;
  const { writer, diagnostics } = loadWriter({ getDb: () => { dbCalls += 1; return dbCalls === 1 ? db : {}; } });
  const row = await writer('sess-1', 'msg-not-current', 'received', {});

  assert.equal(row, null, 'the stale write stores nothing');
  assert.deepEqual(diagnostics, [], 'a moved-identity refusal records nothing -- the record would land in the wrong database');
});

// ---------------------------------------------------------------------------
// explain() is a pure read on the remote-terminal target.
// ---------------------------------------------------------------------------
test('captureRemoteTerminalTarget explain() reports identity and never retires the target', () => {
  const session = { id: 's', ptyProcess: {}, _gen: 1 };
  const sessions = new Map([['s', session]]);
  const target = remoteTerminalTarget.captureRemoteTerminalTarget('s', session, sessions, s => s._gen);

  assert.equal(target.isCurrent(), true);
  assert.deepEqual(target.explain(), { session: true, process: true, generation: true });
  assert.equal(target.isCurrent(), true, 'explain() must not retire the target');
  assert.equal(target.wasReplaced(), false);

  const sessions2 = new Map([['s', session]]);
  const target2 = remoteTerminalTarget.captureRemoteTerminalTarget('s', session, sessions2, s => s._gen);
  sessions2.set('s', { id: 's', ptyProcess: {}, _gen: 1 });
  assert.deepEqual(target2.explain(), { session: false, process: false, generation: true });
  assert.equal(target2.wasReplaced(), false, 'explain() is a pure read -- it never sets targetRetired');
});

// ---------------------------------------------------------------------------
// explain() is a pure read on the root-delivery job lifetime. A real permit is produced by
// the REAL runtime drive(); the committed admission is supplied through the admission module (which
// is the only way to reach the runtime's private permit registry).
// ---------------------------------------------------------------------------
function loadRuntimeWithCommitted(map) {
  const admissionPath = require.resolve('../lib/root-prompt-admission');
  const runtimePath = require.resolve('../lib/root-delivery-runtime');
  const admission = require('../lib/root-prompt-admission');
  const saved = admission.getCommittedRootAdmission;
  admission.getCommittedRootAdmission = handle => (map.has(handle) ? map.get(handle) : saved(handle));
  delete require.cache[runtimePath];
  const runtime = require('../lib/root-delivery-runtime');
  admission.getCommittedRootAdmission = saved;
  return runtime;
}

test('explain() on a current root-delivery lifetime leaves isCurrent() true', async () => {
  const text = 'fix the phone send issue';
  const sessionId = 'sess-live-1';
  const namespaceHash = 'a'.repeat(64);
  const instanceId = 'inst-live';
  const parentCommandId = 'root-command-1';
  const source = normalizeSubmissionSource('http');
  const intentHandle = rootPromptIntent.captureRootPromptIntent({ sessionId, text, source });
  const buffer = Buffer.from(text, 'utf8');
  const parent = {
    receiptId: remoteCommandStore.remoteCommandReceiptId(namespaceHash, parentCommandId),
    namespaceHash, commandId: parentCommandId, instanceId, sessionId,
    intentHash: 'd'.repeat(64), textHash: crypto.createHash('sha256').update(buffer).digest('hex'),
    textBytes: buffer.byteLength, source, createdAt: 1000, expiresAt: 86_401_000, attempts: 0, status: 'observing',
  };
  const targetSession = { id: sessionId };
  const snapshot = { ok: true, latest: null, parent };
  const committed = Object.freeze({
    selector: { namespaceHash },
    metadata: parent,
    intentHandle,
    target: { session: targetSession, isCurrent: () => true, explain: () => ({ session: true, process: true, generation: true }) },
    databaseHandle: {},
    instanceId,
    isCurrent: () => true,
  });
  const map = new Map();
  const handle = Object.freeze({});
  map.set(handle, committed);
  const { createRootDeliveryRuntime, getRootDeliveryJobLifetime, isRootDeliveryJobLifetimeCurrent }
    = loadRuntimeWithCommitted(map);

  let capturedPermit = null;
  const runtime = createRootDeliveryRuntime({
    coordinator: {
      // Mirrors lib/remote-command-coordinator.js: the dispatch message's id is the receipt id
      // derived from the namespace + command id (the runtime validates exactly that).
      execute: request => request.dispatch(Object.freeze({
        ...request.message,
        id: remoteCommandStore.remoteCommandReceiptId(request.namespace.namespaceHash, request.message.id),
        body: request.message.body,
      }), request.message.id),
    },
    readLatestDelivery: async () => snapshot,
    readJobText: async () => ({ __resultBuffer: buffer, __resultMetadata: parent }),
    preflight: () => null,
    buildWritePayload: (session, payload) => payload,
    deliverTerminal: async delivery => { capturedPermit = delivery.permit; return { ok: true }; },
  });
  const outcome = await runtime.drive(handle);
  assert.equal(outcome.ok, true, 'the drive delivered cleanly');
  assert.ok(capturedPermit, 'the drive issued a permit');

  const lifetime = getRootDeliveryJobLifetime(capturedPermit);
  assert.ok(lifetime, 'the permit yields a lifetime');
  assert.equal(lifetime.isCurrent(), true, 'a clean drive leaves the lifetime current');
  assert.equal(isRootDeliveryJobLifetimeCurrent(lifetime, sessionId, parent.receiptId), true);

  const view = lifetime.explain();
  assert.deepEqual(Object.keys(view).sort(),
    ['committed', 'retired', 'retiredJob', 'retiredTarget', 'targetGeneration', 'targetProcess', 'targetSession']);
  assert.equal(view.retired, false);
  assert.equal(view.committed, true);
  assert.equal(view.targetSession, true);
  assert.equal(lifetime.isCurrent(), true, 'explain() is a pure read -- isCurrent() must still be true');
  assert.equal(isRootDeliveryJobLifetimeCurrent(lifetime, sessionId, parent.receiptId), true);
});
