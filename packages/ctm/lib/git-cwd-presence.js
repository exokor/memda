'use strict';

// Never start git in a folder that does not exist.
// The worktree worker probed 26
// deleted worktrees every 30-second sweep; each probe forked git only for the chdir to fail
// with `ENOENT` / `syscall 'spawn git'`. Checking the folder first costs a stat (~34 µs) and
// skips a failed fork whose cost scales with PATH length. Only a genuinely missing folder is
// short-circuited; every other stat outcome leaves the spawn exactly as it was.

const fs = require('fs');

// requireGitCwd(cwd) -> string. The synchronous half of the same cwd contract, moved here verbatim
// from git-utils.js (`_requireGitCwd`): an empty cwd is refused rather than inheriting CTM's own
// process.cwd(). The asynchronous half below refuses a cwd that names a missing folder.
function requireGitCwd(cwd) {
  const value = typeof cwd === 'string' ? cwd.trim() : '';
  if (value) return value;
  const error = new Error('git cwd is required; refusing to inherit CTM process.cwd()');
  error.code = 'GIT_CWD_REQUIRED';
  throw error;
}

// missingGitCwdError(cwd, args) -> Promise<Error|null>
// Resolves null when `cwd` exists (or when stat fails for any reason other than ENOENT, e.g.
// ENOTDIR/EACCES — the spawn then decides, as today). Resolves an Error shaped like Node's
// spawn failure otherwise, so callers can wrap it exactly as they wrap a real spawn error.
async function missingGitCwdError(cwd, args) {
  try {
    await fs.promises.stat(cwd);
    return null;
  } catch (error) {
    // expected: any stat failure other than ENOENT (ENOTDIR, EACCES, …) is not ours to judge —
    // return null and let the child process report the real failure.
    if (!error || error.code !== 'ENOENT') return null;
    const spawnError = new Error('spawn git ENOENT');
    spawnError.code = 'ENOENT';
    spawnError.errno = -2;
    spawnError.syscall = 'spawn git';
    spawnError.path = 'git';
    spawnError.spawnargs = Array.isArray(args) ? args.slice() : [];
    return spawnError;
  }
}

module.exports = { requireGitCwd, missingGitCwdError };
