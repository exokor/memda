'use strict';
// Per-repository state for the landing queue.
//
// State lives at `$(git rev-parse --git-common-dir)/landing/` — shared by every worktree of the
// repo, never inside a worktree, never under os.tmpdir(). Files are small JSON documents
// written tmp+rename, and every one of them carries `contract: 1` so an old CLI reading new
// state refuses with `contract_unsupported` instead of corrupting it.
//
// The queue has no daemon; the only cross-process serialization primitive is a `.mutex`
// directory next to the state files, exactly like the broker's `.admission` lock. The mutex is
// won by renaming a fully-stamped staging directory into place and released the same way, so the
// path is never observable without an owner stamp and never briefly empty.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { commonDir, landingError } = require('./git');

const CONTRACT = 1;
const MUTEX_DIRNAME = '.mutex';
// Staging directories for a mutex claim live NEXT TO the mutex (same filesystem, so the rename
// into place is atomic) and are named so they can never be mistaken for the mutex itself.
const MUTEX_STAGE_PREFIX = '.mutex-claim-';
const OWNER_FILENAME = 'owner.json';

// Directory layout under landing/.
const SUBDIRS = Object.freeze(['jobs', 'runner', 'verdicts', 'trains', 'radar', 'claims', 'metrics']);

// `$(git rev-parse --git-common-dir)/landing` (absolutized by git itself).
function landingDir(cwd) {
  return path.join(commonDir(cwd), 'landing');
}

// The mutex directory under `root`: the queue's own `.mutex` when no name is given, or any other
// single-component name a caller owns (the `.target-move.mutex`). One implementation, so a
// second mutex can never drift from the claim/reap/release protocol this module already proves.
function mutexPath(root, name) {
  return path.join(root, typeof name === 'string' && name ? name : MUTEX_DIRNAME);
}

function ensureDirs(root) {
  fs.mkdirSync(root, { recursive: true });
  for (const name of SUBDIRS) fs.mkdirSync(path.join(root, name), { recursive: true });
  return root;
}

// Atomic JSON write: `<file>.<pid>.<rand>.tmp` then renameSync (same-filesystem, so the rename
// is atomic). A plain object without an explicit `contract` is stamped with contract 1 — every
// state file carries it.
function writeJsonAtomic(file, obj) {
  let payload = obj;
  if (obj && typeof obj === 'object' && !Array.isArray(obj) && obj.contract === undefined) {
    payload = { ...obj, contract: CONTRACT };
  }
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`);
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (cleanupError) {
      /* expected: best-effort removal of our own tmp file; the rename failure below is the
         error that matters and is rethrown unchanged */
    }
    throw error;
  }
  return file;
}

// object | null (ENOENT) | throws `state_unreadable` (bad JSON or unreadable file). Callers that
// must never treat a torn stamp as "free" should let the throw propagate, or use readJsonSafe.
function readJson(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw landingError('state_unreadable', `cannot read ${file}: ${error.message}`, { file, cause: error });
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw landingError('state_unreadable', `bad JSON in ${file}: ${error.message}`, { file, cause: error });
  }
}

// Same as readJson, but an unreadable file becomes `null` instead of a throw — for callers whose
// safety property is "unknown holder", never "free" (the broker's UNREADABLE disposition).
function readJsonSafe(file) {
  try {
    return readJson(file);
  } catch (error) {
    /* expected: unreadable/torn stamp is "unknown", and every caller of readJsonSafe treats
       null as "not ours / not reapable" rather than as an absent record */
    return null;
  }
}

// Refuse state written by a contract this build does not understand.
function assertContract(obj, meta = {}) {
  if (!obj || typeof obj !== 'object') {
    throw landingError('contract_unsupported', `expected a contract-${CONTRACT} object`, { ...meta, contract: null });
  }
  if (obj.contract !== CONTRACT) {
    throw landingError(
      'contract_unsupported',
      `state contract ${JSON.stringify(obj.contract)} is not supported (this build speaks ${CONTRACT})`,
      { ...meta, contract: obj.contract, expected: CONTRACT },
    );
  }
  return obj;
}

// Synchronous sleep, used only for the mutex backoff.
function sleepSync(ms) {
  if (!(ms > 0)) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Async sleep, the backoff of the NON-BLOCKING mutex (`withMutexAsync` below): the wait yields the
// event loop instead of freezing it, so a CTM main-thread caller that loses the mutex to the landing
// runner does not stop timers, I/O and every other session for the whole timeout.
function sleepAsync(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// When a mutex wait or hold crosses this, say so once. `ms` is measured on the CALLER'S clock
// (`opts.now`), so a test can trip the line without really sleeping; production's default is Date.now.
const MUTEX_VISIBLE_MS = 1000;
function warnSlowMutex(kind, ms, mutexDir, label) {
  if (!Number.isFinite(ms) || ms <= MUTEX_VISIBLE_MS) return;
  const name = path.basename(mutexDir);
  console.warn(`[landing-mutex] ${kind} ${Math.round(ms)}ms on ${name} pid=${process.pid}${label ? ` label=${label}` : ''}`);
}

// The release half shared by BOTH mutex variants, so the two can never drift. The returned closure is
// idempotent: a second call is a no-op.
function mutexReleaser(mutexDir) {
  // Release by renaming the whole directory to a private tombstone FIRST and only then removing
  // the tombstone: rmSync(recursive) unlinks owner.json and rmdirs the path in two steps, which
  // leaves a briefly-EMPTY .mutex — exactly the directory a concurrent staged rename would then
  // land in, giving two holders.
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const tombstone = `${mutexDir}.dead-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.renameSync(mutexDir, tombstone);
    } catch (error) {
      /* expected: the mutex directory is already gone (a reap that raced our own release, or an
         earlier release in this process); there is nothing left to remove */
      return;
    }
    removeDir(tombstone);
  };
}

function pidIsAlive(pid, kill) {
  try {
    kill(pid, 0);
    return true;
  } catch (error) {
    // ESRCH = no such process (dead). EPERM = alive but not ours — still alive.
    return !(error && error.code === 'ESRCH');
  }
}

// Reap a mutex whose owner stamp is readable AND names a dead pid. An unreadable stamp is never
// reaped (we cannot tell a dead owner from one we merely failed to read). Removal is the same
// verified pattern as the lease: re-read, require the same record, rename to a private tombstone,
// then remove the tombstone.
function reapMutexIfDead(mutexDir, { kill }) {
  const stampFile = path.join(mutexDir, OWNER_FILENAME);
  const stamp = readJsonSafe(stampFile);
  if (!stamp || typeof stamp.pid !== 'number') return false;
  if (pidIsAlive(stamp.pid, kill)) return false;
  const again = readJsonSafe(stampFile);
  if (!again || again.pid !== stamp.pid || again.since !== stamp.since) return false;
  const tombstone = `${mutexDir}.dead-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.renameSync(mutexDir, tombstone);
  } catch (error) {
    /* expected: another process won the reap or reclaimed the mutex between the read and the
       rename; its holder is unaffected and we simply retry */
    return false;
  }
  try {
    fs.rmSync(tombstone, { recursive: true, force: true });
  } catch (error) {
    /* expected: the tombstone is now private to this call, so a failed cleanup can only leave a
       stray .dead-* directory behind; the mutex path itself is already free */
  }
  return true;
}

// Claim the mutex the way the lease claims its directory: stage a fully-stamped directory under
// a private mkdtemp name, then renameSync it ONTO <root>/.mutex. A rename onto a NON-EMPTY
// directory fails atomically (ENOTEMPTY/EEXIST), so the mutex path is never observable as
// "exists but has no owner stamp" — a process killed mid-claim leaves a stray `.mutex-claim-*`
// staging directory, never a lock that every later caller times out on. A rename onto an EMPTY
// .mutex succeeds, which is why that stray state is not a deadlock either.
function tryClaimMutex(root, now, mutexDir) {
  let staging;
  try {
    staging = fs.mkdtempSync(path.join(root, MUTEX_STAGE_PREFIX));
  } catch (error) {
    throw landingError('mutex_stage_failed', `cannot stage a mutex claim under ${root}: ${error.message}`, { root, cause: error });
  }
  try {
    writeJsonAtomic(path.join(staging, OWNER_FILENAME), { pid: process.pid, since: new Date(now).toISOString() });
  } catch (error) {
    removeDir(staging);
    throw error;
  }
  try {
    fs.renameSync(staging, mutexDir);
    return true;
  } catch (error) {
    removeDir(staging);
    if (error && (error.code === 'ENOTEMPTY' || error.code === 'EEXIST')) return false;
    throw error;
  }
}

function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (error) {
    /* expected: best-effort cleanup of a directory this call created (a staging dir, or the
       private tombstone of a release); the caller's own outcome is unaffected */
  }
}

// File-based state: "queue.json rewritten under a mkdir mutex like .admission".
// Sync `fn` holds the mutex for its duration; a thenable return value holds it until settlement.
//
// `opts.name` selects a DIFFERENT mutex directory under the same root — the claim, the reap
// and the release are then all this named mutex's own (staging stays `<root>/.mutex-claim-*`, and
// mkdtemp makes those names unique across every mutex of the root, so two mutexes can never claim
// each other's staging). Omitted, the directory is `<root>/.mutex` exactly as before.
function withMutex(root, fn, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 10000;
  const now = typeof opts.now === 'function' ? opts.now : () => (typeof opts.now === 'number' ? opts.now : Date.now());
  const kill = opts.kill || process.kill;
  const label = typeof opts.label === 'string' && opts.label ? opts.label : null;
  const mutexDir = mutexPath(root, opts.name);
  fs.mkdirSync(root, { recursive: true });
  const acquireStartedAt = now();
  const deadline = acquireStartedAt + timeoutMs;
  let delay = 2;
  for (;;) {
    if (tryClaimMutex(root, now(), mutexDir)) break;
    reapMutexIfDead(mutexDir, { kill });
    if (now() >= deadline) {
      throw landingError('mutex_timeout', `timed out after ${timeoutMs}ms waiting for ${mutexDir}`, { mutexDir, timeoutMs });
    }
    sleepSync(delay);
    delay = Math.min(delay * 2, 25);
  }
  warnSlowMutex('wait', now() - acquireStartedAt, mutexDir, label);
  // Release by renaming the whole directory to a private tombstone FIRST and only then removing
  // the tombstone (see `mutexReleaser`).
  const release = mutexReleaser(mutexDir);
  const holdStartedAt = now();
  const releaseAndWarn = () => {
    release();
    warnSlowMutex('hold', now() - holdStartedAt, mutexDir, label);
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    releaseAndWarn();
    throw error;
  }
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(releaseAndWarn);
  releaseAndWarn();
  return result;
}

// The NON-BLOCKING twin of `withMutex`. SAME claim protocol (`tryClaimMutex`, `reapMutexIfDead`,
// the tombstone release), same `opts` (`timeoutMs` default 10000, `name`, `now`, `kill`, `label`) and
// the same `mutex_timeout` error and 2ms→25ms backoff — the ONLY difference is that the wait between
// attempts is `await sleepAsync(delay)`, never `sleepSync`. This is what a CTM MAIN-THREAD caller uses:
// when the landing runner holds `<root>/.mutex` and runs synchronous git inside it (bin/land.js,
// `takeNextBatch`), the server's loop must stay free to serve every other session instead of freezing
// for the whole timeout. `fn` may return a value or a promise; exactly as in `withMutex`, a sync `fn`
// holds the mutex for its duration and a thenable return value holds it until settlement.
async function withMutexAsync(root, fn, opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 10000;
  const now = typeof opts.now === 'function' ? opts.now : () => (typeof opts.now === 'number' ? opts.now : Date.now());
  const kill = opts.kill || process.kill;
  const label = typeof opts.label === 'string' && opts.label ? opts.label : null;
  const mutexDir = mutexPath(root, opts.name);
  fs.mkdirSync(root, { recursive: true });
  const acquireStartedAt = now();
  const deadline = acquireStartedAt + timeoutMs;
  let delay = 2;
  for (;;) {
    if (tryClaimMutex(root, now(), mutexDir)) break;
    reapMutexIfDead(mutexDir, { kill });
    if (now() >= deadline) {
      throw landingError('mutex_timeout', `timed out after ${timeoutMs}ms waiting for ${mutexDir}`, { mutexDir, timeoutMs });
    }
    await sleepAsync(delay);
    delay = Math.min(delay * 2, 25);
  }
  warnSlowMutex('wait', now() - acquireStartedAt, mutexDir, label);
  const release = mutexReleaser(mutexDir);
  const holdStartedAt = now();
  // Same release shape as `withMutex` (a sync `fn` releases SYNCHRONOUSLY, before this call returns):
  // two releases back to back therefore never find the previous one's `.mutex` still on disk, which
  // would otherwise make the second one re-enter the wait loop and leave a pending holder behind.
  const releaseAndWarn = () => {
    release();
    warnSlowMutex('hold', now() - holdStartedAt, mutexDir, label);
  };
  let result;
  try {
    result = fn();
  } catch (error) {
    releaseAndWarn();
    throw error;
  }
  if (result && typeof result.then === 'function') return Promise.resolve(result).finally(releaseAndWarn);
  releaseAndWarn();
  return result;
}

// Bind a set of `*Locked` bodies to the synchronous and the NON-BLOCKING mutex, so a caller that
// needs both writers from one body writes the pair once. Kept here (beside the two mutexes it wraps)
// rather than inside a caller, whose own-line budget the four extra wrappers would blow. `withMutex` /
// `withMutexAsync` are passed in — this module never assumes which mutex a caller holds — and the
// returned writers take `(root, id, opts = {})`, the shape every queue hold writer already has.
function mutexHoldWriters({ withMutex, withMutexAsync, locked }) {
  const bind = (mutex) => (body) => (root, id, opts = {}) => mutex(root, () => body(root, id, opts));
  const sync = bind(withMutex);
  const async_ = bind(withMutexAsync);
  const pairs = {};
  for (const [name, body] of Object.entries(locked)) {
    pairs[name] = sync(body);
    pairs[`${name}Async`] = async_(body);
  }
  return pairs;
}

module.exports = {
  CONTRACT,
  MUTEX_DIRNAME,
  MUTEX_STAGE_PREFIX,
  OWNER_FILENAME,
  SUBDIRS,
  landingDir,
  mutexPath,
  ensureDirs,
  writeJsonAtomic,
  readJson,
  readJsonSafe,
  assertContract,
  withMutex,
  withMutexAsync,
  mutexHoldWriters,
  reapMutexIfDead,
  pidIsAlive,
  sleepSync,
  sleepAsync,
};
