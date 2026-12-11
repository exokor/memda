'use strict';

// Set-aside: an existing target is renamed aside instead of deleted.
//
// A pre-existing `~/.memda` (or any other non-empty target) without a migrate journal is never
// deleted, merged into or copied over. With `--set-aside-existing-target` the migrator renames it --
// one `rename(2)` inside the target's own parent directory, same filesystem -- to
// `<target>.pre-migrate-<UTC stamp>`, and proceeds into a fresh target. Without the flag the refusal
// stays exactly as it was, except that its text now names the flag.
//
// Nothing here is allowed to copy-and-delete: a rename either happened or it did not. A rename that
// fails (EXDEV because the target's parent is not where the target is, EACCES, ENOTEMPTY on the
// destination) is a refusal that names the path and leaves everything where it was; the operator moves
// it aside themselves.
//
// The manifest is the proof the rollback checks: a sha256 (bytes, sha256, mode) per regular file,
// same schema 1 shape as files-manifest.json and backup.js's manifest.json, taken from the tree as it
// is just before the rename. `--rollback` re-reads the set-aside tree against that manifest before it
// renames it back, so "the pre-existing target was restored byte for byte" is evidence rather than a
// promise. A rollback that cannot restore it refuses, naming the path, and never deletes it.
//
// This module is pure file work on paths the caller resolved: no planning, no brand literals, no
// service. It is required by index.js and rollback.js (siblings).

const fs = require('node:fs');
const path = require('node:path');

const { MANIFEST_SCHEMA, manifestPath, sha256FileSync, writeManifestFile } = require('./files-manifest');
const { markStep } = require('./journal');

// `<target>.pre-migrate-<UTC stamp>`: the same parent directory, so the rename stays on one
// filesystem (a copy would be a second, silently incomplete way to move the owner's data).
const SET_ASIDE_PREFIX = '.pre-migrate-';
// The manifest's own name under the fresh target's migrate/ dir. It describes the directory that was
// moved aside, and it is read (never written) by --rollback.
const MANIFEST_NAME = 'set-aside-manifest.json';

function setAsideManifestPath(targetRoot) {
  return path.join(targetRoot, 'migrate', MANIFEST_NAME);
}

// The UTC stamp is filesystem-safe (the colons and the dot of an ISO timestamp become dashes) and
// sorts chronologically.
function setAsideStamp(at) {
  return String(at === undefined || at === null ? new Date().toISOString() : at).replace(/[:.]/g, '-');
}

function setAsidePathFor(targetRoot, at) {
  return `${targetRoot}${SET_ASIDE_PREFIX}${setAsideStamp(at)}`;
}

// One entry per regular file, in sorted order. Directories and symlinks carry no bytes of their own
// (a symlink is recreated, never followed), so they get no entry -- which also means the journal and
// lock a rollback writes into the restored tree afterwards cannot make the comparison below read as a
// difference.
function hashTree(root, fsImpl = fs) {
  const entries = [];
  const walk = (dir, rel) => {
    let names;
    try {
      names = fsImpl.readdirSync(dir).sort();
    } catch {
      // REPORT: an unreadable directory would hide files from the manifest, so it is recorded as a
      // gap rather than skipped silently.
      entries.push({ rel: rel ? `${rel}/` : '', action: 'archive', bytes: null, sha256: null, mode: null, unreadable: true });
      return;
    }
    for (const name of names) {
      const abs = path.join(dir, name);
      const relPath = rel ? `${rel}/${name}` : name;
      let stat;
      try {
        stat = fsImpl.lstatSync(abs);
      } catch {
        continue; // expected: an entry that vanished between readdir and lstat carries no bytes
      }
      if (stat.isSymbolicLink()) continue; // recorded nowhere: a link has no bytes to hash
      if (stat.isDirectory()) {
        walk(abs, relPath);
        continue;
      }
      if (!stat.isFile()) continue; // expected: a socket, fifo or device is not carried
      entries.push({ rel: relPath, action: 'archive', bytes: stat.size, sha256: sha256FileSync(abs, fsImpl), mode: stat.mode & 0o7777 });
    }
  };
  walk(root, '');
  return entries;
}

// The set-aside directory's manifest: read-only, taken from the tree exactly as the rename will move
// it. Same schema 1 shape as files-manifest.json (schema, at, entries) -- nothing here says WHICH tree
// it describes: its path under the fresh target's migrate/ and the journal's own `setAside` record do.
function treeManifest({ root, at, fs: fsImpl = fs }) {
  return { schema: MANIFEST_SCHEMA, at: at === undefined ? null : at, entries: hashTree(root, fsImpl) };
}

// Write the manifest into the FRESH target's migrate/ dir (the manifest describes the directory that
// moved aside, so it cannot live inside it: a rollback must still be able to read it afterwards).
function writeSetAsideManifest({ targetRoot, manifest, fs: fsImpl = fs }) {
  return writeManifestFile(setAsideManifestPath(targetRoot), manifest, fsImpl);
}

// Read the recorded manifest back, before anything is removed. null when the target has none.
function readSetAsideManifest({ targetRoot, fs: fsImpl = fs }) {
  const file = setAsideManifestPath(targetRoot);
  let text;
  try {
    text = fsImpl.readFileSync(file, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return null; // HANDLE: a run that set nothing aside has none
    throw error; // RETHROW: EACCES must not read as "no set-aside"
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    // REPORT: a corrupt manifest names itself; reading it as absent would skip the restore check.
    throw new Error(`${file} is not valid JSON`);
  }
  if (!data || data.schema !== MANIFEST_SCHEMA || !Array.isArray(data.entries)) {
    throw new Error(`${file} is not a schema ${MANIFEST_SCHEMA} ${MANIFEST_NAME}`);
  }
  return data;
}

// Is the tree at `root` still the one the manifest recorded? One line per difference.
function compareTree({ root, manifest, fs: fsImpl = fs }) {
  const after = hashTree(root, fsImpl);
  const byRel = new Map(after.map((entry) => [entry.rel, entry]));
  const mismatches = [];
  for (const entry of manifest.entries) {
    const now = byRel.get(entry.rel);
    if (!now) {
      mismatches.push(`${entry.rel}: missing`);
      continue;
    }
    if (now.unreadable || entry.unreadable) {
      mismatches.push(`${entry.rel}: unreadable`);
      continue;
    }
    if (now.bytes !== entry.bytes || now.sha256 !== entry.sha256 || now.mode !== entry.mode) {
      mismatches.push(`${entry.rel}: the bytes differ from the manifest`);
    }
    byRel.delete(entry.rel);
  }
  for (const rel of byRel.keys()) mismatches.push(`${rel}: not in the manifest`);
  return { ok: mismatches.length === 0, mismatches };
}

/**
 * Rename a pre-existing target aside. One `rename(2)`, never a copy-and-delete.
 *
 * The manifest is taken BEFORE the rename (read-only, so what it describes is what moves) and the
 * caller writes it into the fresh target afterwards.
 *
 * @returns {{ ok: boolean, to: string, manifest: object, reason?: string }}
 */
function performSetAside({ targetRoot, fs: fsImpl = fs, at }) {
  const to = setAsidePathFor(targetRoot, at);
  if (fsImpl.existsSync(to)) {
    return { ok: false, to, manifest: null, reason: `refusing: ${to} already exists, so the pre-existing target cannot be set aside under that name; move it away and run --apply again` };
  }
  const manifest = treeManifest({ root: targetRoot, at, fs: fsImpl });
  try {
    fsImpl.renameSync(targetRoot, to);
  } catch (error) {
    // HANDLE: EXDEV (a target whose parent sits on another filesystem), EACCES and friends are the
    // operator's to fix. Nothing was deleted and nothing was copied: the tree is exactly where it was.
    const code = (error && error.code) || (error && error.message) || String(error);
    return { ok: false, to, manifest, reason: `cannot set aside the pre-existing target ${targetRoot} as ${to}: ${code}; nothing was deleted -- move it aside yourself and run --apply again` };
  }
  return { ok: true, to, manifest };
}

/**
 * First half: the set-aside directory still matches its manifest. Read-only, so a rollback can
 * refuse BEFORE it removes the migrated copy.
 *
 * @returns {{ ok: boolean, reason?: string, files: number }}
 */
function checkSetAside({ to, manifest, fs: fsImpl = fs }) {
  if (!fsImpl.existsSync(to)) {
    return { ok: false, files: 0, reason: `the set-aside target ${to} is not there, so it cannot be restored` };
  }
  const before = compareTree({ root: to, manifest, fs: fsImpl });
  if (!before.ok) {
    return { ok: false, files: 0, reason: `the set-aside target ${to} no longer matches its manifest (${before.mismatches[0]}); refusing to rename it back` };
  }
  return { ok: true, files: manifest.entries.length };
}

/**
 * Second half: rename the set-aside directory back onto the (now empty) target root, then prove
 * the result is byte-identical to the manifest. Never deletes anything.
 *
 * @returns {{ ok: boolean, files: number, reason?: string }}
 */
function restoreSetAside({ targetRoot, to, manifest, fs: fsImpl = fs }) {
  if (fsImpl.existsSync(targetRoot)) {
    return { ok: false, files: 0, reason: `cannot restore ${to} as ${targetRoot}: the path is still there; remove the migrated copy first (this run did not delete it)` };
  }
  try {
    fsImpl.renameSync(to, targetRoot);
  } catch (error) {
    // HANDLE: the rename is the only write here; on failure the set-aside dir is untouched and the
    // operator is told exactly which path to look at.
    const code = (error && error.code) || (error && error.message) || String(error);
    return { ok: false, files: 0, reason: `cannot restore ${to} as ${targetRoot}: ${code}; the set-aside directory is untouched` };
  }
  const after = compareTree({ root: targetRoot, manifest, fs: fsImpl });
  if (!after.ok) {
    return { ok: false, files: manifest.entries.length, reason: `the restored target ${targetRoot} does not match its manifest (${after.mismatches[0]})` };
  }
  return { ok: true, files: manifest.entries.length };
}

// ---- the three call sites index.js needs ----------------------------------------------------------
//
// They are here (rather than inline in index.js, which is at its file-size cap) so the flag, the refusal
// text, the rename and the journal record all come from one module and cannot drift apart.

// The refusal a non-empty target produces without the flag. It names the flag and the name the
// directory would move to, so the operator does not have to guess either.
function setAsideRefusal(targetRoot) {
  return `refusing: the target ${targetRoot} already exists and is not empty; pass --set-aside-existing-target to rename it to <target>${SET_ASIDE_PREFIX}<UTC stamp> first (it is never deleted)`;
}

// The dry run's report: what WOULD happen, and nothing else. The stamp is the run's own clock, so the
// path a `--dry-run` prints is the path the real run would use at that moment.
function wouldSetAside(targetRoot, at) {
  return { action: 'would-set-aside', from: targetRoot, to: setAsidePathFor(targetRoot, at), at, files: null };
}

// The stage itself: rename (or refuse), then write the manifest of what moved into the FRESH target.
//
// ORDERING (the reason this cannot be a runner step): the journal lives INSIDE the target, so the rename
// has to happen before the journal exists -- otherwise the journal would be renamed away with the old
// target, and a fresh target cannot be created while the old one still holds the name. The caller
// therefore runs this between the complete plan and the lock, and records the step in the new journal
// afterwards (recordSetAsideStep).
function runSetAsideStage({ targetRoot, fs: fsImpl = fs, at }) {
  const outcome = performSetAside({ targetRoot, fs: fsImpl, at });
  const record = {
    action: 'set-aside',
    from: targetRoot,
    to: outcome.to,
    at,
    files: outcome.manifest ? outcome.manifest.entries.length : 0,
  };
  if (outcome.ok) writeSetAsideManifest({ targetRoot, manifest: outcome.manifest, fs: fsImpl });
  return { ok: outcome.ok, reason: outcome.reason, record };
}

// Record the stage in the fresh target's journal, as a step that is already done, with the new path --
// which is what `--status` prints and what `--rollback` reads back to find the directory again.
function recordSetAsideStep({ journal, record }) {
  markStep(journal, 'set-aside', 'done', { at: record.at, postcondition: `pre-existing target moved aside to ${record.to}` });
  journal.setAside = {
    from: record.from,
    to: record.to,
    at: record.at,
    files: record.files,
    manifest: `migrate/${MANIFEST_NAME}`,
  };
  return journal.setAside;
}

module.exports = {
  SET_ASIDE_PREFIX,
  MANIFEST_NAME,
  setAsideStamp,
  setAsidePathFor,
  setAsideManifestPath,
  hashTree,
  treeManifest,
  writeSetAsideManifest,
  readSetAsideManifest,
  compareTree,
  performSetAside,
  checkSetAside,
  restoreSetAside,
  setAsideRefusal,
  wouldSetAside,
  runSetAsideStage,
  recordSetAsideStep,
};
