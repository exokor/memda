'use strict';

// The EM's
// KEY door.
//
// The incident: routed lanes sat holding a tool call behind a vendor modal that
// was NOT a permission prompt, and the EM had no fact to act on — the board said `working`. The fix gives
// the dialog a fact (`laneLiveness` -> `{state:'live', block_code:'dialog', dialog_id}`, the ledger
// reason `lane_blocked_dialog`); THIS file pins the door the EM answers it with.
//
// The four surfaces under test, one describe block each:
//
//   laneKey(...)                   -> exactly KEY_BYTES[key] through writeLifecyclePty(…,'program-em-key')
//                                     + one durable `lane.key` program event
//   laneKey(...) refusals           -> every refusal code, the stale-dialog fence (no write), the 5-key budget,
//                                     another program's EM — and the transport gaps (503), which the
//                                     not name because they are about CTM, not about the lane
//   the ledger row                 -> reason `lane_blocked_dialog`, excerpt + age, outranking escalation_due
//   registration                   -> the CTM route + its auth rule, and the memda tool/executor
//
// Tier: unit. In-memory better-sqlite3; no port, no child process, no module-top-level env write.

const assert = require('node:assert/strict');
const { describe, test } = require('node:test');
const { Readable } = require('node:stream');
const Database = require('better-sqlite3');

const { createProgramStore } = require('../lib/storage/program-store');
const { detectBlockingDialog, describeMenuDialog } = require('../lib/blocking-dialog');
const { evaluateWaitState } = require('../lib/wait-state');
const { laneLiveness } = require('../lib/program/lane-liveness');
const { RIDE_HOLD_MS } = require('../lib/program/events');
const {
  KEY_BYTES, KEYS, KEY_BUDGET, bytesForKey, keysSentForDialog, dialogIdOfRead, dialogFactFor,
} = require('../lib/program/lane-key');
const { laneKey } = require('../lib/program/lane-decision-doors');
const { ProgramError } = require('../lib/program/staffing');
const { ledgerRowFor, LEDGER_REASONS, DIALOG_EXCERPT_MAX, REVIEW_STUCK_MS } = require('../lib/program/progress-ledger');
const { eventLine } = require('../lib/program/events-render');
const programsApi = require('../lib/api/programs');
const programsState = require('../lib/api/programs/state');
const { getHttpAuthRule } = require('../lib/auth-rules');
// The memda half (the tool's schema/dispatch) lives in packages/agent/tests/program-tools-lane-close.test.js.

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

// Invented ids only: no machine, host or real session name appears anywhere below.
const EM = 'sess-em-key-fixture';
const OTHER_EM = 'sess-em-elsewhere-fixture';
const TL = 'sess-tl-key-fixture';
const LANE_SESSION = 'sess-lane-dialog-fixture';
const AT_ISO = '2026-11-18T12:00:00.000Z';
const AT_MS = Date.parse(AT_ISO);
const SINCE_ISO = '2026-11-18T11:58:30.000Z';
const SINCE_MS = Date.parse(SINCE_ISO);

// The dialog itself: the footer vocabulary the detector keys on, and prose above it. The id is
// DERIVED from the screen by the same detector the door recomputes with — never a hand-copied hash —
// so this file cannot drift from lib/blocking-dialog.js.
const DIALOG_TEXT = [
  'We are changing how auto mode works.',
  '',
  'Do you trust the files in this folder?',
  '',
  'Enter to continue · Esc to cancel',
].join('\n');
const READ_CTX = Object.freeze({ composerVisible: false, recognisedKind: null, quietMs: 60000 });
const DIALOG = detectBlockingDialog(DIALOG_TEXT, READ_CTX);
const DIALOG_ID = DIALOG.dialog_id;

// A lane
// MENU need not carry a footer in CTM's vocabulary: Codex's "Hooks need review" screen says
// `enter confirm · esc skip`, which DIALOG_FOOTER_RE does not name, so the raise classifies it through
// the LANE-MENU half (`evaluateWaitState` -> `describeMenuDialog`, server/parts/30-wait-state.js
// `_detectLaneMenuWait`). The door must recompute the id with that same half or it refuses EVERY key on
// the one screen the EM is looking at. The fixture is verbatim from tests/resume-detector-v4.test.js.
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
// The id the raise stamps, DERIVED through the raise's own two helpers — never a hand-copied hash — so
// this file cannot drift from the raise. The generic footer detector is silent here: that gap IS the
// defect this file pins.
const CODEX_WS = evaluateWaitState({ providerId: 'codex', viewportText: CODEX_HOOK_REVIEW });
const CODEX_DIALOG = describeMenuDialog(CODEX_HOOK_REVIEW, { kind: CODEX_WS.kind });
assert.equal(CODEX_WS.kind, 'choice', 'the Codex hook-trust menu is a `choice` on the lane path');
assert.ok(CODEX_DIALOG && CODEX_DIALOG.dialog_id, 'the lane-menu raise produces a dialog fact');
assert.equal(detectBlockingDialog(CODEX_HOOK_REVIEW, READ_CTX), null, 'the Codex footer is NOT in the generic vocabulary');

/** A running lane session parked at the blocking-dialog wait. */
function dialogSession() {
  return {
    id: LANE_SESSION,
    ptyProcess: {},
    _waitingForInput: true,
    _waitingForInputReason: 'dialog',
    _blockingDialog: { dialog_id: DIALOG_ID, excerpt: DIALOG.excerpt },
  };
}

/** The same, but on a CODEX lane whose dialog was raised through the lane-menu half (footer-free). */
function codexDialogSession() {
  return {
    id: LANE_SESSION,
    ptyProcess: {},
    _providerId: 'codex',
    _waitingForInput: true,
    _waitingForInputReason: 'dialog',
    _blockingDialog: {
      dialog_id: CODEX_DIALOG.dialog_id, excerpt: CODEX_DIALOG.excerpt, dialog_kind: CODEX_DIALOG.dialog_kind,
    },
  };
}

/** A read of the Codex hook-trust screen, the way `readDialog` answers it. */
function codexRead() {
  return { ok: true, text: CODEX_HOOK_REVIEW, ...READ_CTX };
}

/** One program with ONE lane of `programId`, and the EM/TL rows the doors resolve. */
function makeWorld() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  const store = createProgramStore({ getCoreDb: () => db });
  store.ensureOnce(db);
  const programId = store.mutate('programCreate', {
    slug: 'prog-lane-key', title: 'Program Lane Key', emCtmSessionId: EM,
    charterJson: '{"goal_md":"ship"}', createdAt: '2026-11-18T00:00:00.000Z',
  }).id;
  const ticketId = store.mutate('programLaneCreate', {
    programId, slug: 'lane-dialog', title: 'Program/lane-dialog', laneClass: 'implementation',
    whySession: 'multi_wp', ctmSessionId: LANE_SESSION, createdAt: '2026-11-18T00:00:00.000Z',
  }).ticket_id;
  const otherProgramId = store.mutate('programCreate', {
    slug: 'prog-elsewhere', title: 'Program Elsewhere', emCtmSessionId: OTHER_EM,
    charterJson: '{"goal_md":"ship elsewhere"}', createdAt: '2026-11-18T00:00:00.000Z',
  }).id;
  store.mutate('programMemberUpsert', { ctmSessionId: EM, programId, role: 'em', ticketId: null, joinedAt: '2026-11-18T00:00:00.000Z' });
  store.mutate('programMemberUpsert', { ctmSessionId: TL, programId, role: 'tl', ticketId, joinedAt: '2026-11-18T00:00:00.000Z' });
  store.mutate('programMemberUpsert', { ctmSessionId: OTHER_EM, programId: otherProgramId, role: 'em', ticketId: null, joinedAt: '2026-11-18T00:00:00.000Z' });
  return { db, store, programId, otherProgramId, ticketId };
}

/**
 * The door's deps, as lib/api/programs/init/01.js#laneKeyDeps builds them: the program store's own
 * mutation, the runtime session getter, the liveness classifier, the fresh-screen reader and the ONE
 * PTY write leaf. Every one of them records its call, so a test can prove what the door did NOT do.
 */
function makeDeps(world, overrides = {}) {
  const sessions = overrides.sessions || { [LANE_SESSION]: dialogSession() };
  const writes = [];
  const evaluations = [];
  const deps = {
    db: world.db,
    mutate: (op, args) => world.store.mutate(op, args),
    getSession: (id) => sessions[String(id)] || null,
    laneLiveness: (id) => laneLiveness(sessions[String(id)]),
    readDialog: async () => ({ ok: true, text: DIALOG_TEXT, ...READ_CTX }),
    writeLifecyclePty: (session, bytes, source) => {
      writes.push({ sessionId: session && session.id, bytes, source });
      return { posted: true, inputSeq: 1, dispatchDisposition: 'sent' };
    },
    scheduleWaitEvaluation: (session, source) => {
      evaluations.push({ sessionId: session && session.id, source });
    },
    now: () => new Date(AT_ISO),
    ...overrides.deps,
  };
  return { deps, writes, evaluations, sessions };
}

/** The `lane.key` rows a program holds, oldest first — the durable half of the key write. */
function keyRows(db, programId) {
  return db.prepare("SELECT * FROM program_events WHERE program_id = ? AND kind = 'lane.key' ORDER BY id ASC")
    .all(String(programId));
}

function keyPayload(row) {
  return JSON.parse(row.payload_json);
}

/** The refusal a call must produce, or a failure that names what came back instead. */
async function refusalOf(promise) {
  try {
    const value = await promise;
    assert.fail(`expected a refusal, got ${JSON.stringify(value)}`);
  } catch (error) {
    return error;
  }
}

// =============================================================================================
// The EM's key reaches the PTY through the ONE leaf, and leaves a durable receipt
// =============================================================================================

describe('laneKey sends exactly the bytes and writes one lane.key event', () => {
  test('enter on the live dialog_id writes \'\\r\' with source `program-em-key`', async () => {
    const world = makeWorld();
    const { deps, writes, evaluations } = makeDeps(world);

    const result = await laneKey({
      callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter',
    }, deps);

    assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: '\r', source: 'program-em-key' }]);
    assert.deepEqual(result, {
      ok: true, ticket_id: world.ticketId, sent: 'enter', dialog_id: DIALOG_ID,
      event_id: result.event_id, receipt_appended: true, keys_sent: 1,
    });
    assert.equal(typeof result.event_id, 'number');

    const rows = keyRows(world.db, world.programId);
    assert.equal(rows.length, 1, 'exactly one lane.key row');
    assert.deepEqual(keyPayload(rows[0]), {
      ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter', actor: 'em', note: '',
    });
    // The receipt is a RIDE: it is held out of the EM's own next wake for RIDE_HOLD_MS, and its target
    // is the program's EM — never a row that wakes the session which just acted.
    assert.equal(rows[0].target_ctm_session_id, EM);
    assert.equal(rows[0].next_retry_at_ms, AT_MS + RIDE_HOLD_MS);
    assert.equal(rows[0].created_at_ms, AT_MS);
    assert.equal(rows[0].state, 'pending');

    // The door asks for a wait evaluation, so the screen the key changed is re-read instead of waiting for
    // the next probe interval.
    assert.deepEqual(evaluations, [{ sessionId: LANE_SESSION, source: 'program-em-key' }]);
    assert.equal(keysSentForDialog(world.db, world.programId, DIALOG_ID), 1);
  });

  test('every key writes its own byte — esc and the arrow prefixes included', async () => {
    const world = makeWorld();
    for (const [index, key] of ['esc', 'up', 'down', 'tab', 'space', 'y', 'n', '7'].entries()) {
      // One screen per key: the budget is per DIALOG, and this test is about the BYTES.
      const screen = `${DIALOG_TEXT}\n\nvariant ${index}`;
      const id = detectBlockingDialog(screen, READ_CTX).dialog_id;
      const { deps, writes } = makeDeps(world, { deps: { readDialog: async () => ({ ok: true, text: screen, ...READ_CTX }) } });
      const result = await laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: id, key }, deps);
      assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: KEY_BYTES[key], source: 'program-em-key' }], key);
      assert.equal(result.keys_sent, 1, key);
    }
    assert.equal(keyRows(world.db, world.programId).length, 8);
  });

  test('the key table is the closed set, in order, and nothing outside it maps to bytes', () => {
    assert.deepEqual([...KEYS], [
      'enter', 'esc', 'up', 'down', 'tab', 'space', 'y', 'n', '1', '2', '3', '4', '5', '6', '7', '8', '9',
    ]);
    assert.equal(Object.keys(KEY_BYTES).length, KEYS.length);
    assert.deepEqual(Object.keys(KEY_BYTES).sort(), [...KEYS].sort());
    for (const key of KEYS) assert.equal(bytesForKey(key), KEY_BYTES[key], key);
    for (const bad of ['', 'x', 'ENTER', 'Enter', 'escape', '0', '10', null, undefined, 7, {}]) {
      assert.equal(bytesForKey(bad), null, `${JSON.stringify(bad)} is not a key`);
    }
    // Surrounding whitespace is trimmed, never refused for it: the name is what the EM means.
    assert.equal(bytesForKey(' enter '), '\r');
    assert.equal(bytesForKey('enter'), '\r');
    assert.equal(KEY_BUDGET, 5);
  });

  test('a note rides the receipt; the door never widens it', async () => {
    const world = makeWorld();
    const { deps } = makeDeps(world);
    await laneKey({
      callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'y', note: 'answered the trust prompt',
    }, deps);
    assert.equal(keyPayload(keyRows(world.db, world.programId)[0]).note, 'answered the trust prompt');
  });

  test('a receipt that cannot be written does NOT fail the door — the bytes are already in the PTY', async () => {
    const world = makeWorld();
    const quiet = console.error;
    console.error = () => {};
    let result;
    try {
      const { deps } = makeDeps(world, {
        deps: { mutate: async () => { throw new Error('program_events is unavailable'); } },
      });
      result = await laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, deps);
    } finally {
      console.error = quiet;
    }
    assert.equal(result.ok, true);
    assert.equal(result.event_id, null);
    assert.equal(result.receipt_appended, false);
    assert.equal(keyRows(world.db, world.programId).length, 0);
  });

  test('the door needs a db and a mutation — a wiring fault is a TypeError, never a 4xx', async () => {
    const world = makeWorld();
    await assert.rejects(() => laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, {}), TypeError);
    await assert.rejects(
      () => laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, { db: world.db }),
      TypeError,
    );
  });
});

// =============================================================================================
// Every refusal, in the order the door decides them
// =============================================================================================

describe('the door refuses with its codes, and a stale dialog writes NOTHING', () => {
  test('invalid_request — a missing ticket, a missing dialog_id, a key outside the set', async () => {
    const world = makeWorld();
    const { deps, writes } = makeDeps(world);

    const noTicket = await refusalOf(laneKey({ callerSessionId: EM, dialog_id: DIALOG_ID, key: 'enter' }, deps));
    assert.ok(noTicket instanceof ProgramError);
    assert.equal(noTicket.code, 'invalid_request');
    assert.equal(noTicket.field, 'ticket_id');

    const noDialog = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, key: 'enter' }, deps));
    assert.equal(noDialog.code, 'invalid_request');
    assert.equal(noDialog.field, 'dialog_id');

    const badKey = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'ENTER' }, deps));
    assert.equal(badKey.code, 'invalid_request');
    assert.equal(badKey.field, 'key');
    // The typo answer: the refusal names the whole accepted set, so the EM does not have to guess.
    assert.deepEqual([...badKey.accepted], [...KEYS]);

    assert.deepEqual(writes, [], 'nothing invalid ever reaches the PTY');
  });

  test('lane_not_found — an unknown ticket', async () => {
    const world = makeWorld();
    const { deps, writes } = makeDeps(world);
    const error = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: 'tkt-no-such-lane', dialog_id: DIALOG_ID, key: 'enter' }, deps));
    assert.equal(error.code, 'lane_not_found');
    assert.equal(error.ticket_id, 'tkt-no-such-lane');
    assert.deepEqual(writes, []);
  });

  test('not_em_of_program — another program\'s EM, a TL of this program, and no identity at all', async () => {
    const world = makeWorld();
    const { deps, writes } = makeDeps(world);
    for (const caller of [OTHER_EM, TL, 'sess-not-a-member', '']) {
      const error = await refusalOf(laneKey({ callerSessionId: caller, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, deps));
      assert.equal(error.code, 'not_em_of_program', `caller ${JSON.stringify(caller)}`);
      assert.equal(error.program_id, world.programId);
    }
    assert.deepEqual(writes, []);
    assert.equal(keyRows(world.db, world.programId).length, 0);
  });

  test('lane_not_live — a parked lane, and a lane whose session the runtime map lost', async () => {
    const world = makeWorld();

    const parked = makeDeps(world, {
      sessions: { [LANE_SESSION]: { id: LANE_SESSION, _restoreDeferred: true, _lifecycleState: 'parked', _parkedAt: AT_MS, _parkReason: 'rss-budget' } },
    });
    const parkedError = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, parked.deps));
    assert.equal(parkedError.code, 'lane_not_live');
    assert.equal(parkedError.state, 'parked');
    assert.deepEqual(parked.writes, []);

    // The liveness verdict says live; the runtime map has no session for the lane. Never invent one.
    const gone = makeDeps(world, {
      sessions: {},
      deps: { laneLiveness: () => ({ state: 'live', block_code: 'dialog', dialog_id: DIALOG_ID, dialog: DIALOG.excerpt }) },
    });
    const goneError = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, gone.deps));
    assert.equal(goneError.code, 'lane_not_live');
    assert.equal(goneError.state, 'absent');
    assert.deepEqual(gone.writes, []);
  });

  test('no_dialog — a live lane that is not waiting on a dialog', async () => {
    const world = makeWorld();
    const { deps, writes } = makeDeps(world, { sessions: { [LANE_SESSION]: { id: LANE_SESSION, ptyProcess: {} } } });
    const error = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, deps));
    assert.equal(error.code, 'no_dialog');
    assert.equal(error.block_code, null);
    assert.deepEqual(writes, []);
  });

  test('dialog_changed — the screen moved on, and NO write happens', async () => {
    const world = makeWorld();
    const moved = [
      'Do you trust the files in this folder?',
      'Enter to continue · Esc to cancel',
      'Now with a different line, so the id churns',
    ].join('\n');
    const { deps, writes, evaluations } = makeDeps(world, {
      deps: { readDialog: async () => ({ ok: true, text: moved, ...READ_CTX }) },
    });
    const error = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'esc' }, deps));
    assert.equal(error.code, 'dialog_changed');
    assert.equal(error.dialog_id, DIALOG_ID);
    assert.equal(error.current_dialog_id, detectBlockingDialog(moved, READ_CTX).dialog_id);
    assert.notEqual(error.current_dialog_id, DIALOG_ID);
    assert.deepEqual(writes, [], 'a stale dialog id must never reach the PTY');
    assert.deepEqual(evaluations, []);
    assert.equal(keyRows(world.db, world.programId).length, 0);
  });

  test('key_budget_spent — the 6th key on ONE dialog, while the 5th is still allowed', async () => {
    const world = makeWorld();
    for (let i = 0; i < 4; i += 1) {
      const allowed = makeDeps(world);
      const result = await laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'down' }, allowed.deps);
      assert.equal(result.keys_sent, i + 1);
    }
    const fifth = makeDeps(world);
    const spent = await laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, fifth.deps);
    assert.equal(spent.keys_sent, KEY_BUDGET);
    assert.deepEqual(fifth.writes, [{ sessionId: LANE_SESSION, bytes: '\r', source: 'program-em-key' }]);

    const sixth = makeDeps(world);
    const error = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, sixth.deps));
    assert.equal(error.code, 'key_budget_spent');
    assert.equal(error.sent, KEY_BUDGET);
    assert.equal(error.budget, KEY_BUDGET);
    assert.deepEqual(sixth.writes, [], 'the sixth key is not sent');
    assert.equal(keyRows(world.db, world.programId).length, 5);

    // The budget is per DIALOG, not per lane: a NEW dialog on the same lane starts a new five.
    const secondScreen = `${DIALOG_TEXT}\n\nPress enter to confirm`;
    const other = detectBlockingDialog(secondScreen, READ_CTX);
    assert.ok(other && other.dialog_id !== DIALOG_ID, 'the fixture dialog ids differ');
    const fresh = makeDeps(world, { deps: { readDialog: async () => ({ ok: true, text: secondScreen, ...READ_CTX }) } });
    const result = await laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: other.dialog_id, key: 'enter' }, fresh.deps);
    assert.equal(result.keys_sent, 1);
  });

  test('read_unavailable / write_unavailable — this CTM cannot serve the door, and says so', async () => {
    const world = makeWorld();

    const noWriter = makeDeps(world, { deps: { writeLifecyclePty: null } });
    const writerError = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, noWriter.deps));
    assert.equal(writerError.code, 'write_unavailable');

    const noReader = makeDeps(world, { deps: { readDialog: null } });
    const readerError = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, noReader.deps));
    assert.equal(readerError.code, 'read_unavailable');
    assert.deepEqual(noReader.writes, [], 'an unreadable screen is never written to');

    const thrown = makeDeps(world, { deps: { readDialog: async () => { throw new Error('session is gone'); } } });
    const thrownError = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, thrown.deps));
    assert.equal(thrownError.code, 'read_unavailable');
    assert.match(thrownError.message, /session is gone/);

    // The reader ANSWERED but not `ok` (it holds no viewport). The door has exactly one code for "the id I
    // named is not the id I see", and a screen that yields no id is not the id the EM named — so it is
    // `dialog_changed`, the same refusal a moved-on screen gets. Only a reader that THROWS is
    // `read_unavailable`, because that is the case where CTM never got an answer at all.
    const notOk = makeDeps(world, { deps: { readDialog: async () => ({ ok: false, reason: 'no viewport' }) } });
    const notOkError = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, notOk.deps));
    assert.equal(notOkError.code, 'dialog_changed');
    assert.equal(notOkError.current_dialog_id, null);
  });

  test('a PTY preflight refusal is lane_not_live, not a delivered key', async () => {
    const world = makeWorld();
    const { deps } = makeDeps(world, {
      deps: { writeLifecyclePty: () => ({ posted: false, dispatchDisposition: 'preflight-refused' }) },
    });
    const error = await refusalOf(laneKey({ callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter' }, deps));
    assert.equal(error.code, 'lane_not_live');
    assert.equal(error.dispatch_disposition, 'preflight-refused');
    assert.equal(keyRows(world.db, world.programId).length, 0);
  });

  test('dialogIdOfRead is the ONE re-read rule: no read, no dialog', () => {
    assert.equal(dialogIdOfRead(null), null);
    assert.equal(dialogIdOfRead({ ok: false, text: DIALOG_TEXT, ...READ_CTX }), null);
    assert.equal(dialogIdOfRead({ ok: true, text: DIALOG_TEXT, ...READ_CTX }), DIALOG_ID);
    // A quiet, composer-free screen with no footer is not a dialog — the detector owns that rule.
    assert.equal(dialogIdOfRead({ ok: true, text: 'all done', ...READ_CTX }), null);
  });

  test('dialogIdOfRead falls back to the LANE-MENU half for a footer-free menu (Codex hook-trust)', () => {
    // The footer-anchored detector answers null for this screen, yet the raise stamped it a lane menu —
    // so the door must recompute the SAME id or it refuses every key.
    assert.equal(detectBlockingDialog(CODEX_HOOK_REVIEW, READ_CTX), null);
    assert.equal(dialogIdOfRead(codexRead()), CODEX_DIALOG.dialog_id);
    // The provider id is optional: the provider-agnostic detector still names this menu.
    assert.equal(dialogIdOfRead(codexRead(), { providerId: 'codex' }), CODEX_DIALOG.dialog_id);
    // The fallback keeps the raise's own two gates: a ready composer below the menu means it moved on,
    // and the quiet window is the same 30 s — neither may hand back the id.
    assert.equal(dialogIdOfRead({ ok: true, text: CODEX_HOOK_REVIEW, ...READ_CTX, composerVisible: true }), null);
    assert.equal(dialogIdOfRead({ ok: true, text: CODEX_HOOK_REVIEW, ...READ_CTX, quietMs: 1000 }), null);
    // A quiet, composer-free screen that is not a menu stays null (no id is invented for prose).
    assert.equal(dialogIdOfRead({ ok: true, text: 'all done — nothing to answer', ...READ_CTX }), null);
    // The fallback's own failure path: an empty / non-string screen names no menu either way.
    assert.equal(dialogIdOfRead({ ok: true, text: '', ...READ_CTX }), null);
    assert.equal(dialogIdOfRead({ ok: true, text: null, ...READ_CTX }), null);
  });
});

// =============================================================================================
// A FOOTER-FREE lane menu is answerable
// =============================================================================================
//
// The raise classifies a Codex hook-trust menu through the LANE-MENU half, whose id the footer-anchored
// detector cannot reproduce. Before the fix `dialogIdOfRead` returned null for it and the door refused
// every key `dialog_changed`; these cases pin that the EM can now answer it, that a moved-on screen is
// still refused, and that the footer-bearing control keeps its exact pre-fix behaviour.

describe('the Codex hook-trust lane menu reaches the EM through laneKey', () => {
  test('laneKey esc on the Codex hook-trust dialog writes \\x1b, spends one key and receipts it', async () => {
    const world = makeWorld();
    const { deps, writes, evaluations } = makeDeps(world, {
      sessions: { [LANE_SESSION]: codexDialogSession() },
      deps: { readDialog: async () => codexRead() },
    });

    const result = await laneKey({
      callerSessionId: EM, ticket_id: world.ticketId, dialog_id: CODEX_DIALOG.dialog_id, key: 'esc',
    }, deps);

    assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: '\x1b', source: 'program-em-key' }]);
    assert.equal(result.ok, true);
    assert.equal(result.sent, 'esc');
    assert.equal(result.dialog_id, CODEX_DIALOG.dialog_id);
    assert.equal(result.keys_sent, 1);
    assert.equal(result.receipt_appended, true);
    const rows = keyRows(world.db, world.programId);
    assert.equal(rows.length, 1, 'exactly one durable lane.key receipt');
    assert.deepEqual(keyPayload(rows[0]), {
      ticket_id: world.ticketId, dialog_id: CODEX_DIALOG.dialog_id, key: 'esc', actor: 'em', note: '',
    });
    assert.deepEqual(evaluations, [{ sessionId: LANE_SESSION, source: 'program-em-key' }]);
    assert.equal(keysSentForDialog(world.db, world.programId, CODEX_DIALOG.dialog_id), 1);
  });

  test('a Codex menu that moved on after the raise is still refused dialog_changed, no write', async () => {
    const world = makeWorld();
    // The same menu with one option relabelled: the raise id no longer matches the fresh screen.
    const moved = CODEX_HOOK_REVIEW.replace('2. Trust all and continue', '2. Trust all and continue now');
    const movedMenu = describeMenuDialog(moved, { kind: 'choice' });
    assert.notEqual(movedMenu.dialog_id, CODEX_DIALOG.dialog_id, 'the fixture screen really moved on');
    const { deps, writes } = makeDeps(world, {
      sessions: { [LANE_SESSION]: codexDialogSession() },
      deps: { readDialog: async () => ({ ok: true, text: moved, ...READ_CTX }) },
    });

    const error = await refusalOf(laneKey({
      callerSessionId: EM, ticket_id: world.ticketId, dialog_id: CODEX_DIALOG.dialog_id, key: 'esc',
    }, deps));

    assert.equal(error.code, 'dialog_changed');
    assert.equal(error.dialog_id, CODEX_DIALOG.dialog_id);
    assert.notEqual(error.current_dialog_id, CODEX_DIALOG.dialog_id);
    assert.deepEqual(writes, [], 'a moved-on screen must never reach the PTY');
    assert.equal(keyRows(world.db, world.programId).length, 0);
  });

  test('the footer-bearing control is unchanged — detectBlockingDialog still owns it', async () => {
    const world = makeWorld();
    const { deps, writes } = makeDeps(world);
    const result = await laneKey({
      callerSessionId: EM, ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter',
    }, deps);
    assert.equal(result.ok, true);
    assert.equal(result.dialog_id, DIALOG_ID);
    assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: '\r', source: 'program-em-key' }]);
  });
});

// =============================================================================================
// The ledger row the EM reads — reason, excerpt, age, and its rank
// =============================================================================================

describe('`lane_blocked_dialog` carries the excerpt and outranks escalation_due', () => {
  const lane = { ticketId: 'tkt-ledger-fixture', slug: 'lane-dialog', createdAt: '2026-11-18T00:00:00.000Z' };
  const dialogFact = () => dialogFactFor({
    liveness: { state: 'live', block_code: 'dialog', dialog: DIALOG.excerpt, dialog_id: DIALOG_ID },
    activityMs: SINCE_MS,
  });

  test('dialogFactFor reads a live dialog liveness and NOTHING else', () => {
    assert.deepEqual(dialogFact(), { dialog_id: DIALOG_ID, excerpt: DIALOG.excerpt, dialog_kind: null, sinceMs: SINCE_MS });
    // The dialog's KIND rides the fact itself so the ledger never re-guesses it
    // from the excerpt text — `outside_read` is the read-permission menu, everything else is `choice`.
    assert.equal(
      dialogFactFor({ liveness: { state: 'live', block_code: 'dialog', dialog: DIALOG.excerpt, dialog_id: DIALOG_ID, dialog_kind: 'outside_read' }, activityMs: SINCE_MS }).dialog_kind,
      'outside_read',
    );
    // A blocked/quarantined verdict is not a dialog fact; a dialog liveness with no id is unanswerable
    // (the EM's tool fences on the id), so it is no fact either.
    assert.equal(dialogFactFor({ liveness: { state: 'blocked', block_code: 'resume_no_frame' }, activityMs: SINCE_MS }), null);
    assert.equal(dialogFactFor({ liveness: { state: 'parked' }, activityMs: SINCE_MS }), null);
    assert.equal(dialogFactFor({ liveness: { state: 'live', block_code: 'dialog' }, activityMs: SINCE_MS }), null);
    assert.equal(dialogFactFor({}), null);
    assert.equal(dialogFactFor({ liveness: { state: 'live', block_code: 'dialog', dialog_id: DIALOG_ID } }).sinceMs, null);
  });

  test('the row is reason lane_blocked_dialog, with the excerpt and the age in seconds', () => {
    const row = ledgerRowFor(lane, [], { dialog: dialogFact() }, AT_MS);
    assert.equal(row.reason, 'lane_blocked_dialog');
    assert.equal(row.needs_em, true);
    assert.equal(row.since, SINCE_ISO);
    assert.equal(row.dialog_id, DIALOG_ID);
    assert.equal(row.dialog_excerpt, DIALOG.excerpt);
    assert.equal(row.dialog_age_s, 90);
  });

  test('it OUTRANKS escalation_due, and loses to review_stuck', () => {
    const escalated = ledgerRowFor(lane, [], { dialog: dialogFact(), escalation: { reason: 'stalled' } }, AT_MS);
    assert.equal(escalated.reason, 'lane_blocked_dialog');

    const stuck = ledgerRowFor(lane, [], {
      dialog: dialogFact(),
      review_stuck: { at: new Date(AT_MS - (REVIEW_STUCK_MS + 60e3)).toISOString() },
    }, AT_MS);
    assert.equal(stuck.reason, 'review_stuck', 'ranks the dialog below review_stuck');
    assert.equal(stuck.dialog_id, undefined, 'a non-dialog row carries none of the dialog fields');

    assert.deepEqual([...LEDGER_REASONS].indexOf('lane_usage_limit'), [...LEDGER_REASONS].indexOf('review_stuck') + 1);
    assert.deepEqual([...LEDGER_REASONS].indexOf('lane_blocked_dialog'), [...LEDGER_REASONS].indexOf('lane_usage_limit') + 1);
    // A later change inserted
    // `lane_denied` immediately after `lane_blocked_dialog`, so the dialog now sits TWO above
    // `escalation_due`; the ranking the original assertion pinned is unchanged.
    assert.equal([...LEDGER_REASONS].indexOf('lane_blocked_dialog') + 1, [...LEDGER_REASONS].indexOf('lane_denied'));
    assert.equal([...LEDGER_REASONS].indexOf('lane_denied') + 1, [...LEDGER_REASONS].indexOf('escalation_due'));
  });

  test('a screen longer than the ceiling is clipped on the row, and the line carries only its first line', () => {
    const long = `${DIALOG.excerpt}\n${'x'.repeat(DIALOG_EXCERPT_MAX * 2)}`;
    const row = ledgerRowFor(lane, [], { dialog: { dialog_id: DIALOG_ID, excerpt: long, sinceMs: SINCE_MS } }, AT_MS);
    assert.equal(row.dialog_excerpt.length, DIALOG_EXCERPT_MAX);
    assert.ok(row.dialog_excerpt.endsWith('…'));
    assert.equal(row.dialog_age_s, 90);
  });

  test('the push line names the ONE tool, the excerpt\'s first line and the age', () => {
    const row = ledgerRowFor(lane, [], { dialog: dialogFact() }, AT_MS);
    const line = eventLine({ kind: 'program.ledger', payload: { lanes: [row], needs_em_count: 1 } });
    assert.equal(
      line,
      'program ledger: 1 lane(s) need you — lane lane-dialog is blocked on a dialog (1m): "We are changing how auto mode works."'
      + ' — answer with memda_program_lane_key {ticket_id, dialog_id, key} or ask the owner',
    );
    // A lane with no dialog keeps the short part — the two shapes coexist on one line.
    const mixed = eventLine({
      kind: 'program.ledger',
      payload: {
        lanes: [row, { ticket_id: 'tkt-other', slug: 'lane-other', reason: 'escalation_due', needs_em: true }],
        needs_em_count: 2,
      },
    });
    assert.match(mixed, /lane lane-dialog is blocked on a dialog \(1m\)/);
    assert.match(mixed, /lane-other — escalation_due$/);
  });

  test('the key door\'s own receipt renders as a sentence, not as raw JSON', () => {
    const line = eventLine({
      kind: 'lane.key',
      payload: { ticket_id: 'tkt-ledger-fixture', dialog_id: DIALOG_ID, key: 'enter', actor: 'em', note: 'trusted the folder' },
    });
    assert.equal(line, `lane tkt-ledger-fixture: EM sent key enter on dialog ${DIALOG_ID} — "trusted the folder"`);
    assert.ok(!line.includes('{'), 'a program line never leaks the payload JSON');
  });
});

// =============================================================================================
// Every registration point — the CTM route + its auth rule, and the memda tool
// =============================================================================================

describe('the route, its auth rule and the memda tool', () => {
  test('the exact route is registered beside the lane-approval row it is modelled on', () => {
    const paths = programsApi.OPS_ROUTES.map((route) => `${route.method} ${route.path || ''}`);
    assert.ok(paths.includes('POST /api/programs/mine/lane-key'), `OPS_ROUTES: ${paths.join(', ')}`);
    const row = programsApi.OPS_ROUTES.find((route) => route.path === '/api/programs/mine/lane-key');
    assert.equal(row.method, 'POST');
    assert.equal(typeof row.handler, 'function');
    assert.equal(row.regex, undefined, 'an EXACT row: `mine` must never be read as a program id');
    assert.equal(typeof programsApi.handlePostLaneKey, 'function', 'the handler is exported for the route row');
  });

  test('the auth rule is the lane-approval row, verbatim', () => {
    const key = getHttpAuthRule('POST', '/api/programs/mine/lane-key');
    const approval = getHttpAuthRule('POST', '/api/programs/mine/lane-approval');
    assert.ok(key, 'POST /api/programs/mine/lane-key must have an auth rule');
    // Same class as the lane-approval row in every field but its own path — the route table's rule.
    const { path: keyPath, ...keyRest } = key;
    const { path: approvalPath, ...approvalRest } = approval;
    assert.equal(keyPath, '/api/programs/mine/lane-key');
    assert.equal(approvalPath, '/api/programs/mine/lane-approval');
    assert.deepEqual(keyRest, approvalRest);
    assert.equal(key.scope, 'respond');
    assert.equal(key.mutation, true);
    assert.equal(key.stepUp, 'remote');
  });

  test('POST /api/programs/mine/lane-key answers 200 and maps each refusal to its status', async () => {
    const world = makeWorld();
    const dbModule = {
      db: world.db,
      dbFor: () => world.db,
      getDomainDb: () => world.db,
      programStoreMutate: (op, args) => world.store.mutate(op, args),
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    };
    const sessions = { [LANE_SESSION]: dialogSession() };
    programsApi.configure({ dbModule, getSession: (id) => sessions[String(id)] || null });
    // The three server-scope readers the door needs. Production wires them through
    // lib/api/programs/parts/03-register.js#configure's deps table (see the report: that file is
    // outside the owned paths); the seam is `S._deps`, read by lib/api/programs/init/01.js.
    const writes = [];
    Object.assign(programsState._deps, {
      readDialog: async () => ({ ok: true, text: DIALOG_TEXT, ...READ_CTX }),
      writeLifecyclePty: (session, bytes, source) => { writes.push({ bytes, source }); return { posted: true, inputSeq: 1, dispatchDisposition: 'sent' }; },
      scheduleWaitEvaluation: () => {},
    });

    const post = async (body, { bearer = 'the-token' } = {}) => {
      const req = Readable.from([Buffer.from(JSON.stringify(body))]);
      req.method = 'POST';
      req.headers = { 'content-type': 'application/json' };
      if (bearer) req.headers.authorization = `Bearer ${bearer}`;
      const res = {
        status: 0, body: '',
        writeHead(status) { this.status = status; },
        end(chunk) { this.body = String(chunk || ''); },
      };
      const previous = process.env.CTM_TOKEN;
      process.env.CTM_TOKEN = 'the-token';
      try {
        await programsApi.handlePostLaneKey(req, res);
      } finally {
        if (previous === undefined) delete process.env.CTM_TOKEN;
        else process.env.CTM_TOKEN = previous;
      }
      return { status: res.status, json: res.body ? JSON.parse(res.body) : null };
    };

    const ok = await post({ ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter', ctm_session_id: EM });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.ok, true);
    assert.equal(ok.json.sent, 'enter');
    assert.equal(ok.json.dialog_id, DIALOG_ID);
    assert.equal(ok.json.keys_sent, 1);
    assert.deepEqual(writes, [{ bytes: '\r', source: 'program-em-key' }]);

    assert.equal((await post({ ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'nope', ctm_session_id: EM })).status, 400);
    assert.equal((await post({ ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter', ctm_session_id: OTHER_EM })).status, 403);
    assert.equal((await post({ ticket_id: 'tkt-no-such-lane', dialog_id: DIALOG_ID, key: 'enter', ctm_session_id: EM })).status, 404);
    assert.equal((await post({ ticket_id: world.ticketId, dialog_id: 'deadbeefdeadbeef', key: 'enter', ctm_session_id: EM })).status, 409);
    const unauthorized = await post({ ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter', ctm_session_id: EM }, { bearer: 'wrong-token' });
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.json.error, 'caller_unauthenticated');
  });

  // The PRODUCTION seam. Production threads the four server-scope functions through
  // lib/api/programs.js#configure (server/init/14.js) into the S._deps table
  // (lib/api/programs/parts/03-register.js), and lib/api/programs/init/01.js#laneKeyDeps reads them
  // back off that table. The test above reaches the table directly; THIS one configures the module the
  // production way and proves all four resolve and are actually reached — a 200 through the handler can
  // only happen when every one of them is a live function (and the call recorders pin what was reached).
  test('configure() threads the four server-scope readers into laneKeyDeps (no live server)', async () => {
    const world = makeWorld();
    const dbModule = {
      db: world.db,
      dbFor: () => world.db,
      getDomainDb: () => world.db,
      programStoreMutate: (op, args) => world.store.mutate(op, args),
      getSetting: (_key, def) => def,
      setSetting: () => {},
      flushWal: () => {},
    };
    const sessions = { [LANE_SESSION]: dialogSession() };
    const reads = [];
    const writes = [];
    const evaluations = [];
    const getSession = (id) => sessions[String(id)] || null;
    const readDialog = async (sessionId) => { reads.push(String(sessionId)); return { ok: true, text: DIALOG_TEXT, ...READ_CTX }; };
    const writeLifecyclePty = (session, bytes, source) => {
      writes.push({ sessionId: session && session.id, bytes, source });
      return { posted: true, inputSeq: 1, dispatchDisposition: 'sent' };
    };
    const scheduleWaitEvaluation = (session, reason) => { evaluations.push({ sessionId: session && session.id, reason }); };

    programsApi.configure({ dbModule, getSession, readDialog, writeLifecyclePty, scheduleWaitEvaluation });

    // The deps table (parts/03-register.js) carries all four production functions...
    assert.equal(programsState._deps.getSession, getSession, 'getSession');
    assert.equal(programsState._deps.readDialog, readDialog, 'readDialog');
    assert.equal(programsState._deps.writeLifecyclePty, writeLifecyclePty, 'writeLifecyclePty');
    assert.equal(programsState._deps.scheduleWaitEvaluation, scheduleWaitEvaluation, 'scheduleWaitEvaluation');

    // ...and laneKeyDeps() resolves and REACHES every one of them end to end.
    const req = Readable.from([Buffer.from(JSON.stringify({
      ticket_id: world.ticketId, dialog_id: DIALOG_ID, key: 'enter', ctm_session_id: EM,
    }))]);
    req.method = 'POST';
    req.headers = { 'content-type': 'application/json', authorization: 'Bearer the-token' };
    const res = {
      status: 0, body: '',
      writeHead(status) { this.status = status; },
      end(chunk) { this.body = String(chunk || ''); },
    };
    const previous = process.env.CTM_TOKEN;
    process.env.CTM_TOKEN = 'the-token';
    try {
      await programsApi.handlePostLaneKey(req, res);
    } finally {
      if (previous === undefined) delete process.env.CTM_TOKEN;
      else process.env.CTM_TOKEN = previous;
    }
    assert.equal(res.status, 200, `expected 200, got ${res.status}: ${res.body}`);
    assert.equal(JSON.parse(res.body).ok, true);
    assert.deepEqual(reads, [LANE_SESSION], 'readDialog came from configure()');
    assert.deepEqual(writes, [{ sessionId: LANE_SESSION, bytes: '\r', source: 'program-em-key' }], 'writeLifecyclePty came from configure()');
    assert.deepEqual(evaluations, [{ sessionId: LANE_SESSION, reason: 'program-em-key' }], 'scheduleWaitEvaluation came from configure()');
  });
});
