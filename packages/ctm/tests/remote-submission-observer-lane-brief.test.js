'use strict';

// The remote-submission observer never acknowledged a programme-lane brief. This file drives the
// REAL chain -- `_sendRemoteTerminalSubmission` -> `_scheduleRemoteSubmissionObservation` ->
// `_observeRemoteSubmission` -- over a REAL sqlite DB and the REAL read-pool readers, with only the
// PTY surface faked, and pins the cause the investigation established:
//
//   `_readPromptSubmissionByMessageId` used the `readPromptSubmissionDiagnostics` read-pool op,
//   whose SQL pins `message_type = 'web.submit_prompt'`. A lane brief is written with
//   `message_type = 'session.send_message'` (lib/program/park-wiring.js passes no messageType), so
//   the op answered `[]`, the read returned null, and `_observeRemoteSubmission` returned silently
//   at its first `await` -- no status, no `remote-submission-observe-state`, no `observer_error`,
//   on any box.
//
// The read-pool dispatch below is REAL on both sides: the `readPromptSubmissionDiagnostics` op is
// served by the production projection (workers/read-pool-worker/parts/02-parse-json.js) and
// `listRemoteSubmissions` by the production store reader (lib/remote-relay-store.js), so the
// pre-fix failure this file reproduces is the production SQL, not a hand-written mock of it.
//
// @test-inputs: ../server/parts/13-remote-terminal.js ../lib/api/remote-sessions/parts/01-functions.js ../lib/api/remote-sessions/parts/02-functions.js ../lib/remote-submission-status.js ../lib/remote-relay-store.js ../workers/read-pool-worker/parts/02-parse-json.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const remoteRelayStore = require('../lib/remote-relay-store');
const remoteSubmissionObserver = require('../lib/remote-submission-observer');
const remoteTerminalTarget = require('../lib/remote-terminal-target');
const promptSubmissionContract = require('../lib/prompt-submission-contract');
const submissionAck = require('../lib/submission-ack');
const rootDeliveryRuntime = require('../lib/root-delivery-runtime');
const instanceIdentityAccess = require('../lib/instance-identity-access');
const { AUTOMATED_SOURCES } = require('../lib/automated-submission-index');
const { createRemoteSubmissionStatusWriter } = require('../lib/remote-submission-status');
// The read-pool worker's own state object + reader shard, wired exactly as the worker wires them
// (workers/read-pool-worker/init/01.js) so the projections run for real against the fixture DB.
const workerState = require('../workers/read-pool-worker/state.js');
const workerParseJson = require('../workers/read-pool-worker/parts/02-parse-json.js');

workerState._hasTable = require('../lib/read-pool-schema-statement')._hasTable;

const ROOT = path.join(__dirname, '..');
// The layout, never a spelling of it (tools/layout-literal-lint.js).
const CTM_DIR = require('../../../tools/lib-repo-layout').projectDirs(path.resolve(ROOT, '../..')).ctm;
const SERVER = readLogicalSource(path.join(CTM_DIR, 'server.js'))
  + '\n' + readLogicalSource(path.join(CTM_DIR, 'lib', 'api', 'remote-sessions.js'));

const SESSION_ID = 'sess-lane-1';
const LANE_BRIEF_ID = 'lane-brief-lane_00000000000000d1';
const BRIEF_TEXT = [
  '# Program lane brief',
  'Ticket lane_00000000000000d1 — fix the phone send issue.',
  '',
  'Do the thing and report back.',
].join('\n');

const FINAL_STATUSES = new Set([
  'blocked', 'failed', 'needs_attention', 'accepted_by_terminal',
  'durable_user_message_seen', 'response_started', 'queued_by_agent',
]);

const console_ = console;
const temporaryRoots = [];
const openDbs = [];
function temporaryDbPath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctm-lane-brief-observer-'));
  temporaryRoots.push(dir);
  return path.join(dir, 'task-manager.db');
}
function openDb(dbPath) {
  const db = new Database(dbPath);
  openDbs.push(db);
  return db;
}
test.after(() => {
  for (const db of openDbs) {
    try { db.close(); } catch { /* expected: a fixture DB may already be closed by its test */ }
  }
  for (const dir of temporaryRoots) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* expected: temp cleanup is best-effort */ }
  }
});

// ---------------------------------------------------------------------------
// The fixture: one temp DB, one "live" session, the production status writer,
// and the production read-pool readers bound to that DB.
// ---------------------------------------------------------------------------
function makeFixture(options = {}) {
  const dbPath = temporaryDbPath();
  const db = openDb(dbPath);
  const diagnostics = [];
  const storedStatuses = [];
  const writes = [];
  const readPoolCalls = [];
  const session = Object.assign({
    id: SESSION_ID,
    ptyProcess: {},
    status: 'running',
    _remoteTerminalSubmissionInFlight: false,
    _lastBusyStatusAt: 0,
  }, options.session || {});
  const sessions = new Map([[SESSION_ID, session]]);
  const instanceId = String(instanceIdentityAccess.getCachedInstanceId() || 'inst-fixture');

  // The REAL status writer (lib/remote-submission-status.js): it owns the accepted-status rule
  // that sets accepted_at, so "accepted with accepted_at set" is proven against production
  // bookkeeping, not a re-implementation of it.
  const writer = createRemoteSubmissionStatusWriter({
    getDb: () => db, getDbPath: () => dbPath, getInstanceId: () => instanceId,
    getSession: id => sessions.get(id),
    updateRemoteSubmission: (...args) => remoteRelayStore.updateRemoteSubmission(...args),
    publicSubmission: row => row,
    remoteSubmissionIdentity: async () => null,
    broadcastSubmissionStatus: async () => {},
    broadcastLegacyLoopbackStatus: () => {},
    isWebPromptSubmission: row => String(row?.message_type || '') === 'web.submit_prompt',
    submitterMap: new Map(),
    redact: payload => payload,
    buildPromptStatus: () => ({ status: 'accepted' }),
    broadcastPromptStatus: () => ({ status: 'accepted' }),
    counters: { increment: () => {} },
    runtimeResultForStatus: () => 'delivered',
    recordRuntimeInputResult: () => {},
    recordSessionDiagnostic: () => {},
    send: () => {},
    clients: () => [],
    broadcastAll: () => {},
    errorSink: { report: () => {} },
    isRootDeliveryJobLifetimeCurrent: () => true,
  });

  // Both op servers are the production readers; only the dispatch is local.
  const runReadPoolOp = async (op, payload) => {
    readPoolCalls.push({ op, payload });
    if (op === 'readPromptSubmissionDiagnostics') {
      return workerParseJson._promptSubmissionDiagnosticsProjection(db, payload);
    }
    if (op === 'listRemoteSubmissions') {
      return remoteRelayStore.listRemoteSubmissionsReadonly(db, payload.options || {});
    }
    throw new Error(`unexpected read-pool op in this fixture: ${op}`);
  };

  const chain = loadChain({
    db, dbPath, sessions, instanceId, writer, runReadPoolOp, diagnostics, writes,
    headlessRows: options.headlessRows,
    durableMatch: options.durableMatch,
    surfaceMarker: options.surfaceMarker,
    overrides: options.overrides || {},
    setTimeout: options.setTimeout || setTimeout,
    clearTimeout: options.clearTimeout || clearTimeout,
  });
  // The fixture IS the vm global (see loadChain): a copy would leave the extracted bodies reading
  // the un-overridden originals.
  return Object.assign(chain, { db, dbPath, session, sessions, diagnostics, storedStatuses, writes, readPoolCalls });
}

// Everything below the PTY is the real production function; the PTY surface (handleInput, the
// viewport/rows reads, the settle wait, the output marker) is the only thing faked.
function loadChain(options) {
  const { db, dbPath, sessions, instanceId, writer, runReadPoolOp, diagnostics, writes } = options;
  const extract = name => extractFunctionSource(SERVER, name, { kind: 'function' }).text;
  const ctx = {
    console: console_,
    Promise,
    Date,
    Array,
    Number,
    String,
    JSON,
    Object,
    Math,
    setTimeout: options.setTimeout,
    clearTimeout: options.clearTimeout,
    _ownerRecovery: { assertAdmission() {}, admissionResult: () => null, rejectRequest: () => null },
    remoteTerminalTarget,
    promptSubmissionContract,
    remoteSubmissionObserver,
    submissionAck,
    rootDeliveryRuntime,
    remoteRelayStore,
    AUTOMATED_SOURCES,
    stripAnsi: remoteSubmissionObserver.stripAnsi,
    _instanceIdentityAccess: { getCachedInstanceId: () => instanceId },
    dbModule: { getDb: () => db, getDbPath: () => dbPath },
    // The logical source renders the shard's own module bindings as bare identifiers
    // (`runCtm._runReadPoolOp` -> `_runReadPoolOp`, `wsOutbound.recordSessionDiagnostic` ->
    // `recordSessionDiagnostic`), so the sandbox supplies them by that name.
    _runReadPoolOp: runReadPoolOp,
    sessions,
    remoteSubmissionObservers: new Map(),
    REMOTE_SUBMISSION_FINAL_STATUSES: FINAL_STATUSES,
    REMOTE_SUBMISSION_OBSERVE_DELAYS_MS: submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS,
    REMOTE_TERMINAL_ENTER_RETRY_MIN_ELAPSED_MS: 1000,
    REMOTE_TERMINAL_SUBMIT_DELAY_MS: 10,
    REMOTE_TERMINAL_SUBMIT_SETTLE_MAX_MS: 20,
    REMOTE_TERMINAL_SUBMIT_SETTLE_QUIET_MS: 5,
    _storeRemoteSubmissionStatus: (sessionId, messageId, status, details, lifetime) =>
      writer(sessionId, messageId, status, details, lifetime),
    _markQueueAutosendDirty: () => {},
    _runtimeInputBaseForSession: () => ({}),
    _recordRuntimeInputAcceptedForSession: () => {},
    _recordRuntimeInputResultForSession: () => {},
    _runtimeInputFailureResultForError: error => error || 'blocked',
    _remoteTerminalSubmissionText: text => String(text || '').replace(/\r\n?/g, '\n'),
    _remoteTerminalSubmissionWritePayload: (session, data) => data,
    _remoteTerminalSubmissionBlocker: () => null,
    _getHeadlessViewportRead: async () => ({ ok: true, text: '' }),
    _providerActivelyGenerating: () => false,
    _isLiveTerminalSession: session => !!(session && session.ptyProcess
      && session.status !== 'exited' && session.status !== 'closed'),
    _waitForTerminalRenderSettle: async () => {},
    _snapshotOutputMarker: () => options.surfaceMarker || 'marker-unchanged',
    _getHeadlessRows: async () => (typeof options.headlessRows === 'function' ? options.headlessRows() : (options.headlessRows || [])),
    _remoteSubmissionDurablePromptMatch: async (...args) =>
      (typeof options.durableMatch === 'function' ? options.durableMatch(...args) : { matched: false }),
    recordSessionDiagnostic: (sessionId, type, details) => { diagnostics.push({ sessionId, type, details }); },
    telemetry: { track: () => {} },
    handleInput: (request, message) => { writes.push(message.data); return { durableInputPhase: 'accepted' }; },
  };
  ctx._deps = ctx;
  ctx.S = ctx;
  ctx.remoteSessionsApi = { _observeRemoteSubmission: null };
  vm.createContext(ctx);
  for (const name of [
    '_isWebPromptSubmission', '_isLiveTerminalSession', '_terminalProcessGeneration',
    '_readPromptSubmissionByMessageId', '_createRemoteSubmissionRecord',
    '_remoteSubmissionObservationCurrent', '_scheduleRemoteSubmissionObservation',
    '_observeRemoteSubmission', '_sendRemoteTerminalSubmission',
  ]) {
    vm.runInContext(`${extract(name)}\nthis.${name} = ${name};`, ctx);
  }
  // Overrides land AFTER the extraction loop (which defines the real functions on the global) and on
  // the SAME object the extracted bodies close over — the fixture IS the vm global, never a copy.
  Object.assign(ctx, options.overrides || {});
  ctx.remoteSessionsApi._observeRemoteSubmission = ctx._observeRemoteSubmission;
  return ctx;
}

function statusOf(fixture, messageId) {
  return remoteRelayStore.getRemoteSubmission(fixture.db, messageId);
}

async function flushChain() {
  // The observer is an async function over already-resolved stubs: microtasks + one macrotask flush.
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  return undefined;
}

// ---------------------------------------------------------------------------
// The cause, at its own layer.
// ---------------------------------------------------------------------------
test('the observer\'s row read finds a program-lane submission (message_type session.send_message)', async () => {
  const fixture = makeFixture();
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0,
    result: { reason: 'enter_sent', source: 'program-lane' },
  });

  const row = await fixture._readPromptSubmissionByMessageId(LANE_BRIEF_ID);

  assert.ok(row, 'a session.send_message row must be readable by message id (the web-scoped '
    + 'readPromptSubmissionDiagnostics op answered [] here, which is why the observer returned silently)');
  assert.equal(row.message_id, LANE_BRIEF_ID);
  assert.equal(row.message_type, 'session.send_message');
  assert.equal(row.status, 'observing');
  assert.equal(remoteRelayStore.getRemoteSubmission(fixture.db, LANE_BRIEF_ID).message_type,
    'session.send_message', 'the fixture writes the production message_type, not a web one');
});

test('the web-scoped diagnostics op is still web-scoped — the fix is the read seam, not that op', () => {
  const db = openDb(temporaryDbPath());
  remoteRelayStore.upsertRemoteSubmission(db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  const projection = workerParseJson._promptSubmissionDiagnosticsProjection(db, { messageId: LANE_BRIEF_ID, limit: 1 });
  assert.deepEqual(projection.submissions, [],
    'the diagnostics listing op is web-scoped by design (lib/api/session-asks.js:608)');
  db.close();
});

// ---------------------------------------------------------------------------
// (accepted): a program-lane submission whose session shows acceptance
// after Enter reaches an accepted status WITH accepted_at set.
// ---------------------------------------------------------------------------
test('a program-lane brief accepted by the session reaches an accepted status with accepted_at set', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = makeFixture({ session: { _lastBusyStatusAt: 0 } });

  const result = await fixture._sendRemoteTerminalSubmission({ ctmAuth: {} }, SESSION_ID, BRIEF_TEXT, {
    messageId: LANE_BRIEF_ID, source: 'program-lane', action: 'submit-prompt',
  });
  assert.equal(result.ok, true, 'the write path admits the brief');
  assert.equal(result.submission_status, 'observing');

  const created = statusOf(fixture, LANE_BRIEF_ID);
  assert.equal(created.message_type, 'session.send_message', 'the row the observer must read is not web-typed');
  assert.equal(created.status, 'observing');

  // The agent picks the brief up: the in-memory busy stamp moves past startedAt.
  fixture.session._lastBusyStatusAt = Date.now();

  // Let the scheduled observation fire (attempt 0 is scheduled at delay 0).
  t.mock.timers.tick(1);
  await flushChain();

  const after = statusOf(fixture, LANE_BRIEF_ID);
  assert.equal(after.status, 'response_started',
    'the busy stamp is the first acceptance rung for an idle submission');
  assert.ok(after.accepted_at, 'an accepted status must set accepted_at');
  assert.equal(after.result.source, 'program-lane');
  assert.deepEqual(skipReasons(fixture), [],
    'the observation ran to an outcome — on base it recorded nothing at all and the row stayed observing');
});

test('a program-lane brief the agent never takes up walks the whole ladder to needs_attention', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = makeFixture({ session: { _lastBusyStatusAt: 0 } });

  const result = await fixture._sendRemoteTerminalSubmission({ ctmAuth: {} }, SESSION_ID, BRIEF_TEXT, {
    messageId: LANE_BRIEF_ID, source: 'program-lane', action: 'submit-prompt',
  });
  assert.equal(result.ok, true);

  const delays = submissionAck.REMOTE_SUBMISSION_OBSERVE_DELAYS_MS;
  const observed = [];
  // Attempt 0 is scheduled at delay 0; each following attempt waits delays[attempt - 1].
  for (let tick = 0; tick <= delays.length; tick += 1) {
    t.mock.timers.tick(tick === 0 ? 1 : delays[tick - 1]);
    await flushChain();
    const row = statusOf(fixture, LANE_BRIEF_ID);
    observed.push(row.status);
  }

  const final = statusOf(fixture, LANE_BRIEF_ID);
  assert.equal(final.status, 'needs_attention', `ladder must exhaust to needs_attention, saw: ${observed.join(' → ')}`);
  assert.equal(final.accepted_at, null, 'nothing was accepted, so accepted_at stays NULL');
  assert.equal(final.result.reason, 'no_acceptance_signal');
  assert.equal(fixture.diagnostics.filter(d => d.type === 'remote-submission-observe-state').length,
    delays.length + 1, 'one observe-state diagnostic per ladder rung');
});

// ---------------------------------------------------------------------------
// Every early exit records a distinct remote-submission-observe-skip reason.
// ---------------------------------------------------------------------------
function skipReasons(fixture) {
  return fixture.diagnostics
    .filter(entry => entry.type === 'remote-submission-observe-skip')
    .map(entry => entry.details.reason);
}

function observationContext(overrides) {
  return Object.assign({
    sessionId: SESSION_ID,
    messageId: LANE_BRIEF_ID,
    text: BRIEF_TEXT,
    beforeMarker: 'marker-unchanged',
    beforeEnterMarker: 'marker-unchanged',
    startedAt: Date.now() - 5000,
    source: 'program-lane',
  }, overrides || {});
}

// The exits that sit INSIDE the ladder (past the entry gate) are reached by counting
// `_remoteSubmissionObservationCurrent` calls: n-th check reports "no longer current". The order is
// entry(1) → after row read(2) → after durable match(3) → after rows read(4) → before observe-state(5)
// → after Enter retry(6) → before retry reschedule(7) → before retry skip-diagnostic(6, not-live path).
const MID_LADDER_EXITS = [
  { reason: 'observation_no_longer_current_after_durable_match', staleAt: 3, liveRetry: true },
  { reason: 'observation_no_longer_current_before_observe_state', staleAt: 5, liveRetry: true },
  { reason: 'observation_no_longer_current_after_enter_retry', staleAt: 6, liveRetry: true },
  { reason: 'observation_no_longer_current_before_retry_reschedule', staleAt: 7, liveRetry: true },
  { reason: 'observation_no_longer_current_before_retry_skip_diagnostic', staleAt: 6, liveRetry: false },
];
const ONE_LINE_PROMPT = 'fix the phone send issue';

for (const exitCase of MID_LADDER_EXITS) {
  test(`the mid-ladder exit ${exitCase.reason} records its own reason`, async () => {
    let checks = 0;
    let liveChecks = 0;
    const fixture = makeFixture({
      overrides: {
        _remoteSubmissionObservationCurrent: () => { checks += 1; return checks < exitCase.staleAt; },
        _isLiveTerminalSession: () => { liveChecks += 1; return exitCase.liveRetry || liveChecks === 1; },
        // A real composer frame: the retry rung is only reached with the prompt still visible.
        _getHeadlessRows: async () => ([{ text: `› ${ONE_LINE_PROMPT}` }]),
      },
    });
    await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
      messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
      text: ONE_LINE_PROMPT, status: 'observing', attempts: 0, result: { reason: 'enter_sent' },
    });
    await fixture._observeRemoteSubmission(observationContext({ text: ONE_LINE_PROMPT }), 0);
    assert.deepEqual(skipReasons(fixture), [exitCase.reason]);
  });
}

test('a missing row records remote-submission-observe-skip reason submission_row_not_found', async () => {
  const fixture = makeFixture();
  await fixture._observeRemoteSubmission(observationContext(), 0);
  assert.deepEqual(skipReasons(fixture), ['submission_row_not_found']);
});

test('a row already at a final status records reason submission_already_final', async () => {
  const fixture = makeFixture();
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'needs_attention', attempts: 3, result: { reason: 'no_acceptance_signal' },
  });
  await fixture._observeRemoteSubmission(observationContext(), 4);
  assert.deepEqual(skipReasons(fixture), ['submission_already_final']);
  assert.equal(statusOf(fixture, LANE_BRIEF_ID).status, 'needs_attention', 'a final row is left exactly as it is');
});

test('a stale observation records reason observation_no_longer_current (before and after the row read)', async () => {
  const before = makeFixture({ overrides: { _remoteSubmissionObservationCurrent: () => false } });
  await before._observeRemoteSubmission(observationContext(), 0);
  assert.deepEqual(skipReasons(before), ['observation_no_longer_current']);

  let reads = 0;
  const after = makeFixture({
    overrides: {
      // Stale by the time the row read returns.
      _remoteSubmissionObservationCurrent: () => { reads += 1; return reads === 1; },
    },
  });
  await remoteRelayStore.upsertRemoteSubmission(after.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  await after._observeRemoteSubmission(observationContext(), 0);
  assert.deepEqual(skipReasons(after), ['observation_no_longer_current_after_row_read']);
});

test('a lifetime-scoped job whose row is not a web prompt records reason lifetime_row_identity_mismatch', async () => {
  const fixture = makeFixture({ overrides: { _remoteSubmissionObservationCurrent: () => true } });
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  await fixture._observeRemoteSubmission(observationContext({ rootJobLifetime: { canonical: true } }), 0);
  assert.deepEqual(skipReasons(fixture), ['lifetime_row_identity_mismatch']);
});

test('a canonical private-web id with no lifetime records reason canonical_web_without_lifetime', async () => {
  // `_remoteSubmissionObservationCurrent` reports a `remote-v2:` id without a lifetime as not-current
  // (so the entry skip normally wins); this pins the branch's own reason for the case where the
  // observation is still considered current but carries no lifetime.
  const fixture = makeFixture({ overrides: { _remoteSubmissionObservationCurrent: () => true } });
  const privateId = `remote-v2:${'a'.repeat(64)}`;
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: privateId, sessionId: SESSION_ID, messageType: 'web.submit_prompt',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  await fixture._observeRemoteSubmission(observationContext({ messageId: privateId }), 0);
  assert.deepEqual(skipReasons(fixture), ['canonical_web_without_lifetime']);
});

test('an observation lost while the screen rows are read records reason observation_no_longer_current_after_rows_read', async () => {
  let calls = 0;
  const fixture = makeFixture({
    // entry → after row read → after durable match → after rows read (false here)
    overrides: { _remoteSubmissionObservationCurrent: () => { calls += 1; return calls <= 3; } },
  });
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  await fixture._observeRemoteSubmission(observationContext(), 0);
  assert.deepEqual(skipReasons(fixture), ['observation_no_longer_current_after_rows_read']);
});

test('the scheduler records its own skip reasons, distinct from the observer\'s', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let current = false;
  const fixture = makeFixture({ overrides: { _remoteSubmissionObservationCurrent: () => current } });

  fixture._scheduleRemoteSubmissionObservation(observationContext({ messageId: '' }), 0);
  assert.deepEqual(skipReasons(fixture), ['scheduler_no_message_id']);

  fixture._scheduleRemoteSubmissionObservation(observationContext(), 2);
  assert.deepEqual(skipReasons(fixture), ['scheduler_no_message_id', 'scheduler_not_current']);

  // A timer that fires after the observation went stale.
  current = true;
  fixture._scheduleRemoteSubmissionObservation(observationContext(), 0);
  current = false;
  t.mock.timers.tick(1);
  assert.deepEqual(skipReasons(fixture),
    ['scheduler_no_message_id', 'scheduler_not_current', 'scheduler_timer_not_current']);
});

test('an observer that throws records needs_attention observer_error, never a silent stall', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fixture = makeFixture({
    overrides: { _readPromptSubmissionByMessageId: async () => { throw new Error('pool down'); } },
  });
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  fixture._scheduleRemoteSubmissionObservation(observationContext(), 0);
  t.mock.timers.tick(1);
  await flushChain();
  const row = statusOf(fixture, LANE_BRIEF_ID);
  assert.equal(row.status, 'needs_attention');
  assert.equal(row.result.reason, 'observer_error');
  assert.equal(row.result.message, 'pool down');
});

test('an observer error on a stale observation records reason scheduler_error_not_current', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let checks = 0;
  const fixture = makeFixture({
    overrides: {
      // Current up to and inside the observer's row read (schedule check, timer check, entry
      // check), stale by the time the failure is handled.
      _remoteSubmissionObservationCurrent: () => { checks += 1; return checks <= 3; },
      _readPromptSubmissionByMessageId: async () => { throw new Error('pool down'); },
    },
  });
  await remoteRelayStore.upsertRemoteSubmission(fixture.db, {
    messageId: LANE_BRIEF_ID, sessionId: SESSION_ID, messageType: 'session.send_message',
    text: BRIEF_TEXT, status: 'observing', attempts: 0, result: {},
  });
  fixture._scheduleRemoteSubmissionObservation(observationContext(), 0);
  t.mock.timers.tick(1);
  await flushChain();
  assert.deepEqual(skipReasons(fixture), ['scheduler_error_not_current']);
  assert.equal(statusOf(fixture, LANE_BRIEF_ID).status, 'observing',
    'a stale observation must not be written to by the failure path');
});
