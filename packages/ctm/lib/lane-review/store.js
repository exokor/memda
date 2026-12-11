'use strict';

// The final-review store's READ half —
// plain SELECTs over an ALREADY-OPEN handle the caller holds (the door's core read handle, a test's temp
// DB). No ensure, no write, no I/O beyond the handle: the write half lives in
// lib/storage/lane-review-store.js behind the single owner mutation `laneReviewStoreMutate`, exactly as
// lib/lane-trial/store.js sits beside lib/storage/lane-trial-store.js.
//
// A HANDLE WITHOUT THE TABLES READS AS EMPTY. The tables are ensured by the boot catalog
// (db/parts/05-migrate-to.js) and by the first owner write; a reader called before either — a bare test
// handle — gets null/[] instead of a `no such table` throw, so a read is never the thing that creates a
// table and a read-only handle stays readable.
//
// Every reader returns a camelCase JS object (or null / []) so callers never see a raw column row.

const { FINDINGS_TEXT_MAX } = require('./constants');

/** Trimmed non-empty string test. */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** The camelCase shape of one `lane_final_reviews` row. */
function toFinalReviewRow(row) {
  if (!row) return null;
  return {
    id: text(row.id),
    ticketId: text(row.ticket_id),
    // The reviewer slot (1 or 2). A row read from a pre-v88 handle (no `reviewer_slot`
    // column) is slot 1 — the only slot those rows ever were.
    reviewerSlot: row.reviewer_slot === null || row.reviewer_slot === undefined ? 1 : Number(row.reviewer_slot),
    round: Number(row.round),
    head: text(row.head),
    mergeBase: text(row.merge_base),
    patchId: row.patch_id == null ? null : String(row.patch_id),
    leadModel: text(row.lead_model),
    workerCtmSessionId: row.worker_ctm_session_id == null ? null : String(row.worker_ctm_session_id),
    workerGeneration: row.worker_generation == null ? null : Number(row.worker_generation),
    reviewerMode: row.reviewer_mode == null ? null : String(row.reviewer_mode),
    reviewerReason: row.reviewer_reason == null ? null : String(row.reviewer_reason),
    reviewerModel: text(row.reviewer_model),
    reviewerRoute: text(row.reviewer_route),
    state: text(row.state),
    verdict: row.verdict == null ? null : String(row.verdict),
    confidence: row.confidence == null ? null : Number(row.confidence),
    findingsCount: row.findings_count == null ? null : Number(row.findings_count),
    invalidReason: row.invalid_reason == null ? null : String(row.invalid_reason),
    escalatedTrigger: row.escalated_trigger == null ? null : String(row.escalated_trigger),
    requestedAt: text(row.requested_at),
    settledAt: row.settled_at == null ? null : String(row.settled_at),
  };
}

/** The camelCase shape of one `lane_review_findings` row. */
function toFindingRow(row) {
  if (!row) return null;
  return {
    reviewId: text(row.review_id),
    findingId: text(row.finding_id),
    status: text(row.status),
    severity: text(row.severity),
    file: row.file == null ? null : String(row.file),
    line: row.line == null ? null : Number(row.line),
    text: row.text == null ? null : String(row.text),
  };
}

/**
 * Run a read, mapping a missing table to the empty answer. The tables are ensure-only and created by the
 * boot catalog (and by the first owner write); a handle that has not been through either is not an error.
 */
function guardedRead(fn, fallback) {
  try {
    return fn();
  } catch (error) {
    // expected: a handle without the final-review tables (a bare test handle, a pre-boot read) reads as
    // empty rather than throwing — the tables are created by the boot catalog / the first owner write.
    if (error && /no such table/i.test(String(error.message || ''))) return fallback;
    throw error;
  }
}

/** The slot a reader was asked for, normalised to 1 or 2 (an absent/odd slot reads as 1). */
function wantedSlot(slot) {
  return Number(slot) === 2 ? 2 : 1;
}

/**
 * Whether the handle carries the v88 `reviewer_slot` column. A pre-v88 handle (a bare test
 * handle, a DB that has not run the caller) does not, and every row on it is slot 1. Probed once per
 * handle and cached — a missing table answers `false` rather than throwing.
 */
const _slotColumn = new WeakMap();
function hasSlotColumn(db) {
  if (_slotColumn.has(db)) return _slotColumn.get(db);
  let present = false;
  try {
    present = db.pragma("table_info('lane_final_reviews')")
      .some((row) => String(row.name) === 'reviewer_slot');
  } catch {
    // expected: a handle whose pragma facility is unavailable (never the production DB) reads as pre-v88
    present = false;
  }
  _slotColumn.set(db, present);
  return present;
}

/** One final-review row by id, or null. */
function readFinalReview(db, id) {
  if (!db || !id) return null;
  return guardedRead(() => toFinalReviewRow(db.prepare('SELECT * FROM lane_final_reviews WHERE id = ?').get(text(id))), null);
}

/** Every final review of one ticket, NEWEST FIRST (by `requested_at`, then `round`). */
function listFinalReviews(db, ticketId) {
  if (!db || !ticketId) return [];
  return guardedRead(
    () => db.prepare('SELECT * FROM lane_final_reviews WHERE ticket_id = ? ORDER BY requested_at DESC, round DESC')
      .all(text(ticketId)).map(toFinalReviewRow),
    [],
  );
}

/**
 * The OPEN (`requested`) review of a ticket in ONE reviewer slot — the "one in flight" gate — or
 * null. `slot` defaults to 1, so today's single-slot callers are unchanged; a `final2` lane reads
 * each slot's open row independently. The read is tolerant of a pre-v88 handle: with no
 * `reviewer_slot` column every row is slot 1, so `slot:2` reads as null there.
 */
function readRequestedFinalReview(db, ticketId, slot = 1) {
  if (!db || !ticketId) return null;
  const want = wantedSlot(slot);
  return guardedRead(() => {
    const rows = db.prepare("SELECT * FROM lane_final_reviews WHERE ticket_id = ? AND state = 'requested' ORDER BY requested_at DESC")
      .all(text(ticketId)).map(toFinalReviewRow);
    return rows.find((row) => row.reviewerSlot === want) || null;
  }, null);
}

/**
 * The DONE review for one ticket/head pair in ONE reviewer slot (a review that APPROVED or
 * REQUESTED CHANGES a head is reused), or null. `slot` defaults to 1 (today's callers
 * unchanged); a `final2` lane reuses each slot's row separately.
 *
 * ONLY `state='done'`. An `invalid` row (a failed launch, a failed worker, a bad report, a head
 * mismatch, a stale row) is NOT a review of this head: reusing it would permanently lock the lane out
 * of ever reviewing the same content again (there would be nothing to reuse AND nothing new allowed).
 * So the door reads through this and, finding nothing, opens a fresh review with a fresh id.
 */
function readDoneFinalReviewForHead(db, { ticketId, head, slot = 1 } = {}) {
  if (!db || !ticketId || !head) return null;
  const want = wantedSlot(slot);
  return guardedRead(() => {
    const rows = db.prepare("SELECT * FROM lane_final_reviews WHERE ticket_id = ? AND head = ? AND state = 'done' ORDER BY settled_at DESC")
      .all(text(ticketId), text(head)).map(toFinalReviewRow);
    return rows.find((row) => row.reviewerSlot === want) || null;
  }, null);
}

/** Every finding row of one review, in (finding_id) order. */
function listFindings(db, reviewId) {
  if (!db || !reviewId) return [];
  return guardedRead(
    () => db.prepare('SELECT * FROM lane_review_findings WHERE review_id = ? ORDER BY finding_id ASC')
      .all(text(reviewId)).map(toFindingRow),
    [],
  );
}

/**
 * The ledger: each finding_id of ONE ticket exactly once — its NEWEST status/severity/file/line/text,
 * and the round it was FIRST seen in. "Newest" is the latest review by (requested_at, round); "first
 * seen" is the earliest. Ordered by finding_id (stable).
 *
 * @returns {Array<{findingId:string, status:string, severity:string, file:string|null, line:number|null,
 *   text:string, roundFirstSeen:number}>}
 */
function findingsLedger(db, ticketId, options = {}) {
  if (!db || !ticketId) return [];
  const slot = options && options.slot !== undefined && options.slot !== null ? wantedSlot(options.slot) : null;
  const rows = guardedRead(
    () => db.prepare(
      `SELECT f.finding_id, f.status, f.severity, f.file, f.line, f.text, r.round,
              r.requested_at${hasSlotColumn(db) ? ', r.reviewer_slot' : ''}
         FROM lane_review_findings f
         JOIN lane_final_reviews r ON r.id = f.review_id
        WHERE r.ticket_id = ?
        ORDER BY f.finding_id ASC, r.requested_at ASC, r.round ASC`,
    ).all(text(ticketId)),
    [],
  );
  // With `{slot}` given, only that reviewer slot's findings are considered — each slot's chain is
  // its own, blind to the other. A pre-v88 row (no column) is slot 1.
  const scoped = slot === null ? rows
    : rows.filter((row) => (row.reviewer_slot === null || row.reviewer_slot === undefined ? 1 : Number(row.reviewer_slot)) === slot);
  const byId = new Map();
  for (const row of scoped) {
    const findingId = text(row.finding_id);
    const entry = byId.get(findingId);
    if (!entry) {
      // First row for this id (the ORDER BY makes it the earliest round) seeds the record.
      byId.set(findingId, {
        findingId,
        status: text(row.status),
        severity: text(row.severity),
        file: row.file == null ? null : String(row.file),
        line: row.line == null ? null : Number(row.line),
        text: row.text == null ? null : String(row.text),
        roundFirstSeen: Number(row.round),
      });
    } else {
      // A later row for the same id overwrites the status view (newest wins); roundFirstSeen stays.
      entry.status = text(row.status);
      entry.severity = text(row.severity);
      entry.file = row.file == null ? null : String(row.file);
      entry.line = row.line == null ? null : Number(row.line);
      entry.text = row.text == null ? null : String(row.text);
    }
  }
  return [...byId.values()];
}

module.exports = {
  FINDINGS_TEXT_MAX,
  toFinalReviewRow,
  toFindingRow,
  readFinalReview,
  listFinalReviews,
  readRequestedFinalReview,
  readDoneFinalReviewForHead,
  listFindings,
  findingsLedger,
};
