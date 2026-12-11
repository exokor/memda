'use strict';

// Survival is EVIDENCE, read from the
// kernel, per host -- not a constant. Under systemd the kill boundary is the unit cgroup (systemd.kill(5):
// KillMode=control-group reaps every process left in the unit's cgroup), so a host that moved into its own
// transient scope is proven to survive the unit stop. On launchd / a bare-shell dev instance the boundary
// is the process group (launchd.plist(5): a job's death kills the processes sharing its PGID), so a host
// whose own PGID differs from CTM's is proven.
//
// Every verdict names its `why` and its `basis` so the guard can hold only what it cannot prove, and
// so a wrong proof shows up in the ledger instead of as a silently cut turn.
//
// The PGID reads are ASYNC and cached (primeHostPgid) because the guard path is synchronous and must never
// exec. A cache miss reads unproven -- held, which is the safe side; boot primes it in milliseconds.
//
// Both kernel reads reach the platform seam:
// packages/shared/platform/procfs.js#cgroupLine for the cgroup file and packages/shared/platform/proc-info.js#processGroupId
// for pgrp. They are the seam's job precisely because a raw procfs path or a raw ps program name here
// would be a platform-seam-lint site; this module owns the survival POLICY, not the platform primitive.

const fs = require('node:fs');
const { cgroupLine } = require('@memda/shared/platform/procfs');
const { processGroupId } = require('@memda/shared/platform/proc-info');

// the one systemd predicate, reused. It lives HERE rather than in lib/systemd-scope.js because that
// module requires THIS one for its pidSurvivesServiceStop wrapper -- a second edge back would be a lib/
// cycle, and tools/dependency-lint.js refuses cycles in lib/** (a require() inside a function body is still
// an edge; a lazy require does not avoid it). lib/systemd-scope.js re-exports this function, so every
// existing importer (lib/fleet-update.js, tests/systemd-scope.test.js) is unchanged.
function isSystemdService({ platform = process.platform, env = process.env } = {}) {
  return platform === 'linux' && !!(env && env.INVOCATION_ID);
}

// ps is a local fork; the probe measured single-digit ms. Matches lib/systemd-scope.js's own budget style.
const PRIME_PGID_TIMEOUT_MS = 2000;

// pid -> pgid, filled by primeHostPgid. A miss reads unproven, never a guess.
const DEFAULT_PGID_CACHE = new Map();
// CTM's own pgid, primed once at boot by primeSelfPgid (server/parts/60-run-boot.js).
const DEFAULT_SELF_PGID = { value: null };

function _isKnownPgid(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0;
}

function _badPid(hostPid) {
  const n = Number(hostPid);
  return !Number.isInteger(n) || n <= 0;
}

/**
 * @typedef {{ proven: boolean, why: string, basis: 'cgroup'|'pgid'|'none',
 *             hostPid: number|null, observed?: { mine: string|number, theirs: string|number } }} SurvivalEvidence
 * why ∈ 'own_scope' | 'own_pgid' | 'same_cgroup' | 'same_pgid' | 'cgroup_unreadable'
 *        | 'pgid_unknown' | 'bad_pid' | 'not_hosted'
 */

/**
 * Synchronous; safe on the guard path. Never throws.
 * @returns {SurvivalEvidence}
 */
function hostSurvivalEvidence(hostPid, {
  platform = process.platform, env = process.env,
  readFileSync = fs.readFileSync, // proc reads (Linux), injected through the seam
  procRoot, // seam override; undefined means packages/shared/platform/procfs.js's own PROC_ROOT
  pgidCache = DEFAULT_PGID_CACHE, // Map<number, number> filled by primeHostPgid
  selfPgid = () => DEFAULT_SELF_PGID.value, // CTM's own pgid, primed at boot
} = {}) {
  const systemd = isSystemdService({ platform, env });
  const basis = systemd ? 'cgroup' : 'pgid';
  if (_badPid(hostPid)) return { proven: false, why: 'bad_pid', basis, hostPid: null };
  const n = Number(hostPid);
  try {
    if (systemd) {
      // The cgroup branch ignores the PGID cache entirely: under KillMode=control-group the cgroup
      // is the kill boundary, so a PGID difference would prove nothing.
      const mine = cgroupLine('self', { readFileSync, procRoot });
      const theirs = cgroupLine(n, { readFileSync, procRoot });
      if (!mine || !theirs) return { proven: false, why: 'cgroup_unreadable', basis, hostPid: n };
      const proven = mine !== theirs;
      return { proven, why: proven ? 'own_scope' : 'same_cgroup', basis, hostPid: n, observed: { mine, theirs } };
    }
    const theirs = Number(pgidCache.get(n));
    const mine = Number(selfPgid());
    if (!_isKnownPgid(theirs) || !_isKnownPgid(mine)) return { proven: false, why: 'pgid_unknown', basis, hostPid: n };
    const proven = theirs !== mine;
    return { proven, why: proven ? 'own_pgid' : 'same_pgid', basis, hostPid: n, observed: { mine, theirs } };
  } catch {
    // HANDLE: a dead/unreadable pid (or a throwing injected reader) cannot survive anything -- the guard
    // treats it as not surviving, which is the safe side.
    return { proven: false, why: systemd ? 'cgroup_unreadable' : 'pgid_unknown', basis, hostPid: n };
  }
}

/**
 * Async; reads the pgid of `pid` once and stores it in the cache. Never throws (never rejects).
 * The read itself is the platform seam's (packages/shared/platform/proc-info.js#processGroupId): field 5 of
 * /proc/<pid>/stat on Linux (async, no exec) or `ps -o pgid= -p <pid>` (2000 ms timeout) elsewhere;
 * win32 resolves reason 'unsupported' (Windows CTM has no session-host survival claim).
 * @returns {Promise<{ ok: boolean, pgid: number|null, reason: string|null }>}
 * reason ∈ null | 'bad_pid' | 'unsupported' | 'parse_failed' | 'read_failed: …' | 'exec_failed: …'
 *        | 'exec_threw: …'
 */
async function primeHostPgid(pid, {
  platform = process.platform, readFile = fs.promises.readFile, run,
  pgidCache = DEFAULT_PGID_CACHE, timeoutMs = PRIME_PGID_TIMEOUT_MS,
} = {}) {
  const n = Number(pid);
  const result = await processGroupId(n, { platform, readFile, run, timeoutMs });
  if (result.ok) pgidCache.set(n, result.pgid);
  return result;
}

/** Primes CTM's own pgid (same reader, pid = process.pid). Called once from boot. */
async function primeSelfPgid({ selfPgidStore = DEFAULT_SELF_PGID, ...opts } = {}) {
  const result = await primeHostPgid(process.pid, opts);
  if (result.ok) selfPgidStore.value = result.pgid;
  return result;
}

/** Drop a host's cached pgid when its record is removed (pid reuse safety). */
function forgetHostPgid(pid, { pgidCache = DEFAULT_PGID_CACHE } = {}) {
  pgidCache.delete(Number(pid));
}

module.exports = { hostSurvivalEvidence, primeHostPgid, primeSelfPgid, forgetHostPgid, isSystemdService };
