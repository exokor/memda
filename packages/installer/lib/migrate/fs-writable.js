'use strict';

// Read-only source trees are CARRIED, never refused. A real legacy home holds ~100k directories WITHOUT
// the owner write bit -- mode 0555 content-addressed bundle trees (`data/agent-bundles/trees/<hash>/...`)
// and read-only module caches inside program-lane worktrees -- and the migrator reproduces their modes
// faithfully. A directory without owner write cannot hold a new child, so three operations need more than
// the plain fs call:
//
//   * CREATE a target directory owner-writable while its children are written, and set the exact source
//     mode only once they are in (`copyDir`'s final chmod). A resumed run finds the directory already
//     there r-x -- its own earlier final chmod, or a kill mid-copy -- and must re-open it for writing;
//   * WRITE a file into a directory that already carries a read-only source mode: a file entry planned
//     apart from its parent directory (the nested archive sets, the codex home's per-child entries, a
//     carried path), or the sessions consolidation, whose destinations the directory walk never made. The
//     copy primitive lives here too (`copyFileHashed`), because "remove a stale read-only target, then
//     write" is the same rule;
//   * REMOVE a tree that holds copied owner data -- `fs.rmSync(dir, { recursive: true })` fails with
//     EACCES on a child of an r-x directory (measured on Node 25): the run's staging root, the sync
//     stage's `base.next`, `work/` and a redo, a rollback. Owner write is added to every directory
//     first, never following a symlink and never leaving the tree.
//
// NEVER chmod anything under the SOURCE root. Every caller here hands over a path the run OWNS (the
// target root, or a directory the run staged), and `assertWritable`/`assertInsideStaged` refuse a write
// outside it before any of these run.
//
// The chmod itself is the platform seam's portable call (packages/shared/platform/secure-fs.js `chmodPortable`),
// INLINED here rather than required: the installer is published alone (package.json `files` is `bin/`,
// `lib/`, `README.md`, with no `@memda/shared` dependency), so a static require of the seam is rewritten
// by the tools -> OSS export into `@memda/shared/platform/secure-fs.js` and dies on load -- exactly the
// failure identity-carry.js and sqlite-tmpdir.js re-implement their shared counterparts to avoid. Only
// this module's own require is replaced; the one Windows rule the seam kept stays: NTFS tracks only the
// owner write bit as the read-only attribute, so a mode without that bit, and the owner-rw file mode
// (which the private root's ACL protects), are left as the write produced them.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

// Owner read/write: the seam's OWNER_FILE_MODE, spelled here because this module may not require the
// seam (above). platform-seam-lint pattern 6 counts this literal -- one infra site, against the count of
// zero the imported constant had -- so the helper below keeps its own mode literals to none.
const OWNER_FILE_MODE = 0o600;
// Owner read/write/execute: the owner-only FILE mode plus the owner EXECUTE bit a directory needs to be
// traversed.
const OWNER_RWX = OWNER_FILE_MODE | 0o100;
// The owner WRITE bit. A directory needs it before a child can be created, unlinked or renamed inside it.
const OWNER_WRITE = 0o200;

// The seam's portable chmod (packages/shared/platform/secure-fs.js), inlined. On POSIX it is exactly
// `fs.chmodSync`; the win32 branch is the seam's two no-ops: a mode with no owner write is already
// "read-only" as NTFS means it, and the owner-rw file mode is the private root's ACL's business.
function chmodPortable(p, mode, { platform = process.platform, fs: fsImpl = fs } = {}) {
  if (platform === 'win32' && ((mode & OWNER_WRITE) === 0 || (mode & OWNER_RWX) === OWNER_FILE_MODE)) return;
  fsImpl.chmodSync(p, mode);
}
// The copy chunk: big enough to keep the syscall count down on a 16 GB archive member, small enough that
// the copy never holds more than this per file. (Moved here with copyFileHashed; files.js moved it out to
// stay under the file-size cap.)
const COPY_CHUNK = 1 << 20;

function modeOf(stat) {
  return Number(stat.mode) & 0o7777;
}

// lstat, or null. A path that is not there, or whose parent is unreadable, is not an error here: every
// caller already decided this path should exist under a root it owns.
function lstatOrNull(p, fsImpl) {
  try {
    return fsImpl.lstatSync(p);
  } catch {
    return null; // expected: nothing under this name
  }
}

// The mode a directory is created (or re-opened) with while its children are written: the source mode
// with owner read/write/execute added. NEVER a final mode -- the caller restores the exact source mode
// once the children are in (`copyDir`'s final chmod; the sync dir pass).
function ownerWritableDirMode(mode) {
  return (Number(mode) & 0o7777) | OWNER_RWX;
}

// Add owner write to `dir` when it lacks it, returning the mode to RESTORE (or null when nothing changed:
// already writable, absent, or not a directory -- a symlink is never chmod'd through, and neither is the
// file at that name).
function ensureDirWritable(dir, fsImpl = fs) {
  const stat = lstatOrNull(dir, fsImpl);
  if (!stat || !stat.isDirectory()) return null;
  const mode = modeOf(stat);
  if ((mode & OWNER_WRITE) !== 0) return null;
  chmodPortable(dir, mode | OWNER_RWX, { fs: fsImpl });
  return mode;
}

// Put back a mode `ensureDirWritable` recorded. A null/undefined record is the no-op above.
function restoreDirMode(dir, mode, fsImpl = fs) {
  if (mode === null || mode === undefined) return;
  chmodPortable(dir, mode, { fs: fsImpl });
}

// Create `dir` (and its ancestors) owner-writable at the source mode, or re-open an existing directory
// for writing. The caller sets the exact mode once the children are in.
function openDirForWrite(dir, mode, fsImpl = fs) {
  const stat = lstatOrNull(dir, fsImpl);
  if (stat && stat.isDirectory()) {
    ensureDirWritable(dir, fsImpl);
    return;
  }
  // mkdir's mode is masked by the umask, which never masks the owner bits, so the directory is writable
  // straight away; `ensureDirWritable` is the belt to that brace (a filesystem that trimmed them anyway).
  fsImpl.mkdirSync(dir, { recursive: true, mode: ownerWritableDirMode(mode) });
  ensureDirWritable(dir, fsImpl);
}

// Run `fn` with `dir` OWNER-WRITABLE, restoring every mode it changed afterwards. `dir` is created when
// it is missing (the `mkdirp` this replaces), top-down; and every read-only ANCESTOR it must pass through
// is made writable for the duration, because creating or writing through an r-x directory is EACCES too.
// The walk goes up to the first ancestor that already EXISTS -- not merely to `stopAt`: on a first run
// the run's own root is itself missing (its parent is all that exists), so the chain must carry on past
// `stopAt` to create it. `stopAt` bounds what may be CHMOD'd, so the walk can never widen the source tree
// or anything above the run's own root; creating a missing directory above `stopAt` is harmless and is
// exactly what the run's own root needs.
function withWritableDir(dir, fn, fsImpl = fs, stopAt = null) {
  const changed = [];
  const stop = stopAt === null ? null : path.resolve(stopAt);
  const atOrBelowStop = (abs) => stop === null || abs === stop || abs.startsWith(`${stop}${path.sep}`);
  try {
    // The chain to prepare: `dir`, then each ancestor up to the first that already exists. A missing
    // ancestor keeps the walk going, because creating it has to pass through its own parent.
    const chain = [];
    for (let cur = dir; ; cur = path.dirname(cur)) {
      chain.push(cur);
      if (lstatOrNull(cur, fsImpl)) break; // exists: the top of the walk (opened below if read-only)
      const parent = path.dirname(cur);
      if (parent === cur) break; // a filesystem root: nothing above it to prepare
    }
    chain.reverse(); // top-down, so each create has a prepared parent
    for (const d of chain) {
      const stat = lstatOrNull(d, fsImpl);
      if (!stat) {
        // umask never masks the owner bits, so the new directory is writable straight away.
        fsImpl.mkdirSync(d);
        continue;
      }
      if (!stat.isDirectory()) continue; // a non-directory above us is the caller's error, not ours
      const mode = modeOf(stat);
      if ((mode & OWNER_WRITE) !== 0) continue;
      if (!atOrBelowStop(path.resolve(d))) continue; // never chmod above the run's own root
      chmodPortable(d, mode | OWNER_RWX, { fs: fsImpl });
      changed.push({ dir: d, mode });
    }
    return fn();
  } finally {
    // Deepest first: a parent's mode is restored after the children that needed it writable.
    for (let index = changed.length - 1; index >= 0; index -= 1) restoreDirMode(changed[index].dir, changed[index].mode, fsImpl);
  }
}

// Run `fn` with `dir` OWNER-WRITABLE, `dir` ALREADY EXISTING, restoring its mode afterwards. This is the
// REMOVAL rule: to unlink or rmdir a child, only its PARENT's write bit is needed (chmod itself needs
// none), and NOTHING may be created -- a tree being pruned must never be resurrected by the removal
// itself. A missing `dir` is a no-op: the caller's own call then reports ENOENT, which a removal reads as
// "already gone".
function withWritableParent(dir, fn, fsImpl = fs) {
  const mode = ensureDirWritable(dir, fsImpl);
  try {
    return fn();
  } finally {
    restoreDirMode(dir, mode, fsImpl);
  }
}

// Remove `file` when it is there. A re-copy over a read-only target -- a resumed run's own final 0444, or
// a re-recorded path -- must be able to create the file, and `open(dst, 'w')` on a 0444 file is EACCES.
// The caller has already made the containing directory writable. The lstat first is not just an
// optimisation: an absent `file` costs no `unlink` syscall, so a path that is a SYMLINK in the source (a
// rehearsal copy carries links as links) is only ever touched by lstat/readlink/symlink in the fresh case,
// and `unlink` itself never resolves a link it removes.
function unlinkIfPresent(file, fsImpl = fs) {
  if (!lstatOrNull(file, fsImpl)) return;
  try {
    fsImpl.unlinkSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return; // HANDLE: an entry that vanished is what the caller wants
    throw error; // RETHROW: EISDIR/EPERM/EACCES must not be read as "removed"
  }
}

// Every DIRECTORY in the tree at `root` gets owner write, so a recursive remove can unlink its children.
// Symlinks are never followed and never entered (lstat), and the walk never leaves `root`.
function makeTreeOwnerWritable(root, fsImpl = fs) {
  const stat = lstatOrNull(root, fsImpl);
  if (!stat || !stat.isDirectory()) return; // absent, or a link/file: never followed, never entered
  const mode = modeOf(stat);
  if ((mode & OWNER_WRITE) === 0) chmodPortable(root, mode | OWNER_RWX, { fs: fsImpl });
  let names;
  try {
    names = fsImpl.readdirSync(root);
  } catch {
    // REPORT: an unreadable directory is left to `rm`'s own error rather than read as an empty one, so a
    // tree that cannot be made writable is reported as "not removed" instead of being called clean.
    return;
  }
  for (const name of names) {
    const child = path.join(root, name);
    let childStat;
    try {
      childStat = fsImpl.lstatSync(child);
    } catch {
      continue; // expected: an entry that vanished between readdir and lstat
    }
    if (childStat.isDirectory()) makeTreeOwnerWritable(child, fsImpl);
  }
}

// `rm -r` of a tree that may hold copied owner data (the run's stage, a sync redo, a rollback). Every
// directory INSIDE the tree is opened for the walk, and the tree's own PARENT is opened to unlink the root
// itself -- it may carry a read-only source mode too. Nothing is created, so a removal never resurrects
// what it removes (the parent of a pruned directory is routinely one the same run just pruned).
function removeTree(root, fsImpl = fs) {
  makeTreeOwnerWritable(root, fsImpl);
  const parent = path.dirname(root);
  const mode = ensureDirWritable(parent, fsImpl);
  try {
    fsImpl.rmSync(root, { recursive: true, force: true });
  } finally {
    restoreDirMode(parent, mode, fsImpl);
  }
}

// The copy-on-write flag this module hands `copyFileSync`: `COPYFILE_FICLONE_FORCE` clones (APFS
// `clonefile`, btrfs/XFS reflink) and THROWS when the filesystem cannot, so a caller can fall back to a
// stream copy it can hash -- never a silent full copy it would misreport. `fsImpl.constants` is the seam
// a test injects; the module's own `fs.constants` is the fallback (a test that only stands in for
// `copyFileSync` still gets a real flag). `null` when neither carries it, so the caller streams.
function cloneForceFlag(fsImpl = fs) {
  const injected = fsImpl && fsImpl.constants;
  if (injected && typeof injected.COPYFILE_FICLONE_FORCE === 'number') return injected.COPYFILE_FICLONE_FORCE;
  const own = fs.constants && fs.constants.COPYFILE_FICLONE_FORCE;
  return typeof own === 'number' ? own : null;
}

// The sha256 of one file, read in chunks (a 16 GB archive member is never held in memory). Used for a
// CLONE (below): the clone is an atomic point-in-time copy of the source, so its bytes are exactly the
// bytes carried, and hashing the destination keeps the same contract as the streaming copy.
function hashFileInto(file, fsImpl) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(file, 'r');
  const buf = Buffer.allocUnsafe(COPY_CHUNK);
  let bytes = 0;
  try {
    for (;;) {
      const read = fsImpl.readSync(fd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
      bytes += read;
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return { bytes, sha256: hash.digest('hex') };
}

// One regular file, copied through a sha256: the hash covers exactly the bytes carried, and the source
// is never opened twice. Two ways to write the destination:
//
//   * CLONE: `copyFileSync(src, dst, COPYFILE_FICLONE_FORCE)` makes a copy-on-write
//     clonefile -- on APFS ~0 bytes of new disk for a 148 GB tree. The bits are identical to the
//     source, so the SHA-256 is taken by reading the CLONE's bytes (chunked), and the caller's mode is
//     set afterwards exactly as the stream path sets it. On any clone error (ENOTSUP/EXDEV/EINVAL, or
//     a spurious EACCES on a system that cannot clone) the fallback below runs unchanged.
//   * STREAM: the byte-by-byte copy, chunked so nothing is held in memory, hashing as it reads.
//
// The caller has already made the destination DIRECTORY owner-writable (withWritableDir); a stale target
// FILE is removed here first, because `open(dst, 'w')` on a file carrying a read-only source mode (0444 in
// the archive trees) is EACCES -- a resumed run whose manifest lost the record, or a path this same run
// re-records, is exactly that case. A DIRECTORY at `dst` is not removed: EISDIR travels out (RETHROW),
// since replacing a directory with a file is never what the file step means to do. The stale name goes
// FIRST, before the source is opened: an unlink that throws (EISDIR, EPERM, EACCES) must not leave the
// source descriptor open behind it.
function copyFileHashed(src, dst, mode, fsImpl = fs) {
  unlinkIfPresent(dst, fsImpl);
  const flag = cloneForceFlag(fsImpl);
  let cloned = null;
  if (flag !== null && typeof fsImpl.copyFileSync === 'function') {
    try {
      fsImpl.copyFileSync(src, dst, flag);
      cloned = hashFileInto(dst, fsImpl);
    } catch {
      // REPORT: this filesystem cannot clone (ENOTSUP/EXDEV/EINVAL) or the source is on another device.
      // Any partial name the failed clone left is removed so the stream path starts from a clean `dst`.
      try {
        unlinkIfPresent(dst, fsImpl);
      } catch {
        // expected: a name the failed clone never created, or one it already removed
      }
    }
  }
  const written = cloned ? { ...cloned, cloned: true } : streamCopyHashed(src, dst, fsImpl);
  fsImpl.chmodSync(dst, mode & 0o7777);
  return written;
}

// The stream path of copyFileHashed: chunked, hashing the SOURCE bytes as they are read.
function streamCopyHashed(src, dst, fsImpl) {
  const hash = crypto.createHash('sha256');
  const inFd = fsImpl.openSync(src, 'r');
  const outFd = fsImpl.openSync(dst, 'w', OWNER_FILE_MODE);
  const buf = Buffer.allocUnsafe(COPY_CHUNK);
  let bytes = 0;
  try {
    for (;;) {
      const read = fsImpl.readSync(inFd, buf, 0, buf.length, null);
      if (read <= 0) break;
      hash.update(buf.subarray(0, read));
      fsImpl.writeSync(outFd, buf, 0, read);
      bytes += read;
    }
  } finally {
    fsImpl.closeSync(inFd);
    fsImpl.closeSync(outFd);
  }
  return { bytes, sha256: hash.digest('hex'), cloned: false };
}

module.exports = {
  OWNER_RWX,
  OWNER_WRITE,
  ownerWritableDirMode,
  ensureDirWritable,
  restoreDirMode,
  openDirForWrite,
  withWritableDir,
  withWritableParent,
  unlinkIfPresent,
  makeTreeOwnerWritable,
  removeTree,
  copyFileHashed,
  cloneForceFlag,
};
