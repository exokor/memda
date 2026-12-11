'use strict';

// The LOCAL-FIRST memory leg.
//
// On a configured non-primary the read-through to the home IS the memory leg's answer, and the local
// FTS search runs only after a home REFUSAL (population-readthrough.js partialMemorySearch). A home
// that never answers inside the lookup source budget therefore emptied the whole leg with
// `memda_memory_search_timeout` — even though this box's brain held matching rows.
//
// Starts the local FTS search CONCURRENTLY with the read-through. The read-through still gets the
// full source budget to answer, and when it does the result is returned UNCHANGED (byte-equal to
// today). When it misses the budget the local result is returned instead, marked
// `source.partial = true` with a `home_read_late` coverage gap — never `count: 0`.

const { boolFlag } = require('../../lib/env-flags');

// ON unless MEMDA_LOOKUP_LOCAL_FIRST=0 (every flag defaults on in source; read through the
// one parser so the truthiness spelling is never re-invented here).
function localFirstEnabled() {
  return boolFlag('MEMDA_LOOKUP_LOCAL_FIRST', true);
}

// A sentinel distinct from every value an awaited read-through can resolve to (a result object, or
// `null` for "this machine is local"). Identity comparison is the whole discriminator.
// Grace for the local answer after the read-through budget: the local FTS normally takes tens of ms.
const LOCAL_GRACE_MS = 1000;

const LATE = Symbol('memda_lookup_local_first_late');

/**
 * Race an already-started read-through promise against the source budget. Resolves
 * `{ answered: true, value }` when the read-through settles first (value may be `null`, which means
 * "this machine is local" and leaves the caller's local path in charge), or `{ answered: false }`
 * when the budget elapsed with the read-through still pending. A late rejection is swallowed so it
 * can never surface as an unhandled rejection once the race has settled on the timer.
 */
async function raceReadThrough(readThrough, timeoutMs) {
  readThrough.catch(() => { /* expected: the read-through is slow/down; the budget below answers from the local brain, and this shadow handler just consumes the late rejection */ });
  let timer = null;
  try {
    const raced = await Promise.race([
      readThrough,
      new Promise((resolve) => { timer = setTimeout(() => resolve(LATE), timeoutMs); }),
    ]);
    return raced === LATE ? { answered: false } : { answered: true, value: raced };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Mark a local search result as the late fallback of a read-through that missed its budget. Keeps the
 * local result's own rows and `searchMemdaMemories()` result shape, and adds the markers:
 * `source.partial = true` plus a `home_read_late` coverage gap naming the budget.
 */
function markLocalAnswerLate(local, { timeoutMs, durationMs } = {}) {
  const base = local && typeof local === 'object' && !Array.isArray(local) ? local : {};
  const baseSource = base.source && typeof base.source === 'object' && !Array.isArray(base.source) ? base.source : {};
  const results = Array.isArray(base.results) ? base.results : [];
  return {
    ...base,
    results,
    source: {
      ...baseSource,
      source: 'memda-memory',
      ok: true,
      reason: '',
      error: '',
      timed_out: false,
      partial: true,
      read_through_timeout_ms: timeoutMs,
      duration_ms: durationMs,
      count: results.length,
    },
    coverage: {
      complete: false,
      gaps: [{ code: 'home_read_late', detail: `read-through exceeded ${timeoutMs}ms; local brain answered`, next: null }],
    },
  };
}

/**
 * The lookup MEMORY LEG. Runs the leg's search at the shared source budget and projects its
 * result into the `sources.memories` envelope `lookupMemdaContext` carries. Kept HERE, not inline in
 * the frozen `lookupMemdaContext` (function-size lint: that function has a 200 own-line budget), so
 * the leg's wiring and its markers live in one place.
 *
 * With the kill switch ON the leg bounds ITSELF (the local FTS search races the read-through inside
 * `searchMemdaMemories`), so a second timer here would fire first and replace the local answer with an
 * empty one; with the switch OFF the leg is wrapped exactly as before. The search, the row
 * formatter and the status builder are passed IN so this module holds no edge into 04-evidence-from.
 */
async function runLookupMemoryLeg({ query, limit, filters, terms, embeddingTimeoutMs, timeoutMs }, deps) {
  const { search, format, sourceStatus, withDeadline } = deps;
  const args = { query, limit, filters, terms, hybrid: false, embeddingTimeoutMs }; // The auto-context leg never merges vector/provider hits (no current-state prefilter there)
  const onTimeout = ({ duration_ms, timeout_ms }) => ({
    results: [],
    vector_search_used: false,
    source: sourceStatus('memda-memory', {
      ok: false,
      reason: 'memda_memory_search_timeout',
      error: `Memda memory search exceeded ${timeout_ms}ms`,
      timed_out: true,
      duration_ms,
      timeout_ms,
    }),
  });
  // With local-first ON the race inside searchMemdaMemories answers at timeoutMs; the outer deadline
  // (timeoutMs + LOCAL_GRACE_MS) only bounds a local brain that is itself stuck, so the leg can never hang.
  const memorySearch = localFirstEnabled()
    ? await withDeadline(() => search(args, false, { sourceTimeoutMs: timeoutMs }), timeoutMs + LOCAL_GRACE_MS, onTimeout)
    : await withDeadline(() => search(args), timeoutMs, onTimeout);
  const memoryResults = memorySearch.results.map(format);
  const source = memorySearch.source || {};
  return {
    memoryResults,
    pluginSources: memorySearch.pluginSources,
    // A local-first answer the read-through did not beat is LOUDLY partial and names the
    // miss in `coverage.gaps`; both fields are absent on the ordinary paths.
    envelope: {
      searched: true,
      query,
      filters_applied: Object.fromEntries(Object.entries(filters).filter(([, value]) => Boolean(value))),
      ok: Boolean(source.ok),
      source: source.source,
      reason: source.reason || '',
      error: source.error || '',
      timed_out: Boolean(source.timed_out),
      duration_ms: source.duration_ms,
      timeout_ms: source.timeout_ms,
      vector_search_used: memorySearch.vector_search_used,
      vector: source.vector || null,
      count: memoryResults.length,
      readThrough: source.readThrough || null,
      ...(source.partial ? { partial: true } : {}),
      ...(memorySearch.coverage ? { coverage: memorySearch.coverage } : {}),
    },
  };
}

exports.localFirstEnabled = localFirstEnabled;
exports.runLookupMemoryLeg = runLookupMemoryLeg;
exports.raceReadThrough = raceReadThrough;
exports.markLocalAnswerLate = markLocalAnswerLate;
exports.HOME_READ_LATE_CODE = 'home_read_late';
