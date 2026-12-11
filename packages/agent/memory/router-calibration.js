'use strict';

// Thresholds
// learned from a replay of the owner's own labelled turns, never written by hand.
//
// The rule is "thresholds are computed daily by replaying the last 120 days of ledger rows
// (leave-one-session-out) and choosing per label the smallest threshold with precision ≥ 0.8;
// stored in kv_store `router.thresholds.v1`. No threshold row ⇒ kNN abstains for that label."
//
// The replay is the real thing, not an approximation of it: every example is routed through the
// SAME `voteLabels` the router calls over the SAME neighbour rule, with its own session excluded, so the
// neighbour set a threshold is measured on is the neighbour set the router will see — except for
// the examples of the session being routed, which is the leave-one-session-out correction (a
// session's turns are near-duplicates of each other, so counting them would inflate every score).
//
// The neighbours come from `nearestAmongExamples` (route-knn.js), the IN-MEMORY twin of the live
// router's `nearestRouteExamples`: the replay already reads every example's stored vector, so it
// scores the same cosine over that in-memory set instead of running one sqlite-vec whole-table KNN
// per example on the daemon's main thread.
//
// Two rows are written:
//   kv router.thresholds.v1  { <label>: <threshold>, … }   labels WITHOUT a threshold are ABSENT
//   kv router.health.v1      the confusion matrix: examples per label, per-label kNN and v1
//                            precision/recall, and the kNN recall split by language
//
// v1 (the frozen fallback) is scored on the same examples from the metadata the router stored
// (`metadata.v1 = { family, author }`) so health compares kNN against v1 instead of asserting kNN
// is better. Nothing here reads a prompt's TEXT: labels, languages and v1 families are all columns
// the ledger already decided.

// NOTE: `../brain` is required LAZILY (below), never at module load. brain.js refuses to load in a
// process whose role owns the brain by another route (packages/shared/sqlite-owner-guard.js), and the
// read-only eval CLI (bin/router-eval.js) requires this module on every invocation — including the
// ones that only read a fixture copy through raw better-sqlite3.
const envFlags = require('../lib/env-flags');
const {
  ROUTE_SOURCE, ROUTE_EXAMPLE_TYPE, K, WINDOW_DAYS, MIN_EXAMPLES_PER_LABEL, DAY_MS,
  loadRouteExamples, nearestAmongExamples, makeYielder, makeStoredVectorReader, voteLabels,
} = require('./route-knn');

const ROUTER_CALIBRATION_JOB = 'router-calibration';
const THRESHOLDS_KV_KEY = 'router.thresholds.v1';
const HEALTH_KV_KEY = 'router.health.v1';

// The threshold grid: 0.30 … 0.90 in 0.05 steps, searched in order so the SMALLEST passing
// threshold wins (a lower threshold routes more turns, i.e. it prefers recall among the settings
// that keep precision ≥ 0.8).
const THRESHOLD_GRID = Object.freeze([0.30, 0.35, 0.40, 0.45, 0.50, 0.55, 0.60, 0.65, 0.70, 0.75, 0.80, 0.85, 0.90]);
const PRECISION_FLOOR = 0.8;
const MIN_PREDICTIONS = 10;

// One bounded line per reason, per PROCESS (the turn-route-ledger.js:103-107 pattern). Only the
// error CLASS rides it, never the message (a message can carry a path).
const _loggedReasons = new Set();
function logCatchOnce(reason, error) {
  if (_loggedReasons.has(reason)) return;
  _loggedReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[router-calibration] catch (reason=${reason} class=${cls})`);
}

// The calibration reads the brain, so it is one home job (shared kv_store row), not per-host work.
const START_DELAY_MS = 40 * 60 * 1000;

function ratio(numerator, denominator) {
  if (!denominator) return 0;
  return numerator / denominator;
}

/** The brain's own kv helpers (brain.js:2609 `setKv`, :2638 `getKv`), loaded on first use. */
function defaultKvStore() {
  const brain = require('../brain');
  return { getKv: (key) => brain.getKv(key), setKv: (key, value) => brain.setKv(key, value) };
}

/** This host's brain handle, loaded on first use (same reason as `defaultKvStore`). */
function defaultOpenBrain() {
  return require('../brain').getDb();
}

/** Rounds to 4 decimals so the kv row (and every diff of it) is stable across runs. */
function round(value) {
  return Math.round(Number(value) * 10000) / 10000;
}

/**
 * v1's label for one example, from the recorded family/author pair.
 *
 * This is a MAP, not a classifier: v1 is frozen as the cold-start fallback, and this only reads
 * what v1 already decided for that turn. Anything else — including a turn v1 had no opinion on — is
 * "none-of-these", and is scored as a NON-prediction rather than as a wrong label.
 */
function v1Label(v1) {
  const family = v1 && typeof v1.family === 'string' ? v1.family : '';
  const author = v1 && typeof v1.author === 'string' ? v1.author : '';
  if (family === 'prose' && author === 'owner') return 'owner_prose';
  if (family === 'code') return 'code';
  if (family === 'research') return 'research';
  return null;
}

/**
 * A reader memoised by memory id. The replay reads the same neighbour vectors once per querying
 * example (90 examples × 60 candidates), and a vector is immutable for the run, so the cache turns
 * thousands of `readLegacyVector` calls back into one per row.
 */
function memoizedReader(readVector, cache = new Map()) {
  return (memoryId) => {
    const key = String(memoryId);
    if (cache.has(key)) return cache.get(key);
    let vector = null;
    try {
      vector = readVector(key);
    } catch {
      vector = null; // expected: one row's stored vector is unreadable — it is skipped, not fatal
    }
    const value = Array.isArray(vector) && vector.length ? vector : null;
    cache.set(key, value);
    return value;
  };
}

/**
 * One replay pass: every example in the window, routed with its own session excluded.
 *
 * The neighbour search is IN-MEMORY (`nearestAmongExamples`), never `nearestRouteExamples`: the
 * replay already reads every example's stored vector here, so a sqlite-vec KNN per example would be
 * one synchronous whole-table search per example, on the daemon's
 * main thread). The pass is async and yields through a shared gate, so a large example set cannot
 * hold the event loop past the yield budget — the daemon's heartbeat keeps beating mid-run.
 *
 * @param {{ clock?: Function }} args `clock` is the injectable wall-clock the yield budget is
 *   measured against (defaults to `Date.now`); a test may advance it to drive the yield.
 * @returns {Promise<{ observations: Array<object>, skipped_no_vector: number }>}
 */
async function replayExamples({ brainDb, embeddings, nowMs, windowDays, k, readVector, clock = Date.now }) {
  const examples = loadRouteExamples(brainDb, { nowMs, windowDays });
  const read = memoizedReader(readVector);
  // Every example's own vector, read ONCE for the whole pass (the same read the old per-example
  // `nearestRouteExamples` call memoised): the pool below carries the vectors the in-memory KNN needs.
  const pool = examples.map((example) => ({ ...example, vector: read(example.id) }));
  const yielder = makeYielder({ now: clock });
  const observations = [];
  let skippedNoVector = 0;
  for (const example of pool) {
    await yielder.maybeYield(); // the between-example gate: a long scan of cheap examples still yields
    const vector = example.vector;
    if (!Array.isArray(vector) || !vector.length) {
      skippedNoVector += 1;
      continue;
    }
    const neighbours = await nearestAmongExamples({
      vector, examples: pool, k,
      excludeSessionRef: example.session_ref, excludeMemoryId: example.id, yielder,
    });
    const vote = voteLabels(neighbours);
    observations.push({
      label: example.label,
      lang: example.lang,
      v1: v1Label(example.v1),
      top: vote.top,
    });
  }
  return { observations, skipped_no_vector: skippedNoVector };
}

/** Counts per label over a list of examples. */
function countsBy(observations, keyOf) {
  const counts = {};
  for (const observation of observations) {
    const key = keyOf(observation);
    if (key == null) continue;
    counts[key] = (counts[key] || 0) + 1;
  }
  return counts;
}

/**
 * kNN precision/recall for one label at one threshold: a prediction of L exists when the vote's
 * winner IS L with a share ≥ t (the routing rule), and it is correct when the example's own label
 * is L.
 */
function knnAtThreshold(observations, label, threshold) {
  let predictions = 0;
  let correct = 0;
  let total = 0;
  for (const observation of observations) {
    if (observation.label === label) total += 1;
    if (observation.top && observation.top.label === label && observation.top.share >= threshold) {
      predictions += 1;
      if (observation.label === label) correct += 1;
    }
  }
  return { predictions, correct, total };
}

/**
 * The smallest grid threshold whose precision ≥ 0.8 and which still predicts at least 10
 * times. `null` means the label has no threshold (and therefore is never routed by kNN).
 */
function chooseThreshold(observations, label) {
  for (const threshold of THRESHOLD_GRID) {
    const { predictions, correct } = knnAtThreshold(observations, label, threshold);
    if (predictions >= MIN_PREDICTIONS && ratio(correct, predictions) >= PRECISION_FLOOR) return threshold;
  }
  return null;
}

/** v1's precision/recall for one label over the same examples. */
function v1Scores(observations, label) {
  let predictions = 0;
  let correct = 0;
  let total = 0;
  for (const observation of observations) {
    if (observation.label === label) total += 1;
    if (observation.v1 === label) {
      predictions += 1;
      if (observation.label === label) correct += 1;
    }
  }
  return { precision: round(ratio(correct, predictions)), recall: round(ratio(correct, total)), n: total };
}

/**
 * The whole calibration: replay, choose thresholds, write both kv rows.
 *
 * @param {{ brainDb: object, embeddings: object, nowMs?: number, log?: object, windowDays?: number,
 *   k?: number, readVector?: Function|null, kvStore?: { getKv: Function, setKv: Function } }} args
 *   `readVector` is the per-example stored-vector read; it defaults to the existing per-entity read
 *   (route-knn's `makeStoredVectorReader`) and a test may inject its own.
 *   `kvStore` defaults to the brain's own kv helpers (brain.js:2609 `setKv` / :2638 `getKv`).
 *   `clock` is the injectable wall-clock the replay's yield budget is measured against.
 */
async function runRouterCalibration({
  brainDb, embeddings, nowMs = Date.now(), log = console, windowDays = WINDOW_DAYS, k = K,
  readVector = null, kvStore = null, clock = Date.now,
} = {}) {
  if (!brainDb || !embeddings) return { skipped: 'no_brain' };
  const reader = typeof readVector === 'function'
    ? readVector
    : makeStoredVectorReader({ brainDb, embeddings });
  if (typeof reader !== 'function') return { skipped: 'no_vector_read' };

  const { observations, skipped_no_vector: skippedNoVector } = await replayExamples({
    brainDb, embeddings, nowMs, windowDays, k, readVector: reader, clock,
  });

  const examplesByLabel = countsBy(observations, (observation) => observation.label);

  const thresholds = {};
  const knn = {};
  for (const label of Object.keys(examplesByLabel).sort()) {
    // A label below the example floor is never routed — it gets no threshold and keeps
    // `threshold: null` in health. Its precision is still REPORTED, because "this label has 10
    // examples and would score 0.3" is the measurement that says the router needs more data.
    const routable = examplesByLabel[label] >= MIN_EXAMPLES_PER_LABEL;
    const threshold = routable ? chooseThreshold(observations, label) : null;
    if (threshold != null) thresholds[label] = threshold;
    // Health reports a label at the threshold it would actually route with; a label with no
    // threshold is reported at the grid's lowest setting so its precision is still visible.
    const observedAt = threshold == null ? THRESHOLD_GRID[0] : threshold;
    const { predictions, correct, total } = knnAtThreshold(observations, label, observedAt);
    knn[label] = {
      precision: round(ratio(correct, predictions)),
      recall: round(ratio(correct, total)),
      n: total,
      predictions,
      threshold,
    };
  }

  const v1 = {};
  for (const label of Object.keys(examplesByLabel).sort()) v1[label] = v1Scores(observations, label);

  const byLang = {};
  for (const lang of ['cjk', 'other']) {
    const slice = observations.filter((observation) => observation.lang === lang);
    const row = {};
    for (const label of Object.keys(examplesByLabel).sort()) {
      const entry = knn[label];
      const at = entry ? (entry.threshold == null ? THRESHOLD_GRID[0] : entry.threshold) : THRESHOLD_GRID[0];
      const { correct, total } = knnAtThreshold(slice, label, at);
      if (!total) continue;
      row[label] = { recall: round(ratio(correct, total)), n: total };
    }
    byLang[lang] = row;
  }

  const health = {
    at: new Date(Number(nowMs)).toISOString(),
    window_days: windowDays,
    examples: observations.length,
    skipped_no_vector: skippedNoVector,
    examples_by_label: examplesByLabel,
    thresholds,
    knn,
    v1,
    by_lang: byLang,
  };

  const store = kvStore || defaultKvStore();
  store.setKv(THRESHOLDS_KV_KEY, JSON.stringify(thresholds));
  store.setKv(HEALTH_KV_KEY, JSON.stringify(health));
  log.log?.(`[router-calibration] ${observations.length} examples replayed; thresholds: ${JSON.stringify(thresholds)}`);
  return health;
}

/**
 * The daily job: the thresholds drift as the owner's prompts drift, so the replay runs once a
 * day. Registration lives elsewhere; this is the descriptor only.
 *
 * The flag is read BEFORE `runIfHome`, so an off flag claims no home slot and costs nothing — the
 * same shape as memory/writing-pairs.js:949.
 */
function routerCalibrationJobDescriptor({ runIfHome, log = console, deps = {} } = {}) {
  const run = deps.runRouterCalibration || runRouterCalibration;
  const openBrain = deps.openBrain || defaultOpenBrain;
  return {
    name: ROUTER_CALIBRATION_JOB,
    placement: 'home', // the kv_store row is shared state: one node computes it for the fleet
    networkClass: 'local', // one passthrough over the brain's own vectors — no model call
    run: () => {
      if (!envFlags.boolFlag('MEMDA_ROUTER_CALIBRATION', true)) return { skipped: 'flag_off' };
      return runIfHome(ROUTER_CALIBRATION_JOB, () => {
        let brainDb = null;
        try {
          brainDb = openBrain();
        } catch (error) {
          // REPORT: the job still skips with 'no_brain' (an absent brain on a non-owner host is
          // expected), but a THROWING open is logged once — otherwise the two are the same silence.
          logCatchOnce('brain_open_failed', error);
          brainDb = null;
        }
        if (!brainDb) {
          log.log?.('[memda] Router calibration: no brain database on this host');
          return { skipped: 'no_brain' };
        }
        return run({
          brainDb,
          embeddings: deps.embeddings || require('../embeddings'),
          readVector: deps.readVector || null,
          kvStore: deps.kvStore || null,
          log,
        });
      });
    },
    intervalMs: DAY_MS,
    pool: 'io', // reads the brain's vectors; no LLM, no embedding call
    lane: 2,
    priority: 8,
    restartCatchupPolicy: 'defer',
    startDelayMs: START_DELAY_MS,
    onError: (err) => log.error('[router-calibration] Error:', err.message),
  };
}

module.exports = {
  ROUTER_CALIBRATION_JOB,
  THRESHOLDS_KV_KEY,
  HEALTH_KV_KEY,
  THRESHOLD_GRID,
  PRECISION_FLOOR,
  MIN_PREDICTIONS,
  START_DELAY_MS,
  ROUTE_SOURCE,
  ROUTE_EXAMPLE_TYPE,
  MIN_EXAMPLES_PER_LABEL,
  v1Label,
  defaultKvStore,
  defaultOpenBrain,
  memoizedReader,
  knnAtThreshold,
  chooseThreshold,
  v1Scores,
  replayExamples,
  runRouterCalibration,
  routerCalibrationJobDescriptor,
};
