'use strict';

// No-data-loss rollback: the migrated copy under the target data home is SET ASIDE, never deleted.
//
// `migrate --rollback` (lib/migrate/rollback.js) and `switch --rollback` (lib/cutover/switch.js) both
// end a cut-over. Up to here the rollback removed every top-level entry of the target home (it IS a
// copy: the source home is untouched). That is still a data loss for everything the NEW build wrote
// into that home after the switch -- sessions, memories, settings -- so instead of `rmSync` the whole
// tree is RENAMED into one stamped folder under the switch's own cutover dir:
//
//   <home>/<current home dir>-cutover/rolled-back/<UTC stamp>/<the entries that were in the home>
//
// One `rename(2)` per top-level entry, inside a 0700 parent, on the SAME filesystem: a rename either
// happened or it did not, and there is no copy-then-delete path here at all (the same rule
// set-aside.js writes for the pre-existing target). A rename that cannot run -- another filesystem
// (statSync().dev differs), the stamped name already taken, a read-only parent -- is a REFUSAL that
// names the path and changes nothing; the operator moves the tree aside themselves.
//
// `planRollbackKeep` is the read-only half (it writes nothing: no directory, no journal, no sidecar),
// so the two dry runs can print exactly what a real rollback would set aside; `performRollbackKeep`
// is the one write. `keepFileBeside` is the same rule for ONE file: a file a restore is about to
// overwrite -- because it changed after the run wrote it -- is renamed to `<file>.rolled-back-<UTC>`
// first, so nothing is ever overwritten without keeping what was there.
//
// Privacy: this module counts rows and names tables. A cell value is never read, returned or stored.

const nodeFs = require('node:fs');
const nodePath = require('node:path');

const { CUTOVER_DIR_SUFFIX } = require('../service-unit');
const { MIGRATE_DIR_NAME } = require('../migrate/journal');
const { openReadOnly, rowCounts, isSqliteFile } = require('../migrate/nested-sqlite');

// The folder the rolled-back entries land in, under the switch's own cutover dir (service-unit.js
// CUTOVER_DIR_SUFFIX), and the suffix a single kept-beside file carries.
const ROLLED_BACK_DIR_NAME = 'rolled-back';
const SIBLING_SUFFIX = '.rolled-back-';

// A UTC stamp that is filesystem-safe (the colons and the dot of an ISO timestamp become dashes) and
// sorts chronologically -- the set-aside module's own rule, spelled once more here because the two
// stamps name different things and neither may drift into the other.
function rollbackStamp(at) {
  return String(at === undefined || at === null ? new Date().toISOString() : at).replace(/[:.]/g, '-');
}

// `<targetRoot>-cutover`: the driver's own state dir, a SIBLING of the target data home. Derived from
// the target root alone (never re-spelled from a brand literal), so the migrator and the switch agree
// on it by construction.
function cutoverDirFor(targetRoot) {
  return `${targetRoot}${CUTOVER_DIR_SUFFIX}`;
}

function keptParentFor(targetRoot) {
  return nodePath.join(cutoverDirFor(targetRoot), ROLLED_BACK_DIR_NAME);
}

function keptRootFor(targetRoot, at) {
  return nodePath.join(keptParentFor(targetRoot), rollbackStamp(at));
}

// The path a kept-beside file takes: `<file>.rolled-back-<UTC>`, with a numeric tail when even that
// is taken -- never an overwrite, whatever is already there.
function keptBesidePathFor(file, at, fsImpl = nodeFs) {
  const base = `${file}${SIBLING_SUFFIX}${rollbackStamp(at)}`;
  if (!fsImpl.existsSync(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}.${n}`;
    if (!fsImpl.existsSync(candidate)) return candidate;
  }
}

// `<name>.rolled-back-<UTC>.md`: the name a memory file takes when the legacy project memory dir
// already holds a file of that name (a clash is written beside, never overwritten).
function memoryKeptName(name, at) {
  return `${String(name)}${SIBLING_SUFFIX}${rollbackStamp(at)}.md`;
}

// The nearest existing ancestor of `dir` (the directory a rename into `dir` would actually land in).
function nearestExisting(dir, fsImpl = nodeFs) {
  let current = dir;
  for (;;) {
    if (fsImpl.existsSync(current)) return current;
    const up = nodePath.dirname(current);
    if (up === current) return current;
    current = up;
  }
}

// Every regular file under `root`, as `{ rel, bytes, mtimeMs }`, sorted by rel. A symlink, socket or
// device carries no bytes of its own and is not counted (it moves with its parent entry regardless).
// `skipTop` names top-level entries to leave out (the migrator's own `migrate/` dir).
function measureTree(root, fsImpl = nodeFs, { skipTop = [] } = {}) {
  const files = [];
  let bytes = 0;
  const walk = (dir, rel) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      // REPORT: an unreadable directory holds files this count cannot see; the caller reports counts,
      // so it is left out rather than guessed at.
      return;
    }
    for (const name of names) {
      if (rel === '' && skipTop.includes(name)) continue;
      const abs = nodePath.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        stat = fsImpl.lstatSync(abs);
      } catch {
        continue; // expected: an entry that vanished between readdir and lstat carries no bytes
      }
      if (stat.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (!stat.isFile()) continue; // expected: a link or socket is not counted as a file
      files.push({ rel: relPath, bytes: stat.size, mtimeMs: stat.mtimeMs });
      bytes += stat.size;
    }
  };
  walk(root, '');
  return { files, bytes };
}

// Table names and row counts of every SQLite database under `root`, as `{ <relPath>: { <table>: n } }`.
// Read-only, through nested-sqlite.js's one opener: no journal_mode is ever changed and
// every handle is closed. A database SQLite refuses to read is recorded as `null` -- a fact about the
// store, not a failure of the rollback.
function tableCounts(root, files, fsImpl = nodeFs) {
  const tables = {};
  for (const entry of files) {
    if (!/\.(db|sqlite|sqlite3)$/i.test(entry.rel)) continue;
    const abs = nodePath.join(root, entry.rel);
    try {
      if (!isSqliteFile(abs, fsImpl)) continue;
    } catch {
      continue; // expected: a file that vanished mid-scan is not a database to count
    }
    let db = null;
    try {
      db = openReadOnly(abs, { file: abs, operation: 'count the rows of' });
      tables[entry.rel] = rowCounts(db);
    } catch {
      // HANDLE: an unreadable or un-countable database is recorded as null; the rollback still moves
      // the file, and the count is evidence, never a precondition.
      tables[entry.rel] = null;
    } finally {
      if (db) db.close();
    }
  }
  return tables;
}

/**
 * READ-ONLY. What a rollback would set aside: the stamped folder, the top-level entries that would
 * move into it, how many files and bytes they hold, how many files were written after the migrate
 * journal's apply time, and the per-table row counts of the SQLite databases among them.
 *
 * `dryRun: true` reads no database at all: opening one can create `-wal`/`-shm` sidecars beside it,
 * and a dry run writes nothing.
 *
 * @returns {{ ok: boolean, reason?: string, at, to, parent, targetRoot, entries: string[], files: number,
 *             bytes: number, writtenSinceSwitch: { files: number|null, tables: object|null, baseline: string } }}
 */
function planRollbackKeep({ targetRoot, fs: fsImpl = nodeFs, now, journal = null, dryRun = false } = {}) {
  const at = typeof now === 'function' ? now() : (now === undefined || now === null ? new Date().toISOString() : now);
  const to = keptRootFor(targetRoot, at);
  const parent = keptParentFor(targetRoot);
  const empty = { at, to, parent, targetRoot, entries: [], files: 0, bytes: 0, writtenSinceSwitch: { files: null, tables: null, baseline: 'none' } };
  let stat;
  try {
    stat = fsImpl.statSync(targetRoot);
  } catch (error) {
    // HANDLE: an absent target home has nothing to set aside; the caller reports that, exit 0.
    return { ok: false, refused: false, reason: `nothing to set aside: ${targetRoot} is not there`, ...empty };
  }
  if (!stat.isDirectory()) {
    return { ok: false, refused: true, reason: `refusing: ${targetRoot} is not a directory, so the new home cannot be set aside`, ...empty };
  }
  if (fsImpl.existsSync(to)) {
    return { ok: false, refused: true, reason: `refusing: ${to} already exists, so the new home cannot be set aside under that name; move that directory away and run --rollback again -- nothing was moved`, ...empty };
  }
  // The rename moves `<targetRoot>/<entry>` into `parent/<stamp>/<entry>`: both sides have to be on
  // ONE filesystem, or the rename is not a rename. Checked against the nearest existing ancestor of
  // the destination (the cutover dir may not exist yet).
  const holder = nearestExisting(parent, fsImpl);
  let holderDev = null;
  try {
    holderDev = fsImpl.statSync(holder).dev;
  } catch {
    holderDev = null; // HANDLE: a holder that cannot be stat'd reads as "unknown", never as "same"
  }
  if (holderDev === null || holderDev !== stat.dev) {
    return { ok: false, refused: true, reason: `refusing: ${to} would be on another filesystem than ${targetRoot} (dev ${holderDev} vs ${stat.dev}); this rollback renames, never copies -- move the target aside yourself and run --rollback again -- nothing was moved`, ...empty };
  }
  const skipTop = [MIGRATE_DIR_NAME];
  const disk = measureTree(targetRoot, fsImpl, { skipTop });
  const appliedAt = journal && journal.startedAt ? Date.parse(journal.startedAt) : NaN;
  const filesSince = Number.isFinite(appliedAt) ? disk.files.filter((entry) => entry.mtimeMs > appliedAt).length : null;
  const tables = dryRun ? null : tableCounts(targetRoot, disk.files, fsImpl);
  return {
    ok: true,
    refused: false,
    at,
    to,
    parent,
    targetRoot,
    entries: fsImpl.readdirSync(targetRoot).sort().filter((name) => !skipTop.includes(name)),
    files: disk.files.length,
    bytes: disk.bytes,
    writtenSinceSwitch: { files: filesSince, tables, baseline: 'none' },
  };
}

/**
 * The report of what a rollback actually set aside, read back from the folder it landed in: files,
 * bytes, files written after `appliedAt` (the migrate journal's apply time), and the per-table row
 * counts of the SQLite databases among them. Counts and names only -- never a value.
 *
 * @returns {{ to: string, files: number, bytes: number, writtenSinceSwitch: { files: number|null, tables: object, baseline: string } }}
 */
function summarizeKept({ to, appliedAt, fs: fsImpl = nodeFs } = {}) {
  const disk = measureTree(to, fsImpl);
  const filesSince = Number.isFinite(appliedAt) ? disk.files.filter((entry) => entry.mtimeMs > appliedAt).length : null;
  return {
    to,
    files: disk.files.length,
    bytes: disk.bytes,
    writtenSinceSwitch: { files: filesSince, tables: tableCounts(to, disk.files, fsImpl), baseline: 'none' },
  };
}

/** The apply time a report compares against: the migrate journal's own start, or NaN when it has none. */
function appliedAtOf(journal) {
  return journal && journal.startedAt ? Date.parse(journal.startedAt) : NaN;
}

/**
 * Move ONE top-level entry of `dir` into the folder `to` (creating it 0700 first). The set-aside
 * restore needs the target root's path free, and the migrator's own `migrate/` dir is the one entry
 * the integrations step still needs in place -- so it moves here, last, rather than with the rest.
 */
function moveEntryInto({ dir, name, to, fs: fsImpl = nodeFs }) {
  fsImpl.mkdirSync(to, { recursive: true, mode: 0o700 });
  if (typeof fsImpl.chmodSync === 'function') fsImpl.chmodSync(to, 0o700);
  fsImpl.renameSync(nodePath.join(dir, name), nodePath.join(to, name));
  return nodePath.join(to, name);
}

/**
 * The one write: move every top-level entry of `plan.targetRoot` into `plan.to`, inside a 0700 parent.
 * Nothing is copied and nothing is deleted -- and the mode of every entry is whatever it had, because
 * a rename never rewrites permission bits.
 *
 * A rename that fails part-way keeps everything it already moved (under `to`) and reports it: the
 * caller records the path, so nothing is unreachable even then.
 *
 * @returns {{ ok: boolean, to: string, files: number, bytes: number, movedEntries: string[], reason?: string }}
 */
function performRollbackKeep({ plan, fs: fsImpl = nodeFs } = {}) {
  if (!plan || !plan.ok) return { ok: false, to: plan && plan.to, files: 0, bytes: 0, movedEntries: [], reason: (plan && plan.reason) || 'nothing to set aside' };
  try {
    fsImpl.mkdirSync(plan.parent, { recursive: true, mode: 0o700 });
    if (typeof fsImpl.chmodSync === 'function') fsImpl.chmodSync(plan.parent, 0o700);
  } catch (error) {
    // HANDLE: an unwritable cutover dir is the operator's to fix; nothing under the target home moved.
    const code = (error && error.code) || (error && error.message) || String(error);
    return { ok: false, to: plan.to, files: 0, bytes: 0, movedEntries: [], reason: `cannot create ${plan.parent}: ${code}; nothing was moved` };
  }
  try {
    fsImpl.mkdirSync(plan.to, { mode: 0o700 }); // NOT recursive: EEXIST is the check, not a merge
  } catch (error) {
    const code = (error && error.code) || (error && error.message) || String(error);
    return { ok: false, to: plan.to, files: 0, bytes: 0, movedEntries: [], reason: `cannot set the new home aside as ${plan.to}: ${code}; nothing was moved` };
  }
  const movedEntries = [];
  try {
    for (const name of plan.entries) {
      fsImpl.renameSync(nodePath.join(plan.targetRoot, name), nodePath.join(plan.to, name));
      movedEntries.push(name);
    }
  } catch (error) {
    // REPORT: everything already moved stays under `to` (nothing is lost); the caller names the path
    // and the entry that failed.
    const code = (error && error.code) || (error && error.message) || String(error);
    return {
      ok: false,
      to: plan.to,
      files: plan.files,
      bytes: plan.bytes,
      movedEntries,
      reason: `cannot finish moving ${plan.targetRoot} aside as ${plan.to}: ${code}; ${movedEntries.length} of ${plan.entries.length} entr(ies) moved there, nothing was deleted`,
    };
  }
  return { ok: true, to: plan.to, files: plan.files, bytes: plan.bytes, movedEntries };
}

/**
 * Keep one file beside, at `<file>.rolled-back-<UTC>` (mode kept -- a rename), and return the path it
 * landed on. Used before a restore overwrites a file that changed since this run wrote it.
 */
function keepFileBeside(file, at, fsImpl = nodeFs) {
  const kept = keptBesidePathFor(file, at, fsImpl);
  fsImpl.mkdirSync(nodePath.dirname(kept), { recursive: true });
  fsImpl.renameSync(file, kept);
  return kept;
}

/** Count the regular files under `dir` (read-only), for the `--delete-rolled-back` report. */
function countFiles(dir, fsImpl = nodeFs) {
  return measureTree(dir, fsImpl).files.length;
}

// The one thing under a set-aside tree that is NOT data: the no-respawn sentinel the rollback's own
// service uninstall writes before it tears the new job down (service-unit.js `sentinelPath` ->
// `<home>/<current home dir>/logs/.ctm-no-respawn`, honoured by packages/ctm/lib/launchd-recovery.js).
// It suppressed launchd self-recovery while the machine was being put back; once the entries above move
// into the set-aside folder it rides along as a stale sentinel, so the rollback removes it there.
const NO_RESPAWN_MARKER = nodePath.join('logs', '.ctm-no-respawn');

/**
 * Finish a rollback: the migrator's own rollback moves every top-level entry of the target home
 * EXCEPT its own `migrate/` dir (its journal, files manifest and integration backups have to stay until
 * its integrations step has run), and when there was no pre-existing target to rename back, that dir is
 * what is left -- so the "new home" still exists and the next switch finds one where there should be
 * none. Move it into the SAME set-aside folder (one rename, mode kept, never deleted) and drop the
 * now-empty directory. A target that still holds anything else is a RESTORED pre-existing tree (the
 * migrator renamed the operator's own home back onto the path) or data this function must not touch, and
 * is left exactly as it is.
 *
 * @returns {{ moved: boolean, to?: string, reason?: string }}
 */
function finishRollbackKeep({ targetRoot, to, fs: fsImpl = nodeFs } = {}) {
  if (!to) return { moved: false, reason: 'no set-aside folder to move the residue into' };
  if (!fsImpl.existsSync(targetRoot)) return { moved: false, reason: `${targetRoot} is already gone` };
  let left;
  try {
    left = fsImpl.readdirSync(targetRoot).sort();
  } catch (error) {
    const code = (error && error.code) || (error && error.message) || String(error);
    return { moved: false, reason: `cannot read ${targetRoot}: ${code}` };
  }
  if (left.length !== 1 || left[0] !== MIGRATE_DIR_NAME) {
    return { moved: false, reason: `${targetRoot} still holds ${left.join(', ') || 'nothing'}; left in place` };
  }
  try {
    moveEntryInto({ dir: targetRoot, name: MIGRATE_DIR_NAME, to, fs: fsImpl });
    fsImpl.rmdirSync(targetRoot); // empty by now: its only entry moved, nothing was deleted
  } catch (error) {
    const code = (error && error.code) || (error && error.message) || String(error);
    return { moved: false, reason: `cannot move ${nodePath.join(targetRoot, MIGRATE_DIR_NAME)} aside as ${nodePath.join(to, MIGRATE_DIR_NAME)}: ${code}` };
  }
  return { moved: true, to };
}

/**
 * Remove the no-respawn sentinel from a set-aside folder, and return the path it was at (or null). It is
 * teardown state, not data, and `planServiceInstall` clears a stale one on the next install; a rollback
 * that carried it into the kept tree must not leave it there.
 */
function removeNoRespawnMarker({ to, fs: fsImpl = nodeFs } = {}) {
  if (!to) return null;
  const marker = nodePath.join(to, NO_RESPAWN_MARKER);
  if (!fsImpl.existsSync(marker)) return null;
  fsImpl.rmSync(marker, { force: true });
  return marker;
}

/** Read a JSON file, or null when it is absent/unreadable -- a report helper, never a refusal. */
function readJsonIfAny(file, fsImpl = nodeFs) {
  try {
    return JSON.parse(fsImpl.readFileSync(file, 'utf8'));
  } catch {
    return null; // HANDLE: an absent or unparsable journal contributes no recorded path
  }
}

module.exports = {
  ROLLED_BACK_DIR_NAME,
  NO_RESPAWN_MARKER,
  SIBLING_SUFFIX,
  rollbackStamp,
  cutoverDirFor,
  keptParentFor,
  keptRootFor,
  keptBesidePathFor,
  memoryKeptName,
  measureTree,
  tableCounts,
  planRollbackKeep,
  performRollbackKeep,
  summarizeKept,
  appliedAtOf,
  moveEntryInto,
  keepFileBeside,
  countFiles,
  finishRollbackKeep,
  removeNoRespawnMarker,
  readJsonIfAny,
};
