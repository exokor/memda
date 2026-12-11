'use strict';

// @test-inputs: ../lib/migrations/v86-lane-final-reviews.js ../lib/migrations/v90-lane-review-ledger.js ../lib/lane-review/store.js ../lib/storage/lane-review-store.js ../lib/lane-review/constants.js ../lib/schema-indexes.js ../lib/db-domain-tables.js ../lib/db-schema-source-files.js

// The final-review STORE —
// the ensure-only migration `v86-lane-final-reviews.js`, its READ half (lib/lane-review/store.js) and its
// OWNER WRITER (lib/storage/lane-review-store.js, the module the DB-owner worker runs).
//
// Tier: unit. One in-memory better-sqlite3 handle per test; no port, no process, no clock, no
// process.env write. The writer is the production one (`createLaneReviewStore({getCoreDb})`), so these
// tests prove the serving side never writes the two tables itself.
//
// Running `ensureLaneFinalReviewsSchema` twice leaves identical `sqlite_master`.
// A second `state='requested'` row for one ticket throws the partial-unique-index error.
// `SettleFinalReviewRow` on an already-settled row returns 0 and does not overwrite.
// `FindingsLedger` returns each finding id once, with its NEWEST status and the round first seen.
// `Lane_review_findings.text` is capped at FINDINGS_TEXT_MAX (300) characters.

const assert = require('node:assert/strict');
const test = require('node:test');
const Database = require('better-sqlite3');

const { ensureLaneFinalReviewsSchema, LANE_FINAL_REVIEWS_DDL } = require('../lib/migrations/v86-lane-final-reviews');
const { ensureLaneReviewDoubtChecksSchema } = require('../lib/migrations/v90-lane-review-ledger');
const store = require('../lib/lane-review/store');
const { createLaneReviewStore, FINDINGS_TEXT_MAX } = require('../lib/storage/lane-review-store');
const { FINDINGS_TEXT_MAX: CONSTANTS_MAX } = require('../lib/lane-review/constants');

const OPEN_DBS = [];
test.after(() => {
  for (const db of OPEN_DBS) db.close();
});

function memoryDb() {
  const db = new Database(':memory:');
  OPEN_DBS.push(db);
  return db;
}

/** The whole of `sqlite_master`, in a stable order — the comparison basis. */
function schemaOf(db) {
  return db.prepare(
    "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name, sql",
  ).all();
}

function ownerStore(db) {
  return createLaneReviewStore({ getCoreDb: () => db });
}

const AT = '2026-11-27T00:00:00.000Z';

/** A complete `insertFinalReview` arg set; `overrides` flatten onto it. */
function finalReviewArgs(overrides = {}) {
  return {
    id: 'fr_1',
    ticketId: 'lane_1',
    round: 1,
    head: 'head1',
    mergeBase: 'base1',
    patchId: 'patch1',
    leadModel: 'claude-opus-4-5',
    workerCtmSessionId: 'sess-w',
    workerGeneration: 1,
    reviewerMode: 'fresh',
    reviewerReason: 'flag_default',
    reviewerModel: 'claude-opus-4-5',
    reviewerRoute: 'opencode',
    state: 'requested',
    verdict: null,
    confidence: null,
    findingsCount: null,
    invalidReason: null,
    escalatedTrigger: null,
    requestedAt: AT,
    settledAt: null,
    ...overrides,
  };
}

// ===================================================================================================
// Ensure-only, idempotent
// ===================================================================================================

test('running the migration twice leaves identical sqlite_master', () => {
  const db = memoryDb();
  ensureLaneFinalReviewsSchema({ getDb: () => db });
  const first = schemaOf(db);
  ensureLaneFinalReviewsSchema({ getDb: () => db });
  const second = schemaOf(db);
  assert.deepEqual(second, first, 'a second ensure must be a no-op (IF NOT EXISTS)');

  // The four objects really are there, and the DDL really is the module's own export.
  const names = first.map((row) => row.name).sort();
  assert.ok(names.includes('lane_final_reviews'));
  assert.ok(names.includes('lane_review_findings'));
  assert.ok(names.includes('lane_final_reviews_ticket'));
  assert.ok(names.includes('lane_final_reviews_open'));
  // The module's own DDL is the four statements (one `exec` string).
  for (const fragment of [
    'CREATE TABLE IF NOT EXISTS lane_final_reviews',
    'CREATE INDEX IF NOT EXISTS lane_final_reviews_ticket',
    'CREATE UNIQUE INDEX IF NOT EXISTS lane_final_reviews_open',
    'CREATE TABLE IF NOT EXISTS lane_review_findings',
  ]) {
    assert.ok(LANE_FINAL_REVIEWS_DDL.includes(fragment), `DDL carries ${fragment}`);
  }
  // The partial unique index is partial: only a `requested` row is claimed.
  const open = first.find((row) => row.name === 'lane_final_reviews_open');
  assert.match(open.sql, /WHERE\s+state\s*=\s*'requested'/i);
});

// ===================================================================================================
// One in-flight review per ticket
// ===================================================================================================

test('a second requested row for the same ticket throws the unique-index error', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  const row = writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_1', ticketId: 'lane_dup' }));
  assert.equal(row.id, 'fr_1');
  assert.equal(row.state, 'requested');

  assert.throws(
    () => writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_2', ticketId: 'lane_dup', round: 2 })),
    /UNIQUE|constraint/i,
  );

  // A settled row does not hold the partial index, so a NEW requested row for the same ticket is allowed.
  assert.equal(writer.mutate('settleFinalReviewRow', {
    id: 'fr_1', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT,
  }), 1);
  const reopened = writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_2', ticketId: 'lane_dup', round: 2 }));
  assert.equal(reopened.state, 'requested');
  // A different ticket is unaffected.
  const other = writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_3', ticketId: 'lane_other' }));
  assert.equal(other.ticketId, 'lane_other');
});

// ===================================================================================================
// Settle exactly once
// ===================================================================================================

test('settling an already-settled row returns 0 changes and does not overwrite', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_1', ticketId: 'lane_1' }));

  const first = writer.mutate('settleFinalReviewRow', {
    id: 'fr_1', state: 'done', verdict: 'approve', confidence: 88, findingsCount: 1, settledAt: AT,
  });
  assert.equal(first, 1, 'the requested row is settled');
  assert.equal(writer.mutate('settleFinalReviewRow', {
    id: 'fr_2', state: 'done', verdict: 'approve', confidence: 1, settledAt: AT,
  }), 0, 'an unknown id changes nothing');

  // A second settle on the now-settled row is a no-op that reports 0 AND leaves the row untouched.
  const second = writer.mutate('settleFinalReviewRow', {
    id: 'fr_1', state: 'invalid', verdict: 'request_changes', confidence: 5, invalidReason: 'late', settledAt: '2026-11-28T00:00:00.000Z',
  });
  assert.equal(second, 0, 'a settled row is never settled twice');
  const row = store.readFinalReview(db, 'fr_1');
  assert.equal(row.state, 'done');
  assert.equal(row.verdict, 'approve');
  assert.equal(row.confidence, 88);
  assert.equal(row.invalidReason, null);
  assert.equal(row.settledAt, AT);
});

// ===================================================================================================
// Attach the launched reviewer's session id, and the settle COALESCE that beats a race
// ===================================================================================================

test('attachFinalReviewWorker binds the launched worker to a requested row (id + generation)', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_a', ticketId: 'lane_att', workerCtmSessionId: null, workerGeneration: null }));

  assert.equal(writer.mutate('attachFinalReviewWorker', { id: 'fr_a', workerCtmSessionId: 'sess-launched', workerGeneration: 3 }), 1);
  const row = store.readFinalReview(db, 'fr_a');
  assert.equal(row.workerCtmSessionId, 'sess-launched');
  assert.equal(row.workerGeneration, 3);
  assert.equal(row.state, 'requested', 'the attach does not settle the row');

  // Settled rows are untouched: the attach only ever binds a `requested` row.
  writer.mutate('settleFinalReviewRow', { id: 'fr_a', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT });
  assert.equal(writer.mutate('attachFinalReviewWorker', { id: 'fr_a', workerCtmSessionId: 'sess-late', workerGeneration: 9 }), 0);
  assert.equal(store.readFinalReview(db, 'fr_a').workerCtmSessionId, 'sess-launched', 'a settled row is never re-bound');
  // An unknown id changes nothing.
  assert.equal(writer.mutate('attachFinalReviewWorker', { id: 'fr_missing', workerCtmSessionId: 'x', workerGeneration: 1 }), 0);
});

test('settleFinalReviewRow COALESCEs the worker id — a pre-attach settle still lands it, and null never erases one', () => {
  const db = memoryDb();
  const writer = ownerStore(db);

  // (a) The worker finished before the door's attach: the settle carries the id, so the row lands it.
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_race', ticketId: 'lane_race', workerCtmSessionId: null, workerGeneration: null }));
  assert.equal(writer.mutate('settleFinalReviewRow', {
    id: 'fr_race', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT,
    workerCtmSessionId: 'sess-early',
  }), 1);
  assert.equal(store.readFinalReview(db, 'fr_race').workerCtmSessionId, 'sess-early');

  // (b) A row already bound by the attach keeps its id; a null in the settle never erases it.
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_keep', ticketId: 'lane_keep', workerCtmSessionId: null, workerGeneration: null }));
  writer.mutate('attachFinalReviewWorker', { id: 'fr_keep', workerCtmSessionId: 'sess-bound', workerGeneration: 1 });
  writer.mutate('settleFinalReviewRow', {
    id: 'fr_keep', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT,
    workerCtmSessionId: null,
  });
  assert.equal(store.readFinalReview(db, 'fr_keep').workerCtmSessionId, 'sess-bound');
});

test('readDoneFinalReviewForHead returns ONLY a `done` row — an invalid row is not a reusable review', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_inv', ticketId: 'lane_done', head: 'headZ', round: 1 }));
  writer.mutate('settleFinalReviewRow', {
    id: 'fr_inv', state: 'invalid', verdict: null, confidence: null, findingsCount: null,
    invalidReason: 'worker_failed', settledAt: AT,
  });
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_done', head: 'headZ' }), null, 'an invalid row is not reused');

  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_ok', ticketId: 'lane_done', head: 'headZ', round: 2 }));
  writer.mutate('settleFinalReviewRow', { id: 'fr_ok', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT });
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_done', head: 'headZ' }).id, 'fr_ok');
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_done', head: 'other' }), null);
});

// ===================================================================================================
// The findings ledger
// ===================================================================================================

test('findingsLedger returns each id once, with its newest status and its first-seen round', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  // Two findings, one blocking: f1 persists (new text), f2 fixed, a new f3.
  writer.mutate('insertFinalReview', finalReviewArgs({
    id: 'fr_r1', ticketId: 'lane_led', round: 1, requestedAt: '2026-11-27T00:00:00.000Z',
  }));
  writer.mutate('insertFindings', {
    reviewId: 'fr_r1',
    findings: [
      { findingId: 'f1', status: 'new', severity: 'blocking', file: 'a.js', line: 10, text: 'first pass' },
      { findingId: 'f2', status: 'new', severity: 'nit', file: 'b.js', line: 2, text: 'nit one' },
    ],
  });
  writer.mutate('settleFinalReviewRow', { id: 'fr_r1', state: 'done', verdict: 'request_changes', confidence: 50, findingsCount: 2, settledAt: '2026-11-27T01:00:00.000Z' });
  writer.mutate('insertFinalReview', finalReviewArgs({
    id: 'fr_r2', ticketId: 'lane_led', round: 2, requestedAt: '2026-11-27T02:00:00.000Z',
  }));
  writer.mutate('insertFindings', {
    reviewId: 'fr_r2',
    findings: [
      { findingId: 'f1', status: 'persisting', severity: 'blocking', file: 'a.js', line: 12, text: 'still there' },
      { findingId: 'f2', status: 'fixed', severity: 'nit', file: 'b.js', line: 2, text: 'addressed' },
      { findingId: 'f3', status: 'introduced_by_fix', severity: 'blocking', file: 'c.js', line: 7, text: 'regression' },
    ],
  });

  const ledger = store.findingsLedger(db, 'lane_led');
  assert.deepEqual(ledger.map((entry) => entry.findingId), ['f1', 'f2', 'f3'], 'each finding id exactly once, stable order');
  const byId = new Map(ledger.map((entry) => [entry.findingId, entry]));

  assert.equal(byId.get('f1').status, 'persisting', 'the NEWEST status wins');
  assert.equal(byId.get('f1').line, 12);
  assert.equal(byId.get('f1').roundFirstSeen, 1, 'first-seen round comes from the earliest review');
  assert.equal(byId.get('f2').status, 'fixed');
  assert.equal(byId.get('f2').roundFirstSeen, 1);
  assert.equal(byId.get('f3').status, 'introduced_by_fix');
  assert.equal(byId.get('f3').roundFirstSeen, 2);

  // An unrelated ticket's findings never appear.
  assert.deepEqual(store.findingsLedger(db, 'lane_absent'), []);
});

// ===================================================================================================
// The text cap and the read facade
// ===================================================================================================

test('finding text is capped at FINDINGS_TEXT_MAX (300) characters', () => {
  assert.equal(FINDINGS_TEXT_MAX, 300);
  assert.equal(CONSTANTS_MAX, FINDINGS_TEXT_MAX, 'the store re-exports the one constant');

  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_cap', ticketId: 'lane_cap' }));
  const long = 'x'.repeat(FINDINGS_TEXT_MAX + 250);
  writer.mutate('insertFindings', {
    reviewId: 'fr_cap',
    findings: [{ findingId: 'f1', status: 'new', severity: 'nit', file: null, line: null, text: long }],
  });
  const rows = store.listFindings(db, 'fr_cap');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].text.length, FINDINGS_TEXT_MAX);
  assert.equal(rows[0].file, null);
  assert.equal(rows[0].line, null);
});

test('the read facade lists one ticket\'s reviews newest first and finds the open one', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_old', ticketId: 'lane_x', round: 1, requestedAt: '2026-11-27T00:00:00.000Z' }));
  writer.mutate('settleFinalReviewRow', { id: 'fr_old', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: '2026-11-27T01:00:00.000Z' });
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_new', ticketId: 'lane_x', round: 2, requestedAt: '2026-11-27T02:00:00.000Z' }));

  assert.deepEqual(store.listFinalReviews(db, 'lane_x').map((row) => row.id), ['fr_new', 'fr_old']);
  assert.equal(store.readRequestedFinalReview(db, 'lane_x').id, 'fr_new');
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_x', head: 'head1' }).id, 'fr_old');
  assert.equal(store.readFinalReview(db, 'nope'), null);
});

// A handle WITHOUT the tables reads as empty rather than throwing (the tables are ensure-only).
test('a bare handle without the tables reads as empty, never throws', () => {
  const db = memoryDb();
  assert.equal(store.readFinalReview(db, 'fr_1'), null);
  assert.deepEqual(store.listFinalReviews(db, 'lane_1'), []);
  assert.deepEqual(store.findingsLedger(db, 'lane_1'), []);
});

// ===================================================================================================
// The escalation's OWN write — a once-only trigger on an already-settled row
// ===================================================================================================

test('markFinalReviewEscalated records the trigger ONCE on a settled row and is listed in the ops', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_esc', ticketId: 'lane_esc' }));
  writer.mutate('settleFinalReviewRow', {
    id: 'fr_esc', state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1, settledAt: AT,
  });

  // The op IS part of the closed write vocabulary.
  const { LANE_REVIEW_OPS } = require('../lib/storage/lane-review-store');
  assert.ok(LANE_REVIEW_OPS.includes('markFinalReviewEscalated'));

  assert.equal(writer.mutate('markFinalReviewEscalated', { id: 'fr_esc', trigger: 'T4' }), 1);
  assert.equal(store.readFinalReview(db, 'fr_esc').escalatedTrigger, 'T4');
  // The row was already settled; the op never changes the verdict/state.
  assert.equal(store.readFinalReview(db, 'fr_esc').state, 'done');
  assert.equal(store.readFinalReview(db, 'fr_esc').verdict, 'request_changes');

  // A SECOND call changes 0 rows — the FIRST trigger wins, exactly like the settle's own once-only lock.
  assert.equal(writer.mutate('markFinalReviewEscalated', { id: 'fr_esc', trigger: 'T6' }), 0);
  assert.equal(store.readFinalReview(db, 'fr_esc').escalatedTrigger, 'T4');

  // Unknown ids and missing args are refused without touching a row.
  assert.equal(writer.mutate('markFinalReviewEscalated', { id: 'fr_missing', trigger: 'T4' }), 0);
  assert.throws(() => writer.mutate('markFinalReviewEscalated', { id: 'fr_esc' }), /trigger is required/);
});

// ===================================================================================================
// The reviewer
// SLOT — the v88 migration, the widened `lane_final_reviews_open` index and the store's `reviewerSlot`.
// ===================================================================================================

const { ensureLaneFinalReviewSlotSchema } = require('../lib/migrations/v88-lane-final-review-slot');
const { ensureLaneFinalReviewsSchema: ensureV86 } = require('../lib/migrations/v86-lane-final-reviews');

test('migration: applied twice is a no-op; the reviewer_slot column and the pair index appear', () => {
  const db = memoryDb();
  ensureLaneFinalReviewSlotSchema({ getDb: () => db });
  const first = schemaOf(db);
  ensureLaneFinalReviewSlotSchema({ getDb: () => db });
  assert.deepEqual(schemaOf(db), first, 'a second ensure is a byte-for-byte no-op');

  const columns = db.pragma("table_info('lane_final_reviews')").map((row) => row.name);
  assert.ok(columns.includes('reviewer_slot'), 'the reviewer_slot column exists');
  // The partial unique index is now keyed on (ticket_id, reviewer_slot).
  const open = first.find((row) => row.name === 'lane_final_reviews_open');
  assert.match(open.sql, /lane_final_reviews\(ticket_id, reviewer_slot\)/);
  assert.match(open.sql, /WHERE\s+state\s*=\s*'requested'/i);
});

test('migration: a database at the previous (v86) version upgrades in place', () => {
  const db = memoryDb();
  ensureV86({ getDb: () => db });
  assert.equal(db.pragma("table_info('lane_final_reviews')").some((row) => row.name === 'reviewer_slot'), false, 'v86 has no slot column');
  ensureLaneFinalReviewSlotSchema({ getDb: () => db });
  assert.equal(db.pragma("table_info('lane_final_reviews')").some((row) => row.name === 'reviewer_slot'), true);
  // A pre-existing row (created before the upgrade) is slot 1 by the column default.
  db.prepare(
    `INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, patch_id, lead_model,
       worker_ctm_session_id, worker_generation, reviewer_mode, reviewer_reason, reviewer_model,
       reviewer_route, state, verdict, confidence, findings_count, invalid_reason, escalated_trigger,
       requested_at, settled_at)
     VALUES ('fr_pre','lane_pre',1,'h','m','p','lm','w',1,'fresh','no_prior','rm','rt','requested',NULL,NULL,NULL,NULL,NULL,?,NULL)`,
  ).run(AT);
  assert.equal(store.readFinalReview(db, 'fr_pre').reviewerSlot, 1, 'an upgraded row reads as slot 1');
});

test('two open rows (slot 1, slot 2) for one ticket are allowed; two open slot-1 rows are refused', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_pair1', ticketId: 'lane_pair', reviewerSlot: 1 }));
  const slotTwo = writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_pair2', ticketId: 'lane_pair', reviewerSlot: 2 }));
  assert.equal(slotTwo.reviewerSlot, 2, 'the slot rides the read-back row');
  assert.throws(
    () => writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_pair3', ticketId: 'lane_pair', reviewerSlot: 1, round: 2 })),
    /UNIQUE|constraint/i,
    'a SECOND open slot-1 row is refused',
  );
});

test('the readers carry and filter by reviewerSlot (default 1)', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_d1', ticketId: 'lane_slot', reviewerSlot: 1, head: 'hA' }));
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_d2', ticketId: 'lane_slot', reviewerSlot: 2, head: 'hA' }));
  // readRequestedFinalReview defaults to slot 1 and selects by slot.
  assert.equal(store.readRequestedFinalReview(db, 'lane_slot').id, 'fr_d1');
  assert.equal(store.readRequestedFinalReview(db, 'lane_slot', 2).id, 'fr_d2');
  // A row without an explicit slot is slot 1.
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_d3', ticketId: 'lane_default', head: 'hB' }));
  assert.equal(store.readFinalReview(db, 'fr_d3').reviewerSlot, 1);
  // readDoneFinalReviewForHead filters by slot.
  writer.mutate('settleFinalReviewRow', { id: 'fr_d1', state: 'done', verdict: 'approve', confidence: 90, findingsCount: 0, settledAt: AT });
  writer.mutate('settleFinalReviewRow', { id: 'fr_d2', state: 'done', verdict: 'request_changes', confidence: 40, findingsCount: 1, settledAt: AT });
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_slot', head: 'hA', slot: 1 }).id, 'fr_d1');
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_slot', head: 'hA', slot: 2 }).id, 'fr_d2');
  assert.equal(store.readDoneFinalReviewForHead(db, { ticketId: 'lane_slot', head: 'hA' }).id, 'fr_d1', 'defaults to slot 1');
});

test('findingsLedger scopes to one reviewer slot when asked', () => {
  const db = memoryDb();
  const writer = ownerStore(db);
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_l1', ticketId: 'lane_led2', reviewerSlot: 1, round: 1 }));
  writer.mutate('insertFindings', { reviewId: 'fr_l1', findings: [{ findingId: 'F1-1', status: 'new', severity: 'blocking', file: 'a.js', line: 1, text: 'slot one' }] });
  writer.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_l2', ticketId: 'lane_led2', reviewerSlot: 2, round: 1 }));
  writer.mutate('insertFindings', { reviewId: 'fr_l2', findings: [{ findingId: 'F1-1', status: 'new', severity: 'blocking', file: 'a.js', line: 1, text: 'slot two' }] });

  assert.deepEqual(store.findingsLedger(db, 'lane_led2', { slot: 1 }).map((entry) => entry.text), ['slot one']);
  assert.deepEqual(store.findingsLedger(db, 'lane_led2', { slot: 2 }).map((entry) => entry.text), ['slot two']);
  assert.equal(store.findingsLedger(db, 'lane_led2').length, 1, 'unscoped: one id, newest wins (both slots share finding id F1-1)');
});

test('a pre-migration handle (no reviewer_slot column) reads rows as slot 1', () => {
  const db = memoryDb();
  ensureV86({ getDb: () => db }); // v86 only: no reviewer_slot column
  db.prepare(
    `INSERT INTO lane_final_reviews (id, ticket_id, round, head, merge_base, patch_id, lead_model,
       worker_ctm_session_id, worker_generation, reviewer_mode, reviewer_reason, reviewer_model,
       reviewer_route, state, verdict, confidence, findings_count, invalid_reason, escalated_trigger,
       requested_at, settled_at)
     VALUES ('fr_old','lane_old',1,'h','m','p','lm','w',1,'fresh','no_prior','rm','rt','requested',NULL,NULL,NULL,NULL,NULL,?,NULL)`,
  ).run(AT);
  assert.equal(store.readFinalReview(db, 'fr_old').reviewerSlot, 1);
  assert.equal(store.readRequestedFinalReview(db, 'lane_old').id, 'fr_old');
  assert.equal(store.readRequestedFinalReview(db, 'lane_old', 2), null, 'slot 2 has no row on a pre-migration handle');
  assert.deepEqual(store.findingsLedger(db, 'lane_old', { slot: 2 }), [], 'no slot-2 findings pre-migration');
});

// ===================================================================================================
// The DOUBT-CHECK LEDGER
// ===================================================================================================

test('the v90 ensure creates lane_review_doubt_checks on a BARE handle, and insertDoubtChecks writes one row per doubts[] entry', () => {
  const db = memoryDb();
  // Nothing else has run: this proves the ensure itself creates the ledger (and v86's referenced
  // `lane_final_reviews`, its FK target) rather than depending on a prior migration step.
  ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  const names = schemaOf(db).map((row) => row.name);
  assert.ok(names.includes('lane_review_doubt_checks'), 'v90 ensure created the ledger table');
  assert.ok(names.includes('lane_final_reviews'), 'v90 ensure created the referenced table too');

  const owner = ownerStore(db);
  owner.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_d1', ticketId: 'lane_d1' }));
  const written = owner.mutate('insertDoubtChecks', {
    reviewId: 'fr_d1',
    checks: [
      { doubtId: 'W1.D1', checkResult: 'handled_ok', evidence: 'lib/a.js:1' },
      { doubtId: 'W1.D2', checkResult: 'real_gap', evidence: 'lib/a.js:9' },
      { doubtId: 'W1.D3', checkResult: 'not_a_gap', evidence: 'lib/a.js:20' },
    ],
  });
  assert.equal(written, 3, 'the op reports the rows it wrote');
  assert.deepEqual(
    db.prepare('SELECT doubt_id, check_result, evidence FROM lane_review_doubt_checks WHERE review_id = ? ORDER BY doubt_id').all('fr_d1'),
    [
      { doubt_id: 'W1.D1', check_result: 'handled_ok', evidence: 'lib/a.js:1' },
      { doubt_id: 'W1.D2', check_result: 'real_gap', evidence: 'lib/a.js:9' },
      { doubt_id: 'W1.D3', check_result: 'not_a_gap', evidence: 'lib/a.js:20' },
    ],
  );
  // An empty `checks` list is a no-op, not an error — a verdict may row no doubts at all.
  assert.equal(owner.mutate('insertDoubtChecks', { reviewId: 'fr_d1', checks: [] }), 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lane_review_doubt_checks').get().n, 3);
});

test('the check_result CHECK is enforced, and a replayed insert REPLACES on the (review_id, doubt_id) PK', () => {
  const db = memoryDb();
  const owner = ownerStore(db); // the store's own handle() runs every ensure, v90 included
  owner.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_d2', ticketId: 'lane_d2' }));

  // The vocabulary is CLOSED to constants.js#DOUBT_CHECKS: the table itself refuses anything else.
  assert.throws(
    () => owner.mutate('insertDoubtChecks', {
      reviewId: 'fr_d2',
      checks: [{ doubtId: 'W1.D1', checkResult: 'maybe', evidence: 'lib/a.js:1' }],
    }),
    /CHECK constraint failed/,
  );

  // First settle.
  owner.mutate('insertDoubtChecks', {
    reviewId: 'fr_d2',
    checks: [{ doubtId: 'W1.D1', checkResult: 'real_gap', evidence: 'lib/a.js:1' }],
  });
  // A REPLAYED settle of the same (review, doubt) replaces its own row rather than colliding on the PK.
  owner.mutate('insertDoubtChecks', {
    reviewId: 'fr_d2',
    checks: [{ doubtId: 'W1.D1', checkResult: 'handled_ok', evidence: 'lib/b.js:7' }],
  });
  assert.deepEqual(
    db.prepare('SELECT doubt_id, check_result, evidence FROM lane_review_doubt_checks WHERE review_id = ?').all('fr_d2'),
    [{ doubt_id: 'W1.D1', check_result: 'handled_ok', evidence: 'lib/b.js:7' }],
    'one row, the newest value — INSERT OR REPLACE on the (review_id, doubt_id) PK',
  );

  // Two DIFFERENT reviews may carry the SAME doubt id — the PK is the PAIR, never the id alone.
  owner.mutate('insertFinalReview', finalReviewArgs({ id: 'fr_d3', ticketId: 'lane_d3' }));
  owner.mutate('insertDoubtChecks', {
    reviewId: 'fr_d3',
    checks: [{ doubtId: 'W1.D1', checkResult: 'not_a_gap', evidence: 'lib/c.js:3' }],
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM lane_review_doubt_checks').get().n, 2);
});
