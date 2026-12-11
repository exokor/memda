'use strict';

// A boot-time census of WHERE each live Claude session's context window came from, printed
// once per process after the first heartbeat tick where >=1 Claude session in the dirty batch
// has a resolved (non-null) token summary — mirrors the `[model-sync]` latch in
// lib/coding-agent-models.js. Pure/testable: server.js supplies one entry per Claude session in
// THIS TICK'S DIRTY BATCH (never the whole live session set — hence `batch`, not `sessions`,
// in the formatted line): `null` for a session with no `_lastTokenSummary` yet (not yet
// seeded — `pending`, never folded into `unknown`), or that summary's `windowSource` string
// otherwise. This module only tallies + formats.

const CTX_WINDOW_CENSUS_SOURCES = Object.freeze([
  'compact-boundary',
  'prompt-evidence',
  'model-selected-1m',
  'model-facts',
  'in-band',
  // session-token-usage.js/server.js emit these two
  // windowSource literals too (session-token-db: server.js's DB-row token
  // summary path; runtime-context-truth: the runtimeContextTruth fallback
  // source) — they were tallied into `unknown` before this list included
  // them. See tests/ctx-window-census.test.js's source-literal scan.
  'session-token-db',
  'runtime-context-truth',
]);

/**
 * @param {Array<string|null|undefined>} entries one per Claude session in the dirty batch:
 *   `null`/`undefined` = no token summary yet (pending); a string = that summary's windowSource
 *   (a recognized source counts as known; anything else — including the literal 'unknown' —
 *   counts as unknown).
 * @returns {{ batch: number, known: number, unknown: number, pending: number, sourceCounts: Record<string, number> }}
 */
function tallyCtxWindowCensus(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const sourceCounts = {};
  for (const key of CTX_WINDOW_CENSUS_SOURCES) sourceCounts[key] = 0;
  let known = 0;
  let unknown = 0;
  let pending = 0;
  for (const entry of list) {
    if (entry == null) {
      pending += 1;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(sourceCounts, entry)) {
      sourceCounts[entry] += 1;
      known += 1;
    } else {
      unknown += 1;
    }
  }
  return { batch: list.length, known, unknown, pending, sourceCounts };
}

/**
 * @param {{ batch?: number, known?: number, unknown?: number, pending?: number, sourceCounts?: Record<string, number> }} census
 * @returns {string}
 */
function formatCtxWindowCensus(census) {
  const c = census && typeof census === 'object' ? census : {};
  const sourceCounts = c.sourceCounts && typeof c.sourceCounts === 'object' ? c.sourceCounts : {};
  const parts = CTX_WINDOW_CENSUS_SOURCES
    .map((key) => `${key} ${Number(sourceCounts[key]) || 0}`)
    .join(', ');
  const batch = Number(c.batch) || 0;
  const known = Number(c.known) || 0;
  const unknown = Number(c.unknown) || 0;
  const pending = Number(c.pending) || 0;
  return `[ctx-window] batch=${batch} known=${known} unknown=${unknown} pending=${pending} (sources: ${parts})`;
}

module.exports = {
  CTX_WINDOW_CENSUS_SOURCES,
  tallyCtxWindowCensus,
  formatCtxWindowCensus,
};
