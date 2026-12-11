'use strict';

// @test-inputs: ../lib/blocking-dialog.js ../lib/idle-notify.js ../lib/env-flags.js ../lib/program/lane-liveness.js ../lib/program/stage.js ../lib/wait-state.js ../public/js/session-phase.js ../server/parts/29-provider-waiting.js ../server/parts/30-wait-state.js ../server/parts/19-mark-server.js ../workers/state-detectors/

// any OTHER blocking dialog (not the known auto-mode notice, not an approval/choice/
// plan) becomes a fact — a `dialog` blocking wait on the session, needs_you, and a lane board stage
// `blocked` with `block_code:'dialog'` and the (redacted) excerpt.
//
// Tier: unit. No listener, no port, no DB, no child process. The reconcile cases run the REAL
// `waitState.reconcileSessionWaitState`/`_clearWaitCard`/`_detectDialogWait` with the handful of
// `server/state.js` boot bindings those parts read installed below (the counted-fakes pattern
// tests/session-wait-clear-route.test.js uses). Fixture ids are invented and no machine name appears.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');

const { detectBlockingDialog, DIALOG_FOOTER_RE, DIALOG_QUIET_MS } = require('../lib/blocking-dialog');
const idleNotify = require('../lib/idle-notify');
const flags = require('../lib/env-flags');
const Phase = require('../public/js/session-phase');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { computeLaneStage } = require('../lib/program/stage');

// ---------------------------------------------------------------------------------------------
// the detector (pure)
// ---------------------------------------------------------------------------------------------

const DIALOG_SCREEN = [
  "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  'To keep using auto mode, ask your gateway to implement',
  'https://code.claude.com/docs/en/auto-mode-classifier-billing',
  '',
  'Enter to continue · Esc to cancel',
].join('\n');

const ctx = (over = {}) => ({ composerVisible: false, recognisedKind: null, quietMs: 31000, ...over });

describe('detectBlockingDialog — footer + no composer + quiet 31 s', () => {
  test('a blocking footer with no composer after 31 s quiet is a dialog with a stable id', () => {
    const first = detectBlockingDialog(DIALOG_SCREEN, ctx());
    const second = detectBlockingDialog(DIALOG_SCREEN, ctx({ quietMs: 120000 }));
    assert.equal(first.kind, 'dialog');
    assert.match(first.dialog_id, /^[0-9a-f]{16}$/, 'dialog_id is the first 16 hex of a sha256');
    assert.equal(first.dialog_id, second.dialog_id, 'the id is stable across re-reads of the same dialog');
    assert.equal(first.footer, 'Enter to continue · Esc to cancel');
    assert.equal(DIALOG_QUIET_MS, 30000);
  });

  test('a DIFFERENT dialog has a different id', () => {
    const other = ['Delete the working tree?', '', '(y/n)'].join('\n');
    const a = detectBlockingDialog(DIALOG_SCREEN, ctx());
    const b = detectBlockingDialog(other, ctx());
    assert.notEqual(a.dialog_id, b.dialog_id);
    assert.equal(b.kind, 'dialog', '"(y/n)" is a blocking footer');
  });

  test('re-wrapping the same dialog (Ink rewraps) keeps the id', () => {
    const wrapped = DIALOG_SCREEN.replace(' in Claude Code.', '\n in Claude Code.');
    assert.equal(detectBlockingDialog(wrapped, ctx()).dialog_id, detectBlockingDialog(DIALOG_SCREEN, ctx()).dialog_id);
  });
});

describe('detectBlockingDialog — every one-signal case is null', () => {
  test('quiet 29 s is null (the 30 s window is the second signal)', () => {
    assert.equal(detectBlockingDialog(DIALOG_SCREEN, ctx({ quietMs: 29000 })), null);
  });

  test('a visible composer is null — a live widget REPLACES the composer', () => {
    assert.equal(detectBlockingDialog(DIALOG_SCREEN, ctx({ composerVisible: true })), null);
  });

  test('a recognised approval / choice / plan / notice is null', () => {
    for (const kind of ['approval', 'choice', 'plan', 'notice']) {
      assert.equal(detectBlockingDialog(DIALOG_SCREEN, ctx({ recognisedKind: kind })), null, `${kind} must not be re-classified as a dialog`);
    }
  });

  test('the idle composer footer "(shift+tab to cycle)" alone is null', () => {
    assert.equal(detectBlockingDialog('auto mode on (shift+tab to cycle)', ctx()), null);
    assert.equal(detectBlockingDialog('  ? for shortcuts', ctx()), null);
  });

  test('no footer at all is null', () => {
    assert.equal(detectBlockingDialog('plain agent prose\nwith no widget footer', ctx()), null);
    assert.equal(detectBlockingDialog('', ctx()), null);
    assert.equal(detectBlockingDialog(null, ctx()), null);
  });

  test('DIALOG_FOOTER_RE matches every supported footer line', () => {
    for (const footer of ['Enter to continue', 'Esc to cancel', 'Enter to confirm', 'Enter to select', 'Press enter to confirm', 'Continue? (y/n)']) {
      assert.equal(DIALOG_FOOTER_RE.test(footer), true, `${footer} must match the footer regex`);
    }
  });
});

describe('the excerpt is bounded and redacted', () => {
  test('<= 12 non-empty lines, <= 1,200 chars, and a secret is masked', () => {
    const lines = [];
    for (let i = 0; i < 40; i += 1) lines.push(`line ${i} ${'x'.repeat(90)}`);
    lines.push('token sk-abcdefghijklmnopqrstuvwx is here');
    lines.push('Enter to continue · Esc to cancel');
    const long = lines.join('\n');
    const out = detectBlockingDialog(long, ctx());
    assert.equal(out.kind, 'dialog');
    assert.ok(out.excerpt.split('\n').length <= 12, `excerpt kept ${out.excerpt.split('\n').length} lines`);
    assert.ok(out.excerpt.length <= 1200, `excerpt kept ${out.excerpt.length} chars`);
    assert.ok(!out.excerpt.includes('sk-abcdefghijklmnopqrstuvwx'), 'the secret must be redacted');
    assert.ok(out.excerpt.includes('redacted') || out.excerpt.includes('<secret>'), 'the redaction marker must be present');
  });
});

// ---------------------------------------------------------------------------------------------
// the wait reason is blocking (client phase + server queue arm) and reconcile maps it
// ---------------------------------------------------------------------------------------------

describe('the blocking classification (client + server)', () => {
  test('the client phase treats a dialog wait as blocking', () => {
    assert.equal(Phase.isBlockingWaitingReason('dialog'), true);
    assert.equal(Phase.isBlockingWaitingReason('DIALOG'), true);
    assert.equal(Phase.isBlockingWaitingReason('input'), false, 'non-blocking reasons stay non-blocking');
  });

  test('the server arm treats a dialog wait as blocking even when the client arm does not know it', () => {
    const S = require('../server/state');
    S.SessionPhase = { isBlockingWaitingReason: () => false }; // the client
    const markServer = require('../server/parts/19-mark-server');
    assert.equal(markServer._standupIsBlockingWaitingReason('dialog'), true);
    assert.equal(markServer._standupIsBlockingWaitingReason('DIALOG'), true);
    assert.equal(markServer._standupIsBlockingWaitingReason('input'), false);
  });
});

// The real `server/state.js` bindings the wait-state part reads, in the shape server/init/*.js
// installs at boot. Only the bindings the dialog path touches are set.
function installWaitStateBindings(viewport) {
  const S = require('../server/state');
  S.serverConfig = S.serverConfig || {};
  // server/init/01.js / 09.js: the strip helpers + their memo the terminal-tail part reads.
  S.stripTerminalReplies = require('../lib/terminal-query-protocol').stripReplies;
  S._stripAnsiMemo = new Map();
  S.getStateDetector = require('../workers/state-detectors').getStateDetector;
  // server/init/03.js / 07.js: the ledger + capability bindings reconcile's raise/clear path reads.
  S.getAgentCapabilities = require('../lib/agent-capabilities').getAgentCapabilities;
  S.observedTimeInfo = require('../lib/activity-time').observedTimeInfo;
  S._heartbeatDirtyQueue = { mark: () => true };
  S._broadcastReasonStats = { noteCoalesced: () => {} };
  // fire-and-forget fanout (branch recheck, queue wake, auto-drive, routing refresh) is not
  // part of this AC and would pull the queue/routing singletons in; `_markServerSessionTurnClosed`
  // itself still runs, so the wait fields it owns are exercised for real.
  S.runTurnClosedFanout = () => {};
  S._mainDbCensus = { runOutsideRequestZone: (fn) => fn() };
  S.queueEngine = { wake: () => {} };
  S.outputIsMouseProvoked = require('../public/js/mouse-input-class').outputIsMouseProvoked;
  S._recordStatusEvidence = () => {};
  S.isStatusFrameCurrentForGeneration = () => true;
  S.deriveChoiceLabel = () => null;
  S._promptIntentCache = new Map();
  S._promptIntentInflight = new Set();
  S.ownerAskOutbox = null;
  S._mediaStore = null;
  S.RESUME_PROJECTION_RECONCILE_ENABLED = false;
  S.shouldRepublishResumeProjection = () => false;
  S.serializeResumeAttempt = () => null;
  S.evaluateWaitState = require('../lib/wait-state').evaluateWaitState;
  S.shouldClearWaitCard = require('../lib/wait-state').shouldClearWaitCard;
  S.shouldSupersedeEscalation = require('../lib/wait-state').shouldSupersedeEscalation;
  S.terminalChoice = { extractTerminalChoice: () => null };
  S.promptIntent = {};
  S.sessions = new Map();
  S.idleNotifyState = new Map();
  S._waitStateFp = require('../lib/generation-scoped-map').createGenerationScopedMap();
  S.autoApprovalBuffers = new Map();
  S._hookApprovalPark = new Map();
  S._promptIntentPending = new Map();
  S.RESUME_PHASE = { AWAITING_USER: 'awaiting_user' };
  S.errorSink = { report: () => {} };
  S.wss = { clients: new Set() };
  S._settleShadowRuntimeApproval = () => {};                 // init/08.js:782
  S.publishApprovalAttention = () => {};                     // init/06.js:520
  S._recordWaitCleared = () => {};
  S._handleApprovalDetection = () => {};
  S._approvalAttentionFrame = () => null;
  S._sessionDiagnosticCoalescer = { record: () => false };
  S.sessionDiagnostics = { record: () => null };
  S.statusRuntime = { closeEventForSource: () => null, verdictFor: () => ({ status: 'unknown' }) };
  S._statusBindings = {
    currentWaitViewport: (session, text) => ({ read: 'ok', branch: 'test', text }),
    readWaitViewport: async () => (typeof viewport === 'function' ? viewport() : viewport),
    holdsBlockingWait: () => false,
    keepBlockingWait: () => false,
    cardKeyFor: (session, kind) => `${kind}:card`,
    cardSeenTwice: () => true,
    cardGoneTwice: () => true,
    scheduleWaitEvaluation: () => {},
    clearStaleApprovalWait: () => false,
    recordSessionDiagnostic: () => {},
    _getHeadlessViewportText: async () => (typeof viewport === 'function' ? viewport() : viewport),
  };
  return S;
}

describe('reconcile maps a dialog screen to `_waitingForInputReason: dialog`', () => {
  test('the raise sets the reason, the wait fields and the dialog fact', async () => {
    const S = installWaitStateBindings(DIALOG_SCREEN);
    const waitState = require('../server/parts/30-wait-state');
    const session = { id: 'sess-dialog-1', type: 'pty', ptyProcess: {}, cmd: 'claude', _providerId: 'claude-code', status: 'running', lastPtyActivity: Date.now() - 31000, _launchPlanGeneration: 1 };
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id);

    assert.equal(result.raised, true, `the dialog must raise a card (got ${JSON.stringify(result)})`);
    assert.equal(session._waitingForInput, true);
    assert.equal(session._waitingForInputReason, 'dialog');
    assert.ok(session._blockingDialog && typeof session._blockingDialog === 'object');
    assert.match(session._blockingDialog.dialog_id, /^[0-9a-f]{16}$/);
    assert.equal(session._blockingDialog.excerpt, detectBlockingDialog(DIALOG_SCREEN, ctx()).excerpt);
  });

  test('a frame still inside the quiet window does not raise', async () => {
    const S = installWaitStateBindings(DIALOG_SCREEN);
    const waitState = require('../server/parts/30-wait-state');
    const session = { id: 'sess-dialog-young', type: 'pty', ptyProcess: {}, cmd: 'claude', _providerId: 'claude-code', status: 'running', lastPtyActivity: Date.now() - 20000, _launchPlanGeneration: 1 };
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id);
    assert.equal(result.raised, false);
    assert.notEqual(session._waitingForInputReason, 'dialog');
  });
});

// ---------------------------------------------------------------------------------------------
// a live lane in a dialog wait is `blocked` / `block_code: dialog` on the board
// ---------------------------------------------------------------------------------------------

describe('lane liveness + board stage', () => {
  const dialogSession = (over = {}) => ({
    id: 'sess-lane-dialog', ptyProcess: {}, _waitingForInput: true, _waitingForInputReason: 'dialog',
    _blockingDialog: { dialog_id: 'a1e079bdb19ddc0a', excerpt: 'Enter to continue · Esc to cancel' },
    ...over,
  });

  test('a live dialog wait stays live (never resumed/ended as stopped) and carries block_code dialog + the excerpt', () => {
    const liveness = laneLiveness(dialogSession());
    assert.equal(liveness.state, 'live', 'a session waiting on a key is running: program-close, lane-wake and lane_resume read live');
    assert.equal(liveness.block_code, 'dialog');
    assert.equal(liveness.dialog, 'Enter to continue · Esc to cancel');
    assert.equal(liveness.dialog_id, 'a1e079bdb19ddc0a');
  });

  test('computeLaneStage returns {stage: blocked, block_code: dialog, dialog: <excerpt>}', () => {
    const liveness = laneLiveness(dialogSession());
    assert.deepEqual(computeLaneStage({ ctmSessionId: 'sess-lane-dialog' }, [], () => false, null, liveness), {
      stage: 'blocked',
      block_code: 'dialog',
      dialog: 'Enter to continue · Esc to cancel',
      dialog_id: 'a1e079bdb19ddc0a',
    });
  });

  test('a quarantined lane keeps its own block_code and priority', () => {
    const liveness = laneLiveness(dialogSession(), {
      resumeBlockOf: () => ({ code: 'resume_no_frame', message: 'the lane never reached its composer', dialog: 'add_dir_trust' }),
    });
    assert.equal(liveness.state, 'blocked');
    assert.equal(liveness.block_code, 'resume_no_frame', 'quarantine outranks the dialog wait');
    assert.equal(liveness.dialog, 'add_dir_trust');
    assert.equal(liveness.dialog_id, undefined);
  });

  test('a live session with any other wait reason is unchanged', () => {
    for (const reason of ['', 'input', 'finished', 'approval']) {
      assert.deepEqual(laneLiveness(dialogSession({ _waitingForInputReason: reason })), { state: 'live', parked_at: null, park_reason: null });
    }
    // The reason alone is not enough: a dialog id with no live wait flag is not a block.
    assert.equal(laneLiveness({ id: 's', ptyProcess: {}, _waitingForInputReason: 'dialog' }).state, 'live');
  });
});

// ---------------------------------------------------------------------------------------------
// the wait clears on the next read without the footer
// ---------------------------------------------------------------------------------------------

describe('the wait clears when the footer is gone', () => {
  test('the next read without the footer clears the reason and the dialog fact', async () => {
    let screen = DIALOG_SCREEN;
    const S = installWaitStateBindings(() => screen);
    const waitState = require('../server/parts/30-wait-state');
    const session = { id: 'sess-dialog-clear', type: 'pty', ptyProcess: {}, cmd: 'claude', _providerId: 'claude-code', status: 'running', lastPtyActivity: Date.now() - 31000, _launchPlanGeneration: 1 };
    S.sessions.set(session.id, session);

    const raised = await waitState.reconcileSessionWaitState(session.id);
    assert.equal(raised.raised, true);
    assert.equal(session._waitingForInputReason, 'dialog');

    // The dialog is answered: the footer is gone and the ready composer is back.
    screen = ['╭──────────╮', '│ >        │', '╰──────────╯', '  ? for shortcuts'].join('\n');
    const cleared = await waitState.reconcileSessionWaitState(session.id);

    assert.equal(cleared.cleared, true, `the wait must clear (got ${JSON.stringify(cleared)})`);
    assert.equal(session._waitingForInput, false);
    assert.equal(session._waitingForInputReason, '');
    assert.equal(session._blockingDialog, null);
  });
});

// ---------------------------------------------------------------------------------------------
// with the flag at '0' nothing changes vs base
// ---------------------------------------------------------------------------------------------

describe('CTM_BLOCKING_DIALOG_WAIT=0 is inert', () => {
  test('the flag is registered and default-ON, off only on a falsy token', () => {
    const saved = process.env.CTM_BLOCKING_DIALOG_WAIT;
    try {
      delete process.env.CTM_BLOCKING_DIALOG_WAIT;
      assert.equal(flags.boolFlag('CTM_BLOCKING_DIALOG_WAIT', true), true);
      process.env.CTM_BLOCKING_DIALOG_WAIT = '0';
      assert.equal(flags.boolFlag('CTM_BLOCKING_DIALOG_WAIT', true), false);
      process.env.CTM_BLOCKING_DIALOG_WAIT = '1';
      assert.equal(flags.boolFlag('CTM_BLOCKING_DIALOG_WAIT', true), true);
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_DIALOG_WAIT;
      else process.env.CTM_BLOCKING_DIALOG_WAIT = saved;
    }
  });

  test('with the flag at 0 the reconcile detector refuses and the prober pushes no dialog', async () => {
    const saved = process.env.CTM_BLOCKING_DIALOG_WAIT;
    process.env.CTM_BLOCKING_DIALOG_WAIT = '0';
    try {
      installWaitStateBindings(DIALOG_SCREEN);
      const waitState = require('../server/parts/30-wait-state');
      assert.equal(waitState._detectDialogWait('claude-code', DIALOG_SCREEN, 60000), null);

      idleNotify.configure({
        IDLE_PROMPT_PATTERNS: [], terminalChoice: { extractTerminalChoice: () => null },
        _providerWaitingInputDetection: () => null, _providerTurnFinishedDetection: () => false,
        _providerGenerationGateState: () => ({ activelyGenerating: false, heldByRecentEvidence: false }),
        _providerIdFromCmd: () => 'claude-code', recordSessionDiagnostic: () => {},
        approvalAgent: { hasComposerStatusFooter: () => false },
        idleNotifyState: new Map(), _serverObservedTimeMs: () => Date.now() - 60000,
      });
      const session = { id: 'sess-off', cmd: 'claude', _providerId: 'claude-code', lastPtyActivity: Date.now() - 60000 };
      const detections = idleNotify._idlePromptDetections(session, DIALOG_SCREEN, DIALOG_SCREEN, {});
      assert.equal(detections.some((d) => d.reason === 'dialog'), false, 'no dialog detection with the flag off');
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_DIALOG_WAIT;
      else process.env.CTM_BLOCKING_DIALOG_WAIT = saved;
    }
  });

  test('with the flag ON the prober pushes the dialog detection', () => {
    const saved = process.env.CTM_BLOCKING_DIALOG_WAIT;
    delete process.env.CTM_BLOCKING_DIALOG_WAIT;
    try {
      idleNotify.configure({
        IDLE_PROMPT_PATTERNS: [], terminalChoice: { extractTerminalChoice: () => null },
        _providerWaitingInputDetection: () => null, _providerTurnFinishedDetection: () => false,
        _providerGenerationGateState: () => ({ activelyGenerating: false, heldByRecentEvidence: false }),
        _providerIdFromCmd: () => 'claude-code', recordSessionDiagnostic: () => {},
        approvalAgent: { hasComposerStatusFooter: () => false },
        idleNotifyState: new Map(), _serverObservedTimeMs: () => Date.now() - 60000,
      });
      const session = { id: 'sess-on', cmd: 'claude', _providerId: 'claude-code', lastPtyActivity: Date.now() - 60000 };
      const detections = idleNotify._idlePromptDetections(session, DIALOG_SCREEN, DIALOG_SCREEN, {});
      const dialog = detections.find((d) => d.reason === 'dialog');
      assert.ok(dialog, 'the prober must classify the dialog');
      assert.equal(dialog.dialog.kind, 'dialog');
    } finally {
      if (saved === undefined) delete process.env.CTM_BLOCKING_DIALOG_WAIT;
      else process.env.CTM_BLOCKING_DIALOG_WAIT = saved;
    }
  });
});

// ---------------------------------------------------------------------------------------------
// the codex "Hooks need review" menu and the LATCH.
//
// Not a detection failure: the codex detector reads the menu as a blocking `choice`. The failure is
// one of who ASKED. `reconcileSessionWaitState` refuses to
// raise a fresh card on a frame it was not *sent* to read — `server/parts/30-wait-state.js:736`
// (quiet > RECONCILE_STALE_IDLE_MS) and `:738` (moving, no card) both return early unless
// `opts.reason` is set — and the idle-settle pass, the only trigger a painted prompt had, called it
// with no reason at all. Codex repaints its TUI continuously, so the menu is a moving frame:
// the wait never latches, the status stays "Unknown", and the phone send gate never clears.
//
// These cases drive the REAL `reconcileSessionWaitState` (the same call `_statusBindings.
// scheduleWaitEvaluation` makes, via lib/session-status-runtime.js) over this menu's own bytes,
// and pin both halves: WITH a reason the menu latches; WITHOUT one it does not.
// ---------------------------------------------------------------------------------------------

// The codex "Hooks need review" screen, with the
// U+203A (›) selection glyph on option 1 — the same bytes tests/provider-ready-gate.test.js uses.
const CODEX_HOOKS_MENU = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '',
  '› 1. Review hooks',
  '  2. Trust all and continue',
  '  3. Continue without trusting (hooks won\'t run)',
  '',
  ' enter confirm · esc skip',
].join('\n');
// The menu with a genuinely NEWER composer painted below its footer: menu chrome is scrollback, the
// composer is the live screen (codex.js `hasLaterLiveComposer`).
const CODEX_HOOKS_MENU_STALE = `${CODEX_HOOKS_MENU}\n› \ngpt-5.6-sol xhigh · ~/ws/project`;

const codexMenuSession = (over = {}) => ({
  id: 'sess-codex-menu', type: 'pty', ptyProcess: {}, cmd: 'codex', _providerId: 'codex',
  status: 'running', lastPtyActivity: Date.now() - 300, _launchPlanGeneration: 1, ...over,
});

describe('a SCHEDULED evaluation latches the live codex hooks menu; the stale menu is not latched', () => {
  test('the incident screen latches _waitingForInput with reason `choice`', async () => {
    assert.ok(CODEX_HOOKS_MENU.includes('›'), 'the fixture keeps the real U+203A selection glyph');
    const S = installWaitStateBindings(CODEX_HOOKS_MENU);
    const waitState = require('../server/parts/30-wait-state');
    const session = codexMenuSession();
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id, { reason: 'blocking-prompt' });

    assert.equal(result.raised, true, `the menu must raise a card (got ${JSON.stringify(result)})`);
    assert.equal(session._waitingForInput, true);
    assert.equal(session._waitingForInputReason, 'choice');
  });

  test('a session quiet longer than RECONCILE_STALE_IDLE_MS still latches when the evaluation carries a reason', async () => {
    const S = installWaitStateBindings(CODEX_HOOKS_MENU);
    const waitState = require('../server/parts/30-wait-state');
    const session = codexMenuSession({ id: 'sess-codex-menu-quiet', lastPtyActivity: Date.now() - 120000 });
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id, { reason: 'blocking-prompt' });

    assert.equal(result.raised, true, `a scheduled read may look at a quiet frame (got ${JSON.stringify(result)})`);
    assert.equal(session._waitingForInput, true);
    assert.equal(session._waitingForInputReason, 'choice');
  });

  test('the STALE menu (the menu, then a newer composer) is never latched', async () => {
    const S = installWaitStateBindings(CODEX_HOOKS_MENU_STALE);
    const waitState = require('../server/parts/30-wait-state');
    const session = codexMenuSession({ id: 'sess-codex-menu-stale' });
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id, { reason: 'blocking-prompt' });

    assert.notEqual(result.raised, true, `scrollback is not a live prompt (got ${JSON.stringify(result)})`);
    assert.notEqual(session._waitingForInput, true);
    assert.notEqual(session._waitingForInputReason, 'choice');
  });
});

describe('the reason-less trigger is exactly what left the incident unlatched', () => {
  const waitStateSrc = () => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'server', 'parts', '30-wait-state.js'), 'utf8');

  test('the two reason-less refusals are still there (30-wait-state.js:736 / :738)', () => {
    const src = waitStateSrc();
    assert.match(src, /if \(moving && !hasCard && !opts\?\.reason\) return result\(\);/, 'the moving-no-card guard must still need a reason');
    assert.match(src, /sinceOutput > RECONCILE_STALE_IDLE_MS[\s\S]{0,120}!opts\?\.reason/, 'the stale-idle guard must still need a reason');
  });

  test('(a): the same live menu on a MOVING frame is refused by the reason-less call — the idle-settle pass', async () => {
    const S = installWaitStateBindings(CODEX_HOOKS_MENU);
    const waitState = require('../server/parts/30-wait-state');
    const session = codexMenuSession({ id: 'sess-rc2-moving' });
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id); // no opts.reason — lib/idle-notify.js's old call

    assert.notEqual(session._waitingForInput, true, `a repainting menu never latched (got ${JSON.stringify(result)})`);
    assert.notEqual(result.raised, true);
  });

  test('(b): and a frame quiet longer than RECONCILE_STALE_IDLE_MS is refused too', async () => {
    const S = installWaitStateBindings(CODEX_HOOKS_MENU);
    const waitState = require('../server/parts/30-wait-state');
    const session = codexMenuSession({ id: 'sess-rc2-quiet', lastPtyActivity: Date.now() - 120000 });
    S.sessions.set(session.id, session);

    const result = await waitState.reconcileSessionWaitState(session.id);

    assert.notEqual(session._waitingForInput, true, `the stale-idle refusal drops it too (got ${JSON.stringify(result)})`);
    assert.notEqual(result.raised, true);
  });

  // A second blocking menu of the SAME reason (`choice`), so the fingerprint test can prove that the
  // identity is the reason + generation and that the CLEARING (not a byte fingerprint) is what makes a
  // later menu ask again. This is codex's resume CWD chooser (`codex.js` CODEX_RESUME_CWD_*).
  const CODEX_CWD_CHOOSER = [
    'Choose working directory to resume this session',
    '› 1. Use session directory',
    '  2. Use a different directory',
  ].join('\n');

  // The idle prober with the REAL `_providerWaitingInputDetection` dep, a counting detector, and a
  // recorded `scheduleWaitEvaluation` seam — the smallest harness that exercises the chunk path for
  // real (the prober's other deps are the counted fakes the idle-prober tests use).
  function configureCodexProbe({ states = new Map() } = {}) {
    const providerWaiting = require('../server/parts/29-provider-waiting');
    const requests = [];
    const counts = { detector: 0 };
    idleNotify.configure({
      IDLE_NOTIFY_DELAY_MS: 5000,
      sessionPolicy: () => ({ humanAttention: true }),
      telemetryReceiver: { hasAuthoritativeSource: () => false },
      idleNotifyState: states,
      // The scheduler seam server/init/14.js wires into this module; a recorded call is the evidence.
      _statusBindings: {
        scheduleWaitEvaluation: (session, reason) => requests.push(reason),
        keepBlockingWait: () => false,
      },
      // The REAL dep (server/parts/29-provider-waiting.js), so the bytes are judged by the shipped
      // codex detector through the shipped `_providerWaitingInputDetection` narrowing.
      _providerWaitingInputDetection: (session, text) => {
        counts.detector += 1;
        return providerWaiting._providerWaitingInputDetection(session, text);
      },
      // The rest of `checkIdleNotify`'s deps: the throttled block and its idle timer run for real,
      // they just have nothing to do with a session that never reaches a prompt verdict.
      stripAnsi: (s) => String(s || ''),
      _suppressCtmUiRefreshActivity: () => false,
      restoreRuntime: { restoreActivitySuppressed: () => false },
      _isActivePtyChunk: () => true,
      _isStatusOnlyPtyChunk: () => false,
      _suppressionReplay: { armPromptReplay: () => {} },
      _markServerSessionTurnEvidence: () => {},
      statusRuntime: { viewerProvoked: () => false },
      _wordsMayUnstickWait: () => false,
      _recordWaitCleared: () => {},
      broadcastToAll: () => {},
      recordSessionDiagnostic: () => {},
      _getHeadlessViewportRead: async () => ({ ok: false, reason: 'no-viewport-in-this-unit-test' }),
    });
    return { requests, counts };
  }

  const probeSession = (id, over = {}) => ({ id, cmd: 'codex', _providerId: 'codex', lastPtyActivity: Date.now(), _launchPlanGeneration: 1, ...over });

  test('fingerprint: two different blocking menus of the same reason, separated by a frame with no prompt, each ask once', (t) => {
    installWaitStateBindings(CODEX_HOOKS_MENU);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    t.mock.timers.setTime(1_700_000_000_000);
    const { requests } = configureCodexProbe();
    const session = probeSession('fp-1');

    idleNotify.checkIdleNotify('fp-1', session, CODEX_HOOKS_MENU, 250);
    assert.deepEqual(requests, ['blocking-prompt'], 'the hooks menu (reason choice) asks once');

    // A repaint of the SAME widget must not ask again (the tail gate + the reason:generation identity).
    t.mock.timers.setTime(1_700_000_000_600);
    idleNotify.checkIdleNotify('fp-1', session, '\nstatus line churn', 250);
    assert.deepEqual(requests, ['blocking-prompt'], 'a repaint of the same widget is not a new prompt');

    // The menu is answered: a composer with a model footer painted below it — no blocking prompt.
    t.mock.timers.setTime(1_700_000_001_200);
    idleNotify.checkIdleNotify('fp-1', session, `\n${CODEX_HOOKS_MENU_STALE}`, 250);
    assert.deepEqual(requests, ['blocking-prompt'], 'a frame with no blocking prompt asks for nothing');

    // A DIFFERENT blocking menu, same reason: it asks once, because the memo was cleared in between.
    t.mock.timers.setTime(1_700_000_001_800);
    idleNotify.checkIdleNotify('fp-1', session, `\n${CODEX_CWD_CHOOSER}`, 250);
    assert.deepEqual(requests, ['blocking-prompt', 'blocking-prompt'], 'the next blocking menu asks again');
  });

  test('F1: a burst of changing chunks inside the throttle window runs the detector at most ceil(burst / 500 ms) + 1 times, and the last chunk still asks exactly once', (t) => {
    installWaitStateBindings(CODEX_HOOKS_MENU);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const T0 = 1_700_000_000_000;
    t.mock.timers.setTime(T0);
    const states = new Map();
    const { requests, counts } = configureCodexProbe({ states });
    const session = probeSession('burst-1');

    // 150 chunks 20 ms apart = 3 s of streaming at 50 chunks/s, all underneath one menu.
    const CHUNKS = 150;
    const STEP_MS = 20;
    idleNotify.checkIdleNotify('burst-1', session, CODEX_HOOKS_MENU, 250);
    for (let i = 1; i < CHUNKS; i += 1) {
      t.mock.timers.setTime(T0 + i * STEP_MS);
      idleNotify.checkIdleNotify('burst-1', session, `\nstatus line ${i}`, 250);
    }

    const ceiling = Math.ceil((CHUNKS * STEP_MS) / 500) + 1;
    assert.ok(
      counts.detector <= ceiling,
      `the detector must run at most ${ceiling} times for ${CHUNKS} chunks in ${CHUNKS * STEP_MS} ms (ran ${counts.detector})`,
    );
    assert.ok(counts.detector >= 2, `it must still run (throttled), ran ${counts.detector}`);
    assert.deepEqual(requests, ['blocking-prompt'], 'one evaluation for one prompt, however loud the churn');

    // The last chunk landed inside the throttle window, so its tail is still dirty. F3: the
    // idle-settle pass — the timer this module has always armed — is what evaluates it, once.
    assert.equal(states.get('burst-1').blockingPromptDirty, true, 'the swallowed last chunk is still unevaluated');
    const beforeSettle = counts.detector;
    t.mock.timers.tick(250); // IDLE_NOTIFY_DELAY_MS is 250 in this harness
    assert.equal(counts.detector, beforeSettle + 1, 'the settle pass evaluates the swallowed chunk');
    assert.ok(counts.detector <= ceiling, `the settle pass stays inside the ceiling (ran ${counts.detector})`);
    assert.deepEqual(requests, ['blocking-prompt'], 'the same prompt is not asked for twice');

    // ...and it is the only extra run: no timer of the module's own keeps running for a silent session.
    const settled = counts.detector;
    t.mock.timers.tick(10000);
    assert.equal(counts.detector, settled, 'an idle session owns no timer beyond its idle timer');
    assert.deepEqual(requests, ['blocking-prompt']);
  });

  test('F1: a menu painted in the LAST chunk before quiet is still evaluated — by the idle-settle pass', (t) => {
    installWaitStateBindings(CODEX_HOOKS_MENU);
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const T0 = 1_700_000_000_000;
    t.mock.timers.setTime(T0);
    const states = new Map();
    const { requests, counts } = configureCodexProbe({ states });
    const session = probeSession('trail-1');

    // A first chunk opens the window (prose: no prompt), so the NEXT chunk is inside the throttle.
    idleNotify.checkIdleNotify('trail-1', session, 'plain agent prose, no widget', 250);
    assert.deepEqual(requests, []);
    const afterFirst = counts.detector;

    // The menu arrives as the LAST chunk before quiet — swallowed by the throttle, so only the
    // settle pass can see it.
    t.mock.timers.setTime(T0 + 100);
    idleNotify.checkIdleNotify('trail-1', session, `\n${CODEX_HOOKS_MENU}`, 250);
    assert.equal(counts.detector, afterFirst, 'the throttled chunk itself does no detector work');
    assert.equal(states.get('trail-1').blockingPromptDirty, true, 'the swallowed chunk left the tail dirty');
    assert.deepEqual(requests, []);

    t.mock.timers.tick(300); // the idle-settle timer armed at T0 + IDLE_NOTIFY_DELAY_MS
    assert.equal(counts.detector, afterFirst + 1, 'the settle pass runs the detector once');
    assert.deepEqual(requests, ['blocking-prompt'], 'the last chunk before quiet is still seen');

    // ...and it is the ONLY extra run: no re-arm, no timer left for a session that stopped writing.
    const settled = counts.detector;
    t.mock.timers.tick(10000);
    assert.equal(counts.detector, settled, 'the settle pass does not run the detector again');
    assert.deepEqual(requests, ['blocking-prompt']);
  });
});
