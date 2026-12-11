'use strict';
/**
 * Bounded per-directory watch budget for the JSONL watcher (lib/fs-watcher.js).
 *
 * Symptom this exists for: after a CTM boot on a Linux box the watcher attached one
 * non-recursive fs.watch per project directory under the provider root, which
 * exhausted `fs.inotify.max_user_watches` and produced a flood of
 * `ENOSPC: System limit for number of file watchers reached` lines — one per failed
 * attach. The watch count has to be O(1) in the number of project dirs, not O(dirs).
 *
 * Two independent, configurable bounds:
 *   - an ACTIVE WINDOW — only project dirs whose mtime is within `activeWindowMs` are candidates;
 *   - a HARD CAP — at most `maxWatches` dirs are watched, most-recently-modified first.
 *
 * Dirs outside the set are NOT lost: the root-dir watch still attaches a brand-new dir under a
 * root, and the 60 s scan still walks (diffs) every dir, so an unwatched dir's files are indexed
 * on the next tick and the dir is promoted — evicting the least-recently-modified watched dir —
 * once it is active again.
 *
 * An OS watch-limit failure (ENOSPC/EMFILE/ENFILE) is handled as an EPISODE, never per directory:
 * the first failure opens one episode (reported once with the count of dirs falling back to the
 * scan), suspends further attach attempts for `backoffMs`, and is only reported again after a
 * probe attach survives a whole scan with no failure (the OS limit came back) and a later
 * exhaustion opens a NEW episode.
 */

const DEFAULT_MAX_WATCHES = 256;
const DEFAULT_ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_WATCH_LIMIT_BACKOFF_MS = 60 * 1000; // one 60 s scan tick
const WATCH_LIMIT_CODES = new Set(['ENOSPC', 'EMFILE', 'ENFILE']);

function isWatchLimitError(error) {
  if (!error) return false;
  return WATCH_LIMIT_CODES.has(String(error.code || '').toUpperCase());
}

/**
 * Pick the dirs to watch. `candidates` is [{ key, mtimeMs }].
 * Returns a Set of keys: the candidates whose mtime is inside the active window, ranked
 * most-recently-modified first, truncated to `maxWatches`. Array#sort is stable, so equal mtimes
 * keep the caller's order (the readdir order of a root).
 */
function selectWatchSet(candidates, {
  now = Date.now(),
  activeWindowMs = DEFAULT_ACTIVE_WINDOW_MS,
  maxWatches = DEFAULT_MAX_WATCHES,
} = {}) {
  const requestedCap = Math.floor(Number(maxWatches));
  const cap = Number.isFinite(requestedCap) && requestedCap >= 1 ? requestedCap : DEFAULT_MAX_WATCHES;
  const windowMs = Math.max(0, Number(activeWindowMs) || 0);
  const cutoff = now - windowMs;
  const ranked = [];
  for (const candidate of candidates || []) {
    if (!candidate) continue;
    const mtimeMs = Number(candidate.mtimeMs) || 0;
    if (mtimeMs >= cutoff) ranked.push({ key: candidate.key, mtimeMs });
  }
  ranked.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const out = new Set();
  for (const entry of ranked) {
    if (out.size >= cap) break;
    out.add(entry.key);
  }
  return out;
}

/**
 * Watch-limit episode state (see the file header).
 *   noteFailure(error, at) → true only for the FIRST failure of a new episode (the caller reports
 *                            that one; later failures in the same episode are counted silently).
 *   noteProbe()            → an attach was attempted while an episode was open. If the pass it
 *                            belongs to produces no failure, the next pass calls noteSuccess().
 *   noteSuccess()          → the episode is over (the OS limit came back).
 *   isSuspended(at)        → do not attempt new attaches now; the scan retries after the backoff.
 */
function createWatchLimitEpisode({ backoffMs = DEFAULT_WATCH_LIMIT_BACKOFF_MS } = {}) {
  const windowMs = Math.max(0, Number(backoffMs) || 0);
  let state = null; // { code, startedAt, failures, suspendedUntil, probing }

  return {
    noteFailure(error, at = Date.now()) {
      if (state) {
        state.failures += 1;
        state.suspendedUntil = at + windowMs;
        state.probing = false;
        return false;
      }
      state = {
        code: String((error && error.code) || 'ENOSPC'),
        startedAt: at,
        failures: 1,
        suspendedUntil: at + windowMs,
        probing: false,
      };
      return true;
    },
    noteProbe() { if (state) state.probing = true; },
    noteSuccess() { state = null; },
    isSuspended(at = Date.now()) { return !!state && at < state.suspendedUntil; },
    isActive() { return !!state; },
    snapshot() { return state ? { ...state } : null; },
  };
}

module.exports = {
  DEFAULT_MAX_WATCHES,
  DEFAULT_ACTIVE_WINDOW_MS,
  DEFAULT_WATCH_LIMIT_BACKOFF_MS,
  WATCH_LIMIT_CODES,
  isWatchLimitError,
  selectWatchSet,
  createWatchLimitEpisode,
};
