'use strict';

// Memory surface store — the data seam behind
// `GET /api/memda/memory/timeline` and `GET|POST /api/memda/memory/conflicts`.
//
// Three operations, all pure DB (no provider, no file), which is what keeps the
// owner process credential-free:
//
//   getMemoryTimeline({before_ms, limit, source, now})
//     The one honest timeline ordering. `memories.timestamp` is TEXT and some
//     live rows are not ISO (RFC-2822, local formats), so ORDER BY timestamp
//     DESC is wrong for them; migration 89's `occurred_at_ms INTEGER` (with
//     idx_memories_occurred) plus its backfill is the ordering key. Rows more
//     than one day in the future are NOT the newest memory — they are things
//     that have not happened yet — so they come back in `upcoming`
//     (ascending, first page only), never at the top of `rows`.
//
//   listMemoryConflicts({limit, offset})
//     Pending `pending_questions` of type 'contradiction' (written by
//     extraction/consolidation.js `_conflictQuestion`), newest first, each
//     joined to the two knowledge rows the owner must choose between: the OLD
//     candidate row by id, and the NEW entry by its exact triple — the ADD the
//     consolidator committed alongside the question. The context carries only
//     the triple, never the new row's id, so the join is by
//     (subject, predicate, object) + status='active' + newest creation.
//
//   resolveMemoryConflicts({ids|all, resolution})
//     The bulk verdict. One transaction per page of ids (500 for `all:true`,
//     so a brain with many pending questions never holds one unbounded write
//     transaction), and every answered question is answered through
//     brain.answerQuestion, so the digest/audit trail stays the single story.
//
// Raw `FROM memories` / `FROM pending_questions` SQL stays in a storage module,
// exactly like brain/chat-thread-store.js and brain/knowledge-upsert.js. Built
// as a factory over the brain functions it needs (knowledge-upsert.js is the
// precedent) so the supersede/retract/answer transitions keep their shadow
// writes, audit log lines and brain events.

const DAY_MS = 86_400_000;
const TIMELINE_LIMIT_DEFAULT = 100;
const TIMELINE_LIMIT_MAX = 200;
const UPCOMING_LIMIT = 20;
const CONTENT_MAX = 500;
const CONFLICT_LIMIT_DEFAULT = 100;
const CONFLICT_LIMIT_MAX = 500;
const ALL_PAGE_SIZE = 500;
const RESOLUTIONS = Object.freeze(['keep_newer', 'keep_older', 'dismiss']);

function invalid(message, code = 'invalid_memory_conflicts') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireDb(db) {
  if (!db || typeof db.prepare !== 'function') {
    throw invalid('a better-sqlite3 handle is required', 'invalid_memory_store_db');
  }
  return db;
}

function clampLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(1, Math.trunc(n)));
}

function clampOffset(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.trunc(n));
}

// Server-side truncation: the timeline is a scannable list, not a document
// reader, and a single 40 KB memory body must not dominate the page.
function truncate(value, max) {
  const text = value == null ? '' : String(value);
  return text.length > max ? text.slice(0, max) : text;
}

function memoryRow(row) {
  return {
    id: row.id,
    source: row.source,
    content: truncate(row.content, CONTENT_MAX),
    occurred_at_ms: Number(row.occurred_at_ms),
    timestamp: row.timestamp,
  };
}

/**
 * One page of `memories` ordered by the integer `occurred_at_ms`.
 *
 * `before_ms` is an EXCLUSIVE cursor on `occurred_at_ms` and `next_before_ms`
 * is the last row's value whenever the page came back full, so the client can
 * walk the whole table with one integer and no OFFSET. Rows with a NULL
 * `occurred_at_ms` (the ≤32 whose TEXT timestamp no parser understood) are
 * excluded: they have no position on a timeline.
 *
 * `now` is injectable so a test can pin the one-day upcoming horizon.
 */
function getMemoryTimeline(db, { before_ms, limit, source, now } = {}) {
  const handle = requireDb(db);
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const horizon = nowMs + DAY_MS;
  const lim = clampLimit(limit, TIMELINE_LIMIT_DEFAULT, TIMELINE_LIMIT_MAX);
  const cursor = before_ms === null || before_ms === undefined || before_ms === ''
    ? null
    : Number(before_ms);
  const hasCursor = cursor !== null && Number.isFinite(cursor);
  const sourceFilter = source === null || source === undefined || source === '' ? null : String(source);

  const conditions = ['occurred_at_ms IS NOT NULL', 'occurred_at_ms <= ?'];
  const values = [horizon];
  if (sourceFilter) { conditions.push('source = ?'); values.push(sourceFilter); }
  if (hasCursor) { conditions.push('occurred_at_ms < ?'); values.push(cursor); }

  const rows = handle.prepare(`
    SELECT id, source, content, occurred_at_ms, timestamp
      FROM memories
     WHERE ${conditions.join(' AND ')}
     ORDER BY occurred_at_ms DESC, id DESC
     LIMIT ?
  `).all(...values, lim).map(memoryRow);

  let upcoming = [];
  // `upcoming` answers "what is scheduled ahead?" — a different question from
  // "what happened?" — so it appears only on the first page, where the reader
  // is looking at the present.
  if (!hasCursor) {
    const upcomingConditions = ['occurred_at_ms IS NOT NULL', 'occurred_at_ms > ?'];
    const upcomingValues = [horizon];
    if (sourceFilter) { upcomingConditions.push('source = ?'); upcomingValues.push(sourceFilter); }
    upcoming = handle.prepare(`
      SELECT id, source, content, occurred_at_ms, timestamp
        FROM memories
       WHERE ${upcomingConditions.join(' AND ')}
       ORDER BY occurred_at_ms ASC, id ASC
       LIMIT ?
    `).all(...upcomingValues, UPCOMING_LIMIT).map(memoryRow);
  }

  const next_before_ms = rows.length === lim ? rows[rows.length - 1].occurred_at_ms : null;
  return { rows, upcoming, next_before_ms };
}

function parseConflictContext(question) {
  let parsed = question ? question.context : null;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = null; /* expected: a legacy/hand-written question whose context is not JSON has no joinable pair; it is reported as stale by resolveMemoryConflicts instead of throwing */ }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const oldId = parsed.old_id == null ? null : String(parsed.old_id);
  const entry = parsed.new_entry && typeof parsed.new_entry === 'object' ? parsed.new_entry : null;
  if (!oldId || !entry) return null;
  return {
    oldId,
    entry: {
      subject: entry.subject == null ? '' : String(entry.subject),
      predicate: entry.predicate == null ? '' : String(entry.predicate),
      object: entry.object == null ? '' : String(entry.object),
    },
  };
}

// `knowledge` has no created_at column; `first_seen` IS its creation instant
// (insertKnowledge writes `now` into first_seen and last_confirmed), so the
// contract's `created_at` is projected from it.
function knowledgeRef(row) {
  if (!row) return null;
  return {
    id: row.id,
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    confidence: row.confidence == null ? null : Number(row.confidence),
    created_at: row.first_seen == null ? null : row.first_seen,
    status: row.status,
  };
}

function findKnowledgeById(handle, id) {
  return handle.prepare('SELECT * FROM knowledge WHERE id = ?').get(String(id)) || null;
}

/**
 * The row the consolidator ADDed next to the question. The context carries the
 * triple, not the id, so this is the identity rule: same subject/predicate/
 * object, still active, not the old row, newest first (insert order is the
 * tie-break because `first_seen` is millisecond ISO and a fixture can insert
 * two rows inside the same millisecond).
 */
function findNewKnowledgeRow(handle, entry, oldId) {
  return handle.prepare(`
    SELECT *, rowid AS _rowid
      FROM knowledge
     WHERE subject = ? AND predicate = ? AND object = ? AND status = 'active' AND id <> ?
     ORDER BY first_seen DESC, _rowid DESC
     LIMIT 1
  `).get(entry.subject, entry.predicate, entry.object, oldId) || null;
}

function conflictPair(handle, question) {
  const parsed = parseConflictContext(question);
  return {
    parsed,
    oldRow: parsed ? findKnowledgeById(handle, parsed.oldId) : null,
    newRow: parsed ? findNewKnowledgeRow(handle, parsed.entry, parsed.oldId) : null,
  };
}

/**
 * Pending contradiction questions, newest first, each with the two knowledge
 * rows side by side. `total` is the whole pending population, not the page, so
 * the view can say "showing 100 of 2,619".
 */
function listMemoryConflicts(db, { limit, offset } = {}) {
  const handle = requireDb(db);
  const lim = clampLimit(limit, CONFLICT_LIMIT_DEFAULT, CONFLICT_LIMIT_MAX);
  const off = clampOffset(offset);
  const where = "status = 'pending' AND question_type = 'contradiction'";
  const total = handle.prepare(`SELECT count(*) AS c FROM pending_questions WHERE ${where}`).get().c || 0;
  const questions = handle.prepare(`
    SELECT * FROM pending_questions
     WHERE ${where}
     ORDER BY created_at DESC, rowid DESC
     LIMIT ? OFFSET ?
  `).all(lim, off);
  const rows = questions.map((question) => {
    const pair = conflictPair(handle, question);
    return {
      id: question.id,
      question: question.question,
      created_at: question.created_at,
      old: knowledgeRef(pair.oldRow),
      new: knowledgeRef(pair.newRow),
    };
  });
  return { rows, total };
}

// Why a question cannot be resolved into a knowledge change. Named so the
// answer text tells the owner which row moved under them.
function stalenessReason(pair) {
  if (!pair.parsed) return 'the question carries no old/new context';
  if (!pair.oldRow) return `knowledge row ${pair.parsed.oldId} is missing`;
  if (!pair.newRow) return 'the new candidate row is missing';
  if (pair.oldRow.status !== 'active') return `knowledge row ${pair.parsed.oldId} is ${pair.oldRow.status}`;
  if (pair.newRow.status !== 'active') return `the new candidate row is ${pair.newRow.status}`;
  return null;
}

function answerText(resolution, pair) {
  if (resolution === 'keep_newer') return `keep_newer: superseded ${pair.oldRow.id} with ${pair.newRow.id}`;
  if (resolution === 'keep_older') return `keep_older: retracted ${pair.newRow.id}; ${pair.oldRow.id} stays active`;
  return 'dismiss: no knowledge change';
}

/**
 * One question. Returns 'resolved' | 'skipped' | 'unknown'.
 *
 * A stale question is still ANSWERED — with `stale: <reason>` and
 * resolution_type 'dismissed' — so it leaves the pending set instead of being
 * asked forever; it just is not counted as resolved, because no knowledge row
 * moved.
 */
function resolveOneQuestion(handle, id, resolution, deps) {
  const question = handle.prepare('SELECT * FROM pending_questions WHERE id = ?').get(String(id));
  if (!question) return 'unknown';
  if (question.question_type !== 'contradiction') return 'skipped';
  if (question.status !== 'pending') return 'skipped';

  const pair = conflictPair(handle, question);
  const stale = stalenessReason(pair);
  if (stale) {
    deps.answerQuestion(question.id, { answer: `stale: ${stale}`, resolution_type: 'dismissed' });
    return 'skipped';
  }

  if (resolution === 'keep_newer') deps.supersedeKnowledge(pair.oldRow.id, pair.newRow.id);
  else if (resolution === 'keep_older') deps.updateKnowledgeStatus(pair.newRow.id, 'retracted');
  // dismiss: the knowledge graph is deliberately untouched — silence is not a
  // verdict about the fact, only about the question.
  deps.answerQuestion(question.id, {
    answer: answerText(resolution, pair),
    resolution_type: resolution === 'dismiss' ? 'dismissed' : 'answered',
  });
  return 'resolved';
}

// One transaction per page. The caller (resolveMemoryConflicts) owns the page
// size, so `all:true` over many pending questions commits in several pages
// instead of holding one write transaction for the whole sweep.
function resolvePage(handle, ids, resolution, deps) {
  const run = handle.transaction(() => {
    let resolved = 0;
    let skipped = 0;
    for (const id of ids) {
      const outcome = resolveOneQuestion(handle, id, resolution, deps);
      if (outcome === 'resolved') resolved += 1;
      else if (outcome === 'skipped') skipped += 1;
    }
    return { resolved, skipped };
  });
  return run();
}

// The public entry points, closed over the brain functions they call. A write
// is a SEQUENCE (supersede/retract + answer) with validation that must run
// outside it, so it is built here rather than as a bare (db, …) function:
//
//   {ids: [...]}          exactly those questions
//   {all: true}           every pending contradiction, in pages of 500
//   resolution            'keep_newer' | 'keep_older' | 'dismiss'
//   -> {resolved, skipped}
//
// Validation is the route's 400: an unknown resolution, or neither `ids` nor
// `all:true`.
function createMemorySurfaceStoreModule({ getDb, supersedeKnowledge, updateKnowledgeStatus, answerQuestion }) {
  if (typeof getDb !== 'function') throw invalid('getDb is required', 'invalid_memory_store_db');
  const deps = {
    supersedeKnowledge: (oldId, newId) => supersedeKnowledge(oldId, newId),
    updateKnowledgeStatus: (id, status) => updateKnowledgeStatus(id, status),
    answerQuestion: (id, input) => answerQuestion(id, input),
  };

  function resolveAll(handle, resolution) {
    let resolved = 0;
    let skipped = 0;
    for (;;) {
      const page = handle.prepare(`
        SELECT id FROM pending_questions
         WHERE status = 'pending' AND question_type = 'contradiction'
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?
      `).all(ALL_PAGE_SIZE).map((row) => row.id);
      if (page.length === 0) break;
      const outcome = resolvePage(handle, page, resolution, deps);
      resolved += outcome.resolved;
      skipped += outcome.skipped;
      // Every row in the page is answered inside the transaction, so the next
      // SELECT cannot return them again; a page that moved nothing would spin
      // forever, so it stops the sweep instead.
      if (outcome.resolved + outcome.skipped === 0 || page.length < ALL_PAGE_SIZE) break;
    }
    return { resolved, skipped };
  }

  return {
    getMemoryTimeline: (options) => getMemoryTimeline(getDb(), options),
    listMemoryConflicts: (options) => listMemoryConflicts(getDb(), options),
    resolveMemoryConflicts: (input = {}) => {
      const handle = requireDb(getDb());
      const body = input && typeof input === 'object' ? input : {};
      const resolution = body.resolution == null ? '' : String(body.resolution);
      if (!RESOLUTIONS.includes(resolution)) {
        throw invalid(`resolution must be one of ${RESOLUTIONS.join(', ')}`, 'invalid_memory_conflict_resolution');
      }
      const all = body.all === true;
      const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : [];
      if (!all && ids.length === 0) {
        throw invalid('either ids[] or all:true is required', 'invalid_memory_conflict_selection');
      }
      return all ? resolveAll(handle, resolution) : resolvePage(handle, ids, resolution, deps);
    },
  };
}

module.exports = createMemorySurfaceStoreModule;
module.exports.getMemoryTimeline = getMemoryTimeline;
module.exports.listMemoryConflicts = listMemoryConflicts;
