'use strict';

// The ONE null-preserving count reader the server
// side shares. `lib/session-standup.js` used to carry these two helpers inline, which pushed it over
// its file-size ceiling; the helpers are small and pure, so they live here instead.
//
// countOrNull(n) — a real, finite, non-negative integer, or null. `undefined`, `null`, `''`, NaN,
//   Infinity, a negative and any non-number all read null: a count this process cannot stand behind
//   renders no digit rather than a fabricated 0. A genuine 0 reads 0.
// firstKnownCount(...values) — the first value that is a known count. A known 0 is a value and never
//   falls through to the next name (an `||` chain reads "0" as "try the next field").
function countOrNull(value) {
  return Number.isInteger(value) && value >= 0 ? value : null;
}

function firstKnownCount(...values) {
  for (const value of values) {
    const count = countOrNull(value);
    if (count !== null) return count;
  }
  return null;
}

// The four counts a worktree evidence line needs, none of them coerced. `trackedDirtyFiles` is the
// explicit field when known, else the dirty total minus the untracked count ONLY when both are known;
// with the split unknown the known dirty total is reported as-is, and with the total unknown too it
// stays null (nothing renders). `localCommits` walks the fallback names for the main checkout and the
// single `unmergedCommits` elsewhere.
function worktreeCounts(worktree) {
  const dirtyFiles = countOrNull(worktree.dirtyFiles);
  const untrackedFiles = countOrNull(worktree.untrackedFiles);
  const explicitTracked = countOrNull(worktree.trackedDirtyFiles);
  const trackedDirtyFiles = explicitTracked != null
    ? explicitTracked
    : (dirtyFiles != null && untrackedFiles != null ? Math.max(0, dirtyFiles - untrackedFiles) : dirtyFiles);
  const localCommits = worktree.isMain
    ? firstKnownCount(worktree.unpushedCommits, worktree.ahead, worktree.unmergedCommits)
    : countOrNull(worktree.unmergedCommits);
  return { dirtyFiles, untrackedFiles, trackedDirtyFiles, localCommits };
}

module.exports = { countOrNull, firstKnownCount, worktreeCounts };
