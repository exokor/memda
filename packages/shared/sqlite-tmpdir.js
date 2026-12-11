'use strict';

// The SQLite TEMP-FILE PIN for the two long-lived production processes (CTM and Memda).
//
// WHY THIS EXISTS. SQLite spills a statement's working storage to a TEMP FILE whenever the statement
// needs more than its page cache: building an index, sorting for ORDER BY / GROUP BY / DISTINCT,
// materialising a CTE, holding a TEMP table that outgrew the cache. The unix VFS picks that file's
// directory ONCE per process (os_unix.c `unixTempFileDir()`): `$SQLITE_TMPDIR`, then `$TMPDIR`, then
// `$TMP`, then `/var/tmp`, `/usr/tmp`, `/tmp` -- the FIRST entry that `stat()`s as a directory, and
// the answer is cached in a `static` for the rest of the process.
//
// With neither variable set the VFS stops at `/var/tmp`. Under a write fence (Landlock, or any
// sandbox that grants writes only to the data home) -- or on a host where `/var/tmp` is missing, tiny
// or read-only -- the CREATE is denied, and SQLite reports `SQLITE_CANTOPEN` / "unable to open
// database file" against the DATABASE path, never the temp path. The exposed product sites are the
// plain VACUUM in the legacy purge (db/parts/16-create-backup.js), the brain schema-ladder index
// builds, the CTM schema-ladder index builds, and the conversation-storage migration on the first
// boot of a new build. The migrator already repaired its own copy of this cause
// (packages/installer/lib/migrate/sqlite-tmpdir.js); this is the same pin for the two daemons, which had none.
//
// WHAT IT DOES. Before the FIRST database is opened -- and before any child process is spawned, so a
// child (the db-owner worker) inherits the placement -- point `$SQLITE_TMPDIR` at
// `<data home>/.sqlite-tmp`, created 0700. A caller that already set `$SQLITE_TMPDIR` explicitly
// wins: the variable is then LEFT ALONE (that is a deliberate placement, and the caller may be
// pointing at a tmpfs), and nothing is created.
//
// ORDERING. node:sqlite links SQLite statically, and the VFS reads the variable LAZILY, at the first
// temp-file creation, so there is no separate "library init" step to beat -- the pin only has to
// happen before the process's first database is opened. CTM calls it as the first statement of its
// entry loader; Memda calls it immediately after the module that resolves the data home, and before
// its own `main()` is invoked. See tests/sqlite-tmpdir-boot.test.js in both projects.
//
// NEVER REMOVED. Several processes share the directory and SQLite unlinks each temp file right after
// it closes it, so the directory is normally empty. A FIXED name (not per-pid) means a process that
// died mid-spill leaves nothing behind for the next one to trip over. A pin that cannot be created is
// a WARNING, never a refusal: the process keeps the behaviour it had before this module existed.

const fs = require('node:fs');
const path = require('node:path');

// Dot-prefixed so it never collides with a data file in the home.
const TMP_DIR_NAME = '.sqlite-tmp';
// The variable SQLite's unix VFS consults FIRST (`unixTempFileDir`) -- which is what makes this pin
// stronger than exporting `$TMPDIR` (that one is also any other library's temp root).
const ENV_NAME = 'SQLITE_TMPDIR';

/**
 * Point SQLite's temp files inside the data home, before the process opens its first database.
 *
 * @param {object} options
 * @param {string} options.dataDir the data home the caller already resolved (the directory its
 *   databases live in) -- this module never re-implements that resolution.
 * @param {object} [options.fs] the fs seam (node:fs by default), so a failure path is testable.
 * @param {object} [options.env] the environment to pin (process.env by default).
 * @param {(message: string) => void} [options.warn] where a pin that could not be created is reported
 *   (console.warn by default).
 * @returns {{ dir: string|null, owner: 'caller'|'self'|'none', created: boolean }}
 */
function pinSqliteTempDir({ dataDir, fs: fsImpl = fs, env = process.env, warn } = {}) {
  const say = typeof warn === 'function' ? warn : (message) => console.warn(message);
  const handle = { dir: null, owner: 'none', created: false };

  // A caller that already placed the temp dir said what it wants; this module only supplies a default.
  const already = env ? env[ENV_NAME] : undefined;
  if (typeof already === 'string' && already.length) {
    handle.dir = already;
    handle.owner = 'caller';
    return handle;
  }

  // No home to pin (a usage error the caller is about to refuse): nothing is created, and nothing is
  // pinned -- a pin relative to the process's own cwd is not this module's to choose.
  if (typeof dataDir !== 'string' || !dataDir.length) return handle;

  const dir = path.join(path.resolve(dataDir), TMP_DIR_NAME);
  try {
    // `recursive` because the data home itself may not exist yet on a first boot and this pin must not
    // be the reason a boot fails. An existing directory keeps its mode through mkdir, and umask trims
    // a requested one: the pin is owner-only, so it is stated here and enforced on the next line.
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if ((fsImpl.statSync(dir).mode & 0o777) !== 0o700) fsImpl.chmodSync(dir, 0o700);
  } catch (error) {
    // REPORT: the boot keeps the behaviour it had before this module existed (SQLite's own default
    // placement, with the variable UNSET) instead of failing for a reason the caller did not ask
    // about. The one line names the path and the errno; the errno is the whole diagnosis.
    const errno = (error && error.code) || (error && error.errno) || 'ERR';
    say(`[sqlite-tmpdir] could not create ${dir} (${errno}: ${(error && error.message) || error}); ${ENV_NAME} left unset -- a spilling sort would use SQLite's own default`);
    return handle;
  }

  handle.dir = dir;
  handle.owner = 'self';
  handle.created = true;
  env[ENV_NAME] = dir;
  return handle;
}

module.exports = { pinSqliteTempDir, TMP_DIR_NAME, ENV_NAME };
