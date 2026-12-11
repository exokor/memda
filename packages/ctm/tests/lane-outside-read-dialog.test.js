'use strict';

// @test-inputs: ../workers/state-detectors/claude-code.js ../workers/state-detectors/index.js ../lib/blocking-dialog.js ../lib/wait-state.js ../lib/idle-notify.js ../lib/terminal-choice.js ../lib/program/lane-liveness.js ../lib/program/lane-key.js ../lib/program/progress-ledger.js ../lib/program/events-render.js ../lib/program/stage.js ../server/parts/30-wait-state.js fixtures/claude-outside-read-dialog.txt

// The fixture screen (fixtures/claude-outside-read-dialog.txt) — Claude Code's "Allow this read
// outside the working directories?" numbered menu. The fixture is a synthetic stand-in for that
// screen, not a captured session.
//
//   The detector names it: detectWaitingInput -> {reason:'outside_read'}
//   On a program LANE, quiet >= 30 s -> the session carries a blocking DIALOG wait
//          (`_waitingForInputReason:'dialog'`), lane liveness reads `{state:'live', block_code:'dialog',
//          dialog_id, dialog}`, the ledger row is `lane_blocked_dialog` with `dialog_kind:'outside_read'`,
//          and the EM's board line names the lane, the excerpt and the recommended key
//   The EM's key reaches the PTY: laneKey({dialog_id, key:'1'}) writes exactly the option-1 byte
//          through writeLifecyclePty(..., 'program-em-key')
//   The SAME screen OFF a lane -> today's own card (a `choice` card), never a dialog
//   A tool approval on a lane stays an approval (routeLaneApproval's path, never the dialog
//          path); a generic numbered choice on a lane becomes `block_code:'dialog'` with NO recommended key
//   The 15-minute owner fallback keeps its clock (the wait carries `_blockingDialog.detected_at`)
//
// Step 0 (the meta-check). This file was run against the earlier source first and FAILED. Recorded
// pre-change facts: detectWaitingInput returned
// `{reason:'approval'}` (NOT the expected `choice`, because the `❯ 1. Yes, …` selection-cursor row
// and the `Esc to cancel · Tab to amend` footer satisfy the approval anchors while
// CLAUDE_APPROVAL_QUESTION_RE does not match), the wait-state evaluation of the screen is kind 'approval', and a live
// session with no `_blockingDialog` painted no `block_code` at all.
//
// Tier: unit. In-memory better-sqlite3 for the lane; the reconcile cases run the REAL
// `waitState.reconcileSessionWaitState` with the handful of `server/state.js` boot bindings installed
// below (the counted-fakes pattern tests/blocking-dialog.test.js uses). Invented ids only: no machine,
// host or real session name appears anywhere below.

const assert = require('node:assert/strict');
const { describe, test, after } = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');
const { waitFor } = require('../../../tools/wait-for');

const claudeDetector = require('../workers/state-detectors/claude-code');
const { evaluateWaitState } = require('../lib/wait-state');
const blockingDialog = require('../lib/blocking-dialog');
const terminalChoice = require('../lib/terminal-choice');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { computeLaneStage } = require('../lib/program/stage');
const { dialogFactFor, KEY_BYTES } = require('../lib/program/lane-key');
const { ledgerRowFor } = require('../lib/program/progress-ledger');
const { eventLine } = require('../lib/program/events-render');
const { laneKey } = require('../lib/program/lane-decision-doors');
const { createProgramStore } = require('../lib/storage/program-store');

const OPEN_DBS = [];
after(() => { for (const db of OPEN_DBS) db.close(); });

// The fixture (a synthetic screen) — read from disk so the file and the test can never drift.
const F1 = fs.readFileSync(path.join(__dirname, 'fixtures', 'claude-outside-read-dialog.txt'), 'utf8');
// The fixture must carry the screen's own tells: the question and the amend/cancel footer.
assert.match(F1, /Allow this read outside the working directories\?/);
assert.match(F1, /Esc to cancel · Tab to amend/);

// The detector's own context for this screen: no ready composer, quiet well past the dialog window.
const READ_CTX = Object.freeze({ composerVisible: false, recognisedKind: null, quietMs: 60000 });

/** The dialog id the screen yields, DERIVED by the detector — never a hand-copied hash. */
const F1_DIALOG = blockingDialog.detectBlockingDialog(F1, READ_CTX);
assert.ok(F1_DIALOG && F1_DIALOG.dialog_id, 'must classify as a blocking dialog at the detector level');

// A lane tool approval ("Do you want to proceed?") — the screen routeLaneApproval keeps on its path.
const APPROVAL_SCREEN = [
  'Bash(npm run build)',
  '',
  'Do you want to proceed?',
  '❯ 1. Yes',
  '  2. No',
  '',
  'Esc to cancel',
].join('\n');
assert.equal(claudeDetector.detectWaitingInput(APPROVAL_SCREEN)?.reason, 'approval', 'the approval fixture must classify as approval');

// A generic numbered choice (AskUserQuestion) — the second half: a lane dialog with no recommended key.
const CHOICE_SCREEN = [
  'Which approach should I take?',
  '❯ 1. Option A',
  '  2. Option B',
  '',
  'Esc to cancel',
].join('\n');
assert.equal(claudeDetector.detectWaitingInput(CHOICE_SCREEN)?.reason, 'choice', 'the choice fixture must classify as choice');

// ---------------------------------------------------------------------------------------------
// The detector (pure)
// ---------------------------------------------------------------------------------------------

describe('detectWaitingInput names the outside-read dialog', () => {
  test('-> {reason: outside_read}', () => {
    assert.deepEqual(claudeDetector.detectWaitingInput(F1), { reason: 'outside_read' });
  });

  test('the answer is anchored: an outside-read line with no numbered menu below is NOT the dialog', () => {
    // The screen's own title line, with no menu under it — an agent quoting the phrase in prose.
    const prose = [
      'I will read the worker report outside the working directories now.',
      '',
      '› continue',
    ].join('\n');
    assert.notEqual(claudeDetector.detectWaitingInput(prose)?.reason, 'outside_read');
  });

  test('a composer painted BELOW the menu marks the screen stale, not blocked', () => {
    const stale = `${F1}\n› continue`;
    assert.notEqual(claudeDetector.detectWaitingInput(stale)?.reason, 'outside_read');
  });
});

// ---------------------------------------------------------------------------------------------
// The reconcile harness (real waitState, real detectors, in-memory program store)
// ---------------------------------------------------------------------------------------------

/** One program with ONE lane whose session is `LANE_SESSION`, plus its EM row. */
function makeWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-outside-read', title: 'Program Outside Read', emCtmSessionId: EM,
    charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-19T00:00:00.000Z',
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-outside-read', title: 'Program/lane-outside-read', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: LANE_SESSION, createdAt: '2026-11-19T00:00:00.000Z',
  }).ticket_id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-19T00:00:00.000Z' });
  // The lane's OWN session is the TL member of the lane — `laneApprovals.laneOfSession` reads
  // program_members and requires role `tl` + a ticket, so without this row the session is not a lane.
  store.mutate('programMemberUpsert', { ctmSessionId: LANE_SESSION, programId, role: 'tl', ticketId, joinedAt: '2026-11-19T00:00:00.000Z' });
  return { db, store, programId, ticketId };
}

const EM = 'sess-em-outside-read-fixture';
const LANE_SESSION = 'sess-lane-outside-read-fixture';
const OFF_LANE_SESSION = 'sess-offlane-outside-read-fixture';

/**
 * The real `server/state.js` bindings the wait-state part reads, in the shape server/init/*.js installs
 * them at boot. `S.terminalChoice` is the REAL module (the reconcile's own choice read), and
 * `S.dbModule` is the program store's handle — the exact lane lookup `routeLaneApproval` uses
 * (`laneApprovals.laneOfSession(sessionId, { db: S.dbModule })`).
 */
function installWaitStateBindings(viewport, world) {
  const S = require('../server/state');
  S.serverConfig = S.serverConfig || {};
  S.stripTerminalReplies = require('../lib/terminal-query-protocol').stripReplies;
  S._stripAnsiMemo = new Map();
  S.getStateDetector = require('../workers/state-detectors').getStateDetector;
  S.getAgentCapabilities = require('../lib/agent-capabilities').getAgentCapabilities;
  S.observedTimeInfo = require('../lib/activity-time').observedTimeInfo;
  S._heartbeatDirtyQueue = { mark: () => true };
  S._broadcastReasonStats = { noteCoalesced: () => {} };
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
  S.evaluateWaitState = evaluateWaitState;
  S.shouldClearWaitCard = require('../lib/wait-state').shouldClearWaitCard;
  S.shouldSupersedeEscalation = require('../lib/wait-state').shouldSupersedeEscalation;
  // The REAL choice reader: the off-lane card and the lane dialog both depend on the numbered menu
  // being seen, so a stub here would hide exactly the behaviour this covers.
  S.terminalChoice = terminalChoice;
  S.promptIntent = {};
  // The lane lookup routeLaneApproval uses: asDb() resolves the module to its core handle.
  S.dbModule = world ? { dbFor: () => world.db, getDomainDb: () => world.db } : null;
  S.sessions = new Map();
  S.idleNotifyState = new Map();
  S._waitStateFp = require('../lib/generation-scoped-map').createGenerationScopedMap();
  S.autoApprovalBuffers = new Map();
  S._hookApprovalPark = new Map();
  S._promptIntentPending = new Map();
  S.RESUME_PHASE = { AWAITING_USER: 'awaiting_user' };
  S.errorSink = { report: () => {} };
  S.wss = { clients: new Set() };
  S._settleShadowRuntimeApproval = () => {};
  S.publishApprovalAttention = () => {};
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

/** A running lane session, quiet for 31 s — the waiting-for-input shape. */
function laneSession(over = {}) {
  return {
    id: LANE_SESSION, type: 'pty', ptyProcess: {}, cmd: 'claude', _providerId: 'claude-code',
    status: 'running', lastPtyActivity: Date.now() - 31000, _launchPlanGeneration: 1, ...over,
  };
}

async function reconcile(world, session, screen) {
  const S = installWaitStateBindings(screen, world);
  S.sessions.set(session.id, session);
  const waitState = require('../server/parts/30-wait-state');
  const result = await waitState.reconcileSessionWaitState(session.id);
  return { S, result };
}

describe('a program lane dialog becomes a blocking dialog the EM can answer', () => {
  test('the raise sets reason `dialog` and a `_blockingDialog` carrying dialog_kind outside_read', async () => {
    const world = makeWorld();
    const session = laneSession();
    const { result } = await reconcile(world, session, F1);

    assert.equal(result.raised, true, `the lane dialog must raise a card (got ${JSON.stringify(result)})`);
    assert.equal(session._waitingForInput, true);
    assert.equal(session._waitingForInputReason, 'dialog');
    assert.ok(session._blockingDialog && typeof session._blockingDialog === 'object');
    assert.equal(session._blockingDialog.dialog_id, F1_DIALOG.dialog_id);
    assert.equal(session._blockingDialog.dialog_kind, 'outside_read');
    assert.equal(session._blockingDialog.excerpt, F1_DIALOG.excerpt);
  });

  test('lane liveness and the board stage read the dialog exactly as defined', async () => {
    const world = makeWorld();
    const session = laneSession();
    await reconcile(world, session, F1);

    const liveness = laneLiveness(session);
    assert.equal(liveness.state, 'live', 'a session waiting on a key is still running');
    assert.equal(liveness.block_code, 'dialog');
    assert.equal(liveness.dialog_id, F1_DIALOG.dialog_id);
    assert.equal(liveness.dialog, F1_DIALOG.excerpt);
    assert.deepEqual(computeLaneStage({ ctmSessionId: session.id }, [], () => false, null, liveness), {
      stage: 'blocked', block_code: 'dialog', dialog: F1_DIALOG.excerpt, dialog_id: F1_DIALOG.dialog_id,
    });
  });

  test('the ledger row is `lane_blocked_dialog` with dialog_kind outside_read, and the EM line names the recommended key', async () => {
    const world = makeWorld();
    const session = laneSession();
    await reconcile(world, session, F1);

    const at = Date.now();
    const liveness = laneLiveness(session);
    const fact = dialogFactFor({ liveness, activityMs: session._blockingDialog.detected_at });
    assert.ok(fact, 'the lane liveness must produce a dialog fact');
    const lane = { ticketId: world.ticketId, slug: 'lane-outside-read', createdAt: '2026-11-19T00:00:00.000Z' };
    const row = ledgerRowFor(lane, [], { dialog: fact }, at);
    assert.equal(row.reason, 'lane_blocked_dialog');
    assert.equal(row.needs_em, true);
    assert.equal(row.dialog_id, F1_DIALOG.dialog_id);
    assert.equal(row.dialog_kind, 'outside_read');

    const line = eventLine({ kind: 'program.ledger', payload: { lanes: [row], needs_em_count: 1 } });
    assert.match(line, /lane lane-outside-read is blocked on a dialog/);
    assert.match(line, /recommended key: 1/, `the line must name the recommended key (got: ${line})`);
    assert.match(line, /keep allowing reads/);
    assert.match(line, /memda_program_lane_key \{ticket_id, dialog_id, key\}/);
  });

  // `dialog_kind` must ride the REAL fact — lib/program/lane-key.js#dialogFactFor,
  // the one builder of the ledger's `dialog` fact (this is the production hop: watchdog-wiring.js#laneFactsFor
  // → progress-ledger.js#dialogRowOf). The render must never have to re-guess the kind from excerpt prose.
  test('dialogFactFor carries dialog_kind off the liveness, and the row/render follow it', async () => {
    const world = makeWorld();
    const session = laneSession();
    await reconcile(world, session, F1);
    const liveness = laneLiveness(session);

    assert.equal(liveness.dialog_kind, 'outside_read', 'the liveness verdict the fact is built from');
    const fact = dialogFactFor({ liveness, activityMs: Date.now() });
    assert.equal(fact.dialog_kind, 'outside_read', 'dialog_kind rides the fact itself');
    assert.deepEqual(Object.keys(fact).sort(), ['dialog_id', 'dialog_kind', 'excerpt', 'sinceMs']);

    // A kind-less fact (an earlier liveness, or any other dialog) is the generic `choice` menu — null on
    // the fact, `'choice'` on the row — and is NEVER recognised from the excerpt text.
    const plain = dialogFactFor({ liveness: { state: 'live', block_code: 'dialog', dialog_id: 'abc', dialog: F1_DIALOG.excerpt } });
    assert.equal(plain.dialog_kind, null);
    const lane = { ticketId: world.ticketId, slug: 'lane-outside-read', createdAt: '2026-11-19T00:00:00.000Z' };
    assert.equal(ledgerRowFor(lane, [], { dialog: plain }, Date.now()).dialog_kind, 'choice',
      'an unclassified dialog keeps the generic kind even when its excerpt quotes the outside-read phrase');
    assert.equal(ledgerRowFor(lane, [], { dialog: fact }, Date.now()).dialog_kind, 'outside_read');
  });
});

// ---------------------------------------------------------------------------------------------
// The hardening: every consumer of a detector REASON treats outside_read like choice
// ---------------------------------------------------------------------------------------------

describe('the detector-reason consumers answer `outside_read` like `choice`', () => {
  test('isSessionAtLivePrompt reports the menu as a live widget', () => {
    const { isSessionAtLivePrompt } = require('../workers/state-detectors');
    // The screen is a numbered menu with no ready composer: a live blocking widget, same as `choice`.
    assert.deepEqual(isSessionAtLivePrompt('claude-code', F1), { live: true, reason: 'outside_read' });
    // The hide-unless-confident promise still holds: a READY composer below the dialog is not a live widget.
    assert.deepEqual(isSessionAtLivePrompt('claude-code', `${F1}\n› continue`), { live: false, reason: null });
  });

  test('checkIdleNotify routes an outside_read detection to the one owner (reconcile)', async () => {
    const idleNotify = require('../lib/idle-notify');
    const routed = [];

    // Only the provider detection fires: no IDLE_PROMPT_PATTERNS entry, no terminal-choice menu, and the
    // generic dialog read is quiet (< 30 s), so `outside_read` is the ONLY reason the pass finds. Before
    // this hardening it fell past the routing list and was edge-emitted by the loop below it.
    idleNotify.configure({
      IDLE_NOTIFY_DELAY_MS: 0,
      IDLE_PROMPT_PATTERNS: [], // no pattern reason — `outside_read` must be the ONE reason the pass finds
      sessionPolicy: () => ({ humanAttention: true }),
      telemetryReceiver: { hasAuthoritativeSource: () => false },
      stripAnsi: (x) => String(x),
      _getHeadlessViewportRead: async () => ({ ok: true, text: F1 }),
      _isActivePtyChunk: () => false,
      _isStatusOnlyPtyChunk: () => false,
      _suppressCtmUiRefreshActivity: () => false,
      restoreRuntime: { restoreActivitySuppressed: () => false },
      statusRuntime: { viewerProvoked: () => false },
      _statusBindings: { keepBlockingWait: () => false },
      _wordsMayUnstickWait: () => false,
      _markBackgroundAgentsEvidence: () => {},
      approvalAgent: { hasComposerStatusFooter: () => false },
      _providerIdFromCmd: () => 'claude-code',
      _providerWaitingInputDetection: () => ({ reason: 'outside_read', source: 'provider' }),
      _providerTurnFinishedDetection: () => false,
      _providerGenerationGateState: () => ({ activelyGenerating: false, heldByRecentEvidence: false }),
      _providerActivelyGenerating: () => false,
      terminalChoice: { extractTerminalChoice: () => null },
      idleNotifyState: new Map(),
      _serverObservedTimeMs: () => Date.now(),
      recordSessionDiagnostic: () => {},
      broadcastToAll: () => {},
      dispatchMobileNotification: () => {},
      mobileNotifications: { notifyWaitingInput: (e) => e },
      reconcileSessionWaitState: async (id) => { routed.push(id); },
    });

    const session = { id: 'sess-idle-outside-read', cmd: 'claude', _providerId: 'claude-code', lastPtyActivity: Date.now() };
    idleNotify.checkIdleNotify(session.id, session, '', 0);
    // Causal barrier, never a delay: waitFor polls until reconcile has been entered (tools/wait-for.js).
    await waitFor(() => routed.length === 1, { label: 'reconcile routed the outside_read card' });
    assert.deepEqual(routed, [session.id], 'reconcile is the ONE owner of an outside_read card too');
  });
});

describe('the same screen OFF a lane keeps today\'s own card', () => {
  test('off a lane the wait is a plain choice card — never a dialog', async () => {
    const world = makeWorld(); // the program exists, but this session is not one of its lanes
    const session = laneSession({ id: OFF_LANE_SESSION });

    // The detector still names the screen; the off-lane wait is the ORDINARY choice card.
    assert.deepEqual(claudeDetector.detectWaitingInput(F1), { reason: 'outside_read' });
    assert.equal(evaluateWaitState({ providerId: 'claude-code', viewportText: F1 }).kind, 'choice');

    const { result } = await reconcile(world, session, F1);
    assert.equal(result.raised, true);
    assert.equal(session._waitingForInputReason, 'choice');
    assert.equal(session._blockingDialog, null, 'an off-lane screen never carries a blocking dialog');
    assert.equal(laneLiveness(session).block_code, undefined);
  });
});

describe('approvals keep their own path; other lane menus become keyless dialogs', () => {
  test('a tool approval on a lane is an approval, not a dialog', async () => {
    const world = makeWorld();
    const session = laneSession();
    const { result } = await reconcile(world, session, APPROVAL_SCREEN);
    assert.equal(result.raised, true);
    assert.equal(session._waitingForInputReason, 'approval', 'routeLaneApproval owns the approval path');
    assert.equal(session._blockingDialog, null);
  });

  test('a generic numbered choice on a lane becomes a dialog with NO recommended key', async () => {
    const world = makeWorld();
    const session = laneSession();
    const { result } = await reconcile(world, session, CHOICE_SCREEN);
    assert.equal(result.raised, true);
    assert.equal(session._waitingForInputReason, 'dialog');
    assert.equal(session._blockingDialog.dialog_kind, 'choice');

    const row = ledgerRowFor(
      { ticketId: world.ticketId, slug: 'lane-outside-read', createdAt: '2026-11-19T00:00:00.000Z' },
      [],
      { dialog: dialogFactFor({ liveness: laneLiveness(session), activityMs: Date.now() }) },
      Date.now(),
    );
    assert.equal(row.dialog_kind, 'choice');
    const line = eventLine({ kind: 'program.ledger', payload: { lanes: [row], needs_em_count: 1 } });
    assert.ok(!line.includes('recommended key'), `only outside_read carries a recommendation (got: ${line})`);
  });
});

describe('the 15-minute owner fallback keeps its clock', () => {
  test('the raised wait carries `_blockingDialog.detected_at`, and the fallback line is 15 min', async () => {
    const world = makeWorld();
    const session = laneSession();
    await reconcile(world, session, F1);
    assert.ok(Number.isFinite(session._blockingDialog.detected_at), 'the owner fallback ages from this stamp');
    const { LANE_DIALOG_OWNER_MS } = require('../lib/program/lane-dialog-owner');
    assert.equal(LANE_DIALOG_OWNER_MS, 15 * 60e3);
    // The step itself (one question per dialog_id, after the window) is pinned end-to-end in
    // tests/program-lane-dialog-lifecycle.test.js; this file proves the wait feeds it the stamp.
  });
});

// ---------------------------------------------------------------------------------------------
// The EM's key door on the dialog
// ---------------------------------------------------------------------------------------------

describe('laneKey sends the option-1 byte for the dialog through the one leaf', () => {
  test("key '1' writes the digit that names option 1, source `program-em-key`", async () => {
    const world = makeWorld();
    const writes = [];
    // The screen the door re-reads is the fixture screen itself.
    const deps = {
      db: world.db,
      mutate: (op, args) => world.store.mutate(op, args),
      getSession: () => laneSession({ _waitingForInput: true, _waitingForInputReason: 'dialog', _blockingDialog: { dialog_id: F1_DIALOG.dialog_id, excerpt: F1_DIALOG.excerpt, detected_at: Date.now() } }),
      laneLiveness: (id) => laneLiveness(deps.getSession(id)),
      readDialog: async () => ({ ok: true, text: F1, ...READ_CTX }),
      writeLifecyclePty: (session, bytes, source) => {
        writes.push({ sessionId: session && session.id, bytes, source });
        return { posted: true, inputSeq: 1, dispatchDisposition: 'sent' };
      },
      scheduleWaitEvaluation: () => {},
      now: () => new Date(),
    };

    // The choice planner's own answer for option 1: with no highlight to step from it TYPES the option's
    // number, and that number is the byte the door's closed key table sends for `key: '1'`.
    const menu = terminalChoice.extractTerminalChoice(F1);
    assert.ok(menu && menu.kind === 'numbered', 'is a numbered menu');
    const plan = terminalChoice.planChoiceKeystrokes({ options: menu.options, selectedIndex: -1, targetValue: '1' });
    assert.deepEqual(plan.navFrames, ['1'], 'option 1 is named by the digit 1');
    assert.equal(KEY_BYTES['1'], plan.navFrames[0]);

    const result = await laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: F1_DIALOG.dialog_id, key: '1' }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.sent, '1');
    assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: plan.navFrames[0], source: 'program-em-key' }]);
    // CTM sends NO key on its own: this call is the EM's, and it is the only write.
    assert.equal(writes.length, 1);
  });

  test('a stale screen is refused and writes nothing', async () => {
    const world = makeWorld();
    const writes = [];
    const moved = `${F1}\n\nPress enter to continue`;
    const deps = {
      db: world.db,
      mutate: (op, args) => world.store.mutate(op, args),
      getSession: () => laneSession({ _waitingForInput: true, _waitingForInputReason: 'dialog', _blockingDialog: { dialog_id: F1_DIALOG.dialog_id, excerpt: F1_DIALOG.excerpt, detected_at: Date.now() } }),
      laneLiveness: (id) => laneLiveness(deps.getSession(id)),
      readDialog: async () => ({ ok: true, text: moved, ...READ_CTX }),
      writeLifecyclePty: (session, bytes, source) => { writes.push({ bytes, source }); return { posted: true }; },
      now: () => new Date(),
    };
    await assert.rejects(
      () => laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: F1_DIALOG.dialog_id, key: '1' }, deps),
      (error) => error && error.code === 'dialog_changed',
    );
    assert.deepEqual(writes, []);
  });
});
