'use strict';

// The automatic-surface usefulness STANDING — the notes the judge has stood down.
//
// The mechanism: the NEXT delivery after a verdict is far more likely
// to be relevant when the last verdict was `relevant` than after `partial` or `irrelevant`. A note's
// verdict history therefore PREDICTS its next delivery, so the automatic surface withholds on it. The judge already writes one verdict per (receipt, note) into
// `memory_judgments`; this module turns those verdicts into the ONE decision the automatic surface
// needs: a note is WITHHELD when the MOST RECENT verdict on its CURRENT revision is anything
// other than the target label `relevant` (i.e. partial, irrelevant or stale_or_wrong).
//
// It is a READ. Nothing here is written, no status is changed and no row is deleted: a suppressed note
// stays stored, stays owned, and stays available to EXPLICIT recall (`memda_memory_recall` /
// `memda_memory_read`, lib/agent-memory-tools.js). Suppression is one surface's delivery decision,
// never a verdict on the note.
//
// The rule, over `memory_judgments` rows with `arm IN ('inject', 'shadow')` — BOTH arms are READ, but
// only the shadow arm's `relevant` verdicts DECIDE (v4):
//   * one surviving verdict per (receipt_id, note_id): an `owner` row REPLACES the `model` row for
//     that pair — the SAME precedence `memory/claim-utility.js#claimUtility` (:100-121) applies, so
//     the owner's own correction always wins. A shadow receipt id is DISTINCT (`<receipt>#shadow`,
//     SHADOW_RECEIPT_SUFFIX, packages/ctm/lib/storage/memory-injections-store.js:107-109), so
//     the two arms never collide on a pair and the precedence is per arm without special-casing;
//   * a NULL `relevance` decides nothing (the judge had no verdict for that delivery);
//   * only a label in the closed relevance vocabulary (`memory/memory-relevance-rubric.js`) is read;
//     anything else is ignored;
//   * only verdicts at or after the note ROW's own `first_seen` count.
//   * v4: a SHADOW-arm verdict can LIFT a stand-down but can never IMPOSE one. The decision
//     reads the inject-arm verdicts PLUS the shadow-arm verdicts whose label is the target `relevant`.
//     withheld ⇔ the LATEST of those (largest injected_at_ms, ties broken by receipt_id ascending,
//     last wins) is NOT the target label `relevant`. A note with no surviving verdict on its current
//     revision — including one whose only verdicts are shadow non-relevant verdicts — is admitted;
//   * a missing knowledge row, a missing `memory_judgments` table (a fresh install) or any SQL fault
//     → NO suppression for that id (fail open: the worst case is today's behaviour, and a standing
//     lookup can never cost a recall its notes).
//
// WHY BOTH ARMS ARE STILL READ, AND WHY ONLY SHADOW-`relevant` DECIDES (v4): the shadow arm is
// graded by the SAME judge path — the same `buildVerdict` (`memory/memory-judge.js:1193`) over the same
// note text (`noteTextForJudge`, :312,338), under the same `judge:'model'`, `judge_model` and
// `RUBRIC_VERSION` (:67, :1250-1253), recording the same ordering key `injected_at_ms = row.at_ms`
// (:1256) — so a shadow `relevant` is evidence the note is useful and MAY bring a stood-down note back
// (this is why v3 widened v2 from the delivered arm alone). But the shadow arm is graded on the notes
// the verifier WITHHELD, judged against the prompt they were withheld on. Relevance is
// prompt-conditional, so a shadow non-`relevant` says "not relevant to THAT withheld turn", which is
// NOT evidence about the note's standing on any other prompt or session. v3 read it as a GLOBAL
// stand-down anyway and ratcheted the automatic pool to empty (a large majority of judged notes
// withheld; shadow verdicts were mostly non-relevant). v4 therefore keeps the comeback — a shadow `relevant` can
// lift — and drops the side effect: a shadow non-relevant can never impose a stand-down. The verifier
// still gates every note on every turn, so admitting a note here never delivers it ungraded.
//
// WHY `first_seen` IS THE RIGHT REVISION FLOOR ("per current revision"): a new memory-file revision is a
// NEW knowledge row, never the same row updated in place — `adapters/memory-file-knowledge.js`
// #decideVerdict (:155-182) resolves the file's (namespace, source id, project) identity, finds the
// revision changed and returns `{kind:'SUPERSEDE', oldIds}`, whose commit (`loops/brain-custom-writes
// .js#commitThinkExtraction` :126-160, `brain.upsertKnowledgeWithVerdict`) marks the old row
// `superseded` and INSERTS a successor with its own id (`supersededIds` is exactly that set). The
// judge writes `note_id = <knowledge row id>` (`memory/memory-judge.js:777`), so verdicts are already
// keyed per row — and the row IS the revision. `first_seen` is therefore that row's own revision time,
// which the floor already uses. Each revision is its own row: a memory file with N revisions has N
// distinct knowledge row ids: every revision but the newest is `superseded`, and exactly
// one is `active`.
//
// Bounds: the ids the caller passes are what is read — deduplicated, trimmed, non-empty strings only,
// bound ID_CHUNK per statement. No path, id, model or name of any one install appears here.

const { readKnowledgeNoteFacts } = require('./knowledge-confidence');
const { RELEVANCE_LABELS, isTargetRelevant } = require('../memory/memory-relevance-rubric');

const JUDGE_TABLE = 'memory_judgments';
/**
 * v1 = irrelevant>=1 and no relevant/partial verdict; v2 = the most recent verdict
 * over the delivered arm; v3 = BOTH arms — the same judge path grades the shadow
 * arm, so its verdicts decide the same note (see the header's "WHY BOTH ARMS"); v4: both arms
 * are READ but only a shadow `relevant` DECIDES, so a shadow verdict can LIFT a stand-down but never
 * IMPOSE one (v3's global stand-down on shadow non-relevant verdicts ratcheted the automatic pool to
 * empty; see the header's v4 rationale).
 */
const STANDING_RULE_VERSION = 4;
/** The arms the rule READS — the delivered arm and the shadow (holdout) arm. Only a shadow `relevant` decides (v4). */
const STANDING_ARMS = Object.freeze(['inject', 'shadow']);
/** The arm whose verdicts may only lift a stand-down, never impose one: the shadow arm is graded on withheld turns. */
const SHADOW_ARM = 'shadow';
/** The parameter bound one statement may carry — the same chunk width claim-utility binds with. */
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

/** Only the caller's non-empty, trimmed, de-duplicated string ids are ever bound. */
function _idsOf(noteIds) {
  return [...new Set((Array.isArray(noteIds) ? noteIds : [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter(Boolean))];
}

/** ID_CHUNK ids per statement, so one recall can never bind an unbounded parameter list. */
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

/** Order: by `injectedAt` ascending, then by `receiptId` ascending (deterministic string compare). */
function _verdictAscending(a, b) {
  if (a.injectedAt !== b.injectedAt) return a.injectedAt - b.injectedAt;
  const ra = String(a.receiptId);
  const rb = String(b.receiptId);
  if (ra === rb) return 0;
  return ra < rb ? -1 : 1;
}

/**
 * Pure. entries: the picked verdicts of ONE note on its current revision.
 * A label outside the closed relevance vocabulary is ignored; a note with no known-label verdict is
 * admitted. v4: a shadow-arm verdict is dropped unless it is target-relevant, so a shadow verdict can
 * LIFT a stand-down (as a later `relevant`) but can never IMPOSE one. An entry with no `arm` (a pure
 * caller, or a delivered verdict) counts. Otherwise the note is suppressed when its MOST RECENT
 * surviving verdict is not target-relevant.
 *
 * @param {Array<{relevance: string, injectedAt: number, receiptId: string, arm?: string}>} entries
 * @returns {boolean} true when the most recent surviving known-label verdict is not target-relevant
 */
function latestVerdictSuppresses(entries) {
  const known = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && RELEVANCE_LABELS.includes(entry.relevance))
    // v4: a shadow non-`relevant` verdict is graded against the prompt it was WITHHELD on, so it is not
    // evidence about the note's standing — only a shadow `relevant` may decide. An arm-less entry counts.
    .filter((entry) => entry.arm !== SHADOW_ARM || isTargetRelevant(entry.relevance));
  if (!known.length) return false;
  known.sort(_verdictAscending);
  return !isTargetRelevant(known[known.length - 1].relevance);
}

/**
 * The ids stood down on the automatic surface, as a `Set` of note ids. An id the rule does not
 * reach (no verdicts, a target-relevant latest verdict, a missing knowledge row) is simply absent.
 *
 * @param {object} db a better-sqlite3 handle
 * @param {{noteIds?: string[]}} [args] the candidate ids this call may suppress
 * @returns {Set<string>}
 */
function suppressedAutomaticNoteIds(db, { noteIds = [] } = {}) {
  const suppressed = new Set();
  const ids = _idsOf(noteIds);
  if (!db || typeof db.prepare !== 'function' || !ids.length) return suppressed;
  if (!_tableExists(db, JUDGE_TABLE)) return suppressed;

  try {
    // The revision floor per id, read through the SAME shared reader the claim pass uses. A requested
    // id with no knowledge row is NOT a suppression signal — it is skipped below, not counted.
    const facts = readKnowledgeNoteFacts(db, ids);
    const floors = new Map();
    for (const [id, row] of facts) floors.set(id, _firstSeenMs(row.first_seen));

    // One surviving row per (receipt_id, note_id): an owner verdict replaces the model's for that pair.
    // Each picked entry carries everything the rule needs — the note id, its label and the two ordering keys.
    // A DECISION reader — it reads the latest verdict per pair ACROSS judging
    // methods BY DESIGN (this query has no `judge_method` filter), because a standing verdict is about
    // the note, not about which judge produced it. Only RATE readers split on judge_method.
    const picked = new Map();
    for (const chunk of _chunks(ids)) {
      const rows = db.prepare(`
        SELECT receipt_id, note_id, judge, relevance, arm, injected_at_ms
          FROM memory_judgments
         WHERE arm IN (${STANDING_ARMS.map(() => '?').join(', ')}) AND relevance IS NOT NULL AND note_id <> ''
           AND note_id IN (${chunk.map(() => '?').join(',')})
      `).all(...STANDING_ARMS, ...chunk);
      for (const row of rows) {
        const noteId = String(row.note_id);
        // No knowledge row, or a row with no usable stamp: nothing dates this note's revision, so a
        // judgment of unknown age is not evidence — fail open and count nothing for it.
        if (!floors.has(noteId) || floors.get(noteId) === null) continue;
        const injectedAt = row.injected_at_ms === null || row.injected_at_ms === undefined
          ? null : Number(row.injected_at_ms);
        // Only verdicts for the CURRENT revision count: a judgment injected before this row's
        // own first_seen belongs to the row it replaced.
        if (injectedAt === null || !Number.isFinite(injectedAt) || injectedAt < floors.get(noteId)) continue;
        const key = `${String(row.receipt_id)}\n${noteId}`;
        const judge = String(row.judge || '');
        const prior = picked.get(key);
        if (prior && prior.judge === 'owner' && judge !== 'owner') continue;
        // v4: the arm rides WITH the picked entry so the pure rule can drop a shadow non-`relevant`.
        picked.set(key, {
          noteId, relevance: String(row.relevance || ''), injectedAt, receiptId: String(row.receipt_id), judge,
          arm: String(row.arm || ''),
        });
      }
    }

    // Group the surviving verdicts by note and let the pure rule decide from the LATEST one, after
    // dropping the shadow non-`relevant` verdicts (a shadow verdict may lift, never impose).
    const byNote = new Map();
    for (const entry of picked.values()) {
      const list = byNote.get(entry.noteId);
      if (list) list.push(entry);
      else byNote.set(entry.noteId, [entry]);
    }
    for (const [noteId, entries] of byNote) {
      if (latestVerdictSuppresses(entries)) suppressed.add(noteId);
    }
  } catch {
    // REPORT: a ledger or knowledge fault must never break recall — the caller gets today's behaviour
    // (nothing suppressed) rather than an error. A fixed reason only; a SQLite message never travels.
    console.error('[automatic-note-standing] suppression lookup failed (reason=standing_lookup_failed)');
    return new Set();
  }
  return suppressed;
}

module.exports = {
  STANDING_RULE_VERSION,
  latestVerdictSuppresses,
  suppressedAutomaticNoteIds,
};
