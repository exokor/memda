'use strict';

// A PRIVATE COPY of the index `git commit` would write -- the one helper both callers that need a
// tree id without touching the repository's own `<index>`/`<index>.lock` share.
//
// Why it exists: `git write-tree` takes `<index>.lock` to write its
// cache-tree back, so it dies with exit 128
//
//   fatal: Unable to create '<git dir>/index.lock': File exists.
//
// whenever another process holds that lock at the same moment -- and writing the cache-tree back is
// itself an index change a CHECKING phase promises not to make. The commit gate runs its G0 phases
// in parallel in ONE worktree, so both of these raced that way:
//   - `derived-fresh` (tools/landing-derived-paths.js), which failed with that exit 128 in 0 s;
//   - `oss-isolation-lint` (`the export CLI routes --check --staged`), which failed the same way
//     in the post-merge verifier on a box.
//
// The contract, identical for both callers:
//   * the file copied is the index git would commit -- `git rev-parse --path-format=absolute
//     --git-path index`, which honours GIT_INDEX_FILE and a linked worktree's own index;
//   * the copy's path is ABSOLUTE: git resolves a RELATIVE GIT_INDEX_FILE against the CWD of the
//     git process that reads it (tools/privacy/git-plumbing.js:52), not against the caller's;
//   * git replaces the index by renaming its lock over it, so a copy is one whole index, and the
//     copy's own lock belongs to this process alone;
//   * ENOENT on the copy is an EMPTY index and leaves the copy absent (git reads an absent
//     GIT_INDEX_FILE as the empty index); any other copy failure throws, and the caller decides how
//     to report it.
//
// `gitOut(args) -> stdout` is the CALLER's own git exec, so each caller keeps the environment it
// already ran with: tools/landing-derived-paths.js runs git as the operator's environment does, while
// the export CLI reads through tools/privacy/git-plumbing.js, which strips GIT_DIR/GIT_INDEX_FILE
// (tools/git-test-env.js). Giving the two one environment would change which
// index each of them measures, which is exactly what a shared contract must not do.

const fs = require('node:fs');
const path = require('node:path');

// snapshotIndex(dir, gitOut) -> absolute path of a private copy of the index gitOut reads
// The copy is written into `dir` (a caller-owned, caller-removed private directory) as `index`.
function snapshotIndex(dir, gitOut) {
  const index = gitOut(['rev-parse', '--path-format=absolute', '--git-path', 'index']).trim();
  const copy = path.join(dir, 'index');
  try {
    fs.copyFileSync(index, copy);
  } catch (error) {
    /* HANDLE: ENOENT is an empty index (see above); anything else is rethrown to the caller. */
    if (error.code !== 'ENOENT') throw error;
  }
  return copy;
}

module.exports = { snapshotIndex };
