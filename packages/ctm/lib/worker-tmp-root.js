'use strict';

// ONE private TMPDIR per delegated worker.
//
// The failure this guards against: a delegated CTM worker can inherit the SERVER's host TMPDIR and run
// a recursive delete of `$TMPDIR`, wiping files the machine (and unrelated sessions) are using. The
// cure is not a guard in the worker's own shell script: it is that the worker's TMPDIR no longer
// NAMES anything shared. Every worker gets `<parent>/W<12 hex of its session id>`, a directory it
// owns alone, so a recursive delete of `$TMPDIR` reaches only itself.
//
// The second failure this module answers: `<parent>` must not be shared across CTM processes on the
// box (a `tools/dev.sh` instance and the CTM servers the render/e2e suites boot with their own
// scratch data dir all run here). Each process sweeps the parent at boot
// (`sweepWorkerTmpRootsAfterBoot`), and a process that owns no workers sweeps everything: a
// lifecycle server would delete a live worker's root out from under it mid-run, so its next
// `fs.mkdtempSync` fails with ENOENT. The parent is therefore per INSTANCE: `/tmp/ctmworkers<uid>/I<first 8 hex of
// sha256(getDataDir)>`, and the data dir is exactly what tells one CTM process from another on
// the same box (a dev instance or a test server resolves to a different one). Roots made before
// this fix sit flat in `/tmp/ctmworkers<uid>/W*`: they are tiny, and nothing sweeps that level any
// more, so they are left where they are -- there is deliberately no legacy sweep.
//
// The path stays short -- 42 characters for the example above, and never past 44 for any uid -- so a
// worker's own Unix socket, which is bounded by `sun_path` (104 bytes on macOS, 108 on Linux), still
// has room to live under TMPDIR.
//
// owner of that directory is this module. It is deliberately pure about the process it runs in
//   * nothing here MUTATES the CURRENT process's environment -- `workerTmpEnv` RETURNS an env object
//     for the caller (launch wiring, a later change) to hand to the child. The one value it READS is the
//     canonical data dir (`getDataDir()`), and only to name the instance: `dataDir` is an injectable
//     option on every entry point, so a test never has to touch this process's environment;
//   * the kill switch is a value read off the passed `serverEnv` (`CTM_WORKER_PRIVATE_TMPDIR ===
//     '0'`), never off `process.env`, so the decision is the caller's to make and the module stays
//     testable without mutating this process;
//   * the parent directory is borrowed from the run-root owner in tools/lib-test-env.js
//     (`ensureRunTmpParent`) rather than re-derived, so the worker parent gets exactly the same
//     refusal contract as every run root: lstat (never stat, so a planted symlink is refused),
//     this uid only, mode exactly 0700. A refusal is FATAL -- there is no fallback to the host tmp
//     dir, because the host tmp dir IS the bug. Since the parent is now two directories deep, that
//     contract is applied to BOTH levels: the per-user dir and the per-instance dir under it.
//
// Deleting is the dangerous half, so it carries its own containment: a name that matches
// _TMP_NAME_RE, an lstat'd real directory (never a symlink, so a planted link is not
// followed into its target), and a realpath'd parent that equals the realpath of the parent we were
// asked to sweep. Nothing here ever falls back to another directory.
//
// delete itself no longer runs on the CTM main thread: once the containment passes, the
// root is renamed to a private same-parent trash name (one O(1) rename that frees the name for a
// resume) and the tree is removed by fs.promises.rm on the libuv threadpool, tracked so a test can
// await it. A failed rename leaves the root for the sweep to retry; there is no synchronous
// recursive fallback .

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getDataDir } = require('./data-dir');
const { renameReplaceSync } = require('@memda/shared/platform/fs-replace.js'); // the one atomic-replace rule

// The parent contract of tools/lib-test-env.js ensureRunTmpParent (lstat, this uid, exactly 0700,
// chmod only a directory WE created, realpath out), restated here because this module ships in
// the create-memda runtime payload and tools/lib-test-env.js does not.
const RUN_TMP_PARENT_UNSAFE = 'RUN_TMP_PARENT_UNSAFE';
const WORKER_TMP_PARENT_MODE = 0o700;

// One LEVEL of the parent chain: create it at exactly 0700 or adopt what is already there, and throw
// RUN_TMP_PARENT_UNSAFE on anything else. Unchanged from the single-level function this was split out
// of, so a caller that used to get one refusal now gets it level by level.
function ensureWorkerTmpDir(parent, fsImpl) {
  const refuse = (detail, stat) => {
    const found = stat ? `found mode 0${(stat.mode & 0o7777).toString(8).padStart(3, '0')}, uid ${stat.uid}` : 'no stat';
    const error = new Error(`worker tmp parent ${parent} is unsafe: ${detail} (${found})`);
    error.code = RUN_TMP_PARENT_UNSAFE;
    return error;
  };
  let created = false;
  try {
    fsImpl.mkdirSync(parent, { mode: WORKER_TMP_PARENT_MODE });
    created = true;
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw refuse(`mkdirSync failed (${(error && error.code) || error})`, null);
  }
  let stat;
  try { stat = fsImpl.lstatSync(parent); } catch (error) { throw refuse(`lstatSync failed (${(error && error.code) || error})`, null); }
  if (!stat.isDirectory()) throw refuse(stat.isSymbolicLink() ? 'it is a symlink, and one is never followed' : 'it is not a directory', stat);
  const uid = currentUid();
  if (uid !== null && stat.uid !== uid) throw refuse(`it is owned by another user (this process is uid ${uid})`, stat);
  if (created && (stat.mode & 0o7777) !== WORKER_TMP_PARENT_MODE) {
    try { fsImpl.chmodSync(parent, WORKER_TMP_PARENT_MODE); stat = fsImpl.lstatSync(parent); }
    catch (error) { throw refuse(`chmod to 0700 failed (${(error && error.code) || error})`, stat); }
  }
  if ((stat.mode & 0o7777) !== WORKER_TMP_PARENT_MODE) throw refuse('only mode 0700 is admitted, so no other user can read or create in it', stat);
  try { return fsImpl.realpathSync(parent); } catch (error) { throw refuse(`realpathSync failed (${(error && error.code) || error})`, stat); }
}

// The parent chain for a worker root: the per-instance dir `parent` (what workerTmpParent returns)
// and, above it, the per-user dir `/tmp/ctmworkers<uid>`.
//
// `parent` is always validated. The per-user dir is validated when `parent` really is one of this
// module's per-instance dirs (`I<8 hex>`): that is a name this module itself mints, so the check can
// never reach an unrelated directory -- a caller that hands ensureWorkerTmpRoot a root under some
// other parent (a test's mkdtemp sandbox, an older layout) keeps exactly the single-level behaviour
// it had before. In production the two are the same thing, because workerTmpParent always mints the
// `I<8 hex>` shape.
//
// Order matters: the per-user level is checked FIRST, so a symlink planted at `/tmp/ctmworkers<uid>`
// is refused before anything creates a directory through it.
function ensureWorkerTmpParent({ parent, fsImpl = fs } = {}) {
  if (WORKER_TMP_INSTANCE_NAME_RE.test(path.basename(parent))) ensureWorkerTmpDir(path.dirname(parent), fsImpl);
  return ensureWorkerTmpDir(parent, fsImpl);
}

// A worker's root is `W` + the first 12 hex of its session id. The shape is the contract the sweeper
// and the containment check both key on: a leftover directory that does NOT match is never touched.
const WORKER_TMP_NAME_RE = /^W[0-9a-f]{12}$/;

// the exact name removeContained gives a root it
// has renamed out of the way -- a leading dot (so a resume can never address it and it never matches
// _TMP_NAME_RE), the root name, this process's pid and a base36 millisecond stamp. The sweep
// reclaims a tree left at this shape by a crash between the rename and the delete .
const WORKER_TMP_TRASH_RE = /^\.trash-W[0-9a-f]{12}-\d+-[0-9a-z]+$/;

// This pins CLAUDE_CODE_TMPDIR to the runtime's own temp base on Linux, so Claude Code's
// per-uid state under `/tmp/claude-<uid>` stays where CTM's reader looks for it while TMPDIR
// itself points at the worker's private root. May flip this (it is read, never assigned).
const LINUX_PIN_CLAUDE_TMPDIR = true;

const WORKER_TMP_PARENT_PREFIX = 'ctmworkers';
// The per-instance level: `I` + the first 8 hex of sha256(dataDir). Its NAME is the module's own
// contract (the safety check above keys on it), and 8 hex = 32 bits is far more than the handful of
// CTM processes that share one box's uid will ever collide on.
const WORKER_TMP_INSTANCE_PREFIX = 'I';
const WORKER_TMP_INSTANCE_NAME_RE = /^I[0-9a-f]{8}$/;
const WORKER_TMP_INSTANCE_HEX = 8;
// The host temp base. Kept as a literal (never `os.tmpdir()`) so the parent a worker is pointed at
// does not move when the CALLER's TMPDIR is the very private dir this module is about to name.
const WORKER_TMP_BASE = '/tmp';
const WORKER_TMP_ROOT_MODE = 0o700;
const WORKER_TMP_UNSAFE = 'WORKER_TMP_UNSAFE';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function unsafe(detail) {
  const error = new Error(`${WORKER_TMP_UNSAFE}: ${detail}`);
  error.code = WORKER_TMP_UNSAFE;
  return error;
}

function errorReason(error) {
  return `error:${(error && error.code) || 'unknown'}`;
}

// The instance id: the first 8 hex of sha256(dataDir). `dataDir` is the canonical data dir
// (lib/data-dir.js), so two CTM processes on the same box separate iff they read different data --
// the primary, a dev instance and a test server all get their own per-instance parent.
function workerTmpInstanceId(dataDir) {
  return crypto.createHash('sha256').update(String(dataDir)).digest('hex').slice(0, WORKER_TMP_INSTANCE_HEX);
}

// The parent every worker root of THIS CTM instance lives in:
// `/tmp/ctmworkers<uid>/I<first 8 hex of sha256(getDataDir())>` (`nouser` when the platform has no
// getuid). `uid`, `dataDir` and `base` are all injectable so a test can name the shape without
// touching `/tmp/ctmworkers*`; production passes nothing and gets the real per-user, per-instance
// parent. Returned as spelled -- NOT realpathed, because `/tmp` is a symlink to `/private/tmp` on
// macOS and every caller that must compare paths compares REALPATHS itself (`ensureRunTmpParent`
// returns one; `removeContained` resolves both sides before comparing).
function workerTmpParent({ uid = process.getuid?.() ?? null, dataDir = getDataDir(), base = WORKER_TMP_BASE } = {}) {
  const userDir = `${base}/${WORKER_TMP_PARENT_PREFIX}${uid === null ? 'nouser' : uid}`;
  return `${userDir}/${WORKER_TMP_INSTANCE_PREFIX}${workerTmpInstanceId(dataDir)}`;
}

// The directory NAME for a session: `W` + the first 12 hex digits of the id with the dashes removed.
// The id is the worker's CTM session id, so the name is derivable from the session alone -- which is
// what lets a later sweeper decide liveness by asking the session store, with no side table.
function workerTmpRootName(ctmSessionId) {
  if (typeof ctmSessionId !== 'string' || !UUID_RE.test(ctmSessionId)) {
    throw new TypeError(`worker tmp root needs a UUID session id, got ${JSON.stringify(ctmSessionId)}`);
  }
  return `W${ctmSessionId.replace(/-/g, '').slice(0, 12).toLowerCase()}`;
}

// Pure string arithmetic -- no fs, no mkdir, no realpath. The realpath form only exists after
// ensureWorkerTmpRoot has run.
function workerTmpRootPath(ctmSessionId, { parent = workerTmpParent() } = {}) {
  return path.join(parent, workerTmpRootName(ctmSessionId));
}

// Claude Code derives its own temp base as the first non-empty of TMPDIR / TMP / TEMP with ONE
// trailing slash trimmed (a bare `/` is kept as `/`), else `/tmp`. Mirroring that rule is the whole
// point of the Linux pin: CTM keeps TMPDIR itself pointed at the worker's private root, and Claude
// Code's own state directory keeps landing where this rule puts it.
function claudeTempBase(serverEnv) {
  for (const key of ['TMPDIR', 'TMP', 'TEMP']) {
    const value = serverEnv[key];
    if (typeof value === 'string' && value !== '') {
      return value.length > 1 && value.endsWith('/') ? value.slice(0, -1) : value;
    }
  }
  return '/tmp';
}

// The environment for a delegated worker. Returned, never applied here (see the header).
//
// CTM_TEST_HOST_TMPDIR is always present: the pre-fix host temp dir, carried forward as DATA so a
// gate that must place something on the SHARED tmp dir (a lock another process reads, a fixture the
// host itself created) can still name it without TMPDIR pointing there. It is never a fallback.
function workerTmpEnv(ctmSessionId, { serverEnv = process.env, platform = process.platform, agent, parent } = {}) {
  const env = serverEnv || {};
  // Kill switch, default ON: `CTM_WORKER_PRIVATE_TMPDIR=0` returns an EMPTY overlay, so
  // the caller adds nothing and the child inherits whatever it would have inherited before this change.
  if (env.CTM_WORKER_PRIVATE_TMPDIR === '0') return {};
  const root = workerTmpRootPath(ctmSessionId, { parent });
  const overlay = {
    TMPDIR: root,
    TMP: root,
    TEMP: root,
    CTM_WORKER_TMPDIR: root,
    CTM_TEST_HOST_TMPDIR: env.CTM_TEST_HOST_TMPDIR || os.tmpdir(),
  };
  // Linux + Claude only: on macOS /tmp is shared with the host by construction, and no other
  // agent reads CLAUDE_CODE_TMPDIR at all, so the pin would be noise.
  if (agent === 'claude' && platform === 'linux' && LINUX_PIN_CLAUDE_TMPDIR) {
    overlay.CLAUDE_CODE_TMPDIR = claudeTempBase(env);
  }
  return overlay;
}

// Create (or adopt) THIS worker's root and return its realpath.
//
// Step 1 goes through the run-root owner, so the parent is created/validated to the same contract as
// every run root and throws RUN_TMP_PARENT_UNSAFE otherwise -- including when a symlink is planted
// at the parent, which is why the check precedes the mkdir below rather than following it.
function ensureWorkerTmpRoot(rootPath, { fsImpl = fs } = {}) {
  const parent = path.dirname(rootPath);
  ensureWorkerTmpParent({ parent, fsImpl });
  const name = path.basename(rootPath);
  if (!WORKER_TMP_NAME_RE.test(name)) {
    throw unsafe(`worker tmp root name ${JSON.stringify(name)} is not W<12 hex>`);
  }
  try {
    fsImpl.mkdirSync(rootPath, { mode: WORKER_TMP_ROOT_MODE });
  } catch (error) {
    // EEXIST is the normal second call; every other failure (EACCES, EROFS, ENOTDIR over a missing
    // grandparent) means the path is unusable and is reported as such rather than papered over.
    if (!error || error.code !== 'EEXIST') {
      throw unsafe(`mkdirSync(${rootPath}) failed (${(error && error.code) || error})`);
    }
  }
  let stat;
  try {
    stat = fsImpl.lstatSync(rootPath);
  } catch (error) {
    throw unsafe(`lstatSync(${rootPath}) failed (${(error && error.code) || error})`);
  }
  if (!stat.isDirectory()) {
    throw unsafe(`it is ${stat.isSymbolicLink() ? 'a symlink, and one is never followed' : 'not a directory'}`);
  }
  const uid = currentUid();
  if (uid !== null && stat.uid !== uid) {
    throw unsafe(`it is owned by another user (this process is uid ${uid})`);
  }
  // mkdirSync applies the umask, so widen OUR root back to exactly 0700 and let the next reader see
  // the mode this module promises. A directory that is not ours never reaches here.
  try {
    fsImpl.chmodSync(rootPath, WORKER_TMP_ROOT_MODE);
  } catch (error) {
    throw unsafe(`chmod to 0700 failed (${(error && error.code) || error})`);
  }
  return fsImpl.realpathSync(rootPath);
}

// The one containment check every deletion in this module runs: lstat (never stat, so a
// planted symlink is refused), a real directory, and a realpath'd parent that equals the realpath of
// the parent we were asked to sweep. Returns the refusal reason, or null when the path is safe to
// rename/delete. Extracted verbatim from the earlier removeContained; the sync-call lines are
// byte-identical so the main-thread lint exemption ledger keeps naming them.
function containmentReason(rootPath, parent, fsImpl) {
  let stat;
  try {
    stat = fsImpl.lstatSync(rootPath);
  } catch (error) {
    /* expected: the root is already gone (or was never made) -- nothing to contain, nothing to remove */
    return error && error.code === 'ENOENT' ? 'absent' : errorReason(error);
  }
  // lstat, never stat: a symlink planted where a root should be is a redirection attempt, so it is
  // refused and the link TARGET is left untouched.
  if (stat.isSymbolicLink() || !stat.isDirectory()) return 'not-a-dir';
  let realParent;
  let realDir;
  try {
    realParent = fsImpl.realpathSync(parent);
    realDir = fsImpl.realpathSync(path.dirname(rootPath));
  } catch (error) {
    /* expected: a parent that vanished or is unreadable mid-sweep -- refused, never guessed at */
    return errorReason(error);
  }
  // The last line of defence: the directory we are about to rename/delete must really sit under the
  // parent we were asked to sweep. Compared on REALPATHS, so a symlinked parent cannot smuggle the
  // deletion outside the worker parent.
  if (realDir !== realParent) return 'outside-parent';
  return null;
}

// every background trash delete this module has started and not yet settled, so a test can
// await all of them at once. Entries are the raw fs.promises.rm promises and remove themselves
// when they settle.
const pendingTrashRemovals = new Set();

// start one tracked background delete of an already-contained trash path. The rejection is
// REPORTED (console.warn, with its code) and never thrown; the tracked promise keeps its rejection so
// the drain can count it. A fake fsImpl whose `promises.rm` throws synchronously is reported the same
// way -- nothing here throws.
function startBackgroundRemoval(trashPath, fsImpl) {
  let promise;
  try {
    promise = Promise.resolve(fsImpl.promises.rm(trashPath, { recursive: true, force: true }));
  } catch (error) {
    console.warn(`[worker-tmp] trash delete failed for ${trashPath}: ${(error && error.code) || error}`);
    return;
  }
  // Each delete leaves the set when it settles, so a long-lived primary never accumulates settled
  // promises; the outcome is tallied for the next drain instead.
  pendingTrashRemovals.add(promise);
  promise.then(() => {
    pendingTrashRemovals.delete(promise);
    settledSinceDrain.settled += 1;
  }, (error) => {
    pendingTrashRemovals.delete(promise);
    settledSinceDrain.settled += 1;
    settledSinceDrain.failed += 1;
    console.warn(`[worker-tmp] trash delete failed for ${trashPath}: ${(error && error.code) || error}`);
  });
}

// Outcomes of background deletes that settled since the last drain.
const settledSinceDrain = { settled: 0, failed: 0 };

// await every background trash delete started so far; returns { settled, failed } counted since
// the previous drain, then resets the tally. A test seam -- production never needs it.
async function drainWorkerTmpRemovals() {
  await Promise.allSettled([...pendingTrashRemovals]);
  // allSettled resolves after the per-promise handlers above ran (they were attached first).
  const out = { settled: settledSinceDrain.settled, failed: settledSinceDrain.failed };
  settledSinceDrain.settled = 0;
  settledSinceDrain.failed = 0;
  return out;
}

// Delete one worker root, with the containment the incident demands. Shared by release and sweep so
// there is exactly ONE deletion path in this module. Never throws; every refusal is a typed reason.
//
// the recursive delete no longer runs on the main thread. The root's NAME is freed synchronously
// by one O(1) same-parent rename into a private trash name; the tree itself is removed by
// fs.promises.rm on the libuv threadpool, tracked by the drain. A failed rename returns the
// same typed reason the old recursive failure did -- there is NO synchronous fallback delete.
function removeContained(rootPath, parent, fsImpl) {
  const refusal = containmentReason(rootPath, parent, fsImpl);
  if (refusal) return { removed: false, reason: refusal };
  const name = path.basename(rootPath);
  const trashPath = path.join(parent, '.trash-' + name + '-' + process.pid + '-' + Date.now().toString(36));
  try {
    renameReplaceSync(rootPath, trashPath, { fs: fsImpl });
  } catch (error) {
    /* expected: an unrenameable entry (EACCES/EBUSY) or a concurrent removal/rename -- reported, never thrown */
    return { removed: false, reason: errorReason(error) };
  }
  startBackgroundRemoval(trashPath, fsImpl);
  return { removed: true, reason: 'removed' };
}

// reclaim a trash tree a crash left behind (a rename that never reached its delete). Same
// containment as a root, then the same tracked background delete. A trash name is never passed to
// isLiveWorker and never counted as a worker root.
function reclaimTrash(trashPath, parent, fsImpl) {
  const refusal = containmentReason(trashPath, parent, fsImpl);
  if (refusal) return { removed: false, reason: refusal };
  startBackgroundRemoval(trashPath, fsImpl);
  return { removed: true, reason: 'removed' };
}

// Release THIS worker's root. Never throws: an unparseable id, a missing root and a refusal all come
// back as `{ removed, reason }` so a caller finishing a session cannot fail on cleanup.
function releaseWorkerTmpRoot(ctmSessionId, { parent = workerTmpParent(), fsImpl = fs } = {}) {
  let name;
  try {
    name = workerTmpRootName(ctmSessionId);
  } catch (error) {
    /* expected: a caller handed a non-UUID (or non-string) session id -- nothing to name, nothing to remove */
    return { removed: false, reason: 'invalid-id' };
  }
  return removeContained(path.join(parent, name), parent, fsImpl);
}

// Sweep the worker parent: remove every root whose session is NOT live, keep every root whose
// session is. Liveness is the caller's (the session store's) answer via `isLiveWorker(id12)`.
//
// Fail-safe in both directions: an unreadable parent or a throwing predicate KEEPS the root (a
// wrongly-kept directory is disk pressure; a wrongly-removed one is a live worker losing its temp
// dir under its feet). Entries that match neither WORKER_TMP_NAME_RE nor WORKER_TMP_TRASH_RE are
// never touched at all. Trash entries (a crash's rename leftovers) are reclaimed by the same
// background delete and reported as `trashReclaimed`, never as scanned/removed/kept.
function sweepWorkerTmpRoots({ isLiveWorker, parent = workerTmpParent(), fsImpl = fs } = {}) {
  if (typeof isLiveWorker !== 'function') {
    throw new TypeError('sweepWorkerTmpRoots requires an isLiveWorker(id12) function');
  }
  const result = { scanned: 0, removed: 0, kept: 0, trashReclaimed: 0 };
  let realParent;
  try {
    realParent = fsImpl.realpathSync(parent);
  } catch (error) {
    /* expected: the parent does not exist -- nothing has ever been created, so the sweep is a no-op */
    return result;
  }
  let entries;
  try {
    entries = fsImpl.readdirSync(realParent);
  } catch (error) {
    /* expected: an unreadable parent is not swept, and is never fatal to the caller */
    return result;
  }
  for (const entry of entries) {
    // a leftover trash tree from a crash between rename and delete. Reclaimed (containment
    // first) without ever being liveness-tested or counted as a worker root.
    if (WORKER_TMP_TRASH_RE.test(entry)) {
      const reclaimed = reclaimTrash(path.join(realParent, entry), realParent, fsImpl);
      if (reclaimed.removed) result.trashReclaimed += 1;
      continue;
    }
    if (!WORKER_TMP_NAME_RE.test(entry)) continue;
    result.scanned += 1;
    let live = true;
    try {
      live = isLiveWorker(entry.slice(1)) === true;
    } catch (error) {
      /* expected: a predicate that threw answered nothing, so the root is KEPT (fail-safe above) */
      live = true;
    }
    if (live) {
      result.kept += 1;
      continue;
    }
    // The entries here were read from the REALPATH'd parent, so pass that same parent to the
    // containment check: the two realpaths then agree by construction.
    const outcome = removeContained(path.join(realParent, entry), realParent, fsImpl);
    if (outcome.removed) result.removed += 1;
    else result.kept += 1;
  }
  return result;
}

// Module-level timestamp of the last actual sweep (0 = never). Kept outside the function so the
// throttle is per process, which is the intent: many callers, one sweep.
let lastSweepAt = 0;

// Throttled sweep: runs at most once per `intervalMs`, returns the sweep result or null when this
// call was throttled away. `now` is injectable so the window can be tested without a real clock.
function maybeSweepWorkerTmpRoots(opts, { now = Date.now, intervalMs = 10 * 60 * 1000 } = {}) {
  const stamp = now();
  if (lastSweepAt !== 0 && stamp - lastSweepAt < intervalMs) return null;
  lastSweepAt = stamp;
  return sweepWorkerTmpRoots(opts);
}

module.exports = {
  WORKER_TMP_NAME_RE,
  WORKER_TMP_TRASH_RE,
  LINUX_PIN_CLAUDE_TMPDIR,
  workerTmpParent,
  workerTmpRootName,
  workerTmpRootPath,
  workerTmpEnv,
  ensureWorkerTmpRoot,
  releaseWorkerTmpRoot,
  sweepWorkerTmpRoots,
  maybeSweepWorkerTmpRoots,
  drainWorkerTmpRemovals,
};
