'use strict';

// Decide WHICH registered worktree a
// delete request names, before anything mutates.
//
// Identity rule: an explicit path is authoritative and must match a registered
// row's canonical path exactly. It NEVER falls back to a directory name or
// basename - a worktree directory name is a reusable label, so a stale row would
// otherwise be able to select (and remove) an unrelated live checkout. Only a
// pathless request selects by unique worktreeName or branch.
//
// Every refusal is a typed error (statusCode + code) so the API layer answers
// with a real status instead of guessing a path and letting git fail later.

const fsp = require('fs').promises;
const path = require('path');

const CODES = {
  notFound: 'WORKTREE_NOT_FOUND',
  ambiguous: 'WORKTREE_AMBIGUOUS',
  protected: 'WORKTREE_PROTECTED',
  invalidPath: 'WORKTREE_INVALID_PATH',
  invalidInventory: 'WORKTREE_INVENTORY_INVALID',
};

function _refusal(statusCode, code, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code;
  return err;
}

// Same semantics as git-utils' _realpath: resolve symlink aliases (/var vs
// /private/var on macOS) and fall back to the input when it cannot be resolved
// (already deleted, permission issue). Never throws. Async on purpose: this runs on the
// API/worker path, so the resolution must not block the main thread on a slow filesystem.
async function _canonical(p) {
  try { return await fsp.realpath(p); } catch { return p; }
}

function _isRow(w) {
  // A row is a registration for an absolute directory. Anything else is a malformed
  // entry, and a malformed inventory fails closed rather than being silently skipped.
  return !!w && typeof w === 'object' && typeof w.path === 'string' && path.isAbsolute(w.path);
}

// The primary checkout is a row too (isMain, or bare for a bare repository).
// Deleting it destroys the repository, so it is refused here, not by convention.
function _isProtected(w) {
  return w.isMain === true || w.bare === true;
}

function _selectUnique(rows, description) {
  if (rows.length === 0) {
    throw _refusal(404, CODES.notFound, `No registered worktree matches ${description}. Refresh the panel; nothing was deleted.`);
  }
  if (rows.length > 1) {
    throw _refusal(409, CODES.ambiguous,
      `${rows.length} registered worktrees match ${description}; pass the row's exact absolute path. Nothing was deleted.`);
  }
  return rows[0];
}

async function resolveWorktreeRemovalTarget(worktrees, options = {}) {
  // An unreadable/invalid inventory is not "no worktrees": it is unknown
  // registrations, which must never be read as permission to delete.
  if (!Array.isArray(worktrees) || worktrees.some(w => !_isRow(w))) {
    throw _refusal(500, CODES.invalidInventory, 'The worktree inventory is unavailable; refusing to delete.');
  }
  const rows = worktrees;
  const name = typeof options.name === 'string' ? options.name : '';
  const rawPath = typeof options.worktreePath === 'string' ? options.worktreePath : '';

  let row;
  let matchedBy;
  if (rawPath) {
    if (!path.isAbsolute(rawPath)) {
      throw _refusal(400, CODES.invalidPath, `A worktree path must be absolute, got "${rawPath}".`);
    }
    const want = await _canonical(rawPath);
    matchedBy = 'path';
    const matches = [];
    // One candidate at a time: the list is small, and sequential awaits keep the async
    // realpath reads off the main thread without an unbounded fan-out.
    for (const w of rows) {
      if (w.path === rawPath || (await _canonical(w.path)) === want) matches.push(w);
    }
    row = _selectUnique(matches, `path ${rawPath}`);
  } else {
    if (!name) throw _refusal(400, CODES.invalidPath, 'A worktree name or an absolute path is required.');
    const byName = rows.filter(w => w.worktreeName === name);
    const byBranch = rows.filter(w => w.branch === name);
    const seen = new Set();
    const matches = [];
    for (const candidate of [...byName, ...byBranch]) {
      if (seen.has(candidate.path)) continue;
      seen.add(candidate.path);
      matches.push(candidate);
    }
    matchedBy = byName.length > 0 && byBranch.length > 0 ? 'name+branch' : (byName.length > 0 ? 'worktreeName' : 'branch');
    row = _selectUnique(matches, `name/branch "${name}"`);
  }

  if (_isProtected(row)) {
    throw _refusal(403, CODES.protected, `Refusing to delete the primary worktree: ${row.path}`);
  }
  return {
    path: row.path,
    branch: typeof row.branch === 'string' ? row.branch : '',
    worktreeName: typeof row.worktreeName === 'string' && row.worktreeName ? row.worktreeName : path.basename(row.path),
    isMain: row.isMain === true,
    matchedBy,
  };
}

module.exports = { resolveWorktreeRemovalTarget, CODES };
