'use strict';

const fsp = require('node:fs/promises');
const path = require('node:path');
const { blobSha1 } = require('./review-blob');

// Review Hub whole-repo tree: `git ls-tree -r -z --long <ref>` for the
// full tracked tree at `ref` (blobs only — trees/submodules are walked through, not listed as
// their own rows, so every entry is a leaf file) plus `git ls-files -z --others
// --exclude-standard` for untracked-not-ignored paths. Pure w.r.t. its `git(cwd, args)`
// dependency (injected, mirrors lib/git-status-v2.js's factory shape) so a unit test can stub
// it without spawning a real process. Capped at 20000 entries total (tracked + untracked
// combined) so a pathological repo can't return an unbounded payload; `truncated: true` tells
// the client the list was cut, not that the repo genuinely has fewer files.
const MAX_ENTRIES = 20000;

// `ref` ends up in argv passed straight to `git` — a value beginning with `-` (e.g.
// `--output=/tmp/x`) is argv flag smuggling, not a git revision. A ref/branch/tag name never
// legitimately starts with `-` or contains characters outside this set, so reject anything
// else outright rather than trying to escape it.
const VALID_REF_RE = /^[A-Za-z0-9._/@^~-]+$/;
function isValidRef(ref) {
  return typeof ref === 'string' && ref.length > 0 && ref[0] !== '-' && VALID_REF_RE.test(ref);
}

// One `ls-tree` record, NUL-separated fields (`-z`), looks like:
//   100644 blob <sha> <size>\t<path>
// `--long` adds the size column. A NUL splits records; a TAB splits the mode/type/sha/size
// column group from the path (which can itself contain any byte except NUL).
function _parseLsTree(out) {
  const records = String(out || '').split('\0').filter((r) => r.length > 0);
  const entries = [];
  for (const rec of records) {
    const tab = rec.indexOf('\t');
    if (tab === -1) continue;
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    const path = rec.slice(tab + 1);
    const type = meta[1] || 'blob';
    if (type !== 'blob') continue; // trees/commits(submodules) are not file rows
    const size = Number(meta[3]);
    // `sha` (meta[2]) is the git blob object id at `ref`, used to key
    // per-file viewed-state (`<path>@<blob>`) so editing a file on disk un-marks it viewed.
    entries.push({ path, type: 'blob', size: Number.isFinite(size) ? size : 0, sha: meta[2] || '' });
  }
  return entries;
}

function _parseLsFilesOthers(out) {
  return String(out || '').split('\0').filter((p) => p.length > 0);
}

// Paths containing '\n' or NUL can never round-trip safely (a NUL can't appear post-parse
// anyway, since ls-tree/ls-files already split on it) — reject outright. Returns
// { safe, skipped } so the caller can report what it dropped.
function _splitUnsafePaths(paths) {
  const safe = [];
  const skipped = [];
  for (const p of paths) {
    if (typeof p === 'string' && p.length > 0 && !p.includes('\n') && !p.includes('\0')) safe.push(p);
    else skipped.push(p);
  }
  return { safe, skipped };
}

// Reads + hashes IN-PROCESS (lib/review-blob.js's blobSha1(), git
// hash-object-identical) instead of spawning `git hash-object` — the earlier spawn was an
// unregistered process-role surface. Matches the `/reviews/source` route's own 2 MB cap;
// anything over that, a directory, or a read failure (missing/permission) is simply excluded
// from the blob map rather than failing the whole tree response.
const MAX_BLOB_BYTES = 2 * 1024 * 1024;
async function _hashPath(cwd, p) {
  try {
    const full = path.join(cwd, p);
    const stat = await fsp.stat(full);
    if (!stat.isFile() || stat.size > MAX_BLOB_BYTES) return null;
    return blobSha1(await fsp.readFile(full));
  } catch {
    return null; // expected: HANDLE — missing/unreadable/dir path, just excluded
  }
}

// Bounded-concurrency (8) worker pool — tens of changed/untracked files per repo, not
// thousands, so a fixed small pool is plenty without needing a queue dependency.
async function _hashPathsBounded(cwd, paths, concurrency = 8) {
  const blobs = {};
  let next = 0;
  async function worker() {
    while (next < paths.length) {
      const i = next++;
      const sha = await _hashPath(cwd, paths[i]);
      if (sha) blobs[paths[i]] = sha;
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, paths.length) }, worker));
  return blobs;
}

// Working-tree blobs for the union of `changedPaths` (dirty tracked files, from the
// route's already-cached status registry) and `untrackedPaths` — fail-soft: the tree view
// must never break just because the blob enrichment hiccupped.
async function workingTreeBlobs(cwd, changedPaths, untrackedPaths) {
  const { safe, skipped } = _splitUnsafePaths([...new Set([...(changedPaths || []), ...(untrackedPaths || [])])]);
  if (!safe.length) return { blobs: {}, skippedBlobPaths: skipped };
  let blobs;
  try { blobs = await _hashPathsBounded(cwd, safe); }
  catch { return { blobs: {}, skippedBlobPaths: skipped }; } // expected: HANDLE — degrade to no blob enrichment
  return { blobs, skippedBlobPaths: skipped };
}

// Factory: takes the host's `git(cwd, args, maxBuffer)` runner (git-utils.js:353) so this
// module never requires git-utils.js back — same pattern as lib/git-status-v2.js, which notes
// git-utils.js is at its file-size-lint ceiling.
module.exports = function createReviewTreeScan(git) {
  async function lsTree(cwd, rawRef, maxEntriesOverride, changedPaths) {
    const cap = Number.isFinite(maxEntriesOverride) && maxEntriesOverride > 0 ? maxEntriesOverride : MAX_ENTRIES;
    const ref = typeof rawRef === 'string' && rawRef.trim() ? rawRef.trim() : 'HEAD';
    if (!isValidRef(ref)) {
      const error = new Error(`Invalid git ref: ${ref}`);
      error.code = 'INVALID_REF';
      throw error;
    }
    // A 7k-file repo's `ls-tree --long` output is well under 1 MB; use a generous explicit
    // maxBuffer (matches git-utils.js's own default) so a much larger tree still doesn't hit
    // Node's execFile buffer limit before the entry cap below has a chance to apply.
    const maxBuffer = 1024 * 1024 * 32;
    // `--end-of-options` is belt-and-braces on top of the isValidRef() check above — even if
    // a future caller loosened that check, git itself would still refuse to reinterpret `ref`
    // as a flag.
    const [treeOut, untrackedOut] = await Promise.all([
      git(cwd, ['ls-tree', '-r', '-z', '--long', '--end-of-options', ref], maxBuffer),
      git(cwd, ['ls-files', '-z', '--others', '--exclude-standard'], maxBuffer),
    ]);
    const entries = _parseLsTree(treeOut);
    const untracked = _parseLsFilesOthers(untrackedOut);
    const total = entries.length + untracked.length;
    const truncated = total > cap;
    let boundedEntries = entries;
    let boundedUntracked = untracked;
    if (truncated) {
      boundedEntries = entries.slice(0, cap);
      boundedUntracked = untracked.slice(0, Math.max(0, cap - boundedEntries.length));
    }
    // Dirty-tracked + untracked paths' REAL working-tree
    // blobs, in-process, fail-soft (never blocks the tree response).
    const { blobs, skippedBlobPaths } = await workingTreeBlobs(cwd, changedPaths, boundedUntracked);
    return { ref, entries: boundedEntries, untracked: boundedUntracked, total, truncated, blobs, skippedBlobPaths };
  }
  return { lsTree, _parseLsTree, _parseLsFilesOthers, workingTreeBlobs, MAX_ENTRIES, isValidRef };
};
// Static, factory-independent export: lib/review-tree-api.js validates `ref` at the route
// layer (400, before ever reaching the worker) using the exact same predicate the worker-side
// lsTree() enforces — one definition, not two copies that could drift apart.
module.exports.isValidRef = isValidRef;
