'use strict';

// The daily `writing-rules` job.
//
// WHAT IT DOES. Once a day, for each surface (`chat`, `email`, `text`, `document` — the pair
// surfaces ARE the rule surfaces, `lib/exemplar-text.js`), it measures the owner's
// own text of that surface, asks ONE model call to write the rules the measurement implies, and asks
// a second model call to maintain the stored set (add / keep / update / merge / same_as_stated /
// removed). CODE decides what is stored: every candidate must pass `validateSummarizedBasis`
// (brain/agent-memory-writing.js) over its own basis, and every rewritten text goes through the same
// check before it is applied. Nothing is ever deleted, and no rule with origin `stated` is ever
// touched.
//
// THE POPULATION. `ownerRowsForSurface` reads the owner's own rows of one surface, cleaned
// with the ONE cleaner (`lib/exemplar-text.js`), newest SCAN_LIMIT (2000, voice-band.js:33), and
// excludes the owner's Slack self-conversation (`memory/voice-rows.js` resolveSelfDmChannel) and the
// rows that came from an agent draft — today the `accepted_final` examples the accepted-finals path
// writes (memory/accepted-finals.js:447). The rule that is stored records that population.
//
// HOW IT REACHES THE WRITE OWNER. The note writes ride `brainWrite('commitAgentMemory', …)`
// (loops/brain-write.js), the two status transitions ride the `writingRuleSupersedeInto` /
// `writingRuleSetShown` entries now registered in loops/brain-custom-writes.js, and the checkpoints
// ride the same `setKv` path the other writing jobs use. Model calls ride `completeForRole` with the
// task the profile learner uses (`writing-profile`); tests inject `complete`.
//
// THE MEASURE STEP. It
// is its own module, `memory/writing-measure-rules.js`: a measure rule is keyed by ONE measure
// (`writing/<surface>/measure/<name>`), every run re-proves the live rules against today's table with
// no model call, the model is asked only about the measures nothing holds, and a legacy grouped rule
// is superseded once each of its measures is held or declined at today's row, at least one held.
// `_runSurface` runs the step in that order. In
// `maintainRules` the measure path is CODE: a single-measure candidate is updated in place (key-twin)
// or, with no twin, added directly — never judged by the maintenance model — so a text that happens to
// equal another rule's summary can never strand its measure; only WORDING candidates reach the model.
//
// This job keeps its
// name, descriptor, schedule, rows and steps, and now shares the harness PRIMITIVES with the daily
// claim loop (`memory/claim-harness.js` — the one checkpoint encoding/comparison, the one "restates an
// owner rule" decision, the one run-record shape). The lead's scope ruling — a full port of these
// steps into `runClaimLoop` is OUT OF SCOPE — is recorded in that module's header.

const brain = require('../brain');
const { brainWrite } = require('../loops/brain-write');
const { DAY_MS } = require('../lib/source-freshness');
const {
  cleanExemplarText, surfaceFamily,
} = require('../lib/exemplar-text');
const { computeWritingMeasures, measureTable } = require('../lib/writing-measures');
const { resolveSelfDmChannel } = require('./voice-rows');
const { maintainNotes } = require('./note-maintenance');
// The ONE definition of the rule-surface predicate and the surface read, MOVED out
// of this module into memory/owner-rows.js (see the note above `ownerRowsForSurface`).
const {
  selectOwnerSurfaceRows, pairSurfacesOf, ownerEvidenceResolver, normalizeEvidenceRef, provedOwnerSource,
  findSessionProjectionEvidence,
} = require('./owner-rows');
const {
  createWritingNotes, derivedKey, validateSummarizedBasis, measureKey, wordingKey,
  WRITING_RULES_JOB: JOB_WRITER, SURFACES,
} = require('../brain/agent-memory-writing');
// The measure step is its own module — `SUMMARIZE_PROMPT`, the one
// measure per rule, the re-proof, the open measures, the candidates and the legacy retirement. It is a
// LEAF (it never requires this module), so the job imports it, not the other way round.
const {
  SUMMARIZE_PROMPT, summarizeMessages, measureCandidates, measureRuleOf, heldMeasures,
  reproveMeasureRules, openMeasures, retireLegacyMeasureRules, emptyMeasureReasons,
} = require('./writing-measure-rules');
// The ONE renderer of a surface's rules is
// `memory/writing-pack.js#renderedWritingRules`, which the harness now runs itself over the rule VIEWS
// this job hands it (`profileRules`) — never a second ordering or a second line format here. This job
// only needs the renderer's own emptiness test, which is `writingRuleEntries`.
const { writingRuleEntries } = require('../context/agent-memory-briefing');
// The harness primitives this job SHARES with the daily claim loop — the one kv
// checkpoint encoding/comparison, the one "a learned statement restates an owner statement" decision
// and the one run-record shape. The job's own name, descriptor, schedule, rows and steps are unchanged
// (the lead's scope ruling is recorded in that module's header).
const {
  readCheckpoint, checkpointUnchanged, writeCheckpoint, restatesStated, runRecord,
} = require('./claim-harness');
// The serve gate. The record lives in ONE leaf module
// (`memory/writing-serve.js`) that the pack ALSO reads — so the two never require each other — and
// the job writes it here, BEFORE the recorded eval, so the eval measures the served set.
const {
  readServeRecord, writeServeRecord, learnedRulesFingerprint, servedRuleFilter,
} = require('./writing-serve');

const WRITING_RULES_JOB = 'writing-rules';
const CHECKPOINT_PREFIX = 'writing-rules:input:';
const LAST_RUN_KEY = 'writing-rules:last_run';
// The measures the model was asked about and returned no valid rule for, per surface,
// as `{ name: {p10, p50, p90} }`. A measure is not asked again until its row differs.
const DECLINED_PREFIX = 'writing-rules:declined:';

// The two reads are bounded exactly like voice-band.js's corpus read (newest 2,000 rows).
const SCAN_LIMIT = 2000;
// The removed-rule list a maintenance call is shown is bounded; newest first.
const REMOVED_LIMIT = 50;
// Floors, restated from brain/agent-memory-writing.js (MIN_CORPUS_ROWS = voice-band.js:36).
const MIN_CORPUS_ROWS = 50;
// The wording step's own floors (writing-profile.js:46-47).
const MIN_TRAIN_PAIRS = 60;
const MIN_HELDOUT_PAIRS = 20;
// The agent-draft stamp the accepted-finals path writes (memory/accepted-finals.js:447).
const ACCEPTED_FINAL = 'accepted_final';
const VOICE_SOURCE = 'memda-writing';
const PAIR_TYPE = 'writing_pair';
const EXEMPLAR_TYPE = 'writing_exemplar';
// The two stores the migration pass reads. `writing_rule` rows whose quote a
// retained owner prompt still proves become stated notes; `writing_profile` rows are counted and left
// in place (the job re-derives learned rules). The pass is PER ROW and
// idempotent on EVERY daily run (no run-once stamp — that stranded a row whose quote only became
// provable later); the note store's own derived key makes a repeat a no-op, and nothing is deleted.
const RULE_TYPE = 'writing_rule';
const PROFILE_TYPE = 'writing_profile';
// The old rows carried no surface, so they governed every surface: that is the note store's `all`.
const SURFACE_ALL = 'all';
// A migration pass reads the newest 200 rows of each store on every daily run (bounded, newest first).
const MIGRATION_ROW_LIMIT = 200;
// The job runs daily and off the boot path; 30 min, unique among the voice loop's delays.
const START_DELAY_MS = 30 * 60 * 1000;
const MAX_REPLY_TOKENS = 2048;
const ONE_LINE_RE = /\s+/g;

// Verbatim: the maintenance instruction.
const MAINTAIN_PROMPT =
  'EXISTING lists the rules already stored for how one person writes one kind of text; each has an id '
  + 'and an origin. REMOVED lists rules this person deleted. CANDIDATES lists rules proposed from their '
  + 'latest text. For each candidate return one operation: "add" (no existing or removed rule says it), '
  + '"keep" (an existing rule already says it; name it), "update" (an existing rule says it less '
  + 'accurately; name it and give the new text), "merge" (two or more existing rules and this candidate '
  + 'say one thing; name them and give the one text), "same_as_stated" (an existing rule with origin '
  + 'stated already says it; name it), or "removed" (a removed rule says it; name it). Never change the '
  + 'text of a rule with origin stated. Return ONLY JSON: [{"candidate": number, "op": string, '
  + '"targets": [string], "summary": string, "how_to_apply": string}].';

function _oneLine(value) {
  return String(value === null || value === undefined ? '' : value).replace(ONE_LINE_RE, ' ').trim();
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function _parseMetadata(value) {
  if (value && typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(String(value ?? ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    // expected: a legacy/unparsable metadata blob is not a row's fact; the row is skipped, never guessed
    return null;
  }
}

// ── the model seam ────────────────────────────────────────────────────────────────────────────────
/** `completeForRole` for the task the profile learner uses; the resolved model is recorded on it. */
function defaultComplete({ brainDb } = {}) {
  const seam = async (messages, { maxTokens } = {}) => {
    const { completeForRole } = require('../llm/model-roles');
    const result = await completeForRole({
      // The role resolver reads a brain MODULE, never this file's raw sqlite handle.
      brain, task: 'writing-profile', messages, maxTokens,
    });
    seam.model = typeof result?.model === 'string' && result.model ? result.model : null;
    return result?.content || '';
  };
  seam.model = null;
  return seam;
}

/** The default kv shim: the same read/write pair the other writing jobs use. */
function defaultKvStore() {
  return { getKv: (key) => brain.getKv(key), setKv: (key, value) => brainWrite('setKv', key, value) };
}

// ── the shared kv primitives ───────────────────────────────────────────────────────────
// The read/write pair used to be restated here (`_readKv`/`_writeKv`/`_readJsonKv`); it is the same
// encoding the claim loop uses, so the ONE copy lives in `memory/claim-harness.js`. Each call site
// passes this job's own log label, so a failed checkpoint write still says `[writing-rules] …`.

// ── the population ─────────────────────────────────────────────────────────────────────────
// The surface predicate and the read that used to be RESTATED here now have
// ONE definition, `memory/owner-rows.js#ruleSurfacePredicate` / `#selectOwnerSurfaceRows` (the module
// the pack's own `surfaceSourceFilter`/`selectOwnerRows` moved to). The job's own post-filter below —
// the agent-drafted exclusion, the self-DM exclusion, the document authorship test and the cleaner —
// is unchanged and stays here; only the SQL moved.

function _isAgentDrafted(row) {
  const meta = _parseMetadata(row.metadata) || {};
  if (String(meta.origin || '') === ACCEPTED_FINAL) return true;
  // The reverse pointer: an accepted_final example names the owner row it was cut from.
  const ref = String(meta.evidence_ref || '');
  return /^memory:/.test(ref) && ref.slice('memory:'.length) === String(row.id);
}

/**
 * The owner's own text of one surface, and the population the rule will carry.
 *
 * @param {object} db a brain handle
 * @param {'chat'|'email'|'document'} surface
 * @returns {{texts:string[], population:object, newest_at:string|null}}
 */
function ownerRowsForSurface(db, surface) {
  const empty = {
    texts: [],
    population: { surface, rows: 0, from: null, to: null, excluded_agent_drafted: 0, exclusion: 'exemplar_only' },
    newest_at: null,
  };
  if (!db || typeof db.prepare !== 'function') return empty;

  // The one definition of the read (owner-rows.js). A surface no rule can govern has no family, and
  // this job measures nothing for it — exactly as the missing predicate did before.
  const { family, rows } = selectOwnerSurfaceRows(db, surface, SCAN_LIMIT);
  if (!family) return empty;

  const selfDm = surface === 'chat' ? resolveSelfDmChannel(db) : null;
  const texts = [];
  const stamps = [];
  let excluded = 0;
  for (const row of rows) {
    if (_isAgentDrafted(row)) {
      excluded += 1;
      continue;
    }
    if (String(row.source || '') === VOICE_SOURCE) continue; // an exemplar row that is not stamped
    if (selfDm && String(row.source_channel || '') === selfDm) continue; // instruction, never voice
    if (surface === 'document') {
      const meta = _parseMetadata(row.metadata) || {};
      if (String(meta.authorship || '') !== 'solo') continue;
    } else if (surface === 'chat' && String(row.source || '') !== 'slack') {
      continue;
    }
    const text = cleanExemplarText(row.content);
    if (!text) continue;
    texts.push(text);
    if (typeof row.timestamp === 'string' && row.timestamp) stamps.push(row.timestamp);
  }
  stamps.sort();
  return {
    texts,
    population: {
      surface,
      rows: texts.length,
      from: stamps.length ? stamps[0] : null,
      to: stamps.length ? stamps[stamps.length - 1] : null,
      excluded_agent_drafted: excluded,
      exclusion: 'exemplar_only',
    },
    newest_at: stamps.length ? stamps[stamps.length - 1] : null,
  };
}

// ── the per-row migration of the pre-existing rows ────────────────────────────────────────────────
// Before this package a rule lived as a `writing_rule` MEMORY row (proved by its own
// `metadata.evidence_quote`/`evidence_ref`) and "how the owner writes" as a `writing_profile` row.
// With the note store ON neither is read any more, so this pass carries what it can PROVE into the
// note store: a `writing_rule` row whose quote a RETAINED owner prompt still proves — through the SAME
// shared lookup and the SAME strict resolver the two write doors use
// (`writing-rule-tool.js#proveQuote`) — becomes a stated note written through the SAME builder
// (`#writeStatedNote`), so a migrated rule is one row written one way.
//
// PER ROW, IDEMPOTENT, EVERY RUN. There is NO run-once stamp: a row whose quote only becomes
// provable AFTER an earlier run (the phase-ordering the first pass could not see) is migrated by the
// next run. The note store's own derived key makes a repeat of an already-migrated row a no-op
// (`changed: false`), which is counted as `rules_already`, so the pass can run on every daily run and
// converge.
//
// NOTHING IS DELETED. A row whose quote no longer proves (or never did) is left where it is and
// COUNTED (`rules_unproved`); an owner-removed row is counted (`rules_revoked`); a write the store
// refuses is counted (`rules_refused`); and a `writing_profile` row is counted (`profiles_left`) and
// left for the job's own learner — a stated rule is the owner's own words, and a learned profile is
// not.

/** The stored old rows of one type, newest first (a bounded read, never a scan of the whole store). */
function _oldRowsOfType(db, memoryType, limit) {
  try {
    return db.prepare(
      `SELECT id, content, timestamp, metadata FROM memories
        WHERE source = ? AND memory_type = ?
        ORDER BY timestamp DESC LIMIT ?`,
    ).all(VOICE_SOURCE, memoryType, limit);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no old rows to migrate
    return [];
  }
}

/**
 * The per-row, idempotent migration of the old rule store into the note store. Runs on
 * every daily job; a repeat migrates nothing (`rules_already`) and a newly-provable row is picked up
 * on the next run.
 *
 * @param {{db?:object|null, notes?:object|null, log?:object}} [args]
 * @returns {Promise<{rules_migrated:number, rules_already:number, rules_unproved:number,
 *   rules_revoked:number, rules_refused:number, profiles_left:number}>}
 */
async function migrateOldRules({ db = null, notes = null, log = console } = {}) {
  const handle = db || brain.getDb();
  const none = {
    rules_migrated: 0, rules_already: 0, rules_unproved: 0,
    rules_revoked: 0, rules_refused: 0, profiles_left: 0,
  };
  if (!handle || typeof handle.prepare !== 'function') return none;

  const facade = notes || createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
  // LAZY: the proof/locate helper and the one stated-rule writer (memory/writing-rule-tool.js), so a
  // migrated rule cannot be written a second way.
  const ruleTool = require('./writing-rule-tool');

  let rulesMigrated = 0;
  let rulesAlready = 0;
  let rulesUnproved = 0;
  let rulesRevoked = 0;
  let rulesRefused = 0;
  for (const row of _oldRowsOfType(handle, RULE_TYPE, MIGRATION_ROW_LIMIT)) {
    const meta = _parseMetadata(row.metadata) || {};
    // An owner-REMOVED rule is not resurrected: the owner took it away on purpose and the store would
    // refuse the write for good. Counted, never silently skipped.
    if (meta.revoked_at) {
      rulesRevoked += 1;
      continue;
    }
    const quote = typeof meta.evidence_quote === 'string' ? meta.evidence_quote.trim() : '';
    // The old row carried no surface, so it governed every surface — the note store's `all`.
    const found = ruleTool.proveQuote({
      quote, ref: meta.evidence_ref, session: meta.session_id, db: handle,
    });
    if (!found) {
      rulesUnproved += 1;
      continue;
    }
    // The old row's own `avoid` phrases ride the migrated note (the store keeps only the ones
    // the owner's paragraph actually contains; the rest are dropped and reported as `avoid_dropped`).
    const avoid = Array.isArray(meta.avoid) ? meta.avoid : null;
    let written = null;
    let threw = false;
    try {
      // The write context is the OLD row's own CTM session (the store binds a projection reference to
      // the caller's session), never a fabricated one.
      written = await ruleTool.writeStatedNote({
        ...found, surface: SURFACE_ALL, sessionId: String(meta.session_id || '').trim(), notes: facade, avoid,
      });
    } catch (err) {
      // REPORT: a THROWING write leaves THIS row where it was (nothing is lost) and is reported, never
      // fatal to the pass — the remaining rows are still migrated and the counters still written. The
      // row is counted `rules_refused` and retried on the next run (there is no stamp to clear).
      if (log && typeof log.warn === 'function') {
        log.warn(`[writing-rules] migration write failed: ${err && err.message ? err.message : err}`);
      }
      threw = true;
    }
    if (threw || !(written && written.ok === true)) {
      rulesRefused += 1;
      continue;
    }
    if (written.changed === false) {
      // The note store already holds this rule (its own derived key replayed) — nothing was created.
      rulesAlready += 1;
      continue;
    }
    rulesMigrated += 1;
  }

  const profilesLeft = _oldRowsOfType(handle, PROFILE_TYPE, MIGRATION_ROW_LIMIT).length;
  return {
    rules_migrated: rulesMigrated,
    rules_already: rulesAlready,
    rules_unproved: rulesUnproved,
    rules_revoked: rulesRevoked,
    rules_refused: rulesRefused,
    profiles_left: profilesLeft,
  };
}

// ── the surface's pairs (step 4) ──────────────────────────────────────────────────────────────────
// A pair row records the SURFACE it was built as (`metadata.surface`, writing-pairs.js) and the source
// row it came from (`metadata.source_memory_id`). Both the build and this read resolve a pair's
// surface through the ONE definition (`lib/exemplar-text.js pairSurfaceOf`), so a legacy row with no
// `metadata.surface` still resolves through its source row exactly the same way. A pair whose source
// row is gone carries no surface fact at all and is counted `other.unresolved`; `other.text` counts a
// `text` pair seen while reading ANOTHER surface (text is its own surface, so it is one of these
// reads too) — neither is a pair this surface governs.
//
// @returns {{train:object[], heldout:object[], newest_at:string|null, other:{text:number, unresolved:number}}}
function pairsForSurface(db, surface) {
  const empty = { train: [], heldout: [], newest_at: null, other: { text: 0, unresolved: 0 } };
  if (!db || typeof db.prepare !== 'function') return empty;
  let rows;
  try {
    rows = db.prepare(
      `SELECT id, content, metadata, timestamp FROM memories
        WHERE source = ? AND memory_type = ?
        ORDER BY timestamp DESC LIMIT ?`,
    ).all(VOICE_SOURCE, PAIR_TYPE, SCAN_LIMIT);
  } catch {
    // expected: a brain without the memories table (bootstrap) has no pairs
    return empty;
  }

  const live = [];
  for (const row of rows) {
    const meta = _parseMetadata(row.metadata);
    if (!meta || meta.revoked_at) continue;
    const neutral = typeof meta.neutral === 'string' ? meta.neutral.trim() : '';
    const original = String(row.content ?? '').trim();
    if (!neutral || !original) continue;
    live.push({ row, meta, original, neutral });
  }

  // The ONE resolver decides which pairs need their source row read (owner-rows.js pairSurfacesOf).
  const targets = pairSurfacesOf(db, live.map((entry) => entry.meta));

  const train = [];
  const heldout = [];
  const other = { text: 0, unresolved: 0 };
  let newest = null;
  for (let index = 0; index < live.length; index += 1) {
    const entry = live[index];
    const target = targets[index];
    if (target !== surface) {
      if (target === 'text') other.text += 1;
      else if (target === null) other.unresolved += 1;
      continue;
    }
    const pair = { id: String(entry.row.id), original: entry.original, neutral: entry.neutral };
    if (entry.meta.split === 'train') train.push(pair);
    else if (entry.meta.split === 'heldout') heldout.push(pair);
    if (typeof entry.row.timestamp === 'string' && entry.row.timestamp
      && (!newest || entry.row.timestamp > newest)) newest = entry.row.timestamp;
  }
  return { train, heldout, newest_at: newest, other };
}

// ── the measure step (step 3) ────────────────────────────────────────────────────────────────
// The measure step itself (the one rule per measure, the re-proof, the open
// measures, the one model call and the legacy retirement) lives in `memory/writing-measure-rules.js`.
// `_measureStep` below is only the ORDER the job runs it in (re-proof -> open -> candidates ->
// maintain -> retire legacy), and the block the run record carries.

// ── maintenance (steps 4-5) ─────────────────────────────────────────────────────────────────────
function _emptyOps() {
  return { add: 0, keep: 0, update: 0, merge: 0, same_as_stated: 0, owner_removed: 0 };
}

// The four ops that write a row (so a store refusal must not be counted as one).
const WRITE_OPS = new Set(['add', 'update', 'merge', 'same_as_stated']);

/**
 * The ONE "these two texts say the same thing" decision — the harness
 * `restatesStated`, which is what this job's `same_as_stated` op means and what the maintenance
 * engine's text twin (`note-maintenance.js` step (a)) compares with. The job's read is already scoped
 * to one surface, so its decision has no situation gate; the claim loop's identical decision carries
 * one (see `memory/claim-harness.js#restatesStated`).
 */
function _sameStatement(a, b) {
  return restatesStated({ candidateText: a, stated: [{ text: b }] }) !== null;
}

function _emptyFailed() {
  return { count: 0, codes: {} };
}

/** The store's own short reason code, never its text (the "no reason text" reading). */
function _reasonCode(reason) {
  const raw = typeof reason === 'string' ? reason : '';
  const safe = raw.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
  return safe || 'refused';
}

/**
 * The writing-specific maintenance caller.
 *
 * Two kinds of candidate, two paths. A MEASURE rule's identity is its measure, so a single-measure
 * candidate is handled by CODE with no model judgment: its key-twin is updated in place, and with no twin
 * it is added directly (`_applyOp({op:'add'})`) — it never reaches `maintainNotes`. Only WORDING
 * candidates go to `maintainNotes`, where the engine's free text-twin/dedupe and the model's decisions run.
 *
 * @param {{db:object, surface:string, candidates:object[], complete:Function, notes?:object,
 *   heldout?:object[], table?:object[], population?:object, nowIso?:string, model?:string,
 *   log?:object, applyOp?:Function, verifyStatement?:Function, maintain?:Function}} args
 */
async function maintainRules({
  db, surface, candidates = [], complete, notes = null, heldout = [], table = [], population = null,
  nowIso = null, model = null, log = console, applyOp = null, verifyStatement = null, maintain = null,
  sameText = null,
} = {}) {
  const facade = notes || createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
  const active = facade.listWritingNotes({ surface, statuses: ['active', 'disputed'] }).notes;
  const retracted = facade.listWritingNotes({ surface, statuses: ['retracted'] }).notes;
  const existing = active.map((note) => ({
    id: note.id,
    origin: note.origin,
    status: note.status,
    text: note.summary,
    protected: note.origin === 'stated',
    key: note.key,
    revision: note.revision,
    basis: note.basis,
  }));
  const removed = retracted.slice(0, REMOVED_LIMIT).map((note) => ({ id: note.id, text: note.summary }));
  const byId = new Map(existing.map((note) => [note.id, note]));
  // `same_as_stated`: the learned rule a candidate restates may already be superseded, so the
  // lookup reads every status of the surface, not only the live set.
  const allLearned = facade.listWritingNotes({ surface, statuses: ['active', 'disputed', 'superseded'] }).notes;
  const computedAt = typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString();

  const ops = _emptyOps();
  const failed = _emptyFailed();
  const applied = [];
  let rejected = 0;

  // A write the store refuses did not happen: the decision stops being an add/update/merge. A refusal
  // the store attributes to an owner removal counts `owner_removed`; every other refusal counts
  // `failed`, tallied by the store's short code (never its text).
  const countOutcome = (outcome) => {
    if (!outcome || outcome.ok !== false) return;
    if (WRITE_OPS.has(outcome.op)) ops[outcome.op] = Math.max(0, ops[outcome.op] - 1);
    if (outcome.reason === 'owner_removed') { ops.owner_removed += 1; return; }
    failed.count += 1;
    const code = _reasonCode(outcome.reason);
    failed.codes[code] = (failed.codes[code] || 0) + 1;
  };

  // The measure path is CODE, never a model judgment. A measure candidate whose key equals an
  // existing measure rule's key is an UPDATE with no model call (the same rule, today's numbers); one
  // with NO twin is ADDED directly (below) and never reaches `maintainNotes`. Only WORDING candidates
  // are handed to `maintainNotes`, where the model's decisions are data.
  const forEngine = [];
  for (const candidate of candidates) {
    const key = derivedKey(surface, candidate.basis, candidate.summary);
    const twin = candidate.basis && candidate.basis.kind === 'measure'
      ? existing.find((note) => note.key === key && note.origin === 'summarized')
      : null;
    if (!twin) {
      // A measure rule's identity is its MEASURE, never a model or text judgment. A single-measure
      // candidate with no twin is written DIRECTLY as an `add` through the same `_applyOp` the engine's
      // `apply` uses (the store door, `applied`, `countOutcome` and `ops.add` all behave as for an
      // engine add) and NEVER reaches `maintainNotes`. Otherwise the engine's free text twin — or a
      // model `keep` naming a legacy GROUPED rule — could "keep" the candidate against a rule of OTHER
      // measures; its own measure would then be neither held nor declined, so the legacy rule that
      // quotes it would never settle and the measure would be re-asked on every changed run.
      // Only WORDING candidates go to `maintainNotes`.
      const measures = candidate.basis && candidate.basis.kind === 'measure'
        && Array.isArray(candidate.basis.measures) ? candidate.basis.measures : null;
      if (measures && measures.length === 1) {
        ops.add += 1;
        const outcome = await _applyOp({
          op: 'add', targets: [], text: null, how_to_apply: null, basis: null,
          surface, byId, allLearned, facade, applyOp, candidate,
        });
        applied.push(outcome);
        continue;
      }
      forEngine.push(candidate);
      continue;
    }
    const check = validateSummarizedBasis({
      summary: candidate.summary, why: null, how_to_apply: candidate.how_to_apply, basis: candidate.basis,
    });
    if (!check.ok) {
      ops.keep += 1;
      rejected += 1;
      continue;
    }
    // A DISPUTED twin is shown first (the store refuses a correction of a non-active row),
    // then updated. If the update is refused, it is hidden again and the refusal counts under `failed`.
    const disputed = twin.status === 'disputed';
    if (disputed) {
      const shown = await facade.setShown(twin.id, true);
      if (shown && shown.ok === false) {
        ops.keep += 1;
        rejected += 1;
        continue;
      }
    }
    ops.update += 1;
    const outcome = await _applyOp({
      op: 'update', targets: [twin.id], text: candidate.summary, how_to_apply: candidate.how_to_apply,
      basis: candidate.basis, surface, byId, allLearned, facade, applyOp,
    });
    applied.push(outcome);
    if (disputed && outcome.ok !== true) await facade.setShown(twin.id, false);
  }

  const maintainFn = maintain || maintainNotes;
  const engine = await maintainFn({
    existing: existing.map(({ id, origin, text, protected: isProtected }) => ({ id, origin, text, protected: isProtected })),
    removed,
    // The engine's contract is `{text}` (note-maintenance.js:150) — both
    // its prompt renderer (:74-76) and its verbatim-twin step (:180-188) read `candidate.text`. The
    // job's candidates carry their words in `summary`, so hand the engine `text` too, or every
    // CANDIDATES line the model sees is `"text":""` and its blind decisions are refused as `rejected`.
    candidates: forEngine.map((candidate) => ({ ...candidate, text: candidate.summary })),
    sameText: sameText || _sameStatement,
    complete,
    prompt: MAINTAIN_PROMPT,
    verify: (text, candidate, targets) => _verifyRewrite({
      text, candidate, targets, surface, population, table, heldout, complete, nowIso: computedAt, model, verifyStatement,
    }),
    apply: async (op) => {
      const outcome = await _applyOp({
        op: op.op, targets: op.targets, text: op.text, how_to_apply: op.how_to_apply,
        basis: op.basis, surface, byId, allLearned, facade, applyOp, candidate: op.candidate,
      });
      applied.push(outcome);
      return outcome;
    },
    log,
  });

  for (const key of ['add', 'keep', 'update', 'merge', 'same_as_stated']) ops[key] += engine.ops[key] || 0;
  // The engine's `removed` op is the job's `owner_removed`, and so is a store refusal.
  ops.owner_removed += engine.ops.removed || 0;
  // Reconcile every effect the store actually refused (both the twin path above and the engine) --
  // the count must say what was WRITTEN, not what was decided.
  for (const outcome of applied) countOutcome(outcome);
  rejected += engine.rejected;
  return { ops, rejected, applied, failed, existing };
}

/** One verify of a rewritten text: today's table for a measure rule, held-out pairs for a wording one. */
async function _verifyRewrite({
  text, candidate, surface, population, table, heldout, complete, nowIso, model, verifyStatement,
}) {
  const basis = candidate && candidate.basis ? candidate.basis : null;
  if (basis && basis.kind === 'measure') {
    const measures = Array.isArray(basis.measures) ? basis.measures : [];
    const today = { ...basis, measures: measures.map((m) => table.find((row) => row.name === m.name) || m), computed_at: nowIso };
    const check = validateSummarizedBasis({ summary: text, why: null, how_to_apply: candidate.how_to_apply ?? null, basis: today });
    return { ok: check.ok, basis: today };
  }
  const verify = verifyStatement || ((args) => require('./writing-profile').verifyStatementAgainst(args));
  // No seed is passed, so the sentence order comes from the statement's OWN text
  // (`verifyStatementAgainst`'s default), never from a constant or from where the rule is stored.
  const result = await verify({ statement: text, pairs: heldout, complete });
  // An incomplete judgment is never a verdict -- the rewrite keeps the rule's text. A test may
  // inject a stub that answers only `{ ok, support, decided }`, so the extra keys are copied only when
  // the result carries them.
  if (!result || result.incomplete === true || !result.ok) return { ok: false, basis: null };
  const support = {
    value: result.support,
    decided: result.decided,
    // The pairs that were JUDGED (at most VERIFY_PAIRS), not the size of the set handed in.
    pairs: result.pairs === undefined ? heldout.length : result.pairs,
    sample: 'heldout',
    method: 'single_sentence',
  };
  if (result.supports !== undefined) support.supports = result.supports;
  if (result.wilson_low !== undefined) support.wilson_low = result.wilson_low;
  const wordingBasis = {
    kind: 'wording',
    population,
    support,
    model: model ?? null,
    computed_at: nowIso,
  };
  const check = validateSummarizedBasis({ summary: text, why: null, how_to_apply: null, basis: wordingBasis });
  return { ok: check.ok, basis: wordingBasis };
}

/** Step 5 (`apply`): add / update / merge / same_as_stated / removed, nothing else. */
async function _applyOp({ op, targets, text, how_to_apply, basis, surface, byId, allLearned, facade, applyOp, candidate }) {
  if (typeof applyOp === 'function') {
    return applyOp({ op, targets, text, how_to_apply, basis, surface, candidate });
  }
  // The engine's `apply` payload fills `basis` only for a REWRITTEN text (its `verify` result); an
  // `add` keeps the candidate's own basis, which is the proof the door re-checks (validateWritingNote).
  const carried = _isPlainObject(basis) ? basis
    : (_isPlainObject(candidate) && _isPlainObject(candidate.basis) ? candidate.basis : null);
  // The engine hands a model text to `apply` only for a verified `update`/`merge`; every other op
  // writes the CANDIDATE's own words, which is what was verified (note-maintenance.js step d).
  const candidateSummary = _isPlainObject(candidate) && typeof candidate.summary === 'string'
    ? candidate.summary.trim() : '';
  const candidateHowTo = _isPlainObject(candidate) && typeof candidate.how_to_apply === 'string'
    ? candidate.how_to_apply : null;
  if (op === 'removed' || op === 'keep') return { op, targets, ok: true, reason: null, id: null };
  if (op === 'same_as_stated') {
    // The learned rule the candidate restates is the one whose derived key equals the candidate's own
    // text; the stated note named in `targets` absorbs it.
    const learnedKey = wordingKey(surface, (candidate && candidate.summary) || text || '');
    const learned = (Array.isArray(allLearned) ? allLearned : [...byId.values()])
      .find((note) => note.origin === 'summarized' && note.key === learnedKey);
    if (learned) {
      const result = facade.supersedeInto([learned.id], targets[0]);
      return { op, targets, ok: result && result.ok === true, reason: result && result.reason ? result.reason : null, id: null };
    }
    return { op, targets, ok: true, reason: null, id: null };
  }
  if (op === 'update') {
    const target = byId.get(targets[0]);
    const result = await facade.updateSummarized({
      id: targets[0], expected_revision: target ? target.revision : undefined,
      summary: text, how_to_apply, basis,
    });
    return _writeOutcome(op, targets, result);
  }
  if (op === 'merge') {
    const merged = { ...(basis || {}), merged_from: targets };
    const written = await facade.writeSummarized({ summary: text, how_to_apply, surface, basis: merged });
    if (!written || written.ok !== true) return _writeOutcome(op, targets, written);
    const superseded = facade.supersedeInto(targets, written.id);
    return {
      op,
      targets,
      ok: superseded && superseded.ok === true,
      reason: superseded && superseded.reason ? superseded.reason : null,
      id: written.id,
    };
  }
  // add: the CANDIDATE's own words and its own basis -- a model that reworded an `add`, or sent none
  // at all, cannot put words into the store that no verify saw (`text`/`how_to_apply` are null here).
  if (!candidateSummary) return { op, targets, ok: false, reason: 'no_candidate_text', id: null };
  const written = await facade.writeSummarized({
    summary: candidateSummary, how_to_apply: candidateHowTo, surface, basis: carried,
  });
  return _writeOutcome(op, targets, written);
}

// A write the store refuses because the owner removed that rule counts `owner_removed`.
const OWNER_REMOVED_REASONS = new Set(['suppressed_source', 'resurrection_not_supported', 'not_active', 'owner_removed']);

function _writeOutcome(op, targets, result) {
  const ok = Boolean(result && result.ok === true);
  const reason = result && typeof result.reason === 'string' ? result.reason : null;
  return {
    op,
    targets,
    ok,
    reason: !ok && reason && OWNER_REMOVED_REASONS.has(reason) ? 'owner_removed' : reason,
    id: result && typeof result.id === 'string' ? result.id : null,
  };
}

// ── the wording step (step 4) ───────────────────────────────────────────────────────────────────
// Every refusal of the wording step is counted under one of these reason codes, and the run
// record carries all five (counts only, never a statement's text).
const WORDING_REASONS = Object.freeze([
  'propose_unparseable', 'discordant_below_min', 'support_not_above_chance',
  'not_confirmed_heldout', 'judge_incomplete',
]);

/** A zero-filled reason tally, so the run record's schema is the same on every run. */
function _emptyWordingReasons() {
  const out = {};
  for (const code of WORDING_REASONS) out[code] = 0;
  return out;
}

/** The held-out proof a kept wording rule carries: the basis keys today, plus the new numbers. */
function _wordingSupport(result, pairs) {
  return {
    value: result.support,
    decided: result.decided,
    pairs,
    supports: result.supports,
    wilson_low: result.wilson_low,
    sample: 'heldout',
    method: 'single_sentence',
  };
}

/**
 * Step 4: propose from fold A, then judge each statement on fold B AND, in the
 * same run, on the held-out pairs. A `judge_incomplete` result is never a verdict, so a candidate whose
 * judge batch failed twice is not admitted this run.
 *
 * @returns {{kept:object[], rejected:number, reasons:object}} `reasons` counts every refusal by code.
 */
async function wordingCandidates({ pairs, population, complete, model, computedAt }) {
  const profile = require('./writing-profile');
  const folds = profile.partitionFolds(pairs.train);
  const propose = folds.a.slice(0, profile.PROPOSE_PAIRS);
  const verify = folds.b.slice(0, profile.VERIFY_PAIRS);
  const heldout = Array.isArray(pairs.heldout) ? pairs.heldout : [];
  const reasons = _emptyWordingReasons();
  const bump = (code) => { reasons[code] = (reasons[code] || 0) + 1; };
  if (!propose.length || !verify.length) return { kept: [], rejected: 0, reasons };

  const proposed = profile.parseStringArray(
    await complete(profile.proposeMessages(propose), { maxTokens: profile.MAX_REPLY_TOKENS }),
  );
  if (!proposed) {
    reasons.propose_unparseable = 1;
    return { kept: [], rejected: 0, reasons };
  }

  const kept = [];
  let rejected = 0;
  // At most MAX_STATEMENTS statements are JUDGED, in the proposer's order.
  let judged = 0;
  for (let index = 0; index < proposed.length && judged < profile.MAX_STATEMENTS; index += 1) {
    const text = profile.oneLine(proposed[index]);
    if (!text) continue;
    judged += 1;
    const onFoldB = await profile.judgeStatement({ statement: text, pairs: verify, complete });
    if (onFoldB.incomplete) { bump('judge_incomplete'); rejected += 1; continue; }
    if (!onFoldB.ok) { bump(onFoldB.reason); rejected += 1; continue; }
    const onHeldout = await profile.judgeStatement({ statement: text, pairs: heldout, complete });
    if (onHeldout.incomplete) { bump('judge_incomplete'); rejected += 1; continue; }
    if (!onHeldout.ok) { bump('not_confirmed_heldout'); rejected += 1; continue; }
    kept.push({
      summary: text,
      how_to_apply: null,
      basis: {
        kind: 'wording',
        population,
        support: _wordingSupport(onHeldout, onHeldout.pairs),
        model: model ?? null,
        computed_at: computedAt,
      },
    });
  }
  return { kept, rejected, reasons };
}

/**
 * Step 4b: re-judge every stored wording rule on the held-out pairs. An incomplete
 * verdict writes nothing; a verdict that agrees with the rule's state writes nothing; a verdict that
 * disagrees is confirmed by two more passes, and the state changes only when at least 2 of the 3
 * complete passes say the new state.
 *
 * @returns {{shown:number, not_shown:number, flipped:number, incomplete:number}} `shown` / `not_shown`
 *   count rules that ended active / disputed; `flipped` counts the state changes actually written.
 */
async function reverifyWordingRules({ surface, heldout, complete, notes, log }) {
  const profile = require('./writing-profile');
  // Snapshot the store ONCE, before any judgment: a rule admitted earlier in the same run is not yet
  // stored here (the run writes candidates in `maintainRules`, after this step), and even if it were,
  // it could not be picked up mid-loop.
  const stored = notes.listWritingNotes({ surface, statuses: ['active', 'disputed'] }).notes
    .filter((note) => note.basis && note.basis.kind === 'wording');
  let shown = 0;
  let notShown = 0;
  let flipped = 0;
  let incomplete = 0;
  for (const note of stored) {
    const active = note.status !== 'disputed';
    const seed = profile.statementKeySeed(note.summary);
    const first = await profile.judgeStatement({ statement: note.summary, pairs: heldout, complete, seed });
    if (first.incomplete) {
      incomplete += 1;
      if (log && typeof log.log === 'function') {
        log.log(`[writing-rules] wording rule ${note.id} was not re-judged: the judge call was incomplete`);
      }
      continue;
    }
    let finalActive = active;
    if (first.ok !== active) {
      // Two more passes with a different sentence order (seeds +1 / +2), and the state changes
      // only when a MAJORITY of the CONFIRM_PASSES complete passes say the new state. The confirmations
      // run ONE AFTER ANOTHER, never `Promise.all`: this job must not double its concurrent provider
      // calls, and a scripted judge must see whole judgments in order.
      const passes = [first];
      for (let pass = 1; pass < profile.CONFIRM_PASSES; pass += 1) {
        passes.push(await profile.judgeStatement({
          statement: note.summary, pairs: heldout, complete, seed: (seed + pass) >>> 0,
        }));
      }
      const votes = passes.filter((result) => !result.incomplete && result.ok === !active).length;
      if (votes * 2 > profile.CONFIRM_PASSES) {
        // A store that refuses the write did not change the rule's state, so this is not a flip and the
        // rule is still counted under the state it has.
        const outcome = await notes.setShown(note.id, !active);
        if (outcome && outcome.ok !== false) {
          finalActive = !active;
          flipped += 1;
        }
      }
    }
    if (finalActive) shown += 1;
    else notShown += 1;
  }
  return { shown, not_shown: notShown, flipped, incomplete };
}

// ── one surface, one run ──────────────────────────────────────────────────────────────────
function _errorCode(err) {
  const raw = err && typeof err.code === 'string' ? err.code : '';
  const safe = raw.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32);
  return safe || 'model_error';
}

function _checkpointOf(rows, newestAt, pairs) {
  return {
    rows,
    newest_at: newestAt,
    pairs: pairs.train.length + pairs.heldout.length,
    pairs_newest_at: pairs.newest_at,
  };
}

/** The run record's `measure` block: counts only, never rule text. */
function _emptyMeasureBlock() {
  return {
    held: 0, asked: 0, refreshed: 0, hidden: 0, shown: 0, declined: 0, legacy_superseded: 0,
    reasons: emptyMeasureReasons(),
  };
}

/**
 * The measure step of one surface, in the order the job runs it: re-proof (no
 * model call) -> open measures -> the one summarizing call -> the declined map. The write
 * order (maintain, then the legacy retirement) is `_runSurface`'s.
 *
 * @returns {Promise<{kept:object[], rejected:number, held:Set<string>, declined:object, block:object}>}
 *   `declined` is the map THIS run wrote to the KV key — the one the retirement reads, so the
 *   measure the reply just declined is settled in the same run (returned, never re-read from the KV).
 */
async function _measureStep({ surface, table, kv, facade, at, population, seam, log }) {
  const block = _emptyMeasureBlock();
  const live = facade.listWritingNotes({ surface, statuses: ['active', 'disputed'] }).notes;
  const reproof = await reproveMeasureRules({ surface, table, notes: live, facade, population, nowIso: at });
  block.refreshed = reproof.refreshed;
  block.hidden = reproof.hidden;
  block.shown = reproof.shown;
  // `held` is status-independent: a disputed rule that passes re-proof is shown again above.
  const { held } = heldMeasures({ table, notes: live });
  block.held = held.size;

  const declinedKey = `${DECLINED_PREFIX}${surface}`;
  const declined = readCheckpoint(kv, declinedKey) || {};
  const ask = openMeasures({ table, held, declined });
  block.asked = ask.length;

  const kept = [];
  let rejected = 0;
  if (ask.length) {
    const measure = await measureCandidates({
      table, surface, population, complete: seam, model: seam.model, computedAt: at, ask,
    });
    block.reasons = measure.reasons;
    block.declined = measure.declined.length;
    rejected = measure.rejected;
    kept.push(...measure.kept);
    // A measure that got a rule leaves the declined map; one that got none is remembered at
    // today's numbers, so it is not asked again until the row moves.
    for (const candidate of measure.kept) delete declined[candidate.measure];
    for (const name of measure.declined) {
      const row = table.find((candidate) => candidate.name === name);
      if (row) declined[name] = { p10: row.p10, p50: row.p50, p90: row.p90 };
    }
    writeCheckpoint(kv, declinedKey, declined, log, WRITING_RULES_JOB);
  }
  return { kept, rejected, held, declined, block };
}

async function _runSurface({ surface, handle, seam, kv, facade, at, log, runEval, judgeComplete }) {
  const result = {
    outcome: null, rows: 0, candidates: 0, ops: _emptyOps(), rejected: 0, failed: _emptyFailed(),
    shown: 0, not_shown: 0, flipped: 0, incomplete: 0, wording_reasons: _emptyWordingReasons(),
    measure: _emptyMeasureBlock(), eval: null, serve: null,
  };
  try {
    const pop = ownerRowsForSurface(handle, surface);
    const pairs = pairsForSurface(handle, surface);
    result.rows = pop.population.rows;
    // Counts only: how many of this surface's pairs fed the wording step, and the pairs that
    // belong to no RULE surface at all. Since `text` became a rule surface, the only remainder is
    // `unresolved` (a pair whose source row is gone and which recorded no surface). Read once per
    // surface; `refreshWritingRules` records one of them at the top level.
    result.pairs = { train: pairs.train.length, heldout: pairs.heldout.length };
    result.pairs_without_rule_surface = { unresolved: pairs.other.unresolved };

    const checkpointKey = `${CHECKPOINT_PREFIX}${surface}`;
    // Step 1 through the shared harness: the stored checkpoint (whose four fields are the ones
    // `_checkpointOf` writes) compared with this run's, inside `_runSurface` so the pairs-change check
    // below can still read the stored one.
    const checkpoint = readCheckpoint(kv, checkpointKey) || {};
    const now = _checkpointOf(pop.population.rows, pop.newest_at, pairs);
    if (checkpointUnchanged(checkpoint, now)) {
      result.outcome = 'input_unchanged';
      return result;
    }

    if (pop.population.rows < MIN_CORPUS_ROWS) {
      result.outcome = 'too_few_rows';
      writeCheckpoint(kv, checkpointKey, now, log, WRITING_RULES_JOB);
      return result;
    }

    const candidates = [];
    // 2-3: the table, then the measure step (re-proof -> open measures -> the one summarizing call).
    const table = measureTable(pop.texts);
    const measure = await _measureStep({ surface, table, kv, facade, at, population: pop.population, seam, log });
    result.measure = measure.block;
    candidates.push(...measure.kept);
    result.candidates += measure.kept.length + measure.rejected;
    result.rejected += measure.rejected;

    // 4: wording, and the re-verification of every stored wording rule.
    const pairsChanged = checkpoint.pairs !== now.pairs || checkpoint.pairs_newest_at !== now.pairs_newest_at;
    if (pairsChanged) {
      if (pairs.train.length < MIN_TRAIN_PAIRS || pairs.heldout.length < MIN_HELDOUT_PAIRS) {
        result.wording = 'too_few_pairs';
      } else {
        const wording = await wordingCandidates({
          pairs, population: pop.population, complete: seam, model: seam.model, computedAt: at,
        });
        candidates.push(...wording.kept);
        result.candidates += wording.kept.length + wording.rejected;
        result.rejected += wording.rejected;
        result.wording_reasons = wording.reasons;
        // The re-verification runs BEFORE `maintainRules` writes this run's candidates, so a rule
        // admitted now is not in the store yet and cannot be re-judged by this pass.
        const reverified = await reverifyWordingRules({
          surface, heldout: pairs.heldout, complete: seam, notes: facade, log,
        });
        result.shown += reverified.shown;
        result.not_shown += reverified.not_shown;
        result.flipped += reverified.flipped;
        result.incomplete += reverified.incomplete;
      }
    }

    // 5: maintenance.
    const maintained = await maintainRules({
      db: handle, surface, candidates, complete: seam, notes: facade,
      heldout: pairs.heldout, table, population: pop.population, nowIso: at, model: seam.model, log,
    });
    result.ops = maintained.ops;
    result.rejected += maintained.rejected;
    result.failed = maintained.failed || _emptyFailed();

    // The legacy grouped rules are retired AFTER this run's writes, so a rule written a moment
    // ago can be the successor, and the list is re-read for the refreshed (new) row ids. Held is
    // re-proved over the rules the run now leaves (a single-measure rule written this run holds its
    // measure), never over the pre-call set — otherwise the run that writes the nine rules would
    // leave the four grouped legacy rules active beside their own successors. `declined` is the map
    // THIS run wrote (`_measureStep`), so a measure the reply just declined counts as settled here.
    const liveAfter = facade.listWritingNotes({ surface, statuses: ['active', 'disputed'] }).notes;
    const heldAfter = heldMeasures({ table, notes: liveAfter }).held;
    const retired = await retireLegacyMeasureRules({
      surface, notes: liveAfter, held: heldAfter, declined: measure.declined, table, facade,
    });
    result.measure.legacy_superseded = retired.superseded;

    // The SERVE GATE runs AFTER the maintenance and the legacy retirement, so
    // it scores the rules THIS run leaves, and BEFORE the recorded eval, so that eval measures the
    // SERVED set. It writes nothing when the surface has no learned rule; a throw leaves the previous
    // record in place. It writes through the `kv` shim (the write owner), and its record is handed on to
    // the eval below so the eval need not read the write back off the read handle.
    const serveRecord = await _runServeGate({
      surface, runEval, seam, kv, handle, notes: facade, judgeComplete,
    });
    result.serve = _serveSummary(serveRecord);

    // The set-level evaluation is RECORDED, never a storage gate. It runs AFTER the
    // maintenance above, so the rules it measures are the rules as THIS run leaves them, and still
    // before the checkpoint write. It reaches the store through the same facade as the rest of the run.
    result.eval = await _runEvalRecord({
      surface, runEval, seam, kv, handle, notes: facade, judgeComplete,
      // The just-written record, when the gate ran; a null/`{error}` gate falls back to the store read.
      serveRecord: serveRecord && !serveRecord.error ? serveRecord : undefined,
    });

    result.outcome = 'ok';
    writeCheckpoint(kv, checkpointKey, now, log, WRITING_RULES_JOB);
    return result;
  } catch (err) {
    // REPORT: the record keeps a short code, never the exception text and never any row text.
    result.outcome = 'error';
    result.code = _errorCode(err);
    if (log && typeof log.error === 'function') {
      log.error(`[writing-rules] ${surface}: ${err && err.message ? err.message : err}`);
    }
    return result;
  }
}

/** The ACTIVE rule views of one surface, from the same facade `_runSurface` already holds. */
function _activeRuleNotes(notes, surface) {
  if (!notes || typeof notes.listWritingNotes !== 'function') return [];
  const listed = notes.listWritingNotes({ surface, statuses: ['active'] });
  return listed && Array.isArray(listed.notes) ? listed.notes : [];
}

/**
 * Whether a rule set renders anything at all. The eval now takes the rule VIEWS
 * (`profileRules`, `runEval`) and renders them through the pack's own renderer at the pack's own rule
 * room, so this file no longer builds the prompt text itself; it only needs to know whether the
 * harness will carry a profile condition, which is the same emptiness test the renderer makes first.
 */
function _hasRules(active) {
  return writingRuleEntries(active).length > 0;
}

/**
 * `{ mean, ci95, n_required, short_by }` from a verdict delta, or null when the verdict carries none.
 * Numbers only: `n_required`/`short_by` are finite numbers or null, exactly like the
 * neighbouring `_serveDelta`, so `buildTargetFor` can read the surface's need straight off the
 * `writing-rules:last_run` record.
 */
function _evalDelta(delta) {
  if (!delta || typeof delta !== 'object') return null;
  // `typeof` first: `Number(null)` is 0, and a missing need is unknown, never "needs 0".
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    mean: num(delta.mean),
    ci95: Array.isArray(delta.ci95) ? delta.ci95 : null,
    n_required: num(delta.n_required),
    short_by: num(delta.short_by),
  };
}

/** The pairs arm's `noise_share` as a number, or null when the verdict carries no variance. */
function _noiseShare(verdict) {
  const block = verdict && verdict.variance ? verdict.variance.pairs : null;
  const value = block ? Number(block.noise_share) : NaN;
  return Number.isFinite(value) ? value : null;
}

/** `{ mean, ci95, n_required, short_by }` from a verdict delta, or null. Numbers only. */
function _serveDelta(delta) {
  if (!delta || typeof delta !== 'object') return null;
  // `typeof` first: `Number(null)` is 0, and a missing need is unknown, never "needs 0".
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return {
    mean: num(delta.mean),
    ci95: Array.isArray(delta.ci95) ? delta.ci95 : null,
    n_required: num(delta.n_required),
    short_by: num(delta.short_by),
  };
}

/**
 * One `ServeRecord` from a `split:'validation'` verdict and the learned rules it scored.
 * Numbers and labels only: never a rule text, never a reference, never a rewrite. An `insufficient`
 * verdict (too few validation items) writes `serve:false` with the verdict's own reason.
 */
function _serveRecord({ verdict, learned, at }) {
  const rules_fp = learnedRulesFingerprint(learned);
  const n = verdict && Number.isFinite(Number(verdict.n)) ? Number(verdict.n) : null;
  const available = verdict && Number.isFinite(Number(verdict.available)) ? Number(verdict.available) : null;
  const voice = verdict && verdict.axes && verdict.axes.voice ? verdict.axes.voice : null;
  const judge = voice && typeof voice.judge === 'string' ? voice.judge : null;
  if (!verdict || verdict.gate === 'insufficient') {
    return {
      serve: false, basis: null, rules_fp, rules: learned.length, n, available,
      delta: null, judge, reason: (verdict && verdict.reason) || 'insufficient', at,
    };
  }
  // The ONE gate predicate, shared with the profile learner (memory/writing-profile.js).
  const { profileGatePasses } = require('./writing-profile');
  const gate = profileGatePasses(verdict);
  return {
    serve: gate.pass, basis: gate.basis, rules_fp, rules: learned.length, n, available,
    delta: _serveDelta(verdict.delta_profile_vs_pairs), judge, reason: null, at,
  };
}

/** The serve record summary the run record carries beside `eval`: labels and numbers only. */
function _serveSummary(record) {
  if (!record) return null;
  if (record.error) return { error: record.error };
  return {
    serve: record.serve === true,
    basis: record.basis ?? null,
    n: record.n ?? null,
    n_required: record.delta ? record.delta.n_required ?? null : null,
  };
}

/**
 * The SERVE GATE. A surface with no active learned rule writes nothing (the
 * pack then serves only its stated rules). Otherwise the surface's learned rules are scored by a
 * `split:'validation'` eval and the verdict's `profileGatePasses` decides `serve`. The eval's `n` is
 * omitted (every item of the validation split). The record is written through the `kv` shim (the
 * write owner — `brainWrite('setKv')`, the same path as `writeCheckpoint`), never a raw write on the
 * read handle. A throw writes nothing — the previous record stays, and a fingerprint mismatch already
 * withholds stale rules — and is reported as `{error}` the way `_runEvalRecord` reports one.
 *
 * @returns {Promise<null|{error:string}|object>} the record written, or null, or `{error}`
 */
async function _runServeGate({ surface, runEval, seam, kv, handle, notes, judgeComplete }) {
  if (typeof runEval !== 'function') return null;
  try {
    const learned = _activeRuleNotes(notes, surface).filter((note) => note.origin !== 'stated');
    if (!learned.length) return null;
    const verdict = await runEval({
      surface, split: 'validation', seed: 1, complete: seam, brainDb: handle,
      ...(typeof judgeComplete === 'function' ? { judgeComplete } : {}),
      // The rules go in as VIEWS and the harness renders them the pack's way, at the pack's rule
      // room. `k` is omitted on purpose: runEval's default IS the pack's `PACK_K`.
      profileRules: learned,
    });
    const record = _serveRecord({ verdict, learned, at: new Date().toISOString() });
    writeServeRecord(kv, surface, record);
    return record;
  } catch (err) {
    return { error: _errorCode(err) };
  }
}

/**
 * The set-level evaluation, RECORDED and never a storage gate. It runs after
 * `maintainRules` and the serve gate, so the `profile` it hands the harness is the SERVED rules THIS
 * run leaves — stated rules plus learned rules only while the serve record serves them.
 *
 * The profile is the text an agent would actually be shown for this surface (the ONE renderer above),
 * passed to `runEval` and never stored or logged: the record holds numbers and the rule COUNT only,
 * never any rule text.
 *
 * The voice axis and the noise share are
 * recorded BESIDE the chrF deltas — `voice: { judge, verdict }` and `noise_share` — and still decide
 * nothing here. `judgeComplete` is the judge's own LLM seam (omitted -> runEval's role-resolver
 * default, task 'writing-eval-judge'); the acceptance rule needs no seam at all — the harness
 * requires it from memory/accept-support.js.
 *
 * @returns {Promise<null|{error:string}|{n:number|null, rules:number, served:boolean,
 *   pairs_vs_neutral:object|null, rules_vs_pairs:object|null, voice:{judge:string|null,
 *   verdict:string|null}, noise_share:number|null, gate:string|null}>} null when there is no evaluator
 */
async function _runEvalRecord({
  surface, runEval, seam, kv, handle, notes, judgeComplete, serveRecord = undefined,
}) {
  if (typeof runEval !== 'function') return null;
  try {
    const active = _activeRuleNotes(notes, surface);
    // The record measures what is SERVED — the same filter the pack applies (stated rules plus
    // learned rules the serve record serves). `served` says whether any learned rule was included. The
    // record is the one the serve gate JUST wrote (passed in), because the write owner's write may not
    // be visible on the read handle yet; a gate that did not run or threw falls back to the store read,
    // preferring the `kv` shim (the same place the write went).
    const record = serveRecord !== undefined ? serveRecord : readServeRecord(kv || handle, surface);
    const servedRules = active.filter(servedRuleFilter(handle, surface, { notes: active, record }));
    const served = servedRules.some((note) => note.origin !== 'stated');
    const profile = _hasRules(servedRules);
    // The surface, not the register, is what is scored — so the chat record and the email record
    // no longer score the SAME mixed `message` set (and neither of them scores a text pair). `n`
    // is omitted, so the eval scores every held-out item and reports `available`.
    const verdict = await runEval({
      surface,
      seed: 1, complete: seam, brainDb: handle,
      ...(typeof judgeComplete === 'function' ? { judgeComplete } : {}),
      // Served rule VIEWS in, pack rendering out; `k` omitted (runEval defaults to PACK_K).
      profileRules: servedRules,
    });
    if (!verdict) return null;
    const voice = verdict.axes && verdict.axes.voice ? verdict.axes.voice : null;
    const comparison = voice && voice.profile_vs_pairs ? voice.profile_vs_pairs : null;
    return {
      n: verdict.n ?? null,
      // The rules the profile was built from (the SERVED set) and whether learned rules were among
      // them — so the record says what was measured, not what merely exists.
      rules: servedRules.length,
      served,
      pairs_vs_neutral: _evalDelta(verdict.delta_pairs_vs_neutral),
      // Without a profile (no served rule) the harness has no profile-vs-pairs condition to report.
      rules_vs_pairs: profile ? _evalDelta(verdict.delta_profile_vs_pairs) : null,
      // Labels and numbers only — never the reference texts, the profile text or a rewrite.
      voice: {
        judge: voice && typeof voice.judge === 'string' ? voice.judge : null,
        verdict: comparison && typeof comparison.verdict === 'string' ? comparison.verdict : null,
      },
      noise_share: _noiseShare(verdict),
      gate: verdict.gate ?? null,
    };
  } catch (err) {
    // REPORT: a failed evaluation is recorded as a short code, never as a verdict; it decides nothing.
    return { error: _errorCode(err) };
  }
}

/**
 * One run of the daily job: every surface, then the run record.
 *
 * @param {{db?:object, complete?:Function, nowIso?:string, log?:object, kvStore?:object, notes?:object,
 *   deps?:object}} args
 * @returns {Promise<{at:string, surfaces:object}>} the record written under `writing-rules:last_run`
 */
async function refreshWritingRules({
  db = null, complete = null, nowIso = null, log = console, kvStore = null, notes = null, deps = {},
} = {}) {
  const handle = db || brain.getDb();
  const kv = kvStore || deps.kvStore || defaultKvStore();
  const seam = typeof complete === 'function' ? complete : defaultComplete({ brainDb: handle });
  const at = typeof nowIso === 'string' && nowIso ? nowIso : new Date().toISOString();
  const facade = notes || createWritingNotes({ brain, commit: (options) => brainWrite('commitAgentMemory', options) });
  const runEval = deps.runEval || ((args) => require('./writing-eval').runEval(args));
  // The judge rides on the recorded eval. Its own call goes through the role resolver
  // by default (`deps.judgeComplete` or absent → runEval's 'writing-eval-judge' default) and its
  // acceptance rule is the single implementation, which the harness requires for itself
  // (memory/accept-support.js) — nothing to wire here. Nothing gates on the voice axis; the record only
  // carries the labels and numbers.
  const judgeComplete = typeof deps.judgeComplete === 'function' ? deps.judgeComplete : undefined;

  // The old-row migration runs at the START of EVERY job, per row and
  // idempotent, so a migrated rule is in the store before this run's maintenance reads it and a row
  // whose quote only became provable since the last run is picked up now. It deletes nothing.
  const migration = await migrateOldRules({ db: handle, notes: facade, log });
  // A stated-rule request left `pending_proof` whose prompt has since been retained
  // becomes live HERE too, without the caller having to call the tool again.
  try {
    await require('./writing-rule-tool').promotePending({ db: handle });
  } catch (err) {
    // REPORT: the promotion pass is opportunistic maintenance — a throw is logged and never fails the
    // job (every item-level failure is already handled inside the pass).
    if (log && typeof log.warn === 'function') {
      log.warn(`[writing-rules] pending promotion failed: ${err && err.message ? err.message : err}`);
    }
  }

  const surfaces = {};
  let pairsWithoutRuleSurface = null;
  for (const surface of SURFACES) {
    const result = await _runSurface({
      surface, handle, seam, kv, facade, at, log, runEval, judgeComplete,
    });
    // The key is stated ONCE, at the top of the record (the read is the same for every surface).
    // Take it off the per-surface result before storing, so the record does not repeat the two numbers
    // four times.
    const { pairs_without_rule_surface: other, ...rest } = result;
    if (!pairsWithoutRuleSurface) pairsWithoutRuleSurface = other || null;
    surfaces[surface] = rest;
  }
  // Step 5 through the shared harness: the run's `at`, then this job's own
  // counts-only units under this job's own keys, in this order — byte-identical to the inline object
  // the record was built from, so the stored record and every reader of it are unchanged.
  const record = runRecord({
    at,
    units: {
      surfaces,
      // The pairs that belong to no RULE surface. `text` is a rule surface now, so every
      // surfaced pair is governed; the one remainder is `unresolved` — a pair whose source row is gone
      // and which recorded no surface. Counts only, like the rest of the record.
      pairs_without_rule_surface: pairsWithoutRuleSurface || { unresolved: 0 },
      // What the per-row pass did this run, as counts only (never any rule text).
      migration: {
        rules_migrated: migration.rules_migrated,
        rules_already: migration.rules_already,
        rules_unproved: migration.rules_unproved,
        rules_revoked: migration.rules_revoked,
        rules_refused: migration.rules_refused,
        profiles_left: migration.profiles_left,
      },
    },
  });
  writeCheckpoint(kv, LAST_RUN_KEY, record, log, WRITING_RULES_JOB);
  return record;
}

// ── the freshness source (a job that stops running is named by the existing alert) ───────────────
/**
 * The writing-rules job's own last run as a freshness entry, in the shape
 * `lib/source-freshness.js`'s alert path already publishes. A job that has not run in two intervals
 * is `stale`; a missing record is `unknown` (never `fresh`).
 */
function writingRulesFreshness(kvStore, { nowMs = Date.now() } = {}) {
  const entry = {
    source: WRITING_RULES_JOB, memory_type: 'job_run', rows_sampled: 0,
    newest_at: null, threshold_ms: 2 * DAY_MS, age_ms: null, state: 'unknown',
  };
  const record = readCheckpoint(kvStore || defaultKvStore(), LAST_RUN_KEY);
  const at = record && typeof record.at === 'string' ? record.at : null;
  const stamp = at ? Date.parse(at) : NaN;
  if (at && Number.isFinite(stamp)) {
    entry.rows_sampled = 1;
    entry.newest_at = at;
    entry.age_ms = Math.max(0, Number(nowMs) - stamp);
    entry.state = entry.age_ms > entry.threshold_ms ? 'stale' : 'fresh';
  }
  return [entry];
}

// ── the descriptor ───────────────────────────────────────────────────────────────────────
function writingRulesJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  const run = deps.refreshWritingRules || ((args) => require('./writing-rules').refreshWritingRules(args));
  return {
    name: WRITING_RULES_JOB,
    placement: 'home', // the rules are shared state: one node writes them for the fleet
    networkClass: 'llm',
    run: () => {
      const guard = typeof runIfHome === 'function' ? runIfHome : ((name, fn) => fn());
      return guard(WRITING_RULES_JOB, async () => run({ log, deps }));
    },
    intervalMs: DAY_MS,
    pool: 'llm_background',
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: START_DELAY_MS,
    onError: (err) => log.error('[writing-rules] Error:', err.message),
  };
}

module.exports = {
  WRITING_RULES_JOB,
  SUMMARIZE_PROMPT,
  MAINTAIN_PROMPT,
  SURFACES,
  SCAN_LIMIT,
  REMOVED_LIMIT,
  MIN_CORPUS_ROWS,
  MIN_TRAIN_PAIRS,
  MIN_HELDOUT_PAIRS,
  LAST_RUN_KEY,
  CHECKPOINT_PREFIX,
  DECLINED_PREFIX,
  START_DELAY_MS,
  migrateOldRules,
  ownerRowsForSurface,
  pairsForSurface,
  // The measure step's functions, re-exported so the job's own tests reach them through
  // the job module (`memory/writing-measure-rules.js` is where they live).
  summarizeMessages,
  measureRuleOf,
  heldMeasures,
  reproveMeasureRules,
  openMeasures,
  measureCandidates,
  retireLegacyMeasureRules,
  wordingCandidates,
  reverifyWordingRules,
  maintainRules,
  refreshWritingRules,
  writingRulesFreshness,
  writingRulesJobDescriptor,
  defaultComplete,
  defaultKvStore,
  JOB_WRITER,
  measureKey,
  WORDING_REASONS,
};
