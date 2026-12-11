'use strict';

// (design ) prune policy for the impact-graph cache directory, owned here instead of in
// tools/test-impact-graph.js: the graph module keeps only the call, this module keeps the policy.
//
// WHY the directory needs bounding at all (the rationale, moved verbatim): the cache name is
// keyed by repository IDENTITY, but a root that is not a git repo falls back to keying by PATH (see
// gitCommonDir in tools/test-impact-graph.js), so every temporary fixture tree mints its OWN cache
// file -- 10,337 of them, 177 MB, measured on $TMPDIR. Nothing ever deletes them, because a cache
// file is only ever re-read and rewritten, never removed. Pruning on write bounds the directory: a
// cache this old cannot be a cache any live caller is about to reuse (a stale file would simply be
// re-parsed), so dropping it costs nothing.
//
// MEASURED DEFECT: the prune ran on EVERY build and statSync'ed every matching file in
// the cache directory -- one cache family reached tens of thousands of files, all younger than
// the 7-day max age, so no build ever removed anything yet every build paid tens of thousands of
// stats (profiling the stuck gate process showed almost all samples in node::fs::Stat). Under gate load
// that exceeded the impact-graph integration test's own budget. A later sweep confined the walk to the
// dedicated directory; this module bounds the walk's cost and the directory's size. So the policy is
// THROTTLED and CAPPED:
//
//   * THROTTLE -- a build prunes at most once per PRUNE_INTERVAL_MS, tracked by a stamp file in the
//     cache directory. Steady state is ONE statSync per build (the stamp), never a directory scan.
//   * STAMP FIRST -- the stamp is touched before the scan, so concurrent builds started after this
//     one skip rather than repeat the same 41k stats.
//   * CAP -- at most IMPACT_CACHE_MAX_FILES matching files survive, so the directory cannot grow
//     back to five figures even on a box that keeps minting fixture caches.
//   * NEVER A FRESH VICTIM -- a file written in the last minute may be another build's just-renamed
//     cache, so the cap never removes it however old the rest of the directory is.

const fs = require('node:fs');
const path = require('node:path');

// BOTH cache families in the one dedicated directory are covered by the same pattern: this file's
// per-repository graph cache AND tools/test-plan.js's per-base-tree base graph (which nothing pruned
// before tmp-leak-sweep). Regex kept verbatim from tools/test-impact-graph.js, the family owner.
const IMPACT_CACHE_FILE_RE = /^(?:ctm-memda-impact-graph-[0-9a-f]{16}|ctm-memda-impact-base-[0-9a-f]{20})\.json$/;
const IMPACT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const IMPACT_CACHE_MAX_FILES = 256;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const PRUNE_STAMP_NAME = 'ctm-memda-impact-graph-prune.stamp';
// The minimum age at which a matching file may become a CAP victim (see "NEVER A FRESH VICTIM").
const PRUNE_VICTIM_MIN_AGE_MS = 60 * 1000;

// One statSync in the steady state: a fresh stamp means this build has nothing to do.
function pruneIsDue(dir, now) {
  try {
    return now - fs.statSync(path.join(dir, PRUNE_STAMP_NAME)).mtimeMs >= PRUNE_INTERVAL_MS;
  } catch {
    /* expected: no prune stamp yet (or it vanished) -- this caller runs the prune */
    return true;
  }
}

// Touched BEFORE the scan, so a concurrent build finds a fresh stamp and skips the same walk.
function touchPruneStamp(dir, now) {
  try {
    const stamp = path.join(dir, PRUNE_STAMP_NAME);
    fs.writeFileSync(stamp, '');
    fs.utimesSync(stamp, now / 1000, now / 1000);
  } catch {
    /* expected: the cache directory is unwritable -- a concurrent build may then prune too, which is harmless */
  }
}

function removeCacheFile(full) {
  try {
    fs.rmSync(full, { force: true });
    return true;
  } catch {
    /* expected: the sibling disappeared (or became unwritable) between readdir and the removal */
    return false;
  }
}

// One statSync per matching file: age-expired files go now, survivors are handed to the cap.
function scanCacheFiles(dir, entries, now) {
  const survivors = [];
  let scanned = 0;
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !IMPACT_CACHE_FILE_RE.test(entry.name)) continue;
    const full = path.join(dir, entry.name);
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(full).mtimeMs;
      scanned += 1;
    } catch {
      /* expected: the sibling disappeared (or became unreadable) between readdir and stat */
      continue;
    }
    if (now - mtimeMs > IMPACT_CACHE_MAX_AGE_MS) {
      if (removeCacheFile(full)) removed += 1;
      continue;
    }
    survivors.push({ full, mtimeMs });
  }
  return { survivors, scanned, removed };
}

function pruneToCap(survivors, now) {
  if (survivors.length <= IMPACT_CACHE_MAX_FILES) return 0;
  let excess = survivors.length - IMPACT_CACHE_MAX_FILES;
  let removed = 0;
  survivors.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const victim of survivors) {
    if (excess === 0) break;
    // Skipped, not counted: the next survivor is a candidate and the excess still owes a removal.
    if (now - victim.mtimeMs < PRUNE_VICTIM_MIN_AGE_MS) continue;
    if (!removeCacheFile(victim.full)) continue;
    removed += 1;
    excess -= 1;
  }
  return removed;
}

// pruneStaleImpactCaches(dir, { now, force }) -> { ran, scanned, removed }
// `ran:false` is the throttled steady state: one statSync, no scan. `force:true` runs the scan
// regardless (tests, and a caller that just proved it holds a fresh cache directory).
function pruneStaleImpactCaches(dir, { now = Date.now(), force = false } = {}) {
  if (!force && !pruneIsDue(dir, now)) return { ran: false, scanned: 0, removed: 0 };
  touchPruneStamp(dir, now);
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    /* expected: the cache directory vanished or is unreadable -- nothing to prune */
    return { ran: true, scanned: 0, removed: 0 };
  }
  const { survivors, scanned, removed } = scanCacheFiles(dir, entries, now);
  return { ran: true, scanned, removed: removed + pruneToCap(survivors, now) };
}

module.exports = {
  pruneStaleImpactCaches,
  IMPACT_CACHE_FILE_RE,
  IMPACT_CACHE_MAX_AGE_MS,
  IMPACT_CACHE_MAX_FILES,
  PRUNE_INTERVAL_MS,
  PRUNE_STAMP_NAME,
};
