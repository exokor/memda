'use strict';

// Findings that need server.js functions run against the real status
// bindings. server.js functions are sliced out of the source with stubs for their free identifiers (the house pattern,
// see tests/live-status-deferred-verdict.test.js); the ledger, runtime bindings, wait-state classifier and the
// generation-scoped fingerprint map are the real modules.
//   Clear paths drop the wait fingerprint; reconcile re-raises a card that is still on screen
//   Ready composer resolves an `unknown` ledger; a live terminal gets a settled idle probe
//   hook-raised wait sets the server fields and a keypress clears it in the same tick
//   time-driven transitions need no browser; an interrupting turn is projected every heartbeat
//   Keepalive survives a failing read pool
//   Input evidence stamped at record time
//   A deferred exit never leaves Needs you
//   Stall side state follows the ledger
//   The wait sweep runs (capped) under load shedding
//   Memory-pressure banner refresh on ledger changes
//   A quiet authoritative open turn joins the settled-viewport idle probe
//   Viewer-provoked output never clears a wait; a wait with no turn open is close evidence

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource } = require('./helpers/source-slice');
const { createBroadcastPayloadSerializer } = require('../lib/broadcast-serialize');
const rt = require('../lib/session-status-runtime');
const { EVIDENCE } = require('../lib/session-status-ledger');
const { evaluateWaitState, shouldClearWaitCard, shouldSupersedeEscalation } = require('../lib/wait-state');
const { createGenerationScopedMap } = require('../lib/generation-scoped-map');

// The extraction moved _handleInputPrepared/_recordAcceptedInteractiveInputForAnalysis VERBATIM out of
// server.js into lib/terminal-input-prepared.js, and a second extraction moved checkIdleNotify + its four
// private helpers VERBATIM out of server.js into lib/idle-notify.js, so their bodies read
// server.js bindings as `_deps.<name>`; append both modules with that seam prefix stripped (same
// convention as the earlier extraction).
const SERVER_SRC = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '')
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');

function slice(name, sandbox) {
  const src = extractFunctionSource(SERVER_SRC, name, { kind: 'function' }).text;
  vm.runInContext(`${src}\nthis.${name} = ${name};`, sandbox);
  return sandbox[name];
}

const APPROVAL_FRAME = [
  'Do you want to make this edit to server.js?',
  '❯ 1. Yes',
  '  2. No, and tell Claude what to do differently',
  'Press enter to confirm',
].join('\n');
const BUSY_FRAME = ['✻ Cooking… (12s · ↓ 1.2k tokens)', '', '> ', '  esc to interrupt'].join('\n');
const IDLE_FRAME = ['Done. The change is in.', '', '> '].join('\n');

// A world with the real bindings + a sandbox that runs the sliced server functions.
function world({ providerId = 'claude-code', shedding = false, isLive = true } = {}) {
  const diag = [];
  const broadcasts = [];
  const sessions = new Map();
  const waitFp = createGenerationScopedMap();
  const state = { viewport: APPROVAL_FRAME, shedding, statusChanges: 0, now: null, fired: [], requested: [] };
  const session = {
    id: 's1', type: 'pty', ptyProcess: isLive ? {} : null, cmd: 'claude', _providerId: providerId,
    lastPtyActivity: Date.now() - 30_000, _launchPlanGeneration: 1,
  };
  sessions.set(session.id, session);
  const sandbox = vm.createContext({
    console, Math, Promise, setTimeout, clearTimeout, sessions, session,
    Date: { now: () => (state.now == null ? Date.now() : state.now) }, // fake clock for the reconcile/idle slices (state.now)
    _isLiveTerminalSession: (s) => !!s.ptyProcess,
    _hookApprovalPark: new Map(),
    RECONCILE_QUIET_MS: 1200, RECONCILE_STALE_IDLE_MS: 60000,
    _sessionLaunchGeneration: () => 1,
    _stampRaisedScreen: () => {}, // stuck-screen stamp (bookkeeping; not under test here)
    _getHeadlessViewportText: async () => state.viewport,
    _providerActivelyGenerating: (s, text) => /esc to interrupt/.test(String(text)) && /…/.test(String(text)),
    _providerIdFromCmd: () => providerId,
    evaluateWaitState, shouldClearWaitCard, shouldSupersedeEscalation,
    // reconcileSessionWaitState asks the provider's own detector whether the live screen is
    // the codex hook-consent menu before any resume-summary auto-answer (same seam server.js uses).
    getStateDetector,
    stripAnsi: (x) => String(x),
    idleNotifyState: new Map(),
    _promptIntentEnabled: () => false,
    _resumeSummaryDefaultMode: () => 'ask',
    _handleApprovalDetection: () => {},
    _markTerminalLifecycleChanged: () => {},
    _deriveApprovalBannerLabel: () => 'edit',
    recordSessionDiagnostic: (id, kind, payload) => diag.push({ kind, payload }),
    broadcastToAll: (m) => broadcasts.push(m),
    _settleShadowRuntimeApproval: () => {},
    publishApprovalAttention: () => {},
    _underTransientLoadSurge: () => state.shedding,
    buildSlicedPayloads: async (ids, fn) => ids.map((id) => fn(id)),
    _BROADCAST_BUILD_SLICE_MS: 8,
    _perfTracker: { runSyncProbed: (n, fn) => fn() },
    autoApprovalBuffers: new Map(),
    statusRuntime: rt,
    terminalChoice: { extractTerminalChoice: () => null },
    promptIntent: {},
    restoreRuntime: { clearRestoreState: () => {} },
    _clearRestoreInterruption: () => {},
    telemetryReceiver: { hasAuthoritativeSource: () => false },
    _reconcileWaitStateSweepInFlight: false,
    // The one clearer `_clearWaitCard`
    // (server/parts/30-wait-state.js) now marks the owner-ask outbox dirty, and the composed logical
    // source flattens `S.<field>` to the bare name. This world runs no outbox store — the same shape
    // as a machine with the owner-ask flag off — so the free identifier is null here; leaving it out
    // made every clear throw ReferenceError.
    ownerAskOutbox: null,
    // The reconcile raise stores its label through
    // `_setReconciledWaitLabel`, and every wait-clear site drops the inbox menu through
    // `_clearChoiceMenu`. Both are flat in the composed source, so the slice needs them named here --
    // leaving them out made the raise (and every clear) throw ReferenceError. This world's
    // `terminalChoice.extractTerminalChoice` yields no menu, so the captured menu is always null and
    // the two stubs are what the real helpers do to the fields the assertions read.
    _detectDialogWait: () => null, // reconcile's generic-dialog read
    // reconcile's ONE blocking-wait read — the generic dialog
    // first, then the lane menu. This file evaluates reconcileSessionWaitState alone, so the
    // module-scope helper it reaches is stubbed the same way _detectDialogWait is.
    _blockingWaitFor: () => null,
    _setReconciledWaitLabel: (s, label) => { s._waitingForInputMessage = label || ''; s._waitingForInputChoice = null; },
    _clearChoiceMenu: (s) => { if (s) s._waitingForInputChoice = null; },
  });
  sandbox._waitStateGet = (id, s) => waitFp.get(id, 1);
  sandbox._waitStateSet = (id, s, v) => waitFp.set(id, 1, v);
  sandbox._waitStateDelete = (id) => waitFp.deleteGeneration(id, 1);
  const b = rt.createBindings({
    providerIdForSession: () => providerId,
    recordDiagnostic: (id, kind, payload) => diag.push({ kind, payload }),
    markHeartbeatDirty: () => {}, wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false,
    markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {},
    stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: (s) => !!s.ptyProcess,
    hasPendingWake: () => false, fsp: null,
    dropWaitFingerprint: (s) => sandbox._waitStateDelete(s.id, s),
    clearWaitFields: (s) => sandbox._clearServerWaitingForInput(s.id, s),
    onVerdictStatus: (id, st) => { state.fired.push(st); state.statusChanges += 1; },
    nowMs: () => (state.now == null ? Date.now() : state.now),
    isBlockingWaitReason: (r) => ['approval', 'choice', 'plan'].includes(String(r)),
    // The scheduler's evaluation dep (server.js `evaluateWait`); its timers are inert here: these tests drive evaluations by chunks and sweeps.
    evaluateWait: (id, opts) => { state.evalCount = (state.evalCount || 0) + 1; const p = sandbox.reconcileSessionWaitState(id, opts); state.requested.push(p); return p; },
    setTimer: () => ({}), clearTimer: () => {},
    probeIdle: (s) => { state.probed = (state.probed || 0) + 1; if (state.probeFn) state.probeFn(s); },
  });
  sandbox._statusBindings = b;
  // reconcile and the wait-card clears route the label and inbox menu through these
  // helpers (server/parts/30-wait-state.js); the menu parser itself is pinned by owner-asks-choice.test.js.
  slice('_clearChoiceMenu', sandbox);
  slice('_setReconciledWaitLabel', sandbox);
  sandbox._captureChoiceMenu = () => null;
  sandbox._recordWaitCleared = b.recordWaitCleared;
  sandbox._clearServerWaitingForInput = (id, s) => { b.recordWaitCleared(s, 'wait-cleared'); Object.assign(s, { _waitingForInput: false, _waitingForInputReason: '', _waitingForInputMessage: '', _waitingForInputAt: 0 }); };
  sandbox._statusLedgerVerdict = b.verdictFor;
  sandbox._markServerSessionTurnClosed = (s, ts, source) => {
    const ev = rt.closeEventForSource(source, { isBlockingWait: () => true });
    if (ev) b.recordEvidence(s, ev.kind, ts, source, ev.meta);
  };
  sandbox._markServerSessionTurnEvidence = (s, ts, source) => b.recordEvidence(s, EVIDENCE.AGENT_BUSY_LINE, ts, source);
  return { sandbox, session, b, diag, broadcasts, state, waitFp, sessions };
}

// The PTY handler's relevant lines (lib/session-create/response.js): a chunk stamps lastPtyActivity itself and a busy chunk on a
// session with wait fields calls _markServerSessionResumedFromPty. Tests never back-date lastPtyActivity by hand.
function fns(w) {
  const reconcile = slice('reconcileSessionWaitState', w.sandbox);
  w.sandbox.reconcileSessionWaitState = reconcile;
  slice('_clearWaitCard', w.sandbox);
  const resumed = slice('_markServerSessionResumedFromPty', w.sandbox);
  const sweep = slice('_runReconcileWaitStateSweep', w.sandbox);
  const settle = async () => { while (w.state.requested.length) await w.state.requested.shift(); };
  const chunk = async (busy = true) => {
    const t = w.state.now == null ? Date.now() : w.state.now;
    if (busy && w.session._waitingForInput) resumed('s1', w.session, 'claude-code-busy-status');
    w.session.lastPtyActivity = t;
    await settle();
  };
  return { reconcile, resumed, sweep, chunk, settle };
}
const CARD_OVER_SPINNER = `${APPROVAL_FRAME}\n✻ Cooking… (12s · ↓ 1.2k tokens)\n  esc to interrupt`;
const SPINNER_ONLY = '✻ Cooking… (12s · ↓ 1.2k tokens)\n\n> \n  esc to interrupt';

async function raiseFromScreen(w, f) {
  w.state.now = 1_000_000;
  w.session.lastPtyActivity = w.state.now - 30_000;
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, w.state.now - 40_000, 'hook-start');
  w.state.viewport = APPROVAL_FRAME;
  await f.reconcile('s1');
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you');
}

test('a spinner painting continuously over a live card for 5 sweeps keeps needs_you, no re-raise, exactly one waiting_input on the bus', async () => {
  const w = world();
  const f = fns(w);
  await raiseFromScreen(w, f);
  w.state.viewport = CARD_OVER_SPINNER;
  for (let i = 0; i < 5; i += 1) {
    w.state.now += 600;
    await f.chunk();
    await f.sweep();
    assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you', `sweep ${i}`);
    assert.equal(w.session._waitingForInput, true);
  }
  assert.equal(w.diag.filter((d) => d.kind === 'status-wait-reraised').length, 0);
  assert.equal(w.state.fired.filter((x) => x === 'needs_you').length, 1, 'one bus waiting_input');
  assert.equal(w.state.fired.filter((x) => x === 'running').length, 1, 'only the turn start');
  assert.ok(w.waitFp.get('s1', 1), 'fingerprint kept');
  assert.equal(w.broadcasts.filter((m) => m.type === 'session-resumed').length, 0, 'no session-resumed to clients');
  assert.equal(w.broadcasts.filter((m) => m.type === 'waiting-for-input').length, 1, 'one alert-sound message');
});

test('the same under forced load shedding (the chunk requests the reconcile itself; the shed sweep also selects the session)', async () => {
  const w = world({ shedding: true });
  const f = fns(w);
  await raiseFromScreen(w, f);
  w.state.viewport = CARD_OVER_SPINNER;
  for (let i = 0; i < 5; i += 1) {
    w.state.now += 1100; // past the 1 s request coalescing window
    await f.chunk();
    await f.sweep();
    assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you', `sweep ${i}`);
  }
  assert.ok(w.state.fired.filter((x) => x === 'needs_you').length === 1);
  assert.equal(w.diag.filter((d) => d.kind === 'status-wait-reraised').length, 0);
  // Request coalescing: several chunks inside one second ask for one evaluation (the scheduler's lead gap).
  w.state.now += 1100;
  const before = w.state.evalCount;
  await f.chunk(); await f.chunk(); await f.chunk();
  assert.equal(w.state.evalCount - before, 1);
});

test('a card answered by keystroke leaves needs_you in the same tick', async () => {
  const w = world();
  const f = fns(w);
  await raiseFromScreen(w, f);
  w.state.viewport = CARD_OVER_SPINNER;
  await f.chunk();
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you');
  const at = Date.now();
  w.b.recordWaitCleared(w.session, 'wait-cleared');
  w.b.recordEvidence(w.session, EVIDENCE.USER_INPUT, at + 1, 'terminal-input', { resolvesWait: true });
  assert.notEqual(w.b.verdictFor(w.session, at + 1).status, 'needs_you');
  assert.equal(w.session._waitFieldsFromHook, false);
});

test('a card that vanishes while the spinner paints is cleared after two evaluations 500 ms apart, not one (torn frame)', async () => {
  const w = world();
  const f = fns(w);
  await raiseFromScreen(w, f);
  w.state.viewport = SPINNER_ONLY;
  w.state.now += 600;
  await f.chunk();
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you', 'one absent evaluation is not enough');
  w.state.viewport = CARD_OVER_SPINNER; // the torn frame shows the card again: the count restarts
  w.state.now += 1100;
  await f.chunk();
  w.state.viewport = SPINNER_ONLY;
  w.state.now += 1100;
  await f.chunk();
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you');
  w.state.now += 1100;
  await f.chunk();
  assert.notEqual(w.b.verdictFor(w.session, w.state.now).status, 'needs_you', 'second consecutive absence clears');
  assert.equal(w.session._waitingForInput, false);
});

test('a hook-only wait + a busy chunk + a frame the scrape does not recognise stays needs_you', async () => {
  const w = world();
  const f = fns(w);
  w.state.now = 2_000_000;
  w.session.lastPtyActivity = w.state.now - 30_000;
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, w.state.now - 40_000, 'hook-start');
  const typed = { kind: EVIDENCE.AGENT_WAITING, source: 'hook-notification', meta: { kind: 'approval', blocking: true } };
  rt.recordTypedStatus(w.b.ledgerFor(w.session), typed, w.state.now - 1000);
  w.b.syncWaitFields(w.session, typed, w.state.now - 1000);
  w.state.viewport = 'some text the scrape does not recognise';
  for (let i = 0; i < 3; i += 1) {
    w.state.now += 1100;
    await f.chunk();
    await f.sweep();
  }
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you');
  assert.equal(w.session._waitingForInput, true);
  // ...and it still clears on a named clearer: turn end.
  const stop = { kind: EVIDENCE.AGENT_TURN_END, source: 'hook-stop', meta: {} };
  rt.recordTypedStatus(w.b.ledgerFor(w.session), stop, w.state.now);
  w.b.syncWaitFields(w.session, stop, w.state.now);
  assert.equal(w.session._waitingForInput, false);
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'idle');
});

test('non-blocking input waits still clear on a busy chunk; a plan/approval never does', async () => {
  const w = world();
  const f = fns(w);
  w.state.now = 3_000_000;
  w.session._waitingForInput = true;
  w.session._waitingForInputReason = 'input';
  f.resumed('s1', w.session, 'claude-code-busy-status');
  assert.equal(w.session._waitingForInput, false, 'input wait cleared as before');
  w.session._waitingForInput = true;
  w.session._waitingForInputReason = 'plan';
  f.resumed('s1', w.session, 'claude-code-busy-status');
  assert.equal(w.session._waitingForInput, true, 'plan wait kept');
  assert.equal(w.state.requested.length, 1, 'and one reconcile was requested');
  await f.settle();
});

test('a cleared wait whose card is still on screen is re-raised by the next settled frame (fingerprint dropped with the clear)', async () => {
  const w = world();
  const f = fns(w);
  await raiseFromScreen(w, f);
  // The approver decision (an approved-then-still-painted card) clears fields, ledger wait and, through the clear, the fingerprint.
  w.b.recordWaitCleared(w.session, 'approver-decision');
  Object.assign(w.session, { _waitingForInput: false, _waitingForInputReason: '' });
  assert.equal(w.waitFp.get('s1', 1), undefined, 'the clear dropped the fingerprint');
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'running');
  w.session.lastPtyActivity = w.state.now; // the last chunk
  w.state.now += 5000; // settled
  await f.reconcile('s1');
  assert.equal(w.session._waitingForInput, true, 'card re-raised');
  assert.equal(w.b.verdictFor(w.session, w.state.now).status, 'needs_you');
  const reraised = w.diag.filter((d) => d.kind === 'status-wait-reraised');
  assert.equal(reraised.length, 1);
  assert.equal(reraised[0].payload.clearSource, 'approver-decision');
});

test('shedSweepIds also selects a session whose wait was cleared in the last 30 s', () => {
  const now = 1_000_000;
  const m = new Map([['a', { id: 'a', type: 'pty', _waitClearedAt: now - 10_000 }], ['b', { id: 'b', type: 'pty', _waitClearedAt: now - 40_000 }]]);
  assert.deepEqual(rt.shedSweepIds(m, new Map(), 4, now), ['a']);
});

test('a composer rejected only by the age rule re-arms the idle timer; the verdict is idle by 6 s with no further output', async () => {
  const w = world();
  const timers = [];
  const sandbox = w.sandbox;
  sandbox.setTimeout = (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; };
  sandbox.clearTimeout = () => {};
  Object.assign(sandbox, {
    _suppressCtmUiRefreshActivity: () => false,
    restoreRuntime: { restoreActivitySuppressed: () => false, clearRestoreState: () => {} },
    _isActivePtyChunk: () => false, _isStatusOnlyPtyChunk: () => false, _suppressionReplay: { armPromptReplay: () => {} },
    _getHeadlessViewportRead: async () => ({ ok: true, text: IDLE_FRAME }),
    _markBackgroundAgentsEvidence: () => {},
    _idlePromptDetections: () => [{ reason: 'finished', source: 'provider-ready-composer' }],
    _prioritizeIdlePromptDetections: (d) => d,
    _composerMayClose: w.b.composerMayClose, IDLE_NOTIFY_DELAY_MS: 5000, sessionPolicy: require('../lib/session-class').sessionPolicy, _scheduleBranchRecheck: () => {}, STATUS_EVIDENCE: EVIDENCE,
  });
  sandbox._markServerSessionTurnClosed = (s, ts, source) => w.b.recordEvidence(s, EVIDENCE.AGENT_READY_COMPOSER, ts, source);
  const check = slice('checkIdleNotify', sandbox);
  const T = 5_000_000;
  w.state.now = T;
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, T - 200, 'hook-start');
  check('s1', w.session, '', 250);
  await timers.shift().fn(); // the composer at 200 ms of age: rejected by the rule
  assert.equal(w.b.verdictFor(w.session, T).status, 'running');
  assert.equal(timers.length, 1, 'the idle timer was re-armed');
  assert.equal(timers[0].ms, 5050, 'submitLeaseMs - age + 250');
  w.state.now = T + 5050;
  await timers.shift().fn();
  assert.equal(w.b.verdictFor(w.session, T + 6000).status, 'idle', 'idle by 6 s');
  assert.equal(timers.length, 0, 'closed: nothing re-armed');
  // A rejection for any other reason (a wait) re-arms nothing.
  const w2 = world();
  w2.b.recordEvidence(w2.session, EVIDENCE.AGENT_TURN_START, T - 200, 'hook-start');
  w2.session._waitingForInput = true;
  assert.equal(w2.b.composerRetryMs(w2.session, T, false), 0);
});

test('the hook-owned flag is reset wherever the fields are zeroed; a later screen wait survives a hook turn end', () => {
  const w = world();
  const t = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t - 5000, 'hook-start');
  const typed = { kind: EVIDENCE.AGENT_WAITING, source: 'hook-notification', meta: { kind: 'approval', blocking: true } };
  rt.recordTypedStatus(w.b.ledgerFor(w.session), typed, t - 4000);
  w.b.syncWaitFields(w.session, typed, t - 4000);
  assert.equal(w.session._waitFieldsFromHook, true);
  w.b.recordWaitCleared(w.session, 'wait-cleared'); // the user's keystroke / reconcile / busy-chunk clear
  Object.assign(w.session, { _waitingForInput: false });
  assert.equal(w.session._waitFieldsFromHook, false);
  // A screen-raised plan wait, then a hook turn end: not the hook's to clear.
  Object.assign(w.session, { _waitingForInput: true, _waitingForInputReason: 'plan' });
  const stop = { kind: EVIDENCE.AGENT_TURN_END, source: 'hook-stop', meta: {} };
  assert.equal(w.b.syncWaitFields(w.session, stop, t), false);
  assert.equal(w.session._waitingForInput, true);
  assert.match(SERVER_SRC, /session\._waitingForInputAt = 0;\n\s*session\._waitFieldsFromHook = false;/);
});

test('a cursor session idle at +55 s is not re-opened by a 60 s sample covering the work; an authoritative session with a background child stays idle after the lease', () => {
  const mk = (providerId) => rt.createBindings({
    providerIdForSession: () => providerId, recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null, processEvidence: true,
  });
  const t0 = 10_000_000;
  const c = mk('cursor');
  const cs = { id: 'c', type: 'pty' };
  c.recordEvidence(cs, EVIDENCE.AGENT_TURN_END, t0 - 1000, 'x');
  c.recordEvidence(cs, EVIDENCE.AGENT_BUSY_LINE, t0, 'pty');
  assert.equal(c.verdictFor(cs, t0 + 55_000).status, 'idle');
  c.applyCpuSample(cs, { cpuTimeDeltaMs: 4000, intervalMs: 60_000, sampledAt: t0 + 55_000 });
  assert.equal(c.verdictFor(cs, t0 + 55_100).status, 'idle', 'the interval began before the lease ended');
  c.applyCpuSample(cs, { cpuTimeDeltaMs: 4000, intervalMs: 10_000, sampledAt: t0 + 70_000 });
  assert.equal(c.verdictFor(cs, t0 + 70_100).status, 'running', 'a sample wholly after the lease still opens for a non-authoritative provider');

  const a = mk('claude-code');
  const as = { id: 'a', type: 'pty' };
  a.recordEvidence(as, EVIDENCE.AGENT_TURN_START, t0 - 5000, 'hook-start');
  a.recordEvidence(as, EVIDENCE.AGENT_TURN_END, t0, 'hook-stop');
  a.recordEvidence(as, EVIDENCE.AGENT_TRANSCRIPT_GROWTH, t0 + 2000, 'transcript-growth'); // one subagent record
  assert.equal(a.verdictFor(as, t0 + 3000).reason, 'probable:transcript-growth');
  for (let t = t0 + 10_000; t <= t0 + 300_000; t += 10_000) a.applyCpuSample(as, { cpuTimeDeltaMs: 600, intervalMs: 10_000, sampledAt: t });
  assert.equal(a.verdictFor(as, t0 + 17_100).status, 'idle', 'idle after the 15 s lease');
  assert.equal(a.verdictFor(as, t0 + 300_000).status, 'idle');
  assert.equal(as._statusLedger.lastCpuActiveAt, 0, 'and it never held the 10 s sampling lane');
});

test('the unknown probe backs off to 60 s after three unanswered probes and resets when the verdict leaves unknown', () => {
  const w = world();
  const t = 20_000_000;
  const probes = () => w.state.probed || 0;
  for (const dt of [0, 10_000, 20_000]) w.b.timeDrivenTick([w.session], t + dt);
  assert.equal(probes(), 3);
  w.b.timeDrivenTick([w.session], t + 30_000);
  w.b.timeDrivenTick([w.session], t + 70_000);
  assert.equal(probes(), 3, 'backed off: not at +10 s or +50 s after the third probe');
  w.b.timeDrivenTick([w.session], t + 80_000);
  assert.equal(probes(), 4, 'every 60 s now');
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_READY_COMPOSER, t + 81_000, 'ready-composer');
  w.b.timeDrivenTick([w.session], t + 82_000);
  assert.equal(w.session._statusIdleProbes, 0, 'reset once the verdict left unknown');
});

test('a deferred placeholder holds no wait fields after its exit is recorded; every list row carries the server clock', () => {
  const w = world();
  const t = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t - 5000, 'hook-start');
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_WAITING, t - 4000, 'approval-detected', { kind: 'approval', blocking: true });
  Object.assign(w.session, { _waitingForInput: true, _waitingForInputReason: 'approval', _restoreDeferred: true });
  w.sandbox._markServerSessionTurnClosed(w.session, t, 'session-exit');
  assert.equal(w.session._waitingForInput, false);
  assert.match(SERVER_SRC, /\n    liveStatusAt: now,\n/);
});

test('the stamp is behavioural: a wait raised during the suppression await is cleared by the keystroke recorded afterwards', () => {
  const w = world();
  const t = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t - 100, 'hook-start');
  const preAwait = t;
  const waitAt = t + 50; // raised by the approver while the input handler awaited the suppression promise
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_WAITING, waitAt, 'approval-detected', { kind: 'approval', blocking: true });
  w.b.recordEvidence(w.session, EVIDENCE.USER_INPUT, preAwait, 'terminal-input', { resolvesWait: true });
  assert.equal(w.b.verdictFor(w.session, waitAt + 10).status, 'needs_you', 'the pre-await stamp (the old code) cannot clear it');
  w.b.recordEvidence(w.session, EVIDENCE.USER_INPUT, waitAt + 20, 'terminal-input', { resolvesWait: true }); // stamped at record time (the fix)
  assert.notEqual(w.b.verdictFor(w.session, waitAt + 20).status, 'needs_you');
  // The handler stamps with the call-time clock, not the value captured before the await.
  assert.match(SERVER_SRC, /STATUS_EVIDENCE\.USER_INPUT\),?\n\s*Date\.now\(\),/);
});
test('a re-raise later than 30 s after the clear is not reported', async () => {
  const w = world();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, Date.now() - 100_000, 'hook-start');
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_WAITING, Date.now() - 90_000, 'x', { kind: 'approval', blocking: true });
  w.session._waitingForInput = true;
  w.b.recordWaitCleared(w.session, 'x');
  w.session._waitClearedAt = Date.now() - 31_000;
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_WAITING, Date.now(), 'reconcile:approval', { kind: 'approval', blocking: true });
  assert.equal(w.diag.filter((d) => d.kind === 'status-wait-reraised').length, 0);
});

test('every server clear site funnels through the runtime clear (the fingerprint drop lives in one place)', () => {
  const runtimeSrc = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-status-runtime.js'), 'utf8');
  assert.match(runtimeSrc, /d\.dropWaitFingerprint\(session\)/);
  assert.match(SERVER_SRC, /dropWaitFingerprint: \(s\) => _waitStateDelete\(s\.id, s\)/);
  // plan-decision clear (lib/session-create/attachment.js) uses the same injected _recordWaitCleared.
  const att = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'attachment.js'), 'utf8');
  assert.match(att, /_recordWaitCleared\(runtime\.session/);
});

test('a hook-raised wait sets the server fields; the keypress that answers it leaves needs_you in the same tick; a turn boundary retires hook-owned fields', () => {
  const w = world();
  const inputMayResolve = slice('_inputMayResolveWaiting', w.sandbox);
  const t0 = Date.now() - 5000;
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  const typed = { kind: EVIDENCE.AGENT_WAITING, source: 'hook-notification', meta: { kind: 'approval', blocking: true, notificationType: 'permission_prompt', message: 'Claude needs your permission to use Bash' } };
  rt.recordTypedStatus(w.b.ledgerFor(w.session), typed, t0 + 1000);
  assert.equal(w.b.syncWaitFields(w.session, typed, t0 + 1000), true);
  assert.equal(w.session._waitingForInput, true);
  assert.equal(w.session._waitingForInputReason, 'approval');
  assert.equal(w.session._waitingForInputMessage, 'Claude needs your permission to use Bash');
  assert.equal(w.b.verdictFor(w.session).status, 'needs_you');
  assert.equal(inputMayResolve('1', w.session), true, '_inputMayResolveWaiting now sees the wait');

  // The user presses 1: recordWaitCleared (fields set) + USER_INPUT{resolvesWait} in the same tick.
  const now = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.USER_INPUT, now, 'terminal-input', { resolvesWait: true });
  assert.notEqual(w.b.verdictFor(w.session, now).status, 'needs_you');
  assert.equal(w.b.verdictFor(w.session, now).status, 'running');

  // recordWaitCleared acts when the LEDGER holds the wait even though the fields never were set.
  const w2 = world();
  w2.b.recordEvidence(w2.session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  w2.b.recordEvidence(w2.session, EVIDENCE.AGENT_WAITING, t0 + 1, 'hook-notification', { kind: 'approval', blocking: true });
  assert.equal(w2.session._waitingForInput, undefined);
  assert.ok(w2.b.recordWaitCleared(w2.session, 'auto-approver'));
  assert.equal(w2.b.verdictFor(w2.session).status, 'running');

  // Fields the hook raised end with the next turn boundary (like the ledger wait).
  const w3 = world();
  w3.b.recordEvidence(w3.session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  rt.recordTypedStatus(w3.b.ledgerFor(w3.session), typed, t0 + 1000);
  w3.b.syncWaitFields(w3.session, typed, t0 + 1000);
  const stop = { kind: EVIDENCE.AGENT_TURN_END, source: 'hook-stop', meta: {} };
  rt.recordTypedStatus(w3.b.ledgerFor(w3.session), stop, t0 + 3000);
  w3.b.syncWaitFields(w3.session, stop, t0 + 3000);
  assert.equal(w3.session._waitingForInput, false);
  assert.equal(w3.b.verdictFor(w3.session).status, 'idle');
});

test('an unknown ledger resolves to idle from a ready composer through the checkIdleNotify finished branch (no legacy _activeTurnOpen needed)', async () => {
  const w = world();
  // Run the real checkIdleNotify; timers are captured and fired by hand.
  const timers = [];
  const sandbox = w.sandbox;
  sandbox.setTimeout = (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; };
  sandbox.clearTimeout = () => {};
  Object.assign(sandbox, {
    telemetryReceiver: { hasAuthoritativeSource: () => false },
    _suppressCtmUiRefreshActivity: () => false,
    restoreRuntime: { restoreActivitySuppressed: () => false, clearRestoreState: () => {} },
    _isActivePtyChunk: () => false, _isStatusOnlyPtyChunk: () => false,
    _suppressionReplay: { armPromptReplay: () => {} },
    _getHeadlessViewportRead: async () => ({ ok: true, text: IDLE_FRAME }),
    _markBackgroundAgentsEvidence: () => {},
    _idlePromptDetections: () => [{ reason: 'finished', source: 'provider-ready-composer' }],
    _prioritizeIdlePromptDetections: (d) => d,
    _composerMayClose: w.b.composerMayClose,
    IDLE_NOTIFY_DELAY_MS: 5000, sessionPolicy: require('../lib/session-class').sessionPolicy,
    _scheduleBranchRecheck: () => {}, STATUS_EVIDENCE: EVIDENCE,
  });
  const closed = [];
  sandbox._markServerSessionTurnClosed = (s, ts, source, opts) => {
    closed.push({ source, opts });
    w.b.recordEvidence(s, EVIDENCE.AGENT_READY_COMPOSER, ts, source);
  };
  const checkIdleNotify = slice('checkIdleNotify', sandbox);
  assert.equal(w.b.verdictFor(w.session).status, 'unknown');
  assert.equal(w.session._activeTurnOpen, undefined, 'the legacy field is not set: the ledger gates the close');
  checkIdleNotify('s1', w.session, '', 250);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 250, 'the probe uses the short settle delay');
  await timers[0].fn();
  assert.equal(closed.length, 1);
  assert.equal(w.b.verdictFor(w.session).status, 'idle');
  assert.match(w.b.verdictFor(w.session).reason, /^idle:/);
});

test('a viewer-provoked composer sighting is honest for `unknown` only when no busy line shares the frame; never with a wait set', () => {
  const w = world();
  const now = Date.now();
  rt.stampViewerProvoke(w.session, now);
  assert.equal(w.b.composerMayClose(w.session, now + 10, false), true);
  assert.equal(w.b.composerMayClose(w.session, now + 10, true), false, 'busy line in the same frame');
  w.session._waitingForInput = true;
  assert.equal(w.b.composerMayClose(w.session, now + 10, false), false, 'a wait is set');
  // An idle ledger (closed) has nothing to close.
  const idle = world();
  idle.b.recordEvidence(idle.session, EVIDENCE.AGENT_TURN_END, now - 1000, 'hook-stop');
  assert.equal(idle.b.composerMayClose(idle.session, now, false), false);
});

test('a composer sighting right after a hook start (no busy line yet) may not close; after output it may', () => {
  const w = world();
  const now = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, now - 200, 'hook-start');
  assert.equal(w.b.composerMayClose(w.session, now, false), false, 'server side does not even try (no idle broadcast, no final render)');
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_BUSY_LINE, now - 100, 'pty-busy-status');
  assert.equal(w.b.composerMayClose(w.session, now, false), true);
});

test('timeDrivenTick gives a live agent terminal a ledger and probes `unknown` once, then every 10 s; a non-live terminal is untouched', () => {
  const w = world();
  const t = Date.now();
  assert.equal(w.session._statusLedger, undefined);
  w.b.timeDrivenTick([w.session], t);
  assert.ok(w.session._statusLedger, 'ledger created without a browser or a PTY byte');
  assert.equal(w.state.probed, 1);
  w.b.timeDrivenTick([w.session], t + 3000);
  assert.equal(w.state.probed, 1, 'not before the retry interval');
  w.b.timeDrivenTick([w.session], t + 10_000);
  assert.equal(w.state.probed, 2);
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_READY_COMPOSER, t + 10_500, 'ready-composer');
  w.b.timeDrivenTick([w.session], t + 30_000);
  assert.equal(w.state.probed, 2, 'idle: nothing left to resolve');
  const dead = world({ isLive: false });
  dead.b.timeDrivenTick([dead.session], t);
  assert.equal(dead.session._statusLedger, undefined);
  assert.equal(dead.state.probed, undefined);
});

test('the server wires the probe as a short-delay checkIdleNotify and the close is gated on the ledger', () => {
  // The probe call site now reads through the idle-notify seam (idleNotify.checkIdleNotify).
  assert.match(SERVER_SRC, /probeIdle: \(s\) => idleNotify\.checkIdleNotify\(s\.id, s, '', 250\)/);
  assert.match(SERVER_SRC, /const busyNow = _providerActivelyGenerating\(session, waitingSource\);[^\n]*\n\s*if \(_composerMayClose\(session, Date\.now\(\), busyNow\)\) \{/);
  assert.doesNotMatch(SERVER_SRC, /session && session\._activeTurnOpen && !session\._waitingForInput\s*\n\s*&& !statusRuntime\.viewerProvoked\(session\)/);
});

test('the heartbeat runs timeDrivenTick even with zero clients, before returning', () => {
  const calls = [];
  const sandbox = vm.createContext({
    wss: { clients: { size: 0 } }, sessions: new Map([['a', { id: 'a' }]]),
    _broadcastPayload: createBroadcastPayloadSerializer({
      createBreaker: () => ({ isOpen: () => false, recordSuccess() {}, recordFailure() {} }),
      runSyncProbed: (_name, fn) => fn(),
      offthreadRead: () => { throw new Error('unexpected full-inventory serialization in zero-client fixture'); },
      wsSend: () => { throw new Error('unexpected full-inventory handoff in zero-client fixture'); },
    }),
    _statusBindings: { timeDrivenTick: (it, now) => calls.push([...it].length, typeof now) },
    _heartbeatProjectionMemo: { clear: () => calls.push('memo') }, _heartbeatDirtyQueue: { invalidateAll: () => calls.push('invalidate') },
    // The zero-client branch resets BOTH streams, but the peer one is optional —
    // this fixture is a browser-only hub with no peer catalog stream wired, so it is explicitly absent
    // and the guard skips it. The tick's own ordering assertions below are unchanged by that.
    _peerCatalogPayload: undefined,
    Date,
  });
  slice('_runLiveStatusHeartbeat', sandbox)();
  assert.deepEqual(calls.slice(0, 2), [1, 'number'], 'the tick ran first');
  assert.deepEqual(calls.slice(2), ['memo', 'invalidate']);
});

test('an interrupting turn is marked dirty every heartbeat and its transcript boundary is read on every visit; Esc reaches idle within 3 heartbeats', async () => {
  let dirty = 0;
  const reads = [];
  const fsp = {
    open: async () => ({
      stat: async () => ({ size: 100, mtimeMs: Date.now() + 1000 }),
      read: async (buf) => { Buffer.from(JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + '\n').copy(buf); },
      close: async () => {},
    }),
  };
  const w = world();
  const b = rt.createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: () => {}, markHeartbeatDirty: () => { dirty += 1; }, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: (s) => !!s.ptyProcess,
    hasPendingWake: () => false, fsp,
  });
  const s = w.session;
  const t0 = Date.now() - 10_000;
  b.recordEvidence(s, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  b.timeDrivenTick([s], t0 + 1000);
  const before = dirty;
  b.recordEvidence(s, EVIDENCE.USER_INTERRUPT, t0 + 2000, 'terminal-input');
  // Not interrupting: only every 3rd visit reads. Interrupting: every visit does.
  let heartbeats = 0;
  for (; heartbeats < 3; heartbeats += 1) {
    b.timeDrivenTick([s], t0 + 3000 + heartbeats * 3000);
    b.observeTranscriptBoundary(s, '/tmp/fake.jsonl', Date.now());
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    if (b.verdictFor(s, Date.now()).status === 'idle') break;
  }
  assert.ok(dirty - before >= 1, 'marked dirty while interrupting');
  assert.equal(b.verdictFor(s, Date.now()).status, 'idle');
  assert.ok(heartbeats <= 1, `Esc closed within 2 heartbeat visits (took ${heartbeats + 1}); the un-fixed every-3rd-visit read needs 3`);
  void reads;
});

test('a lease expiring with no browser still fires the transition (time-driven tick without clients)', () => {
  const fired = [];
  const w = world();
  const b = rt.createBindings({
    providerIdForSession: () => 'cursor', recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: (id, why) => fired.push(why),
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null,
  });
  const s = w.session;
  const t0 = Date.now() - 60_000;
  b.recordEvidence(s, EVIDENCE.AGENT_TURN_END, t0 - 1000, 'x');
  b.recordEvidence(s, EVIDENCE.AGENT_BUSY_LINE, t0, 'pty');
  b.timeDrivenTick([s], t0 + 1000);
  b.timeDrivenTick([s], Date.now());
  assert.deepEqual(fired.filter((x) => x.startsWith('status')), ['status-lease-expired', 'status-lease-expired'].slice(0, fired.filter((x) => x.startsWith('status')).length));
  assert.ok(fired.some((x) => x === 'status-lease-expired' || x.startsWith('status:')));
  assert.equal(b.verdictFor(s, Date.now()).status, 'idle');
});

test('the keepalive frame is still sent when the read pool fails', async () => {
  const sent = [];
  const plan = { rows: [], metadataOnly: true, client: { id: 'c1' }, state: { signatures: new Map(), lastKeepaliveAt: 0 }, deliveredSignatures: new Map(), snapshotIds: null };
  const sandbox = vm.createContext({
    wss: { clients: new Set([{ readyState: 1 }]) },
    _heartbeatDeliveryPlan: () => plan,
    _runReadPoolOp: async () => { throw new Error('read pool op timed out'); },
    _sendHeartbeatToClient: async (client, frame) => { sent.push(frame); },
    Promise, Buffer, AggregateError, JSON, Number, statusRuntime: rt,
  });
  const deliver = slice('_deliverHeartbeat', sandbox);
  const ok = await deliver(new Map(), null, 4242);
  // _deliverHeartbeat settles per client instead of returning true.
  assert.equal(ok.sentAny, true);
  assert.equal(ok.sentCount, 1);
  assert.equal(ok.failed.length, 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(JSON.parse(sent[0]), { type: 'session-activity', sessions: [], keepalive: true, statusTimestamp: 4242, serverNow: 4242 });
  assert.equal(plan.state.lastKeepaliveAt, 4242);
});

test('a deferred exit records PROCESS_EXIT; a placeholder whose ledger held a blocking wait never reads Needs you', () => {
  const w = world();
  const t = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t - 5000, 'hook-start');
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_WAITING, t - 4000, 'approval-detected', { kind: 'approval', blocking: true });
  assert.equal(w.b.verdictFor(w.session, t).status, 'needs_you');
  // The defer branch: placeholder flags first, then the turn-closed call with the session-exit source.
  w.session._restoreDeferred = true;
  w.session.ptyProcess = null;
  const statuses = [];
  w.sandbox._markServerSessionTurnClosed('x', 0, 'x');
  w.sandbox._markServerSessionTurnClosed(w.session, t, 'session-exit');
  const v = w.b.verdictFor(w.session, t);
  const live = w.b.liveStatus(w.session, v, t);
  statuses.push(live.status);
  assert.notEqual(live.status, 'waiting_input');
  assert.notEqual(v.status, 'needs_you');
  // Both defer branches carry the call.
  const resp = fs.readFileSync(path.join(__dirname, '..', 'lib', 'session-create', 'response.js'), 'utf8');
  assert.match(resp, /_lifecycleState = 'deferred';\s*\n\s*runtime\._markServerSessionTurnClosed\(runtime\.session, Date\.now\(\), 'session-exit'\)/);
  assert.match(SERVER_SRC, /_lifecycleState = 'deferred';\s*\n\s*_markServerSessionTurnClosed\(session, Date\.now\(\), 'session-exit'\)/);
});

test('viewer-provoked output ({ ledger:false }) does not zero the stall side state while the ledger says stalled; the backstop consults the ledger turn', () => {
  const w = world();
  const t = Date.now();
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t - 11 * 60_000, 'hook-start');
  assert.equal(w.b.verdictFor(w.session, t).status, 'stalled');
  const sandbox = w.sandbox;
  Object.assign(sandbox, {
    _sessionSupportsActiveTurnLifecycle: () => true,
    _markServerSessionTurnOpen: () => t,
    _activeTurnObservedMs: (v) => v,
    _recordStatusEvidence: () => {}, _markHeartbeatDirty: () => {},
  });
  const evidence = slice('_markServerSessionTurnEvidence', sandbox);
  w.session._turnStalledAt = t - 1000;
  w.session._turnStallAutoNudged = true;
  evidence(w.session, t, 'pty-activity', { ledger: false });
  assert.equal(w.session._turnStalledAt, t - 1000, 'stall clock untouched');
  assert.equal(w.session._turnStallAutoNudged, true, 'no second auto-nudge');
  evidence(w.session, t, 'hook-activity'); // ledger-recorded evidence still resets
  assert.equal(w.session._turnStalledAt, 0);
  // Not stalled: ledger:false output zeroes as before.
  w.session._turnStalledAt = 5;
  const idle = world();
  idle.b.recordEvidence(idle.session, EVIDENCE.AGENT_TURN_START, t - 1000, 'hook-start');
  Object.assign(idle.sandbox, { _sessionSupportsActiveTurnLifecycle: () => true, _markServerSessionTurnOpen: () => t, _activeTurnObservedMs: (v) => v, _recordStatusEvidence: () => {}, _markHeartbeatDirty: () => {} });
  idle.session._turnStalledAt = 5;
  slice('_markServerSessionTurnEvidence', idle.sandbox)(idle.session, t, 'pty-activity', { ledger: false });
  assert.equal(idle.session._turnStalledAt, 0);

  // _fireOrRearmTurnOutputQuietBackstop reads the ledger turn, not the legacy _activeTurnOpen.
  const fired = [];
  Object.assign(sandbox, {
    TURN_OUTPUT_QUIET_BACKSTOP_ENABLED: true, _fireLedgerStallBackstop: (s, now) => fired.push(now),
  });
  sandbox.sessions.set('s1', w.session);
  const fire = slice('_fireOrRearmTurnOutputQuietBackstop', sandbox);
  w.session._activeTurnOpen = false; // legacy field says closed; the ledger turn is open
  fire(w.session);
  assert.equal(fired.length, 1, 'the ledger turn keeps the backstop alive');
  const closedLedger = world();
  closedLedger.b.recordEvidence(closedLedger.session, EVIDENCE.AGENT_TURN_END, t - 1000, 'hook-stop');
  Object.assign(closedLedger.sandbox, { TURN_OUTPUT_QUIET_BACKSTOP_ENABLED: true, _sessionSupportsActiveTurnLifecycle: () => true, _fireLedgerStallBackstop: (s, now) => fired.push(now) });
  closedLedger.sandbox.sessions.set('s1', closedLedger.session);
  closedLedger.session._activeTurnOpen = true; // legacy says open; the ledger says closed: no fire
  slice('_fireOrRearmTurnOutputQuietBackstop', closedLedger.sandbox)(closedLedger.session);
  assert.equal(fired.length, 1);
});

test('with the load gate forced on, a vanished prompt leaves needs_you within 2 sweeps; a PTY approval frame with no BEL is found within 2 sweeps; other sessions stay shed', async () => {
  const w = world({ shedding: true });
  const sweep = slice('_runReconcileWaitStateSweep', w.sandbox);
  const reconcile = slice('reconcileSessionWaitState', w.sandbox);
  slice('_clearWaitCard', w.sandbox);
  w.sandbox.reconcileSessionWaitState = (id) => reconcile(id);
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, Date.now() - 20_000, 'hook-start');

  // (b) frame without BEL: no fields, no ledger wait, but the approver holds pending bytes.
  w.sandbox.autoApprovalBuffers.set('s1', { pending: 'Do you want to make this edit' });
  await sweep();
  assert.equal(w.b.verdictFor(w.session).status, 'needs_you', 'found in the first shed sweep');
  w.sandbox.autoApprovalBuffers.clear();

  // (a) the prompt vanishes with no input: the sweep still visits (fields set) and clears.
  w.state.viewport = BUSY_FRAME.replace('esc to interrupt', ''); // plain frame, no card, not generating
  w.session.lastPtyActivity = Date.now() - 30_000;
  await sweep();
  await sweep();
  assert.notEqual(w.b.verdictFor(w.session).status, 'needs_you', 'left needs_you within 2 sweeps');
  assert.equal(w.session._waitingForInput, false);

  // Sessions with nothing at stake are not visited under shedding; more than 4 at stake are capped, oldest-visited first.
  const many = new Map();
  for (let i = 0; i < 7; i += 1) many.set(`m${i}`, { id: `m${i}`, type: 'pty', _waitingForInput: true, _reconcileVisitedAt: i });
  many.set('quiet', { id: 'quiet', type: 'pty' });
  many.set('memda', { id: 'memda', type: 'memda', _waitingForInput: true });
  const picked = rt.shedSweepIds(many, new Map(), 4, 100);
  assert.deepEqual(picked, ['m0', 'm1', 'm2', 'm3']);
  assert.deepEqual(rt.shedSweepIds(many, new Map(), 4, 200), ['m4', 'm5', 'm6', 'm0'], 'oldest-visited first, rotating');
  const bufs = new Map([['quiet', { pending: 'abc' }]]);
  assert.ok(rt.shedSweepIds(new Map([['quiet', { id: 'quiet', type: 'pty' }]]), bufs, 4, 1).includes('quiet'), 'approver pending bytes count');
  // Not shedding: every session is swept (existing behaviour).
  const calm = world({ shedding: false });
  const seen = [];
  calm.sandbox.reconcileSessionWaitState = async (id) => { seen.push(id); };
  slice('_runReconcileWaitStateSweep', calm.sandbox);
  calm.sandbox.sessions.set('other', { id: 'other', type: 'pty' });
  await calm.sandbox._runReconcileWaitStateSweep();
  assert.deepEqual(seen.sort(), ['other', 's1']);
  // Shedding with nothing at stake: no sweep at all.
  const shed = world({ shedding: true });
  const seen2 = [];
  shed.sandbox.reconcileSessionWaitState = async (id) => { seen2.push(id); };
  slice('_runReconcileWaitStateSweep', shed.sandbox);
  await shed.sandbox._runReconcileWaitStateSweep();
  assert.deepEqual(seen2, []);
});

test('verdict changes refresh the memory-pressure banner on the next heartbeat tick (bursts collapse) only while the level is not normal', () => {
  const sent = [];
  let level = 'normal';
  const mk = (providerId) => rt.createBindings({
    providerIdForSession: () => providerId, recordDiagnostic: () => {}, markHeartbeatDirty: () => {}, wakeQueue: () => {},
    detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false,
    scheduleBackstop: () => {}, stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: () => true,
    hasPendingWake: () => false, fsp: null,
    pressureLevel: () => level, broadcastPressure: () => sent.push(level),
  });
  const b = mk('claude-code');
  const s = { id: 's', type: 'pty' };
  const t0 = Date.now();
  b.recordEvidence(s, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  b.timeDrivenTick([s], t0 + 10);
  assert.equal(sent.length, 0, 'no resend at level normal');
  level = 'warn';
  b.recordEvidence(s, EVIDENCE.AGENT_TURN_END, t0 + 1, 'hook-stop');
  b.recordEvidence(s, EVIDENCE.AGENT_TURN_START, t0 + 2, 'hook-start');
  b.recordEvidence(s, EVIDENCE.AGENT_WAITING, t0 + 3, 'approval-detected', { kind: 'approval', blocking: true });
  assert.equal(sent.length, 0, 'nothing is sent inline on the hot record path');
  b.timeDrivenTick([s], t0 + 3000);
  assert.deepEqual(sent, ['warn'], 'three verdict changes collapse into one refresh on the next tick');
  b.timeDrivenTick([s], t0 + 6000);
  assert.equal(sent.length, 1, 'nothing changed, nothing sent');
  // A level that dropped back to normal before the tick sends nothing.
  b.recordEvidence(s, EVIDENCE.AGENT_TURN_END, t0 + 7, 'hook-stop');
  level = 'normal';
  b.timeDrivenTick([s], t0 + 9000);
  assert.equal(sent.length, 1);
  // A time-driven change (lease expiry) reaches the banner too.
  level = 'warn';
  const c = mk('cursor');
  const cs = { id: 'c', type: 'pty' };
  c.recordEvidence(cs, EVIDENCE.AGENT_TURN_END, t0 - 1000, 'x');
  c.recordEvidence(cs, EVIDENCE.AGENT_BUSY_LINE, t0, 'pty');
  c.timeDrivenTick([cs], t0 + 100);
  const before = sent.length;
  c.timeDrivenTick([cs], t0 + 60_000); // the lease expired: verdictFor inside the tick reports it
  c.timeDrivenTick([cs], t0 + 63_000);
  assert.equal(sent.length, before + 1);
  assert.match(SERVER_SRC, /pressureLevel: \(\) => _lifecyclePressure\.level, broadcastPressure: \(\) => _broadcastLifecyclePressureStatus\(\)/);
});

test('the field-only waiting-input-leak-veto wait is excluded from the status-wait-parity diagnostic', () => {
  const w = world();
  const s = w.session;
  const t = Date.now() - 60_000;
  w.b.recordEvidence(s, EVIDENCE.AGENT_TURN_START, t, 'hook-start');
  s._waitingForInput = true;
  s._waitingForInputLiveConfirmed = false; // unconfirmed pattern wait (veto branch): fields only, by design
  for (let i = 0; i < 4; i += 1) w.b.liveStatus(s, w.b.verdictFor(s, t + i * 4000), t + i * 4000);
  assert.equal(w.diag.filter((d) => d.kind === 'status-wait-parity').length, 0);
  // A live-confirmed disagreement is still reported.
  const s2 = { ...s, id: 's2', _statusLedger: null, _waitingForInputLiveConfirmed: true };
  const w2 = world();
  w2.b.recordEvidence(w2.session, EVIDENCE.AGENT_TURN_START, t, 'hook-start');
  w2.session._waitingForInput = true;
  w2.session._waitingForInputLiveConfirmed = true;
  for (let i = 0; i < 4; i += 1) w2.b.liveStatus(w2.session, w2.b.verdictFor(w2.session, t + i * 4000), t + i * 4000);
  assert.equal(w2.diag.filter((d) => d.kind === 'status-wait-parity').length, 1);
  void s2;
});

// ---- State detector over a fake clock ------------------------------------------------------------------------------
const { getStateDetector } = require('../workers/state-detectors');

const FA_IDLE = '\u276f \n  ? for shortcuts';
const FA_BUSY = '\u273b Cooking\u2026 (12s \u00b7 esc to interrupt)\n\n\u276f ';

// The real checkIdleNotify + the real runtime probe wiring on a fake clock. The provider detector is the real one; timers
// are captured and fired by hand.
function idleWorld(providerId = 'claude-code') {
  const w = world({ providerId });
  const timers = [];
  const sb = w.sandbox;
  sb.setTimeout = (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; };
  sb.clearTimeout = (t) => { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); };
  const detector = getStateDetector(providerId);
  Object.assign(sb, {
    _suppressCtmUiRefreshActivity: () => false,
    restoreRuntime: { restoreActivitySuppressed: () => false, clearRestoreState: () => {} },
    _isActivePtyChunk: () => true, _isStatusOnlyPtyChunk: () => false,
    _suppressionReplay: { armPromptReplay: () => {} },
    _getHeadlessViewportRead: async () => ({ ok: true, text: w.state.viewport }),
    _markBackgroundAgentsEvidence: () => {},
    _idlePromptDetections: (s, lines) => (detector.detectTurnFinished(lines) ? [{ reason: 'finished', source: 'provider-ready-composer' }] : []),
    _prioritizeIdlePromptDetections: (d) => d,
    _composerMayClose: w.b.composerMayClose,
    _wordsMayUnstickWait: () => true,
    IDLE_NOTIFY_DELAY_MS: 5000, sessionPolicy: require('../lib/session-class').sessionPolicy,
    _scheduleBranchRecheck: () => {}, _forceCleanFinalRenderOnIdle: null, STATUS_EVIDENCE: EVIDENCE,
  });
  sb._markServerSessionTurnClosed = (s, ts, source, opts) => {
    const ev = rt.closeEventForSource(source, { isBlockingWait: () => true });
    if (ev) w.b.recordEvidence(s, ev.kind, ts, source, ev.meta);
  };
  sb._clearServerWaitingForInput = (id, s) => { w.b.recordWaitCleared(s, 'wait-cleared'); Object.assign(s, { _waitingForInput: false, _waitingForInputReason: '', _waitingForInputMessage: '', _waitingForInputAt: 0 }); };
  const checkIdleNotify = slice('checkIdleNotify', sb);
  w.state.probeFn = (s) => checkIdleNotify(s.id, s, '', 250);
  // Advance the fake clock second by second: heartbeat tick, then run any armed idle timer.
  const run = async (fromMs, toMs, stepMs = 1000) => {
    for (let t = fromMs; t <= toMs; t += stepMs) {
      w.state.now = t;
      w.b.timeDrivenTick([w.session], t);
      while (timers.length) await timers.shift().fn();
    }
  };
  return { w, run, checkIdleNotify, timers, verdict: (t) => w.b.verdictFor(w.session, t) };
}

test('a hook start with an idle composer in the viewport and no output at all reads idle within 30 s of the hook', async () => {
  const x = idleWorld();
  const t0 = 50_000_000;
  x.w.state.viewport = FA_IDLE;
  x.w.b.recordEvidence(x.w.session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  assert.equal(x.verdict(t0).status, 'running');
  await x.run(t0, t0 + 14_000);
  assert.equal(x.verdict(t0 + 14_000).status, 'running', 'not probed before the turn has been quiet 15 s');
  await x.run(t0 + 15_000, t0 + 30_000);
  const v = x.verdict(t0 + 30_000);
  assert.equal(v.status, 'idle');
  assert.match(v.reason, /^idle:/);
});

test('a hook start with a spinner line in the viewport and no new output for 5 min stays running (probes fire, none closes)', async () => {
  const x = idleWorld();
  const t0 = 60_000_000;
  x.w.state.viewport = FA_BUSY;
  x.w.b.recordEvidence(x.w.session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  await x.run(t0, t0 + 300_000);
  assert.ok(x.w.state.probed >= 4, `probes ran (${x.w.state.probed})`);
  assert.equal(x.verdict(t0 + 300_000).status, 'running');
  assert.equal(x.w.session._statusLedger.hasClose, false);
});

test('a dropped Stop after real output with the composer idle reads idle within 30 s of the last output', async () => {
  const x = idleWorld();
  const t0 = 70_000_000;
  x.w.state.viewport = FA_BUSY;
  x.w.b.recordEvidence(x.w.session, EVIDENCE.AGENT_TURN_START, t0, 'hook-start');
  await x.run(t0, t0 + 3000);
  x.w.b.recordEvidence(x.w.session, EVIDENCE.AGENT_BUSY_LINE, t0 + 3000, 'pty-busy-status');
  x.w.state.viewport = FA_IDLE; // the turn finished; the Stop hook never arrived
  await x.run(t0 + 4000, t0 + 33_000);
  assert.equal(x.verdict(t0 + 33_000).status, 'idle');
});

test('the quiet-turn probe runs at 10 s then backs off to 60 s after three, and any agent evidence resets it', () => {
  const w = world();
  const t = 80_000_000;
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_TURN_START, t, 'hook-start');
  const probes = () => w.state.probed || 0;
  for (let dt = 0; dt <= 14_000; dt += 1000) w.b.timeDrivenTick([w.session], t + dt);
  assert.equal(probes(), 0, 'quiet less than 15 s: no probe');
  for (let dt = 15_000; dt <= 45_000; dt += 1000) w.b.timeDrivenTick([w.session], t + dt);
  assert.equal(probes(), 4 - 1, 'probes at +15, +25, +35 s (10 s cadence), then backed off at +45 s');
  for (let dt = 46_000; dt <= 94_000; dt += 1000) w.b.timeDrivenTick([w.session], t + dt);
  assert.equal(probes(), 3, 'still backed off before +95 s');
  w.b.timeDrivenTick([w.session], t + 95_000);
  assert.equal(probes(), 4, 'one probe every 60 s now');
  w.b.recordEvidence(w.session, EVIDENCE.AGENT_BUSY_LINE, t + 100_000, 'pty-busy-status');
  w.b.timeDrivenTick([w.session], t + 101_000);
  assert.equal(w.session._statusIdleProbes, 0, 'agent evidence resets the count');
  w.b.timeDrivenTick([w.session], t + 114_000);
  assert.equal(probes(), 4, 'a fresh 15 s quiet spell is required');
  w.b.timeDrivenTick([w.session], t + 115_000);
  assert.equal(probes(), 5);
  // A non-authoritative provider's probable turn is not probed by this rule.
  const c = world({ providerId: 'cursor' });
  c.b.recordEvidence(c.session, EVIDENCE.AGENT_BUSY_LINE, t, 'pty-busy-status');
  c.b.timeDrivenTick([c.session], t + 5000);
  assert.equal(c.state.probed, undefined);
});

// opencode/cursor read an input wait as Idle, so the wait-survival rule is pinned on a hook provider (codex).
test('a codex input wait survives a viewer-provoked repaint (no clear, no re-raise); the resumed path also holds', async () => {
  const x = idleWorld('codex');
  const { w } = x;
  const s = w.session;
  const t = Date.now();
  s._waitingForInput = true; s._waitingForInputReason = 'input'; s._waitingForInputAt = t;
  w.b.recordEvidence(s, EVIDENCE.AGENT_WAITING, t, 'waiting:input', { kind: 'input', blocking: false });
  const st = { timer: null, notified: true, reason: 'input', notifiedAt: t, lastOutput: t, buf: '', freshBuf: '', _lastCheck: 0, suppressedFresh: '', suppressReplayTimer: null };
  x.w.sandbox.idleNotifyState.set('s1', st);
  rt.stampViewerProvoke(s, Date.now());
  x.checkIdleNotify('s1', s, 'resize repaint of the whole frame text', 250);
  assert.equal(s._waitingForInput, true, 'viewer-provoked words leave the wait alone');
  assert.equal(st.notified, true);
  assert.equal(w.b.verdictFor(s).status, 'needs_you');
  const resumed = slice('_markServerSessionResumedFromPty', w.sandbox);
  resumed('s1', s, 'codex-busy-status');
  assert.equal(s._waitingForInput, true, 'the resumed path skips the clear inside the viewer window');
  assert.equal(w.b.verdictFor(s).status, 'needs_you');
  assert.equal(w.diag.filter((d) => d.kind === 'status-wait-reraised').length, 0);
  assert.equal(w.diag.filter((d) => d.kind === 'status-running').length, 0);
});

test('a fresh ledger with a wait and no turn is idle, never unknown, once the wait ends; a wait with a turn open closes nothing', () => {
  const w = world();
  const t = 90_000_000;
  const l = w.b.ledgerFor(w.session);
  assert.equal(l.verdict(t).status, 'unknown');
  l.record(EVIDENCE.AGENT_WAITING, { at: t, source: 'x', meta: { kind: 'input' } });
  assert.equal(l.verdict(t + 1).status, 'needs_you');
  l.record(EVIDENCE.AGENT_WAIT_CLEARED, { at: t + 2000, source: 'x' });
  const v = l.verdict(t + 2001);
  assert.equal(v.status, 'idle');
  assert.equal(v.reason, 'idle:waiting:input');
  const o = world();
  const ol = o.b.ledgerFor(o.session);
  ol.record(EVIDENCE.AGENT_TURN_START, { at: t, source: 'hook-start' });
  ol.record(EVIDENCE.AGENT_WAITING, { at: t + 1000, source: 'x', meta: { kind: 'approval' } });
  assert.equal(ol.hasClose, false, 'a wait with a turn open is not a close');
  ol.record(EVIDENCE.AGENT_WAIT_CLEARED, { at: t + 2000, source: 'x' });
  assert.equal(ol.verdict(t + 2001).status, 'running');
});

test('real agent output (not viewer-provoked) still clears a non-blocking input wait', () => {
  const x = idleWorld('opencode');
  const { w } = x;
  const s = w.session;
  const t = Date.now();
  s._waitingForInput = true; s._waitingForInputReason = 'input'; s._waitingForInputAt = t - 20_000;
  w.b.recordEvidence(s, EVIDENCE.AGENT_WAITING, t - 20_000, 'waiting:input', { kind: 'input', blocking: false });
  const st = { timer: null, notified: true, reason: 'input', notifiedAt: t - 20_000, lastOutput: t, buf: '', freshBuf: '', _lastCheck: 0, suppressedFresh: '', suppressReplayTimer: null };
  x.w.sandbox.idleNotifyState.set('s1', st);
  x.checkIdleNotify('s1', s, 'the agent is writing new words here', 250);
  assert.equal(s._waitingForInput, false);
  assert.equal(w.b.verdictFor(s).status, 'idle', 'and the ledger reads idle, not unknown');
});

// ---- Transcript growth after a turn end ----
const g_flush = async () => { await new Promise(setImmediate); await new Promise(setImmediate); };
const g_rec = (o) => JSON.stringify(o);
const g_endTurn = g_rec({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } });
const g_toolUse = g_rec({ type: 'assistant', message: { stop_reason: 'tool_use', content: [{ type: 'tool_use' }] } });
const g_prompt = g_rec({ type: 'user', message: { content: 'next please' } });
const g_interrupt = g_rec({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } });
const g_bookkeeping = [g_rec({ type: 'system', subtype: 'stop_hook_summary' }), g_rec({ type: 'queue-operation' }), g_rec({ type: 'last-prompt' })];
const g_tail = (...lines) => lines.join('\n') + '\n';

function g_mk(content, { openImpl } = {}) {
  const diag = [];
  const state = { opens: 0, reads: 0, content: Buffer.from(content) };
  const fsp = {
    open: openImpl ? (...a) => { state.opens += 1; return openImpl(...a); } : async () => {
      state.opens += 1;
      return {
        stat: async () => ({ size: state.content.length, mtimeMs: 1 }),
        read: async (buf, off, len, pos) => { state.reads += 1; state.content.copy(buf, off, pos, pos + len); },
        close: async () => {},
      };
    },
  };
  const b = rt.createBindings({
    providerIdForSession: () => 'claude-code', recordDiagnostic: (id, kind, payload) => diag.push({ id, kind, payload }),
    markHeartbeatDirty: () => {}, wakeQueue: () => {}, detectorFor: () => null, mouseProvoked: () => false, markTurnClosed: () => {},
    broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {}, stallDefaultMs: () => 600000,
    restoreStarting: () => false, isLiveTerminal: () => true, hasPendingWake: () => false, fsp, processEvidence: true,
  });
  const s = { id: 's1', type: 'pty' };
  return { b, s, diag, state, fsp };
}
const g_ignored = (w) => w.diag.filter((x) => x.kind === 'status-transcript-growth-ignored');
const g_closeTurn = (w, t0) => {
  w.b.recordEvidence(w.s, EVIDENCE.AGENT_TURN_START, t0 - 5000, 'hook-start');
  w.b.recordEvidence(w.s, EVIDENCE.AGENT_TURN_END, t0, 'hook-stop');
};
const g_T0 = 10_000_000;

test('bookkeeping growth after end_turn stays idle; one diagnostic per turn end', async () => {
  const w = g_mk(g_tail(g_endTurn, ...g_bookkeeping));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'idle');
  assert.match(v.reason, /^idle:/);
  assert.equal(g_ignored(w).length, 1);
  assert.equal(g_ignored(w)[0].payload.boundary, 'end_turn');
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 4000);
  await g_flush();
  assert.equal(w.b.verdictFor(w.s, g_T0 + 4500).status, 'idle');
  assert.equal(g_ignored(w).length, 1);
});

test('a new user prompt after end_turn is work', async () => {
  const w = g_mk(g_tail(g_endTurn, g_prompt, ...g_bookkeeping));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'running');
  assert.equal(v.reason, 'probable:transcript-growth');
  assert.equal(g_ignored(w).length, 0);
});

test('a hookless mid-turn tail (tool_use) opens a probable turn', async () => {
  const w = g_mk(g_tail(g_endTurn, g_toolUse));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'running');
  assert.equal(v.reason, 'probable:transcript-growth');
});

test('with an authoritative turn open the evidence is recorded synchronously, no read', () => {
  const w = g_mk(g_tail(g_endTurn));
  w.b.recordEvidence(w.s, EVIDENCE.AGENT_TURN_START, g_T0, 'hook-start');
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  assert.equal(w.state.opens, 0);
  assert.equal(w.s._statusLedger.lastAgentOutputAt, g_T0 + 2000);
});

test('a rejected read fails open and writes one read-failed diagnostic', async () => {
  const w = g_mk('', { openImpl: async () => { throw new Error('EIO'); } });
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'running');
  assert.equal(v.reason, 'probable:transcript-growth');
  const failed = w.diag.filter((x) => x.kind === 'transcript-growth-read-failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].payload.error, 'EIO');
});

test('a growth during an in-flight read is re-checked once afterwards, never lost', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  // The first read sees g_bookkeeping after end_turn (g_ignored); the g_tail then gains a user g_prompt before the re-check.
  const first = Buffer.from(g_tail(g_endTurn, ...g_bookkeeping));
  const later = Buffer.from(g_tail(g_endTurn, g_prompt));
  let reads = 0;
  const w = g_mk('', {
    openImpl: async () => {
      await gate;
      reads += 1;
      const snap = reads === 1 ? first : later;
      return {
        stat: async () => ({ size: snap.length, mtimeMs: 1 }),
        read: async (buf, off, len, pos) => { snap.copy(buf, off, pos, pos + len); },
        close: async () => {},
      };
    },
  });
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2500);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2800);
  assert.equal(w.state.opens, 1);
  release();
  await g_flush(); await g_flush();
  assert.equal(w.state.opens, 2, 'exactly two reads: the first and one for the latest pending growth');
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'running');
  assert.equal(v.reason, 'probable:transcript-growth');
});

test('an interrupt user record is a boundary and is not recorded', async () => {
  const w = g_mk(g_tail(g_toolUse, g_interrupt, ...g_bookkeeping));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  assert.equal(w.b.verdictFor(w.s, g_T0 + 3000).status, 'idle');
  assert.equal(g_ignored(w).length, 1);
  assert.equal(g_ignored(w)[0].payload.boundary, 'interrupt');
});

test('each turn end writes its own ignored diagnostic', async () => {
  const w = g_mk(g_tail(g_endTurn, ...g_bookkeeping));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const t1 = g_T0 + 120_000;
  g_closeTurn(w, t1);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', t1 + 2000);
  await g_flush();
  assert.equal(g_ignored(w).length, 2);
  assert.equal(w.b.verdictFor(w.s, t1 + 3000).status, 'idle');
});

test('tail widening: a 200 KB attachment after end_turn does not hide the boundary (the live failure)', async () => {
  const big = g_rec({ type: 'attachment', data: 'x'.repeat(200_000) });
  const w = g_mk(g_tail(g_endTurn, big, ...g_bookkeeping));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'idle');
  assert.equal(g_ignored(w).length, 1);
  assert.ok(w.state.reads >= 2, 'the 64 KB window was widened');
});

test('tail widening: a user prompt before a big attachment, no end_turn after it, is work', async () => {
  const big = g_rec({ type: 'attachment', data: 'x'.repeat(200_000) });
  const w = g_mk(g_tail(g_endTurn, g_prompt, big, ...g_bookkeeping));
  g_closeTurn(w, g_T0);
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'running');
  assert.equal(v.reason, 'probable:transcript-growth');
});

test('tail widening: a 5 MB file with no assistant/user record in its last 4 MB reads at most 4 windows and records the growth', async () => {
  const chunk = g_rec({ type: 'attachment', data: 'x'.repeat(100_000) }) + '\n';
  const head = g_tail(g_endTurn);
  const w = g_mk(head + chunk.repeat(Math.ceil(5 * 1024 * 1024 / chunk.length)));
  g_closeTurn(w, g_T0);
  const r = await rt.readTranscriptBoundary('/t.jsonl', w.fsp);
  assert.equal(r.boundary, '');
  assert.equal(w.state.reads, 4, '64 KB, 256 KB, 1 MB, 4 MB');
  w.state.reads = 0;
  w.b.observeTranscriptGrowth(w.s, '/t.jsonl', g_T0 + 2000);
  await g_flush();
  assert.ok(w.state.reads <= 4);
  const v = w.b.verdictFor(w.s, g_T0 + 3000);
  assert.equal(v.status, 'running');
  assert.equal(v.reason, 'probable:transcript-growth');
});

test('tail widening: readTranscriptBoundary reads exactly once when the 64 KB tail holds a record', async () => {
  const w = g_mk(g_tail(g_endTurn, ...g_bookkeeping));
  const r = await rt.readTranscriptBoundary('/t.jsonl', w.fsp);
  assert.equal(r.boundary, 'end_turn');
  assert.equal(w.state.opens, 1);
  assert.equal(w.state.reads, 1);
});
