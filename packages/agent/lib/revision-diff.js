'use strict';

// The deterministic revision diff. It measures what a revision CHANGED, unit by unit, so the check can
// report kept/edited/removed/added/moved instead of a whole-text similarity that a plain reorder
// hides (a rejected method).
//
// PURE by contract: no I/O, no clock, no randomness, no LLM. The two judges live in their own module;
// this one only ever returns data derived from its two string inputs.
//
// Units are the repo's ONE sentence rule — `splitSentences` (lib/sentence-split.js:13-20) — applied
// LINE first (`splitUnits` below). A line that starts with a list marker is ONE unit (the whole item,
// as counted here); every other line is split after `.`/`!`/`?`. The metric splitter in
// lib/writing-check.js is a DIFFERENT contract and is deliberately not used.
//
// Anchoring and pairing:
//   1. units equal after normalisation are anchored by longest common subsequence (LCS);
//   2. the remaining before/after units are paired greedily, highest tokenJaccard first, at or above
//      EDIT_PAIR_MIN_OVERLAP (0.3), as `edited`;
//   3. unpaired before units are `removed`; unpaired after units are `added`;
//   4. every matched pair (anchored or edited) whose after-index is not on the longest increasing
//      subsequence (LIS) of matched after-indices — taken in before order — is `moved`.
//
// A unit that is BOTH edited and moved reports op `moved` in `changes` (the move is the more
// structural fact) and counts in BOTH `counts.edited` and `counts.moved` (each count answers its own
// question). The counts therefore overlap: kept + edited = matched pairs, and moved <= kept + edited.
// `kept` counts matched pairs whose text is unchanged (a moved-but-unchanged unit is kept AND moved).

const { splitSentences } = require('./sentence-split');
const aiShingleIndex = require('./ai-shingle-index');

// Copied, not required: memory/voice-feedback.js:132-146 owns these two definitions, but this module
// lives in lib/ and lib may not require memory/ (dependency-lint's `shared-memda` ladder). The two
// functions are copied verbatim with their provenance, exactly as memory/voice-feedback.js:72-73
// copies its constants from memory/accepted-finals.js.
function tokensOf(text) {
  return new Set(aiShingleIndex.tokenize(text));
}

function tokenJaccard(left, right) {
  if (!left.size || !right.size) return 0;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared += 1;
  return shared / (left.size + right.size - shared);
}

// Copied, not required: memory/accepted-finals.js:55-56 (the real-pair band), the same floor
// memory/voice-feedback.js:74 copies. Below it a before unit did not come from its after unit — it is
// a replacement, not an edit.
const EDIT_PAIR_MIN_OVERLAP = 0.3;

// The leading list marker is stripped before comparing, so renumbering a list is
// not an edit. Comparison only: the returned `before`/`after` keep the original text.
const LIST_MARKER_RE = /^\s*(\d+[.)]|[-*•])\s+/;

/** The comparison form: drop a leading list marker, then collapse whitespace runs to one space. */
function normaliseUnit(text) {
  return String(text ?? '').replace(LIST_MARKER_RE, '').replace(/\s+/g, ' ').trim();
}

/**
 * The unit rule, LINE first. The draft is split on newline runs; a line that starts with a
 * list marker (`LIST_MARKER_RE`) is ONE unit — the whole item — because the sentence rule breaks after
 * the `.` of an `N.` marker, and a real email numbered `1.`…`8.` would otherwise count each item as
 * two units (`"1."` and the item text) and misreport the revision. Any other line is split with the
 * repo's one sentence rule, so prose still splits after `.`/`!`/`?`. Empty lines contribute nothing.
 * The returned units keep their original text (the marker is stripped only by `normaliseUnit`).
 *
 * @param {*} text anything; `null`/`undefined` yields []
 * @returns {string[]}
 */
function splitUnits(text) {
  const units = [];
  for (const line of String(text ?? '').split(/\n+/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (LIST_MARKER_RE.test(trimmed)) units.push(trimmed);
    else for (const sentence of splitSentences(trimmed)) units.push(sentence);
  }
  return units;
}

/**
 * The LCS of two string arrays, as `[beforeIndex, afterIndex]` pairs, using a canonical
 * reconstruction: the DP is filled from the end and the walk advances `i` on an equal-length tie, so
 * equal inputs always produce the same (maximal, in-order) anchoring. O(n*m) time and space.
 */
function lcsPairs(beforeNorm, afterNorm) {
  const n = beforeNorm.length;
  const m = afterNorm.length;
  if (n === 0 || m === 0) return [];
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = beforeNorm[i] === afterNorm[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (beforeNorm[i] === afterNorm[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

/**
 * The set of sequence POSITIONS that belong to one longest strictly-increasing subsequence of `seq`
 * (distinct numeric values). Standard patience pointers; deterministic. O(n log n).
 */
function lisPositions(seq) {
  const n = seq.length;
  if (n === 0) return new Set();
  const tails = []; // tails[k] = seq position of the smallest tail of an increasing run of length k+1
  const prev = new Array(n).fill(-1);
  for (let i = 0; i < n; i += 1) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]] < seq[i]) lo = mid + 1; else hi = mid;
    }
    prev[i] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = i;
  }
  const positions = new Set();
  let cursor = tails.length ? tails[tails.length - 1] : -1;
  while (cursor !== -1) {
    positions.add(cursor);
    cursor = prev[cursor];
  }
  return positions;
}

/**
 * The deterministic revision diff.
 *
 * Both arguments are segmented by `splitUnits`: line first, so a line starting with a list marker
 * (`1.`, `2)`, `-`, `*`, `•`) is ONE unit however many sentences it carries — the sentence rule alone
 * would split `1. Install …` after the marker's `.` and count it twice. Every other line still splits
 * on `.`/`!`/`?`.
 *
 * @param {*} previousDraft the version the owner last saw; `null`/`undefined` yields no before units
 * @param {*} draft the revision
 * @returns {{
 *   before: string[], after: string[],
 *   changes: Array<{op: 'edited'|'removed'|'added'|'moved', before: number|null, after: number|null}>,
 *   counts: {kept: number, edited: number, removed: number, added: number, moved: number},
 * }}
 */
function diffRevision(previousDraft, draft) {
  const before = splitUnits(previousDraft);
  const after = splitUnits(draft);
  const beforeNorm = before.map(normaliseUnit);
  const afterNorm = after.map(normaliseUnit);

  const pairs = []; // { before, after, edited, moved }
  const matchedBefore = new Set();
  const matchedAfter = new Set();

  // 1. Anchor equal units by LCS.
  for (const [i, j] of lcsPairs(beforeNorm, afterNorm)) {
    matchedBefore.add(i);
    matchedAfter.add(j);
    pairs.push({ before: i, after: j, edited: false, moved: false });
  }

  // 2. Greedy-pair the remaining units, highest tokenJaccard first, at or above the floor. Ties break
  // on before-index then after-index so the pairing is deterministic. A pair whose comparison forms
  // are equal is an anchored (kept) unit that the LCS left over — never an edit (a reorder).
  const remainingBefore = [];
  for (let i = 0; i < before.length; i += 1) if (!matchedBefore.has(i)) remainingBefore.push(i);
  const remainingAfter = [];
  for (let j = 0; j < after.length; j += 1) if (!matchedAfter.has(j)) remainingAfter.push(j);

  // Tokenise each remaining unit ONCE (a naive inner-loop `tokensOf` re-tokenises every after
  // unit for every before unit, which pushed 400x400 past the 200 ms budget).
  const beforeTokens = new Map(remainingBefore.map((i) => [i, tokensOf(beforeNorm[i])]));
  const afterTokens = new Map(remainingAfter.map((j) => [j, tokensOf(afterNorm[j])]));
  const candidates = [];
  for (const i of remainingBefore) {
    const left = beforeTokens.get(i);
    for (const j of remainingAfter) {
      const overlap = tokenJaccard(left, afterTokens.get(j));
      if (overlap >= EDIT_PAIR_MIN_OVERLAP) candidates.push({ i, j, overlap });
    }
  }
  candidates.sort((a, b) => b.overlap - a.overlap || a.i - b.i || a.j - b.j);
  const usedBefore = new Set();
  const usedAfter = new Set();
  for (const { i, j } of candidates) {
    if (usedBefore.has(i) || usedAfter.has(j)) continue;
    usedBefore.add(i);
    usedAfter.add(j);
    pairs.push({ before: i, after: j, edited: beforeNorm[i] !== afterNorm[j], moved: false });
  }

  // 3. `moved`: matched pairs in before order whose after-index is off the LIS.
  pairs.sort((a, b) => a.before - b.before);
  const onLis = lisPositions(pairs.map((pair) => pair.after));
  pairs.forEach((pair, position) => { pair.moved = !onLis.has(position); });

  // 4. Counts and the change list.
  const matchedBeforeSet = new Set(pairs.map((pair) => pair.before));
  const matchedAfterSet = new Set(pairs.map((pair) => pair.after));
  const removed = [];
  for (let i = 0; i < before.length; i += 1) if (!matchedBeforeSet.has(i)) removed.push(i);
  const added = [];
  for (let j = 0; j < after.length; j += 1) if (!matchedAfterSet.has(j)) added.push(j);

  const changes = [];
  let pairCursor = 0;
  for (let i = 0; i < before.length; i += 1) {
    const pair = pairs[pairCursor] && pairs[pairCursor].before === i ? pairs[pairCursor] : null;
    if (pair) {
      if (pair.moved) changes.push({ op: 'moved', before: pair.before, after: pair.after });
      else if (pair.edited) changes.push({ op: 'edited', before: pair.before, after: pair.after });
      pairCursor += 1;
    } else {
      changes.push({ op: 'removed', before: i, after: null });
    }
  }
  for (const j of added) changes.push({ op: 'added', before: null, after: j });

  return {
    before,
    after,
    changes,
    counts: {
      kept: pairs.filter((pair) => !pair.edited).length,
      edited: pairs.filter((pair) => pair.edited).length,
      removed: removed.length,
      added: added.length,
      moved: pairs.filter((pair) => pair.moved).length,
    },
  };
}

// The severity a revision_out_of_scope finding ships with is set by the measured precision
// (blocking only at precision >= 0.8). The scope judge measured at precision 0.9706 in all 3 runs, so this
// finding ships BLOCKING (`ok: false` unless disputed); non-verbatim feedback demotes it to advisory.
const REVISION_SCOPE_SEVERITY = 'blocking';

function scopeFinding({ unitBefore, unitAfter, previousText }) {
  return {
    code: 'revision_out_of_scope',
    severity: REVISION_SCOPE_SEVERITY,
    unit_before: unitBefore ?? null,
    unit_after: unitAfter ?? null,
    // The text to restore; '' for an unrequested add.
    previous_text: previousText ?? '',
    claim: '',
    nearest_quote: '',
    quote_verified: false,
    disputed: false,
  };
}

/**
 * The allow table. A change the feedback did not ask for raises `revision_out_of_scope`
 * carrying the before unit's previous text ('' for an unrequested add). The table:
 *
 *   - `edit` allows an `edited` unit;
 *   - `delete` allows a `removed` unit;
 *   - `move` allows a `moved` unit;
 *   - `split` / `merge` allow `edited` and `added` (one added unit per such target);
 *   - a `global` entry `all` allows everything; `tone` / `length` allow `edited`;
 *     `structure` / `order` allow `moved`;
 *   - the first `adds` added units are requested; any further add is a finding.
 *
 * Pure: `targets` are assumed already verified by the caller (unverified quotes are dropped).
 *
 * @param {{
 *   before?: string[], changes?: Array<{op: string, before: number|null, after: number|null}>,
 *   targets?: Array<{unit: number, intent: string}>, global?: string[], adds?: number,
 * }} args
 * @returns {Array<object>} the out-of-scope findings, in `changes` order
 */
function scopeFindings({ before = [], changes = [], targets = [], global = [], adds = 0 } = {}) {
  const globals = new Set(Array.isArray(global) ? global : []);
  const intentsByUnit = new Map();
  for (const target of Array.isArray(targets) ? targets : []) {
    if (!target || typeof target.unit !== 'number') continue;
    if (!intentsByUnit.has(target.unit)) intentsByUnit.set(target.unit, new Set());
    intentsByUnit.get(target.unit).add(String(target.intent));
  }

  let splitMergeAllowance = 0;
  for (const intents of intentsByUnit.values()) {
    if (intents.has('split') || intents.has('merge')) splitMergeAllowance += 1;
  }
  const requestedAdds = (Number.isFinite(adds) && adds > 0 ? Math.trunc(adds) : 0) + splitMergeAllowance;

  const findings = [];
  let addedSeen = 0;
  for (const change of Array.isArray(changes) ? changes : []) {
    if (!change) continue;
    const op = String(change.op);
    if (op === 'added') {
      addedSeen += 1;
      if (globals.has('all') || addedSeen <= requestedAdds) continue;
      findings.push(scopeFinding({ unitBefore: null, unitAfter: change.after, previousText: '' }));
      continue;
    }
    if (globals.has('all')) continue;
    const intents = intentsByUnit.get(change.before) || new Set();
    let allowed = false;
    if (op === 'edited') {
      allowed = intents.has('edit') || intents.has('split') || intents.has('merge')
        || globals.has('tone') || globals.has('length');
    } else if (op === 'removed') {
      allowed = intents.has('delete');
    } else if (op === 'moved') {
      allowed = intents.has('move') || globals.has('structure') || globals.has('order');
    }
    if (allowed) continue;
    findings.push(scopeFinding({
      unitBefore: change.before,
      unitAfter: change.after,
      previousText: String((Array.isArray(before) ? before[change.before] : undefined) ?? ''),
    }));
  }
  return findings;
}

module.exports = {
  diffRevision,
  scopeFindings,
  EDIT_PAIR_MIN_OVERLAP,
  REVISION_SCOPE_SEVERITY,
};
