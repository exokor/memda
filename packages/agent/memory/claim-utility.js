'use strict';

// The feedback reader.
//
// The judge ledger (`memory_judgments`) already says, per delivered note, whether it was any use. This
// module turns those verdicts into the ONE number the ranking already reads: `knowledge.confidence`,
// which is 40% of a delivered note's score (brain/knowledge-search.js: `0.6 * rrf + 0.4 * conf`). A
// note the judge has repeatedly found useless loses the confidence that keeps it in front of agents; a
// learned claim found useless is also withdrawn (`disputed` + `standing.state 'unhelpful'`); an owner
// claim or an imported file note found useless is only ever PROPOSED to the owner — this module never
// retires the owner's own words.
//
// Two steps, both idempotent:
//   claimUtility(db, {noteIds})   pure read — the ledger per note as a Wilson 95% interval
//   applyUtility({db, brain, ...}) the pass — one confidence write per note, plus the demotions above
//
// The rules, verbatim:
//   * decided  = judgment rows for the note with `relevance IS NOT NULL`, for `(receipt_id, note_id)`
//                keys where an `owner` row replaces the `model` row;
//   * relevant = `relevance IN ('relevant','partial')`;
//   * lower/upper = wilsonLower/wilsonUpper(relevant, decided) — the SAME 95% interval the claim
//                loop and the writing profile use, imported, never re-implemented;
//   * a judgment older than the note row's own `first_seen` does not count. A corrected note is a NEW
//                row id, so a revision never inherits the verdicts of the row it replaced;
//   * a stated row (the owner's own words) is NEVER re-scored;
//   * a note with fewer than MIN_JUDGED decided judgments is left exactly as it was.
//
// Every threshold is a code default: no path, id, model or name of any one install appears here.

const { wilsonLower, wilsonUpper } = require('../brain/agent-memory-claims');
const {
  agentMemoryOf, readKnowledgeNoteFacts,
} = require('../brain/knowledge-confidence');

const JUDGE_TABLE = 'memory_judgments';
/** The same floor the claim loop and the wording check use — below this a rate is noise. */
const MIN_JUDGED = 10;
/** A note whose 95% upper bound is under this has no plausible case left. */
const RETIRE_UPPER_BOUND = 0.5;
/**
 * The ceiling for EVERY re-scored note — the value the file-note importer already
 * writes (adapters/memory-file-knowledge.js). Chosen so a learned value can never cross the always-on
 * context thresholds (context/context-builder.js: preference 0.75, essential 0.85): only an owner
 * statement is above them.
 */
const CONFIDENCE_CEILING = 0.7;
const RELEVANT = new Set(['relevant', 'partial']);
/** The three learned origins. `stated` is deliberately absent: those rows are never re-scored. */
const LEARNED_ORIGINS = new Set(['measured', 'probed', 'induced']);
const CLAIM_TYPE = 'claim';
const CLAIM_LOOP_WRITER = 'claim-loop';
const ID_CHUNK = 200;

/** `sqlite_master` probe — an install whose judge has never run has no ledger, which is not an error. */
function _tableExists(db, name) {
  try {
    const row = db.prepare('SELECT name FROM sqlite_master WHERE type = ? AND name = ?').get('table', name);
    return Boolean(row);
  } catch {
    return false; // expected: a closed/unreadable handle reports no ledger rather than throwing
  }
}

function _idsOf(noteIds) {
  return [...new Set((Array.isArray(noteIds) ? noteIds : [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean))];
}

function _chunks(list) {
  const out = [];
  for (let start = 0; start < list.length; start += ID_CHUNK) out.push(list.slice(start, start + ID_CHUNK));
  return out;
}

/** ISO `first_seen` → epoch ms, or null when the row carries no usable stamp. */
function _firstSeenMs(value) {
  if (typeof value !== 'string' || !value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The judge ledger for a bounded set of notes, as `Map<noteId, {decided, relevant, lower, upper}>`.
 * A requested id with no counting judgment is absent from the map (it has no utility to report yet).
 *
 * @param {object} db a better-sqlite3 handle
 * @param {{noteIds?: string[]}} [args]
 */
function claimUtility(db, { noteIds = [] } = {}) {
  const out = new Map();
  const ids = _idsOf(noteIds);
  if (!db || typeof db.prepare !== 'function' || !ids.length) return out;
  if (!_tableExists(db, JUDGE_TABLE)) return out;

  const facts = readKnowledgeNoteFacts(db, ids);
  const floors = new Map();
  for (const [id, row] of facts) floors.set(id, _firstSeenMs(row.first_seen));

  // One surviving row per (receipt_id, note_id): an owner verdict replaces the model's for that pair.
  // Like every DECISION reader, this pools the two judging methods BY DESIGN — a
  // note the agentic judge scored and one the single judge scored are both judged evidence for a claim.
  // Only RATE readers (memory-gonogo-coverage.js, memory-report-effectiveness.js) split on judge_method.
  const picked = new Map();
  for (const chunk of _chunks(ids)) {
    const rows = db.prepare(`
      SELECT receipt_id, note_id, judge, relevance, injected_at_ms
        FROM memory_judgments
       WHERE relevance IS NOT NULL AND note_id IN (${chunk.map(() => '?').join(',')})
    `).all(...chunk);
    for (const row of rows) {
      const noteId = String(row.note_id);
      const floor = floors.has(noteId) ? floors.get(noteId) : null;
      const injectedAt = row.injected_at_ms === null || row.injected_at_ms === undefined
        ? null : Number(row.injected_at_ms);
      // Only judgments injected at or after the note row's own first_seen score it. A row with
      // no usable stamp at all is not counted either — a judgment of unknown age is not evidence.
      if (floor !== null && (injectedAt === null || !Number.isFinite(injectedAt) || injectedAt < floor)) continue;
      const key = `${String(row.receipt_id)}\n${noteId}`;
      const judge = String(row.judge || '');
      const prior = picked.get(key);
      if (prior && prior.judge === 'owner' && judge !== 'owner') continue;
      picked.set(key, { noteId, judge, relevance: String(row.relevance || '') });
    }
  }

  const tally = new Map();
  for (const entry of picked.values()) {
    const acc = tally.get(entry.noteId) || { decided: 0, relevant: 0 };
    acc.decided += 1;
    if (RELEVANT.has(entry.relevance)) acc.relevant += 1;
    tally.set(entry.noteId, acc);
  }
  for (const [noteId, acc] of tally) {
    out.set(noteId, {
      decided: acc.decided,
      relevant: acc.relevant,
      lower: wilsonLower(acc.relevant, acc.decided),
      upper: wilsonUpper(acc.relevant, acc.decided),
    });
  }
  return out;
}

/**
 * The ids the ledger has at least `min` judged rows for — a deliberate SUPERSET of the notes
 * that count rows ACROSS judging methods (a COUNT over the ledger, no `judge_method` filter) — this
 * gates a decision reader, so pooling is intended; the per-method split belongs to the rate readers.
 * `claimUtility` will end up counting (the owner-over-model replacement can only lower a note's
 * decided count), so one cheap indexed aggregate keeps the pass off a full ledger scan.
 */
function judgedNoteIds(db, min = MIN_JUDGED) {
  if (!db || typeof db.prepare !== 'function' || !_tableExists(db, JUDGE_TABLE)) return [];
  const floor = Number.isFinite(min) ? Math.max(1, Math.floor(min)) : MIN_JUDGED;
  return db.prepare(`
    SELECT note_id, COUNT(*) AS rows
      FROM memory_judgments
     WHERE relevance IS NOT NULL AND note_id != ''
     GROUP BY note_id
    HAVING rows >= ?
  `).all(floor).map((row) => String(row.note_id));
}

/** The owner-write seam: `deps.write` in tests, loops/brain-write.js in production (lazy: no cycle). */
function _defaultWrite(method, payload) {
  return require('../loops/brain-write').brainWrite(method, payload);
}

/**
 * One pass over the ledger. For every knowledge row with decided ≥ MIN_JUDGED:
 *
 *   * `origin === 'stated'` → never re-scored (the owner's own words are not weighted by a judge);
 *   * every other row → `confidence = min(lower, CONFIDENCE_CEILING)` through the owner write
 *     (`knowledgeSetConfidence`, brain/knowledge-confidence.js);
 *   * `upper < RETIRE_UPPER_BOUND` → a learned claim is withdrawn (`status 'disputed'` + standing
 *     `unhelpful`, the rest of its standing kept); a stated claim keeps its status and takes the same
 *     standing state — unless it is already `quarantined`, which is left exactly as it is (the
 *     quarantine belongs to the owner); anything else (an imported file note, a canonical note, a
 *     writing rule) is returned as a PROPOSAL. Nothing outside `confidence` is written for those.
 *
 * Nothing here ever throws for data reasons, and every write is idempotent: re-running the pass with
 * no new judgments writes no row (the store answers `changed:false` for an unchanged value).
 *
 * @param {{db?:object, brain?:object, notes?:object, now?:string, write?:Function, log?:object}} [args]
 * @returns {Promise<{rescored:string[], demoted:string[], proposals:Array<{id:string, decided:number, relevant:number}>}>}
 *   `rescored` — every note whose confidence the store accepted (`ok:true`, changed or not);
 *   `demoted`  — every note that took a usefulness action (status `disputed` for a learned claim,
 *                standing `unhelpful` for a stated one);
 *   `proposals` — the notes the owner should decide about (ids and counts only, never text).
 */
async function applyUtility({
  db = null, brain = null, notes = null, now = null, write = null, log = console,
} = {}) {
  const rescored = [];
  const demoted = [];
  const proposals = [];
  const handle = db || (brain && typeof brain.getDb === 'function' ? brain.getDb() : null);
  if (!handle || typeof handle.prepare !== 'function') return { rescored, demoted, proposals };
  const writer = typeof write === 'function' ? write : _defaultWrite;
  const claimNotes = notes || require('../brain/agent-memory-claims').createClaimNotes({
    brain,
    commit: (options) => writer('commitAgentMemory', options),
  });

  const candidateIds = judgedNoteIds(handle);
  if (!candidateIds.length) return { rescored, demoted, proposals };
  const utility = claimUtility(handle, { noteIds: candidateIds });
  const facts = readKnowledgeNoteFacts(handle, [...utility.keys()]);

  for (const [noteId, score] of utility) {
    if (score.decided < MIN_JUDGED) continue;
    const row = facts.get(noteId);
    if (!row) continue;
    const overlay = agentMemoryOf(row);
    const origin = overlay && typeof overlay.origin === 'string' ? overlay.origin : null;
    const type = overlay && typeof overlay.type === 'string' ? overlay.type : null;

    if (origin !== 'stated') {
      const result = await writer('knowledgeSetConfidence', {
        id: noteId, confidence: Math.min(score.lower, CONFIDENCE_CEILING),
      });
      if (result && result.ok === true) rescored.push(noteId);
    }

    if (!(score.upper < RETIRE_UPPER_BOUND)) continue;

    if (type === CLAIM_TYPE && LEARNED_ORIGINS.has(origin)) {
      const standing = overlay && overlay.standing && typeof overlay.standing === 'object' ? overlay.standing : {};
      const moved = claimNotes.setStatus(noteId, 'disputed');
      const kept = await claimNotes.update(
        noteId, { standing: { ...standing, state: 'unhelpful' } }, { writer: CLAIM_LOOP_WRITER },
      );
      if ((moved && moved.ok === true) || (kept && kept.ok === true)) demoted.push(noteId);
    } else if (type === CLAIM_TYPE && origin === 'stated') {
      const standing = overlay && overlay.standing && typeof overlay.standing === 'object' ? overlay.standing : {};
      // The quarantine is the owner's: a claim already waiting on a question is not re-labelled here.
      if (standing.state !== 'quarantined') {
        const kept = await claimNotes.update(
          noteId, { standing: { ...standing, state: 'unhelpful' } }, { writer: CLAIM_LOOP_WRITER },
        );
        if (kept && kept.ok === true) demoted.push(noteId);
      }
    } else {
      proposals.push({ id: noteId, decided: score.decided, relevant: score.relevant });
    }
  }
  return { rescored, demoted, proposals };
}

module.exports = {
  JUDGE_TABLE,
  MIN_JUDGED,
  RETIRE_UPPER_BOUND,
  CONFIDENCE_CEILING,
  claimUtility,
  judgedNoteIds,
  applyUtility,
};
