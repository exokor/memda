'use strict';

// tools/test-logical-slot-mutation.js - the per-issuer logical mutation guard
//
// One short SYNCHRONOUS critical section per canonical issuer pool, serialized by a real
// `BEGIN IMMEDIATE` on `<poolDir>/.logical-mutation.sqlite`. The guard owns exactly ONE
// lazy native connection -- never a module-global singleton -- and the caller's
// canonical wait/create/read/remove work runs inside a callback invoked while that
// transaction is open. BUSY therefore means "another guarded operation on this pool is
// in flight": no callback ran, and the existing bounded admission polling decides.
//
// Invariants:
//   * ONE operation latch per handle, acquired before the first fallible pool/path/factory
//     call and held through preparation, callback, rollback and error teardown -- the same
//     latch also covers standalone retryTeardown()/close(). A nested tryRun is BUSY;
//     nested public teardown refuses without inventing or clearing pending facts.
//   * The opaque callback token is current ONLY inside the synchronous callback.
//   * A returned handle is OWNED immediately, before any exec/prepare/close/state read.
//   * isTransaction/isOpen read as true | false | unknown, and unknown is never false.
//   * Every pre-callback exit (pool, anchor, bootstrap, BEGIN, post-BEGIN anchor) shares
//     ONE retention path, so an ambiguous native state is never advertised as clean BUSY.
//   * The observed anchor inode is pinned BEFORE the first open and compared after the
//     open and after BEGIN; a pinned anchor is never repaired, recreated or unlinked.
//   * Callback throw values are preserved with an explicit thrown flag, so null,
//     undefined and 0 are not mistaken for "no error".

const fs = require('node:fs');
const path = require('node:path');

const ANCHOR_NAME = '.logical-mutation.sqlite';
const CODE_CLOSED = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLOSED';
const CODE_TOKEN = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_TOKEN';
const CODE_ASYNC = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_ASYNC';
const CODE_CLEANUP = 'TEST_RESOURCE_ADMISSION_LOGICAL_GUARD_CLEANUP';
const CODE_PROTOCOL = 'TEST_RESOURCE_ADMISSION_LOGICAL_MUTATION_PROTOCOL';

// Exact private metadata, completed before a claim callback runs. `version = 2` is the
// approved protocol; an existing row that does not match is refused, never rewritten (no
// UPDATE/DELETE is ever issued against this table).
const CREATE_PROTOCOL_SQL = 'CREATE TABLE IF NOT EXISTS logical_mutation_protocol ('
  + 'id INTEGER PRIMARY KEY CHECK (id = 1), '
  + 'version INTEGER NOT NULL CHECK (version = 2)'
  + ') STRICT';
const INSERT_PROTOCOL_SQL = 'INSERT OR IGNORE INTO logical_mutation_protocol (id, version) VALUES (1, 2)';
const SELECT_PROTOCOL_SQL = 'SELECT id, version FROM logical_mutation_protocol WHERE id = 1';

const INT32_MAX = 2147483647;
const INT32_MIN = -2147483648;

const KNOWN_FALSE = 'false';
const UNKNOWN = 'unknown';

// Guard-minted failures and native open/bootstrap failures are branded here. A native error
// raised by a callback BODY is never branded, and branding never writes onto (nor
// otherwise mutates) an error object, so it survives a frozen test-body error.
const BRANDED = new WeakSet();

function brand(error) {
  if (error && typeof error === 'object') BRANDED.add(error);
  return error;
}

function isLogicalAdmissionError(error) {
  return Boolean(error) && typeof error === 'object' && BRANDED.has(error);
}

function guardError(code, message) {
  const error = new Error(message);
  error.code = code;
  return brand(error);
}

// Only a positively classified SQLite contention result is BUSY: ERR_SQLITE_ERROR with an
// integer signed-32-bit errcode whose low byte is 5 (SQLITE_BUSY). LOCKED (6), IOERR (10),
// NOTADB (26), message-only lookalikes, non-integers and values outside the signed int32
// range are NOT contention, and no message substring ever grants retry authority.
function isBusyResult(error) {
  if (!error || error.code !== 'ERR_SQLITE_ERROR') return false;
  const errcode = error.errcode;
  if (!Number.isInteger(errcode)) return false;
  if (errcode > INT32_MAX || errcode < INT32_MIN) return false;
  return (errcode & 255) === 5;
}

let sqliteModule = null;

// Lazily required by contract: nothing loads node:sqlite until a guard actually opens its
// anchor, and no warning is suppressed anywhere in this module.
function openNodeSqliteDatabase(anchorPath, options) {
  if (!sqliteModule) sqliteModule = require('node:sqlite');
  const { DatabaseSync } = sqliteModule;
  return new DatabaseSync(anchorPath, options);
}

function createLogicalMutationGuard({ poolDir, fsImpl = fs, databaseFactory = openNodeSqliteDatabase } = {}) {
  if (typeof poolDir !== 'string' || poolDir.length === 0) {
    throw guardError(CODE_PROTOCOL, 'logical mutation guard requires an issuer pool directory');
  }
  const handleId = Symbol('logical-mutation-guard');
  let canonicalDir = null;
  let anchorPath = null;
  let pinnedAnchor = null;
  let connection = null;
  let operation = false;
  let activeToken = null;
  let transactionPending = false;
  let closePending = false;
  let terminal = false;
  let sequence = 0;

  // --- three-state observations: never throw, never translate unknown into false ---
  function observe(read) {
    let value;
    try { value = read(); } catch { return UNKNOWN; }
    if (value === true) return 'true';
    if (value === false) return KNOWN_FALSE;
    return UNKNOWN;
  }

  function observeTransaction() {
    if (connection === null) return KNOWN_FALSE;   // nothing this handle owns can hold one
    return observe(() => connection.isTransaction);
  }

  function observeIsOpen() {
    if (connection === null) return KNOWN_FALSE;
    return observe(() => connection.isOpen);
  }

  // Canonicalization is the guard's first boundary: the seam must be callable and must
  // return a non-empty absolute path. A thrown filesystem error stays exact and is branded;
  // an unusable seam result is a typed protocol refusal. Nothing is coerced or guessed.
  function resolvePool() {
    if (anchorPath !== null) return;
    if (typeof fsImpl.realpathSync !== 'function') {
      throw guardError(CODE_PROTOCOL, 'logical mutation guard requires a callable fsImpl.realpathSync');
    }
    let resolved;
    try { resolved = fsImpl.realpathSync(poolDir); }
    catch (error) { throw brand(error); }
    if (typeof resolved !== 'string' || resolved.length === 0 || !path.isAbsolute(resolved)) {
      throw guardError(CODE_PROTOCOL, `logical mutation guard requires fsImpl.realpathSync to return a non-empty absolute path; observed ${typeof resolved}`);
    }
    canonicalDir = resolved;
    anchorPath = path.join(canonicalDir, ANCHOR_NAME);
  }

  // lstat, not stat: a symlinked anchor is a substitution, not a path to follow.
  function observeAnchor() {
    let stats;
    try { stats = fsImpl.lstatSync(anchorPath, { bigint: true }); }
    catch (error) {
      if (error && error.code === 'ENOENT') return null;
      throw brand(error);
    }
    return {
      dev: stats.dev,
      ino: stats.ino,
      symlink: typeof stats.isSymbolicLink === 'function' ? stats.isSymbolicLink() === true : false,
    };
  }

  function refuseAnchor(reason) {
    return guardError(CODE_PROTOCOL, `logical mutation anchor ${anchorPath} ${reason}`);
  }

  // Before the factory: an existing non-symlink anchor is pinned here (its exact bigint
  // dev/ino), a symlink refuses before any native open, and absence is allowed so the first
  // open may create it. Once pinned, a missing/replaced/symlinked anchor refuses.
  function pinAnchorBeforeOpen() {
    const observed = observeAnchor();
    if (pinnedAnchor !== null) {
      if (observed === null) throw refuseAnchor('disappeared under its owner; refusing to recreate it');
      if (observed.symlink) throw refuseAnchor('was replaced by a symlink under its owner');
      if (observed.dev !== pinnedAnchor.dev || observed.ino !== pinnedAnchor.ino) throw refuseAnchor('was substituted under its owner');
      return;
    }
    if (observed === null) return;
    if (observed.symlink) throw refuseAnchor('is a symlink; refusing to adopt it');
    pinnedAnchor = { dev: observed.dev, ino: observed.ino };
  }

  // After the native open, and again after BEGIN IMMEDIATE: the anchor must be the pinned
  // inode (or, for an anchor that was absent at first observation, is pinned right here).
  function confirmAnchorPinned() {
    const observed = observeAnchor();
    if (observed === null) throw refuseAnchor('is missing after the connection was opened');
    if (observed.symlink) throw refuseAnchor('is a symlink; refusing to use it');
    if (pinnedAnchor === null) { pinnedAnchor = { dev: observed.dev, ino: observed.ino }; return; }
    if (observed.dev !== pinnedAnchor.dev || observed.ino !== pinnedAnchor.ino) throw refuseAnchor('changed identity during the guarded operation');
  }

  // The returned handle is stored BEFORE any exec/prepare/close/state property is read, so a
  // throwing or unusable method getter is a pre-callback failure of an OWNED handle, handled
  // by the same retention path (never best-effort-closed and discarded as nothing owned).
  function ensureConnection() {
    if (connection !== null) return;
    let opened;
    try { opened = databaseFactory(anchorPath, { timeout: 0, allowExtension: false }); }
    catch (error) { throw brand(error); }        // a constructor throw returns no handle
    if (opened === null || typeof opened !== 'object') {
      throw guardError(CODE_PROTOCOL, 'logical mutation guard database factory returned no object handle');
    }
    connection = opened;
    if (typeof opened.exec !== 'function') {     // may throw: owned, so the shared path retains it
      throw guardError(CODE_PROTOCOL, 'logical mutation guard database factory returned no usable exec');
    }
  }

  function bootstrapProtocol() {
    connection.exec(CREATE_PROTOCOL_SQL);
    connection.exec(INSERT_PROTOCOL_SQL);
    const rows = connection.prepare(SELECT_PROTOCOL_SQL).all();
    if (rows.length !== 1 || Number(rows[0].version) !== 2) {
      const seen = rows.length === 1 ? String(rows[0].version) : 'none';
      throw guardError(CODE_PROTOCOL, `logical mutation anchor ${anchorPath} holds protocol version ${seen}; refusing to rewrite it`);
    }
  }

  // ONE bounded repair pass over the owned handle: roll back when a transaction is really
  // there, close when the connection is really open, and retain whatever cannot be proved.
  // Never throws; the caller decides what to report. The handle is cleared only after
  // positively observing isOpen === false.
  function repairOwnedState() {
    // A POSITIVELY closed connection is already drained, and nothing owned is trivially so:
    // settle both here, BEFORE any transaction read, because the pinned sqlite throws
    // isTransaction on a closed database. UNKNOWN is never treated as closed, so an
    // unreadable open state keeps the ordinary paths below unchanged.
    if (observeIsOpen() === KNOWN_FALSE) {
      connection = null;
      transactionPending = false;
      closePending = false;
      return { ok: true, transactionPending: false, closePending: false };
    }
    let transaction = observeTransaction();
    if (transaction === 'true') {
      try { connection.exec('ROLLBACK'); } catch { /* proved by the observation below */ }
      transaction = observeTransaction();
    }
    if (transaction !== KNOWN_FALSE) {
      transactionPending = true;
      return { ok: false, transactionPending: true, closePending };
    }
    transactionPending = false;
    const open = observeIsOpen();
    if (open === UNKNOWN) {
      closePending = true;
      return { ok: false, transactionPending: false, closePending: true };
    }
    if (open === 'true') {
      try { connection.close(); } catch { /* proved by the observation below */ }
      if (observeIsOpen() !== KNOWN_FALSE) {
        closePending = true;
        return { ok: false, transactionPending: false, closePending: true };
      }
    }
    closePending = false;
    connection = null;
    return { ok: true, transactionPending: false, closePending: false };
  }

  // Every pre-callback exit funnels through here, so no path can advertise clean contention
  // while the owned handle's native state is transactional or unknown. Ordinary contention
  // keeps its idle connection; anything ambiguous is retained and its exact primary error
  // (privately branded) is rethrown.
  function classifySectionFailure(error) {
    const primary = brand(error);
    if (isBusyResult(primary)) {
      if (connection === null) return 'busy';
      if (observeTransaction() === KNOWN_FALSE) return 'busy';
    }
    repairOwnedState();
    throw primary;
  }

  function openSection() {
    try {
      resolvePool();
      pinAnchorBeforeOpen();
      ensureConnection();
      confirmAnchorPinned();
      bootstrapProtocol();
      connection.exec('BEGIN IMMEDIATE');
      confirmAnchorPinned();
      return 'ready';
    } catch (error) {
      return classifySectionFailure(error);
    }
  }

  // Positive-proof rollback for a section this code ran. Clean ONLY when the native state
  // positively says the transaction ended; otherwise the uncertainty is retained.
  function rollbackSection() {
    if (connection === null) { transactionPending = false; return 'clean'; }
    let transaction = observeTransaction();
    if (transaction === 'true') {
      try { connection.exec('ROLLBACK'); } catch { /* proved by the observation below */ }
      transaction = observeTransaction();
    }
    if (transaction !== KNOWN_FALSE) { transactionPending = true; return 'uncertain'; }
    transactionPending = false;
    return 'clean';
  }

  // Refusal while this handle is latched: preserves the pending facts, invents nothing and
  // clears nothing.
  function refuseWhileLatched() {
    return { ok: false, transactionPending, closePending };
  }

  function assertCurrent(token) {
    if (!token || typeof token !== 'object' || token !== activeToken || token.handle !== handleId) {
      throw guardError(CODE_TOKEN, 'logical mutation guard token is not the current callback token');
    }
    return token;
  }

  function snapshot() {
    return { active: operation, transactionPending, closePending, closed: terminal };
  }

  function tryRun(callback) {
    if (typeof callback !== 'function') throw guardError(CODE_PROTOCOL, 'logical mutation guard requires a synchronous callback');
    if (terminal) throw guardError(CODE_CLOSED, 'logical mutation guard is closed');
    if (operation) return { entered: false, reason: 'busy' };
    // Retained uncertainty is never re-entered: a public operation may not start while this
    // handle's transaction/close state is unproved (resolve it with retryTeardown first).
    if (transactionPending || closePending) {
      throw guardError(CODE_CLEANUP, 'logical mutation guard teardown is uncertain; resolve it before the next guarded operation');
    }
    operation = true;                                  // acquired before the first fallible call
    try {
      if (openSection() === 'busy') return { entered: false, reason: 'busy' };
      sequence += 1;
      const token = Object.freeze({ handle: handleId, pool: canonicalDir, call: sequence });
      activeToken = token;
      let value;
      let primary;
      let threw = false;
      try {
        value = callback(token);
        if (value && typeof value.then === 'function') {
          throw guardError(CODE_ASYNC, 'logical mutation guard callbacks must be synchronous');
        }
      } catch (error) {
        threw = true;                                  // an explicit flag: null/undefined/0 are values too
        primary = error;
      } finally {
        activeToken = null;                            // current only inside the synchronous callback
      }
      const settled = rollbackSection();
      if (threw) throw primary;
      if (settled !== 'clean') throw guardError(CODE_CLEANUP, 'logical mutation guard could not prove its transaction was rolled back');
      return { entered: true, value };
    } finally {
      operation = false;
    }
  }

  function retryTeardown() {
    if (operation) return refuseWhileLatched();
    operation = true;
    try { return repairOwnedState(); } finally { operation = false; }
  }

  function close() {
    if (terminal) return { ok: true, transactionPending: false, closePending: false };
    if (operation) return refuseWhileLatched();
    operation = true;
    let result;
    try { result = repairOwnedState(); } finally { operation = false; }
    if (result.ok) terminal = true;
    return result;
  }

  return { poolDir, tryRun, assertCurrent, snapshot, retryTeardown, close };
}

module.exports = { createLogicalMutationGuard, isLogicalAdmissionError };
