'use strict';

// The migrate journal and the apply lock.
//
//   <targetRoot>/migrate/journal.json   what the run did, step by step, so it can be resumed
//   <targetRoot>/migrate/lock           O_EXCL + the holder's pid, so two applies cannot interleave
//
// Both live BESIDE the migrated data, under the target root the run writes to -- never under the
// source home, which is read-only for the whole command.
//
// Journal shape (schema 1):
//   { schema: 1, from, home, pathAliases, startedAt, state?, steps: [ { name, state, at, postcondition } ] }
// `state` is absent while an apply is in flight and set to 'rolled-back' or 'finalized' afterwards.
// `steps[].state` is 'started' or 'done': a step is journaled `started` BEFORE it writes
// anything and `done` only after its postcondition holds, so a run that died mid-step is
// distinguishable from one that never reached it. A step a run deliberately did not perform is
// 'skipped' (a data-only run skips integrations and service); it is not `done`. Every write is a tmp
// file + fsync + rename, so a torn write can never leave a half-parsed journal behind.
//
// The lock is a small file created with O_EXCL (`wx`) holding `{ pid, at }`. A second apply refuses
// while the holder is alive; a lock whose holder is gone is stale, and is replaced with the takeover
// recorded in the journal's `lock` field.
//
// This module is pure file/pid work: no planning, no migration, no brand literals. It is required by
// index.js (a sibling) and by its test through the same public surface.

const nodeFs = require('node:fs');
const path = require('node:path');

const JOURNAL_SCHEMA = 1;
const MIGRATE_DIR_NAME = 'migrate';
const JOURNAL_NAME = 'journal.json';
const LOCK_NAME = 'lock';

// The steps of an apply, in order. `done` is the last one: it writes the receipt.
//
// `quiesce` sits between `census` and `snapshot`: it is where an `--apply` stops the
// legacy job and proves the source is quiet BEFORE anything is copied, so every write after the
// snapshot is known to be complete. The journal schema version is unchanged: a step name is data, not
// shape, and an older journal simply has no `quiesce` record (a resumed run then performs it).
//
// `set-aside` and `verify-files` are additive the same way:
//   * `set-aside` is the journaled record of the pre-existing target that `--set-aside-existing-target`
//     renamed out of the way. Its WORK cannot run through the step runner: the journal lives INSIDE
//     the target, so the rename has to happen before the journal exists (index.js explains the
//     ordering). A run that sets nothing aside records no `set-aside` step at all.
//   * `verify-files` is the target-side check of `files-manifest.json` (files-manifest.js): the copy
//     and archive entries by sha256/size, a transform entry by re-deriving it from the source bytes.
const STEPS = Object.freeze([
  'preflight',
  'census',
  'set-aside',
  'quiesce',
  'snapshot',
  'transform-dbs',
  'verify-dbs',
  'transform-files',
  'verify-files',
  'integrations',
  'service',
  'done',
]);

// 'skipped' is a step this run deliberately did not perform (the two that leave this process, on a
// run that is not `--apply`). It is NOT `done`: a later `--apply` finds it undone and runs it.
const STEP_STATES = Object.freeze(['started', 'done', 'skipped']);

function migrateDir(targetRoot) {
  return path.join(targetRoot, MIGRATE_DIR_NAME);
}

function journalPath(targetRoot) {
  return path.join(migrateDir(targetRoot), JOURNAL_NAME);
}

function lockPath(targetRoot) {
  return path.join(migrateDir(targetRoot), LOCK_NAME);
}

// tmp file + fsync + rename: a reader sees either the previous journal or the new one, never a torn
// file. The tmp name carries the pid so two writers can never collide on it.
function writeDurable(file, text, fsImpl) {
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fsImpl.openSync(tmp, 'w', 0o600);
  try {
    fsImpl.writeSync(fd, text);
    fsImpl.fsyncSync(fd);
  } finally {
    fsImpl.closeSync(fd);
  }
  fsImpl.renameSync(tmp, file);
}

function parseJournal(text, file) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // REPORT: a corrupt journal is the operator's to inspect; removing it silently would resume a
    // half-applied run as if it had never started.
    throw new Error(`${file} is not valid JSON; move it aside only if you know this target is not a migrate target`);
  }
  if (!data || typeof data !== 'object' || data.schema !== JOURNAL_SCHEMA || !Array.isArray(data.steps)) {
    throw new Error(`${file} was not written by this migrator (schema ${data && data.schema})`);
  }
  return data;
}

// null when this target has never been applied to; throws only on a journal that exists but is broken.
function readJournal(targetRoot, fsImpl = nodeFs) {
  let text;
  try {
    text = fsImpl.readFileSync(journalPath(targetRoot), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // HANDLE: no journal yet -- nothing was applied here
    throw error; // RETHROW: EACCES and friends must not read as "no journal"
  }
  return parseJournal(text, journalPath(targetRoot));
}

function writeJournal(targetRoot, journal, fsImpl = nodeFs) {
  fsImpl.mkdirSync(migrateDir(targetRoot), { recursive: true, mode: 0o700 });
  writeDurable(journalPath(targetRoot), `${JSON.stringify(journal, null, 2)}\n`, fsImpl);
  return journal;
}

function newJournal({ from, home, pathAliases = [], at, lock = null }) {
  return {
    schema: JOURNAL_SCHEMA,
    from: from || null,
    home: home || null,
    pathAliases: [...(pathAliases || [])].map((alias) => ({ from: alias.from, to: alias.to })),
    startedAt: at,
    lock: lock ? { pid: lock.pid, tookOver: Boolean(lock.tookOver), holder: lock.holder || null } : null,
    steps: [],
  };
}

function stepRecord(journal, name) {
  return (journal.steps || []).find((step) => step && step.name === name) || null;
}

function isStepDone(journal, name) {
  const record = journal && stepRecord(journal, name);
  return Boolean(record && record.state === 'done');
}

function stepState(journal, name) {
  const record = journal && stepRecord(journal, name);
  return record ? record.state : null;
}

function markStep(journal, name, state, { at, postcondition = null } = {}) {
  if (!STEP_STATES.includes(state)) throw new Error(`unknown step state: ${state}`);
  let record = stepRecord(journal, name);
  if (!record) {
    record = { name, state, at, postcondition };
    journal.steps.push(record);
  } else {
    record.state = state;
    record.at = at;
    record.postcondition = postcondition;
  }
  return record;
}

function defaultIsAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error && error.code === 'EPERM') return true; // alive, but owned by another user
    return false; // HANDLE: ESRCH (and anything else) reads as "not there"
  }
}

function readLock(targetRoot, fsImpl = nodeFs) {
  try {
    return JSON.parse(fsImpl.readFileSync(lockPath(targetRoot), 'utf8'));
  } catch {
    // HANDLE: an unreadable or corrupt lock has no live holder to protect -- treat it as stale and
    // let the caller take it over (the takeover is recorded in the journal).
    return null;
  }
}

/**
 * Take the apply lock under the target root.
 *
 * @returns {{ acquired: boolean, pid: number|null, holder: object|null, tookOver: boolean }}
 */
// A lock whose holder is alive refuses (even if that holder is this process: an apply must never
// silently interleave with a run that is already holding it); a lock whose holder is gone is stale and
// is replaced, with the takeover returned for the journal.
function acquireLock(targetRoot, { fs: fsImpl = nodeFs, pid = process.pid, isAlive = defaultIsAlive, at = new Date().toISOString() } = {}) {
  fsImpl.mkdirSync(migrateDir(targetRoot), { recursive: true, mode: 0o700 });
  const file = lockPath(targetRoot);
  const payload = `${JSON.stringify({ pid, at })}\n`;
  let created = false;
  try {
    const fd = fsImpl.openSync(file, 'wx', 0o600); // O_CREAT|O_EXCL: the atomic "is anyone else applying?"
    try {
      fsImpl.writeSync(fd, payload);
      fsImpl.fsyncSync(fd);
    } finally {
      fsImpl.closeSync(fd);
    }
    created = true;
  } catch (error) {
    if (!error || error.code !== 'EEXIST') throw error; // RETHROW: a lock we cannot even create is not a conflict
  }
  if (created) return { acquired: true, pid, holder: null, tookOver: false };

  const holder = readLock(targetRoot, fsImpl);
  if (holder && isAlive(holder.pid)) return { acquired: false, pid, holder, tookOver: false };
  writeDurable(file, payload, fsImpl);
  return { acquired: true, pid, holder, tookOver: true };
}

function releaseLock(targetRoot, fsImpl = nodeFs) {
  fsImpl.rmSync(lockPath(targetRoot), { force: true });
}

module.exports = {
  JOURNAL_SCHEMA,
  MIGRATE_DIR_NAME,
  JOURNAL_NAME,
  LOCK_NAME,
  STEPS,
  STEP_STATES,
  migrateDir,
  journalPath,
  lockPath,
  readJournal,
  writeJournal,
  newJournal,
  stepRecord,
  stepState,
  isStepDone,
  markStep,
  defaultIsAlive,
  readLock,
  acquireLock,
  releaseLock,
};
