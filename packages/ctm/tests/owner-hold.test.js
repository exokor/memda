'use strict';

// The owner-interrupt hold.
//
// The incident: the owner pressed Esc in a Codex Super Agent EM session; CTM recorded
// USER_INTERRUPT, the turn closed to verdict `idle`, and 13 s later the program event drain typed a
// lane update into the session — starting a new turn ON the owner's half-typed prompt.
//
// A raw Esc/Ctrl-C while the session's turn is open sets the hold; a trustedInternal Esc
//        (CTM's own write — the stall nudge) never does; a raw Esc with NO open turn does not.
// The hold is released by a human submit, by an explicit owner release, and by exit; the flag
//        OFF makes `get()` always null.
// The incident replay: held + a due `lane.stage` + an idle session -> 0 submits and the row
//        `pending`/`owner_hold`; the next tick after `release` delivers it.
// The park path treats a held session as busy (`onLeadParked` answers 'none').
// Raw keystrokes with no submit are a DRAFT, even 60 s old -> 0 submits,
//        `pending`/`user_driving`; a trustedInternal write never opens a draft.
//
// Tier: unit. No port, no process, no wall clock for a decision: the drain runs over an in-memory
// SQLite handle with the real program store, and every platform fact is a fake.
//
// @test-inputs: ../lib/owner-hold.js ../lib/program/events.js ../lib/program/park.js ../lib/terminal-input-prepared.js ../lib/terminal-query-protocol.js ../lib/prompt-submission-contract.js ../lib/env-flags.js ../lib/storage/program-store.js ../lib/program/events/

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const Database = require('better-sqlite3');

const { createOwnerHold, FLAG } = require('../lib/owner-hold');
const { createEventRouter } = require('../lib/program/events');
const park = require('../lib/program/park');
const { EVIDENCE: STATUS_EVIDENCE } = require('../lib/session-status-ledger');
const { createProgramStore } = require('../lib/storage/program-store');
// The REAL input-dropped payload builder, so the refusal tests assert the wire shape the page
// actually receives (the same builder every not-ready branch of _handleInputPrepared already uses).
const inputDroppedContract = require('../lib/prompt-submission-contract');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

const T0 = 1_700_000_000_000;
const EM = 'sess-em';
const TL = 'sess-tl-1';

/** A clock the tests own, so "60 s old" is arithmetic rather than a wait. */
function clock(t = T0) {
  const c = { t };
  c.now = () => c.t;
  c.advance = (ms) => { c.t += ms; return c.t; };
  return c;
}

/** Flag OFF for the duration of `fn` — the one place the flag is exercised per process. */
function withFlagOff(fn) {
  const before = process.env[FLAG];
  process.env[FLAG] = '0';
  try {
    return fn();
  } finally {
    if (before === undefined) delete process.env[FLAG];
    else process.env[FLAG] = before;
  }
}

// --- The primitive's own contract ---------------------------------------------------

test('set() holds a session, is idempotent, and keeps the FIRST interrupt instant', () => {
  let t = T0;
  const hold = createOwnerHold({ now: () => t });
  assert.equal(hold.get(EM), null, 'nothing is held before the owner stops anything');
  const first = hold.set(EM, { client: 'browser', kind: 'interrupt' });
  assert.deepEqual(first, { at: T0, client: 'browser', kind: 'interrupt', heldCount: 0 });
  t += 5_000;
  const second = hold.set(EM, { client: 'remote' });
  assert.equal(second.at, T0, 'the second interrupt keeps the first `at` — the chip says when the owner stopped');
  assert.equal(second.client, 'browser');
  assert.equal(hold.get(EM).at, T0);
});

test('set() refuses an empty id, and the onChange listener hears the set and the release only', () => {
  const seen = [];
  const hold = createOwnerHold({ now: () => T0, onChange: (id, value) => seen.push([id, value]) });
  assert.equal(hold.set(''), null);
  assert.equal(hold.set(null), null);
  hold.set(EM, { client: 'browser' });
  hold.set(EM, { client: 'browser' }); // idempotent -> no second notification
  hold.noteHeld(EM, 3);                // a count is not a change
  hold.release(EM, 'owner_release');
  assert.deepEqual(seen.map(([id]) => id), [EM, EM]);
  assert.equal(seen[0][1].client, 'browser');
  assert.equal(seen[1][1], null, 'the release notifies with null');
});

test('draftOpen() — raw text opens it, a submit / Ctrl-C / a cleared line closes it', () => {
  const hold = createOwnerHold({ now: () => T0 });
  assert.equal(hold.draftOpen(EM), false);
  assert.equal(hold.noteRawInput(EM, 'h'), true, 'a raw keystroke is an unsent draft');
  assert.equal(hold.draftOpen(EM), true);
  assert.equal(hold.noteRawInput(EM, '\r'), false, 'a submit empties the composer');
  assert.equal(hold.draftOpen(EM), false);

  hold.noteRawInput(EM, 'x');
  assert.equal(hold.noteRawInput(EM, '\x03'), false, 'Ctrl-C abandons the line');
  assert.equal(hold.draftOpen(EM), false);

  hold.noteRawInput(EM, 'y');
  assert.equal(hold.noteRawInput(EM, '\x15', { turnOpen: false }), false, 'Ctrl-U with no open turn is a line clear');
  assert.equal(hold.draftOpen(EM), false);

  hold.noteRawInput(EM, 'z');
  assert.equal(hold.noteRawInput(EM, '\x1b', { turnOpen: false }), false, 'Esc with no open turn dismisses rather than types');
  assert.equal(hold.draftOpen(EM), false);

  hold.noteRawInput(EM, 'w');
  assert.equal(hold.noteRawInput(EM, '\x1b', { turnOpen: true }), true,
    'Esc WITH an open turn is the interrupt — the half-written text stays in the composer, so the draft stays open');
  assert.equal(hold.draftOpen(EM), true);

  assert.equal(hold.noteRawInput('', 'a'), false, 'no session id, no draft');
  assert.equal(hold.noteRawInput(EM, ''), false, 'no bytes, no draft');
  hold.clearDraft(EM);
  assert.equal(hold.draftOpen(EM), false);
});

// --- The open draft's facts, never its bytes -------------------------------------
test('draftInfo reports the OPENING class and time, never the typed bytes', () => {
  let t = T0;
  const hold = createOwnerHold({ now: () => t });
  assert.equal(hold.draftInfo(EM), null, 'no draft -> null');
  // A synthetic navigation key (ArrowUp, `ESC [ A`) opens a draft classified `csi_nav`.
  t = T0 + 1_000;
  hold.noteRawInput(EM, '\x1b[A');
  assert.deepEqual(hold.draftInfo(EM), { opened_at_ms: T0 + 1_000, open_class: 'csi_nav' });
  // A later keystroke does NOT re-stamp: the draft began with the first, and no bytes are kept.
  t = T0 + 9_000;
  hold.noteRawInput(EM, 'z');
  assert.deepEqual(hold.draftInfo(EM), { opened_at_ms: T0 + 1_000, open_class: 'csi_nav' });
  hold.clearDraft(EM);
  assert.equal(hold.draftInfo(EM), null);
  // A printable char opens `printable`; an SS3 nav key (`ESC O A`) is `csi_nav`; a control byte is `other`.
  hold.noteRawInput(EM, 'a');
  assert.equal(hold.draftInfo(EM).open_class, 'printable');
  hold.clearDraft(EM);
  hold.noteRawInput(EM, '\x1bOA');
  assert.equal(hold.draftInfo(EM).open_class, 'csi_nav');
  hold.clearDraft(EM);
  hold.noteRawInput(EM, '\x07');
  assert.equal(hold.draftInfo(EM).open_class, 'other');
  assert.equal(JSON.stringify(hold.draftInfo(EM)).includes('\x07'), false, 'the bytes are never kept');
});

// --- The screen-check diagnostic, never the composer text ------------------------
// The screen check lives in lib/program/draft-screen.js; its outcomes ride the session-diagnostic
// writer the caller threads in. Fixtures are synthetic (invented ids and text).
test('createDraftCheck records {read,branch,composer,text_len} per change, never the text', async () => {
  const { createDraftCheck } = require('../lib/program/draft-screen');
  const records = [];
  const cleared = [];
  let t = 0;
  const answers = { 'sess-a': { read: 'ok', branch: 'composer', text: 'let me finish' } };
  const check = createDraftCheck({
    readComposer: async (id) => answers[id],
    clearDraft: (id) => { cleared.push(id); return true; },
    recordDiagnostic: (target, event, details) => { records.push({ target, event, details }); },
    draftInfoOf: (id) => (id === 'sess-a' ? { opened_at_ms: 1234, open_class: 'printable' } : null),
    now: () => t,
  });
  // A composer WITH text -> one record, composer:'text', text_len = length, no text content.
  check('sess-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(records.length, 1);
  assert.equal(records[0].event, 'draft-check');
  assert.ok(typeof records[0].target === 'string' && records[0].target.length > 0, 'the writer gets the target session id first');
  assert.deepEqual(records[0].details, {
    read: 'ok', branch: 'composer', composer: 'text', text_len: 13, draft: { opened_at_ms: 1234, open_class: 'printable' },
  });
  assert.equal(JSON.stringify(records).includes('let me finish'), false, 'the composer text never reaches the diagnostic');
  assert.deepEqual(cleared, [], 'a text composer never clears the draft');
  // The SAME outcome again (past the window) records NOTHING — only a change is recorded.
  t = 60_000;
  check('sess-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(records.length, 1, 'a repeated outcome records nothing');
  // A CHANGED outcome for the same target IS recorded (empty composer -> composer:"empty").
  answers['sess-a'] = { read: 'ok', branch: 'composer', text: '' };
  t = 120_000;
  check('sess-a');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(records.length, 2);
  assert.equal(records[1].details.composer, 'empty');
  assert.equal(records[1].details.text_len, 0);
  assert.deepEqual(cleared, ['sess-a'], 'only the empty composer clears the draft');
});

test('a failed read records read:"failed" with its branch, once, and never throws', async () => {
  const { createDraftCheck } = require('../lib/program/draft-screen');
  const records = [];
  let t = 0;
  const check = createDraftCheck({
    readComposer: async () => { throw new Error('screen gone'); },
    recordDiagnostic: (target, event, details) => { records.push({ target, event, details }); },
    now: () => t,
  });
  assert.doesNotThrow(() => check('12345678-abcd'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].details, { read: 'failed', branch: 'read_error', composer: 'none', text_len: 0, draft: null });
  // The same failure past the window is one record, not two, and a synchronous throw is caught.
  t = 60_000;
  assert.doesNotThrow(() => check('12345678-abcd'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(records.length, 1, 'the same failure twice is one record');
});

test('release() answers true only when a hold was actually cleared, for each of the three reasons', () => {
  const hold = createOwnerHold({ now: () => T0 });
  assert.equal(hold.release(EM, 'owner_release'), false, 'nothing held -> nothing released');
  for (const reason of ['human_submit', 'owner_release', 'exit']) {
    hold.set(EM, { client: 'browser' });
    assert.equal(hold.get(EM) !== null, true);
    assert.equal(hold.release(EM, reason), true, `${reason} clears the hold`);
    assert.equal(hold.get(EM), null);
  }
  hold.set(EM, { client: 'browser' });
  hold.noteRawInput(EM, 'half a prompt');
  hold.release(EM, 'human_submit');
  assert.equal(hold.draftOpen(EM), false, 'a submit sends everything the owner had, draft included');
});

test('flag OFF makes the hold inert while the draft fact still stands', () => {
  withFlagOff(() => {
    const hold = createOwnerHold({ now: () => T0 });
    assert.equal(hold.set(EM, { client: 'browser' }), null, 'flag off -> set is a no-op');
    assert.equal(hold.get(EM), null, 'flag off -> every gate reads "not held"');
    assert.equal(hold.noteHeld(EM, 4), 0);
    assert.equal(hold.release(EM, 'owner_release'), false);
    // The draft fact is deliberately NOT behind the flag: typing over the owner's unsent text is the corruption
    // this guard exists to stop, independent of any hold.
    assert.equal(hold.noteRawInput(EM, 'still typing'), true);
    assert.equal(hold.draftOpen(EM), true);
  });
});

test('noteHeld() accumulates the count of deliveries the gate held', () => {
  const hold = createOwnerHold({ now: () => T0 });
  hold.set(EM, { client: 'browser' });
  assert.equal(hold.noteHeld(EM), 1);
  assert.equal(hold.noteHeld(EM, 3), 4);
  assert.equal(hold.get(EM).heldCount, 4);
  assert.equal(hold.noteHeld('nobody-held'), 0);
});

// --- The drain gate -----------------------------------------------------------------

/** One program + one lane + its membership row, written through the real store. */
function world() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  const mutate = (op, args) => store.mutate(op, args);
  const programId = mutate('programCreate', {
    slug: 'prog-one', title: 'Program One', emCtmSessionId: EM, charterJson: '{"goal_md":"go"}',
    createdAt: '2026-11-05T00:00:00.000Z',
  }).id;
  const ticketId = mutate('programLaneCreate', {
    programId, slug: 'lane-one', title: 'Lane One', laneClass: 'implementation', whySession: 'multi_wp',
    scopeMd: 'scope', sourceMd: 'source', repoRoot: '/repo', ctmSessionId: TL,
    createdAt: '2026-11-05T00:00:00.000Z',
  }).ticket_id;
  mutate('programMemberUpsert', {
    ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-05T00:00:00.000Z',
  });
  return { db, mutate, programId, ticketId };
}

/**
 * The drain under test with a LOCAL target, an idle verdict and a recording submit — the incident's
 * shape. Every new gate dep is optional, so `gate: null` is the ungated drain the replay must fail on.
 */
function makeDrain({ db, mutate, now, gate = null }) {
  const calls = [];
  const router = createEventRouter({
    store: mutate,
    db,
    now,
    sessionAlive: () => true,
    isIdle: () => true,
    submit: async (args) => { calls.push(args); return { ok: true }; },
    ...(gate || {}),
  });
  return { router, calls };
}

// `programId` is the row's real `prg_…` id from `world()`, never the slug: the store writes
// `program_events.program_id` verbatim, and the token-burn addressee check looks the row's
// program up BY ID before delivering — a slug names no program, so the row would settle
// `target_gone`/`not_current_addressee` and never reach the drain the incident replay is about.
function enqueue(mutate, programId, { kind = 'lane.stage', target = TL, text = 'lane-one is blocked' } = {}) {
  return mutate('programEventEnqueue', {
    programId,
    targetCtmSessionId: target,
    kind,
    payloadJson: JSON.stringify({ slug: 'lane-one', stage: 'person', action: 'blocked', text }),
    nextRetryAtMs: T0,
    createdAtMs: T0,
  }).id;
}

function rowOf(db, id) {
  return db.prepare('SELECT * FROM program_events WHERE id = ?').get(id);
}

test('(incident replay): a HELD idle session is never typed into — 0 submits, `pending`/`owner_hold`', async () => {
  const { db, mutate, programId } = world();
  const c = clock();
  const hold = createOwnerHold({ now: () => c.now() });
  const eventId = enqueue(mutate, programId);
  hold.set(TL, { client: 'browser' });
  const { router, calls } = makeDrain({
    db, mutate, now: c.now,
    gate: {
      ownerHoldOf: (id) => hold.get(id),
      noteOwnerHeld: (id, n) => hold.noteHeld(id, n),
      draftOpen: (id) => hold.draftOpen(id),
    },
  });

  const summary = await router.drainOnce();
  assert.equal(calls.length, 0, 'the held session was NEVER submitted to');
  assert.equal(summary.delivered, 0);
  assert.equal(summary.pending, 1);
  const row = rowOf(db, eventId);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'owner_hold');
  assert.equal(hold.get(TL).heldCount, 1, 'the gate counted the delivery it held');

  // The owner submits -> the hold ends and the SAME row delivers through today's gates
  // (once its ordinary backoff is due — the hold never shortens or skips the retry clock).
  assert.equal(hold.release(TL, 'human_submit'), true);
  c.advance(61_000);
  const second = await router.drainOnce();
  assert.equal(calls.length, 1, 'after the release the next tick delivers');
  assert.equal(second.delivered, 1);
  assert.equal(rowOf(db, eventId).state, 'delivered');
});

test('an UNSENT DRAFT holds the drain even 60 s after the first keystroke', async () => {
  const { db, mutate, programId } = world();
  const c = clock();
  const hold = createOwnerHold({ now: () => c.now() });
  const eventId = enqueue(mutate, programId);
  hold.noteRawInput(TL, 'let me finish this th'); // ...and never a submit
  c.advance(60_000);
  const { router, calls } = makeDrain({
    db, mutate, now: c.now,
    gate: {
      ownerHoldOf: (id) => hold.get(id),
      noteOwnerHeld: (id, n) => hold.noteHeld(id, n),
      draftOpen: (id) => hold.draftOpen(id),
    },
  });

  const summary = await router.drainOnce();
  assert.equal(calls.length, 0, 'never type over the owner\'s half-written prompt');
  assert.equal(summary.pending, 1);
  const row = rowOf(db, eventId);
  assert.equal(row.state, 'pending');
  assert.equal(row.last_error, 'user_driving');

  // The owner submits: the draft (and any hold) is gone and the row delivers.
  hold.release(TL, 'human_submit');
  c.advance(61_000);
  const second = await router.drainOnce();
  assert.equal(calls.length, 1);
  assert.equal(second.delivered, 1);
});

test('the gate is INERT without a hold or a draft — the drain is unchanged', async () => {
  const { db, mutate, programId } = world();
  const hold = createOwnerHold({ now: () => T0 });
  const eventId = enqueue(mutate, programId);
  const { router, calls } = makeDrain({
    db, mutate, now: () => T0,
    gate: {
      ownerHoldOf: (id) => hold.get(id),
      noteOwnerHeld: (id, n) => hold.noteHeld(id, n),
      draftOpen: (id) => hold.draftOpen(id),
    },
  });
  const summary = await router.drainOnce();
  assert.equal(calls.length, 1, 'nothing held, nothing drafted -> today\'s delivery');
  assert.equal(summary.delivered, 1);
  assert.equal(rowOf(db, eventId).state, 'delivered');
});

test('a HELD session is not "idle" for the park path either (onLeadParked answers none)', async () => {
  park._resetForTests();
  // The deps object lib/api/ingress.js#maybeCompactParkedLane builds for onLeadParked (the hold
  // dependency; the reading arrives inside it as {cacheRead, ts}). `enabled`/`now` are extra seams.
  const base = {
    enabled: true,
    readLane: async () => ({ ticketId: 'lane_x1', programId: 'prog-one', cwd: '/repo' }),
    lastCompaction: async () => null,
    submitPrompt: async () => ({ ok: true }),
    isIdle: async () => true,
    now: () => T0,
  };
  const input = { sessionId: TL, lastCacheRead: park.PARK_COMPACT_TOKENS + 1, parkId: 'park-held' };
  // (a) not held: the park qualifies (the earlier answer the hold must change).
  assert.notEqual(await park.onLeadParked(input, base), 'none');
  // (b) held: the same park is refused, before any compaction is attempted.
  park._resetForTests();
  const held = { ...base, ownerHoldOf: () => ({ at: T0, client: 'browser', kind: 'interrupt', heldCount: 0 }) };
  assert.equal(await park.onLeadParked({ ...input, parkId: 'park-held-b' }, held), 'none',
    'a held session is never parked — the owner stopped it');
  park._resetForTests();
});

// --- The RAW terminal-input path is the only writer of either fact -------------------------

/** A dep set just wide enough for one raw keystroke to reach the end of the prepare path (ws = null). */
function inputPreparedDeps({ hold, turnOpen, writes }) {
  return {
    sessions: new Map([['sid', {
      id: 'sid', type: 'codex', cmd: 'codex', status: 'active', ptyProcess: { name: 'pty' },
      _launchPlanGeneration: 1, _resumeBlocked: false,
    }]]),
    _ownerRecovery: { rejectRequest: () => null },
    _sessionOwnerDecision: () => ({ ok: true }),
    _ownerDecisionInvalidRequest: () => false,
    _emitOwnerMismatchDiagnostic() {},
    approvalAgent: { markUserActive() {}, clearSessionDedup() {} },
    emitHumanSubmit() {},
    STATUS_EVIDENCE,
    ownerHold: hold,
    statusLedgerVerdict: () => ({ status: turnOpen ? 'running' : 'idle', turnOpen }),
    isPureMouseReportInput: () => false,
    terminalInputAdmissionFacts: () => ({}),
    _terminalProcessGeneration: () => 1,
    _serverRawTerminalInputDecision: () => ({ allowed: true, reason: 'route_live' }),
    sessionInputAuthority: { admit: () => ({ outcome: 'allowed', allowed: true, complete: true }) },
    shouldWakeDeferredOnRawInput: () => false,
    resumePolicyForAttempt: () => ({ inputChannel: 'open' }),
    INPUT_READY_GATE_ENABLED: false,
    evaluateResumeGateInput: () => ({ action: 'pass', data: '', droppedMouse: 0, droppedControl: 0 }),
    _resumePromptNavigationDigits: () => '',
    terminalFirstPromptInputMatches: () => false,
    _resendBlockedByParkQueue: () => false,
    _runtimeInputBaseForSession: () => ({}),
    _runtimeAdapterForSession: () => null,
    _runtimeAgentSessionIdForSession: () => '',
    _recordRuntimeInputAcceptedForSession() {},
    _recordRuntimeInputResultForSession() {},
    _recordRuntimeInputOutcome: () => ({ durableInputPhase: 'delivered' }),
    _markSessionUserPromptInput() {},
    _analysisWorkerCoordinator: { recordAcceptedInput() {} },
    enqueueDeferredInput: (queue) => queue,
    _inputMayResolveWaiting: () => false,
    recordSessionDiagnostic() {},
    _maybeHandoffPrimaryOnInteract() {},
    _markMeaningfulActivity() {},
    agentSessionKernel: { normalizeClientMessageId: () => '' },
    restoreRuntime: { markUserInput() {} },
    detectAgentType: () => 'codex',
    _codexComposerBulkInputData: () => false,
    CODEX_BULK_INPUT_REDRAW_COALESCE_MS: 250,
    CODEX_BULK_INPUT_REDRAW_WINDOW_MS: 400,
    _updateCodexComposerInputState() {},
    _isServerWaitingForInput: () => false,
    _standupWaitingReason: () => '',
    _standupIsBlockingWaitingReason: () => false,
    _terminalInputEchoTextFromInput: (value) => value,
    _clearRestoreInterruption() {},
    _markServerSessionTurnOpen() {},
    _prepareRestoreReplaySuppressionForInput: () => true,
    remoteTerminalTarget: { terminalInputRefusal: () => null, guardTargetWrite: (_c, w) => w },
    _writeLifecyclePty: (_session, data) => { writes.push(data); return { posted: true }; },
    _inputMayResolveWaiting: () => false,
    _recordStatusEvidence() {},
    _clearTerminalInputEchoSuppression() {},
    _markTerminalNonResolvingInputEcho() {},
    idleNotifyState: new Map(),
    autoApprovalBuffers: new Map(),
    _approverState: () => 'idle',
    approverDebugRings: new Map(),
    approvalSelfAdapt: { learnFromApproveAfterEscalation: () => ({ action: 'none' }), learnFromInterrupt: () => ({ action: 'none' }) },
    runtimeInputPhaseCache: { runInputSelfAdaptActions() {} },
    CTM_CLASSIFY_TAIL_BOUND: true,
    _recordInputAbortKeyDiagnostic() {},
    _clearManualApprovalReview() {},
    _writeInputWithEchoTracking: (_session, data) => { writes.push(data); },
    dbModule: {},
  };
}

function runPrepared(deps, msg, options) {
  const prepared = require('../lib/terminal-input-prepared');
  prepared.configure(deps);
  return prepared._handleInputPrepared(null, msg, null, options);
}

test('a raw Esc on an OPEN turn sets the hold; a trustedInternal Esc and a raw Esc with no turn do not', async () => {
  // (a) the owner's Esc, turn open.
  const hold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold, turnOpen: true, writes: [] }), { id: 'sid', data: '\x1b' }, {});
  assert.deepEqual(hold.get('sid'), { at: T0, client: 'browser', kind: 'interrupt', heldCount: 0 });

  // (b) CTM's OWN Esc — the stall nudge writes one with trustedInternal. Never a hold.
  const nudgeHold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold: nudgeHold, turnOpen: true, writes: [] }), { id: 'sid', data: '\x1b' }, { trustedInternal: true });
  assert.equal(nudgeHold.get('sid'), null, 'an automated nudge can never pause automation');

  // (c) a raw Esc with no open turn is a menu dismissal, not an interrupt.
  const idleHold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold: idleHold, turnOpen: false, writes: [] }), { id: 'sid', data: '\x1b' }, {});
  assert.equal(idleHold.get('sid'), null);
  assert.equal(idleHold.draftOpen('sid'), false, 'Esc with no open turn clears the draft');

  // (d) a raw Ctrl-C on an open turn is the same interrupt (and never a draft).
  const ctrlCHold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold: ctrlCHold, turnOpen: true, writes: [] }), { id: 'sid', data: '\x03' }, {});
  assert.equal(ctrlCHold.get('sid') !== null, true, 'Ctrl-C is an interrupt too');
  assert.equal(ctrlCHold.draftOpen('sid'), false);

  // (e) a remote-authenticated raw Esc names its client.
  const remoteHold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold: remoteHold, turnOpen: true, writes: [] }), { id: 'sid', data: '\x1b' }, { authenticatedRemote: true });
  assert.equal(remoteHold.get('sid').client, 'remote');

  // (f) plain raw typing opens a draft, and CTM's own write never does.
  const typingHold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold: typingHold, turnOpen: true, writes: [] }), { id: 'sid', data: 'h' }, {});
  assert.equal(typingHold.draftOpen('sid'), true);
  const internalHold = createOwnerHold({ now: () => T0 });
  await runPrepared(inputPreparedDeps({ hold: internalHold, turnOpen: true, writes: [] }), { id: 'sid', data: 'nudged text' }, { trustedInternal: true });
  assert.equal(internalHold.draftOpen('sid'), false, 'the stamp comes only from the raw path, never from markUserActive');
});

test('the module reaches the ledger through the injected verdict reader, never a private field', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'terminal-input-prepared.js'), 'utf8');
  assert.match(source, /_deps\.statusLedgerVerdict\(/,
    'the open-turn fact is read from the canonical accessor the server wires in');
  assert.doesNotMatch(source, /_statusLedger\b/, 'never CTM\'s private ledger field');
  assert.match(source, /rawTerminalInput && typeof _deps\.ownerHold === 'object'/,
    'both new facts sit behind the raw-input guard and a typeof guard (the slice fixtures predate them)');
});

// A terminal sends
// bytes the owner never typed — a focus report, DA1/DA2, a cursor position report, DECRQM, an OSC 11
// colour reply — and any one of them OPENED a draft through noteRawInput that only an Enter cleared
// (measured: the ~2 h held push). The host-bound classifier is consulted on the raw path, so a
// terminal reply never reaches noteOwnerKeystroke; a real byte ('a') and a cursor-moving key (ArrowUp,
// `\x1b[A`) still do.
test('a host-bound terminal reply never reaches noteOwnerKeystroke — only real input opens a draft', async () => {
  const { classifyHostBoundReply } = require('../lib/terminal-query-protocol');
  const HOST_BOUND = ['\x1b[I', '\x1b[O', '\x1b[?1;2c', '\x1b[12;40R', '\x1b]11;rgb:0000/0000/0000\x1b\\'];
  for (const data of HOST_BOUND) {
    const hold = createOwnerHold({ now: () => T0 });
    const deps = { ...inputPreparedDeps({ hold, turnOpen: false, writes: [] }), classifyHostBoundReply };
    assert.notEqual(classifyHostBoundReply(data), null, `${JSON.stringify(data)} is classified host-bound`);
    await runPrepared(deps, { id: 'sid', data }, {});
    assert.equal(hold.draftOpen('sid'), false, `${JSON.stringify(data)} is the terminal's own reply, not the owner typing`);
  }
  for (const data of ['a', '\x1b[A']) {
    const hold = createOwnerHold({ now: () => T0 });
    const deps = { ...inputPreparedDeps({ hold, turnOpen: false, writes: [] }), classifyHostBoundReply };
    assert.equal(classifyHostBoundReply(data), null, `${JSON.stringify(data)} is NOT host-bound`);
    await runPrepared(deps, { id: 'sid', data }, {});
    assert.equal(hold.draftOpen('sid'), true, `${JSON.stringify(data)} is real input — the draft opens`);
  }
});

// --- The success-path write never swallows a transport refusal in silence ------------------
//
// Adopted-host-death input loss: the SUCCESS-PATH write in
// lib/terminal-input-prepared.js used to swallow a transport refusal in silence — no frame, no outcome,
// no state change — so the page never learned its bytes were refused. `posted` is the selected
// transport's own answer: false means the frame was refused BEFORE it reached a wire (the adopted
// adapter's per-instance `_post` override, lib/session-host-manager.js:803-817, for a host this boot
// adopted after a restart whose control connection is gone). Driving the REAL module (not a vm slice)
// keeps the new module-level `_refuseUnpostedInput` naturally in scope; the write leaf is faked with
// exactly the shape the real leaf returns (server/parts/32-resume-lifecycle.js:382 `return { posted,
// inputSeq }`, :292 `return { posted: false, inputSeq: 0 }`). `posted` is "on the wire", never
// "written": only an explicit false is a refusal.
function runPreparedForWriteResult(writeResult) {
  const frames = [];
  const diagnostics = [];
  const outcomes = [];
  const hold = createOwnerHold({ now: () => T0 });
  const deps = {
    ...inputPreparedDeps({ hold, turnOpen: false, writes: [] }),
    // The ws-truthy path (runPrepared above passes ws=null): the implied-view call at :141, the
    // client-answer leaf, and the real payload builder the refusal branch reads.
    _impliedView() {},
    _sendWsJsonBounded: (_ws, payload) => { frames.push(payload); },
    promptSubmissionContract: inputDroppedContract,
    // Record instead of no-op so the test can see the refusal's three answers.
    recordSessionDiagnostic: (id, event, details) => { diagnostics.push({ id, event, details }); },
    _recordRuntimeInputOutcome: (_session, _msg, outcome, reason) => {
      outcomes.push({ outcome, reason });
      return { durableInputPhase: outcome };
    },
    _writeInputWithEchoTracking: () => writeResult,
  };
  const prepared = require('../lib/terminal-input-prepared');
  prepared.configure(deps);
  const ws = { readyState: 1, clientId: 'c-fixture-1', socketGeneration: 4 };
  return prepared._handleInputPrepared(ws, { id: 'sid', data: 'fixture-1', clientMessageId: '' }, null, {
    isTerminalTargetCurrent: () => true,
    isTerminalAttemptCurrent: () => true,
  }).then(result => ({ result, frames, diagnostics, outcomes }));
}

test('a refused PTY post on the success path answers the client and records the refusal instead of dropping it', async () => {
  const { result, frames, diagnostics, outcomes } = await runPreparedForWriteResult({ posted: false, inputSeq: 0 });

  assert.deepEqual(diagnostics,
    [{ id: 'sid', event: 'input-dropped', details: { reason: 'pty_write_refused', chars: 9 } }],
    'a refused post is recorded as an input-dropped diagnostic naming the transport reason');
  assert.deepEqual(frames,
    [{ type: 'input-dropped', id: 'sid', clientMessageId: '', reason: 'pty_write_refused' }],
    'the page is told its bytes were refused, on the same socket, in the existing input-dropped shape');
  assert.deepEqual(outcomes, [{ outcome: 'refused', reason: 'pty_write_refused' }],
    'the refusal uses the same refused-outcome shape as every sibling branch in this function');
  assert.deepEqual(result, { durableInputPhase: 'refused' },
    'the caller receives the refused phase, never a silent success');
});

test('a posted input keeps the pre-existing success path and reports no drop', async () => {
  const { result, frames, diagnostics, outcomes } = await runPreparedForWriteResult({ posted: true, inputSeq: 7 });

  assert.deepEqual(frames, [], 'a frame that reached the wire is never reported as dropped');
  assert.deepEqual(diagnostics, [], 'a posted frame records no input-dropped diagnostic');
  assert.deepEqual(outcomes, [], 'a posted frame records no refused outcome');
  assert.deepEqual(result, { durableInputPhase: '' },
    'the success path still returns the durable-phase object it returned before this change');
});
