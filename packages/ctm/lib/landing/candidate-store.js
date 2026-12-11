'use strict';
// The
// DURABLE CANDIDATE RESERVATION — the storage the async certification controller freezes a candidate
// into before a gate launch, and transitions afterwards.
//
// Scope, deliberately narrow. This module is INTERNAL STORAGE, never an authorization:
//   * it never launches a gate, never moves a ref, never writes a journal, never talks to Git, a
//     delegate, the network or a clock. It is synchronous because its only caller is the detached
//     landing runner, never an HTTP request.
//   * a candidate record is immutable except for its `state`. `transitionCandidate` may only walk the
//     frozen ladder (queued -> running -> repairing|certified, queued -> superseded,
//     repairing -> superseded); terminal states never reopen.
//   * `transitionCandidate` NEVER touches progress: it cannot advance `certifiedOid`, clear debt,
//     clear the active pointer, publish anything or imply publication. Proving a receipt before
//     calling `certified` — and clearing `activeCandidateId` under the settlement transaction — is the
//     controller's obligation, and the record it writes here grants nothing by itself.
//
// The one writer discipline: `reserveCandidate` runs entirely under the shared root mutex
// (`state.withMutex`) and reuses the progress store's own locked CAS, so a reservation and a progress
// move can never interleave. Fail closed everywhere: a missing progress record, a follower, and — for a
// NEW freeze — a drifted generation, a mismatched OID/engine/debt list or a stale pending watermark all
// refuse; an ACTIVE snapshot is never invalidated by an arrival, so a different descriptor returns
// `busy` with the live record rather than refusing. A failed durable write is reported as
// visible-or-unknown rather than as a rollback, and nothing is ever unlinked on error — an orphan is
// retried with the SAME id and input, never scanned or adopted.

const fs = require('fs');
const path = require('path');
const { isDeepStrictEqual } = require('node:util');

const state = require('./state');
const eventual = require('./eventual-state');
const { writeDurableJson, syncDirectory } = require('./publication-store');
const { validateCandidate } = require('./certification');

const DIRNAME = 'candidates';
// The only ladder a snapshot may walk. `certified` and `superseded` are terminal: a settled candidate
// is never reopened, and a new integration produces a new candidate.
const TRANSITIONS = Object.freeze({
  queued: Object.freeze(['running', 'superseded']),
  running: Object.freeze(['repairing', 'certified']),
  repairing: Object.freeze(['superseded']),
  certified: Object.freeze([]),
  superseded: Object.freeze([]),
});
const STATES = Object.freeze(Object.keys(TRANSITIONS));
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const MAX_ID_LENGTH = 128;

class CandidateStoreError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'CandidateStoreError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function refuse(code, message, cause) {
  return new CandidateStoreError(code, message, cause);
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// The same safe-id rule the certification layer uses: one path-free token, so an id can never address
// a parent directory or another file.
function isSafeId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  if (CONTROL_RE.test(value)) return false;
  return !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

// The root is the landing root (the directory that holds `eventual/`, i.e. the progress store's own
// root). It is TRUSTED caller input: this module refuses a relative or malformed root, and it does not
// claim adversarial-ancestor protection — a swapped ancestor directory is outside its scope.
function assertRoot(root) {
  if (typeof root !== 'string' || root.length === 0 || !path.isAbsolute(root) || CONTROL_RE.test(root)) {
    throw refuse('root_invalid', 'the landing root must be a non-empty absolute control-free path');
  }
  return root;
}

function assertId(id) {
  if (!isSafeId(id)) throw refuse('candidate_id_invalid', 'a candidate id must be a safe non-empty id');
  return id;
}

function candidatesDir(root) {
  return path.join(root, 'eventual', DIRNAME);
}

function candidateFile(root, id) {
  return path.join(candidatesDir(root), `${id}.json`);
}

function lstatOrNull(fsImpl, target) {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw refuse('candidate_unreadable', `cannot stat ${target}: ${error && error.message}`, error);
  }
}

function readJsonFile(file, fsImpl) {
  let raw;
  try {
    raw = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    throw refuse('candidate_unreadable', `cannot read ${file}: ${error && error.message}`, error);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw refuse('candidate_corrupt', `${file} is not valid JSON`, error);
  }
}

// A store directory is a REAL, private (0700) directory: never a symlink, never a file, never
// group/other-accessible. A missing directory is "nothing stored yet"; anything else refuses.
function assertPrivateDirectory(fsImpl, dir, code) {
  const stat = lstatOrNull(fsImpl, dir);
  if (stat === null) return null;
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw refuse(code, `${dir} is not a real directory`);
  if ((stat.mode & 0o077) !== 0) throw refuse('candidate_permissions', `${dir} is not private (0700)`);
  return stat;
}

// The record as it exists on disk, or null when it does not exist at all. Both store directories (the
// internal `eventual/` ancestor and `candidates/`) have to be real private directories, and the record
// itself has to be a real 0600 regular file: a store that is world-accessible or reached through a
// symlink is a refusal, never something this reader heals.
function readCandidate(root, id, options = {}) {
  assertRoot(root);
  assertId(id);
  const fsImpl = options.fsImpl || fs;
  if (assertPrivateDirectory(fsImpl, path.join(root, 'eventual'), 'candidates_unreadable') === null) return null;
  const dir = candidatesDir(root);
  if (assertPrivateDirectory(fsImpl, dir, 'candidates_unreadable') === null) return null;
  const file = candidateFile(root, id);
  const fileStat = lstatOrNull(fsImpl, file);
  if (fileStat === null) return null;
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) throw refuse('candidate_unreadable', `${file} is not a regular file`);
  if ((fileStat.mode & 0o077) !== 0) throw refuse('candidate_permissions', `${file} is not private (0600)`);
  const parsed = readJsonFile(file, fsImpl);
  // Schema validation is the certification layer's, never a second copy of it; a record that does not
  // validate is a typed refusal with the original error kept as `cause`.
  try {
    validateCandidate(parsed);
  } catch (error) {
    throw refuse('candidate_invalid', `${file} is not a valid candidate record: ${error && error.message}`, error);
  }
  if (parsed.id !== id) throw refuse('candidate_id_mismatch', `${file} holds candidate ${String(parsed.id)}`);
  return parsed;
}

// Identity and content, compared CANONICALLY: every field except `state` — the one value a transition
// may move — with object key ORDER irrelevant (a record re-serialized with its keys in another order is
// the same record) and array order significant (pin order is content). Nothing is normalized away, so a
// changed OID, digest, pin or debt list is always a difference.
function immutableContent(record) {
  const copy = {};
  for (const key of Object.keys(record)) {
    if (key !== 'state') copy[key] = record[key];
  }
  return copy;
}

function sameImmutable(left, right) {
  return isDeepStrictEqual(immutableContent(left), immutableContent(right));
}

function sameIdList(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

// WHO may write here at all. These hold for every call — a reservation, a replay and a busy arrival —
// so they refuse before any active-pointer handling.
function assertEnrolled(progress) {
  if (progress === null) throw refuse('progress_not_initialized', 'no eventual progress record is enrolled at this root');
  if (progress.enrollmentVersion !== eventual.ENROLLMENT_VERSION) throw refuse('candidate_unenrolled', 'this installation is not enrolled');
  if (progress.installationId !== progress.publisherId) {
    throw refuse('candidate_not_publisher', 'a follower does not freeze candidates; only the publisher does');
  }
}

// The preconditions of a NEW freeze, in the order a controller can fix them. Every one is a refusal,
// never a silent repair: a candidate is only ever reserved against the exact progress it was derived
// from. They apply ONLY while no snapshot is active — the active run legitimately becomes older than
// the integration that moves on beneath it, and arriving work must never invalidate it.
function assertFreezable(candidate, progress) {
  if (progress.generation !== candidate.generation) {
    throw refuse('candidate_generation_mismatch', `candidate generation ${candidate.generation} is not the enrolled generation ${progress.generation}`);
  }
  if (progress.engineRevision !== candidate.engineRevision) {
    throw refuse('candidate_engine_mismatch', 'the candidate was frozen for another engine revision');
  }
  if (progress.integratedOid !== candidate.oid) {
    throw refuse('candidate_oid_mismatch', 'the candidate does not describe the integrated OID');
  }
  if (progress.certifiedOid !== candidate.baseCertifiedOid) {
    throw refuse('candidate_base_mismatch', 'the candidate does not build on the certified prefix');
  }
  // Debt is exact: the snapshot may neither drop debt it inherited nor invent debt it did not.
  if (!sameIdList(progress.debtBatchIds, candidate.debtBatchIds)) {
    throw refuse('candidate_debt_mismatch', 'the candidate debt list is not the current integration debt');
  }
  // A freeze with nothing pending would certify nothing: the pending watermark has to BE this OID.
  if (progress.pendingThroughOid !== candidate.oid) {
    throw refuse('candidate_freeze_mismatch', 'there is no pending integration work through this candidate OID');
  }
}

// Durability of a record that ALREADY exists: re-fsync its bytes and its directory entry, without
// rewriting it. A replay after a failed directory fsync has to establish durability for real instead of
// reporting success because the bytes happen to be reachable.
function refsyncFile(file, dir, fsImpl, code) {
  let fd = null;
  try {
    fd = fsImpl.openSync(file, 'r');
    const open = fd;
    fsImpl.fsyncSync(open);
    fd = null;
    fsImpl.closeSync(open);
    syncDirectory(dir, fsImpl);
  } catch (error) {
    // The descriptor is still open only when the failure happened before the write path released it:
    // close it here, but keep WHATEVER that cleanup reports. The primary durability failure is the one
    // that is thrown; a cleanup failure is attached to it rather than dropped, so a caller can see that
    // the descriptor was not released either instead of reading a clean single-cause error.
    let cleanupError = null;
    if (fd !== null) {
      try {
        fsImpl.closeSync(fd);
      } catch (closeFailure) {
        cleanupError = closeFailure;
      }
    }
    const failure = refuse(code, `could not re-establish the durability of ${file}: ${error && error.message}`, error);
    if (cleanupError !== null) failure.cleanupError = cleanupError;
    throw failure;
  }
}

function refsyncCandidate(root, id, fsImpl) {
  refsyncFile(candidateFile(root, id), candidatesDir(root), fsImpl, 'candidate_durability');
}

function refsyncProgress(root, fsImpl) {
  refsyncFile(eventual.progressFile(root), eventual.progressDir(root), fsImpl, 'progress_durability');
}

function serializedRecord(candidate) {
  // The EXACT bytes a durable write publishes: a failure is classified against these and nothing else.
  return `${JSON.stringify(candidate)}\n`;
}

// A durable write that failed may still be VISIBLE; it is never durable until the directory entry is
// fsynced, so a visible-but-unconfirmed write stays `durability: 'unknown'` and the record is left in
// place for a retry. `writeVisible` is `true` only for the EXACT intended bytes, `false` when other
// bytes are readable and `null` (unknown) when the file cannot be read at all — an unreadable file
// never inherits a stale `true`. Nothing is unlinked here, and no rollback is claimed.
function classifyWriteFailure(root, candidate, fsImpl, failure, extra) {
  let visible = null;
  try {
    visible = fsImpl.readFileSync(candidateFile(root, candidate.id), 'utf8') === serializedRecord(candidate);
  } catch (error) {
    // A file that is simply absent is a KNOWN "not visible"; any other read failure leaves the answer
    // unknown rather than inheriting a stale `true`.
    visible = error && error.code === 'ENOENT' ? false : null;
  }
  try {
    failure.writeVisible = visible;
    failure.durability = 'unknown';
    Object.assign(failure, extra);
  } catch (ignored) {
    /* expected: a sealed failure object cannot take the classification; the write failure is still
       thrown unchanged */
  }
  return failure;
}

function writeRecord(root, candidate, fsImpl, extra = {}) {
  try {
    writeDurableJson(candidateFile(root, candidate.id), candidate, { fsImpl });
    return;
  } catch (failure) {
    throw classifyWriteFailure(root, candidate, fsImpl, failure, extra);
  }
}

// The directory exists (or is created now) and its NAME is fsynced before anything is published inside
// it — on the existing-directory path too, so a retry after a failed directory-create fsync really
// re-establishes the entry instead of assuming the previous attempt did.
function ensureCandidatesDir(root, fsImpl) {
  const dir = candidatesDir(root);
  const stat = lstatOrNull(fsImpl, dir);
  if (stat !== null && (stat.isSymbolicLink() || !stat.isDirectory())) {
    throw refuse('candidates_unreadable', `${dir} is not a real directory`);
  }
  if (stat === null) fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncDirectory(path.dirname(dir), fsImpl);
  return dir;
}

// Publish the pointer under the same lock, exactly once, and only while the pending watermark is still
// this candidate's OID. The candidate record itself is already fsynced at this point, so a pointer
// failure leaves a durable ORPHAN (never a rollback) that a retry with the same input adopts.
function publishPointer(root, progress, id, fsImpl) {
  try {
    return eventual.updateProgressLocked(root, progress.revision, (current) => ({
      ...current,
      revision: current.revision + 1,
      activeCandidateId: id,
      ...(current.pendingThroughOid === progress.pendingThroughOid ? { pendingThroughOid: null } : {}),
    }), { fsImpl });
  } catch (failure) {
    try {
      failure.candidateDurable = true;
      failure.durability = 'unknown';
    } catch (ignored) {
      /* expected: the progress failure is still thrown unchanged */
    }
    throw failure;
  }
}

function reserveLocked(root, candidate, fsImpl) {
  const progress = eventual.readProgress(root, { fsImpl });
  assertEnrolled(progress);
  // Another snapshot owns the verifier: return the ACTUAL active record unchanged. A newer descriptor —
  // another id, another generation, another integrated OID — is NOT written and is NOT a refusal: the
  // caller coalesces it into its own pending state, and nothing here may invalidate a live run.
  if (progress.activeCandidateId !== null) {
    const active = readCandidate(root, progress.activeCandidateId, { fsImpl });
    if (active === null) {
      throw refuse('candidate_active_missing', `progress names active candidate ${progress.activeCandidateId}, which is not on disk`);
    }
    if (progress.activeCandidateId !== candidate.id) return { disposition: 'busy', candidate: active, progress };
    if (!sameImmutable(active, candidate)) {
      throw refuse('candidate_collision', `candidate ${candidate.id} is already recorded with other content`);
    }
    // The active snapshot replayed: no write and NO revision advance, but durability is re-established
    // for both the record and the pointer, because a prior fsync may have failed and visibility is not
    // durability. A record whose state has moved on (running, repairing) still replays verbatim.
    refsyncCandidate(root, candidate.id, fsImpl);
    refsyncProgress(root, fsImpl);
    return { disposition: 'replayed', candidate: readCandidate(root, candidate.id, { fsImpl }), progress };
  }
  assertFreezable(candidate, progress);
  const existing = readCandidate(root, candidate.id, { fsImpl });
  // A record that already exists is either the exact orphan a failed retry left behind, or a collision.
  // The orphan is republished byte-for-byte (the store only ever rewrites the IDENTICAL record, which
  // re-establishes its durability) and then the pointer is published once.
  if (existing !== null) {
    if (!sameImmutable(existing, candidate)) throw refuse('candidate_collision', `candidate ${candidate.id} is already recorded with other content`);
    if (existing.state !== 'queued') throw refuse('candidate_collision', `candidate ${candidate.id} is already recorded as ${existing.state}`);
    ensureCandidatesDir(root, fsImpl);
    writeRecord(root, candidate, fsImpl, { candidateRetried: true });
    return { disposition: 'replayed', candidate: readCandidate(root, candidate.id, { fsImpl }), progress: publishPointer(root, progress, candidate.id, fsImpl) };
  }
  ensureCandidatesDir(root, fsImpl);
  writeRecord(root, candidate, fsImpl);
  const next = publishPointer(root, progress, candidate.id, fsImpl);
  return { disposition: 'reserved', candidate: readCandidate(root, candidate.id, { fsImpl }), progress: next };
}

// Freeze this candidate and make it the active one — or report that another snapshot already is.
function reserveCandidate(root, candidate, options = {}) {
  assertRoot(root);
  if (!isRecord(candidate)) throw refuse('candidate_invalid', 'a candidate record is required');
  try {
    validateCandidate(candidate);
  } catch (error) {
    throw refuse('candidate_invalid', `the candidate is not valid: ${error && error.message}`, error);
  }
  if (candidate.state !== 'queued') throw refuse('candidate_state_invalid', `a reservation requires state queued, not ${candidate.state}`);
  const fsImpl = options.fsImpl || fs;
  return state.withMutex(root, () => reserveLocked(root, candidate, fsImpl), options);
}

// The state CAS. Identity and content are immutable: only `state` moves, only along the frozen ladder,
// and a terminal state never reopens. Replaying the exact transition that already happened is
// idempotent; any other mismatch refuses.
function transitionCandidate(root, id, expectedState, nextState, options = {}) {
  assertRoot(root);
  assertId(id);
  if (!STATES.includes(expectedState) || !STATES.includes(nextState)) {
    throw refuse('candidate_transition_invalid', `unknown state in ${String(expectedState)} -> ${String(nextState)}`);
  }
  if (!TRANSITIONS[expectedState].includes(nextState)) {
    throw refuse('candidate_transition_refused', `${expectedState} -> ${nextState} is not a permitted transition`);
  }
  const fsImpl = options.fsImpl || fs;
  return state.withMutex(root, () => {
    const current = readCandidate(root, id, { fsImpl });
    if (current === null) throw refuse('candidate_missing', `candidate ${id} is not recorded`);
    if (current.state === nextState) {
      // Already there: no rewrite and no second state change, but durability is re-established — a
      // prior transition whose directory fsync failed must not read as a durable success.
      refsyncCandidate(root, id, fsImpl);
      return { disposition: 'replayed', changed: false, candidate: readCandidate(root, id, { fsImpl }) };
    }
    if (current.state !== expectedState) {
      throw refuse('candidate_state_conflict', `candidate ${id} is ${current.state}, not ${expectedState}`);
    }
    const next = { ...current, state: nextState };
    writeRecord(root, next, fsImpl);
    return { disposition: 'transitioned', changed: true, candidate: readCandidate(root, id, { fsImpl }) };
  }, options);
}

module.exports = {
  DIRNAME,
  STATES,
  TRANSITIONS,
  CandidateStoreError,
  candidatesDir,
  candidateFile,
  readCandidate,
  reserveCandidate,
  transitionCandidate,
};
