'use strict';
// Durable eventual-progress store (`progressV2`).
//
// One JSON document at `<root>/eventual/progress.json`, `<root>` being a landing root
// (`state.landingDir(cwd)`), so this record sits beside `publication-control/` and `journal/` and
// shares the root `.mutex`. The DIRECTORY is the enrollment sentinel: once it exists, enrollment was
// started here, so a missing or partial `progress.json` is damage (`progress_missing` /
// `progress_corrupt`) and never "this root was never enrolled" — an absent directory is the only
// null.
//
// progressV2 is a PROJECTION of progress (integration -> certification -> publication), not a second
// copy of the v1 publication control: `ready`/`publishing` are not written into the v1 enum, and
// this record never authorizes anything by itself. The controller owns the POLICY (the debt cap
// of 2, the inclusion/reconciliation rules); this module owns the SHAPE and the CAS.
//
// API (every `root` is a landing root; `options` is `{fsImpl}` for fault injection):
//
//   validateProgress(value) -> value            pure; throws progress_invalid with the reason
//   readProgress(root, options?) -> value | null  null only when the directory is absent; never writes
//   initializeProgress(root, value, options?) -> stored value
//     writes revision 1 / generation 1 / publication `held` only, and refuses a second enrollment
//   replaceProgress(root, expectedRevision, next, options?) -> stored value
//     CAS: `next.revision` must be `expectedRevision + 1`, the identity/mode/ref/enrollmentVersion
//     keys are immutable, and the generation stays or advances by exactly one. Publication moves are
//     the caller's policy, not checked here.
//   updateProgress(root, expectedRevision, updater, options?) -> stored value
//     `updater(current)` is called with a DEEP COPY of the parsed state and must return the next
//     state synchronously; nothing is awaited while the root mutex is held.
//
//   initializeProgressLocked / replaceProgressLocked / updateProgressLocked
//     the same mutations with the caller ALREADY holding `state.withMutex(root, ...)`. They never
//     acquire the mutex themselves, so a controller can compose them with the journal's own
//     `*Locked` helpers under one root mutex without a nested acquire. `readProgress` needs no lock
//     and may be called inside one.
//
// A malformed record is never silently healed: it is refused until a caller explicitly replaces it.
// Runtime: this module is the landing CLI/runner's synchronous durable store, exactly like
// publication-store — its fs calls run in the `land` process (or a worker the controller owns), never
// on the CTM request path, and it never holds the root mutex across anything but these fs calls.
//
// A failed durable write is not presumed to be a rollback, and it is NOT promoted to a commit
// either: the failure is re-read and rethrown with `.writeVisible` (whether the re-read can SEE the
// record — visibility, never durability) and `.record`, while `.durability` stays `'unknown'`. Only
// a call whose own file AND directory fsyncs both succeeded may claim durability.
//
// TRUSTED ROOT: `root` is the landing root the caller owns (`state.landingDir(cwd)`). This module
// lstats the eventual directory and progress.json (a symlinked directory or record is refused), but
// it does NOT — and cannot — prove that an ancestor of `root` is not itself a symlink. These checks
// are about corruption and concurrent writers, never about the provenance of `root`.

const fs = require('fs');
const path = require('path');

const state = require('./state');
const { writeDurableJson, syncDirectory } = require('./publication-store');

const CONTRACT = 2;
const ENROLLMENT_VERSION = 2;
const DIRNAME = 'eventual';
const FILENAME = 'progress.json';
const MODES = ['optimistic-main', 'integration-ref'];
const PUBLICATION_STATES = ['held', 'ready', 'publishing', 'open'];
const PROGRESS_KEYS = [
  'contract', 'revision', 'generation', 'installationId', 'publisherId', 'engineRevision', 'mode',
  'integrationRef', 'validatedRef', 'integratedOid', 'certifiedOid', 'publishedOid', 'debtBatchIds',
  'activeCandidateId', 'pendingThroughOid', 'publication', 'enrollmentVersion',
];
// Identity and layout are fixed at enrollment: a replacement may advance progress, never re-point it
// at another installation, mode or ref pair.
const IMMUTABLE_KEYS = ['contract', 'installationId', 'publisherId', 'mode', 'integrationRef',
  'validatedRef', 'enrollmentVersion'];
const OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ZERO_OID = /^0+$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const REF_FORBIDDEN = /[\u0000-\u0020\u007f~^:?*\[\\]/;
const BRANCH_PREFIX = 'refs/heads/';
const MAX_ID_LENGTH = 200;
// Structural sanity bound only: an oversized debt list must stay readable during a recovery, and the
// real cap of 2 is the controller's policy, never this schema's.
const MAX_DEBT_IDS = 64;

class ProgressError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'ProgressError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

function progressError(code, message, cause) {
  return new ProgressError(code, message, cause);
}

function progressDir(root) {
  return path.join(root, DIRNAME);
}

function progressFile(root) {
  return path.join(progressDir(root), FILENAME);
}

// --- shape -------------------------------------------------------------------------------------

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  if (!isRecord(value)) return false;
  if (Object.keys(value).length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isPositiveSafeInteger(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function isSafeId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) return false;
  if (CONTROL_CHARS.test(value)) return false;
  return !value.includes('/') && !value.includes('\\') && !value.includes('..');
}

function isOid(value) {
  return typeof value === 'string' && OID_PATTERN.test(value) && !ZERO_OID.test(value);
}

function isBranchRef(value) {
  if (typeof value !== 'string' || !value.startsWith(BRANCH_PREFIX)) return false;
  const name = value.slice(BRANCH_PREFIX.length);
  if (name === '' || name.startsWith('/') || name.endsWith('/') || name.endsWith('.') || name === '@') return false;
  if (name.includes('//') || name.includes('..') || name.includes('@{')) return false;
  if (REF_FORBIDDEN.test(name)) return false;
  return name.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

function copyJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function lstatOrNull(fsImpl, target) {
  try {
    return fsImpl.lstatSync(target);
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw progressError('progress_unreadable', `cannot stat ${target}: ${error.message}`, error);
  }
}

// Four watermarks, each either absent (`null`) or a real OID; a repo has one object format, so every
// OID present in one record has one width.
function validateOids(progress, fail) {
  const names = ['integratedOid', 'certifiedOid', 'publishedOid', 'pendingThroughOid'];
  let width = null;
  for (const name of names) {
    const value = progress[name];
    if (value === null) continue;
    if (!isOid(value)) fail(`${name} must be null or a non-zero Git OID`);
    if (width === null) width = value.length;
    else if (value.length !== width) fail('every OID in a progress record must have the same width');
  }
}

function validateDebt(debtBatchIds, fail) {
  if (!Array.isArray(debtBatchIds) || debtBatchIds.length > MAX_DEBT_IDS) {
    fail(`debtBatchIds must be an array of at most ${MAX_DEBT_IDS} ids`);
  }
  const seen = new Set();
  for (const id of debtBatchIds) {
    if (!isSafeId(id)) fail('a debt batch id must be a safe non-empty id');
    if (seen.has(id)) fail('debtBatchIds must be distinct');
    seen.add(id);
  }
}

// Pure and total: any shape this build would not have written is refused, so a reader never decodes
// a record it only half understands.
function validateProgress(progress) {
  const fail = (message) => { throw progressError('progress_invalid', message); };
  if (!hasExactKeys(progress, PROGRESS_KEYS)) {
    fail(`a progress record is exactly {${PROGRESS_KEYS.join(', ')}}`);
  }
  if (progress.contract !== CONTRACT) fail('unsupported contract version');
  if (progress.enrollmentVersion !== ENROLLMENT_VERSION) fail('unsupported enrollment version');
  if (!isPositiveSafeInteger(progress.revision)) fail('revision must be a positive safe integer');
  if (!isPositiveSafeInteger(progress.generation)) fail('generation must be a positive safe integer');
  if (!isSafeId(progress.installationId)) fail('installationId must be a safe non-empty id');
  if (!isSafeId(progress.publisherId)) fail('publisherId must be a safe non-empty id');
  if (!isSafeId(progress.engineRevision)) fail('engineRevision must be a safe non-empty id');
  if (!MODES.includes(progress.mode)) fail(`mode must be one of ${MODES.join('|')}`);
  if (!isBranchRef(progress.integrationRef) || !isBranchRef(progress.validatedRef)) {
    fail('integrationRef and validatedRef must be safe fully-qualified refs/heads/ refs');
  }
  if (progress.integrationRef === progress.validatedRef) fail('integrationRef and validatedRef must differ');
  validateOids(progress, fail);
  validateDebt(progress.debtBatchIds, fail);
  if (progress.activeCandidateId !== null && !isSafeId(progress.activeCandidateId)) {
    fail('activeCandidateId must be null or a safe non-empty id');
  }
  if (!PUBLICATION_STATES.includes(progress.publication)) fail(`publication must be one of ${PUBLICATION_STATES.join('|')}`);
  if ((progress.publication === 'ready' || progress.publication === 'publishing') && progress.certifiedOid === null) {
    fail(`${progress.publication} requires a certifiedOid`);
  }
  // `open` is the one state where every watermark must agree: it claims the integrated content is
  // certified and published, with nothing outstanding.
  if (progress.publication === 'open') {
    if (progress.debtBatchIds.length !== 0) fail('open publication requires no debt');
    const watermarks = [progress.integratedOid, progress.certifiedOid, progress.publishedOid];
    if (watermarks.some((value) => value === null)) {
      fail('open publication requires integrated, certified and published OIDs');
    }
    if (progress.integratedOid !== progress.certifiedOid || progress.certifiedOid !== progress.publishedOid) {
      fail('open publication requires integrated == certified == published');
    }
  }
  return progress;
}

// --- reading -----------------------------------------------------------------------------------

// Reads never write and never heal: a malformed record is reported as it is, so a controller cannot
// mistake "we repaired it silently" for "it was fine".
function readProgress(root, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const dir = progressDir(root);
  const dirStat = lstatOrNull(fsImpl, dir);
  if (dirStat === null) return null;
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw progressError('progress_unreadable', `${dir} is not a real directory`);
  }
  const file = progressFile(root);
  const fileStat = lstatOrNull(fsImpl, file);
  if (fileStat === null) throw progressError('progress_missing', `${file} is missing`);
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    throw progressError('progress_unreadable', `${file} is not a regular file`);
  }
  let raw;
  try {
    raw = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    throw progressError('progress_unreadable', `cannot read ${file}: ${error.message}`, error);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw progressError('progress_corrupt', `${file} is not valid JSON`, error);
  }
  return validateProgress(parsed);
}

// --- writing -----------------------------------------------------------------------------------

function tryReadProgressFile(root, value, fsImpl) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(progressFile(root), 'utf8'));
    return JSON.stringify(parsed) === JSON.stringify(value) ? parsed : null;
  } catch (error) {
    /* expected: the re-read classifies a failed durable write; a record that is not readable is not
       committed, and the caller still sees the original write failure */
    return null;
  }
}

function writeProgressLocked(root, value, fsImpl) {
  try {
    writeDurableJson(progressFile(root), value, { fsImpl });
  } catch (failure) {
    const landed = tryReadProgressFile(root, value, fsImpl);
    try {
      // Visibility is not durability: the re-read proves the bytes are reachable through the
      // directory, never that they survived a crash, so `durability` stays 'unknown' here.
      failure.writeVisible = landed !== null;
      failure.record = landed;
      failure.durability = 'unknown';
    } catch (ignored) {
      /* expected: a frozen or sealed failure object cannot accept the classification; the original
         write failure is still thrown unchanged */
    }
    throw failure;
  }
  return readProgress(root, { fsImpl });
}

function assertNewProgress(value) {
  if (value.revision !== 1 || value.generation !== 1 || value.publication !== 'held') {
    throw progressError('progress_invalid', 'a new progress record is revision 1, generation 1, held');
  }
}

function assertCasInput(next, expectedRevision) {
  if (!isPositiveSafeInteger(expectedRevision)) {
    throw progressError('progress_invalid', 'expectedRevision must be a positive safe integer');
  }
  if (!Number.isSafeInteger(expectedRevision + 1)) {
    throw progressError('progress_revision_conflict', 'revision cannot advance past the safe range');
  }
  if (next.revision !== expectedRevision + 1) {
    throw progressError('progress_revision_conflict', `next revision must be ${expectedRevision + 1}`);
  }
}

function initializeProgressLocked(root, value, options = {}) {
  const fsImpl = options.fsImpl || fs;
  validateProgress(value);
  assertNewProgress(value);
  const dir = progressDir(root);
  if (lstatOrNull(fsImpl, dir) !== null) throw progressError('progress_already_initialized', `${dir} already exists`);
  // The sentinel exists from here on: no later failure may remove it.
  fsImpl.mkdirSync(dir, { recursive: true, mode: 0o700 });
  syncDirectory(root, fsImpl);
  return writeProgressLocked(root, value, fsImpl);
}

function initializeProgress(root, value, options = {}) {
  validateProgress(value);
  assertNewProgress(value);
  return state.withMutex(root, () => initializeProgressLocked(root, value, options));
}

function replaceProgressLocked(root, expectedRevision, next, options = {}) {
  const fsImpl = options.fsImpl || fs;
  validateProgress(next);
  assertCasInput(next, expectedRevision);
  const current = readProgress(root, { fsImpl });
  if (current === null) throw progressError('progress_not_initialized', `${root} has no progress record`);
  if (current.revision !== expectedRevision) {
    throw progressError('progress_revision_conflict', `expected revision ${expectedRevision}, found ${current.revision}`);
  }
  const drifted = IMMUTABLE_KEYS.find((key) => current[key] !== next[key]);
  if (drifted !== undefined) throw progressError('progress_identity_mismatch', `immutable field ${drifted} changed`);
  // One counter for integration generations: never backwards, never a jump (a skipped generation
  // would let a stale intent authorize a move it never saw).
  const step = next.generation - current.generation;
  if (step !== 0 && step !== 1) {
    throw progressError('progress_revision_conflict', 'the generation must stay or advance by exactly one');
  }
  return writeProgressLocked(root, next, fsImpl);
}

function replaceProgress(root, expectedRevision, next, options = {}) {
  validateProgress(next);
  assertCasInput(next, expectedRevision);
  return state.withMutex(root, () => replaceProgressLocked(root, expectedRevision, next, options));
}

// The updater runs UNDER the root mutex, so it must be synchronous and must not wait on anything: an
// await here would hold the root lock across I/O. A thenable return is refused rather than awaited.
function updateProgressLocked(root, expectedRevision, updater, options = {}) {
  const fsImpl = options.fsImpl || fs;
  if (typeof updater !== 'function') throw progressError('progress_invalid', 'updateProgress requires an updater function');
  const current = readProgress(root, { fsImpl });
  if (current === null) throw progressError('progress_not_initialized', `${root} has no progress record`);
  if (current.revision !== expectedRevision) {
    throw progressError('progress_revision_conflict', `expected revision ${expectedRevision}, found ${current.revision}`);
  }
  const next = updater(copyJson(current));
  if (next !== null && typeof next === 'object' && typeof next.then === 'function') {
    throw progressError('progress_invalid', 'the updater must be synchronous: nothing is awaited under the root mutex');
  }
  return replaceProgressLocked(root, expectedRevision, next, { fsImpl });
}

function updateProgress(root, expectedRevision, updater, options = {}) {
  if (typeof updater !== 'function') throw progressError('progress_invalid', 'updateProgress requires an updater function');
  return state.withMutex(root, () => updateProgressLocked(root, expectedRevision, updater, options));
}

module.exports = {
  CONTRACT,
  ENROLLMENT_VERSION,
  PROGRESS_KEYS,
  MODES,
  PUBLICATION_STATES,
  ProgressError,
  progressDir,
  progressFile,
  validateProgress,
  readProgress,
  initializeProgress,
  replaceProgress,
  updateProgress,
  initializeProgressLocked,
  replaceProgressLocked,
  updateProgressLocked,
};
