'use strict';

// The
// two corpora and the temp-brain substrate the replay runs over.
//
//   * SYNTHETIC (tracked): made-up `syn-*` notes, prompts and stub planner/verifier answers in a JSON
//     fixture. No real prompt or id, ever.
//   * FROZEN (private): `~/.memda/data/eval/memory-recall-set/<set_id>/`. This is the
//     thin reader for now — it parses the manifest and the JSONL rows and nothing else.
//
// NO LEAKAGE. The corpus snapshot and the judgment rows enter the temp brain CHRONOLOGICALLY:
// `advanceTo(brain, ts)` inserts only the notes with `created_at_ms <= ts` and the verdicts with
// `judged_at_ms < ts` that do not yet exist, in timestamp order. Before turn t is replayed, only the
// rows dated before t exist, so suppression never sees the verdict on t itself.

const fs = require('node:fs');
const path = require('node:path');

// The canonical note join lives in its own hub-clean leaf and is
// re-exported below, so every existing caller of `corpusNote` is untouched.
const { corpusNote } = require('./corpus-note');

const { cloneDb } = require('../../tests/helpers/temp-brain-db');
const brainModule = require('../../brain');
const { commitAgentMemory } = require('../../loops/brain-custom-writes');
const { hashSourceContent } = require('../../brain/agent-memory-evidence');

/** Read one JSON file, or null when it is absent (a thin reader, not a validator). */
function _readJson(file) {
  if (!fs.existsSync(file)) return null;
  const text = fs.readFileSync(file, 'utf8');
  return text.trim() ? JSON.parse(text) : null;
}

/** Read a JSONL file into an array of objects (blank lines skipped). */
function _readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** The tracked synthetic corpus. */
function loadSynthetic(file) {
  const data = _readJson(file) || {};
  return {
    version: data.version || 1,
    notes: Array.isArray(data.notes) ? data.notes : [],
    verdicts: Array.isArray(data.verdicts) ? data.verdicts : [],
    turns: Array.isArray(data.turns) ? data.turns : [],
  };
}

/**
 * The frozen label block → the metrics' qrels shape (`{needed, labels:{id:label}}`).
 *
 * The two corpora store their labels differently — the synthetic fixture keeps `gold:{needed,labels}` and
 * the frozen set keeps `labels:{needed:{judge,cross,blind,gold}, notes:{<id>:{judge,cross,blind,gold_label,…}}}`
 * — so this is the ONE place the two are normalized onto `metrics.scoreTurn`'s qrels. Compatibility
 * extension only: the files read, and the `turns`/`manifest`/`corpusRows`/`verdictRows` a caller
 * sees, are unchanged.
 */
function qrelsFromFrozen(turn) {
  const labels = (turn && turn.labels) || {};
  const needed = labels.needed || {};
  const notes = labels.notes && typeof labels.notes === 'object' ? labels.notes : {};
  const byId = {};
  const situation = [];
  for (const [id, note] of Object.entries(notes)) {
    const label = note && note.gold_label ? note.gold_label : (note ? note.judge : null);
    if (label) byId[id] = label;
  }
  return {
    // A turn's gold needed is in {yes,no}; `unclear` (or an unjudged turn) is excluded.
    needed: typeof needed.gold === 'string' ? needed.gold : null,
    labels: byId,
    situation_ids: situation,
  };
}

/** The private frozen set. A thin reader: no pooling, no scoring. */
function loadFrozen(dir, { split = null } = {}) {
  const manifest = _readJson(path.join(dir, 'manifest.json'));
  const corpusRows = _readJsonl(path.join(dir, 'corpus.jsonl'));
  const verdictRows = _readJsonl(path.join(dir, 'verdicts.jsonl'));
  let turns = _readJsonl(path.join(dir, 'turns.jsonl'));
  if (split && split !== 'all') turns = turns.filter((turn) => turn && turn.split === split);
  // qrels is the turn's own label block, normalized to the ONE shape the metrics read from either
  // corpus (`{needed, labels:{id:label}}`).
  const qrels = new Map();
  for (const turn of turns) {
    if (turn && turn.turn_key) qrels.set(turn.turn_key, qrelsFromFrozen(turn));
  }
  return { manifest, turns, corpusRows, verdictRows, qrels };
}

/** The corpus id → knowledge id patch: the write door mints its own uuid, the corpus owns the label. */
function _patchNoteRow(db, corpusId, writtenId, tsMs) {
  const iso = new Date(tsMs).toISOString();
  db.prepare('UPDATE knowledge SET id = ?, first_seen = ?, last_confirmed = ?, valid_from = ? WHERE id = ?')
    .run(corpusId, iso, iso, iso, writtenId);
}

/**
 * The canonical corpus-row note normaliser now lives in its own hub-clean leaf, `./corpus-note.js`
 * (the test-reach remedy: this module requires `../../brain` and `../../loops/brain-custom-writes`,
 * which reach a hub, and the study rules need ONLY this join). It is required back and re-exported
 * below, so every existing caller is untouched and the body lives in exactly ONE file.
 */

/**
 * Normalise a list of corpus rows (raw knowledge rows or canonical notes) to the canonical shape, one
 * entry per id (first occurrence wins). The dedup is what a caller that keyed its rows by id already
 * did; keeping it here means a raw `corpus.jsonl` with a repeated id cannot insert one row twice.
 */
function corpusNotes(rows) {
  const out = [];
  const seen = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const note = corpusNote(row);
    if (!note || seen.has(String(note.id))) continue;
    seen.add(String(note.id));
    out.push(note);
  }
  return out;
}

/** `EXTRACTION_METHOD` of a native memory-file row (`brain/knowledge-search.js` branch 2/3 both gate on it). */
const NATIVE_EXTRACTION_METHOD = 'memory-file';

/**
 * The state a TRANSITIONAL-AND-DATED corpus row is CREATED in — i.e. one whose stored
 * status is `superseded`/`retracted` AND whose `valid_to` parses (see `_transitionAtMs`/`_creationOverrides`).
 * A frozen row holds its state at FREEZE time, which for such a row is the state AFTER a later transition —
 * inserting that verbatim would both leak a future transition into every earlier turn (recall filters on
 * `k.status = 'active'`, `brain/knowledge-search.js` ~533) and trip the FK
 * `knowledge.superseded_by REFERENCES knowledge(id)` when the successor row is absent or created later.
 * `advanceTo` replays the transition at its own time. A transitional row with NO parseable `valid_to` keeps
 * its stored status instead (`_creationOverrides`). No threshold is introduced here; every other
 * column stays byte-identical, `metadata_json` included.
 */
const AS_OF_CREATION = Object.freeze({ status: 'active', superseded_by: null, valid_to: null });

/**
 * Insert ONE corpus row RAW — every knowledge column the frozen row carries, with
 * `metadata_json` BYTE-IDENTICAL, intersected with the temp brain's own `knowledge` schema so a row
 * carrying a column this brain predates degrades to the columns it shares rather than failing.
 *
 * WHY RAW, for EVERY frozen row and not only native ones. The corpus holds the row production
 * stored, and that row IS the fact. Re-deriving it through the write door
 * (`loops/brain-custom-writes.js#commitAgentMemory`) re-creates it under a DIFFERENT trusted writer
 * context, which (a) refuses a row that context cannot honestly claim — an agent note's door requires
 * `applies_to.surface` and an `origin` (`brain/agent-memory-writing.js#validateWritingNote`), and a
 * `summarized` rule additionally requires the summarizing job's own writer context
 * (`summarized_writer_refused`), neither of which an offline replay can impersonate — and (b) silently
 * drops the very metadata recall reads (`applies_to`, `origin`, `basis`, `routing`, `fidelity`). A
 * native row was already inserted this way: its authority is its own
 * `metadata_json.native_proof`, re-proved at recall time with NO file read
 * (`brain/agent-memory-native.js#validateStampedRow`, the SQL twin
 * `knowledge-search.js#buildStampedFilterSql` branch 3).
 *
 * READ PATH — the evidence for inserting every row this way. Admission and ranking read the
 * `knowledge` row and its `metadata_json` ONLY:
 *   * `knowledge-search.js#buildScopeFilterSql` branch 1 gates on `json_valid(metadata_json)`,
 *     `agent_memory.scope_verified = 1`, an INTEGER `agent_memory.policy_version >= 3` and the scope
 *     kind/id pair; branch 2/3 (native) gate on `native_proof`; all inside `json_extract`/`json_type`
 *     over the same column.
 *   * `buildFilters` reads `status`, `category`, `confidence` and `valid_from`/`valid_to`; the lexical
 *     leg ranks on `bm25(knowledge_fts)`, an FTS index derived from `subject`/`predicate`/`object` by
 *     trigger.
 *   * `brain/agent-memory.js#readAgentMemory` re-reads the note, its `scope`, `policy_version`,
 *     `fidelity`, `applies_to`/`origin`/`basis` (writing), `routing` and `evidence` out of
 *     `metadata_json.agent_memory`.
 *   * The only side tables the path touches are `memory_judgments` (the suppression standing,
 *     `brain/automatic-note-standing.js`, fed by the corpus's OWN verdict rows) and `knowledge` itself;
 *     the one source-evidence side read (`agent-memory-evidence.js#resolveEvidence`) belongs to a
 *     STATED note, a shape the corpus does not carry for these rows. No side-table row has to be
 *     copied, and none is invented here.
 *
 * The three transition columns are forced to their AS-OF-CREATION values (see
 * `_creationOverrides`); `advanceTo` replays the row's later transition at its own `valid_to`.
 *
 * @returns {string} the inserted note id (the corpus's own id is preserved)
 */
function _insertRawRow(brain, note) {
  const db = brain.getDb();
  const columns = new Set(db.prepare('PRAGMA table_info(knowledge)').all()
    .map((info) => info && info.name).filter(Boolean));
  const row = {};
  for (const [key, value] of Object.entries(note)) {
    // `created_at_ms` is the corpus's OWN field, not a knowledge column; an undefined value is
    // left to the schema's default rather than inserted as NULL.
    if (key === 'created_at_ms' || !columns.has(key) || value === undefined) continue;
    row[key] = value;
  }
  // The row's creation state (see `_creationOverrides`) — an as-of-creation
  // `active` row whose transition `advanceTo` replays at its own `valid_to`, or a transitional row whose
  // transition time is unknown and which keeps production's stored status.
  for (const [key, value] of Object.entries(_creationOverrides(brain, note))) {
    if (columns.has(key)) row[key] = value;
  }
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO knowledge (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map((key) => row[key]));
  return note.id;
}

/**
 * Insert ONE corpus note.
 *
 * A FROZEN row — any row that carries its own `metadata_json` (`loadFrozen`'s `corpusRows`),
 * native or agent-written — goes in RAW (see `_insertRawRow`): the stored row is the fact, so it is
 * never re-derived. The write door is kept for exactly ONE case: a canonical SYNTHETIC note
 * that carries no `metadata_json` at all — the tracked fixture (`tests/fixtures/memory-retrieval-
 * regression/corpus.json`) and the hand-written notes in the tests pass `{key, summary, body, type,
 * scope_kind}` — which still has to become a production-shaped row (scope-verified metadata, capture
 * policy, fidelity record and all). Such a note is never refused for a context a frozen row would
 * need: its shape IS the door's own. The corpus id and `created_at_ms` are patched in afterwards,
 * because the write door mints both.
 *
 * Accepts either the canonical shape (`{key, summary, body, type, scope_kind}`) or the sketch
 * (`{predicate, object}` — `predicate` is the key, `object` is the durable assertion text).
 */
async function _insertNote(brain, note) {
  if (note.extraction_method === NATIVE_EXTRACTION_METHOD) return _insertRawRow(brain, note);
  if (typeof note.metadata_json === 'string' && note.metadata_json.trim()) return _insertRawRow(brain, note);
  const tsMs = Number.isFinite(note.created_at_ms) ? note.created_at_ms : 0;
  const body = note.body || note.object || note.summary || '';
  const summary = note.summary || note.object || body.slice(0, 120);
  const key = note.key || note.predicate || note.id;
  const scopeKind = note.scope_kind || (note.scope && note.scope.kind) || 'repository';
  const scopeId = (note.scope && note.scope.id) || note.repository_id || note.session_id;
  const memory = brain.insertMemory({
    source: 'memda-chat', memory_type: 'user_message', content: body, timestamp: new Date(tsMs).toISOString(),
  });
  const row = brain.getMemory(memory.id);
  const written = await commitAgentMemory({
    action: 'remember',
    note: { key, type: note.type || 'preference', summary, body, scope: { kind: scopeKind, id: scopeId } },
    evidence: [{ source_id: memory.id, revision: hashSourceContent(row.content), role: 'user', quote: row.content }],
    context: { session_id: note.session_id || scopeId, repository_id: note.repository_id || scopeId, allow_global: true },
  });
  if (!written || written.ok !== true || !written.id) {
    throw new Error(`corpus note ${note.id} was refused by the write door: ${written && written.reason}`);
  }
  _patchNoteRow(brain.getDb(), note.id, written.id, tsMs);
  return note.id;
}

/** The suppression reader's own columns (`brain/mcp-usage-schema.js:94-120`). */
function _insertVerdict(db, verdict) {
  const judgedAtMs = Number.isFinite(verdict.judged_at_ms) ? verdict.judged_at_ms : 0;
  const noteId = verdict.note_id || '';
  db.prepare(`
    INSERT OR REPLACE INTO memory_judgments
      (receipt_id, note_id, judge, relevance, usage, needed, owner_correction, arm, rank, score,
       job_kind, judge_model, rubric_version, session_id, prompt_id, injected_at_ms, judged_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    verdict.receipt_id || `rcpt-${noteId}`,
    noteId,
    verdict.judge || 'model',
    verdict.relevance || null,
    verdict.usage || null,
    verdict.needed || null,
    verdict.owner_correction || null,
    verdict.arm || 'inject',
    Number.isSafeInteger(verdict.rank) ? verdict.rank : null,
    Number.isFinite(verdict.score) ? verdict.score : null,
    verdict.job_kind || null,
    verdict.judge_model || null,
    Number.isSafeInteger(verdict.rubric_version) ? verdict.rubric_version : 2,
    verdict.session_id || 'replay-session',
    verdict.prompt_id || 'replay-prompt',
    // The suppression reader dates a verdict by `injected_at_ms`; the corpus dates it by `judged_at_ms`.
    judgedAtMs,
    new Date(judgedAtMs).toISOString(),
  );
}

// The storage layer's own reader (same `WHERE id = ?` lookup); raw knowledge SQL stays in brain.js.
const _noteExists = (brain, id) => Boolean(brain.getKnowledge(id));
const _statusOf = (brain, id) => {
  const row = brain.getKnowledge(id);
  return row ? row.status : null;
};
const _verdictExists = (db, verdict) => Boolean(db.prepare(
  'SELECT 1 AS n FROM memory_judgments WHERE receipt_id = ? AND note_id = ? AND judge = ?',
).get(verdict.receipt_id || `rcpt-${verdict.note_id || ''}`, verdict.note_id || '', verdict.judge || 'model'));

/**
 * The instant a corpus row's recorded transition takes effect, or null when the row
 * carries none.
 *
 * A row is TRANSITIONAL when its stored status is anything but `active` — `superseded` (a correction
 * replaced it) or `retracted` (the owner stood it down). The brain stores `valid_to` as an ISO-8601 TEXT
 * column (`brain/schema.js`: `valid_to TEXT`) and its writers store `new Date().toISOString()`, so this
 * parses exactly that format — read from the corpus/brain, never guessed.
 *
 * The function has two supported input states. A transitional row carrying a parseable `valid_to`
 * is dated to that instant. Any other row — a missing, blank or unparseable `valid_to` — yields null,
 * the UNKNOWABLE as-of state: the row is then created with its stored status (`_creationOverrides`)
 * rather than hidden at an invented instant, and deliberately not at a threshold or a default date.
 */
function _transitionAtMs(note) {
  if (!note || typeof note.status !== 'string' || !note.status.trim() || note.status === 'active') return null;
  if (typeof note.valid_to !== 'string' || !note.valid_to.trim()) return null;
  const ms = Date.parse(note.valid_to);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The row's own `superseded_by`, or null when it may not be written: only a `superseded` row names a
 * successor, and the FK `knowledge.superseded_by REFERENCES knowledge(id)` rejects a target that is not in
 * the temp brain yet (or at all). A missing successor does not change recall eligibility — recall filters on
 * `status` — so the column is dropped, never the row.
 */
const _successorOrNull = (brain, note) => (note && note.status === 'superseded' && note.superseded_by
  && _noteExists(brain, String(note.superseded_by)) ? String(note.superseded_by) : null);

/**
 * The three transition columns a corpus row is CREATED with.
 *
 * (a) A TRANSITIONAL row — `superseded` or `retracted` — WITH a parseable `valid_to` is created `active`
 *     with `valid_to`/`superseded_by` cleared, and `advanceTo` replays its transition at that instant. It is
 *     therefore recallable before its own transition and never after: the chronological rule, with no
 *     leak backwards.
 * (b) A TRANSITIONAL row with NO parseable `valid_to` has an UNKNOWABLE as-of state. Forcing it `active`
 *     would make production's last known decision — a stood-down row — recallable in every turn, which is
 *     exactly the defect (before the fix, a native row with `valid_to` NULL was correctly never
 *     recallable). It is created with its STORED status instead: no instant is invented, no later replay is
 *     scheduled, and `superseded_by` keeps the row's own value only when its target is already present.
 */
function _creationOverrides(brain, note) {
  if (_transitionAtMs(note) !== null) return AS_OF_CREATION; // (a) — replayed by `advanceTo` at `valid_to`
  if (!note || typeof note.status !== 'string' || !note.status.trim() || note.status === 'active') return AS_OF_CREATION;
  return { status: note.status, superseded_by: _successorOrNull(brain, note), valid_to: note.valid_to ?? null }; // (b)
}

/**
 * Replay ONE transition — the same update `brain.js#supersedeKnowledge` makes for a
 * supersession, generalised to the row's own stored status (`superseded` or `retracted`), dated by the
 * corpus row's own `valid_to` instead of "now":
 *
 *   UPDATE knowledge SET superseded_by = ?, status = ?, valid_to = ? WHERE id = ?
 *
 * `superseded_by` is written only for a `superseded` row whose successor is already in the temp brain (see
 * `_successorOrNull`): the FK rejects the update otherwise, and a missing successor does not change recall
 * eligibility anyway (recall filters on `status`).
 */
function _replayTransition(brain, note, validTo) {
  brain.getDb().prepare('UPDATE knowledge SET superseded_by = ?, status = ?, valid_to = ? WHERE id = ?')
    .run(_successorOrNull(brain, note), note.status, validTo, note.id);
}

/**
 * Perf (semantics unchanged, see `advanceTo`): the PURE derivations of a corpus row array — the
 * canonical notes that carry a finite `created_at_ms`, ascending, and the transitional rows, ordered by
 * their `valid_to` — memoised on ARRAY IDENTITY.
 *
 * Why: `evaluate.js#replaySplit` hands the SAME `frozen.corpusRows` array to `advanceTo` once per turn,
 * and the previous implementation re-ran `corpusNotes` (a `JSON.parse` per row) plus a per-row
 * `_noteExists` (`brain.getKnowledge`) on EVERY call — O(turns × rows) per eval run, which is what put
 * `tests-integration/memory-retrieval-replay.test.js` on its 300 s integration tier. These derivations
 * are pure functions of the array, so they are computed once per array and reused. `WeakMap`, so the
 * memo is collected with the rows; a caller that passes a fresh array simply recomputes.
 */
const _noteDerivations = new WeakMap();
function _derivedNotes(rows) {
  const arr = Array.isArray(rows) ? rows : [];
  let derived = _noteDerivations.get(arr);
  if (!derived) {
    const normalised = corpusNotes(arr);
    derived = {
      // `corpusNotes` already deduped and dropped unparseable rows; this is the insert-eligible subset.
      dated: normalised
        .filter((note) => note && note.id && Number.isFinite(note.created_at_ms))
        .sort((a, b) => a.created_at_ms - b.created_at_ms),
      // `normalised.filter(...)` and `normalised.map(...)` each build a NEW array, so sorting them
      // never reorders the caller's rows.
      transitions: normalised
        .map((note) => ({ note, atMs: _transitionAtMs(note) }))
        .filter(({ atMs }) => atMs !== null)
        .sort((a, b) => a.atMs - b.atMs),
      // How far through `dated` THIS database has already inserted. Keyed on the live handle
      // (`brain.getDb()` is the module's own `db`, a NEW object after every `initDb`), so a
      // re-initialised or cloned brain starts from zero and can never inherit another brain's progress.
      watermark: new WeakMap(),
    };
    _noteDerivations.set(arr, derived);
  }
  return derived;
}

/** The pure derivations of a verdict row array — same memoisation, same reason (the eval reuses one array). */
const _verdictDerivations = new WeakMap();
function _derivedVerdicts(rows) {
  const arr = Array.isArray(rows) ? rows : [];
  let derived = _verdictDerivations.get(arr);
  if (!derived) {
    derived = {
      dated: arr
        .filter((verdict) => verdict && Number.isFinite(verdict.judged_at_ms))
        .sort((a, b) => a.judged_at_ms - b.judged_at_ms),
      watermark: new WeakMap(),
    };
    _verdictDerivations.set(arr, derived);
  }
  return derived;
}

/** How many leading entries of an ascending `dated` array satisfy `key(entry) <= tsMs` (`<` when strict). */
function _countAtOrBefore(dated, tsMs, key, strict) {
  let lo = 0;
  let hi = dated.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (strict ? key(dated[mid]) < tsMs : key(dated[mid]) <= tsMs) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The chronological insert. Everything dated at or before `ts_ms` (notes: `created_at_ms <= ts`;
 * verdicts: `judged_at_ms < ts`) that is not already present is inserted, in timestamp order.
 *
 * The notes are normalised through `corpusNote` first, so a caller may hand over the RAW
 * `corpus.jsonl` rows and still get production-shaped rows in the brain — the scope join is not the
 * caller's job.
 *
 * A TRANSITIONAL row — `superseded` or `retracted` — that carries a parseable `valid_to` is
 * inserted as of creation (`_insertRawRow`) and its transition is replayed here, at the row's own
 * `valid_to`, exactly once (`_replayTransition`) — never leaked into an earlier turn. A transitional row
 * with no parseable `valid_to` is inserted with its stored status and is never replayed.
 *
 * Perf: which rows are eligible is a pure function of the array, so it is memoised
 * (`_derivedNotes`/`_derivedVerdicts`) and each database keeps a FORWARD WATERMARK of how far it has
 * already inserted. A row is therefore existence-checked and inserted exactly ONCE — at the first call
 * whose ts reaches it — instead of on every call. The observable state is unchanged: that first call is
 * the same call (and the same row, in the same `created_at_ms` order) the old per-call scan would have
 * inserted it on, a row already in the brain is skipped either way, and existence never returns to
 * false. A later call with a SMALLER ts reaches nothing new, exactly as before.
 *
 * @param {object} brain the initialized brain module over the temp brain
 * @param {number} tsMs the turn's time
 * @param {{ notes?: Array, verdicts?: Array }} corpus
 */
async function advanceTo(brain, tsMs, { notes = [], verdicts = [] } = {}) {
  const db = brain.getDb();
  const derived = _derivedNotes(notes);
  const upper = _countAtOrBefore(derived.dated, tsMs, (note) => note.created_at_ms, false);
  const inserted = derived.watermark.get(db) || 0;
  if (upper > inserted) {
    for (let i = inserted; i < upper; i += 1) {
      const note = derived.dated[i];
      if (_noteExists(brain, note.id)) continue;
      await _insertNote(brain, note);
    }
    // Stamped only after the whole batch lands, so a throw mid-batch is retried by the next call
    // (already-inserted rows are then skipped by the existence check above).
    derived.watermark.set(db, upper);
  }
  const verdictsDerived = _derivedVerdicts(verdicts);
  const verdictUpper = _countAtOrBefore(verdictsDerived.dated, tsMs, (verdict) => verdict.judged_at_ms, true);
  const verdictsInserted = verdictsDerived.watermark.get(db) || 0;
  if (verdictUpper > verdictsInserted) {
    for (let i = verdictsInserted; i < verdictUpper; i += 1) {
      const verdict = verdictsDerived.dated[i];
      // Same rule as the note loop: never re-write a row this database already holds.
      if (_verdictExists(db, verdict)) continue;
      _insertVerdict(db, verdict);
    }
    verdictsDerived.watermark.set(db, verdictUpper);
  }
  // Rows insert AS OF CREATION (see `_insertRawRow`/`_creationOverrides`), so their
  // transitions are replayed here, in `valid_to` order, AFTER the inserts of this same call. A transitional
  // row with no parseable `valid_to` is not in this list at all: it was inserted with its stored status.
  // `transitions` is ascending, so the scan stops at the first instant still in the future. Replayed ONCE:
  // a row already in its stored status was transitioned by an earlier call; a row not present yet (created
  // after this ts) is left for the call that inserts it.
  for (const { note, atMs } of derived.transitions) {
    if (atMs > tsMs) break;
    if (!_noteExists(brain, note.id) || _statusOf(brain, note.id) === note.status) continue;
    _replayTransition(brain, note, note.valid_to);
  }
}

/**
 * Build the temp brain (a byte copy of the pre-migrated template, `tests/helpers/temp-brain-db.js#cloneDb`,
 * which refuses a live data dir) and insert the corpus up to `tsMs` (default: everything).
 *
 * @param {string} dir a fresh, disposable directory
 * @param {{ notes?: Array, verdicts?: Array, ts?: number, name?: string }} corpus
 * @returns {Promise<object>} the initialized brain module
 */
async function buildTempBrain(dir, { notes = [], verdicts = [], ts = Number.POSITIVE_INFINITY, name = 'brain.db' } = {}) {
  // `cloneDb` initializes the CANONICAL brain module on the copy (its default `brainModule`); it
  // returns `initDb`'s own value, which is not the module, so the module is what this returns.
  cloneDb(dir, { name });
  await advanceTo(brainModule, ts, { notes, verdicts });
  return brainModule;
}

module.exports = {
  loadSynthetic, loadFrozen, qrelsFromFrozen, buildTempBrain, advanceTo, corpusNote, corpusNotes,
};
