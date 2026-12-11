'use strict';

// Exit code 98
// is "another Memda already holds my port" (packages/agent/agent.js: `process.exit(e && e.code ===
// 'EADDRINUSE' ? 98 : 1)`), NOT a crash. The daemon that owns the port is up and serving, so a
// supervisor that feeds 98 into its crash backoff respawns into the same wall forever.
//
// The verdict is pure over its two seams, so the whole decision is unit-testable without a socket:
//   probeHealth()    -> { ok: true, pid, code: { buildHash } } | { ok: false, ... }
//                      (the supervisor's /healthz probe — the same one bootStart() passes to
//                      resolveBootAdoption(); the pid is the daemon that owns the port)
//   computeLocalHash -> build hash of the Memda tree on disk (lib/memda-build-identity.js)
//
// spec: code !== 98 -> {action:'crash', reason:'not_duplicate'}; unhealthy/no pid -> 'crash';
//          build mismatch -> 'crash' (reason 'build-changed'). Only a healthy daemon that PROVES it
//          runs the disk tree is adopted, so a 98 against an older/unknown build still backs off.

const DUPLICATE_INSTANCE_EXIT_CODE = 98;

function reportedBuild(health) {
  return (health && health.code && typeof health.code.buildHash === 'string' && health.code.buildHash) || null;
}

function reportedPid(health) {
  const pid = health && health.pid;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

async function resolveDuplicateInstanceExit({ code, probeHealth, computeLocalHash }) {
  if (code !== DUPLICATE_INSTANCE_EXIT_CODE) return { action: 'crash', reason: 'not_duplicate' };
  let health = null;
  try {
    health = await probeHealth();
  } catch { /* expected: an unreachable /healthz probe means "no healthy daemon to adopt" — the exit stays a crash */ }
  if (!health || health.ok !== true) return { action: 'crash', reason: 'unhealthy' };
  const pid = reportedPid(health);
  if (!pid) return { action: 'crash', reason: 'no_pid' };
  const daemonBuild = reportedBuild(health);
  const diskBuild = await computeLocalHash();
  // An unreported build cannot prove it is the code on disk, so it gets the same verdict as a
  // mismatch (decideBootAdoption() likewise replaces a build-less daemon once).
  if (!daemonBuild || daemonBuild !== diskBuild) return { action: 'crash', reason: 'build-changed' };
  return { action: 'adopt', pid, build: diskBuild };
}

// ---------------------------------------------------------------------------------------------
// Moved VERBATIM out of lib/memda-supervisor.js (frozen at its file-size ratchet, which this
// module's change would otherwise have grown). No behavior change — the supervisor requires
// these three names straight back, so its own exports (parsePsWithPpid, psSnapshotRows, …) and
// every call site are unchanged. Reading the process table is how a supervisor tells a daemon it
// spawned from the one that owns the port, which is exactly this module's subject.
// ---------------------------------------------------------------------------------------------

function parsePsOutput(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(.+)$/);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), command: match[2].trim() });
  }
  return rows;
}

function parsePsElapsedSeconds(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const daySplit = raw.split('-');
  let days = 0;
  let timePart = raw;
  if (daySplit.length === 2) {
    days = Number(daySplit[0]);
    timePart = daySplit[1];
  }
  const parts = timePart.split(':').map(part => Number(part));
  if (!Number.isFinite(days) || parts.some(part => !Number.isFinite(part))) return null;
  if (parts.length === 2) {
    return Math.max(0, Math.floor(days * 86400 + parts[0] * 60 + parts[1]));
  }
  if (parts.length === 3) {
    return Math.max(0, Math.floor(days * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2]));
  }
  return null;
}

// Orphan reap. Same `ps -axo ...` no-external-deps approach as the pid
// discovery above, but keeps ppid so reapOrphanMemdaProcesses() can identify
// processes reparented to init (ppid===1) after a hard CTM crash.
function parsePsWithPpid(stdout) {
  const rows = [];
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    rows.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3].trim() });
  }
  return rows;
}

module.exports = { resolveDuplicateInstanceExit, parsePsOutput, parsePsElapsedSeconds, parsePsWithPpid, DUPLICATE_INSTANCE_EXIT_CODE };
