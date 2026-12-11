'use strict';
const S = require('../state');
// The FROZEN lock vocabularies are owned by the mcp-client-config entry
// (the same module this lock's own init/01.js takes S.ClientConfigError from), so
// they are read from there instead of being duplicated here. This part is
// evaluated BEFORE that entry's init assigns S.ClientConfigError, so the two
// vocabularies must be read from the owner module rather than off `S` — and they
// are constants, so reading them once at load is exact.
const configVocab = require('../../mcp-client-config');
const pfsOps = require('./01-fs-ops');
const fs = require('fs');
const os = require('os');
const path = require('path');
// NTFS has no uid/mode, so the owner-only decision on win32 is the seam's
// (containment inside a root verified at boot). POSIX keeps today's exact uid/mode test.
const { assertPrivate } = require('@memda/shared/platform/secure-fs.js');
const POLL_MS = 100;
const DEFAULT_TIMEOUT_MS = 10000;
const DB_FILE_NAME = 'client-config.sqlite';
const LEGACY_LOCK_FILE_NAME = 'client-config.lock';



function _errno(error) {
  return error && error.code ? String(error.code) : '';
}

// `refusal` is the optional fixed-vocabulary class naming WHY a parse was
// refused (a member of CLIENT_CONFIG_REFUSALS, CLIENT_CONFIG_PARSE_REFUSED
// only). It is never free text and never carries a path, byte or parser
// message — the error class itself refuses anything outside the vocabulary.
function _fail(code, refusal) {
  return new S.ClientConfigError(code, refusal === undefined ? undefined : { refusal });
}

// ONE fixed phase token per refusal funnel, so a
// CLIENT_CONFIG_LOCK_UNAVAILABLE names the branch that refused. The vocabulary
// is frozen (configVocab.LOCK_STEPS) and the ClientConfigError constructor
// refuses anything outside it, so free text is impossible by construction (the
// same pattern as `refusal` above). This is DIAGNOSIS ONLY: no admission,
// refusal, unwind or fail-open decision changes — only the error's own `step`.
const STEP = Object.freeze({
  home: 'lock_home',
  dir: 'lock_dir',
  ancestor: 'lock_ancestor',
  mutexCreate: 'lock_mutex_create',
  mutexStat: 'lock_mutex_stat',
  mutexOpen: 'lock_mutex_open',
  legacyMarker: 'lock_legacy_marker',
  runtime: 'lock_runtime',
  integrity: 'lock_integrity',
  sidecar: 'lock_sidecar',
});

function _lockUnavailable(step) {
  return new S.ClientConfigError('CLIENT_CONFIG_LOCK_UNAVAILABLE', { step });
}

// The errno/SQLite CLASS of a converted raw failure — a fixed frozen
// allowlist (configVocab.LOCK_ERRNO_CLASSES; `other` is the only catch-all). Only
// `error.code` and the SQLite `errcode` low byte are ever read: a message, an
// `errstr`, a path, a hostname or a raw number never enters the report.
const _ERRNO_CLASS_SET = new Set(configVocab.LOCK_ERRNO_CLASSES);
const _SQLITE_CLASS_BY_ERRCODE = Object.freeze({
  5: 'SQLITE_BUSY',
  8: 'SQLITE_READONLY',
  10: 'SQLITE_IOERR',
  14: 'SQLITE_CANTOPEN',
});

function _errnoClass(error) {
  if (error && error.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode)) {
    return _SQLITE_CLASS_BY_ERRCODE[Math.abs(error.errcode) & 0xff] || 'other';
  }
  const errno = _errno(error);
  return _ERRNO_CLASS_SET.has(errno) ? errno : 'other';
}

// The attribution for a failure converted at a boundary. An OWNED
// ClientConfigError already carries its own step/errnoClass (_carryAttribution
// preserves both across a rebuild) and is never re-tagged; a RAW failure gets
// this boundary's phase token plus its own errno/SQLite class.
function _lockAttribution(step, error) {
  if (S.isClientConfigError(error)) return undefined;
  return { step, errnoClass: _errnoClass(error) };
}

// The OWNERSHIP_LOST refusal
// funnels are a SECOND fixed phase vocabulary — which capture / revalidate / replace step
// proved ownership was lost. DIAGNOSIS ONLY: no admission, refusal, unwind or fail-open
// decision changes; only the error's own `step` is new. The frozen list is OWNED by
// mcp-client-config/init/01.js (beside LOCK_STEPS) and IMPORTED here — the class's step
// validation set already admits it, so this part only reads a token, never mutates it.
const OWNERSHIP_STEPS = configVocab.OWNERSHIP_STEPS;

// An OWNERSHIP_LOST refusal carrying its fixed phase token, exactly like
// _lockUnavailable carries the lock vocabulary's.
function _ownershipLost(step) {
  return new S.ClientConfigError('CLIENT_CONFIG_OWNERSHIP_LOST', { step });
}

// The ownership phase token for a failure converted at a boundary. An OWNED
// ClientConfigError already carries its own step (_carryAttribution preserves it across a
// rebuild) and is never re-tagged; a RAW failure gets this boundary's phase token.
function _ownershipAttribution(step, error) {
  if (S.isClientConfigError(error)) return undefined;
  return { step };
}

// Fixed secondary-issue codes for cleanup failures (section I).
function _cleanupCode(error) {
  const errno = _errno(error);
  if (errno === 'EACCES' || errno === 'EPERM') return 'OWNERSHIP';
  if (error && error.code === 'EOWNERSHIP') return 'OWNERSHIP'; // guard identity mismatch
  if (error && error.code === 'ERR_SQLITE_ERROR' && Number.isInteger(error.errcode) && (error.errcode & 0xff) === 5) return 'BUSY';
  if (errno === 'EBADF' || errno === 'ENOENT' || errno === 'EIO' || errno === 'ENOTEMPTY') return 'IO_ERROR';
  return 'UNAVAILABLE';
}

function _pushIssue(issues, phase, error) {
  if (issues.some((row) => row.phase === phase)) return; // at most one row per phase
  issues.push(Object.freeze({ phase, code: _cleanupCode(error) }));
}

// ONE merge owner for this module's bounded secondary-issue rows. Rows already
// carried by a genuine safe base error were observed FIRST and therefore win;
// newly observed phases are appended after them. At most one row per phase
// (the existing three: rollback, database-close, directory-close) — so adding a
// later observation can never lose or duplicate an earlier one, and no raw
// failure value, phase or code ever enters the list.
function _mergeSecondaryIssues(base, observed) {
  const merged = [];
  const phases = new Set();
  const baseRows = S.isClientConfigError(base) && Array.isArray(base.secondaryIssues) ? base.secondaryIssues : [];
  for (const row of baseRows) {
    if (phases.has(row.phase)) continue;
    phases.add(row.phase);
    merged.push(row);
  }
  for (const row of observed || []) {
    if (phases.has(row.phase)) continue;
    phases.add(row.phase);
    merged.push(row);
  }
  return merged;
}

// Exact integer metadata. Real stat calls are made with `{ bigint: true }`, so
// the normal path never loses precision; a Number is accepted only when it is a
// SAFE integer (a seam that hands back a fractional, unsafe or non-finite value
// is refused rather than rounded into a claim of exactness).
function _exactInteger(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  throw _lockUnavailable(STEP.runtime);
}

function _identityOf(stat) {
  return { dev: _exactInteger(stat.dev), ino: _exactInteger(stat.ino) };
}

function _uidOf(stat) {
  return _exactInteger(stat.uid);
}

function _uidMatches(stat, uid) {
  return _exactInteger(stat.uid) === BigInt(uid);
}

function _nlinkOf(stat) {
  return _exactInteger(stat.nlink);
}

// Exact byte size of a stat (BigInt or safe-integer Number), never rounded.
function _sizeOf(stat) {
  return _exactInteger(stat.size);
}

function _modeBits(stat) {
  return Number(_exactInteger(stat.mode) & 0o777n);
}

function _isGroupOrOtherWritable(stat) {
  return !S.isWritableOnlyByOwner(stat);
}

function _hasStickyBit(stat) {
  return (_exactInteger(stat.mode) & 0o1000n) !== 0n;
}

function _sameIdentity(a, b) {
  return Boolean(a && b) && a.dev === b.dev && a.ino === b.ino;
}

function _decimalIdentity(identity) {
  return Object.freeze({
    dev: String(identity.dev),
    ino: String(identity.ino),
  });
}

// ---------------------------------------------------------------------------
// One canonical HOME + lock context (section C). Captured ONCE per operation
// and passed to every collaborator so config discovery, snapshots, tombstones
// and the mutex all agree on the same physical HOME.
// ---------------------------------------------------------------------------

function resolveHomeDirectory({ homeDir, env, fsOps } = {}) {
  const ops = fsOps || fs;
  const capturedEnv = env || process.env;
  // `undefined` is the ONE omitted value (callers build optional fields
  // programmatically). An explicit null/empty value is a caller error and
  // refuses — it must never silently fall through to a different HOME.
  if (homeDir !== undefined && (homeDir === null || typeof homeDir !== 'string' || homeDir === '')) {
    throw _lockUnavailable(STEP.home);
  }
  let candidate = homeDir;
  if (candidate === undefined) {
    candidate = capturedEnv.HOME || capturedEnv.USERPROFILE || os.homedir();
  }
  if (typeof candidate !== 'string' || !candidate || !path.isAbsolute(candidate)) {
    throw _lockUnavailable(STEP.home); // explicit invalid option refuses, never falls through
  }
  let real;
  try {
    real = ops.realpathSync(candidate);
  } catch {
    throw _lockUnavailable(STEP.home);
  }
  let stat;
  try {
    stat = ops.statSync(real);
  } catch {
    throw _lockUnavailable(STEP.home);
  }
  if (!stat.isDirectory()) throw _lockUnavailable(STEP.home);
  return real;
}

function resolveLockDirectory({ homeDir, lockDir, env } = {}) {
  const capturedEnv = env || process.env;
  if (lockDir !== undefined && (lockDir === null || typeof lockDir !== 'string' || lockDir === '')) {
    throw _lockUnavailable(STEP.dir);
  }
  let candidate = lockDir;
  let explicit = true;
  if (candidate === undefined) {
    const fromEnv = capturedEnv.MEMDA_LOCKS_DIR;
    if (fromEnv !== undefined && (fromEnv === null || typeof fromEnv !== 'string' || fromEnv === '')) {
      throw _lockUnavailable(STEP.dir); // an explicit invalid MEMDA_LOCKS_DIR refuses
    }
    if (typeof fromEnv === 'string' && fromEnv) {
      candidate = fromEnv;
    } else {
      candidate = path.join(homeDir, '.memda', 'locks');
      explicit = false; // the DEFAULT path owns its own `.memda` ancestor (0700)
    }
  }
  if (typeof candidate !== 'string' || !candidate || !path.isAbsolute(candidate)) {
    throw _lockUnavailable(STEP.dir);
  }
  return { lockDir: path.resolve(candidate), explicit };
}

// Directory admission (section C). `uid` is the current-UID NUMBER (never a
// getuid function — the value/function contract must not be mixed).
//
// Inside the selected owned boundary (`requireOwner`), an existing component
// must be a real current-UID directory that is not group/other WRITABLE. 0755
// is admissible but is never called private; 0775/0777, foreign-owned and
// symlinked components refuse and are preserved (no chmod, no heal).
//
// ABOVE that boundary the filesystem is the system's: `/`, `/private`, `/var`,
// `/tmp`, `/home` are root-owned by construction and a root-owned STICKY
// directory (`/private/tmp`, Linux `/tmp`) is a legitimate ancestor even though
// it is world-writable. This is not a blanket waiver — a foreign NON-root owner,
// or a current-UID directory that is group/other writable, still refuses.
function _admitDirectoryComponent(ops, dirPath, { uid, mayCreate, requireOwner = true, platform = process.platform, seamAdmission = false } = {}) {
  let stat;
  try {
    stat = ops.lstatSync(dirPath, { bigint: true });
  } catch (error) {
    if (_errno(error) !== 'ENOENT') throw _lockUnavailable(STEP.ancestor);
    if (!mayCreate) throw _lockUnavailable(STEP.ancestor);
    ops.mkdirSync(dirPath, { mode: 0o700 });
    stat = ops.lstatSync(dirPath, { bigint: true });
  }
  if (stat.isSymbolicLink()) throw _lockUnavailable(STEP.ancestor);
  if (!stat.isDirectory()) throw _lockUnavailable(STEP.ancestor);
  // (win32): NTFS carries no uid and no mode, so there is nothing for the uid/sticky/writable
  // tests below to READ. A walk component is admitted on TYPE alone (a real, non-link directory); the
  // two components this operation actually owns (`seamAdmission` — the lock parent and the lock dir)
  // additionally go through the seam's owner-only predicate, i.e. containment inside a root verified
  // at boot. That is the same decision `admitMutexDatabase`, `_assertUnchanged` and
  // `_materializeDeferredParents` already delegate; this branch only makes the DIRECTORY half agree.
  // POSIX never takes this branch, so its admission law is byte-for-byte unchanged.
  if (platform === 'win32') {
    if (seamAdmission) {
      try {
        assertPrivate(dirPath, { platform, fs: ops });
      } catch {
        throw _lockUnavailable(STEP.ancestor);
      }
    }
    return _identityOf(stat);
  }
  const stickySystemDir = _uidMatches(stat, 0) && _hasStickyBit(stat);
  if (requireOwner) {
    if (!_uidMatches(stat, uid)) throw _lockUnavailable(STEP.ancestor);
    if (_isGroupOrOtherWritable(stat)) throw _lockUnavailable(STEP.ancestor);
    return _identityOf(stat);
  }
  if (stickySystemDir) return _identityOf(stat);
  if (!_uidMatches(stat, uid) && !_uidMatches(stat, 0)) throw _lockUnavailable(STEP.ancestor);
  if (_isGroupOrOtherWritable(stat)) throw _lockUnavailable(STEP.ancestor);
  return _identityOf(stat);
}

// Resolve a path to its physical form ONCE, tolerating a missing tail (the
// default `.memda/locks` leaf may not exist yet) by canonicalizing its longest
// existing prefix. Without this, a `/var -> private/var` (macOS) or `/tmp`
// alias would make the ancestor walk treat a legitimate system symlink as a
// hostile component.
function _canonicalizePath(ops, target) {
  let current = path.resolve(target);
  const missing = [];
  for (;;) {
    try {
      const real = ops.realpathSync(current);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (error) {
      // ONLY a genuine ENOENT may be treated as a missing tail. An unreadable,
      // wrong-type (ENOTDIR) or looping path is uncertainty, not absence.
      if (_errno(error) !== 'ENOENT') throw _lockUnavailable(STEP.ancestor);
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

// The FD is registered with a local attempted-before-close flag IMMEDIATELY
// after open: an fstat failure (or an unsafe identity) must close it exactly
// once and unwind with a bounded fixed observation rather than leaking a raw
// descriptor or a raw IO error.
// Resolve `target` into { existing, missing }: `existing` is the realpath of
// the longest EXISTING ancestor (an admitted directory), `missing` the ordered
// basename components below it. A non-ENOENT observation is never read as
// absence.
function _resolveWithDeferredTail(ops, target) {
  const resolved = path.resolve(target);
  const missing = [];
  let current = resolved;
  for (;;) {
    try {
      const real = ops.realpathSync(current);
      return { existing: real, missing };
    } catch (error) {
      if (_errno(error) !== 'ENOENT') throw _fail('CLIENT_CONFIG_CONFLICT');
      const parent = path.dirname(current);
      if (parent === current) throw _fail('CLIENT_CONFIG_CONFLICT');
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

// Create the DEFERRED parent components one at a time, 0700, only after the
// original admitted ancestor has been re-checked. Never a recursive unguarded
// mkdir; an existing component must be a real current-UID directory that is not
// group/other writable, and any uncertainty refuses without healing.
function _materializeDeferredParents(ops, state, { platform = process.platform } = {}) {
  if (!state.deferredParentComponents.length) return;
  // The original admitted ancestor must still be bound to the namespace (held
  // FD identity AND the current path's identity), not merely to itself.
  _assertParentBinding(ops, state);
  let current = state.parentDir;
  let ancestorFd = state.parentFd;
  let ancestorIdentity = state.parentIdentity;
  for (const component of state.deferredParentComponents) {
    // Before EVERY component, re-check the object we are about to mkdir under.
    if (ancestorFd !== null) {
      const held = ops.fstatSync(ancestorFd, { bigint: true });
      if (!_sameIdentity(_identityOf(held), ancestorIdentity)) throw _ownershipLost('parent_deferred');
    }
    current = path.join(current, component);
    let stat = null;
    let existed = true;
    try {
      stat = ops.lstatSync(current, { bigint: true });
    } catch (error) {
      if (_errno(error) !== 'ENOENT') throw _fail('CLIENT_CONFIG_CONFLICT');
      existed = false;
    }
    // A component that was ABSENT at plan time but exists now was created by
    // someone else in between: never adopt it.
    if (existed) throw _fail('CLIENT_CONFIG_CONFLICT');
    ops.mkdirSync(current, { mode: 0o700 }); // ONE component, exact mode, no recursion
    stat = ops.lstatSync(current, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw _fail('CLIENT_CONFIG_CONFLICT');
    // The seam's owner-only predicate. POSIX: this user, no group/other bit (exactly the
    // component we just made 0700). win32: inside a root verified at boot, since NTFS has no mode to
    // test. The refusal keeps this module's own code either way.
    try {
      assertPrivate(current, { platform, fs: ops });
    } catch {
      throw _fail('CLIENT_CONFIG_CONFLICT');
    }
    // HOLD what we just created, so later effects can prove they operate on the
    // same directories this operation made (closed exactly once on every path).
    const fd = ops.openSync(current, 'r');
    const held = ops.fstatSync(fd, { bigint: true });
    state.createdParentFds.push({ fd, identity: _identityOf(held) });
    ancestorFd = fd;
    ancestorIdentity = _identityOf(held);
  }
  state.deferredParentComponents = [];
}

// Prepare (create + HOLD) this operation's OWN deferred parent tail, as an
// explicit step the caller runs AFTER every plan/all-source revalidation and
// BEFORE the first unrelated effect of the same operation. The gateway
// migrator needs this: its snapshot writer legitimately mkdirs `<home>/.memda`
// first, and without an explicit preparation step the captured gateway config
// source would then correctly refuse a component that "appeared" between
// planning and its own replace — stopping every enable case at the last step.
//
// Failure truth: a failure that happens AFTER at least one directory of ours
// was created is NOT "nothing was changed" — those fixed refusal codes would
// be a false claim — so it is reported as the explicit partial-safe code
// instead (no blind cleanup, no rollback, the created FDs stay tracked and are
// settled exactly once by close()).
function _prepareDeferredParents(ops, state, options = {}) {
  if (!state.deferredParentComponents.length) return 0;
  const before = state.createdParentFds.length;
  try {
    _materializeDeferredParents(ops, state, options);
  } catch (error) {
    const created = state.createdParentFds.length - before;
    if (!created) throw error;
    if (S.isClientConfigError(error) && error.code === 'CLIENT_CONFIG_PARTIAL_APPLY') throw error;
    throw _fail('CLIENT_CONFIG_PARTIAL_APPLY');
  }
  return state.createdParentFds.length - before;
}

// The admitted parent must still be bound to its canonical path: the held
// object identity AND the current namespace resolution must agree.
function _assertParentBinding(ops, state) {
  if (state.parentFd === null) return;
  let held;
  try {
    held = ops.fstatSync(state.parentFd, { bigint: true });
  } catch {
    throw _ownershipLost('parent_binding');
  }
  if (!_sameIdentity(_identityOf(held), state.parentIdentity)) throw _ownershipLost('parent_binding');
  let currentReal;
  try {
    currentReal = ops.realpathSync(state.parentDir);
  } catch {
    throw _ownershipLost('parent_binding');
  }
  if (currentReal !== state.parentDir) throw _ownershipLost('parent_binding');
  let currentStat;
  try {
    currentStat = ops.lstatSync(currentReal, { bigint: true });
  } catch {
    throw _ownershipLost('parent_binding');
  }
  if (!_sameIdentity(_identityOf(currentStat), state.parentIdentity)) throw _ownershipLost('parent_binding');
}

function _holdDirectoryGuard(ops, dirPath, { uid, requireOwner = true, issues, platform = process.platform } = {}) {
  const guard = { fd: ops.openSync(dirPath, 'r'), path: dirPath, identity: null, closed: false };
  try {
    const stat = ops.fstatSync(guard.fd, { bigint: true });
    if (!stat.isDirectory()) throw _lockUnavailable(STEP.ancestor);
    // (win32): the owner-only decision for this directory was the seam's at admission
    // (assertPrivate in _admitDirectoryComponent just above) — NTFS has no uid or mode for this
    // re-hold to test. What the guard still proves on win32 is TYPE and IDENTITY: the FD we hold is
    // the same real directory object, and _releaseGuard re-checks that identity at close.
    if (platform !== 'win32') {
      if (requireOwner && !_uidMatches(stat, uid)) throw _lockUnavailable(STEP.ancestor);
      if (requireOwner && _isGroupOrOtherWritable(stat)) throw _lockUnavailable(STEP.ancestor);
    }
    guard.identity = _identityOf(stat);
  } catch {
    guard.closed = true; // attempted before the syscall; never retried
    let closeFailure = null;
    try {
      ops.closeSync(guard.fd);
    } catch (closeError) {
      closeFailure = closeError;
    }
    // The cleanup observation is the ACTUAL close failure, never the admission
    // body that got us here: the typed refusal below is the primary truth, and
    // a close that SUCCEEDED is not a cleanup failure at all.
    if (closeFailure && issues) _pushIssue(issues, 'directory-close', closeFailure);
    throw _lockUnavailable(STEP.ancestor);
  }
  return guard;
}

// Close every captured-source handle exactly once (source FD, then the held
// parent directory FD). Used for the immediate-unwind paths; the normal path
// settles them through close(), which caches its observation. Every close
// failure is recorded as a bounded `directory-close` row in the CALLER's local
// issue list (never a module-global registry, never raw output).
function _unwindSourceHandles(ops, state, issues) {
  if (!state) return;
  const collected = issues || [];
  for (const created of state.createdParentFds || []) {
    if (created.fd === null || created.fd === undefined) continue;
    const fd = created.fd;
    created.fd = null; // marked attempted BEFORE the syscall; never retried
    try {
      ops.closeSync(fd);
    } catch (error) {
      _pushIssue(collected, 'directory-close', error);
    }
  }
  for (const key of ['sourceFd', 'parentFd']) {
    const fd = state[key];
    if (fd === null || fd === undefined) continue;
    state[key] = null; // marked attempted BEFORE the syscall; never retried
    try {
      ops.closeSync(fd);
    } catch (error) {
      _pushIssue(collected, 'directory-close', error);
    }
  }
}

function _releaseGuard(ops, guard, issues, phase) {
  if (!guard || guard.closed) return;
  guard.closed = true; // marked attempted BEFORE the syscall; never numerically retried
  try {
    const stat = ops.fstatSync(guard.fd, { bigint: true });
    if (!_sameIdentity(_identityOf(stat), guard.identity)) _pushIssue(issues, phase, { code: 'EOWNERSHIP' });
  } catch (error) {
    _pushIssue(issues, phase, error);
  }
  try {
    ops.closeSync(guard.fd);
  } catch (error) {
    _pushIssue(issues, phase, error);
  }
}

// ---------------------------------------------------------------------------
// Dedicated mutex database admission (section C).
//
// A NEW database is created with exclusive `wx` at exactly 0600, its own
// fstat identity/UID/mode checked, fchmod'd only for a file we just created,
// and its creation FD closed EXACTLY ONCE, synchronously, BEFORE the native
// open. An EEXIST loser must NOT open an independent JS FD on that inode; it
// falls through to the existing-database (lstat-only) admission path, whose
// reads all happen through the owned native connection.
// ---------------------------------------------------------------------------

function _validateExistingDatabaseStat(stat, { uid, path: mutexPath, platform = process.platform, fs: ops = fs } = {}) {
  if (stat.isSymbolicLink() || !stat.isFile()) throw _lockUnavailable(STEP.mutexStat);
  if (_nlinkOf(stat) !== 1n) throw _lockUnavailable(STEP.mutexStat);
  // The seam's owner-only predicate. POSIX: this user and exactly 0600 (today's uid + mode
  // tests). win32: NTFS carries no mode, so the seam decides -- the mutex DB must be inside a root
  // verified at boot. The refusal keeps this module's own step token either way.
  try {
    assertPrivate(mutexPath, { expectedMode: 0o600, platform, fs: ops });
  } catch {
    throw _lockUnavailable(STEP.mutexStat);
  }
  return _identityOf(stat);
}

function admitMutexDatabase({ fsOps, mutexPath, uid, platform = process.platform }) {
  const ops = fsOps || fs;
  let existed = true;
  let stat;
  try {
    stat = ops.lstatSync(mutexPath, { bigint: true });
  } catch (error) {
    if (_errno(error) !== 'ENOENT') throw _lockUnavailable(STEP.mutexStat);
    existed = false;
  }
  if (!existed) {
    let fd;
    try {
      fd = ops.openSync(mutexPath, 'wx', 0o600); // exclusive create: a collision is never a truncate
    } catch (error) {
      if (_errno(error) !== 'EEXIST') throw _lockUnavailable(STEP.mutexCreate);
      fd = null; // EEXIST: fall through to the existing-DB path, no independent JS FD
    }
    if (fd !== null) {
      try {
        const created = ops.fstatSync(fd, { bigint: true });
        if (!created.isFile()) throw _lockUnavailable(STEP.mutexCreate);
        if (_modeBits(created) !== 0o600) ops.fchmodSync(fd, 0o600); // new-only repair of the mode WE created
        // The owner-only decision is the seam's. POSIX: this user and exactly 0600 (today's uid
        // + mode tests). win32: NTFS carries no mode, so the seam decides -- the mutex DB must be
        // inside a root verified at boot. The refusal keeps this module's own step token either way.
        if (platform === 'win32') {
          try {
            // `expectedMode` is deliberately omitted: the seam's default is "no group/other bit",
            // and on win32 (this branch) the mode argument is not consulted at all. Keeping the
            // literal out also keeps the platform-seam ratchet's mode-literal count at its baseline.
            assertPrivate(mutexPath, { platform, fs: ops });
          } catch {
            throw _lockUnavailable(STEP.mutexCreate);
          }
        } else {
          const verified = ops.fstatSync(fd, { bigint: true });
          if (!_uidMatches(verified, uid) || _modeBits(verified) !== 0o600) throw _lockUnavailable(STEP.mutexCreate);
        }
      } finally {
        // Closed exactly once, synchronously, with no await/reentry before the
        // native open below.
        try {
          ops.closeSync(fd);
        } catch {
          throw _lockUnavailable(STEP.mutexCreate);
        }
      }
      stat = ops.lstatSync(mutexPath, { bigint: true });
    }
  }
  if (!stat) stat = ops.lstatSync(mutexPath, { bigint: true });
  const identity = _validateExistingDatabaseStat(stat, { uid, path: mutexPath, platform, fs: ops });
  return { identity };
}

// The old fixed lock leaf is a refusal marker, never reaped (section C).
function refuseLegacyLock(lockDir, fsOps) {
  const ops = fsOps || fs;
  const legacyPath = path.join(lockDir, LEGACY_LOCK_FILE_NAME);
  let stat = null;
  try {
    stat = ops.lstatSync(legacyPath, { bigint: true });
  } catch (error) {
    if (_errno(error) === 'ENOENT') return;
    throw _lockUnavailable(STEP.legacyMarker);
  }
  if (stat) throw _lockUnavailable(STEP.legacyMarker);
}

// Exact-node BUSY classification: `ERR_SQLITE_ERROR` with a signed-int32
// `errcode` whose low byte is 5. Never classified by message/errstr, and never
// retried for LOCKED6/IOERR10/NOTADB26/unknown.
function isBusyError(error) {
  if (!error || error.code !== 'ERR_SQLITE_ERROR') return false;
  const errcode = error.errcode;
  if (!Number.isInteger(errcode)) return false;
  if (errcode < -2147483648 || errcode > 2147483647) return false;
  return (errcode & 0xff) === 5;
}

function _quickCheckOk(database) {
  const rows = database.prepare('PRAGMA quick_check').all();
  // Require EXACTLY the successful result: one row, one column, value 'ok'.
  if (!Array.isArray(rows) || rows.length !== 1) return false;
  const row = rows[0];
  if (!row || typeof row !== 'object') return false;
  const keys = Object.keys(row);
  if (keys.length !== 1) return false;
  return String(row[keys[0]]) === 'ok';
}

function _defaultNow() {
  return Number(process.hrtime.bigint() / 1000000n);
}

// Deliberately NOT unref'd (carried over): an unref'd admission timer lets a
// minimal process exit mid-admission instead of failing honestly.
function _defaultSchedule(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

function _validateTimeout(timeoutMs) {
  if (timeoutMs === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) throw _lockUnavailable(STEP.runtime);
  return timeoutMs;
}

function _validateSeam(name, value) {
  if (value === undefined) return;
  if (typeof value !== 'function') throw _lockUnavailable(STEP.runtime);
}

// The uid seam is a FUNCTION whose VALUE is the current UID number. A seam that throws (runtime
// unavailable) or returns a non-numeric value is a typed refusal, never a raw exception on its way to
// the CLI/boot log.
//
// (win32): the process uid accessor does not exist on Windows, and NTFS carries no uid to compare even if
// it did — so on win32 this reads NO uid AT ALL and returns `undefined` (never a 0 stand-in, which
// would be a claim about a number Windows does not have). Every admission that follows then takes its
// branch and delegates the owner-only decision to the seam; the value is never dereferenced there.
function _readLockUid(platform, readUid) {
  if (platform === 'win32') return undefined;
  let uid;
  try {
    uid = readUid();
  } catch {
    throw _lockUnavailable(STEP.runtime);
  }
  if (!Number.isInteger(uid) && typeof uid !== 'bigint') throw _lockUnavailable(STEP.runtime);
  if (typeof uid === 'bigint') uid = Number(uid);
  if (!Number.isSafeInteger(uid)) throw _lockUnavailable(STEP.runtime); // an unsafe UID seam refuses
  return uid;
}

// ---------------------------------------------------------------------------
// Factory (section B). No module-global connection/plan/ownership cache, no
// reentrancy token, no AsyncLocalStorage shortcut, no filesystem monkeypatch.
// ---------------------------------------------------------------------------

function createClientConfigLock(seams = {}) {
  const opOverrides = seams.fsOps || null;
  const capturedEnv = seams.env || process.env;
  // The ONE platform seam this lock reads; production is process.platform, a test injects
  // 'win32' to reach the NTFS branch of the owner-only predicate.
  const platform = seams.platform || process.platform;
  const uidSeam = typeof seams.getuid === 'function' ? seams.getuid : () => process.getuid();
  const loadDatabase = typeof seams.loadDatabase === 'function'
    ? seams.loadDatabase
    : () => require('node:sqlite').DatabaseSync;
  const defaultNow = typeof seams.now === 'function' ? seams.now : _defaultNow;
  const defaultSchedule = typeof seams.schedule === 'function' ? seams.schedule : _defaultSchedule;

  async function withClientConfigLock(fn, options = {}) {
    if (typeof fn !== 'function') throw _lockUnavailable(STEP.runtime);
    const ops = pfsOps._fsOps(opOverrides);
    const env = options.env || capturedEnv;
    const timeoutMs = _validateTimeout(options.timeoutMs);
    _validateSeam('now', options.now);
    _validateSeam('schedule', options.schedule);
    const now = options.now || defaultNow;
    const schedule = options.schedule || defaultSchedule;
    const uid = _readLockUid(platform, uidSeam); // win32 reads no uid at all; POSIX validates it
    // `options.log` is an accepted seam; this owner logs nothing itself (the
    // CLI/boot surface prints the fixed ClientConfigError message), and a log
    // implementation can never override the primary outcome.

    const homeDir = resolveHomeDirectory({ homeDir: options.homeDir, env, fsOps: ops });
    const lockInfo = resolveLockDirectory({ homeDir, lockDir: options.lockDir, env });
    const lockDir = _canonicalizePath(ops, lockInfo.lockDir);

    // Directory admission: create only the missing tail of the SELECTED lock
    // path (its final leaf under an admitted existing parent) — never an
    // arbitrary missing hierarchy.
    const guards = [];
    const issues = [];
    const identityAt = [];
    const lockParent = path.dirname(lockDir);
    // The DEFAULT lock path owns its `.memda` ancestor (created 0700); an
    // EXPLICIT override may create only its own final leaf under an admitted
    // existing parent — never an arbitrary missing hierarchy.
    _admitAncestors(ops, lockParent, uid, {
      mayCreateBelow: lockInfo.explicit ? null : homeDir,
      ownedRoot: homeDir,
      platform,
    });
    const parentOwned = lockParent === homeDir || lockParent.startsWith(`${homeDir}${path.sep}`);
    const parentIdentity = _admitDirectoryComponent(ops, lockParent, { uid, mayCreate: false, requireOwner: parentOwned, platform, seamAdmission: true });
    const lockIdentity = _admitDirectoryComponent(ops, lockDir, { uid, mayCreate: true, requireOwner: true, platform, seamAdmission: true });
    // One acquisition-owning scope from the FIRST acquired resource: a guard
    // open/fstat failure (or any later admission failure) unwinds every
    // resource acquired so far exactly once and yields a fixed typed error.
    try {
      guards.push(_holdDirectoryGuard(ops, lockParent, { uid, requireOwner: parentOwned, issues, platform }));
      guards.push(_holdDirectoryGuard(ops, lockDir, { uid, requireOwner: true, issues, platform }));
    } catch (error) {
      _releaseAll(ops, guards, issues);
      throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, error, _lockAttribution(STEP.ancestor, error));
    }
    identityAt.push({ guard: guards[0], identity: parentIdentity });
    identityAt.push({ guard: guards[1], identity: lockIdentity });

    try {
      refuseLegacyLock(lockDir, ops);
    } catch (error) {
      _releaseAll(ops, guards, issues);
      throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, error, _lockAttribution(STEP.legacyMarker, error));
    }

    const mutexPath = path.join(lockDir, DB_FILE_NAME);
    let admitted;
    try {
      admitted = admitMutexDatabase({ fsOps: ops, mutexPath, uid, platform });
    } catch (error) {
      _releaseAll(ops, guards, issues);
      throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, error, _lockAttribution(STEP.mutexStat, error));
    }
    const mutexIdentity = admitted.identity;

    let DatabaseCtor;
    try {
      DatabaseCtor = options.Database || loadDatabase();
    } catch (error) {
      // Runtime unavailable (no `node:sqlite`, a failed native load) is typed
      // and callback-free.
      _releaseAll(ops, guards, issues);
      throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, error, _lockAttribution(STEP.mutexOpen, error));
    }
    if (typeof DatabaseCtor !== 'function') {
      _releaseAll(ops, guards, issues);
      throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, undefined, { step: STEP.mutexOpen });
    }

    // PER-ACQUISITION native resource record (no module-global close registry):
    // every actual acquisition carries its own close obligation.
    const dbResource = { database: null, closeAttempted: false };
    let transactionHeld = false;
    let callbackRan = false;
    let callbackValue;
    let primaryFailure = null;
    let failurePresent = false; // explicit presence: `throw null/false/0/''` still fails

    try {
      dbResource.database = new DatabaseCtor(mutexPath, { timeout: 0, allowExtension: false });
    } catch (error) {
      _releaseAll(ops, guards, issues);
      throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, error, _lockAttribution(STEP.runtime, error));
    }

    try {
      _assertUnchanged(ops, mutexPath, mutexIdentity, uid, platform); // identity before/after the constructor

      const { deadline, started } = _deadlineFrom(now, timeoutMs);
      // The admission clock must be finite AND nondecreasing: a seam that runs
      // backwards would otherwise make the deadline unreachable and could admit
      // a callback long after the intended bound. The baseline is the deadline
      // helper's own sample, so no extra clock tick is consumed.
      let lastNow = started;
      let acquired = false;
      for (;;) {
        // Sample the clock BEFORE every BEGIN attempt and refuse to start one
        // after the admission deadline has passed.
        const attemptAt = now();
        if (!Number.isFinite(attemptAt) || attemptAt < lastNow) throw _lockUnavailable(STEP.runtime);
        lastNow = attemptAt;
        if (attemptAt > deadline) break; // deadline reached: no further BEGIN
        try {
          dbResource.database.exec('BEGIN IMMEDIATE');
          acquired = true;
          break;
        } catch (error) {
          if (!isBusyError(error)) throw error;
        }
        if (timeoutMs === 0) break; // one nonblocking attempt only
        const remaining = deadline - attemptAt;
        if (remaining <= 0) break;
        await _awaitSeam(schedule, Math.min(POLL_MS, remaining));
      }

      if (!acquired) {
        _releaseDatabase(ops, dbResource, issues);
        _releaseAll(ops, guards, issues);
        throw _newError('CLIENT_CONFIG_LOCK_TIMEOUT', issues);
      }
      transactionHeld = true;

      _assertUnchanged(ops, mutexPath, mutexIdentity, uid, platform); // after BEGIN
      if (!_quickCheckOk(dbResource.database)) {
        throw _lockUnavailable(STEP.integrity); // integrity failure: never a callback
      }
      _assertUnchanged(ops, mutexPath, mutexIdentity, uid, platform); // immediately before fn admission

      // Final admission check: a scheduler that resumed late must NOT let the
      // callback begin after the deadline. The deadline bounds ADMISSION only —
      // it never releases or preempts an already-running callback.
      const admitAt = now();
      if (!Number.isFinite(admitAt) || admitAt < lastNow) throw _lockUnavailable(STEP.runtime);
      if (admitAt > deadline) {
        _releaseDatabase(ops, dbResource, issues);
        _releaseAll(ops, guards, issues);
        throw _newError('CLIENT_CONFIG_LOCK_TIMEOUT', issues);
      }

      const context = _callbackContext({ homeDir, lockDir, mutexPath, mutexIdentity, platform });
      callbackRan = true;
      callbackValue = await fn(context);
    } catch (error) {
      primaryFailure = error;
      failurePresent = true;
    } finally {
      // Await the callback's ACTUAL settlement (above), then ROLLBACK while
      // held, close the connection once, and settle every guard once.
      // Metadata is re-observed at the release boundary too: a mode/link/UID
      // change during the callback is an ownership observation, not a silent
      // success. It never heals, unlinks or reruns anything.
      try {
        _assertUnchanged(ops, mutexPath, mutexIdentity, uid, platform); // at release
      } catch (error) {
        _pushIssue(issues, 'database-close', error);
      }
      if (transactionHeld) {
        try {
          dbResource.database.exec('ROLLBACK');
        } catch (error) {
          _pushIssue(issues, 'rollback', error);
        }
      }
      _releaseDatabase(ops, dbResource, issues);
      _releaseAll(ops, guards, issues);
    }

    if (failurePresent) {
      if (!callbackRan) throw _newError('CLIENT_CONFIG_LOCK_UNAVAILABLE', issues, primaryFailure, _lockAttribution(STEP.runtime, primaryFailure)); // runtime catch: also names the raw errno class
      throw _primaryError(primaryFailure, issues);
    }
    if (issues.length) {
      // Successful callback + failed rollback/connection/guard cleanup: the
      // configuration work DID complete, so report that truth explicitly
      // rather than claiming protected success.
      throw _newError('CLIENT_CONFIG_LOCK_CLEANUP_REQUIRED', issues, null, { operationCompleted: true });
    }
    return callbackValue;
  }

  return withClientConfigLock;
}

function _admitAncestors(ops, dirPath, uid, options = {}) {
  // Walk from the filesystem root so every existing component is admitted
  // (type/owner/privacy) before the leaf is considered. `mayCreateBelow`
  // (absolute) marks the subtree whose missing components this call may create
  // at 0700 — nothing at or above that boundary is ever created. `ownedRoot`
  // marks the subtree whose components must additionally be current-UID; the
  // system ancestors above it are admitted on type + privacy alone.
  const mayCreateBelow = options.mayCreateBelow || null;
  const ownedRoot = options.ownedRoot || null;
  const platform = options.platform || process.platform;
  // (win32, the walk's own gap): the walk's starting point must be the resolved path's ROOT,
  // not `path.sep`. On POSIX the two are the same string ('/'), so this line is byte-for-byte
  // unchanged there; on win32 `path.sep` is '\' and `path.join('\', 'C:')` yields the nonsense
  // `\C:`, which lstat's as missing and refused every acquire. `path.parse(root).root` is 'C:\' for a
  // drive path and '\\server\share\' for a UNC one.
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root || path.sep;
  const parts = resolved.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    const creatable = typeof mayCreateBelow === 'string'
      && current !== mayCreateBelow
      && current.startsWith(`${mayCreateBelow}${path.sep}`);
    const owned = typeof ownedRoot === 'string'
      && (current === ownedRoot || current.startsWith(`${ownedRoot}${path.sep}`));
    _admitDirectoryComponent(ops, current, { uid, mayCreate: creatable, requireOwner: owned, platform });
  }
  return dirPath;
}

function _deadlineFrom(now, timeoutMs) {
  const started = now();
  if (!Number.isFinite(started)) throw _lockUnavailable(STEP.runtime);
  return { deadline: started + timeoutMs, started };
}

function _awaitSeam(schedule, delayMs) {
  const pending = schedule(delayMs);
  if (!pending || typeof pending.then !== 'function') throw _lockUnavailable(STEP.runtime);
  return pending;
}

// Re-observe the mutex DB at every named boundary (constructor bookends, after
// BEGIN, before callback admission, at release). MUST re-check the full
// metadata contract — type, current UID, exact 0600, nlink 1 — not just
// dev/ino: a replacement directory containing the same moved inode would
// otherwise pass a DB-only identity check while the namespace changed. Never
// JS-opens/reads the existing mutex; this is lstat-only.
function _assertUnchanged(ops, mutexPath, identity, uid, platform = process.platform) {
  let stat;
  try {
    stat = ops.lstatSync(mutexPath, { bigint: true });
  } catch {
    throw _lockUnavailable(STEP.mutexStat); // never heal a pinned missing/replaced DB
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw _lockUnavailable(STEP.mutexStat);
  if (_nlinkOf(stat) !== 1n) throw _lockUnavailable(STEP.mutexStat);
  // The owner-only decision is the seam's. POSIX: this user and exactly 0600 (today's uid +
  // mode tests). win32: NTFS carries no mode, so the seam decides -- the mutex DB must be inside a
  // root verified at boot. The refusal keeps this module's own step token either way.
  if (platform === 'win32') {
    try {
      // Same as the create path above: the seam's default mode rule is the decision, and no mode
      // literal is added to this file (see the note there).
      assertPrivate(mutexPath, { platform, fs: ops });
    } catch {
      throw _lockUnavailable(STEP.mutexStat);
    }
  } else {
    if (uid !== undefined && !_uidMatches(stat, uid)) throw _lockUnavailable(STEP.mutexStat);
    if (_modeBits(stat) !== 0o600) throw _lockUnavailable(STEP.mutexStat);
  }
  if (!_sameIdentity(_identityOf(stat), identity)) throw _lockUnavailable(STEP.mutexStat);
}

// PER-ACQUISITION close state. There is deliberately no module-global
// registry: every actual connection acquired by a call carries its own local
// `{ database, closeAttempted }` record, so the close obligation can never be
// inherited across calls (a seam that returns the SAME object for two separate
// acquisitions still gets a fresh obligation each time). `closeAttempted` is
// marked BEFORE the syscall and the connection is never numerically retried.
function _releaseDatabase(ops, resource, issues) {
  if (!resource || resource.closeAttempted) return;
  const database = resource.database;
  if (!database) return;
  if (typeof database.close !== 'function') return;
  resource.closeAttempted = true; // attempted once, recorded on THIS acquisition
  try {
    database.close();
  } catch (error) {
    _pushIssue(issues, 'database-close', error);
  }
}

function _releaseAll(ops, guards, issues) {
  for (const guard of guards) _releaseGuard(ops, guard, issues, 'directory-close');
}

// An owned base's WHICH-client token and parse-refusal class survive a
// rebuild (both already re-validated by isClientConfigError).
function _carryAttribution(options, base, code) {
  if (base.client !== undefined && options.client === undefined) options.client = base.client;
  if (base.refusal !== undefined && code === 'CLIENT_CONFIG_PARSE_REFUSED') options.refusal = base.refusal;
  // A lock refusal's phase token (and, when it converted a raw
  // failure, the errno/SQLite class) survives the rebuild too. Both are
  // re-validated by the constructor, which refuses anything outside the frozen
  // vocabularies.
  // An OWNERSHIP_LOST refusal's phase token (one of OWNERSHIP_STEPS) survives the
  // rebuild exactly like a lock refusal's — the same ONE carry path, one code over.
  if (code === 'CLIENT_CONFIG_LOCK_UNAVAILABLE' || code === 'CLIENT_CONFIG_OWNERSHIP_LOST') {
    if (base.step !== undefined && options.step === undefined) options.step = base.step;
    if (base.errnoClass !== undefined && options.errnoClass === undefined) options.errnoClass = base.errnoClass;
  }
  // A conflict's two LOCATION fields survive the rebuild
  // for the same reason — they are the whole content of the installer's one
  // actionable line ("the \"memda\" entry in ~/.claude.json conflicts …"), and
  // a rebuild that dropped them would silently fall back to the old generic
  // message on exactly the passes where something else also went wrong. Both
  // stay inside the constructor's frozen vocabularies (entry names, file
  // labels), which refuse anything read out of a user's document.
  if (code === 'CLIENT_CONFIG_CONFLICT') {
    if (base.entry !== undefined && options.entry === undefined) options.entry = base.entry;
    if (base.configFile !== undefined && options.configFile === undefined) options.configFile = base.configFile;
  }
}

function _newError(code, issues, base, extra) {
  const observed = issues || [];
  const baseIsOwned = S.isClientConfigError(base);
  // A genuine owned base keeps its code/class/primary role — but it is NOT
  // returned unchanged once this call observed something new, because that
  // silently DROPPED the later observation. Both row sets go through the ONE
  // merge owner (base rows first, at most one row per fixed phase).
  if (baseIsOwned && !observed.length) return base;
  const options = Object.assign({}, extra || {});
  const merged = _mergeSecondaryIssues(baseIsOwned ? base : null, observed);
  if (merged.length) options.secondaryIssues = merged;
  if (baseIsOwned && base.operationCompleted === true && options.operationCompleted === undefined) {
    options.operationCompleted = true; // genuinely true only; never a false-success conversion
  }
  if (baseIsOwned) _carryAttribution(options, base, base.code);
  return new S.ClientConfigError(baseIsOwned ? base.code : code, options);
}

function _primaryError(primary, issues) {
  // A known owned safe error keeps its code/class and primary role; a raw or
  // unclassified failure (including null/false/undefined throws) becomes the
  // static UPDATE_FAILED. Never exports the raw cause — and never loses the
  // bounded cleanup rows the primary already carried (they win; this release's
  // newly observed phases are appended through the same merge owner).
  const observed = issues || [];
  const owned = S.isClientConfigError(primary);
  if (owned && !observed.length) return primary;
  const options = {};
  const merged = _mergeSecondaryIssues(owned ? primary : null, observed);
  if (merged.length) options.secondaryIssues = merged;
  if (owned && primary.operationCompleted === true) options.operationCompleted = true;
  if (owned) _carryAttribution(options, primary, primary.code);
  return new S.ClientConfigError(owned ? primary.code : 'CLIENT_CONFIG_UPDATE_FAILED', options);
}

function _callbackContext({ homeDir, lockDir, mutexPath, mutexIdentity, platform }) {
  const sidecars = S.SIDECAR_SUFFIXES.map((suffix) => `${mutexPath}${suffix}`);
  return Object.freeze({
    homeDir,
    lockDir,
    mutexPath,
    mutexIdentity: _decimalIdentity(mutexIdentity),
    reservedSidecarPaths: Object.freeze(sidecars),
    // The ONE platform seam this lock reads, handed to every capture the callback makes, so
    // a win32 capture releases its target handle before the rename without reading process.platform
    // itself. A context built by a caller that already has a platform may override it; production is
    // `process.platform` (see the factory) and POSIX captures are unaffected either way.
    platform,
  });
}
exports._errno = _errno;
exports._fail = _fail;
exports._lockUnavailable = _lockUnavailable;
exports._errnoClass = _errnoClass;
exports._lockAttribution = _lockAttribution;
exports.OWNERSHIP_STEPS = OWNERSHIP_STEPS;
exports._ownershipLost = _ownershipLost;
exports._ownershipAttribution = _ownershipAttribution;
exports.STEP = STEP;
exports._cleanupCode = _cleanupCode;
exports._pushIssue = _pushIssue;
exports._mergeSecondaryIssues = _mergeSecondaryIssues;
exports._exactInteger = _exactInteger;
exports._identityOf = _identityOf;
exports._uidOf = _uidOf;
exports._uidMatches = _uidMatches;
exports._nlinkOf = _nlinkOf;
exports._sizeOf = _sizeOf;
exports._modeBits = _modeBits;
exports._isGroupOrOtherWritable = _isGroupOrOtherWritable;
exports._hasStickyBit = _hasStickyBit;
exports._sameIdentity = _sameIdentity;
exports._decimalIdentity = _decimalIdentity;
exports.resolveHomeDirectory = resolveHomeDirectory;
exports.resolveLockDirectory = resolveLockDirectory;
exports._admitDirectoryComponent = _admitDirectoryComponent;
exports._canonicalizePath = _canonicalizePath;
exports._resolveWithDeferredTail = _resolveWithDeferredTail;
exports._materializeDeferredParents = _materializeDeferredParents;
exports._prepareDeferredParents = _prepareDeferredParents;
exports._assertParentBinding = _assertParentBinding;
exports._holdDirectoryGuard = _holdDirectoryGuard;
exports._unwindSourceHandles = _unwindSourceHandles;
exports._releaseGuard = _releaseGuard;
exports._validateExistingDatabaseStat = _validateExistingDatabaseStat;
exports.admitMutexDatabase = admitMutexDatabase;
exports.refuseLegacyLock = refuseLegacyLock;
exports.isBusyError = isBusyError;
exports._quickCheckOk = _quickCheckOk;
exports._defaultNow = _defaultNow;
exports._defaultSchedule = _defaultSchedule;
exports._validateTimeout = _validateTimeout;
exports._validateSeam = _validateSeam;
exports.createClientConfigLock = createClientConfigLock;
exports._admitAncestors = _admitAncestors;
exports._deadlineFrom = _deadlineFrom;
exports._awaitSeam = _awaitSeam;
exports._assertUnchanged = _assertUnchanged;
exports._releaseDatabase = _releaseDatabase;
exports._releaseAll = _releaseAll;
exports._carryAttribution = _carryAttribution;
exports._newError = _newError;
exports._primaryError = _primaryError;
exports._callbackContext = _callbackContext;
