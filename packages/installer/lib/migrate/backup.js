'use strict';

// The cutover runbook's backup step, and the restore that proves it.
//
// The runbook's backup step was a shell loop written from a scratchpad script; this module is that loop as a
// verb, so the backup is repeatable, verifiable and covered by a restore test:
//
//   create-memda migrate --from <legacy home> --backup --to <backup dir> [--json]
//   create-memda migrate --from <backup dir> --restore --to <legacy home> [--json]
//
// What a backup is: every database is snapshotted with SQLite's own consistent online copy
// (`VACUUM INTO` on a READ-ONLY connection, the primitive the migrator's engine uses itself --
// engine.js has the same call), never a byte copy of a hot file with its `-wal` beside it; every
// other regular file is copied byte for byte; a symlink is RECORDED in the manifest and RECREATED as
// a link in the copy, and is never followed by either: the link's own bytes (its target text) are
// carried, the bytes it points at are not, so nothing in the tree is walked through into the live
// install; sockets, fifos and devices are recorded and skipped.
//
// A link the copy recreates is re-rooted only when its target is an ABSOLUTE path inside the home
// being copied: that text is rewritten onto the copy root, so the copy can never point back into the
// live install (a link to `<home>/data/sub` becomes a link to `<copy>/data/sub`). Every other target
// -- an absolute path outside the home, or any relative one -- is kept byte for byte, so a link out
// of the tree stays text and is still never followed. The MANIFEST keeps the SOURCE's own target
// text, never the re-rooted one: `--restore` recreates the links the source had, not the copy's.
//
// The copy is where the rehearsal's migrate step runs (rehearse.js), and the real run carries links
// as links (files.js copyEntry: `symlinkSync(maps.mapPath(readlinkSync(src)), dst)`), so a copy that
// recorded links without creating them would rehearse a home with no links in it -- exactly the
// carrying rule that then never gets exercised.
//
// A regular file is copied with COPYFILE_FICLONE: where the file
// system supports copy-on-write (APFS on macOS) and the copy lands on the home's volume, the copy is a
// clone -- new metadata, no new data blocks -- so a rehearsal of a large home no longer needs a second
// tree of the same size. A clone is copy-on-write: a later write to the live source never reaches it, and its
// bytes are hashed into the manifest like any copy's. Where clones are unsupported (Linux ext4, a scratch
// on another volume) Node falls back to an ordinary copy, so behaviour there is unchanged. The clone
// path itself is NOT yet exercised by any test or run (the tests run on Linux); a run on a filesystem
// that supports cloning is its first real use. Databases are never cloned: they go through VACUUM INTO above.
// A `manifest.json` beside the tree carries the sha256 of every backed-up file, its size and its mode,
// so a restore can prove byte equality instead of assuming it.
//
// The walk skips exactly the names the migrator itself rebuilds or ignores (file-classes.json `home`:
// notarized-node, logs, bundles, bin, run, locks, config-cache.json, .cache; `patterns`: *.pid *.sock
// *.log *-wal *-shm *.tmp *.lock *.marker): carrying a log tail or a pid file into a backup would only
// restore a stale process record into a live home.
//
// Nothing here is a cell value: the manifest holds paths, sizes, modes and digests, and the result
// object (the --json payload) holds counts and names only.

const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pathToFileURL } = require('node:url');

const { LEGACY } = require('../brand');

const MANIFEST_NAME = 'manifest.json';
const MANIFEST_SCHEMA = 1;
const DATA_DIR_NAME = 'data';
const SQLITE_MAGIC = 'SQLite format 3\u0000';

// The names the migrator rebuilds or skips (file-classes.json), which a backup must not carry.
// They are TOP-LEVEL names (of the home or of its data dir), exactly as file-classes.json classifies them:
// a nested `logs/` or `run/` inside a copied dir (live-data/, a plugin's data) is data the real run
// copies, so the backup and the rehearsal copy carry it too. `session-hosts` is per-process host state
// (data/session-hosts/*.json): the real run skips it, and a copy must not carry another host's records
// (the copied-home host-record rule). The patterns below apply at every depth.
const SKIP_NAMES = new Set(['run', 'logs', 'locks', 'bin', 'bundles', 'notarized-node', '.cache', 'config-cache.json', 'session-hosts']);
const SKIP_PATTERNS = [/\.pid$/, /\.sock$/, /\.log$/, /-wal$/, /-shm$/, /\.tmp$/, /\.lock$/, /\.marker$/];

function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isFsRoot(dir) {
  return path.parse(dir).root === dir;
}

// The target text a COPY recreates for one recorded link. An ABSOLUTE target inside the home being
// copied is re-rooted onto the copy root, so the copy never points back into the live install; every
// other target (an absolute path outside the home, or any relative one -- `..` climbs included) is
// kept byte for byte. The test is LEXICAL (path.relative, never realpath): the copy mirrors the source
// root's own spelling, so a home reached through a link or `/tmp` alias still re-roots correctly.
// Nothing here follows the link: only its target TEXT is read.
function rerootLinkTarget(target, sourceRoot, destTree) {
  if (typeof target !== 'string' || !target || !path.isAbsolute(target)) return target;
  if (!inside(sourceRoot, target)) return target;
  const rel = path.relative(sourceRoot, target);
  return rel === '' ? destTree : path.join(destTree, rel);
}

// A `.db` file that really is a SQLite database: the magic is read, so a text file called `x.db` is
// copied byte for byte instead of being handed to SQLite.
function isSqliteFile(file, fsImpl) {
  let fd;
  try {
    fd = fsImpl.openSync(file, 'r');
    const buf = Buffer.alloc(SQLITE_MAGIC.length);
    const read = fsImpl.readSync(fd, buf, 0, buf.length, 0);
    return read === buf.length && buf.toString('latin1') === SQLITE_MAGIC;
  } catch (error) {
    // REPORT: an unreadable file is not a database; the byte copy that follows names it if it fails too.
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fsImpl.closeSync(fd);
      } catch {
        // expected: the descriptor is already gone (a failed open never produced one)
      }
    }
  }
}

// Streamed in 1 MiB chunks, never readFileSync: a home can hold a WAL or snapshot file larger than what
// readFileSync accepts, and it throws RangeError on those. Chunked reads carry a file of any size.
const HASH_CHUNK = 1 << 20;

function sha256File(file, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(HASH_CHUNK);
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Resolve `--from` to a legacy install home. The same shape the migrator's own preflight accepts:
 * either the legacy home itself (`<dir>/.memda`) or a path whose basename is the legacy home name.
 *
 * @param {{ from?: string, brand?: object, fs?: object }} options
 * @returns {{ ok: boolean, reason?: string, root?: string, dataDir?: string }}
 */
function resolveLegacyHome({ from, brand = { legacy: LEGACY }, fs: fsImpl = fs }) {
  if (!from) return { ok: false, reason: `--from is required: the legacy install home (for example ~/${brand.legacy.homeDirName})` };
  const root = path.resolve(String(from));
  let stat;
  try {
    stat = fsImpl.statSync(root);
  } catch {
    return { ok: false, reason: `--from does not exist: ${root}` };
  }
  if (!stat.isDirectory()) return { ok: false, reason: `--from is not a directory: ${root}` };
  if (path.basename(root) !== brand.legacy.homeDirName) {
    return { ok: false, reason: `--from must be a "${brand.legacy.homeDirName}" install home, got: ${root}` };
  }
  return { ok: true, root, dataDir: path.join(root, DATA_DIR_NAME) };
}

// The consistent snapshot of one SOURCE database, written to `dest` by VACUUM INTO, leaving the source
// exactly as it was. A read-only connection is not enough for that: SQLite opens a WAL-mode database's
// -wal read-write even on a read-only connection, so reading a WAL database that was closed cleanly (no
// -wal beside it) CREATES an empty -wal and a -shm next to it and leaves both behind; a soak copy of a
// live home did exactly that to every such database it walked.
// A WAL database with no -wal holds every committed row in its main file and has no open connection, so
// it is read with `immutable=1` (no locks, no sidecars); afterwards the main file must be unchanged and
// still have no -wal, or a writer opened it meanwhile and the snapshot is retaken the ordinary way (the
// writer's own -wal/-shm are then already there). Every other database is read as before.
//
// The immutable read cannot be taken on trust either. A
// live writer that creates the -wal or rewrites a page WHILE it runs makes the immutable reader read a
// torn image, which SQLite reports as SQLITE_CORRUPT ("database disk image is malformed") -- a fact
// about the READ, not about the source. So BOTH ways the immutable attempt can go wrong abandon it:
// an error, and a read that returned but left the file key moved. Either way the partial `dest` is
// removed and the snapshot is retaken through the ordinary read-only connection, which takes the locks
// and reads the -wal -- the consistent ONLINE snapshot. Every failure is retaken, not a chosen subset:
// an immutable reader that failed at all has told us only that this file was being written during the
// read, and the plain reader is the one that can tell a live writer apart from a source that is really
// unreadable. Its error is the error that propagates: a plain read-only read that still says
// "malformed" is a corrupt SOURCE, named as such (`corruptSourceError`), so the run fails and never
// skips the database. The immutable path is only attempted when there is no -wal at that instant, so
// the retake costs one extra pass only for a database a writer touched meanwhile.
//
// `deps.method` chooses the copier: `'vacuum'` (the default, `vacuumInto`) for the live-home backup, or
// `'backup'` (`backupInto`, the ONLINE BACKUP API) for a page-delta sync base, where page p of the copy
// must be page p of the source. `deps.vacuumInto` is the seam the tests use to make one immutable
// attempt throw a torn read without needing a real live writer; it overrides the copier for BOTH
// methods, and the ordinary read then goes through it too.
function snapshotSourceDatabase(file, dest, fsImpl = fs, deps = {}) {
  const snapshot = deps.vacuumInto || (deps.method === 'backup' ? backupInto : vacuumInto);
  let retook = false;
  if (isWalWithoutSidecar(file, fsImpl)) {
    const before = fileKey(file, fsImpl);
    const url = pathToFileURL(file);
    url.searchParams.set('immutable', '1');
    let immutable = true;
    try {
      snapshot(url, dest);
    } catch {
      // HANDLE: the immutable reader saw a torn image (a live writer); the retake below decides, and
      // only ITS error is the one that propagates.
      immutable = false;
    }
    if (immutable && before !== null && fileKey(file, fsImpl) === before && !isPresent(`${file}-wal`, fsImpl)) return 'immutable';
    fsImpl.rmSync(dest, { force: true }); // the immutable attempt was not accepted: `dest` is a partial copy
    retook = true;
  }
  try {
    snapshot(file, dest);
  } catch (error) {
    // REPORT: the plain read-only reader is the one that can tell a live SOURCE apart from a corrupt
    // one; a corruption report from it is a fact about the file, and it is named rather than raw.
    if (!isCorruptionError(error)) throw error; // RETHROW: anything else keeps today's behaviour (an internal error)
    fsImpl.rmSync(dest, { force: true }); // HANDLE: a partial snapshot is never left for the next run to read
    throw corruptSourceError(file, error);
  }
  return retook ? 'read-only-retake' : 'read-only';
}

// node:sqlite's errcode for the two "this is not a database" classes (the extra codes nested-sqlite.js adds).
const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const NOT_A_DATABASE_RE = /not a database|database disk image is malformed|malformed database schema/i;

/** The corruption predicate, local (nested-sqlite.js requires THIS module, so this one may not require it back). */
function isCorruptionError(error) {
  if (!error) return false;
  if (error.errcode === SQLITE_CORRUPT || error.errcode === SQLITE_NOTADB) return true;
  return NOT_A_DATABASE_RE.test(String(error.message || error));
}

/**
 * A plain read-only read that reports corruption is a fact about the SOURCE: no `immutable=1` was
 * declared, so nothing about this snapshot was taken on trust. The run must FAIL -- never skip the
 * database -- and the refusal names the file, so the operator can look at it by hand.
 */
function corruptSourceError(file, cause) {
  const error = new Error(`source database reports corruption on a plain read-only read: ${file}: ${(cause && cause.message) || String(cause)}`);
  error.name = 'CorruptSourceDatabaseError';
  error.code = 'unreadable_database';
  error.errcode = (cause && cause.errcode) || SQLITE_CORRUPT; // the exit-1 classification, never a crash
  error.file = file;
  error.cause = cause;
  return error;
}

function vacuumInto(location, dest) {
  const db = new DatabaseSync(location, { readOnly: true });
  try {
    // The consistent online snapshot (SQLite Backup-API semantics): the source stays read-only.
    db.prepare('VACUUM INTO ?').run(dest);
  } finally {
    db.close();
  }
}

// The PAGE-IDENTICAL snapshot: SQLite's online backup API copies page i to page i, so the copy's
// page map is the source's -- the property `vacuumInto` above cannot give, because VACUUM renumbers
// pages (a sync base whose pages were renumbered would make every page look changed). The `--sync` base
// snapshot passes `method: 'backup'` (snapshotSourceDatabase); the live-home `backupHome` path keeps
// VACUUM INTO.
//
// node:sqlite's `backup()` is ASYNCHRONOUS and this module is synchronous throughout, so the copy runs
// in a child process (sync/page-snapshot-child.js) that the parent waits on with `execFileSync`. The
// child opens the source READ-ONLY and writes only `dest`, so nothing is created beside the source. A
// child failure is re-thrown as an Error whose message carries the child's stderr; when that stderr names
// corruption (`NOT_A_DATABASE_RE`) the error carries errcode 11, so `isCorruptionError` still
// classifies a malformed source as a refusal instead of a crash.
//
// `--no-warnings`: the child loads node:sqlite, whose ExperimentalWarning is written to stderr AHEAD of
// the real message; without this the refusal would carry that line, and with it the child's pid.
const PAGE_SNAPSHOT_CHILD = path.join(__dirname, 'sync', 'page-snapshot-child.js');

function backupInto(location, dest) {
  try {
    execFileSync(process.execPath, ['--no-warnings', PAGE_SNAPSHOT_CHILD, String(location), dest], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    // RETHROW: the child's own stderr, wrapped as this module's failure (its classification follows).
    const message = String((error && error.stderr) || (error && error.message) || error).trim() || 'page snapshot failed';
    const failure = new Error(message);
    if (NOT_A_DATABASE_RE.test(message)) failure.errcode = SQLITE_CORRUPT;
    throw failure;
  }
}

// The database header says WAL (bytes 18 and 19 are both 2) and no -wal file sits beside it.
function isWalWithoutSidecar(file, fsImpl) {
  if (isPresent(`${file}-wal`, fsImpl)) return false;
  let fd;
  try {
    fd = fsImpl.openSync(file, 'r');
    const buf = Buffer.alloc(20);
    return fsImpl.readSync(fd, buf, 0, buf.length, 0) === buf.length && buf[18] === 2 && buf[19] === 2;
  } catch {
    return false; // expected: unreadable here means the ordinary read-only open reports it
  } finally {
    if (fd !== undefined) {
      try { fsImpl.closeSync(fd); } catch { /* expected: the descriptor is already gone */ }
    }
  }
}

function isPresent(file, fsImpl) {
  try {
    fsImpl.lstatSync(file);
    return true;
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    throw error; // RETHROW: any other stat failure is real
  }
}

// Inode, size and mtime: what a writer (a checkpoint, a new page) changes in the main file.
function fileKey(file, fsImpl) {
  try {
    const stat = fsImpl.statSync(file);
    return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return null; // expected: the file vanished; the caller retakes the snapshot the ordinary way
  }
}

// What the copy leaves out mirrors what the real file step does not carry (files.js), so a rehearsal
// exercises every file the switch would carry. At the TOP level (the home and its data dir) that is the
// skip names and patterns, exactly as file-classes.json classifies them. Deeper down the real run carries
// everything inside a carried dir (a worker report's .log, the brain's recovery log, a fleet apply log),
// so the copy does too; the one exception is a SQLite `-wal`/`-shm` beside a real database, whose rows
// the database's snapshot already holds (files.js drops it the same way). A copy that dropped these
// nested sidecars would rehearse a home the real run carries differently, so the rehearsal would never
// check their carry.
function isExcluded(name, isTopLevel, abs, fsImpl = fs) {
  if (isTopLevel) return SKIP_NAMES.has(name) || SKIP_PATTERNS.some((re) => re.test(name));
  if (!(name.endsWith('-wal') || name.endsWith('-shm')) || abs === undefined) return false;
  const base = abs.slice(0, -4);
  try {
    // Only a regular file is opened: a fifo would block the open forever.
    if (!fsImpl.lstatSync(base).isFile()) return false;
  } catch {
    return false; // expected: no base file, so this is not a sidecar and is carried like any file
  }
  return isSqliteFile(base, fsImpl);
}

/**
 * Walk a legacy home and classify every entry, without writing anything.
 *
 * @returns {{ entries: Array<object>, skipped: number, excluded: number }}
 */
function walkHome({ home, fs: fsImpl = fs }) {
  const entries = [];
  const unreadable = [];
  let skipped = 0;
  let excluded = 0;
  const visit = (dir, rel) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      // REPORT: an unreadable directory is a backup gap the operator has to see. It is listed by name
      // (never folded into `skipped`, which also counts the sockets a live home is full of), and the
      // rehearsal refuses on it: a gap is data the migration would not carry.
      unreadable.push(rel || '.');
      return;
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        stat = fsImpl.lstatSync(abs);
      } catch {
        skipped += 1; // expected: an entry that vanished between readdir and lstat is not backed up
        continue;
      }
      if (stat.isSymbolicLink()) {
        let target = null;
        try {
          target = fsImpl.readlinkSync(abs);
        } catch {
          target = null; // expected: an unreadable link target is recorded as null, never followed
        }
        entries.push({ path: relPath, kind: 'symlink', target, mode: stat.mode & 0o777 });
        continue;
      }
      if (stat.isDirectory()) {
        if (isExcluded(name, rel === '' || rel === DATA_DIR_NAME, abs, fsImpl)) {
          excluded += 1;
          continue;
        }
        entries.push({ path: relPath, kind: 'dir', mode: stat.mode & 0o777 });
        visit(abs, relPath);
        continue;
      }
      if (!stat.isFile()) {
        skipped += 1; // expected: a socket, fifo or device is not a file a restore should recreate
        continue;
      }
      if (isExcluded(name, rel === '' || rel === DATA_DIR_NAME, abs, fsImpl)) {
        excluded += 1;
        continue;
      }
      // A file this user cannot read is listed like an unreadable directory: the plan stage of an
      // --apply and the rehearsal both refuse on it, naming it, before a byte is written.
      try {
        fsImpl.accessSync(abs, fs.constants.R_OK);
      } catch (error) {
        if (error && error.code === 'ENOENT') { skipped += 1; continue; } // HANDLE: vanished since readdir
        unreadable.push(relPath);
        continue;
      }
      entries.push({
        path: relPath,
        kind: isSqliteFile(abs, fsImpl) ? 'db' : 'file',
        bytes: stat.size,
        mode: stat.mode & 0o777,
      });
    }
  };
  visit(home, '');
  return { entries, skipped, excluded, unreadable };
}

/**
 * Make a consistent, verifiable backup of a legacy install home.
 *
 * @param {{ home: string, to: string, brand?: object, fs?: object, now?: function, log?: function }} options
 * @returns {{ ok: boolean, exitCode: number, refusals: string[], to?: string, tree?: string, manifest?: object, totals?: object }}
 */
function backupHome({ home, to, brand = { legacy: LEGACY }, fs: fsImpl = fs, now = () => new Date().toISOString(), log = () => {} }) {
  const out = { ok: false, exitCode: 2, refusals: [] };
  const refuse = (reason) => {
    out.refusals.push(reason);
    return out;
  };
  const resolved = resolveLegacyHome({ from: home, brand, fs: fsImpl });
  if (!resolved.ok) return refuse(resolved.reason);
  const sourceRoot = resolved.root;
  if (!to) return refuse('--to is required: the directory the backup is written into');
  const destRoot = path.resolve(String(to));
  if (isFsRoot(destRoot)) return refuse(`--to must not be a filesystem root: ${destRoot}`);
  if (destRoot === sourceRoot || inside(sourceRoot, destRoot)) {
    return refuse(`--to must not be inside the home being backed up: ${destRoot}`);
  }
  if (fsImpl.existsSync(destRoot) && !fsImpl.statSync(destRoot).isDirectory()) return refuse(`--to is not a directory: ${destRoot}`);
  const destTree = path.join(destRoot, brand.legacy.homeDirName);
  if (fsImpl.existsSync(path.join(destRoot, MANIFEST_NAME))) return refuse(`--to already holds a backup (${path.join(destRoot, MANIFEST_NAME)}); choose an empty directory`);

  const walked = walkHome({ home: sourceRoot, fs: fsImpl });
  const { entries, excluded } = walked;
  let { skipped } = walked;
  const unreadable = [...walked.unreadable];
  fsImpl.mkdirSync(destRoot, { recursive: true, mode: 0o700 });
  try {
    fsImpl.chmodSync(destRoot, 0o700);
  } catch {
    // expected: a filesystem without POSIX modes (or a volume that refuses chmod) still gets the copy
  }
  fsImpl.mkdirSync(destTree, { recursive: true, mode: 0o700 });

  const manifestEntries = [];
  for (const entry of entries) {
    const dest = path.join(destTree, entry.path);
    if (entry.kind === 'dir') {
      fsImpl.mkdirSync(dest, { recursive: true, mode: 0o700 });
      manifestEntries.push({ path: entry.path, kind: 'dir', mode: entry.mode });
      continue;
    }
    fsImpl.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    if (entry.kind === 'symlink') {
      // Recorded AND recreated as a link, never followed: a backup is read through, not walked through.
      // The manifest keeps the source's own target text (`--restore` recreates what the source had);
      // the copy gets the re-rooted text when the target points inside the home being copied.
      if (entry.target) fsImpl.symlinkSync(rerootLinkTarget(entry.target, sourceRoot, destTree), dest);
      manifestEntries.push({ path: entry.path, kind: 'symlink', target: entry.target, mode: entry.mode });
      continue;
    }
    // A file this user cannot read is a gap, named like an unreadable directory, never a crash.
    try {
      fsImpl.accessSync(path.join(sourceRoot, entry.path), fs.constants.R_OK);
    } catch (error) {
      if (error && error.code === 'ENOENT') { skipped += 1; continue; } // HANDLE: vanished since the walk
      unreadable.push(entry.path); // REPORT: the rehearsal refuses on it
      continue;
    }
    if (entry.kind === 'db') {
      snapshotSourceDatabase(path.join(sourceRoot, entry.path), dest, fsImpl);
      manifestEntries.push({ path: entry.path, kind: 'db', bytes: fsImpl.statSync(dest).size, sha256: sha256File(dest, fsImpl), mode: entry.mode });
      continue;
    }
    try {
      fsImpl.copyFileSync(path.join(sourceRoot, entry.path), dest, fs.constants.COPYFILE_FICLONE);
    } catch (error) {
      // HANDLE: a live home deletes files (a renamed temp file, a rotated log) between the walk and this
      // copy. That file is not in the backup, and the rehearsal's before/after source check names it.
      if (!error || error.code !== 'ENOENT') throw error; // RETHROW: any other copy failure is real
      skipped += 1;
      continue;
    }
    try {
      fsImpl.chmodSync(dest, entry.mode);
    } catch {
      // expected: mode preservation is best-effort; the digest below is the real integrity claim
    }
    manifestEntries.push({ path: entry.path, kind: 'file', bytes: fsImpl.statSync(dest).size, sha256: sha256File(dest, fsImpl), mode: entry.mode });
  }

  manifestEntries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const manifest = {
    schema: MANIFEST_SCHEMA,
    at: now(),
    source: sourceRoot,
    tree: brand.legacy.homeDirName,
    entries: manifestEntries,
  };
  fsImpl.writeFileSync(path.join(destRoot, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  const files = manifestEntries.filter((e) => e.kind === 'file').length;
  const dbs = manifestEntries.filter((e) => e.kind === 'db').length;
  const symlinks = manifestEntries.filter((e) => e.kind === 'symlink').length;
  out.manifest = manifest;
  out.to = destRoot;
  out.tree = destTree;
  out.totals = {
    files,
    dbs,
    dirs: manifestEntries.filter((e) => e.kind === 'dir').length,
    symlinks,
    skipped,
    excluded,
    unreadable: unreadable.length,
    bytes: manifestEntries.reduce((n, e) => n + (e.bytes || 0), 0),
  };
  out.unreadable = unreadable.slice(0, 50);
  out.ok = true;
  out.exitCode = 0;
  log(`backup: ${dbs} database(s), ${files} file(s), ${symlinks} symlink(s) -> ${destRoot}`);
  return out;
}

/**
 * Restore a backup made by backupHome into `to`, then prove it: every restored file is re-hashed and
 * compared with the manifest.
 *
 * @param {{ from: string, to: string, brand?: object, fs?: object }} options
 * @returns {{ ok: boolean, exitCode: number, refusals: string[], restored?: number, verified?: number, mismatches?: string[], symlinks?: string[] }}
 */
function restoreBackup({ from, to, brand = { legacy: LEGACY }, fs: fsImpl = fs }) {
  const out = { ok: false, exitCode: 2, refusals: [] };
  const refuse = (reason) => {
    out.refusals.push(reason);
    return out;
  };
  if (!from) return refuse('--from is required: the backup directory to restore');
  if (!to) return refuse('--to is required: the directory the backup is restored into');
  const backupDir = path.resolve(String(from));
  const targetDir = path.resolve(String(to));
  const manifestFile = path.join(backupDir, MANIFEST_NAME);
  if (!fsImpl.existsSync(manifestFile)) return refuse(`no ${MANIFEST_NAME} under ${backupDir}: that directory is not a backup this migrator made`);
  let manifest;
  try {
    manifest = JSON.parse(fsImpl.readFileSync(manifestFile, 'utf8'));
  } catch (error) {
    return refuse(`${manifestFile} is not readable JSON: ${error.message}`);
  }
  if (!manifest || manifest.schema !== MANIFEST_SCHEMA || !Array.isArray(manifest.entries)) {
    return refuse(`${manifestFile} is not a schema ${MANIFEST_SCHEMA} manifest`);
  }
  const tree = manifest.tree || brand.legacy.homeDirName;
  const srcTree = path.join(backupDir, tree);
  if (isFsRoot(targetDir)) return refuse(`--to must not be a filesystem root: ${targetDir}`);
  if (inside(backupDir, targetDir)) return refuse(`--to must not be inside the backup: ${targetDir}`);
  if (fsImpl.existsSync(targetDir) && !fsImpl.statSync(targetDir).isDirectory()) return refuse(`--to is not a directory: ${targetDir}`);
  if (fsImpl.existsSync(targetDir) && fsImpl.readdirSync(targetDir).length) {
    return refuse(`--to is not empty: ${targetDir}; move the damaged tree aside first, do not restore over a live home`);
  }

  // Verify the backup BEFORE writing a byte of it: a backup that cannot be read is not a backup.
  const damaged = [];
  for (const entry of manifest.entries) {
    if (entry.kind === 'symlink' || entry.kind === 'dir') continue;
    const file = path.join(srcTree, entry.path);
    if (!fsImpl.existsSync(file)) {
      damaged.push(`${entry.path}: missing from the backup`);
      continue;
    }
    if (sha256File(file, fsImpl) !== entry.sha256) damaged.push(`${entry.path}: digest does not match the manifest`);
  }
  if (damaged.length) {
    out.refusals.push(...damaged.slice(0, 20));
    if (damaged.length > 20) out.refusals.push(`... and ${damaged.length - 20} more`);
    out.exitCode = 1; // a refusal about what the backup holds, not a usage problem
    return out;
  }

  fsImpl.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  const mismatches = [];
  const symlinks = [];
  let restored = 0;
  for (const entry of manifest.entries) {
    const dest = path.join(targetDir, entry.path);
    if (entry.kind === 'dir') {
      fsImpl.mkdirSync(dest, { recursive: true, mode: 0o700 });
      continue;
    }
    fsImpl.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    if (entry.kind === 'symlink') {
      // Recreated as a link, never followed; a link whose target was recorded as null is reported.
      symlinks.push(entry.path);
      if (entry.target) {
        try {
          fsImpl.symlinkSync(entry.target, dest);
        } catch (error) {
          mismatches.push(`${entry.path}: symlink not recreated (${error.code || error.message})`);
        }
      }
      continue;
    }
    fsImpl.copyFileSync(path.join(srcTree, entry.path), dest);
    try {
      fsImpl.chmodSync(dest, entry.mode);
    } catch {
      // expected: mode preservation is best-effort; the digest below is the integrity claim
    }
    restored += 1;
    if (sha256File(dest, fsImpl) !== entry.sha256) mismatches.push(`${entry.path}: restored bytes differ from the manifest`);
  }
  out.restored = restored;
  out.verified = restored - mismatches.length;
  out.mismatches = mismatches;
  out.symlinks = symlinks;
  if (mismatches.length) {
    out.refusals.push(...mismatches.slice(0, 20));
    out.exitCode = 1;
    return out;
  }
  out.ok = true;
  out.exitCode = 0;
  return out;
}

// The two verbs, wired into lib/migrate/index.js's dispatch. Both are data-only: no service is
// started or stopped, no client config is read or written, and neither needs `--home`.

function runBackupVerb({ fsImpl, log, result, now, brand, from, to }) {
  const outcome = backupHome({ home: from, to, brand, fs: fsImpl, now, log: () => {} });
  result.backup = { to: outcome.to || null, totals: outcome.totals || null };
  result.refusals.push(...outcome.refusals);
  result.ok = outcome.ok;
  result.exitCode = outcome.exitCode;
  if (outcome.ok) log(`migrate: backed up -- ${outcome.totals.dbs} database(s), ${outcome.totals.files} file(s) -> ${outcome.to}`);
  return result;
}

function runRestoreVerb({ fsImpl, log, result, brand, from, to }) {
  const outcome = restoreBackup({ from, to, brand, fs: fsImpl });
  result.restore = {
    from: from ? path.resolve(String(from)) : null,
    to: to ? path.resolve(String(to)) : null,
    restored: outcome.restored || 0,
    verified: outcome.verified || 0,
    mismatches: (outcome.mismatches || []).length,
    symlinks: (outcome.symlinks || []).length,
  };
  result.refusals.push(...outcome.refusals);
  result.ok = outcome.ok;
  result.exitCode = outcome.exitCode;
  if (outcome.ok) log(`migrate: restored -- ${outcome.verified} file(s) verified against the manifest -> ${result.restore.to}`);
  return result;
}

module.exports = {
  MANIFEST_NAME, MANIFEST_SCHEMA, SKIP_NAMES, SKIP_PATTERNS, SQLITE_MAGIC,
  resolveLegacyHome, walkHome, backupHome, restoreBackup, sha256File, isSqliteFile, snapshotSourceDatabase, vacuumInto, backupInto,
  runBackupVerb, runRestoreVerb,
};
