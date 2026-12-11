'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Review Hub inline edit: PUT /api/reviews/file — writes a working-tree file
// guarded by an If-Match blob (git-hash-object semantics, lib/review-blob.js's `blobSha1`), the
// same anchoring already used for line comments. Extracted into its own module (api-reviews.js
// and reviews.js are both at their file-size-lint ceilings) and folded into
// lib/review-sources-api.js's existing composite dispatch, the same way review-tree-api.js and
// review-documents-api.js were.

const MAX_FILE_BYTES = 2 * 1024 * 1024; // matches api-reviews.js's MAX_SOURCE_BYTES
// Body content arrives JSON-encoded (escaping can inflate a 2MB file well past 2MB of JSON
// text), so the readBody() cap here is generous relative to MAX_FILE_BYTES, not equal to it.
const READ_BODY_LIMIT = 8 * 1024 * 1024;

// Mirrors api-reviews.js's looksBinary(): a NUL byte in the first ~8KB is a cheap, sufficient
// signal that on-disk content isn't text. Duplicated locally (not exported from api-reviews.js,
// which is at its own ceiling) rather than threaded through deps for a one-line pure helper.
function looksBinaryBuffer(buffer) {
  const len = Math.min(buffer.length, 8000);
  for (let i = 0; i < len; i++) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

// Write to a temp sibling in the same directory, then rename over the target — the rename is
// atomic on the same filesystem, so a reader never observes a partially-written file and a
// crash mid-write never leaves the target truncated. `mode` (when known) is applied to the
// temp file before the rename so the target's permission bits survive the swap.
async function _writeFileAtomic(targetPath, content, mode) {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tmp = path.join(dir, `${base}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  await fs.promises.writeFile(tmp, content);
  if (typeof mode === 'number') {
    try { await fs.promises.chmod(tmp, mode); }
    catch (error) { /* expected: best-effort mode preservation; the rename below still lands the content */ }
  }
  try {
    await fs.promises.rename(tmp, targetPath);
  } catch (error) {
    try { await fs.promises.unlink(tmp); }
    catch { /* expected: best-effort temp cleanup after a failed rename; the original error is what matters */ }
    throw error;
  }
}

// A write to `.git/config` (core.hooksPath / core.fsmonitor) or `.git/hooks/*` gets EXECUTED
// by the worker's next git call — resolveWithinProject only guards against escaping the
// project root, not against landing inside the repo's own git plumbing. No git subprocess
// here (main-thread-lint forbids new sync child_process/fs calls in lib/, and spawning git on
// every save is unnecessary): reject ANY `.git` path segment (not just the first — a nested
// repo's `sub/.git/hooks/x` is just as executable), which also covers a linked worktree's
// `.git` FILE (the segment is `.git` either way — file or directory). The segment compare is
// case-INSENSITIVE: on macOS's default case-insensitive APFS, `.GIT/config` resolves to the
// same on-disk `.git/config` as the lowercase form, so a case-sensitive `=== '.git'` compare
// lets `.GIT/config` through while the write still lands in the real `.git`.
// Checked against BOTH the lexical root and its realpath, because `resolved` (from
// resolveWithinProject) is already realpath'd when the file exists, and on macOS `root` and
// its realpath commonly differ (`/var/folders/...` vs `/private/var/folders/...`) — comparing
// only the lexical root against a realpath'd `resolved` silently never matches.
async function _isGitDirPath(root, resolved) {
  let realRoot = root;
  try { realRoot = await fs.promises.realpath(root); }
  catch { /* expected: an unresolvable root just skips the realpath variant of the check */ }
  for (const base of new Set([root, realRoot])) {
    const rel = path.relative(base, resolved);
    if (rel.split(path.sep).some((seg) => seg.toLowerCase() === '.git')) return true;
  }
  return false;
}

async function _handleFileWrite(req, res, url, deps) {
  const { readBody, jsonResponse, reviewRouteError, isAuthorizedReviewProject, resolveWithinProject, blobSha1 } = deps;
  let body;
  try {
    body = await readBody(req, READ_BODY_LIMIT);
  } catch (error) {
    return reviewRouteError(res, error, { status: 400 });
  }
  try {
    const project = body && typeof body.project === 'string' ? body.project : '';
    const filePath = body && typeof body.path === 'string' ? body.path : '';
    const content = body && typeof body.content === 'string' ? body.content : null;
    const ifMatchBlob = body && typeof body.ifMatchBlob === 'string' ? body.ifMatchBlob : '';
    const sessionId = (body && (body.sessionId || body.session_id)) || '';
    if (!project || !filePath || content === null || !ifMatchBlob) {
      return jsonResponse(res, 400, { error: 'project, path, content, and ifMatchBlob are required' });
    }
    if (!await isAuthorizedReviewProject(project, sessionId)) {
      return jsonResponse(res, 403, { error: 'Invalid project path' });
    }
    const resolved = resolveWithinProject(project, filePath);
    if (!resolved) return jsonResponse(res, 403, { error: 'Invalid file path' });
    if (await _isGitDirPath(path.resolve(project), resolved)) {
      return jsonResponse(res, 403, { error: 'Invalid file path', reason: 'git-dir' });
    }

    const newBytes = Buffer.from(content, 'utf8');
    if (newBytes.length > MAX_FILE_BYTES) {
      return jsonResponse(res, 413, { error: 'file too large', reason: 'size' });
    }

    let stat = null;
    let currentBytes = Buffer.alloc(0);
    try {
      [currentBytes, stat] = await Promise.all([fs.promises.readFile(resolved), fs.promises.stat(resolved)]);
    } catch (error) {
      if (error && error.code !== 'ENOENT') return reviewRouteError(res, error);
      // no file on disk yet: treat as empty for If-Match purposes (ifMatchBlob must be the
      // blob of an empty blob for a create-through-edit to succeed).
    }
    if (currentBytes.length > MAX_FILE_BYTES) {
      return jsonResponse(res, 413, { error: 'file too large', reason: 'size' });
    }
    if (looksBinaryBuffer(currentBytes)) {
      return jsonResponse(res, 415, { error: 'binary file', reason: 'binary' });
    }
    const currentBlob = blobSha1(currentBytes);
    if (currentBlob !== ifMatchBlob) {
      return jsonResponse(res, 409, { error: 'changed', blob: currentBlob });
    }

    // resolveWithinProject already realpath's an EXISTING file's target and rejects a
    // symlink escape; re-derive the resolved path's directory realpath right before writing
    // so a TOCTOU swap of a directory component between resolve and write can't redirect the
    // write outside the project (the dedicated brief for this route calls this out explicitly
    // — resolveWithinProject only realpath's the leaf, not every ancestor).
    const rootReal = await fs.promises.realpath(path.resolve(project)).catch(() => null /* expected: an unresolvable project root only disables this extra TOCTOU guard; isAuthorizedReviewProject/resolveWithinProject above already validated the project path */);
    let dirReal = null;
    try { dirReal = await fs.promises.realpath(path.dirname(resolved)); }
    catch { /* expected: a not-yet-existing parent directory can't be realpath'd; the lexical resolve above already validated containment */ }
    if (rootReal && dirReal) {
      const targetReal = path.join(dirReal, path.basename(resolved));
      if (targetReal !== rootReal && !targetReal.startsWith(rootReal + path.sep)) {
        return jsonResponse(res, 403, { error: 'Invalid file path' });
      }
      // dirReal is realpath'd (case-canonical on macOS APFS), so re-run the same `.git`
      // segment check here catches a TOCTOU swap that only resolves to `.git` after the
      // earlier lexical/realpath check in _isGitDirPath (e.g. a symlinked ancestor).
      if (await _isGitDirPath(rootReal, targetReal)) {
        return jsonResponse(res, 403, { error: 'Invalid file path', reason: 'git-dir' });
      }
    }

    await _writeFileAtomic(resolved, newBytes, stat ? stat.mode & 0o777 : undefined);
    const newBlob = blobSha1(newBytes);
    return jsonResponse(res, 200, { blob: newBlob });
  } catch (error) {
    return reviewRouteError(res, error);
  }
}

// Single dispatch entry point — mirrors handleReviewTreeRoutes/handleReviewDocumentsRoutes.
async function handleReviewFileWriteRoutes(req, res, url, deps) {
  if (url.pathname === '/api/reviews/file' && req.method === 'PUT') {
    await _handleFileWrite(req, res, url, deps);
    return true;
  }
  return false;
}

module.exports = { handleReviewFileWriteRoutes };
