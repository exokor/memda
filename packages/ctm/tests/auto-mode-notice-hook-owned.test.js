'use strict';
//
// A session can sit for hours on Claude Code's auto-mode billing notice ("We're changing auto mode to
// no longer charge for classifier requests …" / "Enter to continue · Esc to cancel") when CTM's
// PreToolUse hook has ALLOWED the held call: the session is then protocol-approver-owned
// (`session._approvalHookEnabled`) and `server/approvals.js`'s `_handleApprovalRescueMiss` — the
// stand-down the journal records as `protocol_approver_owner` — returns BEFORE any screen evaluation.
// Its sibling `_handleApprovalDetection` schedules the wait evaluation first (:270), so reconcile never
// classifies the screen and the checked one-Enter auto-continue (`server/parts/13-remote-terminal.js`
// `_maybeAutoContinueAutoModeNotice`, reached only from `reconcileSessionWaitState`) never runs.
//
// This suite drives the REAL functions, never a re-implementation:
//   * `_handleApprovalRescueMiss` + `_protocolApproverOwns`, sliced verbatim out of
//     server/approvals.js into the sandbox;
//   * the real scheduler + reconcile + ledger (`lib/session-status-runtime`,
//     `reconcileSessionWaitState` sliced from the composed server source) — the same construction
//     tests/session-status-wait-screen.test.js uses;
//   * the real notice helper (`_maybeAutoContinueAutoModeNotice` + `_autoModeNoticeHit` +
//     `_autoModeNoticeLane`) and the real detector (`workers/state-detectors/claude-code.js`);
//   * the real idle prober (`lib/idle-notify.js`'s `checkIdleNotify` + `_idlePromptDetections`).
// Test hygiene: no process.env writes, no DB, no server, no ports (mock clock, `vm` sandboxes).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { extractFunctionSource, readLogicalSource } = require('./helpers/source-slice');
const rt = require('../lib/session-status-runtime');
const { evaluateWaitState, shouldClearWaitCard, shouldSupersedeEscalation } = require('../lib/wait-state');
const { createGenerationScopedMap } = require('../lib/generation-scoped-map');
const { getStateDetector } = require('../workers/state-detectors');
const claude = require('../workers/state-detectors/claude-code');

// The composed logical server source, plus lib/idle-notify.js with its `_deps.` seam prefix
// stripped — the same convention tests/session-status-wait-screen.test.js uses, so the moved
// idle-notify bodies resolve their free identifiers against this sandbox.
const SERVER_SRC = readLogicalSource(path.resolve(__dirname, '..', 'server.js'))
  + '\n' + fs.readFileSync(path.join(__dirname, '..', 'lib', 'idle-notify.js'), 'utf8')
    .replace(/\b_deps\./g, '')
    .replace(/\nmodule\.exports = [\s\S]*$/, '');
const APPROVER_SRC = fs.readFileSync(path.join(__dirname, '..', 'server', 'approvals.js'), 'utf8');

// ── The incident's screen (a Claude Code binary template) ───────────────────────────
// Title + paragraphs verbatim from the binary; the gateway host is a made-up fixture host and every
// line is wrapped at 80 columns, exactly as Ink paints it in an 80-column lane.
const NOTICE_FOOTER = 'Enter to continue · Esc to cancel';
const NOTICE_TITLE = "We're changing auto mode to no longer charge for classifier requests in Claude Code.";
const NOTICE_PARAGRAPHS = [
  "However, this session isn't eligible because your requests go through gateway.example.test, which isn't compatible with this update.",
  'Auto mode works for now, and its classifier requests are billed as before. An upcoming release removes this fallback. In sessions like this one, each checked action will then be asked about or denied.',
  'To fix it and access the new version of auto mode, ask your gateway to implement:',
  'https://code.claude.com/docs/en/auto-mode-classifier-billing',
];

function wrap80(text) {
  const out = [];
  for (const paragraph of String(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(' ')) {
      if (!line) line = word;
      else if (line.length + 1 + word.length <= 80) line += ` ${word}`;
      else { out.push(line); line = word; }
    }
    out.push(line);
  }
  return out.join('\n');
}

const NOTICE_SCREEN = [
  wrap80(NOTICE_TITLE),
  '',
  wrap80(NOTICE_PARAGRAPHS[0]),
  '',
  wrap80(NOTICE_PARAGRAPHS[1]),
  '',
  wrap80(NOTICE_PARAGRAPHS[2]),
  wrap80(NOTICE_PARAGRAPHS[3]),
  '',
  NOTICE_FOOTER,
  '',
].join('\n');
// The same notice with another dialog's question on screen — the existing veto holds.
const VETOED_SCREEN = `Do you want to proceed?\n${NOTICE_SCREEN}`;

// The generic idle-pattern table, evaluated out of the composed source (it is a `const [...]`, so
// the function extractor cannot slice it). The table deliberately carries no Claude notice entry —
// the notice is the Claude adapter's own detection (workers/state-detectors/claude-code.js).
function idlePatternTable() {
  const start = SERVER_SRC.indexOf('const IDLE_PROMPT_PATTERNS = [');
  const end = SERVER_SRC.indexOf('const IDLE_NOTIFY_DELAY_MS', start);
  assert.ok(start > 0 && end > start, 'IDLE_PROMPT_PATTERNS block must be found');
  const ctx = {};
  vm.runInNewContext(`${SERVER_SRC.slice(start, end)}\nthis.patterns = IDLE_PROMPT_PATTERNS;`, ctx);
  return ctx.patterns;
}

const T0 = 1_000_000;

// ── The world ───────────────────────────────────────────────────────────────────────────────────
// The real scheduler/ledger runtime on a mock clock, with the sliced server functions bound to the
// stubs their free identifiers need (the house pattern of tests/session-status-wait-screen.test.js).
function world({ providerId = 'claude-code', viewport = NOTICE_SCREEN, agentType } = {}) {
  const diag = [];
  const broadcasts = [];
  const sessions = new Map();
  const waitFp = createGenerationScopedMap();
  const timers = [];
  const writes = [];
  const logs = [];
  const state = { viewport, now: T0, reads: 0, evals: [], fired: [] };
  const session = {
    id: 's1',
    type: 'pty',
    ptyProcess: { write: () => true },
    cmd: providerId === 'codex' ? 'codex' : 'claude',
    _providerId: providerId,
    agentType: agentType || (providerId === 'codex' ? 'codex' : 'claude'),
    _launchPlanGeneration: 1,
    // The incident's session: the PreToolUse hook owns approvals.
    _approvalHookEnabled: true,
    lastPtyActivity: T0 - 30_000,
  };
  sessions.set(session.id, session);
  const sandbox = vm.createContext({
    console: { log: (...a) => logs.push(a.map(String).join(' ')), warn() {}, error() {}, info() {}, debug() {} },
    Math, Promise, sessions, session,
    Date: { now: () => state.now },
    setTimeout: (fn, ms) => { const t = { fn, ms, due: state.now + ms, live: true }; timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.live = false; },
    _isLiveTerminalSession: (s) => !!(s && s.ptyProcess),
    _hookApprovalPark: new Map(),
    _promptIntentPending: new Map(),
    RECONCILE_QUIET_MS: 1200, RECONCILE_STALE_IDLE_MS: 60000,
    _sessionLaunchGeneration: () => 1,
    _stampRaisedScreen: () => {}, // stuck-screen stamp (bookkeeping; not under test here)
    _getHeadlessViewportText: async () => { state.reads += 1; return state.viewport; },
    _getHeadlessViewportRead: async () => ({ ok: true, text: state.viewport }),
    _writeLifecyclePty: (_s, data, source) => { writes.push({ data, source }); return { posted: true, inputSeq: writes.length }; },
    flags: { boolFlag: () => true },
    _remoteTerminalAgentType: (s) => s?.agentType || '',
    _terminalProcessGeneration: (s) => Number(s?._launchPlanGeneration || 0),
    errorSink: { report() {} },
    IDLE_PROMPT_PATTERNS: idlePatternTable(),
    approvalAgent: require('../approval-agent'),
    sessionPolicy: require('../lib/session-class').sessionPolicy,
    _suppressCtmUiRefreshActivity: () => false,
    _isActivePtyChunk: () => false,
    _isStatusOnlyPtyChunk: () => false,
    _suppressionReplay: { armPromptReplay: () => {} },
    _markBackgroundAgentsEvidence: () => {},
    _markProviderComposerReady: () => false,
    _providerRunningHoldMsForSession: () => 0,
    _providerActivelyGenerating: () => false,
    _providerIdFromCmd: () => providerId,
    evaluateWaitState, shouldClearWaitCard, shouldSupersedeEscalation,
    _blockingDialogDetection: () => null, // The generic dialog read; this file tests the notice only
    // Reconcile's ONE blocking-wait read (generic dialog, then the
    // lane menu). This sandbox evaluates reconcileSessionWaitState alone, so the module-scope helper it
    // reaches is stubbed — the same accommodation its siblings make for `_detectDialogWait: () => null`.
    _blockingWaitFor: () => null,
    getStateDetector,
    stripAnsi: (x) => String(x),
    idleNotifyState: new Map(),
    _promptIntentEnabled: () => false,
    _resumeSummaryDefaultMode: () => 'ask',
    _handleApprovalDetection: () => {},
    _markTerminalLifecycleChanged: () => {},
    _deriveApprovalBannerLabel: () => 'edit',
    recordSessionDiagnostic: (id, kind, payload) => diag.push({ id, kind, payload }),
    broadcastToAll: (m) => broadcasts.push(m),
    _settleShadowRuntimeApproval: () => {},
    publishApprovalAttention: () => {},
    _underTransientLoadSurge: () => false,
    buildSlicedPayloads: async (ids, fn) => ids.map((id) => fn(id)),
    _BROADCAST_BUILD_SLICE_MS: 8,
    _perfTracker: { runSyncProbed: (_n, fn) => fn() },
    autoApprovalBuffers: new Map(),
    statusRuntime: rt,
    terminalChoice: require('../lib/terminal-choice'),
    promptIntent: {},
    restoreRuntime: { clearRestoreState: () => {}, restoreActivitySuppressed: () => false },
    _clearRestoreInterruption: () => {},
    telemetryReceiver: { hasAuthoritativeSource: () => false },
    _reconcileWaitStateSweepInFlight: false,
    ownerAskOutbox: null,
    _setReconciledWaitLabel: (s, label) => { s._waitingForInputMessage = label || ''; s._waitingForInputChoice = null; },
    _clearChoiceMenu: (s) => { if (s) s._waitingForInputChoice = null; },
    _standupIsBlockingWaitingReason: (r) => ['approval', 'choice', 'plan', 'notice'].includes(String(r)),
    dispatchMobileNotification: () => {},
    mobileNotifications: { notifyWaitingInput: (e) => ({ kind: 'waiting-input', ...e }) },
    _composerMayClose: () => false,
    _runningEvidenceHoldUntil: () => 0,
    _unconfirmedPatternWait: () => false,
    isSessionAtLivePrompt: () => ({ live: false }),
    _markServerSessionTurnClosed: () => {},
    _markServerSessionTurnEvidence: () => {},
    _wordsMayUnstickWait: () => false,
    _selectionCardFpForSession: () => ({ fp: null }),
  });
  const b = rt.createBindings({
    getSession: (id) => sessions.get(id),
    providerIdForSession: () => providerId,
    recordDiagnostic: (id, kind, payload) => diag.push({ id, kind, payload }),
    markHeartbeatDirty: () => {}, wakeQueue: () => {}, detectorFor: () => getStateDetector(providerId), mouseProvoked: () => false,
    markTurnClosed: () => {}, broadcastList: () => {}, maybeAutoNudge: () => false, scheduleBackstop: () => {},
    stallDefaultMs: () => 600000, restoreStarting: () => false, isLiveTerminal: (s) => !!(s && s.ptyProcess),
    hasPendingWake: () => false, fsp: null,
    dropWaitFingerprint: (s) => sandbox._waitStateDelete(s.id, s),
    clearWaitFields: (s) => { s._waitingForInput = false; s._waitingForInputReason = ''; },
    onVerdictStatus: (id, st) => { if (id === 's1') state.fired.push(st); },
    nowMs: () => state.now,
    reconcileQuietMs: () => 1200,
    setTimer: (fn, ms) => { const t = { fn, ms, due: state.now + ms, live: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.live = false; },
    isBlockingWaitReason: (r) => ['approval', 'choice', 'plan', 'notice'].includes(String(r)),
    evaluateWait: (id, opts) => { state.evals.push({ id, at: state.now, ...opts }); return sandbox.reconcileSessionWaitState(id, opts); },
    probeIdle: () => {},
  });
  sandbox._statusBindings = b;
  // The scheduler `_handleApprovalRescueMiss`/`_handleApprovalDetection` call (server.js passes the
  // runtime's own function as the approvals dep).
  sandbox.scheduleWaitEvaluation = b.scheduleWaitEvaluation;
  sandbox._waitStateGet = (id) => waitFp.get(id, 1);
  sandbox._waitStateSet = (id, _s, v) => waitFp.set(id, 1, v);
  sandbox._waitStateDelete = (id) => waitFp.deleteGeneration(id, 1);
  sandbox._recordWaitCleared = b.recordWaitCleared;
  sandbox._statusLedgerVerdict = b.verdictFor;
  sandbox._getHeadlessTextRead = async () => state.viewport;

  const slice = (name, kind = 'function') => {
    const src = extractFunctionSource(SERVER_SRC, name, { kind }).text;
    vm.runInContext(`${src}\nthis.${name} = ${name};`, sandbox);
    return sandbox[name];
  };
  sandbox.reconcileSessionWaitState = slice('reconcileSessionWaitState');
  slice('_clearChoiceMenu');
  slice('_setReconciledWaitLabel');
  slice('_captureChoiceMenu');
  slice('_providerTurnFinishedDetection');
  slice('_providerWaitingInputDetection');
  slice('_providerGenerationGateState');
  const noticeHelper = slice('_maybeAutoContinueAutoModeNotice');
  slice('_autoModeNoticeHit');
  slice('_autoModeNoticeLane');
  // The reconcile call site in the composed source names the helper through its owning part
  // (`remoteTerminal._maybeAutoContinueAutoModeNotice`).
  sandbox.remoteTerminal = { _maybeAutoContinueAutoModeNotice: noticeHelper };
  slice('_prioritizeIdlePromptDetections');
  const idleDetections = slice('_idlePromptDetections');
  const checkIdleNotify = slice('checkIdleNotify');

  // `_protocolApproverOwns` is an arrow const (`sessionId => …`), which the function extractor
  // cannot slice on its own: take the verbatim source REGION that carries it together with
  // `_handleApprovalRescueMiss`, so both are the real declarations.
  const regionStart = APPROVER_SRC.indexOf('const _protocolApproverOwns =');
  const regionEnd = extractFunctionSource(APPROVER_SRC, '_handleApprovalRescueMiss', { kind: 'function' }).end;
  assert.ok(regionStart > 0 && regionEnd > regionStart, 'the rescue-miss region must exist in server/approvals.js');
  vm.runInContext(
    `${APPROVER_SRC.slice(regionStart, regionEnd)}\nthis._protocolApproverOwns = _protocolApproverOwns;\nthis._handleApprovalRescueMiss = _handleApprovalRescueMiss;`,
    sandbox,
  );
  sandbox._getAutoApprovalBuffer = () => ({});
  sandbox._throttledDetectionDebug = () => {};
  sandbox.logger = { log() {}, warn() {}, error() {} };

  const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };
  async function advance(ms) {
    const end = state.now + ms;
    for (;;) {
      const next = timers.filter((t) => t.live && t.due <= end).sort((x, y) => x.due - y.due)[0];
      if (!next) break;
      next.live = false;
      state.now = Math.max(state.now, next.due);
      await next.fn();
      await flush();
    }
    state.now = end;
    await flush();
  }
  const noticeLogs = () => logs.filter((l) => l.includes('[ctm] auto_mode_notice_continued'));
  return {
    sandbox, session, b, diag, broadcasts, state, waitFp, sessions, timers, writes, logs, noticeLogs,
    advance, flush, idleDetections, checkIdleNotify,
    rescueMiss: (msg, source) => sandbox._handleApprovalRescueMiss(session.id, msg, source),
  };
}

// ── The incident path (rescue-miss → reconcile → one checked Enter) ──────────────────────
test('the wrapped variant-b notice classifies as variant b (80-column Ink wrap)', () => {
  const hit = claude.detectAutoModeBillingNotice(NOTICE_SCREEN);
  assert.ok(hit, 'the wrapped notice must be recognised');
  assert.equal(hit.variant, 'b');
  // The wrap must not change the identity the write re-checks (the fingerprint ignores rewrap).
  assert.equal(hit.fingerprint, claude.detectAutoModeBillingNotice(
    [NOTICE_TITLE, ...NOTICE_PARAGRAPHS, NOTICE_FOOTER].join('\n'),
  ).fingerprint);
  assert.ok(NOTICE_SCREEN.split('\n').every((l) => l.length <= 80), 'every fixture line is within 80 columns');
});

test('(rescue-miss, the incident path): a hook-owned session gets exactly one "\\r" and one log line', async () => {
  const w = world();
  assert.equal(w.session._approvalHookEnabled, true, 'the PreToolUse hook owns approvals on this session');
  assert.equal(w.sandbox._protocolApproverOwns(w.session.id), true, 'the real stand-down predicate is what the incident hit');

  // The journal's own path: server/init/09.js:656-660 → 'recheck-gate-miss'.
  await w.rescueMiss({ rawText: NOTICE_SCREEN, providerId: 'claude-code', hintDetected: true, rawDetected: true }, 'recheck-gate-miss');
  await w.advance(10_000);

  assert.deepEqual(w.writes, [{ data: '\r', source: 'auto-mode-notice-continue' }]);
  assert.deepEqual(w.noticeLogs(), ['[ctm] auto_mode_notice_continued session=s1 gen=1 variant=b lane=plain']);
  assert.equal(w.state.reads > 0, true, 'the screen was actually read');
  // A second evaluation of the same generation is answered at most once.
  await w.rescueMiss({ rawText: NOTICE_SCREEN, providerId: 'claude-code', hintDetected: true, rawDetected: true }, 'recheck-gate-miss');
  await w.advance(10_000);
  assert.equal(w.writes.length, 1, 'one Enter per process generation');
  assert.equal(w.noticeLogs().length, 1);
});

test('(idle prober): the same screen on the same session is continued through the prober branch too', async () => {
  const w = world();
  w.checkIdleNotify(w.session.id, w.session, '', 250);
  const idleTimer = w.timers.shift();
  assert.ok(idleTimer && typeof idleTimer.fn === 'function', 'the idle prober armed its prompt timer');
  await idleTimer.fn();
  await w.flush();
  await w.advance(10_000);

  assert.deepEqual(w.writes, [{ data: '\r', source: 'auto-mode-notice-continue' }]);
  assert.deepEqual(w.noticeLogs(), ['[ctm] auto_mode_notice_continued session=s1 gen=1 variant=b lane=plain']);
});

test("the idle prober reports the notice as { reason:'notice' } and reaches reconcile with it", async () => {
  const w = world();
  const detections = w.idleDetections(w.session, NOTICE_SCREEN.split('\n').slice(-8).join('\n'), NOTICE_SCREEN, { source: 'idle-settle' });
  const notice = detections.find((d) => d.reason === 'notice');
  assert.ok(notice, `the notice must be classified, got ${JSON.stringify(detections)}`);
  assert.equal(notice.source, 'auto-mode-notice');
  assert.equal(notice.variant, 'b');
  assert.equal(w.diag.filter((d) => d.kind === 'waiting-input-generating-gated').length, 0);
});

// ── The existing vetoes still hold ───────────────────────────────────────────────────────
test('the same screen on a Codex session sends nothing', async () => {
  const w = world({ providerId: 'codex' });
  await w.rescueMiss({ rawText: NOTICE_SCREEN, providerId: 'codex', hintDetected: true, rawDetected: true }, 'recheck-gate-miss');
  await w.advance(10_000);
  assert.deepEqual(w.writes, [], 'the notice is Claude-only');
  assert.deepEqual(w.noticeLogs(), []);
  assert.equal(w.idleDetections(w.session, NOTICE_SCREEN, NOTICE_SCREEN).some((d) => d.reason === 'notice'), false);
});

test('a screen carrying "Do you want to" is vetoed on both paths', async () => {
  assert.equal(claude.detectAutoModeBillingNotice(VETOED_SCREEN), null, 'the veto holds');
  const w = world({ viewport: VETOED_SCREEN });
  await w.rescueMiss({ rawText: VETOED_SCREEN, providerId: 'claude-code', hintDetected: true, rawDetected: true }, 'recheck-gate-miss');
  await w.advance(10_000);
  assert.deepEqual(w.writes, []);
  assert.deepEqual(w.noticeLogs(), []);
  assert.equal(w.idleDetections(w.session, VETOED_SCREEN, VETOED_SCREEN).some((d) => d.reason === 'notice'), false);
});

// ── The stand-down invariant ─────────────────────────────────────────────────────────────
// Walk every `_protocolApproverOwns(` call in server/approvals.js and assert that a
// `scheduleWaitEvaluation(` call precedes it in the same function body. A future stand-down path
// added without the call fails here, naming the function.
function standDownViolations(source) {
  const declarations = [];
  const declRe = /(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g;
  let m;
  while ((m = declRe.exec(source))) {
    let body;
    try { body = extractFunctionSource(source, m[1], { kind: 'function' }); }
    catch { body = null; } // a nested/odd declaration the extractor cannot size is not the walk's target
    if (body) declarations.push({ name: m[1], start: body.start, end: body.end, text: body.text });
  }
  const violations = [];
  const useRe = /_protocolApproverOwns\s*\(/g;
  while ((m = useRe.exec(source))) {
    // The TIGHTEST enclosing declaration is the function body the call lives in.
    const owner = declarations
      .filter((d) => d.start <= m.index && m.index < d.end)
      .sort((a, b) => (a.end - a.start) - (b.end - b.start))[0];
    if (!owner) { violations.push({ fn: '(module scope)', reason: 'no enclosing function' }); continue; }
    const local = source.slice(owner.start, m.index);
    if (!/scheduleWaitEvaluation\s*\(/.test(local)) violations.push({ fn: owner.name, reason: 'no scheduled wait evaluation before the stand-down' });
  }
  return violations;
}

test('every _protocolApproverOwns stand-down schedules the wait evaluation first', () => {
  const violations = standDownViolations(APPROVER_SRC);
  assert.deepEqual(violations, [], `stand-down without a look: ${JSON.stringify(violations)}`);
  assert.ok(/_protocolApproverOwns\s*\(/.test(APPROVER_SRC), 'the walk must actually find stand-down sites');
  // The two stand-down sites the walk must have visited.
  const sites = (APPROVER_SRC.match(/_protocolApproverOwns\s*\(/g) || []).length;
  assert.ok(sites >= 2, `expected the detection + rescue stand-down sites, saw ${sites}`);
});

test('the invariant FAILS when the new rescue-miss line is removed (the test bites)', () => {
  const line = /^[^\n]*scheduleWaitEvaluation\(sessions\.get\(sessionId\), 'rescue-hint'\);[^\n]*\n/m;
  assert.ok(line.test(APPROVER_SRC), "the rescue-miss stand-down must schedule the evaluation with reason 'rescue-hint'");
  const mutated = APPROVER_SRC.replace(line, '');
  assert.notEqual(mutated, APPROVER_SRC);
  assert.deepEqual(standDownViolations(mutated), [{ fn: '_handleApprovalRescueMiss', reason: 'no scheduled wait evaluation before the stand-down' }]);
});

// ── The real reconcile still classifies the notice as its own wait ───────────────────────
test('reconcile surfaces the notice wait as kind notice (no regression of the surface)', async () => {
  const w = world();
  assert.equal(evaluateWaitState({ providerId: 'claude-code', viewportText: NOTICE_SCREEN }).kind, 'notice');
  await w.sandbox.reconcileSessionWaitState(w.session.id, { reason: 'rescue-hint' });
  await w.flush();
  assert.equal(w.session._waitingForInputReason, 'notice');
  assert.deepEqual(w.writes, [{ data: '\r', source: 'auto-mode-notice-continue' }]);
});
