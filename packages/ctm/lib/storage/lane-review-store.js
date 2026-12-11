'use strict';

// The final-review store's WRITER — the
// ONE owner-mutation surface for the two tables (`lane_final_reviews`, `lane_review_findings`).
// Lives in lib/storage/ (an approved owner-execution zone) because every statement runs INSIDE the
// DB-owner worker: db.js binds `mutate` as the single DB_OWNER_MUTATION_ACTIONS entry
// `laneReviewStoreMutate`, so the serving process calls `dbModule.laneReviewStoreMutate(op, args)` and
// never holds a write handle — the exact shape lib/storage/lane-trial-store.js already uses.
//
// ONE CLOSED SWITCH. The vocabulary below is the ENTIRE write surface of these tables; a
// caller cannot smuggle SQL or a table name through it. `settleFinalReviewRow` settles ONLY a
// `state='requested'` row, so a double settle is a no-op that returns 0 changed rows — the
// "settle exactly once" guarantee, backed by the WHERE clause rather than a read-then-write race.
// `attachFinalReviewWorker` binds the launched reviewer's session id/generation AFTER the row exists
// (The row is inserted before the launch, so its worker is only known then); like the settle it
// touches only a `requested` row, and `settleFinalReviewRow` COALESCEs the id so the two never race.
//
// ENSURE-ON-WRITE. Production creates the tables once at boot (the ensures catalog in
// db/parts/05-migrate-to.js); a handle that has not been through that catalog yet (a unit-test handle)
// is ensured here on first write, exactly like lib/storage/lane-trial-store.js's own `_ensured` WeakSet.
//
// THE READERS ARE ELSEWHERE ON PURPOSE: lib/lane-review/store.js is the read half — plain SELECTs over a
// handle the caller already holds. This file requires it for read-back only, so the camelCase row shape
// has exactly one definition.

const { ensureLaneFinalReviewsSchema } = require('../migrations/v86-lane-final-reviews');
// The reviewer slot — the v88 column + the widened `lane_final_reviews_open`
// index. Ensured beside v86 so a bare test handle the writer touches carries the column too.
const { ensureLaneFinalReviewSlotSchema } = require('../migrations/v88-lane-final-review-slot');
const { readFinalReview, listFindings, FINDINGS_TEXT_MAX } = require('../lane-review/store');
// The doubt-check ledger
// (one row per `doubts[]` row a settled verdict carries). Ensured beside v86/v88 so a bare test handle
// the writer touches carries the table too.
const { ensureLaneReviewDoubtChecksSchema } = require('../migrations/v90-lane-review-ledger');

const LANE_REVIEW_OPS = Object.freeze([
  'insertFinalReview',
  'attachFinalReviewWorker',
  'settleFinalReviewRow',
  'insertFindings',
  // One row per `doubts[]` row a settled verdict carries.
  'insertDoubtChecks',
  // The escalation's OWN write. The escalation runs AFTER the row is settled, and
  // `settleFinalReviewRow` only ever touches a `requested` row — so the trigger needs its own once-only
  // UPDATE rather than a second settle.
  'markFinalReviewEscalated',
  // The ledger AGGREGATE (source labels + ok state + per-source counts) the lane
  // outcome writer counts after the lane ends. Its own op because the row already exists (and a WARM
  // re-review row is inserted elsewhere), so the door records it by id rather than through the insert.
  'recordReviewLedger',
  // Close ONE reviewer doubt on the approve row that
  // opened it. Its own op because the closing review is a DIFFERENT row (a re-review) than the row the
  // closure is recorded against — so the gate that counts `doubts_open − closures` for the approve row
  // can be cleared without re-settling it.
  'insertDoubtClosure',
]);

function storeError(code, message, extra = {}) {
  const error = new Error(message);
  error.name = 'LaneReviewStoreError';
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

/** An INTEGER column: absent stays NULL. */
function nullableInt(value) {
  return value === undefined || value === null || value === '' ? null : toInt(value);
}

/** Finding `text` is capped at FINDINGS_TEXT_MAX characters (lane-review.js FINDINGS_TEXT_MAX). */
function capText(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > FINDINGS_TEXT_MAX ? text.slice(0, FINDINGS_TEXT_MAX) : text;
}

/** Handles already known to carry the two tables (by object identity — a re-opened handle re-ensures). */
const _ensured = new WeakSet();

/** Create the final-review tables on `db` if this handle has not done so yet. Idempotent; returns `db`. */
function ensureLaneReviewStore(db) {
  if (!db || _ensured.has(db)) return db;
  ensureLaneFinalReviewsSchema({ getDb: () => db });
  ensureLaneFinalReviewSlotSchema({ getDb: () => db });
  ensureLaneReviewDoubtChecksSchema({ getDb: () => db });
  _ensured.add(db);
  return db;
}

/**
 * The store factory. `getCoreDb` returns the flip-aware CORE handle (the same one the program tables
 * live on); `flushWal` is the owner-side WAL checkpoint, called once after every op.
 *
 * @param {{getCoreDb:() => object, flushWal?:() => void}} deps
 * @returns {{mutate:(op:string, args?:object) => any, ensureOnce:() => object, ops:readonly string[]}}
 */
function createLaneReviewStore({ getCoreDb, flushWal = () => {} } = {}) {
  if (typeof getCoreDb !== 'function') throw new TypeError('getCoreDb is required');

  /** The ensured core handle, or a coded error when the owner has none. */
  function handle() {
    const db = getCoreDb();
    if (!db || typeof db.prepare !== 'function') {
      throw storeError('no_core_handle', 'The lane-review store has no core DB handle', {});
    }
    return ensureLaneReviewStore(db);
  }

  /** One final-review REQUEST row. The partial unique index `lane_final_reviews_open` refuses a
   *  second `state='requested'` row for the same ticket — the error is SQLite's own UNIQUE
   *  constraint failure, which the door maps to `review_in_flight`. */
  function insertFinalReview(args = {}) {
    const db = handle();
    const row = {
      id: requireString(args.id, 'id'),
      ticketId: requireString(args.ticketId, 'ticketId'),
      // The reviewer slot (1 or 2). Absent → 1, so a `final` lane's single reviewer is
      // slot 1 and every pre-v88 caller is unchanged.
      reviewerSlot: Number(args.reviewerSlot) === 2 ? 2 : 1,
      round: toInt(args.round, 0),
      head: requireString(args.head, 'head'),
      mergeBase: requireString(args.mergeBase, 'mergeBase'),
      patchId: nullableText(args.patchId),
      leadModel: requireString(args.leadModel, 'leadModel'),
      workerCtmSessionId: nullableText(args.workerCtmSessionId),
      workerGeneration: nullableInt(args.workerGeneration),
      reviewerMode: nullableText(args.reviewerMode),
      reviewerReason: nullableText(args.reviewerReason),
      reviewerModel: requireString(args.reviewerModel, 'reviewerModel'),
      reviewerRoute: requireString(args.reviewerRoute, 'reviewerRoute'),
      state: requireString(args.state, 'state'),
      verdict: nullableText(args.verdict),
      confidence: nullableInt(args.confidence),
      findingsCount: nullableInt(args.findingsCount),
      invalidReason: nullableText(args.invalidReason),
      escalatedTrigger: nullableText(args.escalatedTrigger),
      requestedAt: requireString(args.requestedAt, 'requestedAt'),
      settledAt: nullableText(args.settledAt),
    };
    db.prepare(
      `INSERT INTO lane_final_reviews
         (id, ticket_id, reviewer_slot, round, head, merge_base, patch_id, lead_model, worker_ctm_session_id,
          worker_generation, reviewer_mode, reviewer_reason, reviewer_model, reviewer_route, state,
          verdict, confidence, findings_count, invalid_reason, escalated_trigger, requested_at, settled_at)
       VALUES (@id, @ticketId, @reviewerSlot, @round, @head, @mergeBase, @patchId, @leadModel, @workerCtmSessionId,
          @workerGeneration, @reviewerMode, @reviewerReason, @reviewerModel, @reviewerRoute, @state,
          @verdict, @confidence, @findingsCount, @invalidReason, @escalatedTrigger, @requestedAt, @settledAt)`,
    ).run(row);
    return readFinalReview(db, row.id);
  }

  /** Bind the LAUNCHED reviewer's session id/generation to its row, only while it is still
   *  `requested` (a row settled before the attach is not overwritten — `settleFinalReviewRow`'s own
   *  COALESCE carries the id in that race). Returns the number of rows changed (0 when the row was
   *  already settled, or does not exist). The door launches the worker and THEN attaches, because the
   *  row must exist before the launch — the id is only known once `createWorkerSession` returns. */
  function attachFinalReviewWorker(args = {}) {
    const db = handle();
    const info = db.prepare(
      `UPDATE lane_final_reviews
          SET worker_ctm_session_id = @workerCtmSessionId, worker_generation = @workerGeneration
        WHERE id = @id AND state = 'requested'`,
    ).run({
      id: requireString(args.id, 'id'),
      workerCtmSessionId: nullableText(args.workerCtmSessionId),
      workerGeneration: nullableInt(args.workerGeneration),
    });
    return Number(info.changes) || 0;
  }

  /** Settle ONE row, only while it is still `requested`. Returns the number of rows
   *  changed — 0 when the row was already settled (the UPDATE never touches it) or does not exist.
   *  `worker_ctm_session_id` is COALESCEd, so a worker that goes terminal before the door's attach
   *  still lands its id here (the attach has nothing left to bind).
   *
   *  `args.counts` is the settle's ONE object of review-time measurements
   *  (`{probeReceiptsCited, decisiveUnchecked, rcUncheckedOnly, evidenceDowngraded}`), computed by
   *  `lib/lane-review/finding-evidence.js#reviewEvidenceCounts`. Each is an INTEGER column; an absent
   *  `counts` (an older caller, `settleInvalid`) writes NULL — never a fabricated 0. */
  function settleFinalReviewRow(args = {}) {
    const db = handle();
    const counts = args.counts && typeof args.counts === 'object' ? args.counts : {};
    const info = db.prepare(
      `UPDATE lane_final_reviews
          SET state = @state, verdict = @verdict, confidence = @confidence, findings_count = @findingsCount,
              invalid_reason = @invalidReason, escalated_trigger = @escalatedTrigger, settled_at = @settledAt,
              worker_ctm_session_id = COALESCE(worker_ctm_session_id, @workerCtmSessionId),
              receipt_state = @receiptState,
              probe_receipts_cited = @probeReceiptsCited, decisive_unchecked = @decisiveUnchecked,
              rc_unchecked_only = @rcUncheckedOnly, evidence_downgraded = @evidenceDowngraded,
              doubts_open = @doubtsOpen, reviewer_doubt_ids = @reviewerDoubtIds
        WHERE id = @id AND state = 'requested'`,
    ).run({
      id: requireString(args.id, 'id'),
      state: requireString(args.state, 'state'),
      verdict: nullableText(args.verdict),
      confidence: nullableInt(args.confidence),
      findingsCount: nullableInt(args.findingsCount),
      invalidReason: nullableText(args.invalidReason),
      escalatedTrigger: nullableText(args.escalatedTrigger),
      settledAt: nullableText(args.settledAt),
      workerCtmSessionId: nullableText(args.workerCtmSessionId),
      // 'measured' | 'unmeasured:<reason>' | NULL — the receipt state at settle, so the
      // outcome row counts `receipt_unmeasured` after the lane ends. Absent stays NULL (never invented).
      receiptState: nullableText(args.receiptState),
      // The four review-time counts, as the caller's one `counts` object.
      probeReceiptsCited: nullableInt(counts.probeReceiptsCited),
      decisiveUnchecked: nullableInt(counts.decisiveUnchecked),
      rcUncheckedOnly: nullableInt(counts.rcUncheckedOnly),
      evidenceDowngraded: nullableInt(counts.evidenceDowngraded),
      // `doubts_open INTEGER NOT NULL DEFAULT 0` — an UPDATE must supply it, so an
      // absent count (an older caller, `settleInvalid`) writes 0, never NULL. The ids are JSON, or NULL.
      doubtsOpen: counts.doubtsOpen === undefined || counts.doubtsOpen === null ? 0 : toInt(counts.doubtsOpen, 0),
      reviewerDoubtIds: nullableText(counts.reviewerDoubtIds),
    });
    return Number(info.changes) || 0;
  }

  /**
   * Record the request's ledger AGGREGATE on a review row.
   *
   * WHY ITS OWN OP. The row is inserted by `insertFinalReview` (fresh) OR by the WARM re-review path,
   * and the door has collected the lane's ledgers ONCE per request — so the aggregate is written by id
   * after the row exists, in ONE place, rather than threaded through two insert sites. `WHERE id = @id`
   * (no `state` predicate): the row is still `requested` here, and a later settle never rewrites the
   * column. `ledger_json` is TEXT: the aggregate as JSON, or NULL when the flag was off / nothing was
   * collected. Returns the number of rows changed.
   */
  function recordReviewLedger(args = {}) {
    const db = handle();
    const info = db.prepare(
      `UPDATE lane_final_reviews SET ledger_json = @ledgerJson WHERE id = @id`,
    ).run({
      id: requireString(args.id, 'id'),
      ledgerJson: nullableText(args.ledgerJson),
    });
    return Number(info.changes) || 0;
  }

  /** Append one review's findings. Each `text` is capped at FINDINGS_TEXT_MAX characters.
   *  Returns the row count inserted; a duplicate `(review_id, finding_id)` is SQLite's own PK refusal.
   *
   *  The finding fields ride along — `source` (`'reviewer'` unless the caller
   *  names another, defaulting to the column default), `changesTest` (0/1), `testRef` and `basis`. */
  function insertFindings(args = {}) {
    const db = handle();
    const reviewId = requireString(args.reviewId, 'reviewId');
    const findings = Array.isArray(args.findings) ? args.findings : [];
    const statement = db.prepare(
      `INSERT INTO lane_review_findings
         (review_id, finding_id, status, severity, file, line, text, source, changes_test, test_ref, basis)
       VALUES (@reviewId, @findingId, @status, @severity, @file, @line, @text, @source, @changesTest, @testRef, @basis)`,
    );
    let inserted = 0;
    for (const finding of findings) {
      statement.run({
        reviewId,
        findingId: requireString(finding && finding.findingId, 'findingId'),
        status: requireString(finding && finding.status, 'status'),
        severity: requireString(finding && finding.severity, 'severity'),
        file: nullableText(finding && finding.file),
        line: nullableInt(finding && finding.line),
        text: capText(finding && finding.text),
        // `source` is NOT NULL DEFAULT 'reviewer'; only 'reviewer' is written so far (the
        // `ctm_test_receipt` rows would be the only other value, and they do not exist yet).
        source: nullableText(finding && finding.source) || 'reviewer',
        // `changes_test INTEGER NOT NULL DEFAULT 0` — an absent/`false` flag is 0, never NULL.
        changesTest: (finding && finding.changesTest) === true ? 1 : 0,
        testRef: nullableText(finding && finding.testRef),
        basis: nullableText(finding && finding.basis),
      });
      inserted += 1;
    }
    return inserted;
  }

  /**
   * One `lane_review_doubt_checks` row per verdict `doubts[]` row — "did the
   * reviewer row the doubt the worker raised, and what did it find", stored rather than prose.
   *
   * `INSERT OR REPLACE` on the `(review_id, doubt_id)` PK: a replayed settle of the same review replaces
   * its own rows rather than failing on a duplicate, so the write is idempotent per review.
   * Returns the row count written.
   */
  function insertDoubtChecks(args = {}) {
    const db = handle();
    const reviewId = requireString(args.reviewId, 'reviewId');
    const checks = Array.isArray(args.checks) ? args.checks : [];
    if (!checks.length) return 0;
    const statement = db.prepare(
      `INSERT OR REPLACE INTO lane_review_doubt_checks (review_id, doubt_id, check_result, evidence)
       VALUES (@reviewId, @doubtId, @checkResult, @evidence)`,
    );
    let written = 0;
    for (const check of checks) {
      statement.run({
        reviewId,
        doubtId: requireString(check && check.doubtId, 'doubtId'),
        checkResult: requireString(check && check.checkResult, 'checkResult'),
        // `evidence TEXT NOT NULL` — a row with no evidence is `invalid_args`, never ''. The
        // verdict parser already refuses an empty `evidence`, so this is a belt-and-braces guard.
        evidence: requireString(check && check.evidence, 'evidence'),
      });
      written += 1;
    }
    return written;
  }

  /**
   * Record the escalation TRIGGER on an already-settled row.
   *
   * WHY ITS OWN OP. `settleFinalReviewRow` settles ONLY a `state='requested'` row, and the escalation runs
   * after that settle — so it can never reach the row through the settle path again. This op is the
   * escalation's own once-only write: `WHERE id = @id AND escalated_trigger IS NULL` means a repeat call
   * changes 0 rows and the FIRST trigger wins, exactly the discipline `settleFinalReviewRow`'s
   * `state='requested'` predicate gives the settle (a relaunch/replay can never rewrite history).
   * Returns the number of rows changed.
   */
  function markFinalReviewEscalated(args = {}) {
    const db = handle();
    const info = db.prepare(
      `UPDATE lane_final_reviews
          SET escalated_trigger = @trigger
        WHERE id = @id AND escalated_trigger IS NULL`,
    ).run({
      id: requireString(args.id, 'id'),
      trigger: requireString(args.trigger, 'trigger'),
    });
    return Number(info.changes) || 0;
  }

  /**
   * Record the CLOSURE of one reviewer doubt on the
   * approve row (`review_id`) that opened it. `how` is the companion's closed vocabulary
   * (`ctm_test_run` | `re_review` | `new_head`); `evidence` and `closed_at` are the companion's required
   * fields. `review_id`/`doubt_id` are the PK, so `INSERT OR REPLACE` makes a replay of
   * the same closure idempotent — the gate's `doubts_open − COUNT(closures)` can never double-count.
   * Returns the number of rows written.
   */
  function insertDoubtClosure(args = {}) {
    const db = handle();
    const info = db.prepare(
      `INSERT OR REPLACE INTO lane_review_doubt_closures (review_id, doubt_id, how, evidence, closed_at)
       VALUES (@reviewId, @doubtId, @how, @evidence, @closedAt)`,
    ).run({
      reviewId: requireString(args.reviewId, 'reviewId'),
      doubtId: requireString(args.doubtId, 'doubtId'),
      how: requireString(args.how, 'how'),
      // `evidence TEXT NOT NULL` — a closure with no evidence is `invalid_args`, never ''.
      evidence: requireString(args.evidence, 'evidence'),
      closedAt: requireString(args.closedAt, 'closedAt'),
    });
    return Number(info.changes) || 0;
  }

  const OPS = Object.freeze({
    insertFinalReview,
    attachFinalReviewWorker,
    settleFinalReviewRow,
    insertFindings,
    insertDoubtChecks,
    markFinalReviewEscalated,
    recordReviewLedger,
    insertDoubtClosure,
  });

  /**
   * The ONE owner-mutation surface: a closed switch over the ops above. Unknown op names are refused —
   * the map IS the write vocabulary.
   * @param {string} op one of LANE_REVIEW_OPS
   * @param {object} args the op's named arguments
   */
  function mutate(op, args = {}) {
    const fn = OPS[String(op || '')];
    if (!fn) throw storeError('unknown_op', `Unknown lane-review store op: ${String(op || '')}`, { op: String(op || '') });
    const result = fn(args || {});
    flushWal();
    return result;
  }

  return { mutate, ensureOnce: () => handle(), ops: LANE_REVIEW_OPS };
}

module.exports = { createLaneReviewStore, ensureLaneReviewStore, LANE_REVIEW_OPS, FINDINGS_TEXT_MAX, listFindings };
