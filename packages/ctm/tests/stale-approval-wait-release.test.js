'use strict';

// Stale server-side approval wait after a RELEASED, not-stable detection.
//
// The bug shape: the shadow approver detected an approval prompt, set
// session._waitingForInput/_waitingForInputReason='approval'/_waitingForInputAt DIRECTLY, and
// registered nothing in the wait-state ownership registry. handleApprovalCheck then released with
// {handled:false, reasonCode:'prompt_not_stable'} — the by-design "the provider still owns a live
// native prompt" branch, which leaves the flags set. The Claude turn then ENDED (transcript
// end_turn) and the session sat idle at its composer, but nothing re-evaluated the wait: the only
// clearer (reconcileSessionWaitState) needs a registry entry, and its stale-idle skip never looked
// at a session with no card. From then on every automated delivery was refused with
// `session_waiting_for_approval` (server/parts/14-record-runtime.js `_remoteTerminalSubmissionBlocker`
// -> completeRestore._isServerWaitingForInput) until a CTM restart.
//
// The three fixes this file pins:
//   A. server/approvals.js registers the detection-time wait (owner 'shadow-approver') so reconcile
//      can see and clear it, and lib/wait-state.js lets that owner clear on a settled `none` frame.
//   B. lib/session-status-runtime.js asks for a reconcile evaluation at a turn-end boundary
//      (end_turn/interrupt) when a blocking wait is held.
//   C. server/parts/30-wait-state.js clears a blocking approval wait with NO live approval record
//      after STALE_APPROVAL_WAIT_MS of total idleness, and the 30 s sweep's stale-idle skip no
//      longer skips such a session.
//
// Harness: the server functions are sliced out of the composed logical server source with stubs for
// their free identifiers (the house pattern of tests/session-status-wait-screen.test.js); the wait
// evaluation runtime, the wait-state classifier and the generation-scoped fingerprint map are the
// REAL modules, driven by a mock clock.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const rt = require('../lib/session-status-runtime');
const { EVIDENCE } = require('../lib/session-status-ledger');
const { evaluateWaitState, shouldClearWaitCard, shouldSupersedeEscalation } = require('../lib/wait-state');
const { createGenerationScopedMap } = require('../lib/generation-scoped-map');
const { getStateDetector } = require('../workers/state-detectors');

const SERVER_SRC = readLogicalSource(path.resolve(__dirname, '..', 'server.js'));

function slice(name, sandbox) {
  const src = extractFunctionSource(SERVER_SRC, name, { kind: 'function' }).text;
  vm.runInContext(`${src}\nthis.${name} = ${name};`, sandbox);
  return sandbox[name];
}

const W = 100;
// A live Claude approval widget (the frame the approver detects).
const APPROVAL_CARD = [
  '● Bash(rm -rf build)',
  '╭' + '─'.repeat(W - 4) + '╮',
  '│ Bash command',
  '│   rm -rf build',
  '│ Do you want to proceed?',
  '│ ❯ 1. Yes',
  "│   2. Yes, and don't ask again for rm commands",
  '│   3. No, and tell Claude what to do differently (esc)',
  '╰' + '─'.repeat(W - 4) + '╯',
].join('\n');
// The frame the incident session sat at: the turn ENDED, the composer is back.
const COMPOSER_FRAME = [
  '╭' + '─'.repeat(W - 4) + '╮',
  '│ >' + ' '.repeat(W - 7) + '│',
  '╰' + '─'.repeat(W - 4) + '╯',
  '  ? for shortcuts',
].join('\n');
// A settled frame that is neither an approval nor a composer (kind 'none').
const NO_PROMPT_FRAME = [
  'I reviewed the diff and merged nothing.',
  '',
  'Summary of findings:',
  ' - one',
  ' - two',
].join('\n');
// The boundary the transcript ends on after Claude finishes a turn.
const END_TURN_TRANSCRIPT = JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn' } }) + '\n';

const T0 = 1_000_000;
const IDLE_LONG_MS = 10 * 60 * 1000; // well past STALE_APPROVAL_WAIT_MS (180 s)

// A fake fs.promises for lib/transcript-source's tail reader (open -> stat/read/close), backed by a
// string, so a turn-end boundary can be produced without touching the real filesystem.
function transcriptFsp(text, mtimeMs) {
  const buf = Buffer.from(text, 'utf8');
  return {
    open: async () => ({
      stat: async () => ({ size: buf.length, mtimeMs: typeof mtimeMs === 'function' ? mtimeMs() : mtimeMs }),
      read: async (target, offset, length, position) => {
        const start = Math.max(0, Math.min(position, buf.length));
        const n = Math.min(length, buf.length - start);
        buf.copy(target, offset, start, start + n);
        return { bytesRead: n };
      },
      close: async () => {},
    }),
  };
}

function world({ viewport = COMPOSER_FRAME, idleMs = 30_000, transcript = END_TURN_TRANSCRIPT } = {}) {
  const diag = [];
  const broadcasts = [];
  const timers = [];
  const sessions = new Map();
  const waitFp = createGenerationScopedMap();
  const idleNotifyState = new Map();
  const hookPark = new Set(); // the real park store's `has()` contract
  const autoApprovalBuffers = new Map();
  const state = { viewport, now: T0, reads: 0, evals: [], transcriptPath: '/virtual/transcript.jsonl' };
  const session = {
    id: 's1', type: 'pty', ptyProcess: {}, cmd: 'claude', _providerId: 'claude-code',
    lastPtyActivity: T0 - idleMs, _launchPlanGeneration: 1,
    // This session is long past its provider startup (its incident is a
    // stale approval wait), so the provider-ready gate is not the verdict under
    // test -- the admission must reach the approval/ownership checks. It was
    // launched by this CTM process (the launch stamp its spawn boundary wrote)
    // and has drawn its composer for that same generation (the gate
    // is keyed on the launch, and a composer fact for it closes the window).
    _providerLaunchPendingGeneration: 1,
    _providerComposerReadyAt: 1,
    _providerComposerReadyGeneration: 1,
  };
  sessions.set(session.id, session);

  let bindings = null;
  const recordDiagnostic = (id, kind, payload) => diag.push({ id, kind, payload });
  const sandbox = vm.createContext({
    console, Math, Promise, Buffer, JSON, setTimeout, clearTimeout, setImmediate,
    sessions, session, idleNotifyState,
    Date: { now: () => state.now },
    _isLiveTerminalSession: (s) => !!s.ptyProcess,
    _hookApprovalPark: hookPark,
    _promptIntentPending: new Map(),
    RECONCILE_QUIET_MS: 1200, RECONCILE_STALE_IDLE_MS: 60000,
    STALE_APPROVAL_WAIT_MS: 180000,
    NON_BLOCKING_WAITING_INPUT_STALE_MS: 30 * 60 * 1000,
    RESTORE_INTERRUPTION_STALE_MS: 30 * 60 * 1000,
    _sessionLaunchGeneration: () => 1,
    _stampRaisedScreen: () => {}, // stuck-screen stamp (bookkeeping; not under test here)
    _getHeadlessViewportText: async () => { state.reads += 1; return state.viewport; },
    _providerActivelyGenerating: () => false,
    _providerIdFromCmd: () => 'claude-code',
    evaluateWaitState, shouldClearWaitCard, shouldSupersedeEscalation, getStateDetector,
    stripAnsi: (x) => String(x),
    _promptIntentEnabled: () => false,
    _resumeSummaryDefaultMode: () => 'ask',
    _handleApprovalDetection: () => {},
    _markTerminalLifecycleChanged: () => {},
    _deriveApprovalBannerLabel: () => 'edit',
    recordSessionDiagnostic: recordDiagnostic,
    broadcastToAll: (m) => broadcasts.push(m),
    _settleShadowRuntimeApproval: () => {},
    publishApprovalAttention: () => {},
    _approvalAttentionFrame: () => ({ state: null }),
    _underTransientLoadSurge: () => false,
    buildSlicedPayloads: async (ids, fn) => ids.map((id) => fn(id)),
    _BROADCAST_BUILD_SLICE_MS: 8,
    _perfTracker: { runSyncProbed: (_n, fn) => fn() },
    autoApprovalBuffers,
    statusRuntime: rt,
    terminalChoice: { extractTerminalChoice: () => null },
    promptIntent: {},
    restoreRuntime: { clearRestoreState: () => {} },
    _clearRestoreInterruption: () => {},
    _markRestoreInterruptionWaiting: () => {},
    _isRestoreInterruptedSession: () => false,
    _sessionHasPendingScheduledWake: () => false,
    telemetryReceiver: { hasAuthoritativeSource: () => false },
    _reconcileWaitStateSweepInFlight: false,
    // The one clearer `_clearWaitCard`
    // (server/parts/30-wait-state.js) now marks the owner-ask outbox dirty, and the composed logical
    // source flattens `S.<field>` to the bare name. This world runs no outbox store — the same shape
    // as a machine with the owner-ask flag off — so the free identifier is null here; leaving it out
    // made every clear throw ReferenceError.
    ownerAskOutbox: null,
    // The admission gate's own deps (server/parts/14-record-runtime.js).
    INPUT_READY_GATE_ENABLED: true,
    resumePolicyForAttempt: () => ({ inputChannel: 'composer' }),
    _remoteTerminalRequiresReadyPrompt: () => true,
    _sessionRecentlyGenerating: () => false,
    // The gate's two module names, read by their require-local names in
    // the blocker body (server/parts/14-record-runtime.js requires
    // `./29-provider-waiting` and `../../../tools/lib/input-readiness`).
    inputReadiness: { providerReadyGateEnabled: () => true },
    // The status helpers the sliced server functions call (flat in the composed source).
    _markServerSessionTurnClosed: (s, ts, source) => {
      const ev = rt.closeEventForSource(source, { isBlockingWait: () => true });
      if (ev) bindings.recordEvidence(s, ev.kind, ts, source, ev.meta);
    },
    _standupIsBlockingWaitingReason: (r) => ['approval', 'choice', 'plan', 'interrupted'].includes(String(r || '').toLowerCase()),
    _standupWaitingReason: (_id, s) => String(s?._waitingForInputReason || ''),
    _standupHasRecentNonResolvingInput: () => false,
    _serverObservedTimeMs: (value) => Number(value) || 0,
    // server/parts/30-wait-state.js: the reconcile raise stores its label through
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
    completeRestore: {},
  });
  sandbox._waitStateGet = (id) => waitFp.get(id, 1);
  sandbox._waitStateSet = (id, _s, v) => waitFp.set(id, 1, v);
  sandbox._waitStateDelete = (id) => waitFp.deleteGeneration(id, 1);
  // reconcile and the wait-card clears route the label and inbox menu through these
  // helpers (server/parts/30-wait-state.js); the menu parser itself is pinned by owner-asks-choice.test.js.
  slice('_clearChoiceMenu', sandbox);
  slice('_setReconciledWaitLabel', sandbox);
  sandbox._captureChoiceMenu = () => null;
  // the provider-waiting half of the gate, sliced from the shipped
  // logical source rather than stubbed, so the launch-stamp / ready-composer generation
  // semantics the admission reads here are the production ones.
  slice('_providerComposerReadyGeneration', sandbox);
  slice('_providerComposerReadyAt', sandbox);
  slice('_providerLaunchPendingGeneration', sandbox);
  sandbox.providerWaiting = { _providerLaunchPendingGeneration: sandbox._providerLaunchPendingGeneration };

  bindings = rt.createBindings({
    getSession: (id) => sessions.get(id),
    providerIdForSession: () => 'claude-code',
    recordDiagnostic,
    markHeartbeatDirty: () => {}, wakeQueue: () => {}, detectorFor: () => getStateDetector('claude-code'), mouseProvoked: () => false,
    markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {},
    stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: (s) => !!s.ptyProcess,
    hasPendingWake: () => false, fsp: transcriptFsp(transcript, () => state.now),
    dropWaitFingerprint: (s) => sandbox._waitStateDelete(s.id, s),
    clearWaitFields: (s) => sandbox._clearServerWaitingForInput(s.id, s),
    onVerdictStatus: () => {},
    nowMs: () => state.now,
    reconcileQuietMs: () => 1200,
    setTimer: (fn, ms) => { const t = { fn, due: state.now + ms, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.live = false; },
    isBlockingWaitReason: (r) => ['approval', 'choice', 'plan', 'interrupted'].includes(String(r || '').toLowerCase()),
    evaluateWait: (id, opts) => { state.evals.push({ id, at: state.now, ...opts }); return sandbox.reconcileSessionWaitState(id, opts); },
    probeIdle: () => {},
  });
  sandbox._statusBindings = bindings;
  sandbox._recordWaitCleared = bindings.recordWaitCleared;

  sandbox.reconcileSessionWaitState = slice('reconcileSessionWaitState', sandbox);
  slice('_clearWaitCard', sandbox);
  slice('_clearServerWaitingForInput', sandbox);
  sandbox._isServerWaitingForInput = slice('_isServerWaitingForInput', sandbox);
  sandbox._remoteTerminalSubmissionBlocker = slice('_remoteTerminalSubmissionBlocker', sandbox);
  sandbox.completeRestore._isServerWaitingForInput = sandbox._isServerWaitingForInput;
  const startTurn = () => bindings.recordEvidence(session, EVIDENCE.AGENT_TURN_START, state.now - 40_000, 'hook-start');

  const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
  async function advance(ms) {
    const end = state.now + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.due <= end).sort((x, y) => x.due - y.due)[0];
      if (!next) break;
      next.live = false;
      state.now = Math.max(state.now, next.due);
      next.fn();
      await flush();
    }
    state.now = end;
    await flush();
  }
  return { sandbox, session, b: bindings, diag, broadcasts, state, sessions, waitFp, timers, advance, flush, startTurn };
}

// The incident's wait shape: the shadow approver set the flags directly at detection.
function holdApprovalWait(w, { at = w.state.now - 5000, fp = 'shadow:deadbeef', owner = 'shadow-approver' } = {}) {
  w.session._waitingForInput = true;
  w.session._waitingForInputReason = 'approval';
  w.session._waitingForInputMessage = '';
  w.session._waitingForInputAt = at;
  if (fp) w.sandbox._waitStateSet(w.session.id, w.session, { fp, owner, raisedAt: at });
  return at;
}

// A released, not-stable detection: the flags stay set (by design) and nothing else is recorded.
function releasedNotStable(w, at) {
  w.session._waitingForInput = true;
  w.session._waitingForInputReason = 'approval';
  w.session._waitingForInputAt = at;
  w.session.lastPtyActivity = at;
}

test('shouldClearWaitCard: a shadow-approver-owned wait clears only on positive moved-on evidence, never on a bare none frame', () => {
  const raised = 1_000_000;
  // The approver's admission (classifyProviderInteraction) can see a live widget the provider's
  // detectWaitingInput cannot (Codex), so a `none` frame is NOT proof the prompt is gone; the
  // composer (`input`/`finished`), fresh output, or the stale-approval safety net clears it.
  for (const prevOwner of ['shadow-approver', 'escalation']) {
    assert.equal(shouldClearWaitCard({ wsKind: 'none', prevOwner, lastSignificantOutput: raised, raisedAt: raised }).clear, false, `${prevOwner}-owned none frame is kept`);
    assert.equal(shouldClearWaitCard({ wsKind: 'none', prevOwner, lastSignificantOutput: raised + 1, raisedAt: raised }).reason, 'fresh-output');
  }
  // Moved-on frames clear for both CTM owners (unchanged contract).
  for (const wsKind of ['input', 'finished']) {
    assert.equal(shouldClearWaitCard({ wsKind, prevOwner: 'shadow-approver', lastSignificantOutput: raised, raisedAt: raised }).clear, true);
    assert.equal(shouldClearWaitCard({ wsKind, prevOwner: 'escalation', lastSignificantOutput: raised, raisedAt: raised }).clear, true);
  }
});

test('bindings.approvalWaitIsStale: pure decision (blocking approval wait, no record, age + output quiet past N)', () => {
  const w = world({ idleMs: IDLE_LONG_MS });
  assert.equal(w.b.staleApprovalWaitMs, 180000);
  const base = { now: w.state.now, sinceOutput: IDLE_LONG_MS, hasLiveRecord: false };
  const held = { _waitingForInput: true, _waitingForInputReason: 'approval', _waitingForInputAt: 0 };
  assert.equal(w.b.holdsBlockingWait(held), true);
  const aged = { ...held, _waitingForInputAt: w.state.now - IDLE_LONG_MS };
  assert.equal(w.b.approvalWaitIsStale(aged, base), true);
  assert.equal(w.b.approvalWaitIsStale(aged, { ...base, hasLiveRecord: true }), false, 'a live record holds it');
  assert.equal(w.b.approvalWaitIsStale({ ...aged, _waitingForInputAt: w.state.now - 1000 }, base), false, 'too young');
  assert.equal(w.b.approvalWaitIsStale(aged, { ...base, sinceOutput: 1000 }), false, 'still emitting output');
  assert.equal(w.b.approvalWaitIsStale({ ...aged, _waitingForInputReason: 'input' }, base), false, 'not a blocking reason');
  assert.equal(w.b.approvalWaitIsStale({ ...aged, _waitingForInputReason: 'choice' }, base), false, 'only the approval reason is in scope');
  assert.equal(w.b.holdsBlockingWait({ _waitingForInput: true, _waitingForInputReason: 'input' }), false);
});

test('incident: released not-stable detection + end_turn composer → reconcile clears through the registry, admission accepts', async () => {
  const w = world();
  const detectedAt = w.state.now - 5 * 60 * 1000;
  releasedNotStable(w, detectedAt);
  // A. what server/approvals.js now registers at detection time.
  w.sandbox._waitStateSet(w.session.id, w.session, { fp: 'shadow:deadbeef', owner: 'shadow-approver', raisedAt: detectedAt });
  w.startTurn();
  assert.equal(w.sandbox._isServerWaitingForInput(w.session.id, w.session, w.state.now), true, 'the wait is real before the turn ends');
  assert.equal(w.sandbox._remoteTerminalSubmissionBlocker(w.session.id, w.session, w.state.now)?.error, 'session_waiting_for_approval');

  // The turn ends: the runtime reads the end_turn boundary and asks for an evaluation.
  w.session._transcriptBoundaryTick = 2; // the every-3rd-visit cadence
  w.b.observeTranscriptBoundary(w.session, w.state.transcriptPath, w.state.now);
  await w.flush();
  await w.advance(6000);

  assert.ok(w.state.evals.some((e) => e.reason === 'turn-end'), 'the turn-end boundary asked for an evaluation');
  assert.equal(w.session._waitingForInput, false, 'reconcile cleared the wait');
  assert.equal(w.sandbox._waitStateGet(w.session.id), undefined, 'the registry entry is gone');
  assert.equal(w.sandbox._isServerWaitingForInput(w.session.id, w.session, w.state.now), false);
  assert.equal(w.sandbox._remoteTerminalSubmissionBlocker(w.session.id, w.session, w.state.now), null, 'the submit admission accepts');
  assert.ok(w.broadcasts.some((m) => m.type === 'session-resumed'));
});

test('safety net: an approval wait with no live record, idle past N, clears with the wait-stale-cleared diagnostic', async () => {
  const w = world({ idleMs: IDLE_LONG_MS });
  const at = w.state.now - IDLE_LONG_MS;
  releasedNotStable(w, at); // no registry entry at all — the incident's shape
  // The 30 s sweep's call: no `reason`, no card. This is the branch that used to skip the session.
  await w.sandbox.reconcileSessionWaitState(w.session.id);
  assert.equal(w.session._waitingForInput, false);
  assert.equal(w.session._waitingForInputReason, '');
  const row = w.diag.find((d) => d.kind === 'wait-stale-cleared');
  assert.ok(row, 'wait-stale-cleared diagnostic recorded');
  assert.match(row.payload.evidence, /no-live-approval-record/);
  assert.equal(row.payload.thresholdMs, 180000);
  assert.equal(w.sandbox._isServerWaitingForInput(w.session.id, w.session, w.state.now), false);
  assert.equal(w.sandbox._remoteTerminalSubmissionBlocker(w.session.id, w.session, w.state.now), null);
});

test('safety net: every live approval record holds the wait (escalation entry, review in flight, hook park, attention chip, fresh output, hook-raised fields)', async () => {
  const cases = [
    ['escalation-owned registry entry', (w) => w.sandbox._waitStateSet(w.session.id, w.session, { fp: 'esc:deploy', owner: 'escalation', raisedAt: w.state.now - IDLE_LONG_MS })],
    ['approver review in flight', (w) => w.sandbox.autoApprovalBuffers.set(w.session.id, { reviewing: true })],
    ['approver manual-review hold', (w) => w.sandbox.autoApprovalBuffers.set(w.session.id, { manualReview: { fingerprint: 'x' } })],
    ['parked hook approval', (w) => w.sandbox._hookApprovalPark.add(w.session.id)],
    ['published attention request', (w) => { w.sandbox._approvalAttentionFrame = () => ({ state: { requestId: 'apr-1' } }); }],
    ['hook-raised wait fields', (w) => { w.session._waitFieldsFromHook = true; }],
    ['fresh output (idle < N)', (w) => { w.session.lastPtyActivity = w.state.now - 1000; }],
    ['wait younger than N', (w) => { w.session._waitingForInputAt = w.state.now - 1000; }],
  ];
  for (const [label, arm, viewport = NO_PROMPT_FRAME] of cases) {
    const w = world({ viewport, idleMs: IDLE_LONG_MS });
    releasedNotStable(w, w.state.now - IDLE_LONG_MS);
    arm(w);
    await w.sandbox.reconcileSessionWaitState(w.session.id);
    assert.equal(w.session._waitingForInput, true, `not cleared: ${label}`);
    assert.equal(w.diag.some((d) => d.kind === 'wait-stale-cleared'), false, `no stale-clear diagnostic: ${label}`);
  }
});

test('a genuine live approval prompt is never cleared by the turn-end hook or the safety net', async () => {
  const w = world({ viewport: APPROVAL_CARD, idleMs: IDLE_LONG_MS });
  releasedNotStable(w, w.state.now - IDLE_LONG_MS);
  w.startTurn();
  w.session._transcriptBoundaryTick = 2;
  w.b.observeTranscriptBoundary(w.session, w.state.transcriptPath, w.state.now);
  await w.flush();
  await w.advance(6000);
  assert.equal(w.session._waitingForInput, true, 'the live widget keeps the wait');
  assert.ok(w.sandbox._waitStateGet(w.session.id)?.fp, 'and it stays registered');
  assert.equal(w.diag.some((d) => d.kind === 'wait-stale-cleared'), false);
});
