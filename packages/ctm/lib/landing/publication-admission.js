'use strict';

// Durable publication admission: admit and drain pushes without holding a
// mutex during network work. A hold remains until an explicit transition.
// Invariants: never creates or touches root/publication-control; a token is only
// ever a file name and is validated before any path is built; persisted state is
// never repaired (unexpected or invalid entries fail closed); a pid is dead only
// when kill(pid, 0) throws ESRCH.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const state = require('./state');
const store = require('./publication-store');
// The hold/epoch policy is read through this module BEFORE the
// busy check, so a hold reports publication_held while an admitted push is live.
const policy = require('./publication-policy');

const CONTRACT = 1, ADMISSION_VERSION = 1, DIR_MODE = 0o700;
const UNREADABLE = 'publication_admission_unreadable';
const TARGET_MISMATCH = 'publication_target_mismatch';
const STALE = 'promotion_stale';
const TOKEN_PATTERN = /^[0-9a-f]{64}$/;
const DIGEST_PATTERN = /^[0-9a-f]{64}$/;
const SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const TARGET_KEYS = ['remote', 'remoteUrl', 'remoteBranch', 'sha'];
const AUTH_KEYS = ['epochId', 'generation', 'certificateDigest', 'promotionToken'];
const REQUEST_KEYS = TARGET_KEYS.concat(AUTH_KEYS);
const RECORD_KEYS = ['contract', 'admissionVersion', 'token', 'ownerPid', 'pids', 'request', 'legacy'];

const fail = (code, detail) => Object.assign(new Error(detail ? `${code}: ${detail}` : code), {code});
const unreadable = (detail, cause) => {
  const err = Object.assign(new Error(`${UNREADABLE}: ${detail}`), {code: UNREADABLE});
  if (cause !== undefined) err.cause = cause;
  return err;
};
const invalidRecord = (cause) => unreadable('bad record shape', cause);
const isPlainObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const hasExactKeys = (value, keys) => { const own = Object.keys(value); return own.length === keys.length && keys.every((key) => own.includes(key)); };
const isToken = (value) => typeof value === 'string' && TOKEN_PATTERN.test(value);
const isPid = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const isText = (value) => typeof value === 'string' && value.length > 0 && !CONTROL_CHARS.test(value);
const isSha = (value) => typeof value === 'string' && SHA_PATTERN.test(value) && !/^0+$/.test(value);
const isDigest = (value) => typeof value === 'string' && DIGEST_PATTERN.test(value);

// Tokens are validated before any path is built with them.
function requireToken(token) {
  if (!isToken(token)) throw fail(UNREADABLE, 'bad token');
  return token;
}

const newToken = () => crypto.randomBytes(32).toString('hex');

function layoutPaths(root) {
  const dir = path.join(root, 'publication-admission');
  return {dir, recordsDir: path.join(dir, 'records')};
}

function recordFile(recordsDir, token) {
  return path.join(recordsDir, `${requireToken(token)}.json`);
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw unreadable('lstat failed', err);
  }
}

function requireRealDirectory(target) {
  const stat = lstatOrNull(target);
  if (stat === null || !stat.isDirectory()) throw unreadable('not a real directory');
}

// Non-recursive and never following a symlink: unknown parents are not invented,
// an existing entry is never replaced, and the parent is flushed after a create.
function ensureDirectory(target) {
  if (lstatOrNull(target) !== null) return requireRealDirectory(target);
  try {
    fs.mkdirSync(target, {mode: DIR_MODE});
  } catch (err) {
    throw unreadable('mkdir failed', err);
  }
  requireRealDirectory(target);
  store.syncDirectory(path.dirname(target), fs);
}

// Initialization runs under the SHORT root (queue) mutex, so concurrent
// first-time callers serialize rather than mistaking a peer's half-built layout
// for corruption. A first-time caller builds exactly dir + records; an
// established caller only ever re-validates.
function initializeAdmissionLayout(root) {
  const paths = layoutPaths(root);
  if (lstatOrNull(paths.dir) === null) {
    ensureDirectory(paths.dir);          // flushes root
    ensureDirectory(paths.recordsDir);   // flushes paths.dir
    return paths.recordsDir;
  }
  // Established layout: a missing records directory is damage, never a repair.
  requireRealDirectory(paths.dir);
  requireRealDirectory(paths.recordsDir);
  return paths.recordsDir;
}

// Initialization releases the queue mutex before acquiring admission.
// Operations may then acquire queue under admission; no lock crosses an await.
function withAdmissionLock(root, fn) {
  const paths = layoutPaths(root);
  state.withMutex(root, () => { initializeAdmissionLayout(root); });
  return state.withMutex(paths.dir, () => {
    requireRealDirectory(paths.dir);
    requireRealDirectory(paths.recordsDir);
    return fn(paths.recordsDir);
  });
}

function normalizeAuth(request) {
  const supplied = AUTH_KEYS.filter((key) => request[key] !== undefined && request[key] !== null);
  if (supplied.length === 0) return {epochId: null, generation: null, certificateDigest: null, promotionToken: null};
  if (supplied.length !== AUTH_KEYS.length) throw fail(STALE, 'incomplete auth');
  if (!isText(request.epochId)) throw fail(STALE, 'bad epochId');
  if (!isPid(request.generation)) throw fail(STALE, 'bad generation');
  if (!isDigest(request.certificateDigest) || !isDigest(request.promotionToken)) throw fail(STALE, 'bad digest');
  return {epochId: request.epochId, generation: request.generation, certificateDigest: request.certificateDigest, promotionToken: request.promotionToken};
}

// Untrusted input: only declared keys survive; every other key is dropped.
function normalizeRequest(request) {
  if (!isPlainObject(request)) throw fail(TARGET_MISMATCH, 'request not an object');
  for (const key of TARGET_KEYS) {
    if (!isText(request[key])) throw fail(TARGET_MISMATCH, `${key} invalid`);
  }
  if (!isSha(request.sha)) throw fail(TARGET_MISMATCH, 'bad sha');
  return {remote: request.remote, remoteUrl: request.remoteUrl, remoteBranch: request.remoteBranch, sha: request.sha, ...normalizeAuth(request)};
}

function validateRecordAuth(request) {
  const values = AUTH_KEYS.map((key) => request[key]);
  if (values.every((value) => value === null)) return;
  if (values.some((value) => value === null)) throw invalidRecord();
  if (!isText(request.epochId) || !isPid(request.generation)) throw invalidRecord();
  if (!isDigest(request.certificateDigest) || !isDigest(request.promotionToken)) throw invalidRecord();
}

// Strict: exact own keys, no unknown keys, and the file name must be the token.
function validateRecord(value, token) {
  if (!isPlainObject(value) || !hasExactKeys(value, RECORD_KEYS)) throw invalidRecord();
  if (value.contract !== CONTRACT || value.admissionVersion !== ADMISSION_VERSION) throw invalidRecord();
  if (!isToken(token) || value.token !== token) throw invalidRecord();
  if (!isPid(value.ownerPid) || typeof value.legacy !== 'boolean') throw invalidRecord();
  if (!Array.isArray(value.pids) || value.pids.length === 0) throw invalidRecord();
  const pids = new Set();
  for (const pid of value.pids) {
    if (!isPid(pid) || pids.has(pid)) throw invalidRecord();
    pids.add(pid);
  }
  if (!pids.has(value.ownerPid)) throw invalidRecord();
  if (!isPlainObject(value.request) || !hasExactKeys(value.request, REQUEST_KEYS)) throw invalidRecord();
  const request = value.request;
  if (!isText(request.remote) || !isText(request.remoteUrl) || !isText(request.remoteBranch)) throw invalidRecord();
  if (!isSha(request.sha)) throw invalidRecord();
  validateRecordAuth(request);
  return value;
}

function newRecord(token, ownerPid, request, legacy, pids) {
  const record = {
    contract: CONTRACT, admissionVersion: ADMISSION_VERSION, token: requireToken(token),
    ownerPid, pids: [...new Set([ownerPid].concat(pids || []))], request, legacy: legacy === true,
  };
  return validateRecord(record, record.token);
}

// Every entry must be a regular <64hex>.json file: an abandoned temp file or any
// other entry is corruption and fails closed rather than being silently dropped.
function recordTokens(recordsDir) {
  let entries;
  try { entries = fs.readdirSync(recordsDir, {withFileTypes: true}); } catch (err) { throw unreadable('records unreadable', err); }
  const tokens = [];
  for (const entry of entries) {
    const name = entry.name;
    const token = name.endsWith('.json') ? name.slice(0, -5) : null;
    if (!entry.isFile() || token === null || !isToken(token)) throw fail(UNREADABLE, 'unexpected entry');
    tokens.push(token);
  }
  return tokens.sort();
}

function readRecord(recordsDir, token) {
  const file = recordFile(recordsDir, token);
  const stat = lstatOrNull(file);
  if (stat === null || !stat.isFile()) throw fail(UNREADABLE, 'record not a regular file');
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { throw unreadable('record not json', err); }
  return validateRecord(parsed, token);
}

function readRecords(recordsDir) {
  return recordTokens(recordsDir).map((token) => readRecord(recordsDir, token));
}

function isLive(pid, kill) {
  if (typeof kill !== 'function') throw fail(UNREADABLE, 'kill probe required');
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    return !(err && err.code === 'ESRCH');
  }
}

function removeRecord(recordsDir, token) {
  try { fs.unlinkSync(recordFile(recordsDir, token)); } catch (err) { throw unreadable('unlink failed', err); }
  store.syncDirectory(recordsDir, fs);
}

// All records are validated before anything is removed, and a record is only
// reaped once every one of its pids is dead.
function reapDeadRecords(recordsDir, kill) {
  const survivors = [];
  for (const record of readRecords(recordsDir)) {
    if (record.pids.some((pid) => isLive(pid, kill))) survivors.push(record);
    else removeRecord(recordsDir, record.token);
  }
  return survivors;
}

// store.writeDurableJson(file, value) writes 0600 and flushes the file. If it
// throws after its rename the record may already be durable: report the failure
// and never claim a rollback.
function writeRecord(recordsDir, record) {
  const valid = validateRecord(record, record.token);
  try {
    store.writeDurableJson(recordFile(recordsDir, valid.token), valid);
  } catch (err) {
    throw unreadable('durable write failed', err);
  }
}


function badPid(pid) { if (!isPid(pid)) throw fail('publication_target_mismatch', 'bad pid'); }
function badKill(kill) { if (typeof kill !== 'function') throw fail('publication_target_mismatch', 'bad kill'); }
function badIdentity(epochId, owner) {
  if (!isText(epochId) || !isText(owner)) throw fail('publication_target_mismatch', 'bad epoch identity');
}
// Revisions use the record schema's positive-safe-integer rule.
function badRevision(revision) { if (!isPid(revision)) throw fail('control_revision_conflict', 'bad expectedRevision'); }
function controlOrFail(root) {
  const control = store.readControl(root);
  if (control === null) throw fail('epoch_not_initialized', 'publication control is not enrolled');
  if (control.installationId !== control.publisherId) throw fail('publisher_required', 'this installation is not the publisher');
  return control;
}
const stateOf = (control, activePublishers) => ({state: control.publication, revision: control.revision, activePublishers});
function sameEpoch(control, epochId, owner) {
  if (control.activeEpochId !== epochId || control.owner !== owner || control.promotion !== null) throw fail('epoch_active', 'other epoch');
}
function commitHeld(root, control) {
  const next = {...control, revision: control.revision + 1, publication: 'held', promotion: null};
  store.replaceControl(root, control.revision, next);
  return next;
}

// Admission records live outside publication-control, including in legacy mode.
function admitPublish(root, request, {pid = process.pid, kill = process.kill} = {}) {
  badKill(kill);
  badPid(pid);
  const normalized = normalizeRequest(request);
  return withAdmissionLock(root, (recordsDir) => {
    const live = reapDeadRecords(recordsDir, kill);
    const { legacy } = policy.assertPublishAllowed(store.readControl(root), normalized);
    if (live.length > 0) throw fail('publication_busy', 'admission live');
    const token = newToken();
    writeRecord(recordsDir, newRecord(token, pid, normalized, legacy, [pid]));
    return {token, ownerPid: pid, legacy};
  });
}

// Join never re-checks the control: an admitted push must still add its git pid and drain during a hold.
function joinPublish(root, token, request, {pid = process.ppid} = {}) {
  const wanted = requireToken(token);
  badPid(pid);
  return withAdmissionLock(root, (recordsDir) => {
    const record = readRecords(recordsDir).find((candidate) => candidate.token === wanted);
    if (record === undefined) throw fail('publication_admission_missing', 'unknown admission');
    const normalized = normalizeRequest(request);
    for (const key of TARGET_KEYS) if (record.request[key] !== normalized[key]) throw fail('publication_target_mismatch', 'binding mismatch');
    for (const key of AUTH_KEYS) if (record.request[key] !== normalized[key]) throw fail('promotion_stale', 'auth mismatch');
    if (!record.pids.includes(pid)) writeRecord(recordsDir, newRecord(record.token, record.ownerPid, record.request, record.legacy, record.pids.concat(pid)));
    return {token: record.token, ownerPid: record.ownerPid, legacy: record.legacy};
  });
}

// An unknown token releases idempotently; a borrowed live pid keeps the record.
function releasePublish(root, token, {pid = process.pid, kill = process.kill} = {}) {
  const wanted = requireToken(token);
  badPid(pid);
  badKill(kill);
  return withAdmissionLock(root, (recordsDir) => {
    const record = readRecords(recordsDir).find((candidate) => candidate.token === wanted);
    if (record === undefined) return {released: true};
    if (record.ownerPid !== pid) throw fail('publication_admission_owner_mismatch', 'not the owner');
    const borrowed = record.pids.filter((candidate) => candidate !== pid);
    if (borrowed.some((candidate) => isLive(candidate, kill))) throw fail('publication_busy', 'borrowed pid live');
    removeRecord(recordsDir, record.token);
    return {released: true};
  });
}

// Reap under an already-transitioned hold: a corrupt record directory throws here, leaving the control holding.
function drain(root, recordsDir, control, kill) {
  const live = reapDeadRecords(recordsDir, kill);
  if (live.length > 0) {
    if (control.publication === 'held') throw fail('publication_busy', 'live admission under held control');
    return stateOf(control, live.length);
  }
  return control.publication === 'held' ? stateOf(control, 0) : stateOf(commitHeld(root, control), 0);
}

// Open -> holding happens BEFORE the records are read, so a failure cannot un-transition the control.
function beginHold(root, {epochId, owner, reason, expectedRevision} = {}, {kill = process.kill} = {}) {
  badKill(kill);
  badIdentity(epochId, owner);
  if (!isText(reason)) throw fail('publication_target_mismatch', 'bad reason');
  badRevision(expectedRevision);
  return withAdmissionLock(root, (recordsDir) => {
    const control = controlOrFail(root);
    if (control.revision !== expectedRevision) throw fail('control_revision_conflict', 'revision moved');
    if (control.publication !== 'open') {
      sameEpoch(control, epochId, owner);
      return drain(root, recordsDir, control, kill);
    }
    const next = {...control, revision: control.revision + 1, publication: 'holding', activeEpochId: epochId, owner, reason, promotion: null};
    store.replaceControl(root, control.revision, next);
    return drain(root, recordsDir, next, kill);
  });
}

// enrollment: the ONE path that may create a v2 control, and the only caller of the store's
// v2 initializer/migration. It runs under the existing admission lock with the SAME lock ordering as
// beginHold (admission lock held, root mutex taken inside the store call, never the reverse), so it
// cannot deadlock against the queue mutex. The store work is synchronous and short — nothing here
// awaits, spawns or touches the network.
//
// A provably dead push record is reaped first (a crashed publisher must not block enrollment
// forever); ANY live push refuses with publication_busy and the control is not touched. An
// unenrolled root is initialized, an existing v1 control is migrated only while held, and an
// existing v2 control refuses with control_already_initialized (the controller owns exact-idempotent
// replay, not this wrapper).
function enrollEventualControl(root, next, {expectedRevision, pid = process.pid, kill = process.kill} = {}) {
  badKill(kill);
  badPid(pid);
  return withAdmissionLock(root, (recordsDir) => {
    const live = reapDeadRecords(recordsDir, kill);
    if (live.length > 0) throw fail('publication_busy', 'admission live');
    const current = store.readControl(root);
    if (current === null) {
      return {action: 'initialized', control: store.initializeEventualControl(root, next)};
    }
    if (current.controlVersion === 2) {
      throw fail('control_already_initialized', 'publication control is already v2');
    }
    return {action: 'migrated', control: store.migrateControlV2(root, expectedRevision, next)};
  });
}

// A held control is idempotent only while nothing is live: held plus a live admission fails closed.
function finishHold(root, {epochId, owner, expectedRevision} = {}, {kill = process.kill} = {}) {
  badKill(kill);
  badIdentity(epochId, owner);
  badRevision(expectedRevision);
  return withAdmissionLock(root, (recordsDir) => {
    const control = controlOrFail(root);
    if (control.publication === 'open') throw fail('epoch_active', 'no hold to finish');
    sameEpoch(control, epochId, owner);
    if (control.revision !== expectedRevision) throw fail('control_revision_conflict', 'revision moved');
    const live = reapDeadRecords(recordsDir, kill);
    if (control.publication === 'held') {
      if (live.length > 0) throw fail('publication_busy', 'live admission under held control');
      return stateOf(control, 0);
    }
    return live.length > 0 ? stateOf(control, live.length) : stateOf(commitHeld(root, control), 0);
  });
}

// The callback runs outside every lock: admit, publish, then always release.
async function withPublishAdmission(root, request, publish, options = {}) {
  if (typeof publish !== 'function') throw fail('publication_target_mismatch', 'publish not a function');
  const receipt = admitPublish(root, request, options);
  let result;
  try { result = await publish(receipt); } catch (err) {
    try { releasePublish(root, receipt.token, options); } catch (cleanupError) { attachCleanupError(err, cleanupError); }
    throw err;
  }
  releasePublish(root, receipt.token, options);
  return result;
}

// The callback failure stays primary; a frozen or primitive primary error is preserved exactly as thrown.
function attachCleanupError(primary, cleanupError) {
  if (primary === null || (typeof primary !== 'object' && typeof primary !== 'function')) return;
  try { primary.cleanupError = cleanupError; } catch (err) { /* expected: a frozen primary cannot accept cleanup metadata; the callback failure is still thrown */ }
}

module.exports = {admitPublish, joinPublish, releasePublish, beginHold, finishHold, enrollEventualControl, withPublishAdmission};
