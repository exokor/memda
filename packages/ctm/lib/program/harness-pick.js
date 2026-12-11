'use strict';

// (`lib/program/harness-pick.js`): WHICH coding CLI a lane runs. PURE.
//
// Three sources, in order:
//
//   1. `requested` — the EM named a harness. Used as given, `source:'only'`. Never second-guessed here:
//      whether the CLI exists on the chosen machine is the placement filter's job, and whether
//      the id is one CTM can launch is the launch path's job.
//   2. the program CHARTER's `harnesses` — one entry is a decision (`source:'only'`), several entries
//      need a rule.
//   3. several candidates: the SCORECARD rule — the harness with the best win rate among the
//      program's own ended lanes of this lane class, applied only when EVERY candidate has at least
//      SCORECARD_MIN_ENDED ended lanes (the scorecard winner for the lane class when every
//      candidate has ≥10 ended lanes of that class). With no (or not enough) data, EXPLORE: the
//      candidate tried longest ago (or never), so a program with two harnesses actually gathers the
//      data the scorecard rule needs. `source:'explore'`.
//
// The scorecard is a plain object (`{[harness]: {ended, winRate}}`) so this module never reads a DB:
// The scorecard supplies it, and its absence is exactly what "no data" means.

// The floor: a win rate is only meaningful with this much evidence behind it; below it the rule
// explores instead of pretending a 1-of-1 lane is a track record.
const SCORECARD_MIN_ENDED = 10;

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function scorecardEntry(scorecard, harness) {
  const row = scorecard && typeof scorecard === 'object' ? scorecard[harness] : null;
  if (!row || typeof row !== 'object') return null;
  const ended = Number(row.ended);
  const winRate = Number(row.winRate);
  return {
    ended: Number.isFinite(ended) ? ended : 0,
    winRate: Number.isFinite(winRate) ? winRate : 0,
  };
}

function lastChosenAtOf(lastChosenAt, harness) {
  const raw = lastChosenAt && typeof lastChosenAt === 'object' ? lastChosenAt[harness] : null;
  const numeric = typeof raw === 'number' ? raw : Date.parse(String(raw == null ? '' : raw));
  return Number.isFinite(numeric) ? numeric : null;
}

/**
 * @param {{requested?:string|null, candidates?:string[], scorecard?:object,
 *          lastChosenAt?:object, laneClass?:string}} input
 * @returns {{harness:string|null, source:'only'|'scorecard'|'explore', reason?:string, candidates?:string[]}}
 *   `harness:null` means the caller has no candidate at all (its own `no_candidate_harness` refusal);
 *   `reason` then names why.
 */
function pickHarness(input = {}) {
  const requested = nonEmptyString(input.requested) ? String(input.requested).trim() : '';
  if (requested) return { harness: requested, source: 'only' };

  const candidates = (Array.isArray(input.candidates) ? input.candidates : [])
    .filter(nonEmptyString)
    .map((value) => String(value).trim());
  // De-duplicate while keeping the charter's order — the order IS the tie-break below.
  const ordered = [...new Set(candidates)];
  if (!ordered.length) return { harness: null, source: 'explore', reason: 'no_candidates', candidates: [] };
  if (ordered.length === 1) return { harness: ordered[0], source: 'only', candidates: ordered };

  const scored = ordered.map((harness) => ({ harness, entry: scorecardEntry(input.scorecard, harness) }));
  // The scorecard decides only when EVERY candidate has the floor of evidence. One well-run
  // harness beside an untried one is not a comparison, it is an untried candidate — so explore.
  if (scored.every(({ entry }) => entry && entry.ended >= SCORECARD_MIN_ENDED)) {
    scored.sort((a, b) => (b.entry.winRate - a.entry.winRate) || (b.entry.ended - a.entry.ended));
    return { harness: scored[0].harness, source: 'scorecard', candidates: ordered };
  }

  // No usable scorecard data: EXPLORE the least recently tried candidate (never tried sorts first),
  // so the scorecard eventually has something to score.
  let best = ordered[0];
  let bestAt = lastChosenAtOf(input.lastChosenAt, best);
  for (const harness of ordered.slice(1)) {
    const at = lastChosenAtOf(input.lastChosenAt, harness);
    if (at === null && bestAt === null) continue; // both untried: charter order wins
    if (at === null || (bestAt !== null && at < bestAt)) {
      best = harness;
      bestAt = at;
    }
  }
  return { harness: best, source: 'explore', reason: 'no_scorecard_data', candidates: ordered };
}

module.exports = { SCORECARD_MIN_ENDED, pickHarness };
