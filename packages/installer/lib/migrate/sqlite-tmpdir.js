'use strict';

// The SQLite TEMP-FILE PIN (a repair verb must write only inside the directory it was pointed at).
//
// WHY THIS EXISTS. SQLite spills to a TEMP FILE whenever a statement needs more working storage than
// its page cache: building an index, sorting for GROUP BY/ORDER BY/DISTINCT, materialising a CTE,
// holding a TEMP table that outgrew the cache. The unix VFS picks that file's directory once per
// process (os_unix.c `unixTempFileDir()`): `$SQLITE_TMPDIR`, then `$TMPDIR`, then `$TMP`, then
// `/var/tmp`, `/usr/tmp`, `/tmp` -- the FIRST entry that `stat()`s as a directory, and the answer is
// cached in a `static` for the rest of the process.
//
// That is a WRITE outside `--data`. Under a write fence (Landlock, or any sandbox that grants writes
// only to the tree being repaired) and with neither `$SQLITE_TMPDIR` nor `$TMPDIR` set, the VFS stops
// at `/var/tmp`: it exists and `access(2)` passes, so the choice is made -- and then the CREATE is
// denied, which SQLite reports as `SQLITE_CANTOPEN` / "unable to open database file" against the
// DATABASE path, never the temp path. A real `migrate readopt` run can hit exactly this on a brain whose
// DDL step recreates `idx_memories_*` indexes over many rows: `core.db` re-adopts fine (no
// large index build), the brain fails at its first spilling sort, and the run rolls the brain back to
// the pre-readopt copy. The failure names no cause, so this module removes the cause.
//
// WHAT IT DOES. Before the first database is opened, point `$SQLITE_TMPDIR` at `<dataDir>/.migrate-tmp`
// (mode 0700, removed at the end of the run), so every spill of the run -- plan, engine, verifier --
// lands inside the directory the verb owns. A caller that already set `$SQLITE_TMPDIR` explicitly wins:
// the variable is then LEFT ALONE (that is a deliberate placement, and the caller may be pointing at a
// tmpfs), and nothing is created or removed.
//
// ORDERING. SQLite reads the variable LAZILY, at the first temp-file creation, and caches it; node:sqlite
// links SQLite statically, so there is no separate "library init" step to beat -- the pin only has to
// happen before the run's first DB is opened (measured: setting `process.env.SQLITE_TMPDIR` after
// `require('node:sqlite')` but before the first database handle is constructed moves the spill -- see
// tests/migrate-sqlite-tmpdir.test.js). Every caller here pins before its first open.
//
// A DRY RUN IS NOT PINNED UNDER `--data`: `--dry-run` writes nothing into the directory it inspects, so
// its pin (if the system temp dir is usable at all) is a private directory under the system temp dir,
// removed at the end. A pin that cannot be created is a WARNING, never a refusal: the run keeps the
// behaviour it had before this module existed (fail at the spill, if it spills at all).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// The directory inside `--data` the run's spills go to. Dot-prefixed so it never collides with a data
// file, and FIXED (not per-pid): a run that died mid-spill leaves it behind, and the next run reuses
// what is already there instead of leaking a second one.
const TMP_DIR_NAME = '.migrate-tmp';
// The variable SQLite's unix VFS consults FIRST (`unixTempFileDir`), which is what makes this pin
// stronger than exporting `$TMPDIR` (that one is also any other library's temp root, and it is what a
// caller's own placement would be written in).
const ENV_NAME = 'SQLITE_TMPDIR';

/**
 * Point SQLite's temp files at a directory this run owns, before the first database is opened.
 *
 * @param {object} options
 * @param {string} options.dataDir the directory the verb was pointed at (`--data` / the resolved target).
 * @param {boolean} [options.dryRun] a dry run writes nothing under `dataDir`, so it pins under the
 *   system temp dir instead (and skips the pin entirely when that cannot be created).
 * @param {object} [options.fs] the fs seam the migrate modules already take (`node:fs` by default).
 * @param {object} [options.env] the environment to pin (`process.env` by default).
 * @param {(message: string) => void} [options.warn] where a pin that could not be created is reported.
 * @returns {{ dir: string|null, envName: string, owner: 'caller'|'data-dir'|'system-temp'|'none', created: boolean, cleanup: () => void }}
 */
function pinSqliteTempDir({ dataDir, dryRun = false, fs: fsImpl = fs, env = process.env, warn } = {}) {
  const say = typeof warn === 'function' ? warn : () => {};
  const handle = { dir: null, envName: ENV_NAME, owner: 'none', created: false, cleanup: () => {} };

  // A caller that already placed the temp dir said what it wants; this module only supplies a default.
  const already = env && env[ENV_NAME];
  if (typeof already === 'string' && already.length) {
    handle.dir = already;
    handle.owner = 'caller';
    return handle;
  }

  // No directory to pin (a usage error the caller is about to refuse): nothing is created, and nothing
  // is pinned -- a pin relative to the process's own cwd is not this module's to choose.
  if (typeof dataDir !== 'string' || !dataDir.length) return handle;

  const base = path.resolve(dataDir);
  if (dryRun) {
    // REPORT: a dry run must not touch `--data` at all, so it may only use a private system temp dir --
    // and a machine that cannot give it one is not a reason to refuse a read-only plan.
    let dir = null;
    try {
      dir = fsImpl.mkdtempSync(path.join(os.tmpdir(), 'migrate-tmp-'));
    } catch (error) {
      say(`sqlite temp files: no usable system temp directory (${(error && error.message) || error}); a spilling sort would use SQLite's own default`);
      return handle;
    }
    handle.dir = dir;
    handle.owner = 'system-temp';
    handle.created = true;
    env[ENV_NAME] = dir;
    handle.cleanup = () => { unpin(env, dir); removeDir({ fsImpl, dir, parent: os.tmpdir(), say }); };
    return handle;
  }

  const dir = path.join(base, TMP_DIR_NAME);
  try {
    // NOT `recursive`: the spill directory is created only inside a directory that is already there.
    // `mkdir -p` would create `--data` itself for a caller that named a directory that does not exist
    // (a usage error this verb refuses with "nothing was written"), which would be this module writing
    // on a path that promises not to. A directory left by an interrupted run is reused as it is; a file
    // (or a symlink to one) that happens to carry the name is not this run's spill directory.
    if (fsImpl.existsSync(dir)) {
      if (!fsImpl.statSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
    } else {
      fsImpl.mkdirSync(dir, { mode: 0o700 });
    }
    // An existing directory keeps its mode through mkdir, and umask trims a requested one: the pin is
    // owner-only, so it is stated and then enforced.
    fsImpl.chmodSync(dir, 0o700);
  } catch (error) {
    // REPORT: the run keeps its previous behaviour (SQLite's own default placement) instead of failing
    // for a reason the caller did not ask about; the warning names what was not pinned.
    say(`sqlite temp files: could not create ${dir} (${(error && error.message) || error}); a spilling sort would use SQLite's own default`);
    return handle;
  }
  handle.dir = dir;
  handle.owner = 'data-dir';
  handle.created = true;
  env[ENV_NAME] = dir;
  handle.cleanup = () => { unpin(env, dir); removeDir({ fsImpl, dir, parent: base, say }); };
  return handle;
}

// The variable is dropped again with its directory, so a later run in the same process (a test runner,
// a caller looping over homes) never inherits a pin that points at a removed directory. It is only ever
// set by this module when the caller left it unset, so unset is the value to restore -- and only while it
// still holds this pin's own value.
function unpin(env, dir) {
  if (env && env[ENV_NAME] === dir) delete env[ENV_NAME];
}

// The pin's own directory, removed at the end of the run. Guarded twice: SQLite unlinks each temp file
// as it closes it, so the directory is normally empty, and a path that is not this module's own child
// (`<dataDir>/.migrate-tmp`, or the `migrate-tmp-` directory mkdtemp handed the dry run) is never
// removed at all -- a wrong `dataDir` must not turn into an `rm -rf` of the caller's directory.
function removeDir({ fsImpl, dir, parent, say }) {
  const resolved = path.resolve(dir);
  const name = path.basename(resolved);
  const mine = name === TMP_DIR_NAME || name.startsWith('migrate-tmp-');
  if (!mine || path.dirname(resolved) !== path.resolve(parent)) {
    say(`sqlite temp files: refusing to remove ${resolved}: it is not this run's temp directory`);
    return;
  }
  try {
    fsImpl.rmSync(resolved, { recursive: true, force: true });
  } catch (error) {
    // REPORT: a leftover temp directory is not a reason to report a failed repair; the run's own
    // verdict is already written.
    say(`sqlite temp files: could not remove ${resolved} (${(error && error.message) || error})`);
  }
}

module.exports = { pinSqliteTempDir, TMP_DIR_NAME, ENV_NAME };
