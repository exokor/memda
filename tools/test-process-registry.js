'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { processStart } = require('./test-broker-context');
const MAX_DEPTH = 8;

function valid(d) { return !!d && typeof d.path === 'string' && typeof d.generation === 'string' && Number.isInteger(d.ownerPid) && d.ownerPid > 0; }
function validChild(child) {
  if (!child || typeof child !== 'object' || Array.isArray(child)
      || !['registered', 'running', 'unproven', 'finished'].includes(child.state)) return false;
  for (const key of ['pid', 'pgid']) {
    if (child[key] != null && (!Number.isSafeInteger(child[key]) || child[key] < 1)) return false;
  }
  for (const key of ['detached', 'leaderExited']) {
    if (child[key] !== undefined && typeof child[key] !== 'boolean') return false;
  }
  // A PRESENT birth must be a non-empty string. An ABSENT birth is valid (legacy rows), and a
  // `null` birth is valid too: it is the launcher's "start time could not be read" sentinel
  // (test-process-launcher.js markSpawned), not a malformed value. Rejecting null would make
  // read() drop the whole registry and pin the slot at 'UNKNOWN'.
  if (child.birth !== undefined && child.birth !== null && (typeof child.birth !== 'string' || child.birth === '')) return false;
  return true;
}
function read(d, fsImpl) { try { const v = JSON.parse(fsImpl.readFileSync(d.path, 'utf8')); return v.generation === d.generation && v.ownerPid === d.ownerPid && Array.isArray(v.children) && v.children.every(validChild) ? v : null; } catch { return null; } }
function registryOwnerState(descriptor, { fsImpl = fs, startOf = processStart, ownerPid } = {}) {
  if (!valid(descriptor) || (ownerPid !== undefined && descriptor.ownerPid !== ownerPid)) return 'UNKNOWN';
  const snapshot = read(descriptor, fsImpl);
  if (!snapshot || !descriptor.ownerStart || snapshot.ownerStart !== descriptor.ownerStart) return 'UNKNOWN';
  const currentStart = startOf(descriptor.ownerPid);
  if (!currentStart) return 'UNKNOWN';
  return currentStart === descriptor.ownerStart ? 'LIVE' : 'DEAD';
}

// A finished group leader (pid === pgid) already exited, and the kernel never reuses a number while its group exists: a live process at that PID is a stranger.
function groupReuseState(child, { kill = process.kill } = {}) {
  if (!child || !(child.state === 'finished' || child.leaderExited === true) || !Number.isInteger(child.pid) || child.pid < 2 || child.pgid !== child.pid) return 'INAPPLICABLE';
  try { kill(child.pid, 0); return 'REUSED'; } catch (error) { return error?.code === 'ESRCH' ? 'ABSENT' : error?.code === 'EPERM' ? 'REUSED' : 'UNKNOWN'; }
}
function recordedGroupReused(child, options = {}) {
  const state = groupReuseState(child, options);
  return state === 'REUSED' || state === 'UNKNOWN';
}

// Start-time identity of a recorded child row against the live process at its pid.
// A pid is not an identity: a live pid whose start time differs is a REUSED pid.
function childProcessState(child, { kill = process.kill, startOf = processStart } = {}) {
  if (!child || !Number.isInteger(child.pid) || child.pid < 1) return 'DEAD';
  try { kill(child.pid, 0); } catch (error) { return error?.code === 'ESRCH' ? 'DEAD' : 'UNKNOWN'; }
  const current = startOf(child.pid);
  if (!current) return 'UNKNOWN';
  if (typeof child.birth !== 'string' || child.birth === '') return 'REUSED';
  return current === child.birth ? 'LIVE' : 'REUSED';
}

// The identity-proven LIVE children of a registry snapshot,
// as the rows a reap must target -- `{pid, pgid, birth}`. Identity is the SAME
// start-time proof as childProcessState (liveness probe + startOf(pid) === birth);
// a live pid whose start time differs is a REUSED pid, is never returned, and
// stays classified by the existing rules. `pgid` is null when the row recorded
// none, so the caller falls back to the bare pid. Non-running rows (finished /
// leaderExited) are not targets. Read-only: no signal, no removal.
function liveDescendants(descriptor, { fsImpl = fs, kill = process.kill, startOf = processStart, ownerPid } = {}) {
  if (!valid(descriptor) || (ownerPid !== undefined && descriptor.ownerPid !== ownerPid)) return [];
  const snapshot = read(descriptor, fsImpl);
  if (!snapshot) return [];
  const out = [];
  for (const child of snapshot.children) {
    if (child.state === 'finished' || child.leaderExited === true) continue;
    if (!Number.isInteger(child.pid) || child.pid < 1) continue;
    if (childProcessState(child, { kill, startOf }) !== 'LIVE') continue;
    out.push({ pid: child.pid, pgid: Number.isInteger(child.pgid) ? child.pgid : null, birth: child.birth });
  }
  return out;
}

// Resolve a delegate link whose TARGET registry file is gone, using the link's OWN
// owner identity (no target snapshot). Mirrors registryOwnerState() without read().
function linkOwnerState(linked, { kill = process.kill, startOf = processStart } = {}) {
  if (!valid(linked) || typeof linked.ownerStart !== 'string' || linked.ownerStart === '') return 'UNKNOWN';
  try { kill(linked.ownerPid, 0); } catch (error) { return error?.code === 'ESRCH' ? 'DEAD' : 'UNKNOWN'; }
  const current = startOf(linked.ownerPid);
  if (!current) return 'UNKNOWN';
  return current === linked.ownerStart ? 'LIVE' : 'DEAD';
}

function descendantState(descriptor, { fsImpl = fs, kill = process.kill, ownerPid, startOf = processStart, ownerDead = false } = {}) {
  if (descriptor === undefined || descriptor === null) return 'LEGACY';
  const identities = new Map(), active = new Set(), complete = new Set();
  function visit(d, depth) {
    if (!valid(d) || (ownerPid !== undefined && depth === 0 && d.ownerPid !== ownerPid) || depth > MAX_DEPTH || active.has(d.generation)) return 'UNKNOWN';
    const identity=JSON.stringify([d.path,d.ownerPid,d.ownerStart]);
    if(identities.has(d.generation)&&identities.get(d.generation)!==identity)return 'UNKNOWN';
    identities.set(d.generation,identity);
    if(complete.has(d.generation))return 'DEAD';
    active.add(d.generation);const snapshot = read(d, fsImpl); if (!snapshot || (d.ownerStart !== undefined && snapshot.ownerStart !== d.ownerStart)) return 'UNKNOWN';
    for (const child of snapshot.children) {
      if (child.state === 'unproven' && !ownerDead) return 'UNKNOWN';
      if (child.state === 'finished' || child.leaderExited === true) {
        const reuse = groupReuseState(child, { kill });
        if (reuse === 'UNKNOWN') return 'UNKNOWN';
        if (reuse === 'REUSED') continue;
        if (child.detached && Number.isInteger(child.pgid) && child.pgid > 1) { try { kill(-child.pgid, 0); return 'LIVE'; } catch (error) { if (error?.code !== 'ESRCH') return 'UNKNOWN'; } }
        continue;
      }
      if (!Number.isInteger(child.pid) || child.pid < 1) { if (ownerDead) continue; return 'UNKNOWN'; }
      if (ownerDead) {
        const state = childProcessState(child, { kill, startOf });
        if (state === 'LIVE') return 'LIVE';
        if (state === 'UNKNOWN') return 'UNKNOWN';
      } else {
        try { kill(child.pid, 0); return 'LIVE'; } catch (error) { if (error?.code !== 'ESRCH') return 'UNKNOWN'; }
      }
      if (child.detached && Number.isInteger(child.pgid) && child.pgid > 1) { try { kill(-child.pgid, 0); return 'LIVE'; } catch (groupError) { if (groupError?.code !== 'ESRCH') return 'UNKNOWN'; } }
    }
    let links; try { links = fsImpl.readdirSync(d.path + '.delegates'); } catch (error) { if(error?.code!=='ENOENT')return 'UNKNOWN';links=[]; }
    if (!Array.isArray(links) || !links.every(name => typeof name === 'string' && name.length > 0)) return 'UNKNOWN';
    for (const name of links) {
      let linked;
      try { linked = JSON.parse(fsImpl.readFileSync(path.join(d.path + '.delegates', name), 'utf8')); }
      catch (error) { if (ownerDead && error?.code === 'ENOENT') continue; return 'UNKNOWN'; }
      if (!valid(linked) || name !== `${linked.generation}.json`) return 'UNKNOWN';
      let state = visit(linked, depth + 1);
      if (ownerDead && state === 'UNKNOWN') {
        const resolved = linkOwnerState(linked, { kill, startOf });
        if (resolved !== 'DEAD') return resolved;
        state = 'DEAD';
      }
      if (state !== 'DEAD') return state;
    }
    active.delete(d.generation);complete.add(d.generation);return 'DEAD';
  }
  return visit(descriptor, 0);
}
module.exports = { descendantState, recordedGroupReused, groupReuseState, registryOwnerState, childProcessState, linkOwnerState, liveDescendants, MAX_DEPTH };
