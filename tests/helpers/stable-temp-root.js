'use strict';

// REUSED fixture-root names instead of one fresh mkdtemp name per run.
//
// The fseventsd attribution showed a gate run minting a steady stream of new unique paths,
// dominated by gate meta-test fixtures that each minted a brand-new `<prefix>-<random>` root.
// fseventsd's event table grows with new NAME lookups, so the names -- not the bytes -- are the
// controllable input (fixture contents are unchanged). This module hands out
//
// <tmpdir>/ctm-stable/<family>/<slot> slot = lowest free integer in [0, maxSlots)
//
// claimed by an ATOMIC mkdir of `<slot>.lock` (EEXIST == taken), so two test files or two
// processes never share a root. A lock whose owner.json pid is dead, or whose owner.json is
// missing/unparseable while the lock itself is older than 60 s, is reclaimed in place once. A
// saturated family THROWS: it is a fixture leak the caller must see (the crashed-owner
// case through the dead-pid reclaim), never a silent fresh name per run.
//
// The two FROZEN callers (tests-integration/test-gate-classes.test.js, test-gate-summary.test.js)
// use the inline one-liner form and keep their HEAD teardown -- fs.rmSync(root, {recursive:true,
// force:true}) -- instead of calling release(): lint/file-size-freeze.json may only lose entries or
// lower values (tools/check-isolated-commit.js FREEZE_LEDGER_RULE), so their diff must be exactly
// line-neutral, and a shared release helper plus a file-level after() hook would cost lines. The
// rmSync still removes the ROOT; the `<slot>.lock` stays held by this live process until it exits,
// so later fixtures in the same run take the NEXT slots (maxSlots bounds the fixtures per file times
// the concurrent gates a host runs). The next run reclaims those dead-pid locks and reuses
// the very same slot numbers, so the names stay reused and bounded: the only assumption is the
// process boundary, never a per-test teardown.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const FAMILY_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
// A lock with no readable owner.json may belong to a process that is mid-write, so that evidence
// alone only reclaims an OLD lock; a dead pid is reclaimed immediately.
const STALE_LOCK_MS = 60 * 1000;

// Acquisitions this process has not released yet. releaseAllStableTempRoots() uses it as the
// file-level safety net, so a test that never runs its own teardown cannot leave a family dir
// non-empty behind the run.
const heldReleases = new Set();

// The same acquisitions, keyed by their RESOLVED root path (fs.realpathSync at acquire time).
// releaseStableTempRoot() is the path form, and callers hold either spelling -- os.tmpdir() yields
// /var/... while fs.realpathSync yields /private/var/... on macOS -- so the path form must resolve
// before it looks up. A path this process does not hold is NEVER removed: the slot may already
// belong to another process (a second gate running the same file in another worktree is the normal
// case on this host), and rmSync'ing its live fixture would corrupt that run.
const heldByResolvedRoot = new Map();

// The lookup key for a root path, tolerating a root that is already gone (a second release).
function resolvedRootKey(root) {
  try {
    return fs.realpathSync(root);
  } catch {
    return resolveRootKeyWithoutRealpath(root); // HANDLE: already deleted, so there is no realpath
  }
}

// A root that is already gone has no realpath to read. Rebuild the key the way realpathSync would
// have spelled it -- the resolved parent directory plus the basename -- because the caller may hold
// either spelling (/var/... from os.tmpdir(), /private/var/... from fs.realpathSync) and the lock
// must still be recognised as ours. If even the parent is gone, the plain absolute path is the best
// key left; it simply misses the map, which is the safe answer (never rm what we do not hold).
function resolveRootKeyWithoutRealpath(root) {
  const absolute = path.resolve(root);
  try {
    return path.join(fs.realpathSync(path.dirname(absolute)), path.basename(absolute));
  } catch {
    return absolute; // HANDLE: the parent is gone too; a miss is safe, an rm would not be
  }
}

// Removes the root and its lock ONLY while this process still owns the lock. owner.json is the
// proof of ownership: the moment a teardown releases a slot, another process can claim it, and
// deleting that process's live fixture (or its lock, which would let a THIRD process double-claim
// the slot) is corruption this module must never cause. A lock with no readable owner.json is our
// own just-created lock -- writeOwner() is best-effort -- so it is removed.
function removeOwnedRootAndLock(root, lockDir) {
  let ownerPid = null;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    ownerPid = Number.isInteger(owner && owner.pid) ? owner.pid : null;
  } catch {
    ownerPid = null; // HANDLE: no readable owner.json proves nothing; it is not someone else's claim
  }
  if (ownerPid !== null && ownerPid !== process.pid) return; // another process owns this slot now
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(lockDir, { recursive: true, force: true });
}

function assertFamily(family) {
  if (typeof family !== 'string' || !FAMILY_PATTERN.test(family)) {
    throw new Error(`stable temp root: invalid family ${JSON.stringify(family)} (want /^[a-z0-9][a-z0-9-]*$/)`);
  }
}

// Claims the slot by creating its lock directory. mkdir is the atomic primitive: exactly one of
// any number of racing processes can win it, so an EEXIST is a real "somebody holds this".
function createLockDir(lockDir) {
  try {
    fs.mkdirSync(lockDir);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error; // RETHROW: any other fs error is not "the slot is busy"
  }
}

// The mtime of a lock directory that MAY be reclaimed, or null when the lock is still held -- or
// has already vanished. A lock we cannot stat is deliberately NOT reclaimable: the reclaim below
// removes a path, and rmSync(force) cannot tell "the lock is gone" from "its owner released it and
// another process claimed it in the window since" -- deleting that live lock would let two
// processes hold the same slot (observed as the 8-process meta-test's "slot N was shared").
function reclaimableLockMtime(lockDir) {
  let mtimeMs;
  try {
    mtimeMs = fs.statSync(lockDir).mtimeMs;
  } catch {
    return null; // REPORT-by-return: already gone, so there is nothing here to reclaim
  }
  let pid = null;
  try {
    const owner = JSON.parse(fs.readFileSync(path.join(lockDir, 'owner.json'), 'utf8'));
    pid = Number.isInteger(owner && owner.pid) && owner.pid > 0 ? owner.pid : null;
  } catch {
    pid = null; // HANDLE: a missing/unparseable owner.json proves nothing on its own (see below)
  }
  if (pid === null) return Date.now() - mtimeMs > STALE_LOCK_MS ? mtimeMs : null;
  try {
    process.kill(pid, 0);
    return null;
  } catch (error) {
 // ESRCH == no such process (the crash case). EPERM and friends mean "alive, not ours".
    return error.code === 'ESRCH' ? mtimeMs : null;
  }
}

// Removes ONLY the exact lock directory the caller judged. The re-stat is the identity check: a
// lock that vanished and was re-created by another process has a NEW mtime, so this refuses to
// delete it. Without that check the rmSync would delete a live lock and hand its slot to a second
// process at the same time.
function reclaimLock(lockDir, judgedMtimeMs) {
  try {
    if (fs.statSync(lockDir).mtimeMs !== judgedMtimeMs) return false;
    fs.rmSync(lockDir, { recursive: true, force: true });
    return true;
  } catch {
    return false; // REPORT-by-return: losing a reclaim race is normal; the caller tries the next slot
  }
}

function claimSlot(base, maxSlots) {
  for (let slot = 0; slot < maxSlots; slot += 1) {
    const lockDir = path.join(base, `${slot}.lock`);
    if (!createLockDir(lockDir)) {
      const judgedMtimeMs = reclaimableLockMtime(lockDir);
      if (judgedMtimeMs !== null && !reclaimLock(lockDir, judgedMtimeMs)) continue;
      if (!createLockDir(lockDir)) continue; // lost the reclaim race to another process
    }
    writeOwner(lockDir);
    return slot;
  }
  return -1;
}

// Writes the lock's owner.json (pid + acquisition time). A write that fails leaves a lock with no
// readable owner, which this module reclaims after STALE_LOCK_MS -- never a reason to fail an
// acquisition we already own.
function writeOwner(lockDir) {
  try {
    fs.writeFileSync(path.join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }));
    return true;
  } catch {
    return false; // REPORT-by-return, as above
  }
}

// Release by PATH (not by closure) so a caller that does not own the acquisition -- a shared
// fixture factory, or a teardown whose scope only has the path -- can still hand the slot back.
// Delegates to the acquisition's own closure so the bookkeeping is dropped with it: a path release
// that left the closure in heldReleases would let the file-level releaseAllStableTempRoots() run it
// again at the end of the file, deleting whatever process had claimed the slot in the meantime.
// Idempotent, and a no-op for a path this process does not hold.
function releaseStableTempRoot(root) {
  if (typeof root !== 'string' || !root) return;
  const release = heldByResolvedRoot.get(resolvedRootKey(root));
  if (release) release();
}

// The file-level safety net: release every acquisition this process has not released yet.
function releaseAllStableTempRoots() {
  for (const release of [...heldReleases]) release();
}

/**
 * @param {string} family fixture family name, /^[a-z0-9][a-z0-9-]*$/
 * @param {{maxSlots?: number, tmpdir?: string}} [options]
 * @returns {{root: string, slot: number, release: () => void}}
 */
function acquireStableTempRoot(family, { maxSlots = 64, tmpdir = os.tmpdir() } = {}) {
  assertFamily(family);
  const base = path.join(tmpdir, 'ctm-stable', family);
  fs.mkdirSync(base, { recursive: true });

  const slot = claimSlot(base, maxSlots);
  if (slot < 0) throw new Error(`stable temp root: all ${maxSlots} slots busy for ${family}`);

  const root = path.join(base, String(slot));
  const lockDir = path.join(base, `${slot}.lock`);
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root);
  const resolvedRoot = resolvedRootKey(root);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    heldReleases.delete(release);
    heldByResolvedRoot.delete(resolvedRoot);
    removeOwnedRootAndLock(root, lockDir);
  };
  heldReleases.add(release);
  heldByResolvedRoot.set(resolvedRoot, release);
  return { root, slot, release };
}

module.exports = { acquireStableTempRoot, releaseStableTempRoot, releaseAllStableTempRoots };
