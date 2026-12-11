'use strict';

// Review Hub root feed: fs-only, depth-limited directory walk,
// no git at all — a candidate is any directory containing a `.git` entry (file or dir, covers
// both a primary repo and a linked worktree checkout); descent stops there. Extracted into its
// own module (rather than living inline in workers/worktree-worker.js) so it's directly
// requireable from a test without going through a real worker_threads Worker — the worker file
// itself grabs `parentPort` at module load and can't be required outside a worker thread.
//
// Never descends into node_modules/.cache/other dot-dirs; `.claude/worktrees`,
// `.memda/worktrees`, and `.worktrees` are "free" hops (they don't consume the depth budget) so
// a worktree nested under one of those is still found within depth 2 of real navigation.
// Capped at 500 candidates per root.

const fs = require('node:fs');
const path = require('node:path');

const ROOT_SCAN_SKIP_DIRS = new Set(['node_modules', '.cache']);
const ROOT_SCAN_FREE_DOT_DIRS = new Set(['.worktrees']);
// '.claude' and '.memda' are only ever descended into looking for their own 'worktrees' child
// (WORKTREE_PARENT_SEGMENTS in lib/review-repo-admission.js) — any other dot-dir beneath them,
// or anywhere else, is skipped.
const ROOT_SCAN_FREE_DOT_PARENTS = new Set(['.claude', '.memda']);
const ROOT_SCAN_CAP_PER_ROOT = 500;

async function _rootHasDotGit(dir) {
  try {
    await fs.promises.lstat(path.join(dir, '.git'));
    return true;
  } catch {
    return false; /* expected: no .git at this dir is the common (non-repo) case */
  }
}

async function _walkReviewRoot(dir, depthLeft, found) {
  if (found.length >= ROOT_SCAN_CAP_PER_ROOT) return;
  if (await _rootHasDotGit(dir)) { found.push(dir); return; } // stop descending
  if (depthLeft <= 0) return;
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return; /* expected: unreadable/removed dir (permissions, race) is skipped, not a failure */
  }
  for (const entry of entries) {
    if (found.length >= ROOT_SCAN_CAP_PER_ROOT) return;
    if (!entry.isDirectory()) continue; // never follow symlinks here (loop risk); fs-only, no git
    const name = entry.name;
    if (ROOT_SCAN_SKIP_DIRS.has(name)) continue;
    const childPath = path.join(dir, name);
    if (name.startsWith('.')) {
      if (ROOT_SCAN_FREE_DOT_DIRS.has(name)) { await _walkReviewRoot(childPath, depthLeft, found); continue; }
      if (ROOT_SCAN_FREE_DOT_PARENTS.has(name)) {
        let subEntries;
        try {
          subEntries = await fs.promises.readdir(childPath, { withFileTypes: true });
        } catch {
          continue; /* expected: unreadable dot-dir is skipped */
        }
        for (const sub of subEntries) {
          if (sub.isDirectory() && sub.name === 'worktrees') {
            await _walkReviewRoot(path.join(childPath, sub.name), depthLeft, found);
          }
        }
      }
      continue; // any other dot-dir is never descended into
    }
    await _walkReviewRoot(childPath, depthLeft - 1, found);
  }
}

async function scanReviewRoots(rawRoots, rawDepth) {
  const roots = Array.isArray(rawRoots) ? rawRoots.filter((r) => typeof r === 'string' && r) : [];
  const depth = Math.max(0, Math.min(2, Number(rawDepth) || 2));
  const candidates = [];
  for (const root of roots) {
    const found = [];
    try {
      await _walkReviewRoot(root, depth, found);
    } catch {
      /* expected: a root that vanishes mid-walk or errors out yields zero candidates for it */
    }
    candidates.push(...found);
  }
  return candidates;
}

module.exports = { scanReviewRoots };
