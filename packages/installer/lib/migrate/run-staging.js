'use strict';

// The RUN's own staging root, and the disk-space pre-check that has to pass before the first write
// under the target (the staged copies must NOT go to the system temp folder).
//
// WHY. Every reader of a source database works on a PRIVATE copy: `stageSource` (census.js, engine.js,
// nested-sqlite.js) copies the db and its `-wal` into a fresh directory, because a read-only open of a
// WAL database CREATES `<db>-wal`/`-shm` beside it and the migrator never writes under `--from`.
// On a real `--apply` that copy is a FULL private copy of the data: the databases
// together run to tens of GB on a real home, with sealed provider-key rows inside. With no staging
// root named by the caller those copies fell to `os.tmpdir()` -- the SYSTEM temp folder, typically a
// different filesystem, world-traversable, and on a small root partition (the verifier and the
// provider-key count did it too: verify.js:1005, provider-keys.js:207, receipt.js:199).
//
// WHAT A RUN OWNS NOW. A non-dry run stages under ONE directory it creates itself, on the TARGET's
// filesystem, next to the target data dir: `<--home>/.migrate-stage-<pid>` (mode 0700, staged files
// 0600). `.migrate-tmp` (sqlite-tmpdir.js) is the same idea one level down, for SQLite's own spill
// files. A caller that names `options.stagingRoot` (the rehearsal hands over its scratch dir) keeps
// exactly what it named: nothing here creates or removes it.
//
// WHERE IT SITS AND WHY NOTHING COUNTS IT. The directory is a CHILD OF `--home`, not of the target
// install root, so a run that refuses after creating it leaves `--home` exactly as it found it (the
// migration would otherwise leave an empty `<--home>/<install dir>` behind, which the pre-existing
// target check and the "nothing under --home" tests both notice). Nothing in the run's own file
// accounting can see it either: `accountFiles` (files.js) walks the SOURCE tree, `verifyFiles`
// re-hashes the target files its manifest names, and the target root is never listed.
//
// A DRY RUN OWNS A ROOT TOO. A dry run writes nothing under `--home` at all, so its root is a fresh
// `mkdtemp` under the system temp dir instead (or, when the operator named one, inside `--staging-dir`)
// -- but it is the SAME kind of root: ONE directory this run created, mode 0700, holding 0600 staged
// files, removed by the same `finally` (`tmpPin.drop()` in index.js) and by the same SIGINT/SIGTERM
// handler. Before this, a dry run on a real home put tens of GB of the databases (sealed
// provider-key rows inside) in the world-traversable system temp folder, in directories the run was
// not required to own.
//
// A CALLER-NAMED DIRECTORY (`--staging-dir`, `options.stagingRoot`) IS NEVER CREATED, CHMODDED OR
// REMOVED HERE: the run creates its own private children inside it and removes only those. It is
// refused before the first write when it is missing, not a directory, or inside the home being read
// (`checkStagingDir`, called from index.js before any staging).
//
// A DIRECTORY THE RUN CREATED IS REMOVED ON EVERY VERDICT -- including a refusal and a SIGINT/SIGTERM
// -- by the run's own `finally` (`tmpPin.drop()` in index.js). The signal handler is installed ONLY
// while the directory exists and is uninstalled by the same call, so a process that never staged
// anything behaves exactly as it did before.
//
// A KILLED RUN (SIGKILL, a power loss, the OOM killer) runs NEITHER of those, so the directory -- a full
// private copy of the owner's databases on a real home -- stays behind forever: a later run's name is
// `-<pid>`-suffixed, so it never collides and nothing ever looks for the leftover. Every directory this
// run creates therefore carries an OWNER MARKER (`.owner.json`, 0600, written before the first staged
// copy), and the NEXT run sweeps for stale roots before it stages anything of its own -- proving the
// owner gone, removing what it can prove, and refusing (naming the directory) what it cannot
// (`checkStagingOption` / `sweepStaging` / `sweepStaleStaging` below, and the staging tests).
//
// `require`s only node: builtins and siblings (files-manifest.js's published-alone rule: the installer never
// requires the app's lib).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { pinSqliteTempDir } = require('./sqlite-tmpdir');
// The owner-write-for-the-duration helpers: a staged tree can carry read-only directories, and neither
// `rm -r` nor `unlink` works on a child of one (see fs-writable.js's header). `cloneForceFlag` is the
// same copy-on-write flag `copyFileHashed` clones with, so the pre-check probes with the real thing.
const { ensureDirWritable, removeTree, cloneForceFlag } = require('./fs-writable');
// The 16-byte SQLite header sniff: a `copy`-class file that IS a database is SNAPSHOTTED, not
// byte-copied, so it cannot be cloned (a clone would ship the `-wal`/`-shm` pair the snapshot folds).
const { hasSqliteMagic } = require('./nested-sqlite');
// Ownership and identity come through the platform seam (packages/shared/platform/secure-fs.js), never a raw
// primitive: `verifyRootSync` proves a directory is a PRIVATE root this user owns, `assertPrivate` proves
// a file is owner-only, and `currentUserKeySync` names the user. Where the platform cannot establish any
// of that (win32, or a seam that throws) the shared-temp sweep FAILS CLOSED -- the directory is left for
// manual cleanup, never reclaimed on a guess. The seam is bundled into one object so a test can inject a
// platform that cannot answer the question. The require stays RELATIVE in the tools -> OSS export:
// the installer is published ALONE, and the exported
// tree loads this module from its own tree before `npm ci` links the workspaces, where
// packages/installer/lib/migrate/../../../shared IS packages/shared.
const { isWindows, currentUserKeySync, verifyRootSync, assertPrivate, OWNER_FILE_MODE } = require('../../../shared/platform/secure-fs.js');
const DEFAULT_PLATFORM_SEAM = Object.freeze({
  isWindows, currentUserKeySync, verifyRootSync, assertPrivate, ownerFileMode: OWNER_FILE_MODE,
});
const { actionKind } = require('./files');

// The staging root's name under `--home`: dot-prefixed (never an install file), and carrying the pid
// so two runs against one HOME cannot collide.
const STAGE_DIR_PREFIX = '.migrate-stage-';
// A staging child directory of the root. Deliberately a fixed, bare name: the whole root is removed
// recursively, so a caller-supplied name with a separator in it would be an `rm -rf` of something else.
const STAGE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The headroom the pre-check adds over the bytes it counted: SQLite's `-journal`/`-wal` churn during a
// VACUUM INTO, block-granularity rounding and the manifest/journal writes. A FIXED number, so the
// check is a floor rather than a prediction. It stays the effective margin for every caller that names
// no floor (a plain apply, a dry run, an existing test): the live-box floor below is resolved by the
// `--sync` verb and handed to `planRunDiskSpace` as `diskFloorBytes`.
const DISK_MARGIN_BYTES = 64 * 1024 * 1024;
// The live-box safety floor: the run needs its honest peak PLUS this much free, so a box with just
// enough room for the peak is refused rather than filled to the brim. Default `max(50 GiB, 5% of the
// target filesystem's total size)`; `options.diskFloorBytes` (bytes) or `--disk-floor-gb`
// (`options.diskFloorGb`, GiB) override it, exactly like `--min-free-gb`. `resolveDiskFloor` reads the
// box's total off the SAME filesystem the pre-check measures; the `--sync` verb calls it and passes the
// result down as `diskFloorBytes`, so on the live box the floor REPLACES the 64 MiB margin above, while
// any caller that names no floor keeps the 64 MiB margin unchanged.
const GIB = 1024 ** 3;
const DISK_FLOOR_MIN_BYTES = 50 * GIB;
const DISK_FLOOR_FRACTION = 0.05;
// The clone probe's own names, written into the target's nearest existing directory and removed in the
// probe's `finally`: dot-prefixed (never an install file), unique per process so two runs cannot collide.
const CLONE_PROBE_PREFIX = '.migrate-cloneprobe-';
// The sidecar suffixes SQLite keeps beside a database. The engine stages the db and its `-wal` only (the
// `-shm`/`-journal` are rebuilt), and `excludeMigratedDatabase` claims all three off the parent's copy,
// so a carried directory tree that also holds them must not count them again (see the walk below).
const DB_SIDECAR_SUFFIXES = Object.freeze(['-wal', '-shm', '-journal']);
// The action kinds whose bytes reach the target UNCHANGED (files-manifest.js `markPlannedSidecarsReached`
// groups the same three): `copy` and `rename` differ only in the destination NAME, and `archive` is an
// exact point-in-time copy. Only these can be cloned; a `transform` rewrites the content and cannot.
const BYTE_FOR_BYTE_KINDS = new Set(['copy', 'rename', 'archive']);
// `copyDir`/`copyEntry` SNAPSHOT a `copy`/`rename` member that is a SQLite database (`VACUUM INTO`), so
// it is not byte-copied and cannot be cloned; only the `archive` class ever byte-copies a database.
const SNAPSHOT_IF_DB_KINDS = new Set(['copy', 'rename']);
// The signals a run has to clean its own directory up for. SIGKILL cannot be caught, which is why the
// directory is a single self-describing child of `--home` that a later run can recognise.
const SIGNALS = Object.freeze(['SIGINT', 'SIGTERM']);
// The owner marker every directory this run creates carries (see the module header). The marker is the
// run's own record of who it belongs to, written 0600 (OWNER_FILE_MODE above) like every other file it writes.
const OWNER_MARKER = '.owner.json';
// The staging children THIS run creates inside a caller-named directory: index.js's `stageDir(...)`
// names, and the only names the stale sweep may look at there. `migrate-run-staging.test.js` pins the
// two sets against each other so a new call site cannot drift out of the sweep.
const STAGE_CHILD_NAMES = Object.freeze([
  'provider-keys-stage', 'census-stage', 'pending-work-stage', 'plan-stage', 'verify-stage', 'files-stage',
]);
// The `<--home>` root form, whose name carries the pid of the run that made it.
const HOME_ROOT_RE = /^\.migrate-stage-(\d+)$/;
// The DRY RUN's root form under the system temp dir: the same prefix, then the OWNER PID, then
// mkdtemp's random suffix (`<prefix><pid>-XXXXXX`). The pid in the NAME lets a concurrent scan tell a
// peer's LIVE root from a leftover one without opening it, in BOTH windows a concurrent scan could
// otherwise catch it unprovable: between `mkdtemp` and the marker write, and between the marker unlink
// and the directory removal (`rmSync -r` unlinks the entries before it drops the directory). It is NOT
// by itself proof of ownership: a shared temp directory is not this run's to judge from a filename, so
// in the temp scope only a readable owner marker justifies removal (see `sweepStaleStaging`). An older
// run's root (`.migrate-stage-XXXXXX`, no pid) is still recognised and, under the temp-dir scope, left
// alone rather than refused.
const TEMP_ROOT_RE = /^\.migrate-stage-(\d+)-[A-Za-z0-9]+$/;

// `child` is at or under `parent` (plan-stage.js's own reading of the same relation, kept local: this
// module may not require the dispatcher's graph).
function inside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

// The caller-named staging directory, under either spelling: `--staging-dir` (args.js stores it as
// `options.stagingDir`) and the rehearsal's scratch dir (`options.stagingRoot`, rehearse.js:420) are
// ONE concept -- a directory the run may create its own private children in and must never create,
// chmod or remove itself -- so both names are read here and nowhere else.
function stagingDirOption(options = {}) {
  for (const value of [options.stagingDir, options.stagingRoot]) {
    if (typeof value === 'string' && value.length) return path.resolve(value);
  }
  return null;
}

// Refuse a caller-named staging directory BEFORE the run writes anything, naming the reason and never
// a directory listing: missing, not a directory, or inside the home being read (`--from`), where the
// whole point of the fence is that the migrator never writes.
function checkStagingDir({ dir, from = null, fsImpl = fs } = {}) {
  if (typeof dir !== 'string' || !dir.length) return { ok: true, dir: null };
  const resolved = path.resolve(dir);
  let stat;
  try {
    stat = fsImpl.statSync(resolved);
  } catch {
    return { ok: false, dir: resolved, reason: `--staging-dir does not exist: ${resolved}` };
  }
  if (!stat.isDirectory()) return { ok: false, dir: resolved, reason: `--staging-dir is not a directory: ${resolved}` };
  if (from && inside(path.resolve(String(from)), resolved)) {
    return { ok: false, dir: resolved, reason: `--staging-dir is inside the install being read (--from): ${resolved}; the migrator never writes under --from, so its staged copies may not go there` };
  }
  return { ok: true, dir: resolved };
}

// ---- the owner marker, and the stale roots a KILLED run leaves behind ----------------------------
//
// PROOF. Every directory this run creates -- its own root, the directory it stages inside when the
// caller named one, and every stage child it creates there -- gets `.owner.json` (0600) BEFORE the first
// staged copy lands in it: `{ "pid": <n>, "startedAtMs": <n> }`. A
// candidate is STALE only when it carries OUR marker -- its own, or the one in the directory it stages
// inside -- and that pid is not running (`process.kill(pid, 0)` -> ESRCH). A pid that is alive, or a
// probe that fails for any other reason (EPERM: something is there we may not signal), is LIVE and is
// NEVER touched.
//
// What counts as proof differs by SCOPE, because the scope decides what a wrong "stale" verdict costs:
//   * the SYSTEM TEMP DIR scope (`os.tmpdir()`): reclaiming a directory needs EVERY one of the following,
//     and a gap in any of them is a FAIL-CLOSED leave with a reason (one warning line, `action: 'left'`),
//     never a guess:
//       - the platform can establish the current user's identity. win32, or a seam that throws, cannot,
//         and the directory is left with reason `ownership-unverifiable` (never reclaimed on a guess);
//       - the candidate is a PRIVATE root this user owns -- a real directory with no group/other
//         permission bits -- as the seam's verify-only `verifyRootSync` reads it (`candidate-not-owner-only`
//         otherwise);
//       - the PATH TO THE ROOT (the candidate's parent and every ancestor up to `/`) binds the name to
//         us: EVERY component is a real directory owned by us or by root (uid 0), and is writable by
//         others ONLY when it is sticky (`parent-not-safe` otherwise, naming the first bad component). A
//         symlinked component, an unreadable one, or a sticky directory owned by a FOREIGN account is not
//         safe -- `inode(7)` lets a sticky directory's owner rename its entries, so a `TMPDIR` pointing at
//         another account's sticky directory is refused;
//       - a trusted `.owner.json` -- a regular file this user owns, owner-only -- names a pid that is not
//         running (`no-owner-marker` otherwise).
//     A pid in the NAME only tells a peer mid-lifecycle apart from a leftover; it is never proof of
//     ownership. THE GUARANTEE behind the removal comes from the private root PLUS the safe path, not from
//     the name and not from the identity re-check: with every component on the way to `/` owned by us or
//     root and writable by others only when sticky, no OTHER user can rename, replace or write entries
//     inside a 0700 directory we own, so the pathname-based recursive removal acts on exactly what was
//     verified. SAME-USER processes are OUTSIDE that guarantee -- they can race the same name; the
//     dev+ino re-check below only narrows that window.
//     A directory this run does not stage into cannot collide with its own `mkdtemp` root, so leaving one
//     is always safe.
//   * the `--home` / `--staging-dir` scopes (one destination the run reads and writes): the existing
//     rule -- a root whose NAME carries a pid (the `<--home>` form `.migrate-stage-<pid>`) is stale on
//     the name alone once that pid is gone, so a root left by a build older than the marker is still
//     collected; a candidate with neither a marker nor a pid in its name cannot be proven stale, and the
//     run REFUSES and names it.
//
// A candidate whose identity CHANGES between the decision and the removal (a different dev/ino, no
// longer a directory, or gone) is skipped, never removed: see the TOCTOU re-check in `sweepStaleStaging`.
// That re-check narrows the same-user window; it is not the replacement guarantee above.
//
// SCOPE. Only the names this code creates are candidates -- `<--home>/.migrate-stage-<digits>`, a
// `.migrate-stage-*` directory in the system temp dir (the dry run's `mkdtemp` root, whose name now
// carries the owner pid), and the `STAGE_CHILD_NAMES` children inside the caller-named `--staging-dir`.
// SQLite's own `.migrate-tmp` is
// deliberately NOT swept: sqlite-tmpdir.js already reuses a directory an interrupted run left behind.
// A name that is not a directory (a symlink, a file) is never ours and is left alone, untouched.
//
// REMOVAL is `rm -r` of that directory and nothing else, and it can never escape it: every entry is
// lstat'd, so a symlink INSIDE a stale root is unlinked and never followed, and only a real directory is
// recursed into. The run reports one line per directory (`staging: removed stale ...`) and carries
// `result.staleStaging = [{ name, bytes, action }]` for `--json`.
//
// A DRY RUN never writes under `--home`, so the `--home` sweep is REPORT-ONLY for it (`staging: stale
// <name> under --home would be removed by a real run`); its own temp-dir and `--staging-dir` sweeps may
// remove, because those are the directories a dry run itself stages in.

// `kill(pid, 0)` is the liveness probe: ESRCH means the process is gone, EPERM (or any other error)
// means something is there this process may not signal -- i.e. LIVE, the conservative reading. A value
// that is not a positive integer is not a pid this code wrote, and is read as LIVE for the same reason.
function pidRunning(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n < 1) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return (error && error.code) !== 'ESRCH';
  }
}

// The pid a root's own NAME carries: the `<--home>` form `.migrate-stage-<pid>`, and the system-temp
// form `.migrate-stage-<pid>-XXXXXX` a dry run now creates. Both are parsed here, so an old-format root
// (`.migrate-stage-XXXXXX`, no pid) reads as null -- "no pid in the name". In the `--home`/`--staging-dir`
// scopes this name pid IS the staleness proof; in the temp scope it only tells a peer's live root apart
// from a leftover one (temp removal needs the marker: see `sweepStaleStaging`).
function pidFromStageName(name) {
  const text = String(name);
  const match = HOME_ROOT_RE.exec(text) || TEMP_ROOT_RE.exec(text);
  return match ? Number(match[1]) : null;
}

// Write the marker into a directory this run just created. Best effort: a run that cannot write it keeps
// going (the directories are its own), and the failure is reported -- a missing marker only means the
// NEXT run refuses to collect that directory on its own, and says so.
//
// `{ pid, startedAtMs }` is the whole marker: the pid probe above is the staleness verdict, so the
// process start time (a hostname-free pid-reuse guard) is deliberately NOT read -- it needs `/proc`,
// which is not a path the run's fs seam owns.
function writeOwnerMarker(dir, { fsImpl = fs, now = Date.now, warn = () => {} } = {}) {
  const file = path.join(dir, OWNER_MARKER);
  const marker = { pid: process.pid, startedAtMs: now() };
  try {
    fsImpl.writeFileSync(file, `${JSON.stringify(marker)}\n`, { mode: OWNER_FILE_MODE });
    fsImpl.chmodSync(file, OWNER_FILE_MODE);
    return true;
  } catch (error) {
    // REPORT: the run's own cleanup does not depend on the marker; only a LATER run's proof does.
    warn(`could not write ${file} (${(error && error.message) || error}); a later run will not be able to prove this directory stale`);
    return false;
  }
}

// The marker a directory carries, or null -- which is also the answer for a marker this build cannot
// read (a foreign file, a truncated write): "no proof", never "not ours".
function readOwnerMarker(dir, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(path.join(dir, OWNER_MARKER), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null; // expected: no marker at all
  }
}

// The current user's identity as the platform seam spells it, or null when the platform cannot establish
// it (win32, or a seam that throws). NULL IS FAIL CLOSED: a directory in the shared temp dir is never
// reclaimed on a platform whose ownership rules this code cannot read -- it is left for manual cleanup.
function currentOwnerKey(seam) {
  try {
    if (seam.isWindows()) return null;
    const key = seam.currentUserKeySync();
    return key === undefined || key === null ? null : String(key);
  } catch {
    return null; // REPORT: the caller records the directory as left, ownership-unverifiable
  }
}

// Is ONE path component a container we may descend through to reach the candidate -- a real directory
// owned by us or by root (uid 0), and writable by others ONLY when it is sticky. The sticky bit is NOT
// by itself enough: inode(7) lets a sticky directory's OWNER rename or unlink the entries inside it, so a
// sticky directory owned by a FOREIGN account is not safe (the TMPDIR-points-at-someone-else's-sticky-dir
// case this closes). `ownerKey` is the POSIX uid as a string (the caller fails closed before this runs),
// so root is the literal '0'.
function componentBindsToOwner(stat, ownerKey) {
  if (!stat.isDirectory()) return false;
  const owner = String(stat.uid);
  if (owner !== ownerKey && owner !== '0') return false; // owned by us or root, never a foreign account
  if ((stat.mode & 0o022) === 0) return true;            // not group/other-writable: private to its owner
  return (stat.mode & 0o1000) !== 0;                     // writable by others is safe ONLY when sticky
}

// Walk the candidate's PARENT and every ancestor up to `/`, and refuse the reclaim unless EVERY one of
// them binds the name to us (see `componentBindsToOwner`). We lstat EACH component rather than
// `realpath`-ing the parent: a symlinked component is refused outright instead of being silently
// resolved, and every read stays on the injected fs seam. The first component that is unreadable, a
// symlink, or not ours/root (or is group/other-writable without the sticky bit) refuses with
// `parent-not-safe`, naming it. On failure the caller leaves the candidate for manual cleanup and never
// reads or sizes it.
function pathBindsToOwner(dir, ownerKey, fsImpl) {
  let current = path.resolve(dir); // a relative TMPDIR must still be walked all the way to `/`
  for (;;) {
    let stat;
    try {
      stat = fsImpl.lstatSync(current);
    } catch {
      return { ok: false, at: current }; // unreadable component: fail closed
    }
    if (stat.isSymbolicLink() || !componentBindsToOwner(stat, ownerKey)) return { ok: false, at: current };
    const parent = path.dirname(current);
    if (parent === current) return { ok: true }; // reached the filesystem root
    current = parent;
  }
}

// The marker a directory carries, TRUSTED only when it is a regular file this user owns and only they can
// write (mode 0600, the mode the run writes it with, checked by the seam's `assertPrivate`, which lstat's
// the path and so rejects a link or a directory at the marker's name as well). `ownerKey` is never null
// here -- the caller fails closed first. Returns null when there is no marker worth trusting, which the
// caller reads as "no proof", never as "not ours".
function trustedOwnerMarker(dir, fsImpl = fs, seam = DEFAULT_PLATFORM_SEAM, ownerKey = null) {
  if (ownerKey === null) return null; // FAIL CLOSED: called only past the identity check, never on a guess
  const file = path.join(dir, OWNER_MARKER);
  try {
    seam.assertPrivate(file, { expectedMode: seam.ownerFileMode, fs: fsImpl });
  } catch {
    return null; // no marker, a link, a directory, or a file another user could have written
  }
  return readOwnerMarker(dir, fsImpl);
}

// The verdict for ONE system-temp-dir candidate. Reclaiming it needs ALL of: an identity the platform can
// establish; a PRIVATE candidate root this user owns (mode 0600-free, i.e. no group/other bits); a SAFE
// PATH to the root (the parent and every ancestor owned by us or root, writable by others only when
// sticky); and a trusted marker whose owner is gone. Anything else is LEFT for manual cleanup with a
// reason; a candidate whose name carries a LIVE pid is a peer mid-lifecycle and is skipped silently
// (nothing to report, nothing touched).
function tempScopeVerdict(candidate, seam, fsImpl) {
  const ownerKey = currentOwnerKey(seam);
  if (ownerKey === null) return { reason: 'ownership-unverifiable' };
  try {
    seam.verifyRootSync(candidate.dir, 'private', { fs: fsImpl });
  } catch {
    return { reason: 'candidate-not-owner-only' };
  }
  const bound = pathBindsToOwner(path.dirname(candidate.dir), ownerKey, fsImpl);
  if (!bound.ok) return { reason: 'parent-not-safe', detail: bound.at };
  const marker = trustedOwnerMarker(candidate.dir, fsImpl, seam, ownerKey);
  const pid = marker && Number.isInteger(Number(marker.pid)) ? Number(marker.pid) : null;
  if (pid === null) {
    const namePid = pidFromStageName(candidate.name);
    if (namePid && pidRunning(namePid)) return { skip: true }; // a live peer's root: skip it, touch nothing
    return { reason: 'no-owner-marker' };
  }
  if (pidRunning(pid)) return { skip: true }; // a live peer's root: skip it, touch nothing
  return { reclaim: true, pid };
}

// `rm -r` of one directory this run owns, which cannot escape it: every entry is lstat'd, a symlink is
// UNLINKED (never followed, never entered), a real directory is emptied first, a file is unlinked. The
// bytes it unlinked are returned for the report.
//
// A directory here may lack the owner write bit (a staged tree that carries copied source modes, or a
// directory another writer trimmed), and a child of an r-x directory cannot be unlinked: owner write is
// added to each directory before it is emptied (fs-writable.js, which never follows a symlink). The
// directory's PARENT is never touched -- the walk cannot leave the tree it was handed.
function removeOwnTree(dir, fsImpl = fs) {
  ensureDirWritable(dir, fsImpl);
  let names;
  try {
    names = fsImpl.readdirSync(dir);
  } catch (error) {
    // expected: already gone (a concurrent run removed it between the sweep's decision and here, or a
    // caller raced us). `missing` lets the caller SKIP it silently rather than report a failure. Any
    // other read error is a real failure to report.
    if (error && error.code === 'ENOENT') return { bytes: 0, removed: true, missing: true };
    return { bytes: 0, removed: false };
  }
  let bytes = 0;
  for (const name of names) {
    const full = path.join(dir, name);
    let stat;
    try {
      stat = fsImpl.lstatSync(full);
    } catch {
      continue; // expected: raced away between the listing and the stat
    }
    if (stat.isSymbolicLink()) {
      try { fsImpl.unlinkSync(full); } catch { /* REPORT: a link that will not unlink only leaves the directory behind, reported below */ }
      continue;
    }
    if (stat.isDirectory()) {
      bytes += removeOwnTree(full, fsImpl).bytes;
      try { fsImpl.rmdirSync(full); } catch { /* REPORT: see above */ }
      continue;
    }
    bytes += stat.size;
    try { fsImpl.unlinkSync(full); } catch { /* REPORT: see above */ }
  }
  try {
    fsImpl.rmdirSync(dir);
  } catch {
    // REPORT: the directory is reported as not removed, and the run carries on -- a leftover the next
    // run finds again is not a reason to fail a migration that has not written anything yet.
    return { bytes, removed: false };
  }
  return { bytes, removed: true };
}

// Every candidate the run may look at, in the three places it stages. Only names this code creates:
// `STAGE_CHILD_NAMES` inside the caller-named directory, `.migrate-stage-*` in the system temp dir, and
// the `<--home>/.migrate-stage-<digits>` root form.
function staleCandidates({ options = {}, fsImpl = fs } = {}) {
  const candidates = [];
  const named = stagingDirOption(options);
  if (named) for (const name of STAGE_CHILD_NAMES) candidates.push({ name, dir: path.join(named, name), base: named, scope: 'staging-dir' });
  // The system temp dir is PROBED with the real fs, not the caller's seam: it is not a path this run
  // owns, and a caller's seam is its view of the run's OWN tree (migrate-identity-report.test.js pins
  // that every path the run reads through an injected fs is under `--home`). Every read and every
  // removal INSIDE a candidate -- and every directory the run creates -- still goes through the seam.
  const temp = os.tmpdir();
  for (const name of readdirNames(temp, fs)) {
    if (name.startsWith(STAGE_DIR_PREFIX)) candidates.push({ name, dir: path.join(temp, name), scope: 'temp' });
  }
  const home = options.home ? path.resolve(String(options.home)) : null;
  if (home) {
    for (const name of readdirNames(home, fsImpl)) {
      if (HOME_ROOT_RE.test(name)) candidates.push({ name, dir: path.join(home, name), scope: 'home' });
    }
  }
  return candidates;
}

function readdirNames(dir, fsImpl) {
  try {
    return fsImpl.readdirSync(dir);
  } catch {
    return []; // expected: a directory that is not there yet (--home on a first run) or unreadable
  }
}

/**
 * Sweep what a KILLED run left behind, before this run stages anything.
 *
 * Returns `{ ok: true, entries }` when the run may carry on -- each entry is `{ name, bytes, action }`
 * for the `--json` payload, `action` being `removed`, `would-remove` (a dry run's `--home` report),
 * `failed`, `left` (a SYSTEM-TEMP candidate the run will not reclaim: left untouched, never walked,
 * `bytes` null, and `reason` one of `ownership-unverifiable` / `candidate-not-owner-only` /
 * `parent-not-safe` / `no-owner-marker`), `changed` (its identity moved between the decision and the
 * removal) or `missing` (it vanished) -- or `{ ok: false, exitCode, reason }` for the two cases the rule
 * refuses on: a candidate that is still LIVE, and one this run cannot prove stale at all.
 */
function sweepStaleStaging({ options = {}, result = null, fsImpl = fs, log = () => {}, platformSeam = DEFAULT_PLATFORM_SEAM } = {}) {
  const say = typeof log === 'function' ? log : () => {};
  const dryRun = result ? result.dryRun === true : options.dryRun === true;
  const entries = [];

  // 1. DECIDE FIRST, touch nothing: a refusal must not come after another run's directory was already
  //    half-removed.
  const stale = [];
  for (const candidate of staleCandidates({ options, fsImpl })) {
    let stat;
    try {
      stat = fsImpl.lstatSync(candidate.dir);
    } catch {
      continue; // expected: nothing there
    }
    if (!stat.isDirectory()) continue; // a symlink or a file at one of our names is not ours: never touched

    if (candidate.scope === 'temp') {
      // The SYSTEM TEMP DIR scope (world-writable): the whole verification -- identity, a private root we
      // own, a parent that binds the name to us, a trusted marker whose owner is gone -- lives in
      // `tempScopeVerdict`, and ANY gap is a fail-closed LEAVE (recorded with a reason), never a guess.
      const verdict = tempScopeVerdict(candidate, platformSeam, fsImpl);
      if (verdict.reclaim) {
        stale.push({ ...candidate, pid: verdict.pid, dev: stat.dev, ino: stat.ino });
        continue;
      }
      if (verdict.skip) continue; // a live peer's root: skip it, touch nothing
      const at = verdict.detail ? ` ${verdict.detail}` : '';
      say(`  warning: not removing ${candidate.dir} (${verdict.reason}${at}); left for manual cleanup`);
      entries.push({ name: candidate.name, bytes: null, action: 'left', reason: verdict.reason });
      continue;
    }

    // The `--home` / `--staging-dir` scopes (one destination the run reads and writes): the existing
    // rule -- a marker pid, else a pid in the name. A live one is another migrate run (refuse, name it);
    // an unprovable one is refused too (an unprovable directory there could be in the way).
    const marker = readOwnerMarker(candidate.dir, fsImpl) || (candidate.base ? readOwnerMarker(candidate.base, fsImpl) : null);
    const pid = marker && Number.isInteger(Number(marker.pid)) ? Number(marker.pid) : pidFromStageName(candidate.name);
    if (pid && pidRunning(pid)) {
      return { ok: false, exitCode: 1, reason: `another migrate run is in progress (${candidate.name})`, entries };
    }
    if (!pid) {
      return {
        ok: false,
        exitCode: 1,
        reason: `staging: cannot prove ${candidate.dir} is stale (no owner marker this run can read, and no pid in its name); `
          + 'check what it holds and remove it by hand',
        entries,
      };
    }
    stale.push({ ...candidate, pid, dev: stat.dev, ino: stat.ino });
  }

  // 2. RE-CHECK, then REMOVE -- or, for a dry run's `--home` candidate, report only: a dry run writes
  //    nothing under `--home`.
  for (const item of stale) {
    // TOCTOU: the directory this run decided about must still be the SAME directory (dev+ino) and still
    // a real directory. Between the decision above and here a concurrent run may have removed it, or a
    // stranger may have swapped our name for something else (a different directory, or a symlink pointing
    // somewhere we do not own); removing then (or measuring it) would act on the wrong thing. Re-lstat and
    // skip on any change. `removeOwnTree` still lstat's every entry, so the removal itself never follows a
    // symlink. This is applied in EVERY scope, the report-only `--home` dry run included.
    let now;
    try {
      now = fsImpl.lstatSync(item.dir);
    } catch {
      entries.push({ name: item.name, bytes: null, action: 'missing' });
      continue;
    }
    if (!now.isDirectory() || now.dev !== item.dev || now.ino !== item.ino) {
      entries.push({ name: item.name, bytes: null, action: 'changed' });
      continue;
    }
    if (item.scope === 'home' && dryRun) {
      say(`  staging: stale ${item.name} under --home would be removed by a real run`);
      entries.push({ name: item.name, bytes: treeBytes(item.dir, fsImpl), action: 'would-remove' });
      continue;
    }
    const removal = removeOwnTree(item.dir, fsImpl);
    if (removal.missing) {
      entries.push({ name: item.name, bytes: null, action: 'missing' });
      continue;
    }
    if (removal.removed) {
      say(`  staging: removed stale ${item.name} (owner pid ${item.pid} not running, ${removal.bytes} bytes)`);
      entries.push({ name: item.name, bytes: removal.bytes, action: 'removed' });
    } else {
      say(`  warning: could not remove the stale staging directory ${item.dir}`);
      entries.push({ name: item.name, bytes: removal.bytes, action: 'failed' });
    }
  }
  return { ok: true, entries };
}

// The verbs that stage, and therefore sweep: a dry run, the data copy (no verb) and the journaled
// apply. `status`, `rollback`, `finalize`, `backup`, `restore` and `rehearse` stage nothing here (the
// rehearsal's own inner apply does, once, with its scratch dir as the root), and a read-only verb must
// not remove anything at all.
function stagesInRun(options = {}, result = null) {
  const verb = options.verb || null;
  return result ? result.dryRun === true || verb === null || verb === 'apply' : false;
}

/**
 * PART 1 of the run's staging prep -- an ARGUMENT check, for EVERY mode. Validate the caller-named
 * staging directory (`--staging-dir` / a caller's `options.stagingRoot`): a path that is missing, not a
 * directory, or inside the home being read is an exit-2 refusal at the run's very top, before any verb
 * dispatch. It stats the ONE path the caller named -- it reads no directory listing and scans no TMPDIR
 * -- so it is safe to run ahead of the run's other argument checks, exactly where it ran before the
 * stale sweep was moved later: `--status`, `--rollback`, `--finalize`, `--backup`, `--restore` and
 * `--rehearse` all validate it, just as they did before the split.
 *
 * Returns `null` when the option is usable (having initialised `result.staleStaging`), or
 * `{ exitCode: 2, reason }` for the caller to turn into its refusal.
 */
function checkStagingOption({ options = {}, result = null, fsImpl = fs } = {}) {
  const check = checkStagingDir({ dir: stagingDirOption(options), from: options.from, fsImpl });
  if (result) result.staleStaging = [];
  if (!check.ok) return { exitCode: 2, reason: check.reason };
  return null;
}

/**
 * PART 2 of the run's staging prep -- the SWEEP, for the modes that stage. `index.js` calls this AFTER
 * every argument/usage check of its own, so a run that should exit 2 on its arguments does so whatever
 * the shared TMPDIR holds: a markerless `.migrate-stage-*` there must never turn a usage refusal into a
 * staging refusal (the flake this ordering closes). A staging-free verb never reaches it (`stagesInRun`
 * is false), so it can never remove anything a read-only mode was told not to touch.
 *
 * Returns `null` when the run may carry on (having set `result.staleStaging`), or `{ exitCode, reason }`
 * (exit 1) for a staging directory that is still somebody else's or that cannot be proven stale.
 */
function sweepStaging({ options = {}, result = null, fsImpl = fs, log = () => {}, platformSeam = DEFAULT_PLATFORM_SEAM } = {}) {
  if (result) result.staleStaging = result.staleStaging || [];
  if (!stagesInRun(options, result)) return null;
  const sweep = sweepStaleStaging({ options, result, fsImpl, log, platformSeam });
  if (result) result.staleStaging = sweep.entries;
  return sweep.ok ? null : { exitCode: sweep.exitCode, reason: sweep.reason };
}

// ---- the run's own SQLite temp files and staging dirs ---------------------------------------------
//
// SQLite reads its temp-file directory LAZILY -- at the first spill -- and caches it for the rest of
// the process, so ONE pin per run is enough, and it has to be in place before the first database is
// opened. The directory it belongs in is one THIS run owns: a caller that names a scratch root (the
// rehearsal hands over its scratch dir) owns a directory already, so it is pinned there up front, and
// a real apply, which has no directory of its own until the transform-dbs step creates the target
// data dir, is pinned there -- both sites are past every refusal and every dry-run return.
//
// The same run OWNS the staging copies every engine/census/verify call makes (`stageSource`,
// `withStagedSource`): they land under this object's root (see the module header). With no root in
// hand -- a dry run -- those copies stay exactly where they have always been (the system temp dir): a
// dry run must not put a directory under `--home`.
function createRunStaging({ options = {}, result = {}, fsImpl = fs, log = () => {} } = {}) {
  const say = typeof log === 'function' ? log : () => {};
  const namedRoot = stagingDirOption(options);
  const dryRun = result.dryRun === true;
  let pin = null;
  let root = null;
  let uninstallSignals = null;
  let dropped = false;

  // The interrupt handler is installed for exactly as long as the run owns directories on disk -- its
  // own root, or the children it created inside a caller's -- and uninstalled by the same cleanup.
  const armSignals = () => {
    if (!uninstallSignals) uninstallSignals = installSignalCleanup({ cleanup: cleanupRoot });
  };

  // The run's own staging root, created ONCE on the first `stageDir()` call. A real run stages on the
  // target's filesystem, next to the target data dir; a dry run writes nothing under `--home`, so its
  // root is a fresh `mkdtemp` under the system temp dir -- the SAME private root shape either way
  // (mkdir's mode is trimmed by umask, so it is stated and then enforced).
  const ensureRoot = () => {
    if (dropped) return null; // the verdict is behind us: nothing is staged after the cleanup
    if (namedRoot) {
      // The caller's own root: never created, never removed, by us -- but it IS where this run stages,
      // so it carries this run's marker too. TWO of the six sites re-create the directory they are
      // handed (census.js `stageSource`, engine.js's plan stage both `rmSync` + `mkdir` it), which
      // takes a CHILD's marker with it; the base marker is what proves those children are ours.
      if (!namedRootMarked) {
        namedRootMarked = true;
        if (writeOwnerMarker(namedRoot, { fsImpl, warn: (message) => say(`  warning: ${message}`) })) {
          markerFiles.push(path.join(namedRoot, OWNER_MARKER));
        }
      }
      return namedRoot;
    }
    if (root) return root;
    let dir;
    if (dryRun) {
      try {
        // The owner pid is in the NAME (`<prefix><pid>-XXXXXX`) as well as in the marker written just
        // below, so a concurrent run that scans this directory in either window (before the marker is
        // written, or after `rmSync -r` has unlinked the marker but not yet the directory) reads it as
        // a LIVE run's and skips it, never as a markerless directory it cannot prove stale.
        dir = fsImpl.mkdtempSync(path.join(os.tmpdir(), `${STAGE_DIR_PREFIX}${process.pid}-`));
      } catch (error) {
        // REPORT: a machine that cannot give a dry run a private directory is not a reason to refuse a
        // read-only plan; the staged copies then keep their long-standing system-temp placement.
        say(`  warning: no private staging directory for this dry run (${(error && error.message) || error}); the staged copies use the system temp dir`);
        return null;
      }
    } else {
      const home = options.home ? path.resolve(String(options.home)) : null;
      if (!home) return null; // no --home to stage next to (a usage error the caller is about to refuse)
      dir = path.join(home, `${STAGE_DIR_PREFIX}${process.pid}`);
      fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }
    fsImpl.chmodSync(dir, 0o700);
    root = dir;
    result.staging = { owner: 'run', dir, dryRun };
    // The ownership proof the NEXT run reads, written before the first staged copy lands here (a run
    // that dies without running its cleanup leaves a directory only a marker can account for).
    writeOwnerMarker(dir, { fsImpl, warn: (message) => say(`  warning: ${message}`) });
    // Installed HERE and only here: the handler exists exactly as long as the directory does.
    armSignals();
    return root;
  };

  // The directory the staged copies of ONE site live in (`census-stage`, `plan-stage`, ...). Created
  // for the caller: `withStagedSource` `mkdtemp`s INSIDE the directory it is handed, so the directory
  // itself has to exist before the first call.
  const created = [];
  // Markers written OUTSIDE the run's own root (in a caller-named directory): removed by the cleanup,
  // which is why they are tracked apart from `created`.
  const markerFiles = [];
  let namedRootMarked = false;
  const stageDir = (name) => {
    if (typeof name !== 'string' || !STAGE_NAME_RE.test(name)) throw new Error(`run staging: refusing to stage in ${JSON.stringify(name)}: not a bare directory name`);
    const base = ensureRoot();
    if (!base) return undefined;
    const dir = path.join(base, name);
    fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fsImpl.chmodSync(dir, 0o700);
    // Each child carries its own marker: the children of a caller-named directory have no pid in their
    // name, so the marker is the only proof a later run has (run-staging.js header).
    writeOwnerMarker(dir, { fsImpl, warn: (message) => say(`  warning: ${message}`) });
    created.push(dir);
    // A caller-named root is not the run's to remove, but the children it created there are: the
    // handler exists as soon as the first one does.
    armSignals();
    return dir;
  };

  const pinTempDir = (dir) => {
    if (pin) return; // one pin per run: SQLite caches the directory at the first spill
    pin = pinSqliteTempDir({ dataDir: dir, fs: fsImpl, warn: (message) => say(`  warning: ${message}`) });
  };

  // Whatever the verdict, the run's own directory goes with it -- and the signal handlers and the
  // SQLite pin go too, so a later run in this process never inherits a directory that is already gone.
  // A caller's own root is never removed; the stage directories this run created INSIDE one are
  // (nothing else there is the run's to touch).
  function cleanupRoot() {
    dropped = true;
    if (uninstallSignals) {
      uninstallSignals();
      uninstallSignals = null;
    }
    for (const dir of created.splice(0)) {
      try {
        // removeTree, not rmSync: a staged tree can hold a read-only directory, and `rm -r` fails on a
        // child of one (fs-writable.js walks the tree adding owner write first).
        removeTree(dir, fsImpl);
      } catch (error) {
        // REPORT: a leftover staging directory is not a reason to report a failed migration; the
        // run's own verdict is already written (sqlite-tmpdir.js's removeDir does the same).
        say(`  warning: could not remove the run's staging directory ${dir} (${(error && error.message) || error})`);
      }
    }
    if (root) {
      try {
        removeTree(root, fsImpl);
      } catch (error) {
        // REPORT: the same reading as above, for the run's own root.
        say(`  warning: could not remove the run's staging directory ${root} (${(error && error.message) || error})`);
      }
      root = null;
    }
    // The run's marker in a caller-named directory goes too: what the run wrote there is the run's, and
    // a marker left behind would make the NEXT run read this directory as a dead run's.
    for (const file of markerFiles.splice(0)) {
      try {
        fsImpl.rmSync(file, { force: true });
      } catch (error) {
        // REPORT: see above -- a leftover marker is reported, never a verdict.
        say(`  warning: could not remove the run's staging marker ${file} (${(error && error.message) || error})`);
      }
    }
  }

  if (namedRoot) result.staging = { owner: 'caller', dir: namedRoot, dryRun };
  else if (dryRun) result.staging = { owner: 'run', dir: null, dryRun: true };

  return {
    pinTempDir,
    stageDir,
    // The pin for a caller that named its own root, callable once the dry-run return is behind us.
    pinOwnRoot: () => { if (namedRoot) pinTempDir(namedRoot); },
    // The run's staging root as it stands (null before the first stageDir, on a dry run, or after the
    // drop): the disk pre-check reads it, and so does the summary.
    runRoot: () => root || namedRoot,
    drop: () => { cleanupRoot(); if (pin) pin.cleanup(); },
  };
}

// ---- SIGINT / SIGTERM ---------------------------------------------------------------------------
//
// A run that is interrupted must not leave its private copies of the owner's databases on disk. The
// handler is installed only while the run's own directory exists, removed by the same `drop()` that
// removes the directory, and then the signal is RE-RAISED with its default disposition (no other
// handler of ours is left), so the process dies by the signal exactly as it would have without us --
// which is what keeps the journal/resume story (`rollback.js`, journal.js) unchanged: this module
// never swallows the signal and never exits on its own.
//
// `emitter` and `raise` are seams for the test (a real signal cannot be delivered to this process
// without killing the test runner).
function installSignalCleanup({ cleanup, emitter = process, raise = (signal) => process.kill(process.pid, signal), signals = SIGNALS } = {}) {
  const handlers = new Map();
  const uninstall = () => {
    for (const [signal, handler] of handlers) emitter.removeListener(signal, handler);
    handlers.clear();
  };
  for (const signal of signals) {
    const handler = () => {
      uninstall(); // the run is ending: no handler of ours survives its own cleanup
      try {
        cleanup();
      } catch (error) {
        // REPORT: cleanup is best effort and must never mask the signal that caused it.
        process.emitWarning(`run staging: cleanup after ${signal} failed: ${(error && error.message) || error}`);
      }
      raise(signal);
    };
    handlers.set(signal, handler);
    emitter.on(signal, handler);
  }
  return uninstall;
}

// ---- the disk-space pre-check --------------------------------------------------------------------
//
// Applied AFTER the census and the plan (every size is known by then) and BEFORE the first write under
// the target (the set-aside rename and the journal are the first ones): a switch that cannot hold its
// own copies must refuse while the target is still untouched, not fail half-way through.
//
// WHAT IS COUNTED (the HONEST peak -- corrected for a run into a target that already holds files)
//   * the TARGET side: every planned database (transform-dbs VACUUM INTOs `<dst>.partial` and renames
//     it into place, so a source-sized destination exists per db) and every carried file
//     (transform-files copies or transforms each planned entry; a directory entry is its whole tree).
//     EVERY BYTE IS COUNTED ONCE: a directory entry no longer double-counts the nested entries the plan
//     carved out of it (`filePlan.excludes`), nor the databases/sidecars the engine migrates, nor any
//     source two entries name. `overlapBytes`/`overlapEntries` record what the dedupe skipped.
//     HONEST: a file the run writes to a path the target ALREADY holds is credited at the bytes already
//     there -- its net new bytes are `max(0, planned - existing at the SAME target path)`. The target
//     path is the plan's own `dst` (`files.js`) re-rooted onto the run's target root; a plan with no
//     `dst`/`dstRoot` (a unit test, a fresh switch) credits nothing and reads exactly as before.
//   * the STAGING side: the PEAK concurrent transient bytes beside the target. The sites run
//     sequentially, and each works on ONE database at a time -- census.js:296 and engine.js:287 stage
//     per db (plan and the engine's own copy), nested-sqlite.js:126 per verifyDb/provider-key read --
//     so the peak is the largest single database transient, not their sum. A database's transient is
//     `staged + credited`: the engine's own staged copy of the source (0 when the source is the run's
//     own snapshot, read in place; see `readsInPlace`) PLUS the bytes the existing target database
//     already holds, which the `<dst>.partial` (a full VACUUM INTO output) duplicates until the rename.
//     `verifyDb` may stage a reference schema ALONGSIDE the source (verify.js:1005-1007), which is why
//     the peak is a max over sites rather than a constant; on the apply path no caller passes
//     `refSchemaPath` (only tests do). The staging peak stays at the FULL size even when the target can
//     clone (conservative: a clone still has to be materialised by the staged readers, and copying a
//     clone costs no target bytes).
//   * the headroom (the effective margin): an explicit `diskFloorBytes` (`--disk-floor-gb`, or the
//     `--sync` verb's live-box floor `max(50 GiB, 5% of the target filesystem's total size)`, resolved
//     by `resolveDiskFloor`), else the long-standing 64 MiB `DISK_MARGIN_BYTES`.
//
// ONE AT A TIME (verified by reading the code). The census plan loop (index.js:1267-
// 1291) plans ONE database at a time, its `planDb` staging a private copy into `plan-stage` under the
// run's own root; the transform-dbs loop (index.js:956) migrates ONE database at a time, and the
// verifier re-reads each database one at a time. So the `-wal`/`-shm` of one database never coexist
// with another database's private copy. For a pass that reads the stage's OWN snapshot (`base/` or
// `base.next/`) the picture is even tighter: the run reads that snapshot IN PLACE (`engine.js:1348-1371`,
// `privateSnapshot`: `const staged = privateSnapshot ? null : stageSource(...)` and a read-only open
// of `srcPath`), so the transform holds NO second full copy of the source -- the census plan copy (into
// `plan-stage`) is removed before the transform starts (index.js:1283 then the loop at :956). A `--final`
// pass and a first-run render read the LIVE source, which is under neither snapshot dir, so the engine
// STAGES a full copy there. The staging peak and the transform peak are therefore a MAX, never a sum; and
// the transient one database adds beside its target is `staged + credited` (`estimateRunBytes`, from the
// `readsInPlace` predicate): the staged copy (0 when the source is read in place) plus the bytes the
// existing target database already holds.
//
// CLONE-AWARE. On APFS (macOS) a byte-for-byte carry is a copy-on-write clonefile
// (`copyFileHashed`), which costs ~0 target bytes -- the difference between the run refusing on disk
// space and the run proceeding. `planRunDiskSpace` probes ONCE whether the target's filesystem can
// clone from the source's (same `dev`, plus a real clone of a tiny temp file it removes), and, when it
// can, counts the byte-for-byte entries at 0 (`cloneableBytes`). Transformed entries, and any `copy`
// entry that is a SQLite database (SNAPSHOTTED by VACUUM INTO, not cloned), keep their full size.
//
// `byClass` carries per-action-kind counts and bytes (`db` for the engine's databases) so the operator
// sees WHERE the estimate comes from; the refusal line names the top three classes and the credited
// bytes. Everything is a count or a byte total -- never a path and never a cell value.
//
// The two sides are added when they share a filesystem (they always do unless a caller named its own
// `--staging-root`), and checked separately when they do not. A DRY RUN writes nothing under the
// target, so only the STAGING side is checked for it -- the same peak, the same margin, the same line
// (and no clone probe: a dry run writes nothing, and the probe writes a temp file).
function planRunDiskSpace({ filePlan = null, dbEntries = [], stagingRoot = null, target = {}, dryRun = false, fsImpl = fs, statfs = null, diskFloorBytes = null, readsInPlace = null, warn = () => {} } = {}) {
  const targetDir = nearestExistingDir(target.dataDir || target.root, fsImpl);
  const clone = dryRun
    ? { probed: false, supported: false }
    : probeCloneSupport({ sourceRoot: filePlan && filePlan.srcRoot, targetDir, fsImpl });
  const targetRoot = target.root ? path.resolve(String(target.root)) : null;
  const estimate = estimateRunBytes({ filePlan, dbEntries, fsImpl, clone, targetRoot, readsInPlace });
  // The floor is the caller's own number when it named one (`diskFloorBytes`, from `--disk-floor-gb` or
  // the `--sync` verb's live-box floor). A caller that named none keeps the long-standing
  // `DISK_MARGIN_BYTES` headroom, so a plain apply, a dry run and every existing caller read EXACTLY as
  // they did before (a fresh switch gives today's numbers). The live-box default
  // `max(50 GiB, 5% of the target filesystem's total size)` is resolved where the box is actually known
  // (`resolveDiskFloor`, called by the `--sync` verb, `lib/migrate/sync/run.js`) and handed down here.
  const floor = Number.isFinite(diskFloorBytes) && diskFloorBytes >= 0 ? Math.round(diskFloorBytes) : DISK_MARGIN_BYTES;
  const checks = [];
  const unmeasured = [];

  const sharedFilesystem = sameFilesystem(stagingRoot, targetDir, fsImpl);
  if (dryRun) {
    if (stagingRoot) {
      checks.push(measure({ name: 'staging', dir: stagingRoot, need: estimate.stagingPeak + floor, fsImpl, statfs, unmeasured, warn }));
    }
  } else {
    if (targetDir) {
      checks.push(measure({
        name: 'target',
        dir: targetDir,
        need: estimate.targetBytes + (sharedFilesystem ? estimate.stagingPeak : 0) + floor,
        fsImpl,
        statfs,
        unmeasured,
        warn,
      }));
    }
    if (stagingRoot && !sharedFilesystem) {
      checks.push(measure({ name: 'staging', dir: stagingRoot, need: estimate.stagingPeak + floor, fsImpl, statfs, unmeasured, warn }));
    }
  }

  const failed = checks.filter((check) => check.available !== null && check.available < check.need);
  const report = {
    ok: failed.length === 0,
    need: (dryRun ? 0 : estimate.targetBytes) + estimate.stagingPeak + floor,
    targetBytes: estimate.targetBytes,
    stagingPeak: estimate.stagingPeak,
    // `margin` stays the report's name for the effective headroom (existing readers); it now carries the
    // live-box floor. `floor` is the same number under its own name.
    margin: floor,
    floor,
    creditBytes: estimate.creditBytes,
    creditEntries: estimate.creditEntries,
    byClass: estimate.byClass,
    overlapBytes: estimate.overlapBytes,
    overlapEntries: estimate.overlapEntries,
    cloneableBytes: estimate.cloneableBytes,
    clone,
    measured: unmeasured.length === 0,
    checks: checks.map((check) => ({ name: check.name, path: check.dir, need: check.need, available: check.available })),
  };
  const refusal = failed.length
    ? `not enough disk space: ${failed[0].dir} has ${failed[0].available} byte(s) free, the run needs ${failed[0].need}`
      + ` (target=${estimate.targetBytes} staging-peak=${estimate.stagingPeak} margin=${floor} floor=${floor}`
      + ` credit=${estimate.creditBytes}B/${estimate.creditEntries} file(s); top: ${topClasses(estimate.byClass, 3)}); nothing was written${dryRun ? '' : ' under the target'}`
    : null;
  return { ok: report.ok, report, refusal, estimate };
}

// The top `limit` action classes by BYTES, as `kind=bytes` joined by `, ` (descending). Empty classes
// read as `none`. Counts and byte totals only: the refusal line names no path and no cell value.
function topClasses(byClass, limit) {
  const rows = Object.entries(byClass || {}).sort((a, b) => b[1].bytes - a[1].bytes || String(a[0]).localeCompare(String(b[0])));
  return rows.slice(0, limit).map(([kind, counts]) => `${kind}=${counts.bytes}`).join(', ') || 'none';
}

// Whether the TARGET's filesystem can copy-on-write clone a source file, proved by DOING it: create a
// tiny temp file in the target's nearest existing directory, clone it with COPYFILE_FICLONE_FORCE, and
// remove both whatever happens. A `dev` mismatch is answered without the probe (a clone is
// same-filesystem only). Writes nothing but its own two transient files, removed in the `finally` --
// also when the clone throws, so a refused run leaves the directory exactly as it found it.
function probeCloneSupport({ sourceRoot, targetDir, fsImpl = fs } = {}) {
  const flag = cloneForceFlag(fsImpl);
  if (!targetDir || flag === null) return { probed: false, supported: false };
  try {
    if (!sourceRoot) return { probed: false, supported: false };
    if (fsImpl.statSync(path.resolve(sourceRoot)).dev !== fsImpl.statSync(targetDir).dev) return { probed: true, supported: false };
  } catch {
    // REPORT: an unreadable source root cannot be proven to share the target's filesystem, so no clone
    // credit is claimed (the estimate keeps today's full sizes -- the safe reading).
    return { probed: false, supported: false };
  }
  const unique = `${CLONE_PROBE_PREFIX}${process.pid}-${process.hrtime.bigint().toString(36)}`;
  const src = path.join(targetDir, `${unique}-src`);
  const dst = path.join(targetDir, `${unique}-dst`);
  try {
    fsImpl.writeFileSync(src, 'memda clone probe\n');
    fsImpl.copyFileSync(src, dst, flag);
    return { probed: true, supported: true };
  } catch {
    return { probed: true, supported: false }; // REPORT: the target filesystem cannot clone
  } finally {
    for (const file of [dst, src]) {
      try {
        fsImpl.unlinkSync(file);
      } catch {
        // expected: a probe file the failed clone never created, or one already gone
      }
    }
  }
}

// index.js's ONE call once the plan is complete: pin the run's own scratch root for SQLite's spills (a
// caller-named one -- the rehearsal's scratch dir), then run the disk-space pre-check, which refuses
// BEFORE the first write under the target. On a dry run it runs too, over the staging filesystem alone
// (nothing is ever written under the target). Returns the refusal line, or null when the run may carry
// on. It lives here, next to the numbers it uses, so the dispatcher stays wiring (index.js is at its
// own file- and function-size caps).
function beginRunStaging({ filePlan = null, dbEntries = [], staging = null, target = {}, options = {}, fsImpl = fs, log = () => {}, result = null } = {}) {
  if (staging && typeof staging.pinOwnRoot === 'function') staging.pinOwnRoot();
  const check = planRunDiskSpace({
    filePlan,
    dbEntries,
    stagingRoot: staging && typeof staging.runRoot === 'function' ? staging.runRoot() : null,
    target,
    dryRun: Boolean(result && result.dryRun === true),
    fsImpl,
    statfs: options.statfs,
    diskFloorBytes: resolveFloorOption(options),
    // The staged-vs-in-place input (`options.readsInPlace`, the `--sync` verb's own predicate): the
    // pipeline's pre-check counts a database's transient as `staged + credited` when it is handed one,
    // and keeps today's `bytes` when it is not (a plain apply, a dry run, a unit test). Built by
    // `readsInPlacePredicate` from the stage's own snapshot dirs, so it agrees with the engine's
    // `privateSnapshot` decision.
    readsInPlace: typeof options.readsInPlace === 'function' ? options.readsInPlace : null,
    warn: (message) => log(`  warning: ${message}`),
  });
  if (result) result.disk = check.report;
  return check.ok ? null : check.refusal;
}

// The floor a caller named, in bytes, from either spelling: `diskFloorBytes` (bytes) or `diskFloorGb`
// (GiB, the `--disk-floor-gb` flag's own unit, like `--min-free-gb`). Null means "use the default".
function resolveFloorOption(options = {}) {
  if (Number.isFinite(options.diskFloorBytes) && options.diskFloorBytes >= 0) return Math.round(options.diskFloorBytes);
  if (Number.isFinite(options.diskFloorGb) && options.diskFloorGb >= 0) return Math.round(options.diskFloorGb * GIB);
  return null;
}

// The staged-vs-in-place rule the engine itself uses (`privateSnapshot`, `sync/run.js`
// `makeDbMigrator`): a database whose source is a private snapshot THIS run made under the sync stage
// -- under `base/` (a previous pass) or `base.next/` (this pass) -- is read IN PLACE, so the engine
// stages no second copy. The LIVE source is under neither directory, so a `--final` pass and a
// first-run full render STAGE a copy. `sync/run.js` builds BOTH its migrator's read-in-place test and
// the disk estimate's `readsInPlace` predicate from this ONE helper, so the two decisions cannot drift.
// A source outside every root is STAGED (the conservative reading: count the copy). The stage's own
// `baseDir` is the one input; `base.next` is its sibling.
function readsInPlacePredicate(baseDir) {
  const roots = [baseDir, path.join(path.dirname(String(baseDir)), 'base.next')]
    .map((root) => path.resolve(String(root)));
  return (srcPath) => {
    if (typeof srcPath !== 'string' || !srcPath) return false;
    const p = path.resolve(srcPath);
    return roots.some((root) => {
      const rel = path.relative(root, p);
      return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    });
  };
}

// The bytes this run writes to the target, and the peak the staged copies add beside them. Every byte
// is counted ONCE: the engine's databases (and their sidecars) are marked claimed before the carried
// entries are walked, and the walk skips any file a directory entry's own plan excluded
// (`filePlan.excludes`) or that another entry already counted. `clone` (from probeCloneSupport) decides
// whether byte-for-byte carries may be counted at 0.
//
// HONEST PEAK. `targetRoot` is the run's own target root (`ctx.target.root`): when it
// is given alongside `filePlan.dstRoot`, a planned file's destination is the plan's `dst` re-rooted onto
// it, and the file is credited at the bytes ALREADY at that path -- the run writes only
// `max(0, planned - existing)`. A caller that passes neither (a unit test, a fresh switch) credits
// nothing and reads exactly as today. The DB side credits the same way and keeps the transient as a
// MAX, not a sum (one database is migrated at a time; see the module header).
//
// The DB transient (the under-count this predicate closes): a database the engine STAGES occupies its
// own private copy beside the target, and the `<dst>.partial` it VACUUM INTOs duplicates the target
// database already there until the rename -- so the transient is `staged + credited`, not just the copy.
// A database the engine reads IN PLACE (its source is the run's own `base/`/`base.next/` snapshot,
// `privateSnapshot`) stages nothing, so its transient is the credited target bytes alone. `readsInPlace`
// is the predicate that makes that distinction (built by `readsInPlacePredicate`); a caller that hands
// over NONE is not the sync pipeline and keeps today's `bytes` (so a fresh switch, a plain apply and
// every existing unit test read exactly as they did before).
function estimateRunBytes({ filePlan = null, dbEntries = [], fsImpl = fs, clone = null, targetRoot = null, readsInPlace = null } = {}) {
  const counted = new Set();
  const byClass = new Map();
  const addClass = (kind, bytes, creditBytes = 0, creditEntries = 0) => {
    const counts = byClass.get(kind) || { entries: 0, bytes: 0, creditBytes: 0, creditEntries: 0 };
    counts.entries += 1;
    counts.bytes += bytes;
    counts.creditBytes += creditBytes;
    counts.creditEntries += creditEntries;
    byClass.set(kind, counts);
  };
  const cloneable = Boolean(clone && clone.supported);
  // The staged-vs-in-place predicate, or null when the caller handed over none (today's numbers). A
  // source the predicate reports as read in place stages no copy; every other source is staged.
  const inPlace = typeof readsInPlace === 'function' ? readsInPlace : null;
  // The path the run WRITES for a planned destination: the plan's `dst` is relative to the source's home
  // pair (`filePlan.dstRoot`), so it is re-rooted onto the run's own target root. Null (no credit) when
  // either is unknown, or when the destination is outside the target root.
  const existingPathFor = makeExistingPath({ filePlan, targetRoot });

  let dbBytes = 0;       // persistent growth: sum(max(0, planned - existing target db))
  let dbCredit = 0;      // the existing target bytes that growth credited
  let dbCreditEntries = 0;
  let stagingPeak = 0;   // the largest single DB transient (one DB at a time)
  let dbs = 0;
  for (const { entry } of dbEntries) {
    if (!entry || !entry.src) continue;
    const bytes = stagedCopyBytes(entry.src, fsImpl);
    // Claim the database AND its sidecars, so a carried directory tree that also holds them does not
    // count them a second time. `excludeMigratedDatabase` makes the same set at plan time.
    const abs = path.resolve(entry.src);
    counted.add(abs);
    for (const suffix of DB_SIDECAR_SUFFIXES) counted.add(`${abs}${suffix}`);
    const credited = Math.min(bytes, existingBytesAt(existingPathFor(entry.dst), fsImpl));
    dbBytes += bytes - credited;
    dbCredit += credited;
    if (credited > 0) dbCreditEntries += 1;
    // The transient beside the target: the engine's own staged copy (0 when the run reads its own
    // snapshot in place) PLUS the target database the `<dst>.partial` duplicates until the rename. With
    // no predicate the caller keeps today's `bytes` (the staged copy alone).
    const transient = inPlace ? (inPlace(entry.src) ? 0 : bytes) + credited : bytes;
    stagingPeak = Math.max(stagingPeak, transient);
    dbs += 1;
    addClass('db', bytes - credited, credited, credited > 0 ? 1 : 0);
  }

  const excludes = (filePlan && filePlan.excludes) || null;
  let carriedBytes = 0;
  let carried = 0;
  let creditBytes = 0;
  let creditEntries = 0;
  let overlapBytes = 0;
  let overlapEntries = 0;
  let cloneableBytes = 0;
  for (const entry of (filePlan && filePlan.entries) || []) {
    let kind = null;
    try {
      kind = actionKind(entry.action);
    } catch {
      // REPORT: a plan this module was not built from (its actions were never validated). Counting the
      // entry is the safe reading: the check is a floor, so an unknown action must not read as "writes
      // nothing".
      kind = null;
    }
    // `db` is migrated by the engine (counted above), `skip`/`rebuild` write nothing from the source.
    if (kind === 'db' || kind === 'skip' || kind === 'rebuild') continue;
    const walked = walkPlanEntry(entry.src, {
      counted,
      excludes,
      kind,
      cloneable: cloneable && BYTE_FOR_BYTE_KINDS.has(kind),
      fsImpl,
      dst: existingPathFor(entry.dst),
      // The `overlays` entry is TRANSLATED -- its layer link is read through and its target's tree
      // is written as REAL files, so those bytes are counted here. Size only: the walk never writes.
      follow: kind === 'translate-overlay',
    });
    carriedBytes += walked.bytes;
    creditBytes += walked.creditBytes;
    creditEntries += walked.creditEntries;
    carried += 1;
    addClass(kind === null ? 'unknown' : kind, walked.bytes, walked.creditBytes, walked.creditEntries);
    overlapBytes += walked.overlapBytes;
    overlapEntries += walked.overlapEntries;
    cloneableBytes += walked.cloneableBytes;
  }
  return {
    targetBytes: dbBytes + carriedBytes,
    stagingPeak,
    dbs,
    carried,
    creditBytes: dbCredit + creditBytes,
    creditEntries: dbCreditEntries + creditEntries,
    byClass: Object.fromEntries(byClass),
    overlapBytes,
    overlapEntries,
    cloneableBytes,
  };
}

// The `dst -> existing target path` mapping for the honest-peak credit. `filePlan.dstRoot` is the real
// target home the plan wrote under; the run writes under `targetRoot` (the staged target on `--sync`),
// so a destination is re-rooted by its own relative path. Missing inputs (no plan dstRoot, no
// targetRoot, no entry dst) make every lookup null -- a caller that passes only `srcRoot` (a unit test)
// credits nothing.
function makeExistingPath({ filePlan = null, targetRoot = null } = {}) {
  const dstRoot = filePlan && typeof filePlan.dstRoot === 'string' ? filePlan.dstRoot : null;
  const root = typeof targetRoot === 'string' && targetRoot ? targetRoot : null;
  if (!dstRoot || !root) return () => null;
  return function existingPathFor(dst) {
    if (typeof dst !== 'string' || !dst) return null;
    const rel = path.relative(dstRoot, path.resolve(dst));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    return path.join(root, rel);
  };
}

// The bytes already at a target path, or 0 -- nothing there yet (a fresh switch), not a regular file, or
// an unreadable path (no credit is the conservative reading).
function existingBytesAt(targetPath, fsImpl = fs) {
  if (!targetPath) return 0;
  try {
    const stat = fsImpl.lstatSync(targetPath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0; // expected: the target path is not there yet
  }
}

// One plan entry's bytes, counted once. A directory entry is walked as the copy would walk it: a child
// the plan EXCLUDED (it is carried by its own entry), and a `-wal`/`-shm` whose base is a database the
// copy snapshots, contribute nothing here. A file another entry already counted (a database the engine
// migrates, or a second entry naming the same source) is counted as OVERLAP, never a second time. `dst`
// is the destination this node's bytes land at (null when unknown): a child's destination is the
// parent's plus its own name, exactly as `copyDir` descends.
function walkPlanEntry(p, ctx) {
  const { fsImpl } = ctx;
  let stat;
  try {
    // A `translate-overlay` entry is READ THROUGH (`ctx.follow`): its layer may be a link, and the
    // run writes the link's TARGET tree as real files, so those bytes are the run's. Every other kind
    // uses lstat -- a carried link is recreated as a link, never followed.
    stat = ctx.follow ? fsImpl.statSync(p) : fsImpl.lstatSync(p);
  } catch {
    return emptyWalk(); // expected: an entry that is not there (or a dangling link) has no bytes
  }
  if (stat.isFile()) return countFile(p, stat, ctx);
  if (!stat.isDirectory()) return emptyWalk(); // symlinks and special files are never carried
  let names;
  try {
    names = fsImpl.readdirSync(p);
  } catch {
    return emptyWalk(); // expected: an unreadable directory is refused elsewhere, with the path named
  }
  const acc = emptyWalk();
  for (const name of names) {
    const child = path.join(p, name);
    if (ctx.excludes && ctx.excludes.has(path.resolve(child))) continue; // the plan carries it by its own entry
    if (ctx.kind !== 'archive' && sidecarFoldedIntoSnapshot(child, name, fsImpl)) continue; // in the snapshot
    const part = walkPlanEntry(child, { ...ctx, dst: ctx.dst ? path.join(ctx.dst, name) : null });
    acc.bytes += part.bytes;
    acc.creditBytes += part.creditBytes;
    acc.creditEntries += part.creditEntries;
    acc.overlapBytes += part.overlapBytes;
    acc.overlapEntries += part.overlapEntries;
    acc.cloneableBytes += part.cloneableBytes;
  }
  return acc;
}

function emptyWalk() {
  return { bytes: 0, creditBytes: 0, creditEntries: 0, overlapBytes: 0, overlapEntries: 0, cloneableBytes: 0 };
}

// One regular file: its net new bytes at its destination, counted once, and -- when the target can clone
// -- whether it is carried BYTE FOR BYTE. `copyFileHashed` clones a `copy`/`archive` member, EXCEPT a
// `copy`-class file that is a SQLite database, which the file step SNAPSHOTS with VACUUM INTO
// (copyDir/copyEntry: only the archive class ever byte-copies a database); an `archive` member is always
// byte-for-byte. A file already at its destination is credited (the run writes only the excess).
function countFile(p, stat, ctx) {
  const abs = path.resolve(p);
  if (ctx.counted.has(abs)) return { ...emptyWalk(), overlapBytes: stat.size, overlapEntries: 1 };
  ctx.counted.add(abs);
  if (ctx.cloneable && !(SNAPSHOT_IF_DB_KINDS.has(ctx.kind) && hasSqliteMagic(p, ctx.fsImpl))) {
    // A clonefile costs ~0 target bytes: reported as cloneable, not as bytes the run writes.
    return { ...emptyWalk(), cloneableBytes: stat.size };
  }
  const credited = Math.min(stat.size, existingBytesAt(ctx.dst, ctx.fsImpl));
  return { bytes: stat.size - credited, creditBytes: credited, creditEntries: credited > 0 ? 1 : 0, overlapBytes: 0, overlapEntries: 0, cloneableBytes: 0 };
}

// The `-wal`/`-shm` of a database the (non-archive) copy SNAPSHOTS: `copyDir` folds it into the
// snapshot rather than carrying it separately, so the estimate must not count it either. The base is
// typed by LSTAT first (a link is never opened through), exactly as `copyDir` types it.
function sidecarFoldedIntoSnapshot(child, name, fsImpl) {
  if (!(name.endsWith('-wal') || name.endsWith('-shm'))) return false;
  const base = child.slice(0, -4);
  let baseStat;
  try {
    baseStat = fsImpl.lstatSync(base);
  } catch {
    return false; // expected: a `-wal`/`-shm` whose base is gone is an ordinary leftover file
  }
  if (!baseStat.isFile()) return false;
  return hasSqliteMagic(base, fsImpl);
}

// The bytes ONE staged copy of a source database occupies: the db file plus its `-wal` (the `-shm` is
// never staged -- SQLite rebuilds it from the log).
function stagedCopyBytes(srcPath, fsImpl = fs) {
  return fileBytes(srcPath, fsImpl) + fileBytes(`${srcPath}-wal`, fsImpl);
}

function fileBytes(file, fsImpl = fs) {
  try {
    const stat = fsImpl.lstatSync(file);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0; // expected: a sidecar that is not there (the ordinary case), or a file already gone
  }
}

// Every regular file at or under `p`, by its own APPARENT size (`stat.size`, never `st.blocks * 512`).
// That is the right number for a real copy: the copy writes `size` bytes, so a SPARSE source (a hole
// far larger than the blocks it occupies) becomes a DENSE target of that size. This walk is the
// stale-staging sweep's own accounting; the estimate above uses walkPlanEntry's deduping walk.
// Symlinks and special files are never carried (files.js `markReached`), so they contribute nothing.
function treeBytes(p, fsImpl = fs) {
  let stat;
  try {
    stat = fsImpl.lstatSync(p);
  } catch {
    return 0; // expected: an entry that is not there has no bytes
  }
  if (stat.isFile()) return stat.size;
  if (!stat.isDirectory()) return 0;
  let names;
  try {
    names = fsImpl.readdirSync(p);
  } catch {
    return 0; // expected: an unreadable directory is refused elsewhere, with the path named
  }
  let bytes = 0;
  for (const name of names) bytes += treeBytes(path.join(p, name), fsImpl);
  return bytes;
}

// The deepest directory that exists at or above `dir`: `fs.statfsSync` needs a real path, and the
// target data dir does not exist yet when the pre-check runs.
function nearestExistingDir(dir, fsImpl = fs) {
  if (!dir) return null;
  let current = path.resolve(String(dir));
  for (;;) {
    try {
      if (fsImpl.statSync(current).isDirectory()) return current;
    } catch {
      // expected: not created yet -- walk up
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

// Two paths are on one filesystem when they resolve to the same device. A staging root that is not
// there (or an unreadable path) is reported as "shared", i.e. one check, the conservative reading:
// the target's own check then carries the staging peak too.
function sameFilesystem(a, b, fsImpl = fs) {
  if (!a || !b) return true;
  try {
    return fsImpl.statSync(a).dev === fsImpl.statSync(b).dev;
  } catch {
    return true; // REPORT: an unreadable path cannot be compared; one check is the safe reading
  }
}

function measure({ name, dir, need, fsImpl, statfs, unmeasured, warn }) {
  const read = availableBytes({ dir, fsImpl, statfs });
  if (!read.ok) {
    unmeasured.push(name);
    warn(`disk: cannot read the free space of ${dir} (${read.error}); the run continues without the space pre-check`);
    return { name, dir, need, available: null };
  }
  return { name, dir, need, available: read.available };
}

// `bavail * bsize`: the bytes a NON-ROOT process may still write (not `bfree`, which counts the
// reserved blocks), and `blocks * bsize`: the filesystem's total size (for the 5% floor). The `statfs`
// seam is the test's (a fixture cannot be filled to the brim).
function spaceBytes({ dir, fsImpl = fs, statfs = null }) {
  const call = typeof statfs === 'function' ? statfs : (typeof fsImpl.statfsSync === 'function' ? (p) => fsImpl.statfsSync(p) : null);
  if (!call) return { ok: false, error: 'no statfs on this platform' };
  try {
    const stat = call(dir);
    const bsize = Number(stat.bsize);
    const bavail = Number(stat.bavail);
    const blocks = Number(stat.blocks);
    return {
      ok: true,
      available: Number.isFinite(bavail) && Number.isFinite(bsize) ? bavail * bsize : null,
      total: Number.isFinite(blocks) && Number.isFinite(bsize) ? blocks * bsize : null,
    };
  } catch (error) {
    return { ok: false, error: (error && error.message) || String(error) }; // HANDLE: reported as a warning, never a refusal (see planRunDiskSpace)
  }
}

function availableBytes({ dir, fsImpl = fs, statfs = null }) {
  return spaceBytes({ dir, fsImpl, statfs });
}

// The live-box floor: an explicit byte count wins; otherwise `max(50 GiB, 5% of `dir`'s total size)`.
// A filesystem whose total cannot be read (no `blocks`, or no statfs at all) keeps the 50 GiB minimum,
// which is only a report figure -- the same read failure already makes the check "unmeasured".
function resolveDiskFloor({ explicit = null, dir = null, fsImpl = fs, statfs = null } = {}) {
  if (Number.isFinite(explicit) && explicit >= 0) return Math.round(explicit);
  const total = dir ? spaceBytes({ dir, fsImpl, statfs }).total : null;
  return Math.max(DISK_FLOOR_MIN_BYTES, Math.round(DISK_FLOOR_FRACTION * (Number.isFinite(total) ? total : 0)));
}

// The summary lines (counts only, never a value): the disk pre-check's own numbers, and the one line a
// dry run prints about where its staged copies went.
function formatRunDisk(result) {
  const disk = result && result.disk;
  if (!disk || !Array.isArray(disk.checks)) return [];
  const lines = disk.checks.map((check) => (check.name === 'target'
    ? `  disk: need=${check.need} (target=${disk.targetBytes} staging-peak=${disk.stagingPeak}) available=${check.available === null ? 'unknown' : check.available}`
    : `  disk (${check.name}): need=${check.need} available=${check.available === null ? 'unknown' : check.available}`));
  // The estimate's own breakdown, so a run that refused (or passed) tells the operator WHERE the bytes
  // are: counts and byte totals only, by action class, plus the clone/overlap figures.
  if (disk.byClass) {
    lines.push(`  disk (by class): ${topClasses(disk.byClass, 3)}; overlap=${disk.overlapBytes || 0}B/${disk.overlapEntries || 0} file(s)`
      + `; cloneable=${disk.cloneableBytes || 0}B clone=${disk.clone && disk.clone.supported ? 'supported' : 'no'}`);
  }
  return lines;
}

function formatRunStaging(result) {
  const staging = result && result.staging;
  if (!staging || staging.dryRun !== true) return [];
  // The dry run reports WHERE its private copies were read from (mode 0700, removed with the run), or
  // says nothing was staged at all -- never a file name, and never a byte under `--home`.
  const where = staging.dir
    ? `private copies under ${staging.dir} (mode 0700, removed with the run)`
    : 'nothing was staged';
  return [`  staging: dry run -- ${where}; nothing is written under --home`];
}

module.exports = {
  createRunStaging,
  installSignalCleanup,
  beginRunStaging,
  planRunDiskSpace,
  estimateRunBytes,
  readsInPlacePredicate,
  resolveDiskFloor,
  resolveFloorOption,
  formatRunDisk,
  formatRunStaging,
  stagingDirOption,
  checkStagingDir,
  checkStagingOption,
  sweepStaging,
  sweepStaleStaging,
  writeOwnerMarker,
  readOwnerMarker,
  trustedOwnerMarker,
  componentBindsToOwner,
  pathBindsToOwner,
  pidRunning,
  pidFromStageName,
  removeOwnTree,
  OWNER_MARKER,
  STAGE_CHILD_NAMES,
  STAGE_DIR_PREFIX,
  DISK_MARGIN_BYTES,
  SIGNALS,
};
