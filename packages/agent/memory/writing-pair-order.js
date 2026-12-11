'use strict';

// The pack's ONE pair order, in a module no part of the writing stack requires back.
//
// Both the pack's serve path (`memory/writing-pairs.js` `selectPairs` / `selectPackPairs`) and the
// eval (`memory/writing-eval.js`) call `orderPairs` / `withinPairsBudget` here, so "which pairs are
// shown, in what order, up to what size" has exactly one definition — the drift this exists to
// remove. It replaces the second copy the eval used to carry.
//
// CYCLE-FREE BY CONSTRUCTION: it requires only `lib/exemplar-text.js` (itself a leaf — no require of
// its own), never writing-pairs / writing-pack / writing-profile / writing-eval, so either side can
// require it and `tools/dependency-lint.js` (cycle ceiling 0, `npm run lint`) stays clean.

const { familyTier, surfaceFamily } = require('../lib/exemplar-text');

// The pack's pair count and the pairs' own character cap (the exemplar `budget`
// never counts a pair). Moved here from `memory/writing-pairs.js`, which re-exports both so every
// existing import (`writing-pairs.PACK_K` / `writing-pairs.PAIRS_BUDGET`) keeps working.
const PACK_K = 16;
const PAIRS_BUDGET = 3000;

// A real edit outranks a synthetic pair. These are the two origins the record keeps.
const REAL_EDIT_ORIGINS = Object.freeze(['edit', 'correction']);

/** The pack's origin rank: 0 for a real edit/correction, 1 for every synthetic pair. */
function pairRank(origin) {
  return REAL_EDIT_ORIGINS.includes(origin) ? 0 : 1;
}

/** A missing or invalid `fp_rank` sorts last (the pack's own default). */
function rankValue(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : Number.MAX_SAFE_INTEGER;
}

/**
 * The pack's ONE order for one surface's pairs — the sort `selectPairs` applies, verbatim:
 *  - real edits/corrections first (rank 0), newest first, then id;
 *  - then synthetic pairs by ascending `fp_rank`, then id;
 *  - within each origin rank, the request surface's own channel family first (`familyTier`).
 *
 * The entries carry the ordering keys — `origin`, `family` (the pair's SOURCE-ROW family),
 * `fp_rank`, `timestamp`, `id`. Ties keep the input order (a `--pairs-file` with none of these
 * fields is therefore served in file order). Never mutates the input.
 *
 * @param {object[]} entries
 * @param {string|null} surface  the request surface, or null for a register-only run
 * @returns {object[]} the same entries, in the pack's order
 */
function orderPairs(entries, surface) {
  const requestFamily = surfaceFamily(surface);
  return entries
    .map((entry, index) => ({
      entry,
      index,
      rank: pairRank(entry.origin),
      tier: familyTier(requestFamily, entry.family),
      fpRank: rankValue(entry.fp_rank),
      timestamp: String(entry.timestamp ?? ''),
      id: String(entry.id ?? ''),
    }))
    .sort((a, b) => (
      (a.rank - b.rank)
      || (a.tier - b.tier)
      || (a.rank === 0
        ? (b.timestamp.localeCompare(a.timestamp) || a.id.localeCompare(b.id)) // edit/correction: newest first
        : (a.fpRank - b.fpRank || a.id.localeCompare(b.id)))                  // synthetic: farthest-point order
      || (a.index - b.index) // stable: never let the sort itself reorder equal keys
    ))
    .map((entry) => entry.entry);
}

/**
 * The pack's whole-pair character cap: pairs are taken in order while the running
 * `neutral.length + original.length` stays within `budget`, and the first pair that would pass it
 * STOPS the block (`break`, not a skip) — the pack adds a pair whole or not at all.
 *
 * @param {object[]} pairs
 * @param {number} [budget]
 * @returns {object[]} the pairs that fit, in the given order
 */
function withinPairsBudget(pairs, budget = PAIRS_BUDGET) {
  const kept = [];
  let chars = 0;
  for (const pair of pairs) {
    const size = String(pair.neutral ?? '').length + String(pair.original ?? '').length;
    if (chars + size > budget) break;
    chars += size;
    kept.push(pair);
  }
  return kept;
}

module.exports = {
  PACK_K,
  PAIRS_BUDGET,
  REAL_EDIT_ORIGINS,
  pairRank,
  rankValue,
  orderPairs,
  withinPairsBudget,
};
