'use strict';

// The takeover-handoff TEXT cluster, moved
// out of the final-review module `./final-review.js` (its file-size cap). These three helpers are PURE over their
// arguments — the only module reads are the fixer-sentence flag (`./final-review-flag`) and the
// shared sentence literal (`./constants`) — so `./final-review.js` re-exports `renderTakeoverHandoff`
// unchanged and every existing caller (lib/program/no-progress-takeover.js, the settle tests) is
// byte-for-byte unaffected. No module state, no I/O, no clock.
//
// The
// 'final2' PAIR-COMPLETION cluster (`headRowsBySlot` + `pairOwnerSlot`) joins them, moved here for the
// same file-size cap. Both are PURE over rows the caller already read (no store, no I/O, no clock), so
// `./final-review.js` imports them and `settleFinal2Pair` is byte-for-byte unaffected.

const { NOTE_TEST_PRECEDENCE_LINES } = require('./constants');
const { noteTestPrecedenceEnabled } = require('./final-review-flag');

/** A trimmed non-empty string — local, so this leaf keeps no peer require beyond the two above. */
function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** One ledger line: `<id> [<severity>] <status> <round-word> <round> — <file>:<line> — <text>`. */
function findingLine(finding) {
  const id = nonEmptyString(finding.id) ? String(finding.id) : '(no id)';
  const severity = nonEmptyString(finding.severity) ? String(finding.severity) : 'blocking';
  const status = String(finding.status || '');
  const round = Number.isFinite(Number(finding.round)) ? Number(finding.round) : 1;
  const phrase = status === 'persisting' ? `persisting since round ${round}`
    : status === 'introduced_by_fix' ? `introduced_by_fix in round ${round}`
      : `new in round ${round}`;
  const where = nonEmptyString(finding.file)
    ? `${String(finding.file)}${finding.line === null || finding.line === undefined ? '' : ':' + finding.line}`
    : '(no file)';
  return `  ${id} [${severity}] ${phrase} — ${where} — ${finding.text === null || finding.text === undefined ? '' : String(finding.text)}`;
}

/** The trigger's evidence, rendered compactly for the first line — never multi-line, never an object dump. */
function renderEvidence(evidence) {
  if (evidence === null || evidence === undefined) return 'no evidence';
  if (typeof evidence === 'string') return evidence;
  try {
    return JSON.stringify(evidence);
  } catch {
    // expected: a cyclic/odd evidence object must not take the handoff down; name it as unrenderable.
    return 'unrenderable evidence';
  }
}

/** The newest row of EACH reviewer slot at `head`, keyed by slot — `rows` is newest-first per slot. */
function headRowsBySlot(rows, head) {
  const bySlot = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.head !== head || bySlot.has(row.reviewerSlot)) continue;
    bySlot.set(row.reviewerSlot, row);
  }
  return bySlot;
}

/**
 * Which reviewer slot OWNS a completed pair's single delivery + escalation. A PURE function of the head's
 * two fresh rows, so two concurrent settles that both read the same completed pair compute the SAME owner
 * and exactly one acts: the slot whose row settled LAST (the max `settledAt`) owns; on an equal `settledAt`
 * (a coarse clock, or a test's fixed `now`) slot 2 owns — deterministic either way.
 *
 * WHY THIS IS ONCE-ONLY WITHOUT A NEW COLUMN. `settleFinalReview` writes its own row FIRST (`state='done'`
 * via `settleFinalReviewRow`'s `WHERE state='requested'` guard) and only THEN reads the pair, so the two
 * slots' settles can interleave: both UPDATEs land, then both reads run. Deriving the owner from the rows
 * (never from "which call am I") makes both readers agree on one owner. The caller that started later owns
 * a tie and also reaches its pair read later (its first `await` queues later), so it is the caller that
 * actually sees the pair complete — the owner is never the reader that bailed at `awaiting_slot`.
 *
 * @returns {1|2} the owning reviewer slot
 */
function pairOwnerSlot(bySlot) {
  const one = bySlot.get(1);
  const two = bySlot.get(2);
  const at1 = one && one.settledAt != null ? String(one.settledAt) : '';
  const at2 = two && two.settledAt != null ? String(two.settledAt) : '';
  const t1 = Date.parse(at1);
  const t2 = Date.parse(at2);
  if (Number.isFinite(t1) && Number.isFinite(t2) && t1 !== t2) return t1 > t2 ? 1 : 2;
  // Equal, missing, or unparseable timestamps: slot 2 owns — a fixed, deterministic answer both readers share.
  return 2;
}

/**
 * PURE: the takeover handoff block, line for line. NO I/O, NO clock — every field is gathered by
 * `takeoverFields` (in `./final-review.js`). The block tells the NEW lead where the lane stands and
 * forbids rewriting history.
 *
 * @param {{fromModel?:string, toModel?:string, trigger?:string, evidence?:object, branch?:string,
 *   head?:string, mergeBase?:string, diffPath?:string, openFindings?:Array<object>,
 *   landingReds?:Array<string>}} input
 * @returns {string}
 */
function renderTakeoverHandoff(input = {}) {
  const fromModel = nonEmptyString(input.fromModel) ? String(input.fromModel) : '(unknown)';
  const toModel = nonEmptyString(input.toModel) ? String(input.toModel) : '(the TL default)';
  const trigger = nonEmptyString(input.trigger) ? String(input.trigger) : 'T4';
  const head = String(input.head || '');
  const branch = nonEmptyString(input.branch) ? String(input.branch) : '(unknown)';
  const mergeBase = nonEmptyString(input.mergeBase) ? String(input.mergeBase) : '(unknown)';
  const diffPath = nonEmptyString(input.diffPath) ? String(input.diffPath) : `.ctm-checkpoint/final-${head.slice(0, 12)}.diff`;
  const findings = Array.isArray(input.openFindings) ? input.openFindings : [];
  const reds = Array.isArray(input.landingReds) ? input.landingReds.map(String) : [];
  // With the flag on, the two fixer sentences follow the next-step line — the
  // SAME bytes as `correctionText` and fresh-brief.js's JOB_RULES. Off, this block is byte-identical.
  const noteTestOn = noteTestPrecedenceEnabled();
  return [
    `[CTM takeover] This lane's lead moved from ${fromModel} to ${toModel}: trigger ${trigger} (${renderEvidence(input.evidence)}).`,
    `Branch ${branch} at ${head}; the earlier lead's commits stay on the branch. Fix forward, never reset.`,
    `Reviewed diff: ${diffPath} (merge-base ${mergeBase}).`,
    "Open findings (the reviewer's ledger):",
    ...(findings.length ? findings.map(findingLine) : ['  (none)']),
    `Landing reds on this lane: ${reds.length ? reds.join(', ') : 'none'}`,
    'Next: fix, commit, call memda_checkpoint_review {kind:"final"}; the same reviewer re-reviews.',
    ...(noteTestOn ? [...NOTE_TEST_PRECEDENCE_LINES] : []),
  ].join('\n');
}

module.exports = { renderTakeoverHandoff, findingLine, renderEvidence, headRowsBySlot, pairOwnerSlot };
