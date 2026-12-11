'use strict';

// Write-lock protocol 2 — the EXCLUSION primitive is a kernel lock, not a file.
//
// A write hold is `BEGIN EXCLUSIVE` on `<db>.write-lock.mutex`, a SQLite database
// that is NEVER written (no table, no pragma that writes, rollback journal — never
// WAL). SQLite's own fcntl locks are the exclusion, so a SIGKILLed holder's lock is
// released by the OS and no age-based stealing is needed or allowed. Nothing else in
// the process may open that .mutex path: POSIX advisory locks are per-process, so an
// unrelated open()+close() on the same file silently drops the holder's lock
// (enforced by tools/lint-shared-copy-parity.js). Holder identity is a fixed 1,024-byte
// space-padded JSON record at the old claim path, pwritten in place at offset 0
// through an fd kept open for the life of the handle. The fd is opened
// O_RDWR | O_CREAT — never 'a+': on Linux pwrite(2) ignores the offset on an
// O_APPEND fd and appends, so the record would grow by 1 KiB per acquire.
//
// The identity record persists after release, so a reader sees "the last writer",
// not "a write is in flight". `_fence` re-checks the path after every kernel-lock
// acquire, because a v1 process (or a boot sweep) can replace the record's inode
// under a live v2 holder; a v1 claim found at the path is honored while its
// pid is alive and reaped once when it is not.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { AsyncLocalStorage } = require('node:async_hooks');
const { isMainThread, threadId } = require('node:worker_threads');
const { retryOnWriteLockBusy } = require('./sqlite-write-retry');

const WRITE_SQL_RE = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|ALTER|DROP|VACUUM|REINDEX|ANALYZE|ATTACH|DETACH|BEGIN|COMMIT|ROLLBACK)\b/i;
const WRITE_PRAGMA_RE = /^\s*(?:journal_mode|wal_checkpoint|user_version|foreign_keys|synchronous|locking_mode|auto_vacuum|optimize)\b/i;
const DEFAULT_TIMEOUT_MS = 0;
const DEFAULT_POLL_MS = 25;
// The lock DB is `<db>.write-lock.mutex`, NOT `<db>.write-lock.db` — code that
// enumerates *.db in a data dir (production-update.js, both test template copiers)
// would otherwise open and checkpoint the lock file as if it were a database.
const LOCK_DB_SUFFIX = '.mutex';
// The identity record is exactly this many bytes, written in place at offset 0.
const IDENTITY_RECORD_BYTES = 1024;
// The marker that distinguishes a v2 record from an earlier-format claim.
const LOCK_PROTOCOL = 2;
// A foreign (not-this-pid) hold at or beyond this age gets
// exactly one incident-log record + /healthz.write_lock projection. A CONSTANT, not
// an env flag — tests inject a smaller value via opts.foreignHoldIncidentMs.
const WRITE_LOCK_FOREIGN_HOLD_INCIDENT_MS = 30000;
// Item 4: the same number, read from the HOLDER's side. A hold that has already
// earned a foreign-hold incident on every waiter has no business continuing, so the
// per-hold budget is the incident threshold: past it, the next write inside the hold
// throws (rolling the transaction back and releasing the lock) instead of starving
// every other writer for another minute. Also a CONSTANT, not an env flag —
// tests inject a smaller value via opts.holdBudgetMs.
const WRITE_LOCK_HOLD_BUDGET_MS = WRITE_LOCK_FOREIGN_HOLD_INCIDENT_MS;
const GLOBAL_STATE_KEY = Symbol.for('ctm.sqliteWriteLockState');
const MAIN_THREAD_WRITE_ALLOWANCE_POLICIES = Object.freeze({
  'boot:checkpoint': Object.freeze(['pragma']),
  'shutdown:checkpoint': Object.freeze(['pragma']),
});

const globalState = globalThis[GLOBAL_STATE_KEY] || (globalThis[GLOBAL_STATE_KEY] = {
  token: `${process.pid}:${threadId}:${crypto.randomBytes(8).toString('hex')}`,
  locks: new Map(),
  // per-thread, strongly referenced lock handles, keyed by canonical lock path.
  // IndexedDB-style handles ({ db, begin, commit, identityFd, ... }) — see _lockHandle.
  lockDbs: new Map(),
  mainWriteEnforcement: false,
  mainWriteAllowanceStorage: new AsyncLocalStorage(),
  mainWriteInventory: new Set(),
  mainWriteEscapeLastAt: new Map(),
  mainWriteEscapeCount: 0,
  mainWriteEscapeBySite: new Map(),
  // Default (production) foreign-hold tracker — one incident per distinct
  // holder episode (see _maybeRecordForeignHold / getWriteLockStatus below).
  foreignHoldIncidentKey: null,
  lastForeignHold: null,
  // Item 4: >0 while a legitimately unbounded write (the migration ladder) is
  // running, so the per-hold budget below does not abort it. Depth, not a boolean:
  // suspend calls nest (baseline + ensures inside one apply()).
  holdBudgetSuspendDepth: 0,
});
if (!Number.isInteger(globalState.holdBudgetSuspendDepth)) globalState.holdBudgetSuspendDepth = 0;
if (!(globalState.mainWriteInventory instanceof Set)) globalState.mainWriteInventory = new Set();
if (!(globalState.mainWriteEscapeLastAt instanceof Map)) globalState.mainWriteEscapeLastAt = new Map();
if (!(globalState.mainWriteEscapeBySite instanceof Map)) globalState.mainWriteEscapeBySite = new Map();
if (!Number.isFinite(globalState.mainWriteEscapeCount)) globalState.mainWriteEscapeCount = 0;
if (!(globalState.lockDbs instanceof Map)) globalState.lockDbs = new Map();
if (!(globalState.mainWriteAllowanceStorage instanceof AsyncLocalStorage)) {
  globalState.mainWriteAllowanceStorage = new AsyncLocalStorage();
}
if (typeof globalState.mainWriteEnforcement !== 'boolean') globalState.mainWriteEnforcement = false;

function setMainThreadWriteEnforcement(active) {
  globalState.mainWriteEnforcement = active === true;
}

function _activeMainThreadWriteAllowance() {
  let allowance = globalState.mainWriteAllowanceStorage.getStore() || null;
  while (allowance) {
    if (allowance.active === true) return allowance;
    allowance = allowance.parent || null;
  }
  return null;
}

function _mainThreadWriteAllowanceDepth() {
  return Math.max(0, Number(_activeMainThreadWriteAllowance()?.depth) || 0);
}

function withMainThreadWriteAllowance(purpose, fn) {
  if (!Object.hasOwn(MAIN_THREAD_WRITE_ALLOWANCE_POLICIES, purpose)) {
    throw new Error(`Main-thread write allowance purpose is not allowed: ${String(purpose || '')}`);
  }
  if (typeof fn !== 'function') throw new TypeError('withMainThreadWriteAllowance requires a function');
  const parent = _activeMainThreadWriteAllowance();
  const allowance = {
    active: true,
    depth: (parent?.depth || 0) + 1,
    parent,
    purpose,
    allowedLabels: MAIN_THREAD_WRITE_ALLOWANCE_POLICIES[purpose],
  };
  let result;
  try {
    result = globalState.mainWriteAllowanceStorage.run(allowance, fn);
  } catch (error) {
    allowance.active = false;
    throw error;
  }
  try {
    if (result && typeof result.then === 'function') {
      return Promise.resolve(result).finally(() => {
        allowance.active = false;
      });
    }
  } catch (error) {
    allowance.active = false;
    throw error;
  }
  allowance.active = false;
  return result;
}

function _mainThreadWriteAllowed(label) {
  const allowance = _activeMainThreadWriteAllowance();
  return !!allowance && allowance.allowedLabels.includes(String(label || ''));
}

function getMainThreadWritePolicyStateForTests() {
  return {
    enforcementArmed: globalState.mainWriteEnforcement,
    allowanceDepth: _mainThreadWriteAllowanceDepth(),
    inventorySize: globalState.mainWriteInventory.size,
  };
}

function getMainThreadWriteEscapeStats() {
  const top = [...globalState.mainWriteEscapeBySite.values()]
    .map((row) => ({ ...row }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 50);
  return {
    count: globalState.mainWriteEscapeCount,
    distinctSites: globalState.mainWriteEscapeBySite.size,
    top,
  };
}

function resetMainThreadWritePolicyForTests() {
  globalState.mainWriteEnforcement = false;
  globalState.mainWriteInventory.clear();
  globalState.mainWriteEscapeLastAt.clear();
  globalState.mainWriteEscapeBySite.clear();
  globalState.mainWriteEscapeCount = 0;
  globalState.mainWriteAllowanceStorage.disable();
  globalState.mainWriteAllowanceStorage = new AsyncLocalStorage();
}

// This used to run via `new Error().stack` — V8's DEFAULT stack formatter resolves and
// string-formats every frame up to the trace limit before we ever look at it, then this
// re-parsed the joined string line-by-line with a regex. That's expensive, and (see
// withSqliteWriteLock) it ran on EVERY main-thread SQLite write once inventory/onEvent is wired
// up (db.js always wires both), so the cost recurs even for a call site whose "first occurrence"
// was already logged. Grab the raw V8 CallSite[] instead (temporarily overriding
// Error.prepareStackTrace, a well-established technique — see the `callsites`/`stack-trace`
// packages) and read only the ONE frame we need via its structured accessors — no whole-stack
// string formatting, no multi-line regex scan. Same output format as before.
// Frames belonging to a TRANSPARENT instrumentation shim — a layer that sits between the real
// caller and SQLite without being one. They must be skipped, or the hint names the shim instead of
// the code that actually took the lock.
//
// main-db-census is the one that bit us. Its tripwire mode is DEFAULT-ON (see _shouldArm:
// `CTM_MAIN_DB_TRIPWIRE !== '0'`), so on the primary it wraps every statement — and every
// [sqlite-write-lock] warning then read `caller=Object.run@main-db-census.js:135`. That is not a
// caller, it is our own timer. It masked every real lock holder on the primary, including an
// 11876ms hold, which is precisely the kind of thing this log exists to catch. A diagnostic that
// blinds another diagnostic is worse than no diagnostic: it looks like an answer.
const _INSTRUMENTATION_FRAME_RE = /sqlite-write-lock\.js|main-db-census\.js|node:|node_modules/;

function _mainWriteCallerHint() {
  const originalLimit = Error.stackTraceLimit;
  const originalPrepare = Error.prepareStackTrace;
  try {
    // Deep enough to skip this file's frames AND any instrumentation shims stacked on top of the
    // statement (the census adds its own). 8 was sized for an un-instrumented stack; with the
    // tripwire on, the real caller can sit past that and the hint fell through to '?'.
    Error.stackTraceLimit = 16;
    Error.prepareStackTrace = (_err, callSites) => callSites;
    const holder = {};
    Error.captureStackTrace(holder, _mainWriteCallerHint);
    const frames = holder.stack || [];
    for (const frame of frames) {
      const file = String(frame.getFileName() || '');
      if (!file || _INSTRUMENTATION_FRAME_RE.test(file)) continue;
      const base = path.basename(file);
      const line = frame.getLineNumber() || 0;
      const fnName = frame.getFunctionName() || frame.getMethodName() || '';
      return `${fnName ? `${fnName}@` : ''}${base}:${line}`;
    }
  } catch {
    return '?';
  } finally {
    Error.stackTraceLimit = originalLimit;
    Error.prepareStackTrace = originalPrepare;
  }
  return '?';
}

function _sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

function _pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isFinite(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    // Only ESRCH proves the pid is gone. EPERM means the pid EXISTS but is owned
    // by another user — kill(pid,0) probes existence, not killability — e.g. a
    // recycled pid that landed on a root-owned process. Treating any throw as
    // "dead" lets the stale check reap a lock whose owner is demonstrably alive,
    // so fail toward "alive" on every non-ESRCH error and only reap on proof.
    return err?.code !== 'ESRCH';
  }
}

// The holder record, read off disk. null covers ENOENT, an unreadable record and
// a torn read (a v2 holder pwrites in place, so a concurrent reader can observe a
// half-updated buffer) — every one of those means "no usable identity", never "throw".
function _readIdentity(lockPath) {
  try {
    return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  } catch {
    /* expected: ENOENT (no record yet), EISDIR (a directory sits at the path) and a
       torn read of a v2 in-place write all mean "no identity readable right now" —
       the caller decides via the error code, and a thief that cannot be identified
       must never be granted the lock. */
    return null;
  }
}

// Canonical path is stable for the process lifetime (the parent directory's symlink
// chain doesn't change), so cache it. _acquire runs this on every write — without the
// cache it pays a realpathSync.native syscall per write, which is pure overhead on the
// event loop (and worse when the lock file lives on a sync'd filesystem like Dropbox).
const _canonicalPathCache = new Map();
// Bound the cache. It is keyed on resolved lock paths, so a long-lived process that
// touches many databases (tests, multi-domain boots) grew it without limit — a slow
// leak on the primary. LRU with a hard cap; an eviction costs at most one extra
// realpathSync on the next touch of that path.
const CANONICAL_PATH_CACHE_MAX_ENTRIES = 256;
function _canonicalLockPath(lockPath) {
  const resolved = path.resolve(lockPath);
  const cached = _canonicalPathCache.get(resolved);
  if (cached !== undefined) {
    // Touch for LRU recency.
    _canonicalPathCache.delete(resolved);
    _canonicalPathCache.set(resolved, cached);
    return cached;
  }
  let result;
  try {
    result = fs.realpathSync.native(resolved);
  } catch {
    try {
      const dir = fs.realpathSync.native(path.dirname(resolved));
      result = path.join(dir, path.basename(resolved));
    } catch {
      result = resolved;
    }
  }
  while (_canonicalPathCache.size >= CANONICAL_PATH_CACHE_MAX_ENTRIES) {
    _canonicalPathCache.delete(_canonicalPathCache.keys().next().value);
  }
  _canonicalPathCache.set(resolved, result);
  return result;
}

// The per-thread lock handle. Created lazily, once per canonical lock path, and
// kept strongly referenced in globalState.lockDbs — an unreachable holder connection
// is garbage-collected and its lock silently released, which is exactly the failure
// this map exists to rule out.
//
// The kernel lock and the identity fd are opened on FIRST ACQUIRE (`_openLockResources`),
// not here, because installSqliteWriteLock calls this for every wrapped connection —
// including the no-op stubs the boot-sweep tests install — and opening/creating files
// at install time would both break those tests and leave a record for a database that
// was never written. `refs` is therefore live from install onward.
function _lockHandle(lockPath, canonical, opts) {
  const existing = globalState.lockDbs.get(canonical);
  if (existing) return existing;
  if (typeof opts.Database !== 'function') {
    throw new TypeError('createSqliteWriteLock: opts.Database is required');
  }
  const handle = {
    Database: opts.Database,
    db: null,           // Opened on first acquire, from opts.Database
    begin: null,
    commit: null,
    identityFd: null,   // O_RDWR|O_CREAT fd on lockPath, never 'a+'
    identityIno: 0,
    acquireSeq: 0,      // ++ per acquire → the token suffix
    refs: 0,            // wrapped connections currently open on this lock path
    refsWarned: false,
  };
  globalState.lockDbs.set(canonical, handle);
  return handle;
}

// The identity fd. Created with O_EXCL so "we made this record file" is a fact, and
// creating it is a race we can lose but never a steal: EEXIST means something is already at the
// path — a v2 record from a previous holder (which _fence adopts; the record persists
// after release) or an earlier-format claim (which _fence leaves alone and reports busy while
// its holder lives). An unopenable object at the path (EISDIR: a directory, the fixture the
// fail-fast tests use) is the same "somebody else's claim" case. Both leave identityFd null, so
// _fence classifies whatever is there on every acquire it takes. Never O_APPEND.
function _openIdentityFd(handle, lockPath) {
  try {
    const fd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    handle.identityFd = fd;
    handle.identityIno = fs.fstatSync(fd).ino;
    return;
  } catch (error) {
    if (error?.code !== 'EEXIST' && error?.code !== 'EISDIR') throw error;
    handle.identityFd = null;
    handle.identityIno = -1;
  }
}

function _openLockResources(handle, lockPath) {
  if (handle.db) return handle;
  // The constructor of the connection being wrapped, never a fresh require — a
  // second copy of the SQLite library in one process breaks its in-process lock table.
  handle.db = new handle.Database(`${lockPath}${LOCK_DB_SUFFIX}`, { timeout: 0 });
  handle.begin = handle.db.prepare('BEGIN EXCLUSIVE');
  handle.commit = handle.db.prepare('COMMIT');
  _openIdentityFd(handle, lockPath);
  return handle;
}

function _retainHandle(handle) {
  handle.refs += 1;
}

// The handle is released with the LAST wrapped connection, because every test
// file (and every db.close()/reopen) would otherwise leak two fds and one SQLite
// connection per database. Closing the lock DB through SQLite while another thread's
// connection holds the lock is safe — the unix VFS works around POSIX advisory locking
// quirks (How To Corrupt section 2.2).
function _releaseHandle(canonical) {
  const handle = globalState.lockDbs.get(canonical);
  if (!handle) return false;
  handle.refs = Math.max(0, handle.refs - 1);
  if (handle.refs > 0) return false;
  if (handle.db && handle.db.inTransaction) {
    // A close() while a hold is still open is a caller bug. Dropping the handle here
    // would release a lock somebody still believes they hold; keep it and say so once.
    if (!handle.refsWarned) {
      handle.refsWarned = true;
      try {
        console.warn(`[sqlite-write-lock] close() with an open write-lock hold; keeping the lock handle: ${canonical}`);
      } catch {
        /* expected: console.warn on a torn-down stdio (worker exiting) must not turn a
           caller's close() bug into a different, less legible failure. */
      }
    }
    return false;
  }
  globalState.lockDbs.delete(canonical);
  _closeHandleResources(handle);
  return true;
}

function _closeHandleResources(handle) {
  if (handle.db) {
    try { handle.db.close(); } catch {
      /* expected: the lock DB may already be closed by closeSqliteWriteLocksForTests or
         by an earlier teardown in the same test; the identity fd below is the part
         that must not be forgotten, and it is closed unconditionally. */
    }
    handle.db = null;
  }
  if (handle.identityFd !== null) {
    try { fs.closeSync(handle.identityFd); } catch {
      /* expected: an fd already closed (EBADF) or a double release is not an error —
         the handle is being torn down either way. */
    }
    handle.identityFd = null;
  }
}

// Adopt the record file at lockPath — either because it went missing (recreate
// with O_EXCL, so exactly one process wins the race) or because the inode under us was
// replaced (reopen the existing file). Returns false when another process won the
// O_EXCL race or removed the path first; the acquire loop then re-fences.
function _adoptIdentity(handle, lockPath, flags) {
  let fd;
  try {
    fd = fs.openSync(lockPath, flags, 0o600);
  } catch (error) {
    if (error?.code === 'EEXIST' || error?.code === 'ENOENT') return false;
    throw error;
  }
  try { fs.closeSync(handle.identityFd); } catch {
    /* expected: the old fd is a plain fd on the record file (not the lock DB) and may already
       be closed if a previous adopt lost a race, or be null when the first open found somebody
       else's object at the path (EEXIST/EISDIR) — the new fd is what matters either way. */
  }
  handle.identityFd = fd;
  handle.identityIno = fs.fstatSync(fd).ino;
  return true;
}

// A failed BEGIN EXCLUSIVE needs no cleanup — but if the connection is somehow
// inside a transaction anyway, the state is not one this module understands: roll back
// and fail loudly rather than loop forever against it.
function _tryKernelLock(handle) {
  try {
    handle.begin.run();
    return true;
  } catch (e) {
    if (handle.db.inTransaction) {
      handle.db.prepare('ROLLBACK').run();
      throw Object.assign(new Error('write-lock DB left in a transaction'), { code: 'SQLITE_WRITE_LOCK_STATE' });
    }
    if (e.code === 'SQLITE_BUSY') return false;
    throw e;
  }
}

// What is at the lock path? 'v2' — our record (possibly a torn read of an
// in-place write, or empty); 'v1-live' — an earlier-format claim whose holder is alive, or
// anything unparseable that is not a torn v2 record; 'v1-dead' — a v1 claim whose
// holder is provably gone (the single cutover-only reason this module removes a path).
function _classifyRecord(lockPath, st) {
  let raw = '';
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch {
    /* expected: the path can vanish between the fence's statSync and this read; an
       unreadable record is classified as a live foreign claim below, never as ours. */
  }
  if (st.size === 0) return 'v2';
  let info;
  try {
    info = JSON.parse(raw);
  } catch {
    return st.size === IDENTITY_RECORD_BYTES ? 'v2' : 'v1-live';
  }
  if (info && info.protocol === LOCK_PROTOCOL) return 'v2';
  // v1 writes a complete record before linkSync (sqlite-write-lock-v1.js:381-383), so a
  // v1 claim is never empty or torn — anything else with a dead pid is reapable.
  return _pidAlive(info && info.pid) ? 'v1-live' : 'v1-dead';
}

// Runs only after the kernel lock is held. The inode can change under a live
// holder (a v1 steal, a boot sweep, another process's adopt), and the first draft's
// "different inode ⇒ busy" would then spin this process busy until it restarted.
function _fence(handle, lockPath) {
  let st;
  try {
    st = fs.statSync(lockPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    st = null;
  }
  if (st === null) {
    return _adoptIdentity(handle, lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL) ? 'ok' : 'busy';
  }
  if (st.ino === handle.identityIno) return 'ok';
  if (st.isDirectory()) return 'busy';
  switch (_classifyRecord(lockPath, st)) {
    case 'v2':
      return _adoptIdentity(handle, lockPath, fs.constants.O_RDWR) ? 'ok' : 'busy';
    case 'v1-dead':
      try {
        fs.unlinkSync(lockPath);
      } catch {
        /* expected: another process may reap the same dead v1 claim first (ENOENT), or
           the path may have been replaced (a directory) — either way the next loop
           iteration re-fences and the outcome is decided there. */
      }
      return _adoptIdentity(handle, lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL) ? 'ok' : 'busy';
    default:
      return 'busy';
  }
}

// One in-place 1,024-byte write at offset 0 on the fd adopted above. No close, no
// fsync, no unlink — release does not touch the record.
function _writeIdentity(handle, info) {
  const buf = Buffer.alloc(IDENTITY_RECORD_BYTES, 0x20);
  buf.write(JSON.stringify({ protocol: LOCK_PROTOCOL, ...info }));
  fs.writeSync(handle.identityFd, buf, 0, buf.length, 0);
}

// Pure deadline-slicing helper shared by every wait branch in the acquire loop:
// given the caller's absolute deadline and the slice it would otherwise sleep,
// returns the clamped wait, or -1 once the deadline has already passed (the
// caller must stop looping and fail immediately — Atomics.wait must never run).
// `now` is a parameter (not a fresh Date.now() call) so it stays cheap to reuse
// a value the caller already computed, and so it's independently testable.
function _remainingWaitMs(deadline, sliceMs, now = Date.now()) {
  const remaining = deadline - now;
  if (remaining <= 0) return -1;
  return Math.min(sliceMs, remaining);
}

function _durationMs(value, fallback, min = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.trunc(n)) : fallback;
}

function _lockBusyError(lockPath, info) {
  const owner = info?.pid ? ` pid=${info.pid}` : '';
  const label = info?.label ? ` label=${info.label}` : '';
  const err = new Error(`SQLite write lock busy${owner}${label}: ${lockPath}`);
  err.code = 'SQLITE_WRITE_LOCK_BUSY';
  err.lockPath = lockPath;
  err.lockInfo = info || null;
  return err;
}

function _stripLeadingSqlComments(sql) {
  let text = String(sql || '');
  while (true) {
    const next = text.replace(/^\s+/, '');
    if (next.startsWith('--')) {
      const idx = next.indexOf('\n');
      text = idx === -1 ? '' : next.slice(idx + 1);
      continue;
    }
    if (next.startsWith('/*')) {
      const idx = next.indexOf('*/');
      text = idx === -1 ? '' : next.slice(idx + 2);
      continue;
    }
    return next;
  }
}

// One incident-log record + one /healthz.write_lock
// projection per distinct foreign-hold episode (keyed by holder pid+acquiredAt,
// so a NEW hold by the same pid after release fires again but re-observing the
// SAME hold does not). `opts.foreignHoldIncidentMs`/`opts.now`/`opts.incidentLog`/
// `opts.foreignHoldStore` are test seams (function-parameter injection, not env
// flags — see write-lock-identity.test.js); production uses the module default.
function _foreignHoldStore(opts) {
  return opts?.foreignHoldStore || globalState;
}
function _maybeRecordForeignHold(observed, opts = {}) {
  const info = observed.info;
  const now = typeof opts.now === 'function' ? opts.now() : Date.now();
  const heldMs = Math.max(0, now - Number(info.acquiredAt || info.created_at_ms || now));
  const thresholdMs = Number.isFinite(opts.foreignHoldIncidentMs)
    ? opts.foreignHoldIncidentMs
    : WRITE_LOCK_FOREIGN_HOLD_INCIDENT_MS;
  if (heldMs < thresholdMs) return;
  const store = _foreignHoldStore(opts);
  const key = `${info.pid}:${info.acquiredAt || info.created_at_ms || 0}`;
  if (store.foreignHoldIncidentKey === key) return;
  store.foreignHoldIncidentKey = key;
  const foreignHolder = {
    pid: info.pid,
    role: info.role || 'unknown',
    argv0: info.argv0 || '',
    purpose: info.purpose || info.label || '',
  };
  store.lastForeignHold = { foreignHolder, heldMs };
  // packages/shared/ is a package-neutral copy consumed by CTM too (packages/ctm/db.js,
  // server.js, lib/domain-split-boot.js all require this same file) — it must never
  // require a memda-only module. No injected sink means no record; getWriteLockStatus()
  // and /healthz.write_lock are still populated from `store.lastForeignHold` above either
  // way, so a caller that never wires opts.incidentLog just gets no incident-log entry,
  // not a swallowed throw pretending to be "best effort".
  if (!opts.incidentLog) return;
  try {
    opts.incidentLog.record({
      type: 'memda_write_lock_foreign_hold',
      kind: 'write-lock-foreign-hold',
      pid: foreignHolder.pid,
      role: foreignHolder.role,
      argv0: foreignHolder.argv0,
      purpose: foreignHolder.purpose,
      heldMs,
    });
  } catch {
    /* expected: a caller-supplied incident-log sink can itself fail (disk full, closed
       queue) — that must never turn a lock wait into a crash. This is the ONLY thing
       this catch guards; it does not (and must not) cover a missing sink, which is
       handled by the `if (!opts.incidentLog) return;` above, not by this catch. */
  }
}

// Item 4 — the HOLDER-side half of "a write lock has a bounded holder".
//
// Every write inside an open hold re-enters withSqliteWriteLock with depth > 0 (see
// installSqliteWriteLock: db.prepare(...).run / db.exec / db.pragma are all wrapped,
// and the wrapper short-circuits on depth). That re-entry is the only preemption
// point a synchronous better-sqlite3 transaction has, so the budget is checked there:
// a loop of N writes inside one transaction stops at the first write past the budget.
// better-sqlite3 issues BEGIN/COMMIT/ROLLBACK through the native handle, NOT through
// the wrapped db.prepare (see node_modules/better-sqlite3/lib/methods/transaction.js
// getController) — so a throw here can never land on the COMMIT itself; it unwinds
// through better-sqlite3's own catch, which rolls back and rethrows, and our finally
// releases the lock. A single monster statement (one huge DELETE) is depth 0 and is
// NOT preemptible — that is inherent to synchronous SQLite, and is why the call sites
// that write in a loop use lib/bounded-write.js instead of relying on this backstop.
function _isHoldBudgetSuspended(opts) {
  return (_foreignHoldStore(opts).holdBudgetSuspendDepth || 0) > 0;
}

function suspendWriteLockHoldBudget(fn, opts = {}) {
  const store = _foreignHoldStore(opts);
  store.holdBudgetSuspendDepth = (store.holdBudgetSuspendDepth || 0) + 1;
  try {
    return fn();
  } finally {
    store.holdBudgetSuspendDepth = Math.max(0, (store.holdBudgetSuspendDepth || 1) - 1);
  }
}

function _assertHoldWithinBudget(holdStartedAt, label, opts) {
  if (!holdStartedAt) return;
  // Per-LOCK opt-in (`opts.holdBudgetMs`), not a module default. packages/shared/ is a package-neutral
  // copy CTM's own databases use too (packages/ctm/db.js, lib/domain-split-boot.js), and
  // a default budget here would abort a long CTM migration — a working path — to fix a Memda
  // brain problem. packages/agent/brain.js opts the brain lock in with WRITE_LOCK_HOLD_BUDGET_MS; any
  // other lock that wants the bound passes the same constant.
  const budgetMs = Number(opts.holdBudgetMs);
  if (!Number.isFinite(budgetMs) || budgetMs <= 0) return;
  if (_isHoldBudgetSuspended(opts)) return;
  const now = typeof opts.now === 'function' ? opts.now() : Date.now();
  const heldMs = Math.max(0, now - holdStartedAt);
  if (heldMs < budgetMs) return;
  const holder = {
    pid: process.pid,
    role: opts.role || process.env.MEMDA_PROCESS_ROLE || 'unknown',
    argv0: opts.argv0 || path.basename(process.argv[1] || ''),
    purpose: String(opts.purpose || opts.label || '').slice(0, 80),
  };
  const message = `SQLite write-lock hold budget exceeded: label=${label || opts.label || ''} `
    + `heldMs=${heldMs} budgetMs=${budgetMs} pid=${holder.pid} role=${holder.role} purpose=${holder.purpose}`;
  // Loud on the way out: the incident log is the durable record, the warn line is what
  // a human tailing the daemon sees. Neither may replace the throw — a bounded holder
  // that only logs is an unbounded holder with better paperwork.
  try { console.warn(`[sqlite-write-lock] ${message}`); } catch {
    /* expected: console.warn on a torn-down stdio (worker exiting) must not replace the
       SQLITE_WRITE_LOCK_HOLD_BUDGET error below with an EPIPE — the throw is the contract. */
  }
  if (opts.incidentLog) {
    try {
      opts.incidentLog.record({
        type: 'memda_write_lock_hold_budget',
        kind: 'write-lock-hold-budget',
        pid: holder.pid,
        role: holder.role,
        argv0: holder.argv0,
        purpose: holder.purpose,
        label: label || opts.label || '',
        heldMs,
        budgetMs,
      });
    } catch {
      /* expected: same contract as the foreign-hold sink above — a caller-supplied
         incident-log sink that fails (disk full, closed queue) must not mask the
         SQLITE_WRITE_LOCK_HOLD_BUDGET error we are about to throw. A MISSING sink is
         handled by the `if (opts.incidentLog)` guard, not by this catch. */
    }
  }
  const error = new Error(message);
  error.code = 'SQLITE_WRITE_LOCK_HOLD_BUDGET';
  error.label = label || opts.label || '';
  error.heldMs = heldMs;
  error.budgetMs = budgetMs;
  throw error;
}

// /healthz.write_lock projection. `store` param mirrors the test
// seam above; omitted, it reads the module's own (per-thread) default state.
function getWriteLockStatus(store = globalState) {
  return store.lastForeignHold
    ? { foreignHolder: { ...store.lastForeignHold.foreignHolder }, heldMs: store.lastForeignHold.heldMs }
    : { foreignHolder: null, heldMs: null };
}

function _resetWriteLockForeignHoldForTests(store = globalState) {
  store.foreignHoldIncidentKey = null;
  store.lastForeignHold = null;
}

function _acquire(lockPath, opts = {}) {
  const timeoutMs = _durationMs(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 0);
  // Floor of 1ms (not 5) so a background writer can poll tightly and reliably win
  // the lock in the brief window after the main thread releases — the main thread
  // can never wait, so the worker winning fast is how we avoid starving it.
  const pollMs = _durationMs(opts.pollMs ?? DEFAULT_POLL_MS, DEFAULT_POLL_MS, 1);
  const { now = Date.now, sleepSync = _sleepSync } = opts;
  const startedAt = now();
  const deadline = startedAt + timeoutMs;
  const canonical = _canonicalLockPath(lockPath);
  let contended = false;
  const held = globalState.locks.get(canonical);
  if (held) {
    held.depth += 1;
    return {
      waitedMs: 0,
      contended: false,
      release: () => {
        held.depth -= 1;
      },
    };
  }

  const handle = _lockHandle(lockPath, canonical, opts);
  // v1 parity (sqlite-write-lock-v1.js:621): a cached handle can outlive the directory it was
  // created in — packages/ctm/db.js keeps its per-domain opens by name across initDb()
  // calls — and the identity open below would then fail ENOENT and report a busy lock that names
  // nobody. mkdir on a directory that exists writes nothing, so the steady state is unchanged.
  try {
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  } catch {
    /* expected: a directory that cannot be created (EACCES/ENOTDIR/a removed temp root) is not a
       lock verdict — the identity open below reports the real error, and a live foreign holder is
       still attributed by the fence. */
  }
  _openLockResources(handle, lockPath);

  while (true) {
    if (_tryKernelLock(handle)) {
      if (_fence(handle, lockPath) === 'ok') {
        // Identity fields on the holder record — role/argv0/
        // purpose let a contended waiter (and /healthz) attribute WHO holds the lock,
        // not just that it's busy.
        const acquiredAtMs = now();
        _writeIdentity(handle, {
          pid: process.pid,
          thread_id: threadId,
          token: `${globalState.token}:${++handle.acquireSeq}`,
          created_at_ms: acquiredAtMs,
          acquiredAt: acquiredAtMs,
          // MEMDA_PROCESS_ROLE (not CTM_PROCESS_ROLE — the spec text names the
          // latter, but that's CTM's own foreign-owner marker, always unset for memda's
          // OWN daemon/workers; MEMDA_PROCESS_ROLE is the identity every legitimate
          // memda opener actually sets — see lib/live-data-role-guard.js's enumeration.
          // Also avoids a NEW raw CTM_* env read here, which the flag-read ratchet forbids).
          role: opts.role || process.env.MEMDA_PROCESS_ROLE || 'unknown',
          argv0: opts.argv0 || path.basename(process.argv[1] || ''),
          purpose: String(opts.purpose || opts.label || '').slice(0, 80),
          label: opts.label || '',
        });
        const entry = { depth: 1, lockPath, token: globalState.token };
        globalState.locks.set(canonical, entry);
        return {
          waitedMs: now() - startedAt,
          contended,
          // Release is COMMIT — never an unlink, never a record rewrite.
          release: () => {
            entry.depth -= 1;
            if (entry.depth > 0) return;
            globalState.locks.delete(canonical);
            handle.commit.run();
          },
        };
      }
      // A live foreign claim (an earlier-format process, or a directory) owns the path:
      // give the kernel lock back and wait like any other busy acquirer.
      handle.commit.run();
      contended = true;
    } else {
      contended = true;
    }
    // A FOREIGN (not-this-pid) holder at/beyond the incident
    // threshold gets exactly one incident record + /healthz projection. Both contended
    // branches end in the same busy error below, so both must attribute the holder the same
    // way: the record at the path is the identity of whoever is inside its hold,
    // and it is the only identity a live earlier-format claim has.
    const info = _readIdentity(lockPath);
    if (info && info.pid !== process.pid) {
      _maybeRecordForeignHold({ info }, opts);
    }
    const wait = _remainingWaitMs(deadline, pollMs, now());
    // No age-based stealing. A holder that is alive keeps the lock; the waiter
    // fails busy at its own deadline and the incident log is the escalation.
    if (wait < 0) throw _lockBusyError(lockPath, _readIdentity(lockPath));
    sleepSync(wait);
  }
}

function createSqliteWriteLock(lockPath, opts = {}) {
  let depth = 0;
  // Item 4: wall-clock start of the CURRENT outermost hold (0 when not held).
  // Unconditional — unlike heldStart below it is not gated on instrumentation, because
  // the budget must bound every hold, not just the instrumented ones.
  let holdStartedAt = 0;
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
  const inventoryEnabled = isMainThread && (
    opts.mainWriteInventory === true
    || typeof opts.mainWriteLogger === 'function'
    || process.env.CTM_MAIN_WRITE_INVENTORY === '1'
  );
  const mainWriteLogger = typeof opts.mainWriteLogger === 'function'
    ? opts.mainWriteLogger
    : (line) => console.warn(line);
  // Production escape-hatch for missed owner routing (db.js passes the
  // DB_OWNER_MUTATION_ACTIONS name set here — see db.js's _openDbConnection). Deliberately a
  // NAME set, not function references: wrapping the actual exported functions would replace
  // db.js's own exports, which breaks the "db exports are never replaced" invariant the
  // db-owner-client.js Proxy design relies on (see tests/main-write-owner-migration.test.js).
  // Matching by caller-hint FUNCTION NAME instead needs no wrapping at all.
  const ownerActionNames = opts.ownerMutationActionNames
    ? new Set(opts.ownerMutationActionNames)
    : null;
  const mainWriteEscapeWindowMs = Math.max(
    60000,
    Number(opts.mainWriteEscapeWindowMs ?? process.env.CTM_MAIN_WRITE_ESCAPE_WINDOW_MS) || 60 * 60 * 1000,
  );
  const recordMainWriteEscape = (fnName, callerHint, { shouldThrow = false } = {}) => {
    const escapeKey = `${fnName} ${callerHint}`;
    const now = Date.now();
    globalState.mainWriteEscapeCount += 1;
    let row = globalState.mainWriteEscapeBySite.get(escapeKey);
    if (!row) {
      if (globalState.mainWriteEscapeBySite.size >= 256) {
        const oldest = globalState.mainWriteEscapeBySite.keys().next().value;
        if (oldest !== undefined) globalState.mainWriteEscapeBySite.delete(oldest);
      }
      row = { label: fnName, caller: callerHint, count: 0, lastAt: 0 };
    } else {
      globalState.mainWriteEscapeBySite.delete(escapeKey);
    }
    row.count += 1;
    row.lastAt = now;
    globalState.mainWriteEscapeBySite.set(escapeKey, row);
    const lastEscapeAt = globalState.mainWriteEscapeLastAt.get(escapeKey) || 0;
    if (now - lastEscapeAt >= mainWriteEscapeWindowMs) {
      globalState.mainWriteEscapeLastAt.set(escapeKey, now);
      try { mainWriteLogger(`[main-write-escape] label=${fnName} caller=${callerHint}`); } catch {}
      if (globalState.mainWriteEscapeLastAt.size > 2000) globalState.mainWriteEscapeLastAt.clear();
    }
    if (shouldThrow) {
      const error = new Error(`Main-thread SQLite write escaped owner routing: label=${fnName} caller=${callerHint}`);
      error.code = 'CTM_MAIN_WRITE_ESCAPE';
      error.label = fnName;
      error.callerHint = callerHint;
      throw error;
    }
  };
  return function withSqliteWriteLock(fn, label = opts.label || '') {
    // Reentrant within the same connection: already inside a held write lock, so
    // no re-acquire and no event (the outer call owns the timing).
    // Item 4: this re-entry is the one preemption point a synchronous
    // better-sqlite3 transaction has — see _assertHoldWithinBudget.
    // opts.onAcquire is likewise NOT re-run here —
    // it already ran once when the OUTER call acquired the lock, and the schema
    // it guards cannot move again mid-hold (this process still holds the lock).
    if (depth > 0) {
      _assertHoldWithinBudget(holdStartedAt, label, opts);
      return fn();
    }
    // Only pay for the caller-hint capture when something will actually consume it — the
    // CTM_ASSERT_NO_MAIN_WRITES forbidden-write error, the inventory dedup key, an onEvent
    // consumer, or the escape-hatch check below. A write-lock instance with none of those
    // wired up now pays nothing (previously this ran unconditionally on every main-thread
    // write). db.js's primary connection always wires mainWriteInventory + onEvent, so this
    // branch doesn't change ITS frequency — see _mainWriteCallerHint's own comment for how the
    // per-call COST was cut instead.
    const assertModeArmed = isMainThread
      && process.env.CTM_ASSERT_NO_MAIN_WRITES === '1'
      && globalState.mainWriteEnforcement;
    const needsCallerHint = isMainThread && (onEvent || inventoryEnabled || assertModeArmed || ownerActionNames);
    const callerHint = needsCallerHint ? _mainWriteCallerHint() : '';
    const inventoryKey = `${label}\u0000${callerHint}`;
    const escapeFnName = String(callerHint || '').split('@')[0];
    const isMainWriteEscape = ownerActionNames && isMainThread && globalState.mainWriteEnforcement
      && escapeFnName && ownerActionNames.has(escapeFnName);
    if (isMainWriteEscape && String(process.env.CTM_MAIN_WRITE_ESCAPE_MODE || 'log').toLowerCase() === 'throw') {
      recordMainWriteEscape(escapeFnName, callerHint, { shouldThrow: true });
    }
    if (assertModeArmed && !_mainThreadWriteAllowed(label)) {
      const error = new Error(`Main-thread SQLite write forbidden: label=${label} caller=${callerHint}`);
      error.code = 'CTM_MAIN_THREAD_WRITE_FORBIDDEN';
      error.label = label;
      error.callerHint = callerHint;
      throw error;
    }
    const emit = (event) => {
      const enriched = { ...event, callerHint, mainThread: isMainThread };
      if (onEvent) {
        try { onEvent(enriched); } catch {}
      }
      if (inventoryEnabled && !globalState.mainWriteInventory.has(inventoryKey)) {
        globalState.mainWriteInventory.add(inventoryKey);
        try {
          mainWriteLogger(
            `[main-write] label=${label} caller=${callerHint} heldMs=${Number(event.heldMs) || 0} contended=${event.contended === true}`,
          );
        } catch {}
      }
      // An owner-routed action running on main AFTER enforcement is armed (owner routing
      // live, per server.js's setMainThreadWriteEnforcement(true)) is an ESCAPE — either a call
      // site imports `./db` directly (bypassing db-owner-client.js's Proxy) or a mutation is
      // missing from DB_OWNER_MUTATION_ACTIONS. The owner worker itself always runs off-main
      // (runDbOwnerMutationAction only executes there), so isMainThread + a caller-hint function
      // name in the owner set is sufficient — no wrapping needed. Rate-limited per (action,
      // caller) site, separate from the [main-write] inventory above (that logs once EVER per
      // boot; this needs to keep surfacing a LIVE regression, just not spam every write).
      if (isMainWriteEscape) {
        recordMainWriteEscape(escapeFnName, callerHint);
      }
    };
    depth += 1;
    let acquired = null;
    const waitStart = (onEvent || inventoryEnabled || ownerActionNames) ? Date.now() : 0;
    try {
      try {
        acquired = _acquire(lockPath, { ...opts, label });
      } catch (err) {
        // Surface contention to instrumentation even when the acquire fails fast
        // (e.g. main-thread 0ms timeout) so callers can see busy/starvation.
        if (onEvent || inventoryEnabled || ownerActionNames) {
          // Pass the busy error so instrumentation can attribute the lock HOLDER
          // (the error message carries the holder pid). Extra field; existing
          // consumers that ignore it are unaffected.
          emit({ label, waitedMs: Date.now() - waitStart, heldMs: 0, contended: true, acquired: false, error: err });
        }
        throw err;
      }
      holdStartedAt = typeof opts.now === 'function' ? opts.now() : Date.now();
      // An optional gate that runs the instant the lock is HELD but before the
      // wrapped write executes — the ONE point every write already passes through
      // (no second lock). A throw here aborts the write: release immediately, skip
      // the acquired:true instrumentation emit (the write never ran), and propagate.
      if (typeof opts.onAcquire === 'function') {
        try {
          opts.onAcquire();
        } catch (err) {
          holdStartedAt = 0;
          // If release() itself throws here, it must
          // not mask onAcquire's original error (e.g. BRAIN_SCHEMA_AHEAD) —
          // that is the one the caller needs to see and act on.
          try { acquired.release(); } catch { /* expected: a release failure while already unwinding an onAcquire rejection must not shadow that rejection — the lock's own staleness/holder-death detection is the backstop for a lock that never got released here */ }
          throw err;
        }
      }
      const instrumentHold = onEvent || inventoryEnabled || ownerActionNames;
      const heldStart = instrumentHold ? Date.now() : 0;
      const heldCpuStart = instrumentHold ? process.cpuUsage() : null;
      try {
        return fn();
      } finally {
        holdStartedAt = 0;
        try { acquired.release(); } finally {
          if (instrumentHold) {
            const heldCpu = process.cpuUsage(heldCpuStart);
            emit({
              label,
              waitedMs: acquired.waitedMs,
              heldMs: Date.now() - heldStart,
              cpuHeldMs: (Number(heldCpu.user || 0) + Number(heldCpu.system || 0)) / 1000,
              contended: acquired.contended,
              acquired: true,
            });
          }
        }
      }
    } finally {
      depth -= 1;
    }
  };
}

function isLikelyWriteSql(sql) {
  return WRITE_SQL_RE.test(_stripLeadingSqlComments(sql));
}

function isLikelyWritePragma(pragma) {
  const text = _stripLeadingSqlComments(pragma);
  if (/^\s*PRAGMA\b/i.test(text)) return WRITE_PRAGMA_RE.test(text.replace(/^\s*PRAGMA\b/i, ''));
  return WRITE_PRAGMA_RE.test(text);
}

function containsLikelyWriteSql(sql) {
  return String(sql || '')
    .split(';')
    .some((statement) => {
      const text = _stripLeadingSqlComments(statement);
      if (!text) return false;
      return isLikelyWriteSql(text) || isLikelyWritePragma(text);
    });
}

// One-pass boot sweep for a single lock file: crashed processes leave their record
// behind forever otherwise (nothing else ever revisits a lock path once no writer
// contends for it). Only ever removes a record whose holder pid is provably dead
// (ESRCH via _pidAlive) — a live holder, or a record we can't parse/attribute, is left
// alone. Protocol-agnostic: a dead v2 process's record is removed too, and any live v2
// holder of that path adopts the new inode on its next acquire. The re-inspect
// before the unlink is the race guard that replaces _unlinkIfUnchanged; this never
// touches `${lockPath}.mutex`. Safe to call repeatedly (idempotent) and safe under a
// real concurrent acquirer.
function _bootSweepLockFile(lockPath, logger = console) {
  const pid = _readIdentity(lockPath)?.pid;
  if (pid == null || _pidAlive(pid)) return false;
  // Re-inspect: the record may have been replaced (a new writer, another sweep) since
  // the read above — only remove the very record whose dead pid we proved.
  if (Number(_readIdentity(lockPath)?.pid) !== Number(pid)) return false;
  try {
    fs.unlinkSync(lockPath);
  } catch (error) {
    return error?.code === 'ENOENT';
  }
  if (logger && typeof logger.warn === 'function') {
    try {
      logger.warn(`[sqlite-write-lock] boot sweep removed stale lock (dead pid=${pid}): ${lockPath}`);
    } catch {
      /* expected: this only narrates a removal that already succeeded on the line above;
         a logger.warn that throws (e.g. a caller-supplied logger with a bug) must not turn
         an already-successful boot sweep into a startup failure */
    }
  }
  return true;
}

function lockBootSweepEnabled(env = process.env) {
  return String(env.MEMDA_LOCK_BOOT_SWEEP ?? '1') !== '0';
}

// Test seam only: tests that call createSqliteWriteLock directly have no wrapped
// db.close() to release the handle through, so they call this in after().
function closeSqliteWriteLocksForTests() {
  const entries = [...globalState.lockDbs.entries()];
  globalState.lockDbs.clear();
  for (const [canonical, handle] of entries) {
    if (handle.db && handle.db.inTransaction) {
      throw new Error(`closeSqliteWriteLocksForTests: lock DB still in a transaction: ${canonical}`);
    }
    _closeHandleResources(handle);
  }
}

function installSqliteWriteLock(db, dbPath, opts = {}) {
  if (!db || db.__sqliteWriteLockInstalled) return db;
  const lockPath = opts.lockPath || `${dbPath}.write-lock`;
  if (lockBootSweepEnabled(process.env)) {
    try {
      _bootSweepLockFile(lockPath, opts.logger || console);
    } catch {
      /* expected: a record the sweep can't remove is left for the acquire-time fence to
         handle instead — a thrown error here (e.g. an unreadable lock dir) must fall
         through to that same path rather than abort DB install */
    }
  }
  // One handle per (thread, lock path), refcounted per wrapped connection and
  // released by the LAST db.close(). The lock DB comes from the constructor of the
  // connection being wrapped.
  const canonical = _canonicalLockPath(lockPath);
  _retainHandle(_lockHandle(lockPath, canonical, { ...opts, Database: db.constructor }));
  if (typeof db.close === 'function') {
    const originalClose = db.close.bind(db);
    db.close = (...a) => {
      const result = originalClose(...a);
      _releaseHandle(canonical);
      return result;
    };
  }
  const upstreamOnEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
  let eventSequence = 0;
  let lastEvent = null;
  const lockOptions = upstreamOnEvent
    ? {
      ...opts,
      onEvent(event) {
        eventSequence += 1;
        lastEvent = { ...event, sequence: eventSequence };
        upstreamOnEvent(event);
      },
    }
    : opts;
  const withLock = createSqliteWriteLock(lockPath, lockOptions);

  const originalPrepare = db.prepare.bind(db);
  db.prepare = function prepareWithWriteLock(sql, ...args) {
    const stmt = originalPrepare(sql, ...args);
    if (!isLikelyWriteSql(sql) || typeof stmt.run !== 'function') return stmt;
    const originalRun = stmt.run.bind(stmt);
    stmt.run = (...runArgs) => withLock(() => originalRun(...runArgs), 'statement');
    return stmt;
  };

  const originalExec = db.exec.bind(db);
  db.exec = function execWithWriteLock(sql, ...args) {
    if (!containsLikelyWriteSql(sql)) return originalExec(sql, ...args);
    return withLock(() => originalExec(sql, ...args), 'exec');
  };

  const originalPragma = db.pragma.bind(db);
  db.pragma = function pragmaWithWriteLock(pragma, ...args) {
    if (!isLikelyWritePragma(pragma)) return originalPragma(pragma, ...args);
    return withLock(() => originalPragma(pragma, ...args), 'pragma');
  };

  const originalTransaction = db.transaction.bind(db);
  db.transaction = function transactionWithWriteLock(fn) {
    const txn = originalTransaction(fn);
    const wrap = (call, label) => (...args) => withLock(() => call(...args), label);
    const wrapped = wrap(txn, 'transaction');
    for (const mode of ['default', 'deferred', 'immediate', 'exclusive']) {
      if (typeof txn[mode] === 'function') wrapped[mode] = wrap(txn[mode].bind(txn), `transaction:${mode}`);
    }
    return wrapped;
  };

  Object.defineProperty(db, '__sqliteWriteLockInstalled', { value: true });
  Object.defineProperty(db, '__sqliteWriteLockPath', { value: lockPath });
  if (upstreamOnEvent) {
    Object.defineProperty(db, '__sqliteWriteLockEventSnapshot', {
      configurable: true,
      value: () => (lastEvent ? { ...lastEvent } : { sequence: 0 }),
    });
  }
  return db;
}

module.exports = {
  createSqliteWriteLock,
  containsLikelyWriteSql,
  getMainThreadWritePolicyStateForTests,
  getMainThreadWriteEscapeStats,
  installSqliteWriteLock,
  isLikelyWritePragma,
  isLikelyWriteSql,
  resetMainThreadWritePolicyForTests,
  retryOnWriteLockBusy,
  setMainThreadWriteEnforcement,
  withMainThreadWriteAllowance,
  MAIN_THREAD_WRITE_ALLOWANCE_POLICIES,
  lockBootSweepEnabled,
  // Foreign-hold incident + /healthz projection.
  WRITE_LOCK_FOREIGN_HOLD_INCIDENT_MS,
  getWriteLockStatus,
  // Item 4: holder-side hold budget.
  WRITE_LOCK_HOLD_BUDGET_MS,
  suspendWriteLockHoldBudget,
  // Test seams: internal, hermetic-tests-only. Not part of the public API.
  _remainingWaitMsForTests: _remainingWaitMs,
  _bootSweepLockFileForTests: _bootSweepLockFile,
  // Direct createSqliteWriteLock callers (no wrapped db.close) release here.
  closeSqliteWriteLocksForTests,
  _currentLockTokenForTests: () => globalState.token,
  _resetWriteLockForeignHoldForTests,
};
