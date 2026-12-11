'use strict';

// The 30 s maintenance loop in server.js (step 2, "File change detection")
// asked `_reviewRepoRegistry.refresh({ workTree: true })` for EVERY unique session cwd on EVERY
// tick. `workTree: true` deliberately skips the registry's spawn-free status_key short-circuit
// (lib/review-repo-registry.js `_refreshOne`) and always runs a `statusV2` git child — a
// process spawn per folder, for the same folders the workspace probe already
// stats. This policy decides, per project folder, whether a tick really needs that working-tree
// scan: the first sighting scans, another scan is forced only after activity, and a 300 s
// backstop bounds how long an edit that produced no git action can stay invisible. Every other
// tick passes `workTree: false`, so the registry's key-only gate applies and it still re-scans
// whenever a git action actually moves the `.git` status key.
//
// The one env read is routed through lib/env-flags.js (the flag-lint ratchet forbids a new raw
// `process.env.CTM_*` site); it only ever TUNES the
// backstop — nothing here is gated behind an opt-in flag.

const { intFlag } = require('./env-flags');

// Bound the per-project state so a churn of session cwds cannot grow it without limit.
const MAX_TRACKED_PROJECTS = 512;
const DEFAULT_BACKSTOP_MS = 300000;

function createWorkTreeSweepPolicy({ now = Date.now, backstopMs = intFlag('CTM_WORKSPACE_TRACKED_BACKSTOP_MS', DEFAULT_BACKSTOP_MS) } = {}) {
  const clock = typeof now === 'function' ? now : Date.now;
  const backstop = Number.isFinite(Number(backstopMs)) ? Number(backstopMs) : DEFAULT_BACKSTOP_MS;

  const lastScanAt = new Map(); // project -> ms of the last working-tree scan
  const noted = new Set(); // projects that saw activity since their last scan
  const counters = { scans: 0, skips: 0, noted: 0 };

  // Insertion-order eviction: Map iterates in insertion order, so the first key is the one
  // scanned longest ago. Re-inserting on every scan keeps a busy folder at the young end.
  function record(project, at) {
    lastScanAt.delete(project);
    lastScanAt.set(project, at);
    if (lastScanAt.size > MAX_TRACKED_PROJECTS) {
      const oldest = lastScanAt.keys().next().value;
      if (oldest !== undefined) lastScanAt.delete(oldest);
    }
  }

  // True when this project needs a real working-tree scan THIS tick. Records the scan so the
  // next tick skips, and clears the activity mark it just satisfied.
  function shouldScanWorkTree(project) {
    if (!project) return false;
    const last = lastScanAt.get(project);
    const due = last === undefined || noted.has(project) || (clock() - last) >= backstop;
    if (!due) {
      counters.skips += 1;
      return false;
    }
    counters.scans += 1;
    noted.delete(project);
    record(project, clock());
    return true;
  }

  // A turn closing, a cwd change or native workspace activity — the same events that force a
  // workspace probe — mark the folder for exactly one working-tree scan.
  function noteActivity(project) {
    if (typeof project !== 'string' || project === '') return;
    noted.add(project);
    counters.noted += 1;
  }

  function stats() {
    return { scans: counters.scans, skips: counters.skips, noted: counters.noted };
  }

  return { noteActivity, shouldScanWorkTree, stats };
}

module.exports = { createWorkTreeSweepPolicy, MAX_TRACKED_PROJECTS, DEFAULT_BACKSTOP_MS };
