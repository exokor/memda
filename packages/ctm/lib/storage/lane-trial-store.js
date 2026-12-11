'use strict';

// The lane-trial store's WRITER — the ONE owner-mutation surface for the three tables
// (`lane_trials`, `lane_trial_enrollments`, `checkpoint_reviews`). Lives in lib/storage/ (an approved
// owner-execution zone) because every statement runs INSIDE the DB-owner worker: db.js binds `mutate`
// as the single DB_OWNER_MUTATION_ACTIONS entry `laneTrialStoreMutate`, so the serving process
// (lib/api/programs/…) calls `dbModule.laneTrialStoreMutate(op, args)` and never holds a write handle —
// the exact shape lib/storage/program-store.js already uses.
//
// FIVE OPS, ONE CLOSED SWITCH. The vocabulary below is the ENTIRE write surface of these tables; a
// caller cannot smuggle SQL or a table name through it. `enrollmentInsert` is IDEMPOTENT on
// `ticket_id` (the create site can retry a lane create without double-enrolling), and the two
// `checkpoint*` ops are later work's furniture, implemented here so it only adds code — matching the
// v85 DDL, which already creates `checkpoint_reviews`.
//
// ENSURE-ON-WRITE. Production creates the tables once at boot (the ensures catalog in
// db/parts/05-migrate-to.js); a handle that has not been through that catalog yet (a unit-test handle)
// is ensured here on first write, exactly like lib/storage/program-store.js's own `_ensured` WeakSet.
//
// THE READERS ARE ELSEWHERE ON PURPOSE: lib/lane-trial/store.js is the read half — plain SELECTs over a
// handle the caller already holds — the same split lib/program/store-read.js keeps beside
// lib/storage/program-store.js. This file requires it for read-back only, so the camelCase row shape has
// exactly one definition.

const { ensureLaneTrialsSchema } = require('../migrations/v85-lane-trials');
const { readTrialById, readEnrollment } = require('../lane-trial/store');

const LANE_TRIAL_OPS = Object.freeze([
  'trialInsert',
  'trialUpdateState',
  'enrollmentInsert',
  'checkpointInsert',
  'checkpointSettle',
]);

function storeError(code, message, extra = {}) {
  const error = new Error(message);
  error.name = 'LaneTrialStoreError';
  error.code = code;
  Object.assign(error, extra);
  return error;
}

function requireString(value, name) {
  const text = value === null || value === undefined ? '' : String(value);
  if (!text) throw storeError('invalid_args', `${name} is required`, { field: name });
  return text;
}

function toInt(value, fallback = null) {
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : fallback;
}

/** A TEXT column: an absent value is NULL, never the string 'null'. */
function nullableText(value) {
  return value === undefined || value === null || value === '' ? null : String(value);
}

/** Handles already known to carry the three tables (by object identity — a re-opened handle re-ensures). */
const _ensured = new WeakSet();

/** Create the lane-trial tables on `db` if this handle has not done so yet. Idempotent; returns `db`. */
function ensureLaneTrialStore(db) {
  if (!db || _ensured.has(db)) return db;
  ensureLaneTrialsSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

/** The camelCase shape of one `checkpoint_reviews` row (the two `checkpoint*` ops read back through it). */
function toCheckpointRow(row) {
  if (!row) return null;
  return {
    id: String(row.id),
    ticketId: String(row.ticket_id),
    trialId: String(row.trial_id),
    kind: String(row.kind),
    tree: row.tree == null ? null : String(row.tree),
    head: row.head == null ? null : String(row.head),
    round: Number(row.round),
    workerCtmSessionId: row.worker_ctm_session_id == null ? null : String(row.worker_ctm_session_id),
    reviewerModel: String(row.reviewer_model),
    reviewerRoute: String(row.reviewer_route),
    state: String(row.state),
    verdict: row.verdict == null ? null : String(row.verdict),
    confidence: row.confidence == null ? null : Number(row.confidence),
    findingsCount: row.findings_count == null ? null : Number(row.findings_count),
    diffStatsJson: row.diff_stats_json == null ? null : String(row.diff_stats_json),
    invalidReason: row.invalid_reason == null ? null : String(row.invalid_reason),
    requestedAt: String(row.requested_at),
    settledAt: row.settled_at == null ? null : String(row.settled_at),
  };
}

/**
 * The store factory. `getCoreDb` returns the flip-aware CORE handle (the same one the program tables
 * live on); `flushWal` is the owner-side WAL checkpoint, called once after every op.
 *
 * @param {{getCoreDb:() => object, flushWal?:() => void}} deps
 * @returns {{mutate:(op:string, args?:object) => any, ensureOnce:() => object, ops:readonly string[]}}
 */
function createLaneTrialStore({ getCoreDb, flushWal = () => {} } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  /** The ensured core handle, or a coded error when the owner has none. */
  function handle() {
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') {
      throw storeError('no_core_handle', 'The lane-trial store has no core DB handle', {});
    }
    return ensureLaneTrialStore(db);
  }

  /** `start`: one `active` trial row. The caller owns validation; a duplicate id or a second live
   *  trial (the `lane_trials_one_live` partial index) throws. */
  function trialInsert(args = {}) {
    const db = handle();
    const row = {
      id: requireString(args.id, 'id'),
      programId: requireString(args.programId, 'programId'),
      title: requireString(args.title, 'title'),
      armBModel: requireString(args.armBModel, 'armBModel'),
      reviewerModel: requireString(args.reviewerModel, 'reviewerModel'),
      reviewerRoute: requireString(args.reviewerRoute, 'reviewerRoute'),
      basisRulingId: requireString(args.basisRulingId, 'basisRulingId'),
      // The default: alternate assignment would make a two-arm trial's split
      // depend on create order, so the balanced policy is the default and 'alternate' stays available.
      allocation: args.allocation === 'alternate' ? 'alternate' : 'efron',
      targetPerArm: toInt(args.targetPerArm, 20),
      state: requireString(args.state, 'state'),
      pauseJson: nullableText(args.pauseJson),
      createdAt: requireString(args.createdAt, 'createdAt'),
      updatedAt: requireString(args.updatedAt, 'updatedAt'),
    };
    db.prepare(
      `INSERT INTO lane_trials
         (id, program_id, title, arm_b_model, reviewer_model, reviewer_route, basis_ruling_id,
          allocation, target_per_arm, state, pause_json, created_at, updated_at)
       VALUES (@id, @programId, @title, @armBModel, @reviewerModel, @reviewerRoute, @basisRulingId,
          @allocation, @targetPerArm, @state, @pauseJson, @createdAt, @updatedAt)`,
    ).run(row);
    return readTrialById(db, row.id);
  }

  /** `resume`/`end`: move a trial's state (and clear/set its pause note). Returns the updated row. */
  function trialUpdateState(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    db.prepare('UPDATE lane_trials SET state = ?, pause_json = ?, updated_at = ? WHERE id = ?')
      .run(requireString(args.state, 'state'), nullableText(args.pauseJson), requireString(args.updatedAt, 'updatedAt'), id);
    return readTrialById(db, id);
  }

  /** One enrollment row. IDEMPOTENT on `ticket_id` — a second insert for the same lane is a
   *  no-op, so a retried create cannot double-enroll (and cannot consume a second `seq`). */
  function enrollmentInsert(args = {}) {
    const db = handle();
    const ticketId = requireString(args.ticketId, 'ticketId');
    db.prepare(
      `INSERT INTO lane_trial_enrollments (ticket_id, trial_id, arm, seq, lead_model, enrolled_at, alloc_json)
       VALUES (@ticketId, @trialId, @arm, @seq, @leadModel, @enrolledAt, @allocJson)
       ON CONFLICT(ticket_id) DO NOTHING`,
    ).run({
      ticketId,
      trialId: requireString(args.trialId, 'trialId'),
      arm: requireString(args.arm, 'arm'),
      seq: toInt(args.seq, 0),
      leadModel: String(args.leadModel === undefined || args.leadModel === null ? '' : args.leadModel),
      enrolledAt: requireString(args.enrolledAt, 'enrolledAt'),
      // The allocation audit: WHY this arm was drawn — policy, the arm counts at the time,
      // the draw and the effective p. Stored even when no draw was made (u = null).
      allocJson: nullableText(args.allocJson),
    });
    return readEnrollment(db, ticketId);
  }

  /** Later work's furniture: one checkpoint-review request row. */
  function checkpointInsert(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    db.prepare(
      `INSERT INTO checkpoint_reviews
         (id, ticket_id, trial_id, kind, tree, head, round, worker_ctm_session_id, reviewer_model,
          reviewer_route, state, verdict, confidence, findings_count, diff_stats_json, invalid_reason,
          requested_at, settled_at)
       VALUES (@id, @ticketId, @trialId, @kind, @tree, @head, @round, @workerCtmSessionId, @reviewerModel,
          @reviewerRoute, @state, @verdict, @confidence, @findingsCount, @diffStatsJson, @invalidReason,
          @requestedAt, @settledAt)`,
    ).run({
      id,
      ticketId: requireString(args.ticketId, 'ticketId'),
      trialId: requireString(args.trialId, 'trialId'),
      kind: requireString(args.kind, 'kind'),
      tree: nullableText(args.tree),
      head: nullableText(args.head),
      round: toInt(args.round, 0),
      workerCtmSessionId: nullableText(args.workerCtmSessionId),
      reviewerModel: requireString(args.reviewerModel, 'reviewerModel'),
      reviewerRoute: requireString(args.reviewerRoute, 'reviewerRoute'),
      state: requireString(args.state, 'state'),
      verdict: nullableText(args.verdict),
      confidence: args.confidence === undefined || args.confidence === null ? null : toInt(args.confidence),
      findingsCount: args.findingsCount === undefined || args.findingsCount === null ? null : toInt(args.findingsCount),
      diffStatsJson: nullableText(args.diffStatsJson),
      invalidReason: nullableText(args.invalidReason),
      requestedAt: requireString(args.requestedAt, 'requestedAt'),
      settledAt: nullableText(args.settledAt),
    });
    return toCheckpointRow(db.prepare('SELECT * FROM checkpoint_reviews WHERE id = ?').get(id));
  }

  /** Later work's furniture: settle one checkpoint review (verdict, or `invalid` + reason). */
  function checkpointSettle(args = {}) {
    const db = handle();
    const id = requireString(args.id, 'id');
    db.prepare(
      `UPDATE checkpoint_reviews
          SET state = @state, verdict = @verdict, confidence = @confidence, findings_count = @findingsCount,
              diff_stats_json = @diffStatsJson, invalid_reason = @invalidReason, settled_at = @settledAt
        WHERE id = @id`,
    ).run({
      id,
      state: requireString(args.state, 'state'),
      verdict: nullableText(args.verdict),
      confidence: args.confidence === undefined || args.confidence === null ? null : toInt(args.confidence),
      findingsCount: args.findingsCount === undefined || args.findingsCount === null ? null : toInt(args.findingsCount),
      diffStatsJson: nullableText(args.diffStatsJson),
      invalidReason: nullableText(args.invalidReason),
      settledAt: nullableText(args.settledAt),
    });
    return toCheckpointRow(db.prepare('SELECT * FROM checkpoint_reviews WHERE id = ?').get(id));
  }

  const OPS = Object.freeze({
    trialInsert,
    trialUpdateState,
    enrollmentInsert,
    checkpointInsert,
    checkpointSettle,
  });

  /**
   * The ONE owner-mutation surface: a closed switch over the ops above. Unknown op names are refused —
   * the map IS the write vocabulary.
   * @param {string} op one of LANE_TRIAL_OPS
   * @param {object} args the op's named arguments
   */
  function mutate(op, args = {}) {
    const fn = OPS[String(op || '')];
    if (!fn) throw storeError('unknown_op', `Unknown lane-trial store op: ${String(op || '')}`, { op: String(op || '') });
    const result = fn(args || {});
    flushWal();
    return result;
  }

  return { mutate, ensureOnce: () => handle(), ops: LANE_TRIAL_OPS };
}

module.exports = { createLaneTrialStore, ensureLaneTrialStore, LANE_TRIAL_OPS };
