'use strict';

// @test-inputs: ../lib/program/lane-close.js ../lib/program/watchdog-lane-steps.js ../lib/terminal-input-prepared.js ../server/parts/34-api-resume.js ../server/parts/39-handle-kill.js ../lib/storage/program-store.js ../lib/migrations/v64-program-store.js

//
//   Problem     an ended lane's session was resumed by the owner and then closed by the watchdog
//               after the resume, destroying input the owner typed after it; later owner input must
//               prevent the automatic close.
//   `ownerReclaimCause(session, endedAtMs)` — 'owner_resume' | 'owner_input' | null; the
//               resume wins when both stamps are later than the end; a stamp <= the end or non-finite
//               is ignored
//   `closeStep` on a reclaimed lane WRITES THE RELEASE (`ended.release = {by:'owner',
//               cause}`) instead of a close verdict and returns 'reclaimed'; a synthetic lane writes
//               nothing (no row) but still answers 'reclaimed'
//   The two stamps: `closeLaneRuntime` refuses to close a session the owner resumed or
//               typed into after the end; the input stamp is set ONLY for a raw keystroke from a client
//               socket — internal injectors (`trustedInternal`) and program-event delivery
//               (`authenticatedRemote`) never set it; `handleCreate` stamps only for an owner create
//               (`ws` non-null, no `_wakePhases`), never for a lazy-wake activation
//   `closeLaneSession` forwards the lane's end to the runtime closer and maps the answer
//               back (`{state:'reclaimed', cause}`), leaving the session alone
//
// Tier: unit. A real `lib/storage/program-store.js` over an in-memory better-sqlite3 handle (the
// sibling idiom of tests/program-lane-release.test.js and tests/program-lane-close-runtime.test.js),
// a fake session map, no port, no child process, no `require('../db')`, no test of the primary instance.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { getLane } = require('../lib/program/store-read');
const { createLaneCloseSteps } = require('../lib/program/watchdog-lane-steps');
const { closeLaneSession, ownerReclaimCause, laneOwnsSession } = require('../lib/program/lane-close');
const { extractFunctionSource } = require('./helpers/source-slice');

const S = require('../server/state');
const phandleKill = require('../server/parts/39-handle-kill');
const apiInstance = require('../server/parts/48-api-instance');
const getHeadless = require('../server/parts/08-get-headless');
const wsOutbound = require('../server/parts/01-ws-outbound');
const heartbeatToken = require('../server/parts/46-heartbeat-token');
const waitState = require('../server/parts/30-wait-state');
const fireResume = require('../server/parts/33-fire-resume');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const EM = 'sess-em';
const T0 = Date.parse('2026-11-18T10:00:00.000Z');
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// --- The pure predicate ----------------------------------------------------------------------

test('`ownerReclaimCause` — resume wins, only a stamp AFTER the end counts', () => {
  const end = T0;

  assert.equal(ownerReclaimCause(null, end), null, 'no session, no reclaim');
  assert.equal(ownerReclaimCause(undefined, end), null);
  assert.equal(ownerReclaimCause({}, end), null, 'no stamps: an untouched session');
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end + 1 }, end), 'owner_resume');
  assert.equal(ownerReclaimCause({ _ownerInputAt: end + 1 }, end), 'owner_input');
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end + 1, _ownerInputAt: end + 2 }, end), 'owner_resume',
    'the resume is the deliberate act — it wins even when the keystroke is later');
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end - 1, _ownerInputAt: end + 2 }, end), 'owner_input',
    'a resume BEFORE the end is ignored, so the later keystroke is the reclaim');

  // The three ways a stamp is not a reclaim: at the end, before it, or unmeasurable.
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end }, end), null, 'exactly at the end is not after it');
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end - 1, _ownerInputAt: end - 1 }, end), null);
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: Number.NaN, _ownerInputAt: 'later' }, end), null,
    'a non-finite stamp cannot measure a reclaim');
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end + 1 }, Number.NaN), null,
    'an unmeasurable END reclaims nothing — the lane stays closeable');
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end + 1 }, null), null);
  assert.equal(ownerReclaimCause({ _ownerReclaimAt: end + 1 }, iso(end)), null,
    'the end is epoch ms, never a string: an ISO string is not a finite number');
});

// --- closeLaneSession forwards the end and maps the answer ------------------------------------

/** A closer that records its call and answers `answer` — the one seam closeLaneSession may use. */
function recordingCloser(calls, answer) {
  return async (id, opts) => { calls.push({ id, opts }); return answer; };
}

test('the lane end rides to the closer, and `reclaimed` comes back as an answer', async () => {
  const lane = { ctmSessionId: 'sess-tl', ticketId: 'lane_a', ended: { at: iso(T0), by: 'em', outcome: 'dropped' } };

  const calls = [];
  const result = await closeLaneSession(lane, { closeLaneRuntime: recordingCloser(calls, { state: 'reclaimed', cause: 'owner_resume' }) }, { now: T0 + 20 * MIN });
  assert.deepEqual(result, { state: 'reclaimed', cause: 'owner_resume' });
  assert.deepEqual(calls[0].opts, { now: T0 + 20 * MIN, ticketId: 'lane_a', endedAtMs: T0 },
    'the closer is told WHEN the lane ended, so it can ask the session\'s own stamps');

  const inputCalls = [];
  assert.deepEqual(
    await closeLaneSession(lane, { closeLaneRuntime: recordingCloser(inputCalls, { state: 'reclaimed', cause: 'owner_input' }) }, { now: T0 }),
    { state: 'reclaimed', cause: 'owner_input' },
  );

  // A SYNTHETIC lane forwards no ticket — its end still rides along.
  const syntheticCalls = [];
  const synthetic = { ...lane, ticketId: 'member:abc', synthetic: true };
  await closeLaneSession(synthetic, { closeLaneRuntime: recordingCloser(syntheticCalls, { state: 'closed' }) }, { now: T0 });
  assert.deepEqual(syntheticCalls[0].opts, { now: T0, endedAtMs: T0 });

  // A lane whose `ended.at` cannot be measured forwards no `endedAtMs` at all: the closer's own
  // "no end to compare against" default is the same answer every earlier caller gets.
  const unmeasurable = [];
  await closeLaneSession({ ...lane, ended: { at: 'not a date' } }, { closeLaneRuntime: recordingCloser(unmeasurable, { state: 'closed' }) }, { now: T0 });
  assert.deepEqual(unmeasurable[0].opts, { now: T0, ticketId: 'lane_a' });

  // A `cause` the closer did not name normalizes to null, never to an invented one.
  const bare = [];
  assert.deepEqual(
    await closeLaneSession(lane, { closeLaneRuntime: recordingCloser(bare, { state: 'reclaimed' }) }, { now: T0 }),
    { state: 'reclaimed', cause: null },
  );
});

// --- closeStep writes the release instead of a close verdict ----------------------------------

/** One active program with an EM member, over the REAL program store on an in-memory handle. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  return { db, store, mutate: (op, args) => store.mutate(op, args) };
}

function addLane(w, { slug, ctmSessionId = `sess-${slug}`, ended = null }) {
  const programId = w.mutate('programCreate', {
    slug: 'prog-reclaim', title: 'prog-reclaim', emCtmSessionId: EM,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo',
    ctmSessionId, machineId: '',
    modelChoiceJson: JSON.stringify({ source: 'rule', reason: 'tl_staffing_default' }),
    createdAt: iso(T0),
  }).ticket_id;
  if (ended) w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended), updatedAt: iso(T0) });
  return ticketId;
}

/** The real lane-close steps over the real store, with a recording session closer and a live lane. */
function laneSteps(w, over = {}) {
  const calls = [];
  const steps = createLaneCloseSteps({
    store: (op, args) => w.mutate(op, args),
    db: w.db,
    closeLaneSession: async (lane, deps, opts) => { calls.push({ lane, deps, opts }); return { state: 'reclaimed', cause: 'owner_resume' }; },
    closeLaneRuntime: async () => ({ state: 'reclaimed', cause: 'owner_resume' }),
    laneLiveness: () => ({ state: 'live' }),
    log: { info: () => {}, error: () => {} },
    ...over,
  });
  return { steps, calls };
}

test('a RECLAIMED lane gets the release verb, not a close verdict', async () => {
  const w = world();
  const ticketId = addLane(w, { slug: 'lane-reclaimed', ended: { at: iso(T0), by: 'em', outcome: 'dropped' } });
  const { steps } = laneSteps(w);
  steps.beginTick();

  const outcome = await steps.closeStep(getLane(w.db, ticketId), T0 + 11 * MIN);

  assert.equal(outcome, 'reclaimed', 'the step answers the runtime\'s own word');
  const ended = getLane(w.db, ticketId).ended;
  assert.deepEqual(ended.release, { at: iso(T0 + 11 * MIN), by: 'owner', cause: 'owner_resume' },
    'the release verb names the owner and the cause, and rides the SAME ended record');
  assert.equal(ended.close, undefined, 'no close verdict: nothing was closed');
  assert.equal(laneOwnsSession({ ended }), false, 'the lane no longer owns its session — the follow-through skips it');
});

test('a reclaimed SYNTHETIC lane answers the same and writes nothing (it has no row)', async () => {
  const w = world();
  const before = w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n;
  const { steps, calls } = laneSteps(w);
  steps.beginTick();

  const lane = {
    ticketId: 'member:abc', slug: 'member', ctmSessionId: 'abc', machineId: '',
    ended: { at: iso(T0), by: 'ctm', reason: 'unbound_member' }, synthetic: true,
  };
  const outcome = await steps.closeStep(lane, T0 + 11 * MIN);

  assert.equal(outcome, 'reclaimed');
  assert.equal(calls.length, 1);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM program_lanes').get().n, before, 'no row was written for a synthetic lane');
});

// --- (input side): the stamp is a CLIENT SOCKET keystroke, nothing else -------------------------

const terminalInputPrepared = require('../lib/terminal-input-prepared');

/**
 * The deps `_handleInputPrepared` reads, with a callable fallback for every key this test does not
 * care about: a missing dep is a no-op that answers itself, never a TypeError the test would read as
 * "the stamp was not reached".
 */
function inputDeps(session, calls) {
  // A dep object whose unlisted methods are no-ops — the keystroke path reads a dozen codec objects
  // (`remoteTerminalTarget`, `approvalAgent`, …) and only two of their members matter here.
  const box = (obj) => new Proxy(obj, { get: (t, key) => (key in t ? t[key] : () => null) });
  const base = {
    sessions: new Map([[session.id, session]]),
    _ownerRecovery: box({ rejectRequest: () => null }),
    remoteTerminalTarget: box({ terminalInputRefusal: () => null }),
    _sessionOwnerDecision: () => ({ ok: true }),
    _impliedView: () => {},
    approvalAgent: box({ markUserActive: () => {}, clearSessionDedup: () => {} }),
    emitHumanSubmit: (id) => calls.push(['humanSubmit', id]),
    ownerHold: null,
    isPureMouseReportInput: () => false,
    terminalInputAdmissionFacts: () => ({ expectedResumeGeneration: 0, expectedProcessGeneration: 0 }),
    _terminalProcessGeneration: () => 0,
    _serverRawTerminalInputDecision: () => ({ allowed: true, readOnly: false, reason: '' }),
    shouldWakeDeferredOnRawInput: () => false,
    resumePolicyForAttempt: () => ({ inputChannel: 'terminal' }),
    INPUT_READY_GATE_ENABLED: false,
    agentSessionKernel: box({ normalizeClientMessageId: () => null, recordCanonicalEvent: () => null }),
    dbModule: {},
    detectAgentType: () => 'claude',
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => '',
    _standupIsBlockingWaitingReason: () => false,
    _terminalInputEchoTextFromInput: () => '',
    restoreRuntime: box({ markUserInput: (s, now) => calls.push(['markUserInput', s.id, now]) }),
    _analysisWorkerCoordinator: box({ recordAcceptedInput: () => calls.push(['acceptedAnalysis']) }),
    _lastUserInteractiveInputAt: 0,
  };
  const fallback = () => {
    const fn = function () { return fn; };
    return new Proxy(fn, {
      get: (t, key) => (key === 'then' || key === Symbol.toPrimitive ? undefined : fn),
      apply: () => fn,
    });
  };
  return new Proxy(base, { get: (t, key) => (key in t ? t[key] : fallback()) });
}

function inputSession(id) {
  return { id, ptyProcess: { pid: 1 }, cmd: 'claude', _launchPlanGeneration: 1 };
}

test('a raw keystroke from a CLIENT SOCKET stamps `_ownerInputAt`', async () => {
  const session = inputSession('sess-input-owner');
  const calls = [];
  terminalInputPrepared.configure(inputDeps(session, calls));

  await terminalInputPrepared._handleInputPrepared({ readyState: 1, clientId: 'c1' }, { id: session.id, data: 'h' }, null, {});

  assert.ok(calls.some(([kind]) => kind === 'markUserInput'), 'the keystroke reached the accepted-input site');
  assert.ok(Number.isFinite(session._ownerInputAt), 'the owner typed into this session');
});

test('program-event delivery (`authenticatedRemote`) and internal injectors (`trustedInternal`) never stamp', async () => {
  for (const options of [{ authenticatedRemote: true }, { trustedInternal: true }]) {
    const session = inputSession(`sess-input-${Object.keys(options)[0]}`);
    const calls = [];
    terminalInputPrepared.configure(inputDeps(session, calls));

    await terminalInputPrepared._handleInputPrepared({ readyState: 1, clientId: 'c1' }, { id: session.id, data: 'h' }, null, options);

    assert.ok(calls.some(([kind]) => kind === 'markUserInput'),
      `${JSON.stringify(options)}: the SAME site was reached (the guard is the difference, not an early return)`);
    assert.equal(session._ownerInputAt, undefined, `${JSON.stringify(options)}: not the owner's own keystroke`);
  }
});

// --- (resume side): handleCreate stamps only the OWNER's create ---------------------------------

const RESUME_SOURCE = require('./helpers/source-slice')
  .readLogicalSource(require('node:path').join(__dirname, '..', 'server', 'parts', '34-api-resume.js'));
const HANDLE_CREATE_TEXT = extractFunctionSource(RESUME_SOURCE, 'handleCreate', { kind: 'function' }).text;

/**
 * Drive the REAL `handleCreate` body in a vm with the seams it reads (`S`, `stateSync`, `require`).
 * The provider/structured/memda preparations all answer "not handled", so the call runs to the
 * provider-state branch — which is exactly where the stamp goes.
 */
function runHandleCreate({ ws, msg, session }) {
  const vm = require('node:vm');
  const calls = [];
  const S = {
    _ownerRecovery: { rejectRequest: () => null },
    detectAgentType: () => 'claude',
    sessionCreateIdentity: {
      prepareCreate: () => ({
        handled: false, handleCreateStartedAt: T0, id: session.id, ptyStartupAttempt: null,
        preparedLaunchPlan: {}, cwd: '/repo',
        launchParams: { id: session.id, cmd: 'claude', args: [] },
      }),
    },
    sessionCreateStructured: { createStructuredSession: async () => false },
    sessionCreateProvider: { prepareProviderSession: async () => ({ handled: false, providerState: { args: [] } }) },
    sessionCreateService: {
      installProviderRuntime: () => ({ installed: true }),
      finalizeProviderSession: (runtime, args) => { calls.push({ runtime, args }); return { ok: true }; },
    },
  };
  const stateSync = { _stampSpawnAgentBundle: () => ({ branch: null, ptyProcess: {}, session, startupPersistence: null }) };
  const context = {
    S, stateSync, console, Date, Promise, Array, JSON, String, Number, Object, Math,
    require: () => ({ primeOpencodeLine: async () => {} }),
  };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(`${HANDLE_CREATE_TEXT}\nthis.__handleCreate = handleCreate;`, context);
  return { call: () => context.__handleCreate(ws, msg), calls };
}

test('`handleCreate` stamps `_ownerReclaimAt` for the OWNER\'s create only', async () => {
  const ownerSession = { id: 'sess-create-owner' };
  const owner = runHandleCreate({ ws: { readyState: 1 }, msg: { cmd: 'claude' }, session: ownerSession });
  await owner.call();
  assert.deepEqual(owner.calls.length, 1, 'the create completed (the stamp site was reached)');
  assert.ok(Number.isFinite(ownerSession._ownerReclaimAt), 'a create from the owner\'s own socket is a reclaim');

  // A lazy-wake activation is CTM's own revive, not the owner's: `_wakePhases` is what marks it.
  const wakeSession = { id: 'sess-create-wake' };
  const wake = runHandleCreate({
    ws: { readyState: 1 }, msg: { cmd: 'claude', _wakePhases: { activationRequestedAt: T0 } }, session: wakeSession,
  });
  await wake.call();
  assert.equal(wakeSession._ownerReclaimAt, undefined, 'a lazy-wake activation never stamps');

  // No socket at all: boot restore, `apiResumeSession` (ws null) and `resumeLaneRuntime`.
  const bootSession = { id: 'sess-create-boot' };
  const boot = runHandleCreate({ ws: null, msg: { cmd: 'claude' }, session: bootSession });
  await boot.call();
  assert.equal(bootSession._ownerReclaimAt, undefined, 'a server-side create never stamps');
});

// --- (the runtime closer's half): the session is left alone --------------------------------------

const S_KEYS = ['sessions', '_ownerRecovery', 'delegateWorker', 'RESUME_LIFECYCLE_V2_ENABLED', 'agentSessionKernel',
  'sessionDiagnostics', '_killSessionProcess', 'sessionForWorkspaceBinding', 'resolveSessionWorkspaceBinding',
  '_instanceIdentityAccess', 'dbModule', '_deps', 'readComposerDraft', '_statusLedgerVerdict', '_ledgerLiveStatus',
  '_sessionWorkspaceBindingCache', '_sessionWorktreeStatusCache', '_richWorktreesCache', '_richWorktreesInFlight'];
const MODULE_PATCHES = [
  [apiInstance, '_sessionOwnerDecision', () => ({ ok: true, sessionId: 'stub', reason: 'untracked' })],
  [waitState, '_resolveHookApproval', () => {}],
  [fireResume, 'clearSessionResumeBlocked', () => {}],
  [heartbeatToken, 'broadcastSessionList', () => {}],
  [wsOutbound, '_wsSend', () => true],
];

const RECLAIM_SID = 'sess-reclaim-me';

/** The real `closeLaneRuntime` over a FAKE session map and the REAL program store (sibling idiom of
 *  tests/program-lane-close-runtime.test.js), recording what the owner close would have done. */
function withRuntimeWorld(session, fn) {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const calls = [];
  const saved = new Map(S_KEYS.map((key) => [key, S[key]]));
  const savedPatches = MODULE_PATCHES.map(([mod, key]) => [mod, key, mod[key]]);
  S.sessions = new Map([[session.id, session]]);
  S._ownerRecovery = { rejectRequest: () => null };
  S.delegateWorker = { retireWorkerLater: () => {} };
  S.RESUME_LIFECYCLE_V2_ENABLED = false;
  S.agentSessionKernel = { forgetSession: () => {} };
  S.sessionDiagnostics = { clear: () => {} };
  S._killSessionProcess = () => {};
  S.sessionForWorkspaceBinding = (s) => s;
  S.resolveSessionWorkspaceBinding = () => null;
  S._sessionWorkspaceBindingCache = new Map();
  S._sessionWorktreeStatusCache = new Map();
  S._richWorktreesCache = new Map();
  S._richWorktreesInFlight = new Map();
  S._instanceIdentityAccess = { getCachedInstanceId: () => 'box-self' };
  S._deps = { grants: null };
  S.readComposerDraft = async () => ({ state: 'empty', reason: 'composer-empty', chars: 0, at: 0 });
  S._statusLedgerVerdict = () => ({ status: 'unknown', reason: '' });
  S._ledgerLiveStatus = () => ({ status: '', reason: '', verdict: null });
  S.dbModule = {
    dbFor: () => db, getDomainDb: () => db, programStoreMutate: (op, args) => store.mutate(op, args),
    getWorkerSession: () => null, listLiveWorkerSessions: () => [],
  };
  for (const [mod, key, value] of MODULE_PATCHES) mod[key] = value;
  const retired = getHeadless._retireStartupTaskForUserClose;
  const destroyed = getHeadless._destroySession;
  getHeadless._retireStartupTaskForUserClose = async (id) => { calls.push(['retire', id]); return { retired: true }; };
  getHeadless._destroySession = async (id) => { calls.push(['destroy', id]); S.sessions.delete(id); };
  const restore = () => {
    for (const key of S_KEYS) {
      if (saved.get(key) === undefined) delete S[key];
      else S[key] = saved.get(key);
    }
    for (const [mod, key, value] of savedPatches) mod[key] = value;
    getHeadless._retireStartupTaskForUserClose = retired;
    getHeadless._destroySession = destroyed;
    db.close();
  };
  return Promise.resolve()
    .then(() => fn({ db, store, mutate: (op, args) => store.mutate(op, args), calls }))
    .finally(restore);
}

/** A `program_lanes` row for the runtime session, ended at `at`. */
function runtimeLane(w, { slug, ctmSessionId, ended }) {
  const programId = w.mutate('programCreate', {
    slug: 'prog-runtime', title: 'prog-runtime', emCtmSessionId: EM,
    charterJson: '{"goal_md":"go","max_lanes":8}', createdAt: iso(T0),
  }).id;
  const ticketId = w.mutate('programLaneCreate', {
    programId, slug, title: slug, laneClass: 'implementation',
    whySession: 'multi_wp', scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo',
    ctmSessionId, machineId: '',
    modelChoiceJson: JSON.stringify({ source: 'rule', reason: 'tl_staffing_default' }),
    createdAt: iso(T0),
  }).ticket_id;
  if (ended) w.mutate('programLaneUpdate', { ticketId, endedJson: JSON.stringify(ended), updatedAt: iso(T0) });
  return ticketId;
}

test('the runtime closer refuses a session the OWNER resumed or typed into after the end', async () => {
  await withRuntimeWorld({ id: RECLAIM_SID, type: 'claude', agentRole: 'lead', clients: [] }, async (w) => {
    const ticketId = runtimeLane(w, { slug: 'lane-reclaim', ctmSessionId: RECLAIM_SID, ended: { at: iso(T0), by: 'em', outcome: 'dropped' } });
    const session = S.sessions.get(RECLAIM_SID);

    session._ownerReclaimAt = T0 + 5 * MIN;
    assert.deepEqual(await phandleKill.closeLaneRuntime(RECLAIM_SID, { now: T0 + 20 * MIN, ticketId, endedAtMs: T0 }),
      { state: 'reclaimed', cause: 'owner_resume' });
    assert.equal(S.sessions.has(RECLAIM_SID), true, 'the owner\'s session is still running');
    assert.deepEqual(w.calls, [], 'no retire, no destroy');

    session._ownerReclaimAt = undefined;
    session._ownerInputAt = T0 + 1;
    assert.deepEqual(await phandleKill.closeLaneRuntime(RECLAIM_SID, { now: T0 + 20 * MIN, ticketId, endedAtMs: T0 }),
      { state: 'reclaimed', cause: 'owner_input' });
    assert.equal(S.sessions.has(RECLAIM_SID), true);

    // A stamp BEFORE the end (the lane's own prompt, the EM's delivery) is not a reclaim: the close
    // proceeds exactly as it did before.
    session._ownerInputAt = T0 - 1;
    assert.deepEqual(await phandleKill.closeLaneRuntime(RECLAIM_SID, { now: T0 + 20 * MIN, ticketId, endedAtMs: T0 }),
      { state: 'closed' });
    assert.equal(S.sessions.has(RECLAIM_SID), false);
  });
});

test('a caller that names no end keeps the earlier behaviour (no reclaim is ever invented)', async () => {
  await withRuntimeWorld({ id: RECLAIM_SID, type: 'claude', agentRole: 'lead', clients: [] }, async (w) => {
    const ticketId = runtimeLane(w, { slug: 'lane-noend', ctmSessionId: RECLAIM_SID, ended: { at: iso(T0), by: 'em', outcome: 'dropped' } });
    S.sessions.get(RECLAIM_SID)._ownerReclaimAt = T0 + 5 * MIN;

    assert.deepEqual(await phandleKill.closeLaneRuntime(RECLAIM_SID, { now: T0 + 20 * MIN, ticketId }), { state: 'closed' });
    assert.equal(S.sessions.has(RECLAIM_SID), false);
    assert.deepEqual(w.calls, [['retire', RECLAIM_SID], ['destroy', RECLAIM_SID]]);
  });
});
