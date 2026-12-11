'use strict';

// The one shared reader for the `/api/projects` rows.
//
// WHY THIS FILE EXISTS. `projectRows` is a worktree-worker op that decodes every
// `~/.claude/projects` entry (a backtracking existence search, or a transcript `cwd` read for a
// name too deep for the search), stats the decoded path and stamps a normalized git remote key on
// every surviving row. On a box with a few thousand entries one call costs seconds and tens of MB,
// and it runs on the worker's SINGLE serial lane. Before this file every producer of those rows
// (`apiGetProjects` per HTTP request, `_pathSuggestProjectPaths`, the repo-trust card's
// `listProjectRoots`) issued its OWN worker request, so concurrent callers — the local UI, a peer
// tunnel, a session-forward — each queued a full copy of the entry list behind the running one.
// Nothing coalesced them: the worker queue grew with the arrival rate, and each queued task holds
// its own copy of the decoded-row payload.
//
// WHAT IT DOES. One single-flight around the worker op, keyed by the projects directory (every
// producer resolves the SAME directory from `S.serverConfig.HOME`, so one key is the whole
// fleet), plus a short result TTL. N concurrent callers share ONE worker request; callers that
// arrive inside the TTL window are answered from the cached rows. lib/single-flight.js owns the
// in-flight map, the TTL and its bounded recent-value map; this file only names the key and the
// producer. A failed read is never cached, so a transient worker failure is retried by the next
// caller instead of being pinned for the TTL window.
//
// The rows a caller receives are a fresh array per call (`{ rows: cached.rows.slice() }`), so a
// caller that sorts or splices its own list can neither corrupt the cached one nor another
// caller's. Row OBJECTS are shared and must be treated as read-only — every current caller only
// serializes them (`apiGetProjects`) or maps them to their `path` (`_pathSuggestProjectPaths`,
// the repo-trust card).
//
// TTL=0 (or a negative/garbage value) disables the cache entirely while keeping the single-flight
// join, which is what a caller that must always read live state asks for.

const { createSingleFlight } = require('./single-flight');
const { intFlag, registerFlag } = require('./env-flags');

registerFlag('CTM_PROJECT_ROWS_TTL_MS', {
  kind: 'int',
  default: 5000,
  desc: 'How long GET /api/projects rows (and every other reader of the same rows: '
    + '/api/path-suggest roots, the repo-trust card) are served from one shared worktree-worker '
    + 'read before it is asked again. 0 disables the cache but keeps concurrent callers coalesced. '
    + 'Never a correctness knob: a stale row only delays a newly created project directory showing up.',
  expires: null,
});

const DEFAULT_TTL_MS = 5000;
// A longer TTL stops being "short": the picker and the project list would show a directory the
// owner just removed for minutes. Clamp rather than reject so a mis-set env var still works.
const MAX_TTL_MS = 5 * 60 * 1000;

function resolveTtlMs(ttlMs) {
  const raw = ttlMs === undefined || ttlMs === null ? intFlag('CTM_PROJECT_ROWS_TTL_MS', DEFAULT_TTL_MS) : ttlMs;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(MAX_TTL_MS, Math.floor(value));
}

/**
 * @param {object} deps
 * @param {function} deps.run          `(payload, options) => Promise<{rows}>` — the worker op runner.
 * @param {function} deps.readEntries  `(dir) => string[]` — the project-directory entry names.
 * @param {number} [deps.ttlMs]        result TTL; defaults to CTM_PROJECT_ROWS_TTL_MS.
 * @param {function} [deps.now]        clock seam for tests.
 */
function createProjectRowsFlight({ run, readEntries, ttlMs, now } = {}) {
  if (typeof run !== 'function') throw new TypeError('createProjectRowsFlight: run must be a function');
  if (typeof readEntries !== 'function') throw new TypeError('createProjectRowsFlight: readEntries must be a function');
  const flight = createSingleFlight({ name: 'project-rows', ttlMs: resolveTtlMs(ttlMs), now });

  function projectRows(dir, options = {}) {
    const key = String(dir || '');
    return flight.run(key, async () => {
      const entries = readEntries(key);
      const result = await run({ entries }, options);
      return { rows: Array.isArray(result && result.rows) ? result.rows : [] };
    }).then((value) => ({ rows: value.rows.slice() }));
  }

  async function projectPaths(dir, options = {}) {
    const { rows } = await projectRows(dir, options);
    return rows.map((row) => row && row.path).filter(Boolean);
  }

  return { projectRows, projectPaths, stats: () => flight.stats(), clear: () => flight.clear() };
}

module.exports = { createProjectRowsFlight, resolveTtlMs, DEFAULT_TTL_MS, MAX_TTL_MS };
