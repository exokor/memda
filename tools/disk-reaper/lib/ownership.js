'use strict';

// Where the reaper learns whether a worktree's lane/session/one-off has ended.
// The live source is CTM's read-only loopback route `GET /api/disk-reaper/ownership`
// (built in parallel). Because that route may not exist yet, an unreachable URL
// or a 404 is NOT an error: every worktree becomes unowned and the caller prints
// `ownership: unavailable` in its header.
//
// A path with several owners is ended only if ALL of them are. A session
// (`role:'em'`) makes the worktree protected. Paths are realpath'd on both sides.

const fs = require('node:fs');

const { realpathOrNull } = require('./util');

const FETCH_TIMEOUT_MS = 8_000;

/** The "CTM does not know it" answer: unowned, so the idle/clean/merged rules alone decide. */
function unowned() {
  return { owned: false, ended: true, roleEm: false, lastActivityAt: null, owners: [] };
}

/** A lookup that treats every path as unowned (no --ctm-url, or the route was unavailable). */
function unavailableLookup(reason = 'unavailable') {
  return { available: false, reason, machineId: null, repos: [], lookup: () => unowned() };
}

/**
 * Build a lookup from the ownership payload. Unknown fields are ignored, so a shape change
 * degrades to "unowned" (the conservative direction).
 */
function buildLookup(data) {
  const map = new Map();
  const worktrees = data && Array.isArray(data.worktrees) ? data.worktrees : [];
  for (const entry of worktrees) {
    if (!entry || typeof entry.path !== 'string') continue;
    map.set(realpathOrNull(entry.path) || entry.path, entry);
  }
  return {
    available: true,
    machineId: data && data.machine_id ? data.machine_id : null,
    repos: data && Array.isArray(data.repos) ? data.repos.slice() : [],
    lookup(absPath) {
      const key = realpathOrNull(absPath) || absPath;
      const entry = map.get(key);
      const owners = entry && Array.isArray(entry.owners) ? entry.owners : [];
      if (owners.length === 0) return unowned();
      const ended = owners.every((owner) => owner && owner.ended === true);
      const roleEm = owners.some((owner) => owner && owner.role === 'em');
      let lastActivityAt = null;
      for (const owner of owners) {
        const parsed = owner && owner.last_activity_at ? Date.parse(owner.last_activity_at) : NaN;
        if (Number.isFinite(parsed) && (lastActivityAt === null || parsed > lastActivityAt)) lastActivityAt = parsed;
      }
      return { owned: true, ended, roleEm, lastActivityAt, owners };
    },
  };
}

/** GET the ownership route. Returns `{available, data}` or `{available:false, reason}`. */
async function fetchOwnership(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = FETCH_TIMEOUT_MS } = {}) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/api/disk-reaper/ownership`;
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response || !response.ok) {
      return { available: false, reason: response ? `http-${response.status}` : 'no-response' };
    }
    const data = await response.json();
    return { available: true, data };
  } catch (error) {
 // expected: ECONNREFUSED/ENOTFOUND/abort (the route is not there yet) -- unowned.
    return { available: false, reason: error && error.name === 'TimeoutError' ? 'timeout' : 'unreachable' };
  }
}

/** Read the same payload from a file (tests, and the CTM job's fixture path). */
function loadOwnershipFile(file) {
  try {
    return { available: true, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch {
 // expected: missing/unreadable/malformed file -- treat as unavailable, never throw.
    return { available: false, reason: 'unreadable' };
  }
}

module.exports = { unowned, unavailableLookup, buildLookup, fetchOwnership, loadOwnershipFile, FETCH_TIMEOUT_MS };
