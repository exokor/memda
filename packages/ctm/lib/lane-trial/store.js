'use strict';

// The lane-trial store's
// READ half — plain SELECTs over an ALREADY-OPEN handle the caller holds (the route's core read handle,
// the create site's read handle, a test's temp DB). No ensure, no write, no I/O beyond the handle: the
// write half lives in lib/storage/lane-trial-store.js behind the single owner mutation
// `laneTrialStoreMutate`, exactly as lib/program/store-read.js sits beside lib/storage/program-store.js.
//
// Every reader returns a camelCase JS object (or null / []) so callers never see a raw column row. One
// live (non-ended) trial per program is guaranteed by the partial unique index `lane_trials_one_live`;
// enrollment rows are unique on `ticket_id` (the idempotence seam) and on `(trial_id, seq)`.
//
// A HANDLE WITHOUT THE TABLES READS AS EMPTY. The tables are ensured by the boot catalog
// (db/parts/05-migrate-to.js) and by the first owner write; a reader called before either — a bare test
// handle — gets null/[] instead of a `no such table` throw, so a read is never the thing that creates a
// table and a read-only handle stays readable.

/** Trimmed non-empty string test. */
function text(value) {
  return value === null || value === undefined ? '' : String(value);
}

/** The camelCase lane-row shape — one definition, borrowed from the program read module. */
const { toLaneRow } = require('../program/store-read');

/** The camelCase shape of one `checkpoint_reviews` row. */
function toCheckpointRow(row) {
  if (!row) return null;
  return {
    id: text(row.id),
    ticketId: text(row.ticket_id),
    trialId: text(row.trial_id),
    kind: text(row.kind),
    tree: row.tree == null ? null : String(row.tree),
    head: row.head == null ? null : String(row.head),
    round: Number(row.round),
    workerCtmSessionId: row.worker_ctm_session_id == null ? null : String(row.worker_ctm_session_id),
    reviewerModel: text(row.reviewer_model),
    reviewerRoute: text(row.reviewer_route),
    state: text(row.state),
    verdict: row.verdict == null ? null : String(row.verdict),
    confidence: row.confidence == null ? null : Number(row.confidence),
    findingsCount: row.findings_count == null ? null : Number(row.findings_count),
    diffStatsJson: row.diff_stats_json == null ? null : String(row.diff_stats_json),
    invalidReason: row.invalid_reason == null ? null : String(row.invalid_reason),
    requestedAt: text(row.requested_at),
    settledAt: row.settled_at == null ? null : String(row.settled_at),
  };
}

/** The camelCase shape of one `lane_trials` row. */
function toTrialRow(row) {
  if (!row) return null;
  return {
    id: text(row.id),
    programId: text(row.program_id),
    title: text(row.title),
    armBModel: text(row.arm_b_model),
    reviewerModel: text(row.reviewer_model),
    reviewerRoute: text(row.reviewer_route),
    basisRulingId: text(row.basis_ruling_id),
    allocation: text(row.allocation),
    targetPerArm: Number(row.target_per_arm),
    state: text(row.state),
    pauseJson: row.pause_json == null ? null : String(row.pause_json),
    createdAt: text(row.created_at),
    updatedAt: text(row.updated_at),
  };
}

/** The camelCase shape of one `lane_trial_enrollments` row. */
function toEnrollmentRow(row) {
  if (!row) return null;
  return {
    ticketId: text(row.ticket_id),
    trialId: text(row.trial_id),
    arm: text(row.arm),
    seq: Number(row.seq),
    leadModel: text(row.lead_model),
    enrolledAt: text(row.enrolled_at),
    allocJson: row.alloc_json == null ? null : String(row.alloc_json),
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
    // expected: a handle without the lane-trial tables (a bare test handle, a pre-boot read) reads as
    // empty rather than throwing — the tables are created by the boot catalog / the first owner write.
    if (error && /no such table/i.test(String(error.message || ''))) return fallback;
    throw error;
  }
}

/** The one non-ended trial for a program, or null. The partial index makes this at most one row. */
function readLiveTrial(db, programId) {
  if (!db || !programId) return null;
  return guardedRead(() => toTrialRow(db.prepare(
    "SELECT * FROM lane_trials WHERE program_id = ? AND state != 'ended' ORDER BY created_at DESC LIMIT 1",
  ).get(text(programId))), null);
}

/** One trial by id, or null. */
function readTrialById(db, id) {
  if (!db || !id) return null;
  return guardedRead(() => toTrialRow(db.prepare('SELECT * FROM lane_trials WHERE id = ?').get(text(id))), null);
}

/** One enrollment by lane ticket id, or null. */
function readEnrollment(db, ticketId) {
  if (!db || !ticketId) return null;
  return guardedRead(() => toEnrollmentRow(db.prepare('SELECT * FROM lane_trial_enrollments WHERE ticket_id = ?').get(text(ticketId))), null);
}

/** Every enrollment of one trial, OLDEST FIRST (by `seq` — the allocation order). */
function listEnrollments(db, trialId) {
  if (!db || !trialId) return [];
  return guardedRead(
    () => db.prepare('SELECT * FROM lane_trial_enrollments WHERE trial_id = ? ORDER BY seq ASC')
      .all(text(trialId)).map(toEnrollmentRow),
    [],
  );
}

/** The lane (program_lanes row) whose session is `ctmSessionId`, or null. The checkpoint door's own
 *  lookup: the caller is identified by session id, and only its enrolled arm decides the door. */
function readLaneBySession(db, ctmSessionId) {
  if (!db || !ctmSessionId) return null;
  return guardedRead(() => toLaneRow(
    db.prepare('SELECT * FROM program_lanes WHERE ctm_session_id = ? ORDER BY created_at DESC LIMIT 1').get(text(ctmSessionId)),
  ), null);
}

/** One checkpoint-review row by id, or null. */
function readCheckpointReview(db, id) {
  if (!db || !id) return null;
  return guardedRead(() => toCheckpointRow(db.prepare('SELECT * FROM checkpoint_reviews WHERE id = ?').get(text(id))), null);
}

/** Every checkpoint review of one ticket, NEWEST FIRST (by `requested_at`, then `round`). */
function listCheckpointReviews(db, ticketId) {
  if (!db || !ticketId) return [];
  return guardedRead(
    () => db.prepare('SELECT * FROM checkpoint_reviews WHERE ticket_id = ? ORDER BY requested_at DESC, round DESC')
      .all(text(ticketId)).map(toCheckpointRow),
    [],
  );
}

/** The one OPEN (`requested`) review of a ticket — the "one in flight" gate — or null. */
function readRequestedCheckpoint(db, ticketId) {
  if (!db || !ticketId) return null;
  return guardedRead(() => toCheckpointRow(
    db.prepare("SELECT * FROM checkpoint_reviews WHERE ticket_id = ? AND state = 'requested' ORDER BY requested_at DESC LIMIT 1").get(text(ticketId)),
  ), null);
}

/** Step 5: the next round for a `kind`/`head` pair = 1 + the rows already recorded for it. */
function countCheckpointRounds(db, { ticketId, kind, head } = {}) {
  if (!db || !ticketId) return 0;
  return guardedRead(() => {
    const row = db.prepare('SELECT COUNT(*) AS n FROM checkpoint_reviews WHERE ticket_id = ? AND kind = ? AND head = ?')
      .get(text(ticketId), text(kind), text(head));
    return row ? Number(row.n) : 0;
  }, 0);
}

/** How many lanes each arm holds: `{A, B}` (0 for an arm with no rows). */
function countEnrollments(db, trialId) {
  const out = { A: 0, B: 0 };
  if (!db || !trialId) return out;
  const rows = guardedRead(
    () => db.prepare('SELECT arm, COUNT(*) AS n FROM lane_trial_enrollments WHERE trial_id = ? GROUP BY arm').all(text(trialId)),
    [],
  );
  for (const row of rows) {
    if (row.arm === 'A' || row.arm === 'B') out[row.arm] = Number(row.n);
  }
  return out;
}

module.exports = {
  readLiveTrial, readTrialById, listEnrollments, readEnrollment, countEnrollments,
  readLaneBySession, readCheckpointReview, listCheckpointReviews, readRequestedCheckpoint, countCheckpointRounds,
};
