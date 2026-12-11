'use strict';

// (the blocked-lane dialog: owner fallback and skill
// text", plus the blocked-lane lifecycle meta-test).
//
// The failure mode: routed lanes could sit a long time holding a tool call behind a vendor modal
// that was NOT a permission prompt. The dialog now carries a fact (`laneLiveness` ->
// `{state:'live', block_code:'dialog', dialog_id}`, the ledger reason `lane_blocked_dialog`)
// gives the EM a key door, and THIS file pins CTM's own last resort: after LANE_DIALOG_OWNER_MS the
// owner is asked, ONCE per dialog_id, however many times the process restarts.
//
// Three surfaces, one describe block each:
//
//   The step       14 min -> no question; 15 min -> one; 30 more ticks -> still one; a NEW
//                         dialog_id -> a NEW question (the receipt is per dialog, not per lane)
//   The text       the two sentences, the slug, the excerpt and the door's own key set
//   The templates  the two super-agent SKILL.md files carry the same paragraph — asserted in
//                         packages/agent/tests-integration/delegate-skill-templates.test.js, which owns the
//                         version pin; a CTM test may not spell that project's paths (layout-literal-lint)
//
// plus the meta-test: the whole episode, in three runs.
//
// Tier: unit. In-memory better-sqlite3; no port, no child process, no module-top-level env write.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { detectBlockingDialog, describeMenuDialog } = require('../lib/blocking-dialog');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { computeLaneStage } = require('../lib/program/stage');
const { ledgerRowFor } = require('../lib/program/progress-ledger');
const { dialogFactFor } = require('../lib/program/lane-key');
const { createOwnerQuestions } = require('../lib/program/owner-questions');
const { createLaneDialogOwnerStep } = require('../lib/program/watchdog-lane-steps');
const {
  LANE_DIALOG_OWNER_MS, DIALOG_OWNER_ASKED_KIND, laneDialogOwnerText, laneDialogOwnerHowToAnswer,
  dialogOwnerAskedFor, laneDialogOwnerKeys, createLaneDialogOwnerDeps,
} = require('../lib/program/lane-dialog-owner');
const { laneKey } = require('../lib/program/lane-decision-doors');
// The BOUNDED HOLD's own module
// — the age bound, the held-row read, the durable receipt and the two texts, asserted verbatim here.
const {
  EM_HELD_OWNER_MS, EM_HELD_OWNER_ASKED_KIND, HOLD_SENTENCE, heldEmPushFor, emHeldAskedFor,
  emHeldOwnerText, createEmHeldOwnerStep,
} = require('../lib/program/em-held-owner');
const { OWNER_QUESTION_TEXT_MAX, HOW_TO_ANSWER_MAX } = require('../lib/program/owner-questions');
const { getProgram, listLanes } = require('../lib/program/store-read');
const { evaluateWaitState } = require('../lib/wait-state');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Invented ids only: no machine, host or real session name appears anywhere below.
const EM = 'sess-em-dialog-fixture';
const LANE_SESSION = 'sess-lane-dialog-fixture';
// The label rule: a program with no EM session title reads as its own `programs.title`
// (lib/program/store-read.js#programLabel), and that is the name the text must carry.
const PROGRAM_LABEL = 'Program Dialog Lifecycle';
const LANE_SLUG = 'lane-dialog-lifecycle';
const AT_MS = Date.parse('2026-11-18T12:00:00.000Z');
const MIN = 60_000;

/** A log that keeps the suite's output clean while still recording what the step reported. */
function silentLog() {
  const lines = [];
  return {
    lines,
    info: (...args) => lines.push({ level: 'info', args }),
    warn: (...args) => lines.push({ level: 'warn', args }),
    error: (...args) => lines.push({ level: 'error', args }),
    log: (...args) => lines.push({ level: 'log', args }),
  };
}

// The dialogs themselves, in the dialog's own vocabulary: the footer a dialog keys on, plus prose above it.
// The id is DERIVED by the same detector the lane's liveness is derived from — never a hand-copied
// hash — so this file cannot drift from lib/blocking-dialog.js.
const DIALOG_TEXT = [
  'We are changing how auto mode works.',
  '',
  'Do you trust the files in this folder?',
  '',
  'Enter to continue · Esc to cancel',
].join('\n');
const SECOND_DIALOG_TEXT = [
  'A different prompt is waiting here.',
  '',
  'Enter to confirm · Esc to cancel',
].join('\n');
const NOTICE_TEXT = [
  "We're changing auto mode to no longer charge for classifier requests in Claude Code.",
  "However, this session isn't eligible because your requests go through 127.0.0.1:3459, which isn't compatible with this update.",
  'Enter to continue · Esc to cancel',
].join('\n');
const DIALOG_CTX = Object.freeze({ composerVisible: false, recognisedKind: null, quietMs: 60_000 });
const DIALOG_ID = detectBlockingDialog(DIALOG_TEXT, DIALOG_CTX).dialog_id;
const SECOND_DIALOG_ID = detectBlockingDialog(SECOND_DIALOG_TEXT, DIALOG_CTX).dialog_id;

/** One program with ONE lane, its EM/TL rows, and a fake viewport the test drives. */
function makeWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-dialog-lifecycle', title: PROGRAM_LABEL, emCtmSessionId: EM,
    charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-18T00:00:00.000Z',
  }).id;
  store.mutate('programLaneCreate', {
    programId, slug: LANE_SLUG, title: `Program/${LANE_SLUG}`, laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: LANE_SESSION, createdAt: '2026-11-18T00:00:00.000Z',
  });
  store.mutate('programMemberUpsert', {
    ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-18T00:00:00.000Z',
  });
  const lane = listLanes(db, programId)[0];
  // The viewport + the session record: the waiting-for-input shape, which is what the liveness
  // classifier reads. `_blockingDialog` is exactly what server/parts/30-wait-state.js raises.
  const session = {
    id: LANE_SESSION,
    _providerId: 'claude-code',
    ptyProcess: {},
    _waitingForInput: true,
    _waitingForInputReason: 'dialog',
    _blockingDialog: { dialog_id: DIALOG_ID, excerpt: DIALOG_TEXT, detected_at: AT_MS - LANE_DIALOG_OWNER_MS },
  };
  const sessions = { [LANE_SESSION]: session };
  return { db, store, programId, lane, session, sessions };
}

/** Raise a dialog wait on the world's lane session — the shape both the detector and reconcile produce. */
function raiseDialog(world, { text = DIALOG_TEXT, at }) {
  const dialog = detectBlockingDialog(text, DIALOG_CTX);
  assert.ok(dialog, 'the fixture screen must be a dialog');
  world.session._waitingForInput = true;
  world.session._waitingForInputReason = 'dialog';
  world.session._blockingDialog = { dialog_id: dialog.dialog_id, excerpt: dialog.excerpt, footer: dialog.footer, detected_at: at };
  return dialog;
}

/**
 * The step over the REAL producers: the liveness classifier, the program's own row read, and the ONE
 * owner-question instance the route (POST /api/owner-questions) writes through
 * (lib/api/programs.js#ownerQuestions). Nothing here is a stub of the rule under test.
 */
function makeStep(world, { clock = { now: AT_MS } } = {}) {
  const questions = createOwnerQuestions({
    store: (op, args) => world.store.mutate(op, args),
    db: world.db,
    nowMs: () => clock.now,
  });
  const log = silentLog();
  const step = createLaneDialogOwnerStep({
    db: world.db,
    store: (op, args) => world.store.mutate(op, args),
    laneLiveness: (id) => laneLiveness(world.sessions[String(id)]),
    dialogDetectedAtMs: (id) => {
      const session = world.sessions[String(id)];
      const dialog = session && session._blockingDialog;
      return dialog ? dialog.detected_at : null;
    },
    programInfoFor: (programId) => {
      const program = getProgram(world.db, programId);
      return program ? { label: program.label, emCtmSessionId: program.emCtmSessionId } : null;
    },
    openOwnerQuestion: (args) => questions.open(args),
    log,
  });
  return { step, questions, log };
}

/** Every open owner question of the world's program EM — the rows the owner pill reads. */
function openQuestions(world) {
  return world.db.prepare('SELECT * FROM owner_questions ORDER BY asked_at_ms ASC, rowid ASC').all();
}

/** The `lane.dialog_owner_asked` receipts of a program — the durable half of the "once" rule. */
function receipts(world) {
  return world.db.prepare('SELECT * FROM program_events WHERE program_id = ? AND kind = ? ORDER BY id ASC')
    .all(String(world.programId), DIALOG_OWNER_ASKED_KIND);
}

// ── The 15-minute line, once per dialog_id ───────────────────────────

describe('the dialog owner fallback fires once per dialog, at 15 minutes', () => {
  test('14 min → no question; 15 min → one; 30 more ticks → still one', async () => {
    const world = makeWorld();
    const { step, log } = makeStep(world);
    const detectedAt = AT_MS - 15 * MIN;
    raiseDialog(world, { at: detectedAt });

    assert.equal(await step(world.lane, null, [], detectedAt + 14 * MIN), 'none');
    assert.equal(openQuestions(world).length, 0, 'nothing is asked inside the EM’s own window');

    assert.equal(await step(world.lane, null, [], detectedAt + 15 * MIN), 'asked');
    const asked = openQuestions(world);
    assert.equal(asked.length, 1, 'exactly one owner question');
    assert.equal(asked[0].asker_session_id, EM);
    assert.equal(asked[0].program_id, world.programId);
    assert.equal(asked[0].state, 'open');
    assert.equal(receipts(world).length, 1, 'the receipt is durable, not in-memory');

    for (let tick = 1; tick <= 30; tick += 1) {
      assert.equal(await step(world.lane, null, [], detectedAt + 15 * MIN + tick * MIN), 'none');
    }
    assert.equal(openQuestions(world).length, 1, 'still exactly one after 30 more ticks');
    assert.equal(receipts(world).length, 1);
    assert.equal(log.lines.filter((line) => line.level === 'error').length, 0);
  });

  test('a NEW dialog_id on the same lane gets its OWN question', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raiseDialog(world, { at: AT_MS - 15 * MIN });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');

    // The lane cleared the first dialog and hit a second one: a new screen, a new id, a new 15 min.
    const secondAt = AT_MS + 5 * MIN;
    const second = raiseDialog(world, { text: SECOND_DIALOG_TEXT, at: secondAt });
    assert.notEqual(second.dialog_id, DIALOG_ID);
    assert.equal(await step(world.lane, null, [], secondAt + 14 * MIN), 'none');
    assert.equal(await step(world.lane, null, [], secondAt + 15 * MIN), 'asked');

    const asked = openQuestions(world);
    assert.equal(asked.length, 2, 'one question per dialog_id');
    assert.equal(receipts(world).length, 2);
    assert.equal(dialogOwnerAskedFor(world.db, world.programId, DIALOG_ID), true);
    assert.equal(dialogOwnerAskedFor(world.db, world.programId, SECOND_DIALOG_ID), true);
  });

  test('a lane that is not on a dialog, or has no detection stamp, is never asked about', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    // (a) a live lane with NO wait at all
    assert.equal(laneLiveness(world.session).block_code, 'dialog'); // the fixture is a dialog lane
    world.session._waitingForInput = false;
    world.session._waitingForInputReason = null;
    world.session._blockingDialog = null;
    assert.equal(await step(world.lane, null, [], AT_MS + 60 * MIN), 'none');
    // (b) the dialog is back but the wait carries no clock: no age is not "15 minutes old"
    raiseDialog(world, { at: AT_MS });
    world.session._blockingDialog.detected_at = null;
    assert.equal(await step(world.lane, null, [], AT_MS + 60 * MIN), 'none');
    assert.equal(openQuestions(world).length, 0);
  });

  test('the receipt survives a restart: a fresh step over the same database does not re-ask', async () => {
    const world = makeWorld();
    const first = makeStep(world);
    raiseDialog(world, { at: AT_MS - 15 * MIN });
    assert.equal(await first.step(world.lane, null, [], AT_MS), 'asked');

    // A new watchdog (a restart) over the SAME store: the receipt is the only memory, and it is enough.
    const restarted = makeStep(world);
    for (let tick = 1; tick <= 5; tick += 1) {
      assert.equal(await restarted.step(world.lane, null, [], AT_MS + tick * MIN), 'none');
    }
    assert.equal(openQuestions(world).length, 1);
  });
});

// ── The question text ────────────────────────────────────────────────

describe('the PRODUCTION deps builder reads the session stamp and the program row', () => {
  // The step tests above inject their own readers; this one drives createLaneDialogOwnerDeps itself, so
  // a missing import in the production path (the store-read getProgram reader) fails here, not in a tick.
  test('dialogDetectedAtMs and programInfoFor answer from the real store', () => {
    const world = makeWorld();
    const deps = createLaneDialogOwnerDeps({ getSession: (id) => world.sessions[id] || null, db: () => world.db });
    assert.equal(deps.dialogDetectedAtMs(LANE_SESSION), AT_MS - LANE_DIALOG_OWNER_MS);
    assert.equal(deps.dialogDetectedAtMs('sess-not-a-lane'), null);
    const info = deps.programInfoFor(world.programId);
    assert.equal(info.emCtmSessionId, EM);
    assert.equal(typeof info.label, 'string');
    assert.ok(info.label.length > 0);
    assert.equal(deps.programInfoFor('prog-missing'), null);
  });
});

describe('the question text', () => {
  test('holds the lane, the program, the age, the excerpt and the door’s own key set', () => {
    const text = laneDialogOwnerText({
      slug: LANE_SLUG, programLabel: PROGRAM_LABEL, ageMin: 15, excerpt: DIALOG_TEXT,
    });
    assert.match(text, /has been blocked on this dialog for 15 min/);
    assert.ok(text.includes(LANE_SLUG), 'the lane slug');
    assert.ok(text.includes(PROGRAM_LABEL), 'the program label (the one name rule)');
    assert.ok(text.includes(DIALOG_TEXT), 'the excerpt, verbatim');
    for (const key of laneDialogOwnerKeys().split(' / ')) {
      assert.ok(text.includes(key), `the key set names ${key}`);
    }
    assert.ok(text.length >= 20 && text.length <= 1000, `inside the surface's own range (${text.length})`);
    assert.ok(laneDialogOwnerHowToAnswer().length <= 300);
  });

  test('a 1,200-char excerpt is clamped WITHOUT losing the lane or the key set', () => {
    const excerpt = Array.from({ length: 60 }, (_, i) => `line ${i + 1} of a very long dialog screen`).join('\n');
    assert.ok(excerpt.length > 1000);
    const text = laneDialogOwnerText({ slug: LANE_SLUG, programLabel: PROGRAM_LABEL, ageMin: 16, excerpt });
    assert.ok(text.length <= 1000, 'the surface’s ceiling holds');
    assert.ok(text.includes(LANE_SLUG) && text.includes(PROGRAM_LABEL));
    assert.ok(text.includes('Which key should it send?'), 'the question survives the clamp');
    assert.ok(text.includes('line 1 of a very long dialog screen'), 'the excerpt starts the screen it names');
    assert.ok(text.includes('…'), 'and says it was clipped');
  });

  test('the step stores the text and its answering line, not a placeholder', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raiseDialog(world, { at: AT_MS - 17 * MIN });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    const row = openQuestions(world)[0];
    assert.ok(row.question_text.includes(LANE_SLUG) && row.question_text.includes(PROGRAM_LABEL));
    assert.ok(row.question_text.includes('blocked on this dialog for 17 min'));
    // The excerpt is the dialog's (the screen's own non-empty lines, verbatim), not the raw fixture text.
    assert.ok(row.question_text.includes('We are changing how auto mode works.'));
    assert.ok(row.question_text.includes('Enter to continue · Esc to cancel'));
    assert.ok(row.how_to_answer.length > 0 && row.how_to_answer.length <= 300);
  });
});

// ── The meta-test — the whole lifecycle, in three runs ─────────────────

describe('meta-test: blocked-lane lifecycle', () => {
  test('run 1: an unknown dialog blocks the lane, and the EM’s key clears it', async () => {
    const world = makeWorld();
    const at = AT_MS;
    // The probe: the viewport shows the dialog, no composer, 30 s quiet — the two signals.
    const dialog = raiseDialog(world, { at: at - MIN });
    const liveness = laneLiveness(world.session);
    assert.deepEqual(
      { state: liveness.state, block_code: liveness.block_code, dialog_id: liveness.dialog_id },
      { state: 'live', block_code: 'dialog', dialog_id: dialog.dialog_id },
    );

    // The board says blocked/dialog …
    const stage = computeLaneStage(world.lane, [], () => false, 'needs_you', liveness);
    assert.equal(stage.stage, 'blocked');
    assert.equal(stage.block_code, 'dialog');
    // … and the ledger names the reason, with the excerpt the EM answers on.
    const row = ledgerRowFor(world.lane, [], { stage, dialog: dialogFactFor({ liveness, activityMs: at - MIN }) }, at);
    assert.equal(row.reason, 'lane_blocked_dialog');
    assert.equal(row.dialog_id, dialog.dialog_id);
    assert.ok(row.dialog_excerpt.includes('Enter to continue'));

    // The EM sends ONE key through the door: re-read the screen, fence on the id, write '\r'.
    const writes = [];
    const result = await laneKey(
      { ticket_id: world.lane.ticketId, dialog_id: dialog.dialog_id, key: 'enter', callerSessionId: EM },
      {
        db: world.db,
        mutate: (op, args) => world.store.mutate(op, args),
        getSession: (id) => world.sessions[String(id)] || null,
        laneLiveness: (id) => laneLiveness(world.sessions[String(id)]),
        readDialog: async () => ({ ok: true, text: DIALOG_TEXT, ...DIALOG_CTX }),
        writeLifecyclePty: (session, bytes, source) => {
          writes.push({ sessionId: session.id, bytes, source });
          return { posted: true, inputSeq: 1, dispatchDisposition: 'sent' };
        },
        scheduleWaitEvaluation: () => {},
        now: () => new Date(at),
      },
    );
    assert.equal(result.ok, true);
    assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: '\r', source: 'program-em-key' }]);

    // The next read shows the composer: the wait clears and the stage returns to working.
    world.session._waitingForInput = false;
    world.session._waitingForInputReason = null;
    world.session._blockingDialog = null;
    const cleared = laneLiveness(world.session);
    assert.equal(cleared.state, 'live');
    assert.equal(cleared.block_code, undefined);
    const after = computeLaneStage(world.lane, [], () => false, 'running', cleared);
    assert.equal(after.stage, 'working');
  });

  test('run 2: nobody answers — exactly one owner question at 15 min, none after', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    const detectedAt = AT_MS - 20 * MIN;
    const dialog = raiseDialog(world, { at: detectedAt });

    // Eleven ticks of the lane's own step below the line: the EM still has its window.
    for (let tick = 1; tick <= 11; tick += 1) {
      await step(world.lane, null, [], detectedAt + tick * MIN);
    }
    assert.equal(openQuestions(world).length, 0);

    // Past 15 min, the owner is asked once — and the row carries the dialog the EM could not clear.
    assert.equal(await step(world.lane, null, [], detectedAt + 20 * MIN), 'asked');
    const asked = openQuestions(world);
    assert.equal(asked.length, 1);
    assert.ok(asked[0].question_text.includes('Enter to continue'), 'the owner reads the screen the lane is on');

    // The lane is STILL blocked (nothing was pressed) and 30 more ticks ask nobody.
    for (let tick = 21; tick <= 50; tick += 1) {
      assert.equal(await step(world.lane, null, [], detectedAt + tick * MIN), 'none');
    }
    assert.equal(openQuestions(world).length, 1);
    assert.equal(receipts(world).length, 1);
  });

  test('run 3: the vendor auto-mode notice is continued, never reaching the EM or the owner', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);

    // The classification first: the notice is a NOTICE, not an unknown dialog.
    const waitState = evaluateWaitState({ providerId: 'claude-code', viewportText: NOTICE_TEXT });
    assert.equal(waitState.kind, 'notice');
    // … so the detector stands down (an already-classified wait is not a dialog) — which is exactly
    // what lets the vendor's own single Enter continue it instead of a key CTM invented.
    assert.equal(detectBlockingDialog(NOTICE_TEXT, { composerVisible: false, recognisedKind: 'notice', quietMs: 60_000 }), null);

    // A lane whose wait is the notice: the liveness classifier reports no dialog, the stage is not
    // blocked/dialog, and the owner fallback asks nobody — however long it sits there.
    world.session._waitingForInputReason = 'notice';
    world.session._blockingDialog = null;
    const liveness = laneLiveness(world.session);
    assert.equal(liveness.block_code, undefined);
    const stage = computeLaneStage(world.lane, [], () => false, 'needs_you', liveness);
    assert.notEqual(stage.block_code, 'dialog');
    for (let tick = 0; tick <= 30; tick += 1) {
      assert.equal(await step(world.lane, null, [], AT_MS + tick * MIN), 'none');
    }
    assert.equal(openQuestions(world).length, 0);
  });
});

// ── The held EM push ──────────

/**
 * One `program_events` row, written at the level the drain left it: `programEventEnqueue` cannot set
 * `attempt_count` or `last_error` (it always writes `pending`/0/NULL), and those two ARE the hold. The
 * row is otherwise exactly what lib/program/events.js#enqueue writes for a push fact.
 */
function enqueueHeldRow(world, { kind = 'lane.question', payload, createdAtMs, attemptCount = 30, lastError = 'user_driving', state = 'pending', target = EM } = {}) {
  const result = world.db.prepare(
    `INSERT INTO program_events
     (program_id, target_ctm_session_id, kind, payload_json, state, attempt_count, next_retry_at_ms,
      lease_owner, lease_expires_at_ms, last_error, created_at_ms, delivered_at_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)`,
  ).run(String(world.programId), String(target), String(kind), JSON.stringify(payload || {}), state, Number(attemptCount), Number(createdAtMs), lastError, Number(createdAtMs));
  return Number(result.lastInsertRowid);
}

/** The `lane.question` payload the producer writes (lib/program/events.js#createLaneQuestionProducer). */
function laneQuestionPayload(world) {
  return {
    ticket_id: world.lane.ticketId,
    slug: world.lane.slug,
    question_id: 'q_held_1',
    question: 'Run the three reads and report back.',
    blocking: true,
    blocking_reason: 'em',
  };
}

/** Every `program.em_held_owner_asked` receipt of the world's program — the durable half of the "once" rule. */
function heldReceipts(world) {
  return world.db.prepare('SELECT * FROM program_events WHERE program_id = ? AND kind = ? ORDER BY id ASC')
    .all(String(world.programId), EM_HELD_OWNER_ASKED_KIND);
}

/**
 * The step over the REAL producers plus a recording owner-question producer, so "exactly one question"
 * is counted where the surface would count it. `deps.verdictOf` is wired so the `target_busy` sentence
 * can be pinned; every other reader is the production shape (see makeStep above).
 */
function makeHeldStep(world, { verdictOf = null } = {}) {
  const calls = [];
  const questions = createOwnerQuestions({
    store: (op, args) => world.store.mutate(op, args),
    db: world.db,
    nowMs: () => AT_MS,
  });
  const log = silentLog();
  const step = createEmHeldOwnerStep({
    db: world.db,
    store: (op, args) => world.store.mutate(op, args),
    programInfoFor: (programId) => {
      const program = getProgram(world.db, programId);
      return program ? { label: program.label, emCtmSessionId: program.emCtmSessionId } : null;
    },
    openOwnerQuestion: (args) => {
      calls.push(args);
      return questions.open(args);
    },
    verdictOf,
    log,
  });
  return { step, calls, log };
}

describe('em held owner question', () => {
  test('a push row held 16 min on the EM asks the owner ONCE, naming the lane, the minutes and the gate', async () => {
    const world = makeWorld();
    const { step, calls, log } = makeHeldStep(world);
    const createdAt = AT_MS - 16 * MIN;
    const rowId = enqueueHeldRow(world, { payload: laneQuestionPayload(world), createdAtMs: createdAt, attemptCount: 30, lastError: 'user_driving' });
    assert.equal(heldEmPushFor(world.db, { programId: world.programId, emSessionId: EM, ticketId: world.lane.ticketId, nowMs: AT_MS }).id, rowId);

    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.equal(calls.length, 1, 'exactly one owner question');
    assert.equal(calls[0].askerSessionId, EM, 'asked in the EM’s name — the row is addressed to the EM');
    assert.equal(calls[0].programId, world.programId);
    assert.ok(calls[0].question.includes(world.lane.slug), 'the lane slug');
    assert.ok(calls[0].question.includes('16 min'), 'the minutes held');
    assert.ok(calls[0].question.includes(HOLD_SENTENCE.user_driving), 'the gate that holds the row');
    assert.equal(log.lines.filter((line) => line.level === 'error').length, 0);
  });

  test('a second tick and a fresh step over the same DB (a restart) ask nothing more', async () => {
    const world = makeWorld();
    const first = makeHeldStep(world);
    const rowId = enqueueHeldRow(world, { payload: laneQuestionPayload(world), createdAtMs: AT_MS - 16 * MIN });
    assert.equal(await first.step(world.lane, null, [], AT_MS), 'asked');
    assert.equal(await first.step(world.lane, null, [], AT_MS + MIN), 'none', 'the same instance never re-asks');

    // A new watchdog (a restart) over the SAME store: the receipt is the only memory, and it is enough.
    const restarted = makeHeldStep(world);
    for (let tick = 1; tick <= 5; tick += 1) {
      assert.equal(await restarted.step(world.lane, null, [], AT_MS + tick * MIN), 'none');
    }
    assert.equal(restarted.calls.length, 0);
    assert.equal(openQuestions(world).length, 1, 'still exactly one open question');

    const receipts = heldReceipts(world);
    assert.equal(receipts.length, 1, 'the receipt is durable, not in-memory');
    assert.equal(JSON.parse(receipts[0].payload_json).row_id, rowId, 'keyed by the held row’s id');
    assert.equal(emHeldAskedFor(world.db, world.programId, rowId), true);
    assert.equal(emHeldAskedFor(world.db, world.programId, rowId + 999), false);
  });

  test('14 min, a never-tried row, a ride row and a delivered row all ask nobody', async () => {
    const world = makeWorld();
    const { step, calls } = makeHeldStep(world);

    // (a) inside the bound: 14 min of hold is the drain's business, not the owner's
    enqueueHeldRow(world, { payload: laneQuestionPayload(world), createdAtMs: AT_MS - 14 * MIN, attemptCount: 30 });
    assert.equal(await step(world.lane, null, [], AT_MS), 'none');
    assert.equal(calls.length, 0);

    // (b) a row the drain has not tried yet is a row it has not been held by anything (attempts > 0)
    world.db.prepare('DELETE FROM program_events').run();
    enqueueHeldRow(world, { payload: laneQuestionPayload(world), createdAtMs: AT_MS - 16 * MIN, attemptCount: 0 });
    assert.equal(await step(world.lane, null, [], AT_MS), 'none');
    assert.equal(calls.length, 0);

    // (c) a RIDE row (`program.ledger:quiet`, the RIDE carrier's own receipt shape) is never a hold
    world.db.prepare('DELETE FROM program_events').run();
    enqueueHeldRow(world, {
      kind: 'program.ledger', payload: { ...laneQuestionPayload(world), reason: 'quiet' }, createdAtMs: AT_MS - 16 * MIN, attemptCount: 30,
    });
    assert.equal(await step(world.lane, null, [], AT_MS), 'none');
    assert.equal(calls.length, 0);

    // (d) a DELIVERED row is not pending — whatever held it is over
    world.db.prepare('DELETE FROM program_events').run();
    enqueueHeldRow(world, { payload: laneQuestionPayload(world), createdAtMs: AT_MS - 16 * MIN, attemptCount: 30, state: 'delivered' });
    assert.equal(await step(world.lane, null, [], AT_MS), 'none');
    assert.equal(calls.length, 0);
    assert.equal(heldReceipts(world).length, 0);
  });

  test('the text stays inside the surface’s range, keeping the slug and the minutes', () => {
    const slug = `lane-${'x'.repeat(195)}`;
    const label = `Program ${'y'.repeat(992)}`;
    assert.equal(slug.length, 200);
    assert.equal(label.length, 1000);
    const { text, how_to_answer } = emHeldOwnerText({
      programLabel: label, slug, minutes: 16, emLabel: 'the oss EM', code: 'target_busy', verdict: { status: 'working', reason: 'typing' },
    });
    assert.ok(text.length >= 20 && text.length <= OWNER_QUESTION_TEXT_MAX, `inside the surface's own range (${text.length})`);
    assert.ok(text.includes(slug), 'the lane survives the clamp');
    assert.ok(text.includes('16 min'), 'the minutes survive the clamp');
    assert.ok(how_to_answer.length > 0 && how_to_answer.length <= HOW_TO_ANSWER_MAX);
    // The three hold codes, verbatim, and a named fallback for anything else.
    assert.ok(emHeldOwnerText({ slug, minutes: 16, code: 'owner_hold' }).text.includes(HOLD_SENTENCE.owner_hold));
    assert.ok(emHeldOwnerText({ slug, minutes: 16, code: 'target_busy' }).text.includes('status: unknown'));
    assert.ok(emHeldOwnerText({ slug, minutes: 16, code: 'target_busy', verdict: { status: 'working', reason: 'typing' } })
      .text.includes('status: working/typing'));
    assert.ok(emHeldOwnerText({ slug, minutes: 16, code: 'quota_paused' }).text.includes('CTM could not deliver it (quota_paused).'));
  });
});

// ── The em-held question reads the EM’s real status
//
// The incident: the owner read "The EM does not read as idle (status: unknown)" because the step’s
// OPTIONAL `verdictOf` was never wired in production — the reader existed in park-wiring, but not in the
// deps that reach this step. So these tests build the step through the PRODUCTION dep builder
// (createLaneDialogOwnerDeps), NOT a hand-passed verdictOf, and stub only the status ledger.
describe('the em-held question reads the EM’s status-ledger verdict', () => {
  /**
   * The em-held step over the PRODUCTION readers (`createLaneDialogOwnerDeps` supplies programInfoFor, the
   * owner-question producer and the new verdictOf), with only the status ledger stubbed. A missing reader
   * in production fails here, not in a tick.
   */
  function makeWiredHeldStep(world, { verdict = null } = {}) {
    const calls = [];
    const questions = createOwnerQuestions({
      store: (op, args) => world.store.mutate(op, args),
      db: world.db,
      nowMs: () => AT_MS,
    });
    const deps = createLaneDialogOwnerDeps({
      getSession: (id) => world.sessions[id] || null,
      db: () => world.db,
      ownerQuestions: () => questions,
      statusLedgerVerdict: () => verdict,
      now: () => AT_MS,
    });
    const log = silentLog();
    const step = createEmHeldOwnerStep({
      ...deps,
      db: world.db,
      store: (op, args) => world.store.mutate(op, args),
      openOwnerQuestion: (args) => {
        calls.push(args);
        return deps.openOwnerQuestion(args);
      },
      log,
    });
    return { step, calls, deps, log };
  }

  test('production deps carry verdictOf, and a needs_you verdict names the EM’s own prompt', async () => {
    const world = makeWorld();
    world.sessions[EM] = { id: EM }; // the EM session its verdict is read for
    const { step, calls, deps } = makeWiredHeldStep(world, { verdict: { status: 'needs_you' } });
    assert.equal(typeof deps.verdictOf, 'function', 'the production bundle supplies verdictOf');
    assert.deepEqual(deps.verdictOf(EM), { status: 'needs_you' });
    assert.equal(deps.verdictOf('sess-absent'), null, 'no session → no verdict, never a guess');

    enqueueHeldRow(world, {
      payload: laneQuestionPayload(world), createdAtMs: AT_MS - 16 * MIN, attemptCount: 30, lastError: 'target_busy',
    });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].question.includes('waiting on its own prompt'), 'the person-wait sentence');
    assert.ok(calls[0].question.includes('status: needs_you'));
    assert.ok(!calls[0].question.includes('status: unknown'), 'the unwired reader’s symptom is gone');
    assert.ok(
      calls[0].question.length >= 20 && calls[0].question.length <= OWNER_QUESTION_TEXT_MAX,
      `the longer person sentence stays inside the surface’s range (${calls[0].question.length})`,
    );
    // `waiting_input` is the other person-wait status, and the pathological label still clamps.
    const both = emHeldOwnerText({
      programLabel: `Program ${'y'.repeat(992)}`, slug: `lane-${'x'.repeat(195)}`, minutes: 16,
      code: 'target_busy', verdict: { status: 'waiting_input' },
    });
    assert.ok(both.text.includes('waiting on its own prompt') && both.text.includes('status: waiting_input'));
    assert.ok(both.text.length <= OWNER_QUESTION_TEXT_MAX);
  });

  test('a busy verdict prints the EM’s real status, not unknown', async () => {
    const world = makeWorld();
    world.sessions[EM] = { id: EM };
    const { step, calls } = makeWiredHeldStep(world, { verdict: { status: 'running', reason: 'tool' } });
    enqueueHeldRow(world, {
      payload: laneQuestionPayload(world), createdAtMs: AT_MS - 16 * MIN, attemptCount: 30, lastError: 'target_busy',
    });
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.ok(calls[0].question.includes('status: running/tool'), 'the ledger’s own status/reason');
    assert.ok(!calls[0].question.includes('waiting on its own prompt'), 'a busy EM is not a person-wait');
  });
});

// ── A usage-limit dialog is NOT an answerable dialog ────────────────────────────────────
//
// A provider usage limit (`dialog_kind: 'usage_limit'`) is not cleared by any key: the ways out are to
// WAIT for the reset, SWITCH ACCOUNT on this box, or press Resume all. So this fallback must ask the
// owner NOTHING and write NO `lane.dialog_owner_asked` receipt — a receipt here would suppress the
// episode's ONE question (lib/program/usage-limit-owner.js) with a per-dialog row that no keystroke can
// ever answer. The gate lives in lib/program/watchdog-lane-steps.js#liveDialogOf.
describe('a usage_limit dialog opens no owner question and writes no receipt', () => {
  function raiseUsageLimit(world, { at }) {
    const dialog = raiseDialog(world, { at });
    world.session._blockingDialog = {
      ...world.session._blockingDialog,
      dialog_kind: 'usage_limit',
      usageLimit: { episodeKey: 'ep-1', providerId: 'claude-code', limitKind: 'weekly', resetsAtMs: at + 3_600_000 },
    };
    return dialog;
  }

  test('16 min with a usage_limit dialog → no question, no receipt', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raiseUsageLimit(world, { at: AT_MS - 16 * MIN });
    // Past both windows (EM's 10 min and the owner's 15): a `choice` dialog here WOULD be asked.
    assert.equal(await step(world.lane, null, [], AT_MS), 'none');
    assert.equal(openQuestions(world).length, 0, 'no owner question for a usage limit');
    assert.equal(receipts(world).length, 0, 'no lane.dialog_owner_asked receipt for a usage limit');
  });

  test('the SAME lane with a plain choice dialog still asks — the skip is specific to usage_limit', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    raiseDialog(world, { at: AT_MS - 16 * MIN }); // no dialog_kind -> today's behaviour
    assert.equal(await step(world.lane, null, [], AT_MS), 'asked');
    assert.equal(openQuestions(world).length, 1);
    assert.equal(receipts(world).length, 1);
  });
});

// ── A CODEX lane on the hook-trust
// menu is EM-visible and, past LANE_DIALOG_OWNER_MS, asks the owner ONCE ──────────────────────────────
//
// The incident: a plain session drove a Codex session by raw WebSocket and typed the
// brief in blind — it landed in Codex's startup "Hooks need review" menu, and the owner could not send
// in that tab. The owner's ruling: all support must follow up. Codex's menu is NOT the generic
// footer dialog — its footer is Codex's own `enter confirm · esc skip`, which the footer vocabulary does
// not name — so CTM raises it through the LANE-MENU half (server/parts/30-wait-state.js
// `_detectLaneMenuWait` -> `describeMenuDialog`), the same half the Claude `outside_read` menu takes.
// This file pins the two facts that matter for that lane: the dialog is EM-visible (the same
// liveness/stage/ledger triple the Claude cases assert) and the 15-min owner fallback fires once.
const CODEX_HOOK_REVIEW = [
  'Hooks need review',
  '1 hook is new or changed.',
  'Hooks can run outside the sandbox after you trust them.',
  '',
  '❯ 1. Review hooks',
  '  2. Trust all and continue',
  "  3. Continue without trusting (hooks won't run)",
  '',
  'enter confirm · esc skip',
].join('\n');

/**
 * Raise the Codex hook-trust menu the way the reconcile does: the classifier names it a `choice` on the
 * lane path, and the lane menu turns that into the SAME dialog fact the board reads — a `dialog_kind:
 * 'choice'` wait with a footer-free screen. Nothing here re-implements a classifier: the kind comes from
 * the real `evaluateWaitState` and the fact from the real `describeMenuDialog`.
 */
function raiseCodexHookTrust(world, { at }) {
  const wait = evaluateWaitState({ providerId: 'codex', viewportText: CODEX_HOOK_REVIEW });
  assert.equal(wait.kind, 'choice', 'the Codex hook-trust menu is a `choice` on the lane path');
  const dialog = describeMenuDialog(CODEX_HOOK_REVIEW, { kind: 'choice' });
  assert.ok(dialog, 'the lane-menu raise produces a dialog fact');
  world.session._providerId = 'codex';
  world.session._waitingForInput = true;
  world.session._waitingForInputReason = 'dialog';
  world.session._blockingDialog = {
    dialog_id: dialog.dialog_id, excerpt: dialog.excerpt, footer: dialog.footer, dialog_kind: dialog.dialog_kind, detected_at: at,
  };
  return dialog;
}

describe('a Codex lane on the hook-trust menu is EM-visible and reaches the owner once', () => {
  test('the dialog is EM-visible: liveness, board stage and ledger row all name it', () => {
    const world = makeWorld();
    const at = AT_MS;
    const dialog = raiseCodexHookTrust(world, { at: at - MIN });

    // The same fact the Claude cases assert: the lane is LIVE and blocked on a NAMED dialog.
    const liveness = laneLiveness(world.session);
    assert.deepEqual(
      { state: liveness.state, block_code: liveness.block_code, dialog_id: liveness.dialog_id },
      { state: 'live', block_code: 'dialog', dialog_id: dialog.dialog_id },
    );
    // …the board says blocked/dialog …
    const stage = computeLaneStage(world.lane, [], () => false, 'needs_you', liveness);
    assert.equal(stage.stage, 'blocked');
    assert.equal(stage.block_code, 'dialog');
    // …and the ledger names the reason, carrying the menu's own excerpt for the EM to read.
    const row = ledgerRowFor(world.lane, [], { stage, dialog: dialogFactFor({ liveness, activityMs: at - MIN }) }, at);
    assert.equal(row.reason, 'lane_blocked_dialog');
    assert.equal(row.dialog_id, dialog.dialog_id);
    assert.ok(row.dialog_excerpt.includes('Hooks need review'));
  });

  test('past LANE_DIALOG_OWNER_MS the owner is asked exactly once', async () => {
    const world = makeWorld();
    const { step } = makeStep(world);
    const detectedAt = AT_MS - LANE_DIALOG_OWNER_MS;
    raiseCodexHookTrust(world, { at: detectedAt });

    assert.equal(await step(world.lane, null, [], detectedAt + 14 * MIN), 'none');
    assert.equal(openQuestions(world).length, 0, 'inside the EM’s own window nobody is asked');

    assert.equal(await step(world.lane, null, [], detectedAt + 15 * MIN), 'asked');
    const asked = openQuestions(world);
    assert.equal(asked.length, 1, 'exactly one owner question');
    assert.equal(asked[0].asker_session_id, EM, 'asked in the program EM’s name');
    assert.equal(receipts(world).length, 1, 'and its durable lane.dialog_owner_asked receipt');
    assert.ok(asked[0].question_text.includes('Hooks need review'), 'the owner reads the menu the lane is on');

    for (let tick = 1; tick <= 30; tick += 1) {
      assert.equal(await step(world.lane, null, [], detectedAt + 15 * MIN + tick * MIN), 'none');
    }
    assert.equal(openQuestions(world).length, 1, 'still exactly one after 30 more ticks');
    assert.equal(receipts(world).length, 1);
  });
});
