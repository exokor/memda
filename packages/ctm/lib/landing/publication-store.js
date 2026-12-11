'use strict';

// Durable publication control store.
// State lives at <root>/publication-control/control.json. The directory is the
// enrollment sentinel: if it exists, control enrollment was started here, so a missing
// control.json is an error, never "this root was never enrolled".

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const state = require('./state');
const policy = require('./publication-policy');

const CONTROL_DIRNAME = 'publication-control', CONTROL_FILENAME = 'control.json';
const IDENTITY_FIELDS = ['installationId', 'publisherId', 'target', 'remote', 'remoteUrl', 'remoteBranch'];
// A migration upgrades the contract of the hold it found; it never clears the hold's epoch, owner or
// reason (that would silently end a hold the v1 control was still under).
const HOLD_FIELDS = ['activeEpochId', 'owner', 'reason'];

function controlError(code, message, cause) {
  const error = new Error(message);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

const isEnoent = (error) => Boolean(error) && error.code === 'ENOENT';
const controlDir = (root) => path.join(root, CONTROL_DIRNAME);
const controlFile = (root) => path.join(controlDir(root), CONTROL_FILENAME);

// Every mutation serializes on the existing state mutex; no async locks here.
const runExclusive = (root, fn) => state.withMutex(root, fn);

function assertValidControl(control) {
  return policy.validateControl(control);
}

function lstatOrNull(fsImpl, target) {
  try { return fsImpl.lstatSync(target); } catch (error) {
    if (isEnoent(error)) return null;
    throw controlError('control_unreadable', `cannot stat ${target}`, error);
  }
}

// Absent directory => null. Enrolled directory with no file => control_missing.
function readControl(root, fsImpl = fs) {
  const dir = controlDir(root);
  const dirStat = lstatOrNull(fsImpl, dir);
  if (dirStat === null) return null;
  if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw controlError('control_unreadable', `${dir} is not a real directory`);
  const file = controlFile(root);
  const fileStat = lstatOrNull(fsImpl, file);
  if (fileStat === null) throw controlError('control_missing', `${file} is missing`);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw controlError('control_unreadable', `${file} is not a regular file`);
  let raw;
  try { raw = fsImpl.readFileSync(file, 'utf8'); } catch (error) {
    throw controlError('control_unreadable', `cannot read ${file}`, error);
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch (error) {
    throw controlError('control_unreadable', `cannot parse ${file}`, error);
  }
  assertValidControl(parsed);
  return parsed;
}

// Flushes one directory entry, then closes its descriptor exactly once: a
// primary fsync failure stays in front of any close failure.
function syncDirectory(dir, fsImpl) {
  const dirFd = fsImpl.openSync(dir, 'r');
  let primary = null;
  try { fsImpl.fsyncSync(dirFd); } catch (error) { primary = error; }
  try {
    fsImpl.closeSync(dirFd);
  } catch (error) {
    if (primary === null) throw error;
    attachCleanupError(primary, error);
  }
  if (primary !== null) throw primary;
}

function writeDurableJson(file, value, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const dir = path.dirname(file);
  const payload = `${JSON.stringify(value)}\n`;
  const temp = path.join(dir, `.${path.basename(file)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd = null;
  let tempExists = false;
  let failure = null;
  try {
    fd = fsImpl.openSync(temp, 'wx', 0o600);
    tempExists = true;
    fsImpl.writeFileSync(fd, payload, 'utf8');
    fsImpl.fsyncSync(fd);
    // Ownership moves to the local: this descriptor is never closed twice.
    const writing = fd;
    fd = null;
    fsImpl.closeSync(writing);
    fsImpl.renameSync(temp, file);
    tempExists = false;
    syncDirectory(dir, fsImpl);
  } catch (error) {
    failure = error;
  }
  if (failure === null) return;
  discardTemp(temp, tempExists, fd, fsImpl, failure);
  throw failure;
}

// Only ever removes the temp this call created, and never hides the primary failure.
function discardTemp(temp, tempExists, fd, fsImpl, failure) {
  if (fd !== null) {
    try { fsImpl.closeSync(fd); } catch (error) { attachCleanupError(failure, error); }
  }
  if (!tempExists) return;
  try { fsImpl.unlinkSync(temp); } catch (error) {
    if (!isEnoent(error)) attachCleanupError(failure, error);
  }
}

function attachCleanupError(failure, error) {
  try { if (!failure.cleanupError) failure.cleanupError = error; } catch (ignored) { /* expected: a frozen primary error cannot accept cleanup metadata; its original failure is still thrown */ }
}

function initializeControl(root, control, options = {}) {
  const fsImpl = options.fsImpl || fs;
  assertValidControl(control);
  // The v1 initializer writes v1 controls only: a v2 control is created by
  // initializeEventualControl or reached by migrateControlV2, never by a silent upgrade here.
  if (control.controlVersion !== 1 || control.revision !== 1 || control.publication !== 'open') {
    throw controlError('control_invalid', 'a new v1 publication control is revision 1 and open');
  }
  const dir = controlDir(root);
  return runExclusive(root, () => {
    if (lstatOrNull(fsImpl, dir) !== null) throw controlError('control_already_initialized', `${dir} already exists`);
    // The sentinel exists from here on: no later failure may remove it.
    fsImpl.mkdirSync(dir, { mode: 0o700 });
    syncDirectory(root, fsImpl);
    writeDurableJson(controlFile(root), control, { fsImpl });
    return control;
  });
}

// The explicit v2 initializer. A
// new eventual installation starts HELD, at generation 1 and intent-free — enrollment is not a
// certification, publication stays denied until a promotion exists, and the generation counter
// starts at a fixed point rather than at whatever epoch a caller names. The directory
// sentinel and fsync order are exactly initializeControl's: a failure after mkdir leaves the
// sentinel (a missing control.json is then damage, never "never enrolled").
//
// Only validation failures — everything above the mkdir — leave the root untouched. A failure
// DURING the durable write is not a rollback: see writeDurableJson (a throw after its rename may
// have committed), so a caller recovers by reading the control back.
function initializeEventualControl(root, control, options = {}) {
  const fsImpl = options.fsImpl || fs;
  assertValidControl(control);
  if (control.controlVersion !== 2) {
    throw controlError('control_invalid', 'an eventual publication control is v2');
  }
  if (control.revision !== 1 || control.publication !== 'held' || control.promotion !== null
    || control.integration.generation !== 1 || control.integration.intentId !== null) {
    throw controlError('control_invalid', 'a new eventual publication control is revision 1, generation 1, held, with no promotion and no integration intent');
  }
  const dir = controlDir(root);
  return runExclusive(root, () => {
    if (lstatOrNull(fsImpl, dir) !== null) throw controlError('control_already_initialized', `${dir} already exists`);
    // The sentinel exists from here on: no later failure may remove it.
    fsImpl.mkdirSync(dir, { mode: 0o700 });
    syncDirectory(root, fsImpl);
    writeDurableJson(controlFile(root), control, { fsImpl });
    return control;
  });
}

// The explicit v1 -> v2 migration (never implicit, never a rewrite of a live intent). Only an
// existing v1 HELD control with no promotion may migrate, and only to a v2 HELD record one revision
// later that keeps the identity AND the whole existing hold (epoch, owner, reason — a migration
// upgrades the contract, it does not clear the hold it found) and whose integration intent is empty.
//
// Validation and CAS failures happen before the write, so they leave the original record exactly as
// it was. A failure inside writeDurableJson is different: a throw after its rename may have
// committed the new record, so a caller that sees one must read the control back rather than assume
// the old bytes survived.
function migrateControlV2(root, expectedRevision, next, options = {}) {
  const fsImpl = options.fsImpl || fs;
  assertValidControl(next);
  if (next.controlVersion !== 2) {
    throw controlError('control_invalid', 'the migrated control must be v2');
  }
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw controlError('control_invalid', 'expectedRevision must be a positive safe integer');
  }
  if (!Number.isSafeInteger(expectedRevision + 1)) {
    throw controlError('control_revision_conflict', 'revision cannot advance past the safe range');
  }
  if (next.revision !== expectedRevision + 1) {
    throw controlError('control_revision_conflict', `next revision must be ${expectedRevision + 1}`);
  }
  // A migration is a birth as well as an upgrade: like the v2 initializer it starts at generation 1,
  // so a migrated installation can never begin on an epoch a caller chose.
  if (next.publication !== 'held' || next.promotion !== null || next.integration.intentId !== null
    || next.integration.generation !== 1) {
    throw controlError('control_invalid', 'a migrated control is held, at generation 1, with no promotion and no integration intent');
  }
  return runExclusive(root, () => {
    const current = readControl(root, fsImpl);
    if (current === null) throw controlError('epoch_not_initialized', `${root} is not enrolled`);
    if (current.controlVersion !== 1) {
      throw controlError('control_already_initialized', `${root} is already a v2 control`);
    }
    if (current.revision !== expectedRevision) {
      throw controlError('control_revision_conflict', `expected revision ${expectedRevision}, found ${current.revision}`);
    }
    if (current.publication !== 'held') {
      throw controlError('publication_held', 'only a held v1 control is migrated');
    }
    if (current.promotion !== null) {
      throw controlError('control_invalid', 'a v1 control carrying a promotion cannot be migrated');
    }
    const drifted = IDENTITY_FIELDS.concat(HOLD_FIELDS).find((field) => current[field] !== next[field]);
    if (drifted !== undefined) throw controlError('control_identity_mismatch', `immutable field ${drifted} changed`);
    writeDurableJson(controlFile(root), next, { fsImpl });
    return readControl(root, fsImpl);
  });
}

// A v2 -> v2 replacement may advance the integration generation by at most one, never backwards and
// never in a jump, and may not move the refs the intent is bound to. It never fills in a promotion
// or an integration intent on its own: a certificate and an intent are only ever written by the
// caller that owns them.
function assertV2Step(current, next) {
  const drifted = ['mode', 'ref', 'validatedRef']
    .find((field) => current.integration[field] !== next.integration[field]);
  if (drifted !== undefined) throw controlError('control_identity_mismatch', `immutable field integration.${drifted} changed`);
  const step = next.integration.generation - current.integration.generation;
  if (step !== 0 && step !== 1) {
    throw controlError('control_revision_conflict', 'the integration generation must stay or advance by exactly one');
  }
}

// The COMPOSED-operation form (integration transaction): the caller ALREADY holds
// `state.withMutex(root, ...)`, so this never acquires the root mutex itself (see `replaceControl`,
// which is exactly `runExclusive` around this). Every validation, the CAS and the durable write are
// the same code as before — the extraction moved no check across the mutex boundary.
function replaceControlLocked(root, expectedRevision, next) {
  assertValidControl(next);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw controlError('control_invalid', 'expectedRevision must be a positive safe integer');
  }
  if (!Number.isSafeInteger(expectedRevision + 1)) {
    throw controlError('control_revision_conflict', 'revision cannot advance past the safe range');
  }
  const current = readControl(root);
  if (current === null) throw controlError('epoch_not_initialized', `${root} is not enrolled`);
  if (current.revision !== expectedRevision) {
    throw controlError('control_revision_conflict', `expected revision ${expectedRevision}, found ${current.revision}`);
  }
  if (next.revision !== expectedRevision + 1) {
    throw controlError('control_revision_conflict', `next revision must be ${expectedRevision + 1}`);
  }
  const drifted = IDENTITY_FIELDS.find((field) => current[field] !== next[field]);
  if (drifted !== undefined) throw controlError('control_identity_mismatch', `immutable field ${drifted} changed`);
  // Contract/controlVersion never move here: a downgrade is refused, and a v1 control becomes v2
  // only through migrateControlV2, which owns the migration's preconditions.
  if (current.controlVersion !== next.controlVersion) {
    throw controlError('control_invalid', current.controlVersion > next.controlVersion
      ? 'a publication control cannot be downgraded'
      : 'a v1 publication control is migrated only by migrateControlV2');
  }
  if (current.controlVersion === 2) assertV2Step(current, next);
  writeDurableJson(controlFile(root), next);
  return readControl(root);
}

function replaceControl(root, expectedRevision, next) {
  assertValidControl(next);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1) {
    throw controlError('control_invalid', 'expectedRevision must be a positive safe integer');
  }
  if (!Number.isSafeInteger(expectedRevision + 1)) {
    throw controlError('control_revision_conflict', 'revision cannot advance past the safe range');
  }
  return runExclusive(root, () => replaceControlLocked(root, expectedRevision, next));
}

module.exports = {
  readControl,
  initializeControl,
  initializeEventualControl,
  migrateControlV2,
  replaceControl,
  replaceControlLocked,
  writeDurableJson,
  syncDirectory,
};
