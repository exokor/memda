'use strict';

// The ONE decision surface a caller reads. It answers "which recipe does this turn get?"
// and nothing else: the whole point is that v1 (`packages/shared/job-kind.js`) is a FALLBACK INPUT,
// never a second decider the callers re-run for themselves.
//
// Three sources, in order (first that applies wins):
//   knn     a similarity-weighted vote over the owner's own labelled examples clears the
//                label's calibrated threshold (memory/route-knn.js + kv `router.thresholds.v1`).
//   sticky  the previous turn's route is inherited for a short follow-up.
//   v1      the caller-supplied `classifyJobKind` verdict, mapped onto a route label.
//
// This module contains NO regex over prompt text and never calls `classifyJobKind` itself — v1
// arrives as the `v1` argument — so "the router matched a word" can never be how a label is chosen.
// The only text-shaped rule here is the length bound, which is a declared constant, not a cue.
//
// Similarity is computed from STORED vectors (route-knn.js explains why: the live store quantises to
// int8 and its distance cannot be rescaled). The query side embeds `text` through the existing
// query-embedding cache (lib/query-embed-cache.js), bounded by `budgetMs`; on a cache miss or a
// timeout there is no vector, so the router abstains from kNN and falls through to v1.

const envFlags = require('../lib/env-flags');
const queryEmbedCache = require('../lib/query-embed-cache');
const { v1Label } = require('./router-calibration');
const { nearestRouteExamples, voteLabels, MIN_EXAMPLES_PER_LABEL } = require('./route-knn');
const { THRESHOLDS_KV_KEY } = require('./router-calibration');

const ROUTER_VERSION = 'route/v1';

// As data: the route -> recipe table. `budget` is the NOTICE character budget (the rendered
// briefing, wrapper included); `voice` is whether the owner-voice pack is rendered. Adding a label
// adds a row here, never a regex anywhere.
const RECIPES = Object.freeze({
  owner_prose: Object.freeze({ budget: 4000, voice: true }),
  default: Object.freeze({ budget: 1800, voice: false }),
});

// The declared bounds: a follow-up shorter than this may inherit the previous route, and a route
// of `none` is never inherited (nothing was recognised to continue).
const STICKY_MAX_CHARS = 200;
// The inspection window returned to the caller ("top 5 neighbours").
const TOP_NEIGHBOURS = 5;
// The kNN abstains when no vector arrives within this budget (it does not depend on how
// slow a prompt embedding is, it just stops waiting).
const DEFAULT_BUDGET_MS = 400;
const NONE_LABEL = 'none';

/** The recipe for a route label — the label's own row, or the default. */
function recipeFor(label) {
  if (label && Object.prototype.hasOwnProperty.call(RECIPES, label)) return RECIPES[label];
  return RECIPES.default;
}

/** The flag: default ON; `MEMDA_TASK_ROUTER=0` makes every decision the v1 mapping. */
function taskRouterOn() {
  return envFlags.boolFlag('MEMDA_TASK_ROUTER', true);
}

// The brain's own kv reader, loaded on first use: `../brain` refuses to load in a process whose role
// owns the brain by another route (packages/shared/sqlite-owner-guard.js), and every test that only exercises
// the pure decision passes its own `getKv`.
function defaultGetKv() {
  const brain = require('../brain');
  return (key) => brain.getKv(key);
}

// One bounded line per reason, per PROCESS (the turn-route-ledger.js:103-107 pattern), so a
// wrong-path/wrong-arg bug in a silent `catch` leaves a trace instead of vanishing into a `{}`. Only
// the error CLASS rides it — never the message, which can carry a path or prompt text. A case that is
// absent rather than broken (no thresholds row yet, no kv table) never reaches a `catch` and stays quiet.
const _loggedReasons = new Set();
function logCatchOnce(reason, error) {
  if (_loggedReasons.has(reason)) return;
  _loggedReasons.add(reason);
  const cls = error && (error.code || error.name) ? String(error.code || error.name).slice(0, 40) : 'Error';
  console.error(`[task-router] catch (reason=${reason} class=${cls})`);
}

/** A thresholds object from the kv row: `{ label: number }`, anything else dropped. */
function normalizeThresholds(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [label, value] of Object.entries(raw)) {
    if (typeof label !== 'string' || !label) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 1) continue;
    out[label] = value;
  }
  return out;
}

/**
 * The calibrated thresholds, or `{}`. A threshold is only ever written for a label with at least
 * {@link MIN_EXAMPLES_PER_LABEL} examples, so "the label has a threshold" already IS "the label has
 * enough examples to be routed" — no second count is needed here.
 */
function readThresholds(getKv) {
  if (typeof getKv !== 'function') return {};
  let raw = null;
  try {
    raw = getKv(THRESHOLDS_KV_KEY);
  } catch (error) {
    // REPORT: a kv READ that throws is a broken reader, not an absent row — the router abstains,
    // and the reason is logged once per process. (A brain with no such row returns nothing at all.)
    logCatchOnce('thresholds_read_failed', error);
    return {};
  }
  if (raw && typeof raw === 'object') return normalizeThresholds(raw);
  try {
    return normalizeThresholds(JSON.parse(String(raw)));
  } catch (error) {
    // REPORT: a row that exists but cannot be parsed routes nothing — say so once, with the class.
    logCatchOnce('thresholds_parse_failed', error);
    return {};
  }
}

/** The top-N neighbours in the response shape (ids and labels only, never an example's content). */
function topNeighbours(neighbours) {
  return (Array.isArray(neighbours) ? neighbours : []).slice(0, TOP_NEIGHBOURS).map((neighbour) => ({
    memory_id: String(neighbour.memory_id),
    label: String(neighbour.label),
    similarity: Number(neighbour.similarity) || 0,
  }));
}

function decision(label, source, probability, neighbours) {
  return {
    label: label == null ? null : String(label),
    source,
    probability: typeof probability === 'number' && Number.isFinite(probability) ? probability : null,
    neighbours: neighbours || [],
    router_version: ROUTER_VERSION,
  };
}

/**
 * The decision itself, given an already-resolved (or absent) query vector. PURE: no clock read, no
 * I/O, no embedder — every input arrives as an argument, which is what makes it usable both from the
 * async path below and from a SYNCHRONOUS caller that already holds a cached vector.
 *
 * @param {{brainDb?:object, embeddings?:object, text?:*, vector?:number[]|null, priorRoute?:object|null,
 *   v1?:object|null, thresholds?:object, neighbours?:Array|null, readVector?:Function|null,
 *   nowMs?:number, k?:number}} args
 */
function routeWithVector({
  brainDb, embeddings, text, vector = null, priorRoute = null, v1 = null, thresholds = {},
  neighbours = null, readVector = null, nowMs = Date.now(), k = undefined,
} = {}) {
  const body = String(text == null ? '' : text);

  // A kNN decision needs a vector AND a calibrated threshold for the winning label.
  const thresholdLabels = Object.keys(thresholds || {});
  if (Array.isArray(vector) && vector.length && thresholdLabels.length) {
    const list = Array.isArray(neighbours)
      ? neighbours
      : nearestRouteExamples({ embeddings, brainDb, vector, k, nowMs, readVector });
    const vote = voteLabels(list);
    if (vote.top) {
      const threshold = thresholds[vote.top.label];
      if (typeof threshold === 'number' && vote.top.share >= threshold) {
        return decision(vote.top.label, 'knn', vote.top.share, topNeighbours(list));
      }
    }
  }

  // The previous turn's route is inherited for a short follow-up (and never a `none`).
  const prior = priorRoute && typeof priorRoute === 'object' && !Array.isArray(priorRoute) ? priorRoute : null;
  if (prior && prior.label && prior.label !== NONE_LABEL && body.length < STICKY_MAX_CHARS) {
    return decision(prior.label, 'sticky', null, []);
  }

  // The abstain / cold start path: v1 decides, exactly as it always has.
  return decision(v1Label(v1), 'v1', null, []);
}

/**
 * The query vector for `text`, or null. Cache-first (a synchronous hit), else the shared bounded
 * compute; a timeout or an unavailable embedder is "no vector", never an error.
 */
async function resolveQueryVector({ embeddings, text, budgetMs = DEFAULT_BUDGET_MS }) {
  if (!embeddings || typeof embeddings.computeEmbedding !== 'function') return null;
  const cached = queryEmbedCache.getCachedQueryEmbedding(text, queryEmbedCache.queryEmbedModel(embeddings));
  if (Array.isArray(cached) && cached.length) return cached;
  const vector = await queryEmbedCache.cachedComputeEmbedding(embeddings, text, {
    timeoutMs: Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : DEFAULT_BUDGET_MS,
    label: 'task-router',
  });
  return Array.isArray(vector) && vector.length ? vector : null;
}

/**
 * Route one turn.
 *
 * @param {{brainDb?:object, embeddings?:object, text?:*, priorRoute?:{label?:string}|null,
 *   v1?:object|null, budgetMs?:number, nowMs?:number, getKv?:Function|null,
 *   readVector?:Function|null}} args
 *   `v1` is the caller's `classifyJobKind` verdict (`{family, author}`); this module never runs the
 *   classifier itself. `getKv` defaults to the brain's own kv reader; `readVector` is the test seam
 *   route-knn uses for a neighbour's stored vector.
 * @returns {Promise<{label:string|null, source:'knn'|'sticky'|'v1', probability:number|null,
 *   neighbours:Array<{memory_id:string,label:string,similarity:number}>, router_version:string}>}
 */
async function routeTask({
  brainDb = null, embeddings = null, text = '', priorRoute = null, v1 = null,
  budgetMs = DEFAULT_BUDGET_MS, nowMs = Date.now(), getKv = null, readVector = null,
} = {}) {
  const body = String(text == null ? '' : text);
  if (!taskRouterOn()) return routeWithVector({ text: body, priorRoute, v1 });
  const thresholds = readThresholds(getKv || defaultGetKv());
  const vector = Object.keys(thresholds).length
    ? await resolveQueryVector({ embeddings, text: body, budgetMs })
    : null;
  return routeWithVector({
    brainDb, embeddings, text: body, vector, priorRoute, v1, thresholds, readVector, nowMs,
  });
}

// The SYNCHRONOUS, cache-only twin of `routeTask` was removed with its only caller,
// the MCP preflight's kNN owner-prose hook (mcp-server/parts/03-route-wall.js). Its kNN could only fire
// on a query-embedding cache HIT for the byte-identical text, and the preflight's own key
// (`${query}\n${context}`) is never the one the recall path embeds — so the learned route it produced
// could not occur in production. `routeTask` (async, budget-bounded) is the one entry point now; the
// learned route reaches turns through lib/agent-memory-tools.js#executeRecall.

module.exports = {
  ROUTER_VERSION,
  RECIPES,
  STICKY_MAX_CHARS,
  TOP_NEIGHBOURS,
  DEFAULT_BUDGET_MS,
  NONE_LABEL,
  MIN_EXAMPLES_PER_LABEL,
  THRESHOLDS_KV_KEY,
  recipeFor,
  taskRouterOn,
  readThresholds,
  normalizeThresholds,
  topNeighbours,
  routeWithVector,
  resolveQueryVector,
  routeTask,
};
