'use strict';

const path = require('node:path');

// Step-finish diff budget = 3x this boundary's own step-start capture time,
// clamped. The step-start capture measures what this repo costs on this host.
const TURN_DIFF_BUDGET_FACTOR = 3;
const TURN_DIFF_BUDGET_MIN_MS = 250;
const TURN_DIFF_BUDGET_MAX_MS = 2000;

function turnDiffBudgetMs(captureMs) {
  const measured = Number(captureMs) || 0;
  return Math.min(TURN_DIFF_BUDGET_MAX_MS, Math.max(TURN_DIFF_BUDGET_MIN_MS, TURN_DIFF_BUDGET_FACTOR * measured));
}

function capturedRelativePaths(cwd, files) {
  const root = path.resolve(cwd);
  const paths = new Set();
  for (const file of files || []) {
    if (typeof file !== 'string' || !file) continue;
    const relative = path.relative(root, path.resolve(root, file));
    if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) continue;
    paths.add(relative.split(path.sep).join('/'));
  }
  return [...paths].sort();
}

// The exact diff failed: fall back to a path listing, drawing on what remains of
// the same budget (never below the minimum).
async function coarseTurnDiff({ sideGitSnapshot, cwd, boundary, error, budgetMs, elapsedMs }) {
  const baselineExcluded = new Set(boundary.worktree.excludedPaths || []);
  let coarsePaths = capturedRelativePaths(cwd, boundary.capturedFiles);
  let pathsError = null;
  if (sideGitSnapshot?.listChangedPaths) {
    try {
      coarsePaths = await sideGitSnapshot.listChangedPaths({
        cwd,
        fromCommit: boundary.worktree.commit,
        timeoutMs: Math.max(TURN_DIFF_BUDGET_MIN_MS, budgetMs - elapsedMs()),
      });
    } catch (listError) {
      // Keep the per-tool capturedFiles as partial evidence, but say why.
      pathsError = listError.code || listError.message || 'changed_paths_unavailable';
    }
  }
  return {
    files: [],
    filePaths: coarsePaths.filter((file) => !baselineExcluded.has(file)),
    totalAdditions: 0,
    totalDeletions: 0,
    patch: '',
    elapsedMs: elapsedMs(),
    coarse: true,
    reason: error.code || error.message || 'turn_diff_unavailable',
    ...(pathsError ? { pathsError } : {}),
  };
}

module.exports = { turnDiffBudgetMs, coarseTurnDiff };
