'use strict';

// The delete endpoint's pre-check op, moved out of git-utils.js (frozen at its file-size
// ceiling); git-utils.js binds it to its own listWorktrees / getUnmergedCommitList.
// The delete
// endpoint's inventory read and its unmerged check as ONE op, classified interactive in
// workers/worktree-worker.js. As two background ops these waited behind a 55 s
// listRichWorktrees and the review registry's statusV2 backlog (60 s + 60 s of silent
// "Deleting…"). Failures are tagged `step` so the API keeps its two distinct 502 codes; the
// resolver's typed refusals (WORKTREE_NOT_FOUND / _AMBIGUOUS / _PROTECTED / _INVALID_PATH /
// _INVENTORY_INVALID) pass through untagged and keep their own status. The unmerged failure also
// carries the resolved branch, so the caller can compose the same message it did before.
function createPrepareWorktreeRemoval({ listWorktrees, resolveWorktreeRemovalTarget, getUnmergedCommitList }) {
  return async function prepareWorktreeRemoval(cwd, options = {}) {
    const { name = '', worktreePath = '', checkUnmerged = true, baseBranch = 'main' } = options;
    let inventory;
    try {
      inventory = await listWorktrees(cwd);
    } catch (error) {
      error.step = 'inventory';
      throw error;
    }
    const target = await resolveWorktreeRemovalTarget(inventory, { name, worktreePath });
    if (!checkUnmerged || !target.branch) return { target, commits: null };
    try {
      return { target, commits: await getUnmergedCommitList(cwd, target.branch, baseBranch) };
    } catch (error) {
      error.step = 'unmerged';
      error.branch = target.branch;
      throw error;
    }
  };
}

module.exports = { createPrepareWorktreeRemoval };
