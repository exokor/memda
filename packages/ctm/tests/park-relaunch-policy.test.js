'use strict';
// @test-inputs: ../lib/session-lifecycle.js ../lib/ws/lifecycle.js ../lib/lead-model-switch/ ../lib/lead-model-switch-runtime.js ../lib/opencode-launch-model.js ../server/parts/27-state-sync.js ../server/parts/26-record-lifecycle.js
// A relaunch park ends a session's process
// only to start the SAME session again, so the protections that exist to stop CTM RECLAIMING a
// session (the lifecycle pin above all) must not refuse it. Covers:
//   The pure table + applyRelaunchPolicy contract
//   The REAL parkSession, driven through its configure(deps) seam, ignores the pin for a
//          relaunch park and still refuses a plain manual park on the same pinned session
//   A real composer draft still refuses a relaunch park (and reports `draft`, not `pinned`)
//   The table covers exactly the protections lib/session-lifecycle.js can emit
//   The park carries the pin forward onto the placeholder
//   Every relaunching call site passes `relaunch: true`; the Park button does not

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');

const {
  RELAUNCH_PROTECTION_POLICY, RELAUNCH_REFUSING_PROTECTIONS, applyRelaunchPolicy,
} = require('../lib/park-relaunch-policy');
const { configure, parkSession } = require('../lib/session-park');
const { evaluateManualPark, evaluatePark, lifecycleConfigFromEnv } = require('../lib/session-lifecycle');
const { readComposerDraft } = require('../lib/park-composer-draft');
const { sessionPolicy } = require('../lib/session-class');

const LIB = path.join(__dirname, '..', 'lib');
const readLib = (rel) => readLogicalSource(path.join(LIB, rel));

// ------------------------------------------------------------------ The pure contract

test('a relaunch park ignores the pin and keeps every other protection', () => {
  assert.deepEqual(applyRelaunchPolicy({ protections: ['pinned'] }),
    { protections: [], ignored: ['pinned'], eligible: true });
  assert.deepEqual(applyRelaunchPolicy({ protections: ['pinned', 'draft'] }),
    { protections: ['draft'], ignored: ['pinned'], eligible: false });
  // An unknown protection is KEPT -- the table fails closed, never open.
  assert.deepEqual(applyRelaunchPolicy({ protections: ['zzz'] }),
    { protections: ['zzz'], ignored: [], eligible: false });
});

test('the input object is not mutated and its other fields are preserved', () => {
  const decision = { eligible: false, protections: ['pinned', 'restore'], idleMs: 12, trueIdleMs: 34, thresholdMs: 56 };
  const snapshot = { ...decision, protections: [...decision.protections] };
  const applied = applyRelaunchPolicy(decision);
  assert.deepEqual(decision, snapshot, 'applyRelaunchPolicy must not mutate its input');
  assert.notEqual(applied, decision);
  assert.notEqual(applied.protections, decision.protections, 'a NEW protections array, never the same one');
  assert.equal(applied.idleMs, 12);
  assert.equal(applied.trueIdleMs, 34);
  assert.equal(applied.thresholdMs, 56);
  assert.deepEqual(applied.protections, ['restore']);
  assert.equal(applied.eligible, false);
  assert.deepEqual(applied.ignored, ['pinned']);
});

test('the derived refusing set is exactly the table\'s `refuse` class', () => {
  assert.deepEqual([...RELAUNCH_REFUSING_PROTECTIONS].sort(), ['draft', 'not-live', 'not-parkable-class', 'not-resumable']);
  assert.equal(RELAUNCH_PROTECTION_POLICY.pinned, 'ignore');
  assert.equal(RELAUNCH_REFUSING_PROTECTIONS.has('pinned'), false);
  assert.ok(Object.isFrozen(RELAUNCH_PROTECTION_POLICY));
});

// ------------------------------------------------------------------ The real park

// A faithful stand-in for server/parts/26-record-lifecycle.js's _sessionLifecycleView: the SAME
// field mapping the server builds, and -- the composerDraft field -- from the
// verdict parkSession itself read off the headless mirror, pinned from _lifecyclePinned.
function lifecycleView(session, options = {}) {
  const now = Number(options.now) || Date.now();
  return {
    id: session?.id || '',
    state: session?._lifecycleState || (session?.ptyProcess ? 'live' : 'unavailable'),
    liveStatus: 'idle',
    hasPendingApproval: false,
    hasPendingInput: false,
    queueDepth: 0,
    composerDraft: session?._parkComposerDraft?.state || 'unread',
    lastClientDisconnectAt: 0,
    resumable: true,
    parkable: sessionPolicy(session).parkable,
    pinned: !!session?._lifecyclePinned,
    isActiveTab: false,
    isMru: false,
    hasBackgroundShell: false,
    isRestoring: false,
    recentNonStatusActivityAt: 0,
    lastActivatedAt: 0,
    lastFocusedAt: 0,
    lastMeaningfulActivityAt: Number(session?.lastMeaningfulActivityAt || 0),
    lastPtyOutputAt: Number(session?.lastPtyActivity || 0),
    cpuPct: 0,
    visibilityGraceUntil: 0,
    createdAt: Number(session?.createdAt || now),
    rssMB: Number(session?.rssMB || 0),
  };
}

// A pinned, live, idle Claude session whose composer reads `composerRow`. The composer verdict is
// the REAL lib/park-composer-draft.js read, over a one-row headless mirror, and the park decision
// is the REAL lib/session-lifecycle.js evaluateManualPark/evaluatePark.
function parkHarness({ composerRow = 'empty', session: sessionOver = {}, switchPoke } = {}) {
  const session = {
    id: 'sess-1', state: 'live', cmd: 'claude', cwd: '/tmp/proj',
    ptyProcess: { pid: 4321 }, resumable: true, liveStatus: 'idle', queueDepth: 0,
    createdAt: 1_000, lastMeaningfulActivityAt: 1_000, lastPtyActivity: 1_000, rssMB: 120,
    _lifecyclePinned: true, _launchPlanGeneration: 0,
    _claudeSessionId: 'agent-1', _providerResumeId: 'resume-1',
    jsonlPath: '/tmp/proj/sess.jsonl', _resumeTranscriptPath: '/tmp/proj/sess.jsonl',
    ...sessionOver,
  };
  const sessions = new Map([[session.id, session]]);
  const diagnostics = [];
  const placeholders = [];
  // Every session id a completed park poked the lead-model switch for.
  const switchPokes = [];
  // Every gate call, so a test can read the decision parkSession actually handed it.
  const gates = [];
  const rows = composerRow === 'text'
    ? [{ text: '> hello world', wrapped: false, dim: false }]
    : [{ text: '> ', wrapped: false, dim: false }];
  const transcriptRow = { state: 'plain', exists: true, size: 10, mtimeMs: 1_000, birthtimeMs: 1 };
  const deps = {
    SESSION_TRANSCRIPT_TRASH_ROOT: '/tmp/trash',
    _RESTORE_STORM_GRACE_MS: 1_000,
    _applyPersistedSnapshotToPlaceholder: () => {},
    _broadcastLifecyclePressureStatus: () => {},
    _codingSessionModelRuntime: null,
    _connectedLifecycleClientCount: () => 1,
    _createDeferredRestoreSession: (task) => {
      const placeholder = { id: task.session_id, _ptyCols: 80, _ptyRows: 24 };
      placeholders.push(placeholder);
      return placeholder;
    },
    _destroySession: async () => {},
    _dropDeferredRuntimeInputs: () => {},
    _getHeadlessRows: async () => rows,
    _heartbeatTokenPath: (s) => s.jsonlPath || '',
    // The faked exit resolves at once; a zero SIGTERM grace keeps parkSession's losing race timer
    // (8 s by default) from outliving the test, which a bundled run reports as a leaked handle.
    _lifecycleConfig: { ...lifecycleConfigFromEnv({}), parkTermGraceMs: 0 },
    _lifecycleDiagnostics: { recordPark: () => {} },
    _lifecycleJournalGate: (session, decision, configName) => { gates.push({ session, decision, configName }); return {}; },
    _lifecycleJournalHost: () => ({}),
    _lifecycleOrphanGroups: new Map(),
    _lifecyclePressure: { level: 'normal' },
    _lifecycleResumeTarget: () => 'resume-1',
    _lifecycleVisibilityGrace: new Map(),
    _liveLifecycleSessions: () => [session],
    _mainTranscriptReads: {
      statPaths: async (paths) => new Map(paths.map((p) => [p, transcriptRow])),
      prepareCodexLink: async () => { throw new Error('not a codex session'); },
    },
    _promoteDeferredRuntimeInputs: () => {},
    _readScrollbackSnapshotForRestoreAsync: async () => ({ fp: 'fp-1' }),
    _sampleLifecycleResources: () => ({}),
    _scheduleDeferredRestoreStart: () => {},
    _sessionLifecycleView: lifecycleView,
    _sessionResourceSampler: {
      sampleDescendants: async () => ({ descendantPids: [] }),
      sampleProcessGroup: async () => ({ pgid: 4321, rssMB: 0, procCount: 0, pids: [], survivorPids: [] }),
    },
    _signalLifecycleProcessGroup: () => true,
    _snapshotSessionScrollbackToFile: async () => true,
    _waitForLifecycleExit: () => Promise.resolve(),
    _writeLifecyclePty: () => {},
    _wsSend: () => {},
    agentSessionKernel: { forgetSession: () => {} },
    armParkFollowup: () => {},
    broadcastSessionList: () => {},
    broadcastToSession: () => {},
    canResumeAgent: () => true,
    cleanAutoApprovalBuffer: () => {},
    cleanIdleNotify: () => {},
    copyWorkerMarkers: () => {},
    createParkAttemptRecorder: () => () => false,
    dbModule: {
      getStartupTask: () => null, getDbPath: () => '/tmp/ctm.sqlite',
      updateSessionLastFootprint: async () => {},
    },
    detectAgentType: () => 'claude',
    drainDeferredInputs: () => ({ data: [], entries: [], stale: [] }),
    errorSink: { report: () => {} },
    evaluateManualPark,
    evaluatePark,
    getResumeSpec: () => ({ cmd: 'claude', args: ['--resume', 'resume-1'] }),
    getSession: (id) => sessions.get(id),
    matchesSessionModelParkPrecondition: () => true,
    // The switch handle the park pokes (production: server/init/14.js's configure seam). The
    // default records the call; a test may inject a throwing one to prove the poke is best-effort.
    notifyLeadModelSwitch: switchPoke
      ? (id) => { switchPokes.push(id); return switchPoke(id); }
      : (id) => { switchPokes.push(id); },
    parkedSessionMessage: () => 'parked',
    readComposerDraft,
    readRestoreFileFingerprint: async () => ({ state: 'file', size: 10, mtimeMs: 1_000 }),
    recordSessionDiagnostic: (id, event, detail) => diagnostics.push([id, event, detail]),
    restoreRuntime: { restoreProtectionUntil: () => 0 },
    resumeTranscriptPaths: (list) => [...new Set(list.flat().filter(Boolean))],
    sendDeferredRestoreStatus: () => {},
    sessionDiagnostics: { clear: () => {} },
    sessionInputAuthority: { observeProvider: () => {} },
    sessionPolicy,
    sessions,
    get _lastLifecycleRelief() { return null; },
    set _lastLifecycleRelief(value) { void value; },
    get _lifecycleOrphanEvents() { return 0; },
    set _lifecycleOrphanEvents(value) { void value; },
    get _restoreInProgress() { return false; },
    get _restoreCompletedAt() { return 0; },
  };
  configure(deps);
  return { session, sessions, diagnostics, placeholders, gates, switchPokes };
}

// ------------------------------------------------------------------ The park-time switch poke

test('a completed park pokes the lead-model switch for that session', async () => {
  const h = parkHarness();
  await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.deepEqual(h.switchPokes, ['sess-1'],
    'a parked session is idle by construction, so a request queued mid-turn fires here');
});

test('a throwing switch service never breaks the park', async () => {
  const h = parkHarness({ switchPoke: () => { throw new Error('switch service exploded'); } });
  const parked = await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(parked.ok, true, 'the poke is best-effort and must never break a park');
});

test('the real parkSession honours relaunch:true on a pinned session and still refuses a plain manual park', async () => {
  const h = parkHarness();

  // The same pinned, idle session, parked as a RELAUNCH: it reclaims nothing, so the pin is not a
  // refusal. This is the exact call the four relaunching call sites make.
  const relaunched = await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(relaunched.ok, true);
  assert.equal(relaunched.sessionId, 'sess-1');
  assert.equal(relaunched.reason, 'model');

  // A plain manual park (the Park button / a cap victim) is untouched: the pin still refuses it.
  const pinned = await parkSession('sess-1', { manual: true, reason: 'manual' });
  assert.equal(pinned.ok, false);
  assert.equal(pinned.code, 'session_protected');
  assert.equal(pinned.statusCode, 409);
  assert.ok(pinned.protections.includes('pinned'), `expected the pin in ${JSON.stringify(pinned.protections)}`);
});

test('a real composer draft still refuses the relaunch park, and reports `draft`, not `pinned`', async () => {
  const h = parkHarness({ composerRow: 'text' });
  assert.equal(h.session._parkComposerDraft, undefined, 'the verdict is read by the park itself');
  const refused = await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'session_protected');
  assert.equal(h.session._parkComposerDraft.state, 'text', 'the refusal came from the real composer read');
  assert.ok(refused.protections.includes('draft'));
  assert.equal(refused.protections.includes('pinned'), false, 'the pin was ignored, the draft was not');
});

test('the relaunch park carries the pin forward onto the placeholder', async () => {
  const h = parkHarness();
  await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(h.placeholders.length, 1);
  assert.equal(h.placeholders[0]._lifecyclePinned, true, 'a relaunch parks the pin WITH the session, it never clears it');
  assert.equal(h.session._lifecyclePinned, true);
});

// ------------------------------------------------------------------ Meta coverage

test('the policy table covers exactly the protections evaluatePark can emit', () => {
  const lifecycleSource = readLogicalSource(path.join(LIB, 'session-lifecycle.js'));
  const evaluateParkSource = extractFunctionSource(lifecycleSource, 'evaluatePark', {
    kind: 'function', sourcePath: path.join(LIB, 'session-lifecycle.js'),
  }).text;
  const emitted = new Set();
  for (const match of evaluateParkSource.matchAll(/protections\.push\('([^']+)'\)/g)) emitted.add(match[1]);
  assert.ok(emitted.size > 0, 'the extractor must actually see evaluatePark\'s pushes');
  assert.ok(emitted.has('pinned') && emitted.has('draft'), 'the two protections under test must be in the extract');
  assert.deepEqual([...emitted].sort(), Object.keys(RELAUNCH_PROTECTION_POLICY).sort());
});

test('both NON_TRANSIENT_PROTECTIONS holders are derived from the table, not hand-written', () => {
  const initSource = readLib('lead-model-switch/init/01.js');
  const opencodeSource = readLib('opencode-launch-model.js');
  assert.equal(/new Set\(\['pinned'/.test(initSource), false, 'lead-model-switch/init/01.js must not carry a literal pin set');
  assert.equal(/new Set\(\['pinned'/.test(opencodeSource), false, 'opencode-launch-model.js must not carry a literal pin set');
  assert.match(initSource, /RELAUNCH_REFUSING_PROTECTIONS/);
  assert.match(opencodeSource, /RELAUNCH_REFUSING_PROTECTIONS/);
});

// ------------------------------------------------------------------ The call sites

test('every relaunching park passes relaunch:true; the Park button does not', () => {
  const callSites = [
    ['lib/lead-model-switch/parts/02-create-lead.js', /park\(sessionId, \{ manual: true, relaunch: true, reason: 'model'/],
    ['lib/lead-model-switch-runtime.js', /parkSession\(sessionId, \{ manual: true, relaunch: true, reason: 'model-transition-source-recovery'/],
    ['lib/opencode-launch-model.js', /park\(id, \{ manual: true, relaunch: true, reason: 'model' \}\)/],
    ['server/parts/27-state-sync.js', /parkSession\(id, \{ manual: true, relaunch: true, reason: 'agent-bundle-drift' \}\)/],
  ];
  for (const [file, pattern] of callSites) {
    assert.match(readLogicalSource(path.join(__dirname, '..', file)), pattern, `${file} must pass relaunch: true`);
  }
  // The Park button is a plain manual park: a user Park of a pinned session is still refused.
  const lifecycleWs = readLogicalSource(path.join(LIB, 'ws', 'lifecycle.js'));
  assert.match(lifecycleWs, /parkSession\(msg\.id, \{ reason: 'manual', manual: true \}\)/);
  assert.equal(/relaunch/.test(lifecycleWs), false, 'the Park button must never set relaunch');
});

// ---------------------------------------------------------------- The decision-time gate
//
// A park journal row is
// written AFTER the park ran, so a write-time `_sessionLifecycleView` read describes post-park state: a
// real row showed lastPtyOutputAt 0.56 s before the park while the decision had seen 127 s of quiet. The
// gate now prefers the view the DECISION read, and reports the write-time read beside it.
//
// `_lifecycleJournalGate` lives in server/parts/26-record-lifecycle.js and reads two server globals, so it
// is sliced and run in a vm context exactly as tests/session-host-exit-policy.test.js reaches the
// same function. Fixtures use an obviously synthetic session id.

const RECORD_LIFECYCLE = readLogicalSource(path.join(__dirname, '..', 'server', 'parts', '26-record-lifecycle.js'));

function loadJournalGate() {
  const ctx = { console };
  vm.runInNewContext(
    extractFunctionSource(RECORD_LIFECYCLE, '_lifecycleJournalGate', { kind: 'function' }).text
      + '\nthis._fn = _lifecycleJournalGate;',
    ctx,
  );
  return ctx;
}

function journalGateCtx(writeView, lease = null) {
  const ctx = loadJournalGate();
  ctx._sessionLifecycleView = () => writeView;
  ctx._lifecycleBackgroundLease = () => lease;
  return ctx;
}

const SYNTHETIC_SESSION = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
const T0 = 1_795_037_300_000; // the decision-time last-output stamp
const T1 = 1_795_037_455_655; // the write-time read, 155 s later

test('the gate reports the decision-time view, with the write-time read beside it', () => {
  const ctx = journalGateCtx({
    cpuPct: 9.9, lastPtyOutputAt: T1, isActiveTab: false, visibilityGraceUntil: 0, liveStatus: 'running',
  });
  const gate = ctx._fn(SYNTHETIC_SESSION, {
    eligible: true, protections: [], idleMs: 423_114, trueIdleMs: 127_426,
    view: {
      at: '2026-11-18T21:30:56.214Z', lastPtyOutputAt: T0, cpuPct: 4.6,
      isActiveTab: true, visibilityGraceUntil: 77, liveStatus: 'idle',
    },
  }, 'manual');

  assert.notEqual(T0, T1, 'the fixture must actually differ between the two moments');
  assert.equal(gate.lastPtyOutputAt, T0, 'the decision-time stamp wins, not the post-park read');
  assert.equal(gate.atWrite.lastPtyOutputAt, T1, 'the write-time read stays visible');
  assert.equal(gate.decidedAt, '2026-11-18T21:30:56.214Z');
  assert.equal(gate.cpuPct, 4.6);
  assert.equal(gate.isActiveTab, true);
  assert.equal(gate.visibilityGraceUntil, 77);
  assert.equal(gate.liveStatus, 'idle');
  assert.equal(gate.idleMs, 423_114, 'the decision fields are untouched');
  assert.equal(gate.trueIdleMs, 127_426);
});

test('no decision, or a decision without view, keeps exactly the ten pre-existing keys', () => {
  const writeView = { cpuPct: 4, lastPtyOutputAt: 5, isActiveTab: true, visibilityGraceUntil: 6, liveStatus: 'idle' };
  const lease = { shells: 1, tasks: 0, firstSeenAt: 7, renewedAt: 8, expiresAt: 9, renewals: 3, capCrossed: 0 };
  const today = {
    protections: ['pinned'], idleMs: 100, trueIdleMs: 90, cpuPct: 4, lastPtyOutputAt: 5,
    isActiveTab: true, visibilityGraceUntil: 6, liveStatus: 'idle', config: 'idle', background: lease,
  };
  const keys = [
    'protections', 'idleMs', 'trueIdleMs', 'cpuPct', 'lastPtyOutputAt', 'isActiveTab',
    'visibilityGraceUntil', 'liveStatus', 'config', 'background',
  ];

  const noDecision = journalGateCtx(writeView, lease)._fn(SYNTHETIC_SESSION, undefined, 'idle');
  assert.deepEqual(Object.keys(noDecision), keys, 'key order is unchanged');
  assert.equal('decidedAt' in noDecision, false);
  assert.equal('atWrite' in noDecision, false);
  assert.deepEqual(JSON.parse(JSON.stringify(noDecision)),
    { ...today, protections: [], idleMs: 0, trueIdleMs: 0 });

  const nullView = journalGateCtx(writeView, lease)._fn(SYNTHETIC_SESSION, { view: null, protections: ['pinned'], idleMs: 100, trueIdleMs: 90 }, 'idle');
  assert.deepEqual(JSON.parse(JSON.stringify(nullView)), today, 'a view-less decision is byte-identical to today');

  const withDecision = journalGateCtx(writeView, lease)._fn(SYNTHETIC_SESSION, { protections: ['pinned'], idleMs: 100, trueIdleMs: 90 }, 'idle');
  assert.deepEqual(JSON.parse(JSON.stringify(withDecision)), today);
  assert.equal('decidedAt' in withDecision, false);
  assert.equal('atWrite' in withDecision, false);

  // A null session still round-trips an empty write view (no session => nothing to re-read).
  const nullSession = journalGateCtx(writeView, null)._fn(null, undefined, 'cap');
  assert.equal(nullSession.cpuPct, 0);
  assert.equal(nullSession.lastPtyOutputAt, 0);
  assert.equal(nullSession.background, null);
  assert.equal('decidedAt' in nullSession, false);
});

test('parkDecision carries its own journal view on the manual, relaunch and automatic branches', async () => {
  // manual: refused by the pin, and the decision still reaches the gate
  const manual = parkHarness({ session: { lastPtyActivity: 555_000 } });
  const refused = await parkSession('sess-1', { manual: true, reason: 'manual' });
  assert.equal(refused.code, 'session_protected');
  assert.equal(manual.gates.length, 1);
  assert.equal(manual.gates[0].configName, 'manual');
  assert.deepEqual(manual.gates[0].decision.protections, ['pinned'], 'eligibility/protections stay the evaluator\'s');
  assert.equal(manual.gates[0].decision.eligible, false);
  assert.equal(manual.gates[0].decision.view.lastPtyOutputAt, 555_000, 'the view is the one the evaluator read');
  assert.equal(manual.gates[0].decision.view.liveStatus, 'idle');
  assert.equal(typeof manual.gates[0].decision.view.at, 'number');

  // relaunch: succeeds, and its decision carries the same view
  const relaunch = parkHarness({ session: { lastPtyActivity: 666_000 } });
  const relaunched = await parkSession('sess-1', { manual: true, relaunch: true, reason: 'model' });
  assert.equal(relaunched.ok, true);
  assert.equal(relaunch.gates.length, 1);
  assert.equal(relaunch.gates[0].decision.view.lastPtyOutputAt, 666_000);
  assert.equal(relaunch.gates[0].decision.eligible, true, 'applyRelaunchPolicy\'s result is spread, not replaced');
  assert.deepEqual(relaunch.gates[0].decision.ignored, ['pinned']);

  // automatic: the evaluatePark branch (no manual, no prewarmExpiry)
  const automatic = parkHarness({ session: { lastPtyActivity: 777_000 } });
  await parkSession('sess-1', { reason: 'idle' });
  assert.equal(automatic.gates.length, 1);
  assert.equal(automatic.gates[0].configName, 'idle');
  assert.equal(automatic.gates[0].decision.view.lastPtyOutputAt, 777_000);
  assert.ok(Array.isArray(automatic.gates[0].decision.protections), 'the automatic decision is still an evaluatePark result');
});
