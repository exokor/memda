'use strict';

// CTM must never
// unlink/rm a provider session transcript (Claude `.jsonl`/`.jsonl.bak`, or its sibling
// `<id>/` dir) under the safe transcript roots -- they are the user's only copy. This module
// is the ONE place that moves such artifacts, atomically (fs.rename, same volume as HOME),
// into a per-instance trash dir instead of deleting them. Every dep is injected so the
// mechanism is unit-testable without booting server.js.
//
// Async throughout (fs.promises) -- main-thread-lint.js forbids sync fs
// calls in lib/ (this runs on the main thread, off server.js's request handlers). Callers
// (server.js's apiDeleteSession/apiCleanEmptySessions, both already async) await it.
//
// Two callers today (server.js): DELETE /api/session's _deleteSessionArtifacts, and
// apiCleanEmptySessions step 1's empty-file sweep. Both are thin wrappers around
// trashSessionArtifacts() here.

const fsPromisesDefault = require('fs').promises;
const path = require('path');
const crypto = require('crypto');

// Index-aligned with server.js's _safeSessionArtifactRootPaths() order:
// [~/.claude/projects, MEMDA_SESSIONS_DIR, codex sessions dir].
const ROOT_LABELS = ['claude-projects', 'memda-sessions', 'codex-sessions'];

function _resolveRootLabel(resolvedPath, roots) {
  for (let i = 0; i < roots.length; i++) {
    const root = path.resolve(roots[i]);
    if (resolvedPath === root || resolvedPath.startsWith(root + path.sep)) {
      return { label: ROOT_LABELS[i] || `root-${i}`, root };
    }
  }
  return null;
}

function _timestampTag(now) {
  // YYYYMMDDTHHMMSSZ -- sorts lexicographically = chronologically, which
  // findTrashedTranscript() relies on for "newest first".
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '') + 'Z';
}

// Async existence check (fs.promises has no existsSync equivalent) -- true only when the path
// resolves to SOMETHING (lstat, so a broken symlink still counts as "exists" here); any other
// error (permission, etc.) is also treated as "does not exist" -- same conservative posture the
// old existsSync-based checks had.
async function _pathExists(fsImpl, targetPath) {
  try {
    await fsImpl.lstat(targetPath);
    return true;
  } catch {
    return false;
  }
}

// A candidate is a transcript artifact -- never an
// arbitrary file, a whole project dir, or a root -- only when it is either (a) a regular,
// non-symlink file whose basename ends `.jsonl`/`.jsonl.bak`, (b) a non-symlink directory
// whose sibling `<dir>.jsonl` or `<dir>.jsonl.bak` was ALSO passed to this same call, or (c)
// a non-symlink file that is a SIDECAR of an accepted `.jsonl` in this same
// call (`<id>.jsonl.cursor.json`, `<id>.jsonl.append-lock.sqlite`, ...) -- accepted only
// alongside the transcript it belongs to, so a sidecar passed without its owning `.jsonl` in
// the same call is never swept up on its own. Anything else (the root itself, a project dir
// with no sibling jsonl, an unrelated file, a symlink) is ignored outright -- never counted
// as kept or trashed.
const TRANSCRIPT_FILENAME_RE = /\.jsonl(\.bak)?$/;

function _classifyCandidates(rootMatched) {
  const acceptedFiles = new Set(
    rootMatched
      .filter((c) => c.lst.isFile() && !c.lst.isSymbolicLink() && TRANSCRIPT_FILENAME_RE.test(c.resolved))
      .map((c) => c.resolved),
  );
  const jsonlBases = [...acceptedFiles].filter((f) => f.endsWith('.jsonl'));
  return rootMatched.filter((c) => {
    if (c.lst.isSymbolicLink()) return false;
    if (c.lst.isFile()) {
      if (acceptedFiles.has(c.resolved)) return true;
      return jsonlBases.some((base) => c.resolved.startsWith(`${base}.`));
    }
    if (c.lst.isDirectory()) return acceptedFiles.has(`${c.resolved}.jsonl`) || acceptedFiles.has(`${c.resolved}.jsonl.bak`);
    return false; // socket/fifo/etc: never a transcript artifact
  });
}

// Moves every path in `paths` that resolves under one of `roots` AND passes
// _classifyCandidates() into `<trashRoot>/<ts>-<shortId>[-N]/<rootLabel>/<path relative to that
// root>`, writing one manifest.json alongside the moved files. Non-candidate paths (outside the
// safe roots, that don't exist, or that fail classification) are silently ignored -- never
// counted as kept or trashed. On a non-primary instance nothing is moved; every
// classified candidate is reported as "kept" with a single console.warn. A rename failure
// (EXDEV, EACCES, a same-second manifest-dir collision, anything) leaves that one file in
// place -- never a fallback to unlink, never copy-then-unlink.
//
// Returns { trashed, kept, entries } where entries is the manifest's entries array (only
// the ones actually moved).
async function trashSessionArtifacts({
  paths,
  roots,
  reason,
  ctmSessionId = null,
  isPrimary,
  trashRoot,
  fs: fsImpl = fsPromisesDefault,
  now = () => new Date(),
  warn = console.warn,
  error = console.error,
} = {}) {
  const result = { trashed: 0, kept: 0, entries: [] };
  const seen = new Set();
  const rootMatched = [];
  for (const rawPath of paths || []) {
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    const rootMatch = _resolveRootLabel(resolved, roots || []);
    if (!rootMatch) continue; // outside the safe roots: not this module's concern
    if (resolved === rootMatch.root) continue; // Never the root itself
    let lst;
    try {
      lst = await fsImpl.lstat(resolved);
    } catch { continue; /* expected: path doesn't exist -- nothing to move */ }
    rootMatched.push({ resolved, lst, ...rootMatch });
  }
  const candidates = _classifyCandidates(rootMatched);
  if (candidates.length === 0) return result;

  if (!isPrimary) {
    result.kept = candidates.length;
    warn(`[session-transcript-trash] non-primary instance: kept ${candidates.length} transcript artifact(s) in place (reason=${reason})`);
    return result;
  }

  const nowDate = now();
  const shortId = String(ctmSessionId || crypto.randomBytes(4).toString('hex'));
  // Two calls landing in the same second (same ts + same shortId) must never share a
  // manifest dir -- that would silently overwrite an earlier trashed file's bytes and manifest.
  const baseManifestDir = path.join(trashRoot, `${_timestampTag(nowDate)}-${shortId}`);
  let manifestDir = baseManifestDir;
  for (let suffix = 2; await _pathExists(fsImpl, manifestDir); suffix++) manifestDir = `${baseManifestDir}-${suffix}`;
  const manifestEntries = [];

  for (const { resolved, lst, label, root } of candidates) {
    const relPath = path.relative(root, resolved);
    const destPath = path.join(manifestDir, label, relPath);
    if (await _pathExists(fsImpl, destPath)) {
      // Never rename onto an existing destination -- kept, not overwritten.
      result.kept++;
      error(`[session-transcript-trash] destination already exists, kept in place: ${resolved} -> ${destPath}`);
      continue;
    }
    try {
      await fsImpl.mkdir(path.dirname(destPath), { recursive: true });
      await fsImpl.rename(resolved, destPath);
      result.trashed++;
      manifestEntries.push({ originalPath: resolved, trashPath: destPath, bytes: lst.isDirectory() ? null : lst.size });
    } catch (e) {
      result.kept++;
      error(`[session-transcript-trash] rename failed, kept in place: ${resolved} (${e.code || e.message})`);
    }
  }

  if (manifestEntries.length > 0) {
    try {
      await fsImpl.mkdir(manifestDir, { recursive: true });
      await fsImpl.writeFile(
        path.join(manifestDir, 'manifest.json'),
        JSON.stringify({ trashedAt: nowDate.toISOString(), reason, ctmSessionId, entries: manifestEntries }, null, 2),
      );
    } catch (e) {
      error(`[session-transcript-trash] manifest write failed: ${e.code || e.message}`);
    }
  }
  result.entries = manifestEntries;
  return result;
}

// Reads every manifest.json under trashRoot (newest trash dir first, by the ISO timestamp
// prefix in the dir name) and returns the first entry whose originalPath's basename matches
// fileName, or null. Used to tell a resume-blocked user where their transcript went.
async function findTrashedTranscript({ trashRoot, fileName, fs: fsImpl = fsPromisesDefault }) {
  let dirNames;
  try {
    const entries = await fsImpl.readdir(trashRoot, { withFileTypes: true });
    dirNames = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch { return null; /* expected: trash dir doesn't exist yet */ }

  for (const dirName of dirNames) {
    let manifest;
    try {
      manifest = JSON.parse(await fsImpl.readFile(path.join(trashRoot, dirName, 'manifest.json'), 'utf8'));
    } catch { continue; /* expected: missing/corrupt manifest in this trash dir */ }
    for (const entry of manifest.entries || []) {
      if (path.basename(entry.originalPath) === fileName) {
        // The manifest already carries WHY it was trashed and when; the card's "why"
        // sentence is built from these two facts alone, so they travel with the lookup result.
        return {
          trashPath: entry.trashPath,
          originalPath: entry.originalPath,
          trashedAt: manifest.trashedAt,
          reason: String(manifest.reason || ''),
        };
      }
    }
  }
  return null;
}

module.exports = { trashSessionArtifacts, findTrashedTranscript, ROOT_LABELS };
