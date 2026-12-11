'use strict';

// The pids an
// orphan can be re-parented to. The kernel hands an orphan to its nearest living CHILD SUBREAPER ancestor
// and only falls back to pid 1 without one (prctl(2) PR_SET_CHILD_SUBREAPER). On Linux the `systemd
// --user` manager is a subreaper for everything in the user's session -- so an orphaned proxy, fake
// daemon and spawn-helper all show the manager's pid, never 1. So `ppid === 1` misses every orphan there.
//
// Another process's subreaper flag cannot be read, but an orphan of one of OUR descendants can only go to
// pid 1 or to one of our own ancestors (a well-known argument), so the set is pid 1 plus each of this
// process's ancestors that is a `systemd` (the user manager; other process supervisors use the same
// test). On every other platform it is exactly {1}: macOS launchd is pid 1.

const fs = require('node:fs');

const MAX_ANCESTRY_STEPS = 64;

function _statusField(status, field) {
  const m = new RegExp(`^${field}:\\s+(\\d+)`, 'm').exec(status);
  return m ? Number(m[1]) : null;
}

/**
 * win32 has no /proc, so the parent chain is walked from ONE `listProcesses()` result
 * (passed in as `processes`, the seam's own row shape `{ pid, ppid, startTimeMs, exe, command }`)
 * instead of one file read per step. A row whose start time is NEWER than its child's is a reused
 * pid wearing the parent's number, not the parent, so the walk stops there rather than adding it.
 */
function _walkWindowsParents(parents, processes, pid) {
  if (!Array.isArray(processes)) return parents;
  const byPid = new Map();
  for (const row of processes) {
    if (row && Number.isSafeInteger(Number(row.pid))) byPid.set(Number(row.pid), row);
  }
  const seen = new Set([Number(pid)]);
  let current = byPid.get(Number(pid));
  for (let step = 0; step < MAX_ANCESTRY_STEPS && current; step += 1) {
    const ppid = Number(current.ppid);
    if (!Number.isSafeInteger(ppid) || ppid <= 1 || seen.has(ppid)) break;
    const parent = byPid.get(ppid);
    if (!parent) break;
    const childStart = Number(current.startTimeMs);
    const parentStart = Number(parent.startTimeMs);
    if (Number.isFinite(childStart) && Number.isFinite(parentStart) && parentStart > childStart) break;
    seen.add(ppid);
    parents.add(ppid);
    current = parent;
  }
  return parents;
}

/**
 * @param {{ platform?: string, pid?: number, readFileSync?: Function, processes?: Array }} [opts]
 * @returns {Set<number>} always contains 1; on Linux also every `systemd` ancestor of `pid`; on
 *   win32 also every ancestor of `pid` walked from the passed `listProcesses()` rows.
 */
function orphanParentPids({ platform = process.platform, pid = process.pid, readFileSync = fs.readFileSync, processes = null } = {}) {
  const parents = new Set([1]);
  if (platform === 'win32') return _walkWindowsParents(parents, processes, pid);
  if (platform !== 'linux') return parents;
  let current = pid;
  const seen = new Set();
  for (let step = 0; step < MAX_ANCESTRY_STEPS; step += 1) {
    let status;
    try {
      status = String(readFileSync(`/proc/${current}/status`, 'utf8'));
    } catch {
      break; // expected: the ancestor exited mid-walk or /proc is unreadable -- what was found stands
    }
    const ppid = _statusField(status, 'PPid');
    if (!Number.isSafeInteger(ppid) || ppid <= 1 || seen.has(ppid)) break;
    seen.add(ppid);
    let comm = '';
    try {
      comm = String(readFileSync(`/proc/${ppid}/comm`, 'utf8')).trim();
    } catch {
      break; // expected: the parent exited between the two reads
    }
    if (comm === 'systemd') parents.add(ppid);
    current = ppid;
  }
  return parents;
}

module.exports = { orphanParentPids, MAX_ANCESTRY_STEPS };
