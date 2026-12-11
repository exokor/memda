'use strict';

// One SQLite database file is really a SET: the base file plus the sidecars SQLite creates
// beside it — a rollback journal (`-journal`) or, in WAL mode, `-wal` + `-shm`. A write that
// dies partway (ENOSPC, a terminated process, a failed online backup) can strand ANY of them,
// and a stray sidecar is worse than useless: a `-wal` with no base, or a base with a stale
// `-wal`, is garbage no reader can recover.
//
// Canonical: packages/ctm/lib/sqlite-file-set.js — byte-identical copy at
// packages/shared/sqlite-file-set.js (the former packages/agent/shared/sqlite-file-set.js was moved here,
// it had no other copy, so this was a rename, not a de-duplication).
// Two copies because a standalone Memda install has no CTM checkout (packages/agent/agent.js loads CTM
// libs only as optional), so each package requires its own; tests/sqlite-file-set-parity.test.js
// fails the moment the two drift.

/** The base name plus every sidecar of one SQLite database file, in unlink order. */
const SQLITE_SIDECARS = Object.freeze(['', '-journal', '-wal', '-shm']);

/** Unlink `p` and each SQLite sidecar of `p` (`-journal`, `-wal`, `-shm`).
 * ENOENT is the normal case — a sidecar only exists while a writer holds it — and is ignored;
 * any other failure (EACCES, EISDIR, EPERM, …) is rethrown rather than swallowed, because a
 * file set that survived cleanup is exactly the disk leak this helper exists to prevent.
 * Returns the number of files actually removed. */
function removeSqliteFileSet(p, fsModule = require('fs')) {
  if (!p) return 0;
  let removed = 0;
  for (const suffix of SQLITE_SIDECARS) {
    try {
      fsModule.unlinkSync(`${p}${suffix}`);
      removed += 1;
    } catch (err) {
      if (err && err.code === 'ENOENT') continue; // HANDLE: sidecar absent — nothing to reclaim
      throw err; // RETHROW: a real unlink failure must not be swallowed
    }
  }
  return removed;
}

module.exports = { SQLITE_SIDECARS, removeSqliteFileSet };
