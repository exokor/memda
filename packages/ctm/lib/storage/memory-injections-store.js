'use strict';

// The injection ledger's writer (packages/agent/).
// Lives in lib/storage/ (an approved owner-execution zone) because EVERY statement below runs inside
// the DB-owner worker: lib/api/agent-memory.js#reportDeliveryDiagnostic dispatches the typed owner ops
// (`recordMemoryInjection` / `markMemoryInjectionDelivery`, db/init/02.js +
// workers/db-owner-worker/parts/02-run-op.js) and the serving process never holds a write handle.
//
// The table is ensure-only (lib/migrations/v76-memory-injections.js, no ladder step) and is created
// the first time a row is recorded on a given handle — exactly the lib/storage/turn-routes-store.js
// convention.
//
// WHAT A ROW MAY HOLD. ids, counts, closed codes and times only. There is deliberately no column for
// the prompt, the query, a note's text or the rendered notice: a caller that passes one is ignored,
// not persisted. Every value below is re-validated at the write boundary, so a caller — or a future
// caller that grows new fields — cannot widen what the ledger stores. The `provenance_json`
// (v87) is the one JSON object column, and it too holds only a closed leg, a query INDEX and a 1-based
// rank per note — the query TEXT is explicitly not among its fields.

const { ensureMemoryInjectionsSchema } = require('../migrations/v76-memory-injections');
const { ensureMemoryInjectionPlanSchema } = require('../migrations/v85-memory-injection-plan');
const { ensureMemoryInjectionProvenanceSchema } = require('../migrations/v87-memory-injection-provenance');
const { ensureMemoryInjectionVerifierLabelsSchema } = require('../migrations/v99-memory-injection-verifier-labels');
const { ensureMemoryInjectionStageTimingSchema } = require('../migrations/v100-memory-injection-stage-timing');
const { sanitizeDeliveryCarrierStage } = require('@memda/shared/agent-memory-delivery-contract');
// The ONE closed plan-outcome vocabulary, its bounds, and the two pure
// bounded-value readers (pure leaf module: no db, no env). The store re-applies them at its own write
// boundary rather than trusting its caller, exactly as it does for every other column.
// The per-note recall provenance's own bounded reader rides the same leaf.
// The stage-timing/candidate-count readers (`boundedStageMs`) and the closed
// empty-reason reader (`boundedEmptyReason`) ride the SAME leaf.
const {
  PLAN_OUTCOMES, MAX_PLANNER_MS, MAX_SHADOW_IDS, MAX_SHADOW_ID_CHARS,
  boundedPlanOutcome, boundedPlannerMs, boundedShadowIds, boundedRecallEntry, boundedVerifierLabels,
  boundedStageMs, boundedEmptyReason,
} = require('../agent-memory-plan-fields');

// The two arms the evaluation compares: a delivered injection and a shadow (holdout-style)
// selection that was never handed to the model. Closed, so a caller cannot invent a third.
const ARMS = Object.freeze(['inject', 'shadow']);
// The four states a receipt may be in. `selected` is the select-time observation; `delivered` /
// `failed` are its single terminal settlement; `withheld` is the honest "selected but not shown".
const OUTCOMES = Object.freeze(['selected', 'delivered', 'failed', 'withheld']);
const TERMINAL_OUTCOMES = Object.freeze(['delivered', 'failed']);
// Bounded distinct notes per injection. The broker's own MAX_INCLUDED_IDS is 20; beyond the cap an
// extra id is DROPPED rather than stored, so one row can never grow into a log.
const MAX_NOTES = 20;
const MAX_PROMPT_ID_CHARS = 200;
const MAX_JOB_KIND_CHARS = 64;
const MAX_ID_CHARS = 200;
const MAX_CLIENT_CHARS = 64;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 90;
const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 200;
// No-repeat delivery: the bound on the ids one caller may ask to have EXCLUDED from a recall.
// It is the same 64 the CTM broker sends on the wire (`exclude_ids`), so the store can never hand back
// a longer list than the recall tool accepts. The row scan is bounded too: a row holds at most
// MAX_NOTES ids, so 200 newest rows is always enough to collect 64 distinct ones (and the walk stops
// the moment it has them).
const DEFAULT_DELIVERED_LIMIT = 64;
const MAX_DELIVERED_LIMIT = 64;
const DELIVERED_SCAN_ROWS = 200;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

/** A non-negative integer, or the fallback — the ONLY shape a count column accepts. */
function nonNegativeInt(value, fallback = 0) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

/** An integer >= 0, or null: a REAL zero stays 0, an absent/negative/non-integer value is unknown. */
function nullableNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** A finite number, or null: `holdout_u` is a probability, never coerced from a string. */
function nullableFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A bounded string, or null. An empty/absent value is unknown, never an invented ''-as-a-code. */
function nullableBoundedString(value, maxChars) {
  return isNonEmptyString(value) ? value.slice(0, maxChars) : null;
}

/** A closed-vocabulary value, or the fallback. A value outside its set is DROPPED, never persisted. */
function closedValue(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback;
}

// The plan telemetry's two bounded readers, adapted to the DB's NULL. `plan_outcome` is
// one of the closed PLAN_OUTCOMES or NULL (pre-feature, or a caller that named none); `planner_ms` is
// an integer in [0, MAX_PLANNER_MS] or NULL. Both delegate to the ONE leaf owner of the vocabulary and
// the bound, so the wire and the ledger can never disagree.
function planOutcomeOrNull(value) {
  const outcome = boundedPlanOutcome(value);
  return outcome === undefined ? null : outcome;
}

function plannerMsOrNull(value) {
  const ms = boundedPlannerMs(value);
  return ms === undefined ? null : ms;
}

// The verifier's per-note labels as the column's JSON text, or NULL. `undefined` (no verdict
// ran) is NULL; a bounded array — INCLUDING the empty one a fail-closed turn produces — is its JSON text,
// so "a verdict ran and labelled nothing" stays distinct from "no verdict ran". The store re-applies the
// leaf reader at its own write boundary, so a caller cannot widen what the ledger stores.
function verifierLabelsOrNull(value) {
  const labels = boundedVerifierLabels(value);
  return labels === undefined ? null : JSON.stringify(labels);
}

// The stage-timing / candidate-count columns' bounded readers, adapted to the DB's
// NULL. `retrieval_ms`/`verifier_ms`/`candidate_count` are integers in [0, 60000] or NULL (a stage that
// did not run, or an old row); `empty_reason` is one of the closed EMPTY_REASONS or NULL (the delivered
// row). Both delegate to the ONE leaf owner of the bound and the vocabulary, so the wire and the ledger
// can never disagree; the store re-applies them at its own write boundary, never trusting the caller.
function stageMsOrNull(value) {
  const ms = boundedStageMs(value);
  return ms === undefined ? null : ms;
}

function emptyReasonOrNull(value) {
  const reason = boundedEmptyReason(value);
  return reason === undefined ? null : reason;
}

// The SHADOW arm's own receipt key. `memory_injections` is keyed by `receipt_id` alone
// (v76's PRIMARY KEY), so the sibling row cannot reuse the inject row's key — it derives one. The
// suffix is appended to the SAME bounded receipt id, so the shadow row is traceable to its turn and
// can never collide with a real receipt (`newReceiptId` never mints a `#` suffix).
const SHADOW_RECEIPT_SUFFIX = '#shadow';

function shadowReceiptId(receiptId) {
  return `${receiptId}${SHADOW_RECEIPT_SUFFIX}`.slice(0, MAX_ID_CHARS);
}

/**
 * Align the four parallel arrays and cap them at MAX_NOTES.
 *
 * Alignment means: same length, index i of each describing the SAME note. The id list is the primary
 * observation, so the cap is taken from it (`n = min(ids.length, MAX_NOTES)`), extra rank/score/
 * provenance entries are dropped and a MISSING rank/score/provenance is stored as null — never
 * truncated away from its id. A non-string id is dropped, and (because dropping would break the index
 * alignment) the whole write is refused instead: see the caller, which returns 0 on a malformed id list.
 */
function alignNotes(noteIds, ranks, scores, provenance = []) {
  const n = Math.min(noteIds.length, MAX_NOTES);
  const ids = new Array(n);
  const outRanks = new Array(n);
  const outScores = new Array(n);
  const outProvenance = new Array(n);
  for (let i = 0; i < n; i += 1) {
    ids[i] = noteIds[i];
    // A rank is a 1-based integer or unknown; a score is a number or unknown. Anything else (a string,
    // a NaN, an object) is stored as null rather than coerced.
    outRanks[i] = Number.isInteger(ranks[i]) ? ranks[i] : null;
    outScores[i] = typeof scores[i] === 'number' && Number.isFinite(scores[i]) ? scores[i] : null;
    // The note's retrieval provenance ({leg, query_index, query_rank}) or null — bounded field by
    // field at this write boundary, so a caller that grew a fourth field (a `query`, a text) cannot
    // widen what the ledger stores.
    outProvenance[i] = boundedRecallEntry(provenance[i]);
  }
  return { ids, ranks: outRanks, scores: outScores, provenance: outProvenance };
}

// ── The opaque cursor ───────────────────────────────────────────────────────────────────────────
// A cursor is an implementation detail of the reader: it encodes the (at_ms, receipt_id) position of
// the last row already returned, so the next page resumes exactly after it. It is base64url of a JSON
// pair — opaque to a caller and stable across restarts, with nothing about the row inside beyond its
// own sort position.
function encodeCursor(atMs, receiptId) {
  return Buffer.from(JSON.stringify([atMs, receiptId]), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const atMs = Number(parsed[0]);
    const receiptId = parsed[1];
    if (!Number.isFinite(atMs) || typeof receiptId !== 'string') return null;
    return { atMs, receiptId };
  } catch {
    // expected: a caller-supplied cursor that is not one of ours resumes from the beginning
    return null;
  }
}

// `getDb` resolves the FIREHOSE handle — the base task-manager.db, where memory_injections lives
// (lib/db-domain-tables.js classifies it 'firehose'), and the file Memda opens read-only.
function createMemoryInjectionsStore({
  getDb, flushWal = () => {}, now = () => Date.now(), retentionDays = DEFAULT_RETENTION_DAYS,
} = {}) {
  if (typeof getDb !== 'function') throw new TypeError('getDb is required');
  const retention = Number.isFinite(Number(retentionDays)) && Number(retentionDays) > 0
    ? Number(retentionDays) : DEFAULT_RETENTION_DAYS;
  // Once per handle object, not once per row: the writer runs on every prompt, and a DDL exec per
  // call would be a needless write-lock acquisition. A re-opened / re-routed handle is ensured again.
  const ensured = new WeakSet();
  function ensureOnce(db) {
    if (ensured.has(db)) return;
    ensureMemoryInjectionsSchema({ getDb: () => db });
    // v76 owns the CREATE TABLE, so v85's guarded ALTERs run strictly AFTER it, on the
    // SAME handle (the db-owner writer path). Both are idempotent, so a re-opened handle re-runs both
    // as no-ops.
    ensureMemoryInjectionPlanSchema({ getDb: () => db });
    // v87's guarded ALTER (provenance_json) runs after both, on the same handle.
    ensureMemoryInjectionProvenanceSchema({ getDb: () => db });
    // v99's guarded ALTER (verifier_labels_json) runs last, on the same handle.
    ensureMemoryInjectionVerifierLabelsSchema({ getDb: () => db });
    // v100's guarded ALTERs (retrieval_ms, verifier_ms, candidate_count,
    // empty_reason) run strictly AFTER v76/v85/v87/v99, on the same handle.
    ensureMemoryInjectionStageTimingSchema({ getDb: () => db });
    ensured.add(db);
  }

  function usableHandle() {
    const db = getDb();
    if (!db || typeof db.prepare !== 'function') return null;
    ensureOnce(db);
    return db;
  }

  /**
   * The select-time observation for ONE receipt. INSERT OR IGNORE on the receipt's own
   * key, so a replayed observation — or a delivery settlement that raced ahead of it — can never
   * stack a second row or clobber a settlement already recorded. Retention rides the ONE write: rows
   * older than the 90-day window are pruned on an indexed range delete.
   *
   * The row also carries the turn's PLAN telemetry (`plan_outcome` from the
   * closed PLAN_OUTCOMES, `planner_ms` an integer in [0, 60000]) — both NULL for a payload that named
   * neither. When the payload carries a non-empty `shadow_ids` (the holdout's R notes, which were
   * NOT delivered), a SIBLING row is written in the SAME call: `arm='shadow'`, the same session /
   * prompt / receipt linkage, its own derived `receipt_id` (`<receipt>#shadow`, the only key the
   * table's PRIMARY KEY allows) and the R ids as `note_ids`. Nothing is rendered for it, so
   * `notice_chars` is 0 and it stays `selected` — a shadow selection is never a delivery and
   * `listDeliveredNoteIds` never excludes it.
   * @returns {number} rows written (0, 1 or 2); an observation, never a contract
   */
  function recordInjection(row = {}) {
    const receiptId = isNonEmptyString(row.receipt_id) ? row.receipt_id.slice(0, MAX_ID_CHARS) : '';
    const sessionId = isNonEmptyString(row.session_id) ? row.session_id.slice(0, MAX_ID_CHARS) : '';
    const client = isNonEmptyString(row.client) ? row.client.slice(0, MAX_CLIENT_CHARS) : '';
    if (!receiptId || !sessionId || !client) return 0;
    const noteIds = Array.isArray(row.note_ids) ? row.note_ids : [];
    // A non-string id would break the index alignment between the three arrays, so it is refused
    // outright rather than silently dropped — the ledger never stores a misaligned row.
    if (noteIds.some((id) => !isNonEmptyString(id))) return 0;
    const db = usableHandle();
    if (!db) return 0;
    const at = nonNegativeInt(row.at_ms, now());
    const aligned = alignNotes(noteIds, Array.isArray(row.ranks) ? row.ranks : [], Array.isArray(row.scores) ? row.scores : [], Array.isArray(row.provenance) ? row.provenance : []);
    const planOutcome = planOutcomeOrNull(row.plan_outcome);
    const plannerMs = plannerMsOrNull(row.planner_ms);
    // The verifier's per-note labels (JSON text or NULL). Re-bounded here, never trusted from
    // the caller; the SAME value rides both the inject row and its shadow sibling below.
    const verifierLabelsJson = verifierLabelsOrNull(row.verifier_labels);
    const insert = db.prepare(`
      INSERT OR IGNORE INTO memory_injections (
        receipt_id, session_id, prompt_id, client, arm, outcome, carrier_stage, job_kind,
        note_ids_json, ranks_json, scores_json, provenance_json, notice_chars, elapsed_ms, holdout_u, plan_outcome, planner_ms, verifier_labels_json,
        retrieval_ms, verifier_ms, candidate_count, empty_reason,
        at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const promptId = typeof row.prompt_id === 'string' ? row.prompt_id.slice(0, MAX_PROMPT_ID_CHARS) : '';
    // The stage timing / candidate count / empty reason, re-bounded at this write boundary.
    // The SAME three timing values ride the shadow sibling below (it timed the same turn); `empty_reason`
    // is NULL on a delivered inject row by the caller's rule and is stored exactly as the payload carries.
    const retrievalMs = stageMsOrNull(row.retrieval_ms);
    const verifierMs = stageMsOrNull(row.verifier_ms);
    const candidateCount = stageMsOrNull(row.candidate_count);
    const emptyReason = emptyReasonOrNull(row.empty_reason);
    let changes = insert.run(
      receiptId,
      sessionId,
      promptId,
      client,
      closedValue(row.arm, ARMS, 'inject'),
      closedValue(row.outcome, OUTCOMES, 'selected'),
      sanitizeDeliveryCarrierStage(row.carrier_stage) || 'selected',
      nullableBoundedString(row.job_kind, MAX_JOB_KIND_CHARS),
      JSON.stringify(aligned.ids),
      JSON.stringify(aligned.ranks),
      JSON.stringify(aligned.scores),
      JSON.stringify(aligned.provenance),
      nonNegativeInt(row.notice_chars, 0),
      nullableNonNegativeInt(row.elapsed_ms),
      nullableFiniteNumber(row.holdout_u),
      planOutcome,
      plannerMs,
      verifierLabelsJson,
      retrievalMs,
      verifierMs,
      candidateCount,
      emptyReason,
      at,
      at,
    ).changes || 0;
    // The holdout's shadow sibling. Only an `inject` row gets one (the shadow arm is
    // never handed to the model, so it never spawns another), and only when the payload carried ids
    // the broker actually bounded. The sibling's own key is derived, never the inject row's.
    const shadowIds = boundedShadowIds(row.shadow_ids);
    const arm = closedValue(row.arm, ARMS, 'inject');
    if (shadowIds && arm === 'inject') {
      changes += insert.run(
        shadowReceiptId(receiptId),
        sessionId,
        promptId,
        client,
        'shadow',
        'selected',
        'selected',
        nullableBoundedString(row.job_kind, MAX_JOB_KIND_CHARS),
        JSON.stringify(shadowIds),
        JSON.stringify(shadowIds.map(() => null)),
        JSON.stringify(shadowIds.map(() => null)),
        JSON.stringify(shadowIds.map(() => null)),
        0,
        null,
        null,
        planOutcome,
        plannerMs,
        verifierLabelsJson,
        retrievalMs,
        verifierMs,
        candidateCount,
        emptyReason,
        at,
        at,
      ).changes || 0;
    }
    if (changes) {
      db.prepare('DELETE FROM memory_injections WHERE at_ms < ?').run(now() - retention * DAY_MS);
      flushWal();
    }
    return changes;
  }

  /**
   * Settle ONE receipt: `delivered` or `failed`, with the carrier stage that settled it.
   * The UPDATE is guarded by `outcome = 'selected'`, so exactly one terminal outcome lands per receipt
   * — a late or repeated acknowledgement is a no-op, and an UNKNOWN receipt writes nothing at all.
   * @returns {number} rows updated (0 or 1)
   */
  function markDelivery(receiptId, outcome, carrierStage, atMs) {
    if (!isNonEmptyString(receiptId)) return 0;
    if (!TERMINAL_OUTCOMES.includes(outcome)) return 0;
    const db = usableHandle();
    if (!db) return 0;
    const at = nonNegativeInt(atMs, now());
    // A known carrier stage is kept; an absent/unknown one is '' — the honest "no stage named", never
    // inferred from the outcome and never carried through as free-form text.
    const stage = sanitizeDeliveryCarrierStage(carrierStage) || '';
    const changes = db.prepare(
      "UPDATE memory_injections SET outcome = ?, carrier_stage = ?, updated_at_ms = ? WHERE receipt_id = ? AND outcome = 'selected'",
    ).run(outcome, stage, at, receiptId).changes || 0;
    if (changes) flushWal();
    return changes;
  }

  /**
   * A page of the ledger (the read route), ordered by (at_ms, receipt_id) ascending. `limit` is
   * clamped to 1..200; the returned `next_cursor` is null when this page is the last. The three note
   * arrays are returned PARSED; a row whose JSON was truncated by an operator edit reads as [].
   */
  function listInjections({ since_ms: sinceMs = 0, cursor = null, limit = DEFAULT_LIMIT } = {}) {
    const db = usableHandle();
    if (!db) return { rows: [], next_cursor: null };
    const bound = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_LIMIT;
    const pageSize = Math.min(Math.max(bound, 1), MAX_LIMIT);
    const since = nonNegativeInt(sinceMs, 0);
    const position = decodeCursor(cursor);
    const rows = position
      ? db.prepare('SELECT * FROM memory_injections WHERE at_ms >= ? AND (at_ms > ? OR (at_ms = ? AND receipt_id > ?)) ORDER BY at_ms ASC, receipt_id ASC LIMIT ?')
        .all(since, position.atMs, position.atMs, position.receiptId, pageSize)
      : db.prepare('SELECT * FROM memory_injections WHERE at_ms >= ? ORDER BY at_ms ASC, receipt_id ASC LIMIT ?')
        .all(since, pageSize);
    const parsed = rows.map((row) => ({ ...row, note_ids: parseJsonArray(row.note_ids_json), ranks: parseJsonArray(row.ranks_json), scores: parseJsonArray(row.scores_json), provenance: parseJsonArray(row.provenance_json) }));
    const last = parsed.length === pageSize ? parsed[parsed.length - 1] : null;
    return { rows: parsed, next_cursor: last ? encodeCursor(last.at_ms, last.receipt_id) : null };
  }

  /**
   * No-repeat delivery: the DISTINCT note ids this session was already DELIVERED in the window
   * `[since_ms, until_ms)`, most recently delivered first, at most `limit` (clamped to 1..64).
   *
   * `until_ms` is ADDITIVE. Omitted or 0 means "no upper bound" — today's read, byte for
   * byte, so every existing caller is unchanged. When it is a positive integer the window is HALF-OPEN:
   * a row AT `until_ms` is EXCLUDED, a row AT `since_ms` INCLUDED. The turn route uses it to ask for
   * the notes delivered in `[compaction, turn.at_ms)` — the ids the agent already had in the current,
   * uncompacted context.
   *
   * WHAT IT READS. Only rows of the caller's own session in the `inject` arm whose outcome is the
   * terminal `delivered` — a `selected` observation (nothing was handed to the model yet), a `shadow`
   * holdout selection and a `withheld`/`failed` delivery are all NOT deliveries and are never
   * excluded. The row's own `at_ms` is the delivery time, so the ordering is
   * (at_ms DESC, receipt_id DESC) — the same total order `listInjections` pages through, read the other
   * way — and the walk stops as soon as `limit` distinct ids have been collected.
   *
   * WHERE IT RUNS. This is a READ: it deliberately does NOT run the store's ensure-on-first-write DDL
   * (that would be a write on a reader's handle). A handle with no ledger table yet — an older
   * instance, or a process that never recorded an injection — answers `[]`, exactly as
   * lib/api/agent-memory-injections.js does for the same reason.
   *
   * FAILURE POLICY. A MISSING handle or a missing ledger table is the empty answer, above. Any
   * other failure of the read PROPAGATES: the caller (lib/agent-memory-exclusions.js) turns it into one
   * closed code and an unexcluded turn, so a prompt is never failed by this read and a broken ledger is
   * never mistaken for "this session received nothing".
   * @returns {string[]} note ids, most recently delivered first (never more than `limit`)
   */
  function listDeliveredNoteIds({ session_id: sessionId = '', since_ms: sinceMs = 0, until_ms: untilMs = 0, limit = DEFAULT_DELIVERED_LIMIT } = {}) {
    const id = isNonEmptyString(sessionId) ? sessionId.slice(0, MAX_ID_CHARS) : '';
    if (!id) return [];
    const bound = Number.isFinite(Number(limit)) ? Math.trunc(Number(limit)) : DEFAULT_DELIVERED_LIMIT;
    const want = Math.min(Math.max(bound, 1), MAX_DELIVERED_LIMIT);
    const since = nonNegativeInt(sinceMs, 0);
    // 0/absent is "no upper bound" (today's behaviour); a positive integer is the EXCLUSIVE window end.
    const until = Number.isInteger(untilMs) && untilMs > 0 ? untilMs : 0;
    const db = getDb();
    // No handle, or a ledger this database has never created, is the EMPTY answer: nothing has been
    // delivered here. Any OTHER failure of the read PROPAGATES — the caller (the broker) turns it into
    // one closed code and an unexcluded turn, so a broken ledger is diagnosable instead of silent.
    if (!db || typeof db.prepare !== 'function' || !tableExists(db)) return [];
    const rows = (until > 0
      ? db.prepare(
        "SELECT note_ids_json FROM memory_injections WHERE session_id = ? AND arm = 'inject' AND outcome = 'delivered' AND at_ms >= ? AND at_ms < ? ORDER BY at_ms DESC, receipt_id DESC LIMIT ?",
      ).all(id, since, until, DELIVERED_SCAN_ROWS)
      : db.prepare(
        "SELECT note_ids_json FROM memory_injections WHERE session_id = ? AND arm = 'inject' AND outcome = 'delivered' AND at_ms >= ? ORDER BY at_ms DESC, receipt_id DESC LIMIT ?",
      ).all(id, since, DELIVERED_SCAN_ROWS));
    const seen = new Set();
    const ids = [];
    for (const row of rows) {
      for (const noteId of parseJsonArray(row.note_ids_json)) {
        if (typeof noteId !== 'string' || !noteId || seen.has(noteId)) continue;
        seen.add(noteId);
        ids.push(noteId);
        if (ids.length >= want) return ids;
      }
    }
    return ids;
  }

  return { recordInjection, markDelivery, listInjections, listDeliveredNoteIds };
}

/**
 * True only when the ledger table is present on this handle — a READ path never creates it. A probe
 * that cannot run at all is NOT the same answer as "no such table": it propagates, so a corrupt or
 * closed handle is reported by the caller instead of reading as "this session received nothing".
 */
function tableExists(db) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_injections'").get());
}

function parseJsonArray(raw) {
  try {
    const parsed = JSON.parse(String(raw == null ? '[]' : raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // expected: a row whose JSON was truncated by an operator edit reads as "no notes recorded here"
    return [];
  }
}

module.exports = {
  createMemoryInjectionsStore,
  alignNotes,
  encodeCursor,
  decodeCursor,
  shadowReceiptId,
  ARMS,
  OUTCOMES,
  TERMINAL_OUTCOMES,
  MAX_NOTES,
  MAX_LIMIT,
  MAX_SHADOW_IDS,
  MAX_PLANNER_MS,
  PLAN_OUTCOMES,
  SHADOW_RECEIPT_SUFFIX,
  DEFAULT_RETENTION_DAYS,
};
