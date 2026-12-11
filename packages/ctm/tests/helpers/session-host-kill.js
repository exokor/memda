'use strict';

// node-pty's posix_spawn
// path runs build/Release/spawn-helper, whose first act is `close(open(ttyname(0), O_RDWR))`
// (node-pty src/unix/spawn-helper.cc:11). When the master is closed first -- an owner that died,
// or a destroy() in the same turn -- XNU's ptsopen parks in an interruptible carrier wait and the
// helper never execs, so it survives as a ppid-1 orphan holding a PTY (reproduced every time it was
// measured). The sleep is PCATCH: ANY delivered signal ends it, which is why signalling the helper is both
// sufficient and necessary. A test that SIGKILLs a session-host worker skips the
// worker's own shutdownOnSignal, so the stop/kill order here IS the fix: stop the host so it
// cannot close its masters mid-scan, kill the not-yet-exec'd helpers it owns, then kill the host.
//
// Deliberately NOT a reaper (a rejected design option, an explicit anti-goal): it never scans for ppid-1
// helpers and never signals a pid it did not observe as a DIRECT CHILD of the host it was handed.
// Ownership is proved by the stopped host, not by pattern. Children that have already exec'd keep
// kernel hang-up / handoff-adoption semantics, so they are left alone.

const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PS_ARGS = ['-axo', 'pid=,ppid=,comm='];
const PS_MAX_BUFFER = 64 * 1024 * 1024;

// `comm` is a path and may itself contain spaces, so it is the whole remainder of the line after
// the two numeric columns -- the same shape tests/helpers/reap-stuck-spawn-helpers.js parses, with
// a different column set (no uid/etime: this scan only needs parentage and identity).
function parseChildRows(psText) {
  const rows = [];
  for (const line of String(psText || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), comm: m[3] });
  }
  return rows;
}

// The pids of this host's direct children that have not exec'd yet. Exported so the lint test and
// the unit cases can pin the selection rule without spawning anything.
function selectPreExecSpawnHelpers(psText, hostPid) {
  return parseChildRows(psText)
    .filter((row) => row.ppid === hostPid && path.basename(row.comm) === 'spawn-helper')
    .map((row) => row.pid);
}

function runKill(kill, pid, signal) {
  try {
    kill(pid, signal);
  } catch (error) {
    // RETHROW unless the target is already gone: ESRCH between a ps snapshot and the signal is
    // the ordinary race (the host or helper exited on its own), and every other error is a real
    // failure the caller must see.
    if (error && error.code === 'ESRCH') return;
    throw error;
  }
}

// A ChildProcess that has already been reaped still carries its old pid, and the OS may have given
// that number to an unrelated process in the meantime -- signalling it would hit a stranger. A live
// child has both fields null; a number/plain-object receiver has neither field at all.
function hasExited(target) {
  if (!target || typeof target !== 'object') return false;
  return (target.exitCode ?? null) !== null || (target.signalCode ?? null) !== null;
}

/**
 * SIGKILL a forked session-host worker without stranding a node-pty spawn-helper that has not yet
 * exec'd.
 *
 * Order: kill(hostPid,'SIGSTOP') -> ps -axo pid=,ppid=,comm= -> for each row with ppid===hostPid
 *        and path.basename(comm)==='spawn-helper': kill(pid,'SIGKILL') -> kill(hostPid,'SIGKILL').
 *
 * ESRCH on any step is expected (already gone) and swallowed; any other error is rethrown.
 * Synchronous (execFileSync for ps).
 *
 * An already-exited ChildProcess is a no-op (see hasExited): nothing to stop, nothing to strand.
 * Once the host has been SIGSTOPped the host SIGKILL runs from a `finally`, so a ps failure (or a
 * helper kill that throws for a reason other than ESRCH) can never leave the host frozen.
 *
 * @param {import('node:child_process').ChildProcess|number} target ChildProcess or pid
 * @param {{ psImpl?: () => string, killImpl?: (pid: number, sig: string) => void }} [opts] test seams
 * @returns {{ hostPid: number, helpersKilled: number[] }}
 */
function sigkillSessionHost(target, { psImpl, killImpl } = {}) {
  const hostPid = typeof target === 'number' ? target : (target && target.pid);
  if (!Number.isInteger(hostPid) || hostPid <= 0) {
    throw new TypeError(`sigkillSessionHost needs a ChildProcess or a positive pid, got ${JSON.stringify(target)}`);
  }
  if (hasExited(target)) return { hostPid, helpersKilled: [] };

  const kill = typeof killImpl === 'function' ? killImpl : (pid, signal) => process.kill(pid, signal);
  const ps = typeof psImpl === 'function'
    ? psImpl
    : () => execFileSync('ps', PS_ARGS, { encoding: 'utf8', maxBuffer: PS_MAX_BUFFER });

  runKill(kill, hostPid, 'SIGSTOP');
  let helpersKilled = [];
  try {
    // Only now is the child list stable: a running host may exec a fresh helper or close a master
    // between the snapshot and the signal.
    helpersKilled = selectPreExecSpawnHelpers(ps(), hostPid);
    for (const pid of helpersKilled) runKill(kill, pid, 'SIGKILL');
  } finally {
    runKill(kill, hostPid, 'SIGKILL');
  }
  return { hostPid, helpersKilled };
}

module.exports = { sigkillSessionHost, selectPreExecSpawnHelpers, parseChildRows, hasExited, PS_ARGS };
