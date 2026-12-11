'use strict';

// The five retrieval metrics and the three secondary ones, exactly as defined here.
//
// ONE population definition. A gold label is one of `relevant`/`partial`/`irrelevant` (an
// injected note carrying none is UNJUDGED, never counted as irrelevant — an anti-goal). "useful" is
// `relevant` OR `partial`, the same as gonogo's PRIMARY. A turn's gold `needed` is `yes`/`no`;
// `unclear` is excluded from M2 and M3 and counted.
//
// With incomplete labels the metrics use the CONDENSED list (Sakai 2007): an unjudged injected
// note leaves the M1 denominator and is listed in `unjudged`; it is never guessed as non-relevant.
//
// The FOURTH reported ratio is
// M1R — the relevant-ONLY precision of injected notes, the metric the owner's 80% target counts, over
// the SAME condensed denominator M1 uses. M1 (relevant OR partial) stays as a labelled secondary.
//
// All ratios are reported in PERCENT (0..100) so a Δ in "points" is a percentage point, the unit the
// floors and the MIN_EFFECT margins are written in.

const { RECALL_K } = require('./runner');
// The ONE target label. `isTargetRelevant` is the shared leaf's predicate, so this file
// never spells its own `'relevant'`.
const { isTargetRelevant } = require('../../memory/memory-relevance-rubric');

const USEFUL = new Set(['relevant', 'partial']);
const GRADED = { relevant: 2, partial: 1, irrelevant: 0, stale_or_wrong: 0 };
// M4's `k` — the SAME mirrored constant the runner documents (the broker's own recall limit of 5,
// not exported), imported from outside the prose so nothing here re-states it.
const K = RECALL_K;
// M5: M5 is the p95 turn latency, so its percentile is 0.95 (nearest-rank, per `p95` below).
const M5_PERCENTILE = 0.95;
// M3: balanced accuracy is the mean of the two class recalls, ½(TPR + TNR) — the definition of
// the metric, not a tuned weight.
const BALANCED_ACCURACY_WEIGHT = 0.5;

/** The per-turn labels, however the caller shapes them: `{needed, labels:{id:label}}`. */
function qrelsFor(qrels) {
  const src = qrels && typeof qrels === 'object' ? qrels : {};
  const labels = src.labels && typeof src.labels === 'object' ? src.labels : {};
  return {
    needed: typeof src.needed === 'string' ? src.needed : null,
    labels,
    situation: new Set(Array.isArray(src.situation_ids) ? src.situation_ids : []),
  };
}

const pct = (num, den) => (den > 0 ? (100 * num) / den : null);

/** nDCG@k for one turn's injected order against its graded labels (relevant=2, partial=1). */
function ndcgAt(injected, labels, k) {
  let dcg = 0;
  injected.slice(0, k).forEach((id, index) => {
    const rel = GRADED[labels[id]] || 0;
    if (rel > 0) dcg += rel / Math.log2(index + 2);
  });
  const ideals = Object.values(labels)
    .map((label) => GRADED[label] || 0)
    .sort((a, b) => b - a)
    .slice(0, k);
  let idcg = 0;
  ideals.forEach((rel, index) => {
    if (rel > 0) idcg += rel / Math.log2(index + 2);
  });
  return idcg > 0 ? dcg / idcg : null;
}

/**
 * Score ONE replayed turn.
 *
 * @param {{ injected_ids: string[], elapsed_ms?: number }} result  a `replayTurn` result
 * @param {{ turn_key?: string, session_key?: string }} turn
 * @param {{ needed?: string, labels?: Record<string,string>, situation_ids?: string[] }} qrels
 * @returns {{ turn_key: string, session_key: string, m1: {hit:number,den:number},
 *   m2: {need:number,hit:number}|null, m3: {pos:number,pred:number}|null, m4: number|null,
 *   s1:{need:number,hit:number}|null, s2:number|null, latency:number, injected_count:number,
 *   injected_target:number, unjudged:string[] }}
 */
function scoreTurn(result, turn = {}, qrels = {}) {
  const q = qrelsFor(qrels);
  const situation = q.situation;
  const injected = (Array.isArray(result && result.injected_ids) ? result.injected_ids : [])
    .filter((id) => typeof id === 'string' && id && !situation.has(id));
  const labels = q.labels;
  // Judged = the injected notes that carry a gold label in the pool; unjudged = the rest (condensed).
  const judged = injected.filter((id) => Object.prototype.hasOwnProperty.call(labels, id));
  const unjudged = injected.filter((id) => !Object.prototype.hasOwnProperty.call(labels, id));
  const useful = new Set(Object.keys(labels).filter((id) => USEFUL.has(labels[id])));

  // M1 — precision of injected notes (micro, condensed): useful-and-injected over judged-and-injected.
  const m1Hit = injected.filter((id) => useful.has(id)).length;
  const m1 = { hit: m1Hit, den: judged.length };

  // M1R — the relevant-ONLY numerator over the SAME condensed denominator M1 uses: the
  // injected notes whose gold label is the one target label (`relevant` alone, never `partial`).
  const injectedTarget = injected.filter((id) => isTargetRelevant(labels[id])).length;

  // M2 — needed coverage: a needed turn is covered when at least one useful note was injected.
  const m2 = q.needed === 'yes' ? { need: 1, hit: injected.some((id) => useful.has(id)) ? 1 : 0 } : null;

  // M3 — need-decision balanced accuracy: positive = needed, predicted positive = anything injected.
  const m3 = (q.needed === 'yes' || q.needed === 'no')
    ? { pos: q.needed === 'yes' ? 1 : 0, pred: injected.length > 0 ? 1 : 0 }
    : null;

  // M4 — capped recall@k (pool-relative), only over turns whose pool holds a gold-useful note.
  const m4 = useful.size > 0
    ? injected.slice(0, K).filter((id) => useful.has(id)).length / Math.min(K, useful.size)
    : null;

  // S1 — false-injection rate: a needed=no turn that injected at least one note.
  const s1 = q.needed === 'no' ? { need: 1, hit: injected.length > 0 ? 1 : 0 } : null;

  // S2 — nDCG@5 over the injected order.
  const s2 = ndcgAt(injected, labels, K);

  return {
    turn_key: turn.turn_key || null,
    session_key: turn.session_key || null,
    m1,
    m2,
    m3,
    m4,
    s1,
    s2,
    latency: Number.isFinite(result && result.elapsed_ms) ? result.elapsed_ms : null,
    // The RECALL STAGE's own wall ms, carried through from the runner's
    // `retrieval_ms` (`observation.retrieval_ms`). NULL when the turn did not measure one; the
    // aggregate excludes the NULLs. A NEW field — `latency` (M5's input) is unchanged.
    retrieval_ms: Number.isFinite(result && result.retrieval_ms) ? result.retrieval_ms : null,
    injected_count: injected.length,
    injected_target: injectedTarget,
    unjudged,
  };
}

/** p95 (nearest-rank) of a numeric sample, or null when there is none. */
function p95(values) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  const rank = Math.ceil(M5_PERCENTILE * list.length) - 1;
  return list[Math.max(0, Math.min(list.length - 1, rank))];
}

/** p50 (nearest-rank) of a numeric sample, or null when there is none — p95's own form at 0.5. */
function p50(values) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  const rank = Math.ceil(0.5 * list.length) - 1;
  return list[Math.max(0, Math.min(list.length - 1, rank))];
}

const sum = (values) => values.reduce((total, value) => total + value, 0);
const mean = (values) => (values.length ? sum(values) / values.length : null);

/**
 * Aggregate per-turn rows into the metric block.
 *
 * @param {Array} rows  `scoreTurn` outputs
 * @returns {{ M1:number|null, M1R:number|null, M2:number|null, M3:number|null, M4:number|null,
 *   M5:number|null, S1:number|null, S2:number|null, S3:number|null, n_turns:number,
 *   retrieval_ms: { p50:number|null, p95:number|null, n:number } }}
 */
function aggregate(rows) {
  const list = Array.isArray(rows) ? rows : [];
  const m1Hit = sum(list.map((row) => row.m1.hit));
  const m1Den = sum(list.map((row) => row.m1.den));
  // M1R: the relevant-ONLY count over M1's OWN denominator; `pct` yields null when it is 0.
  const m1rHit = sum(list.map((row) => row.injected_target));
  const m2Rows = list.filter((row) => row.m2);
  const m3Rows = list.filter((row) => row.m3);
  const m4Rows = list.filter((row) => typeof row.m4 === 'number');
  const s1Rows = list.filter((row) => row.s1);
  const s2Rows = list.filter((row) => typeof row.s2 === 'number');

  // M3 — balanced accuracy = ½(TPR + TNR); both always-inject and never-inject score the mean (0.5).
  const tp = m3Rows.filter((row) => row.m3.pos === 1 && row.m3.pred === 1).length;
  const fn = m3Rows.filter((row) => row.m3.pos === 1 && row.m3.pred === 0).length;
  const tn = m3Rows.filter((row) => row.m3.pos === 0 && row.m3.pred === 0).length;
  const fp = m3Rows.filter((row) => row.m3.pos === 0 && row.m3.pred === 1).length;
  const tpr = tp + fn > 0 ? tp / (tp + fn) : null;
  const tnr = tn + fp > 0 ? tn / (tn + fp) : null;
  const m3 = tpr !== null && tnr !== null ? 100 * BALANCED_ACCURACY_WEIGHT * (tpr + tnr) : null;

  // S3 — the judged share of everything injected (the condensed-list gap).
  const injectedTotal = sum(list.map((row) => row.injected_count));
  const judgedTotal = m1Den;

  // The RECALL STAGE's own sample — `row.retrieval_ms`, NULLs excluded. A runner
  // result without an observation (a gated turn) and an executor that measured no leg both contribute
  // nothing rather than a zero, so `n` is the honest count of measured turns.
  const retrievalValues = list.map((row) => row.retrieval_ms);

  return {
    M1: pct(m1Hit, m1Den),
    // relevant-only precision, M1's denominator. M1 stays (relevant OR partial), secondary.
    M1R: pct(m1rHit, m1Den),
    M2: pct(sum(m2Rows.map((row) => row.m2.hit)), sum(m2Rows.map((row) => row.m2.need))),
    M3: m3,
    M4: m4Rows.length ? 100 * mean(m4Rows.map((row) => row.m4)) : null,
    M5: p95(list.map((row) => row.latency)),
    S1: pct(sum(s1Rows.map((row) => row.s1.hit)), sum(s1Rows.map((row) => row.s1.need))),
    S2: s2Rows.length ? 100 * mean(s2Rows.map((row) => row.s2)) : null,
    S3: pct(judgedTotal, injectedTotal),
    n_turns: list.length,
    // The recall STAGE's p50/p95/n over the measured turns (NULLs excluded). A NEW
    // field — every existing metric's name and value is untouched, and M5 stays the whole-turn p95.
    retrieval_ms: { p50: p50(retrievalValues), p95: p95(retrievalValues), n: retrievalValues.filter((v) => Number.isFinite(v)).length },
  };
}

module.exports = { scoreTurn, aggregate, p95, p50, USEFUL, RECALL_K: K };
