'use strict';

//
// Liveness for the boot migration's destructive memda re-run comes from Memda's own
// write-lock identity record — `<db>.write-lock`, a 1,024-byte space-padded JSON
// `{pid,...}` that PERSISTS after release (packages/shared/sqlite-write-lock.js:1-40,250) —
// not from a `BEGIN IMMEDIATE` probe. A probe showed that an owner which is alive with an
// idle connection (or no connection at all) passes the transaction probe, and the purge
// then rewrites the database under it (the column-loss incident).
//
// The module is synchronous on purpose: bin/ctm-service-entry.js runs this migration
// BEFORE it requires ../server, and the stop has to finish before the first memda write.
//
// Nothing here is ever signalled on a name match. The one pid that may receive a
// signal is the daemon pid read from `<configDir>/memda.pid`, and only after a single
// `ps -p <pid>` row proves it is this instance's own Memda (lib/memda-kill-authority.js).
// Any other live write-lock holder stays fail-closed (`conversation_migration_database_busy`),
// which the caller maps to exit 78 exactly as before.

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { processTitleCandidates } = require('../lib/process-title');
const { isOwnedRow } = require('../lib/memda-kill-authority');
const { intFlag } = require('../lib/env-flags');

const MEMDA_PID_FILE = 'memda.pid';
const WRITE_LOCK_SUFFIX = '.write-lock';
const PS_TIMEOUT_MS = 5000;
const PS_MAX_BUFFER = 1024 * 1024;
// One SIGKILL grace window after the graceful budget is spent; a killed-but-unreaped
// process is still a live pid until the kernel reaps it.
const SIGKILL_GRACE_MS = 1000;
// Same budget, default and clamp as lib/memda-supervisor.js:333,389 — a Memda that is
// legitimately draining inside its own MEMDA_SHUTDOWN_DEADLINE_MS gets to finish.
const CHILD_EXIT_WAIT_ENV = 'MEMDA_CHILD_EXIT_WAIT_MS';
const DEFAULT_CHILD_EXIT_WAIT_MS = 16000;
const MIN_CHILD_EXIT_WAIT_MS = 5000;
const MAX_CHILD_EXIT_WAIT_MS = 120000;
const DEFAULT_LOCK_RELEASE_WAIT_MS = 2000;
const DEFAULT_POLL_MS = 100;

function _childExitWaitMs() {
  return Math.max(MIN_CHILD_EXIT_WAIT_MS, Math.min(MAX_CHILD_EXIT_WAIT_MS,
    intFlag(CHILD_EXIT_WAIT_ENV, DEFAULT_CHILD_EXIT_WAIT_MS)));
}

// The owner identity, read off disk. null covers ENOENT (nothing ever wrote here),
// EISDIR and a torn read of a v2 in-place write — every one of those means "no usable
// identity", never "throw". Shape copied from packages/shared/sqlite-write-lock.js:250 (_readIdentity)
// and packages/agent/bin/brain-purge-legacy-ctm.js:236-245 (liveReason's first check).
function readWriteLockOwnerPid(dbPath) {
  let record;
  try {
    record = JSON.parse(fs.readFileSync(`${dbPath}${WRITE_LOCK_SUFFIX}`, 'utf8'));
  } catch {
    /* expected: ENOENT (no writer yet), EISDIR (a directory sits at the path) and a torn
       read of an in-place v2 write all mean "no identity readable right now". */
    return null;
  }
  const pid = Number(record?.pid);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// Only ESRCH proves the pid is gone. EPERM means the pid EXISTS but is owned by
// another user — kill(pid,0) probes existence, not killability — so every non-ESRCH
// error fails toward "alive" (packages/shared/sqlite-write-lock.js:231-245).
function pidAlive(pid, kill = process.kill) {
  const value = Number(pid);
  if (!Number.isFinite(value) || value <= 0) return false;
  try {
    kill(value, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

// A pid that has exited but has not been REAPED is still a live pid for kill(pid,0): the
// kernel keeps a zombie's pid until its parent waits. libuv only waits when the event loop
// runs, and this migration blocks the loop for its whole duration (see the module comment:
// it runs before ../server is required), so a daemon this process spawned -- ppid === myPid,
// which lib/memda-kill-authority.js:17 explicitly accepts as owned -- stays kill(pid,0)-alive
// forever after it has exited. Measured on this host: `kill(pid,0)` says alive while
// `ps -o stat=` says "Z" for the whole blocked window, then the pid disappears once the loop
// turns. A zombie has exited, so it must read as gone -- otherwise the SIGTERM we just sent
// would be reported back to the caller as "a live holder that is not this instance's Memda".
// Only consulted when kill(pid,0) already says alive, so the common reparented-to-launchd
// daemon (ppid 1, reaped by init) never pays for it.
function _isZombiePid(pid) {
  try {
    const stdout = execFileSync('ps', ['-p', String(pid), '-o', 'stat='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      maxBuffer: 4096,
    });
    return String(stdout).trim().startsWith('Z');
  } catch {
    /* expected: ps exits non-zero when the pid has no row -- it is gone, or it was reaped
       between the two probes. Either way there is no zombie to report. */
    return false;
  }
}

function _readMemdaDaemonPid(configDir) {
  if (!configDir) return null;
  try {
    const pid = Number.parseInt(fs.readFileSync(path.join(String(configDir), MEMDA_PID_FILE), 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    /* expected: no pid file (Memda never started for this config dir) or an unreadable
       one both mean "no daemon to stop" — the check still fails closed on the write-lock owner. */
    return null;
  }
}

// The same synchronous sleep idiom the write-lock module uses (packages/shared/sqlite-write-lock.js:226-229).
function sleepSync(ms) {
  const buffer = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buffer), 0, 0, ms);
}

let _parsePsWithPpid = null;

// Rows for ONE pid, parsed by the supervisor's own parser so ownership sees an identical
// row shape (lib/memda-supervisor.js:166-184,205-212). Loaded lazily: the migration runs
// before ../server boots, and the ps path is only reached when a live owner record exists.
function _psRow(pid) {
  if (!_parsePsWithPpid) ({ parsePsWithPpid: _parsePsWithPpid } = require('../lib/memda-supervisor'));
  try {
    const stdout = execFileSync('ps', ['-p', String(pid), '-o', 'pid=,ppid=,command='], {
      encoding: 'utf8',
      timeout: PS_TIMEOUT_MS,
      maxBuffer: PS_MAX_BUFFER,
    });
    return _parsePsWithPpid(stdout);
  } catch (error) {
    // A non-zero exit is ps answering "no such process" -> an empty row list.
    // Anything else (ps un-runnable, timed out) is the probe itself failing -> null, which
    // ownership must read as "not proven owned", never as "there is no process".
    return Number.isInteger(error?.status) ? [] : null;
  }
}

// Liveness, one predicate: gone (ESRCH) or exited-and-not-yet-reaped (zombie).
function _hasExited(pid, ops) {
  return !pidAlive(pid, ops.kill) || ops.zombie(pid);
}

// Poll until the pid is gone, bounded by BOTH the deadline and an iteration cap: a caller
// that injects a `now` which does not advance must not spin this loop forever.
function _waitForExit(pid, timeoutMs, pollMs, ops) {
  if (_hasExited(pid, ops)) return true;
  const budget = Math.max(0, Number(timeoutMs) || 0);
  const poll = Math.max(1, Number(pollMs) || DEFAULT_POLL_MS);
  const deadline = ops.now() + budget;
  const maxIterations = Math.ceil(budget / poll) + 1;
  for (let index = 0; index < maxIterations; index += 1) {
    if (ops.now() >= deadline) break;
    ops.sleep(Math.max(1, Math.min(poll, deadline - ops.now())));
    if (_hasExited(pid, ops)) return true;
  }
  return _hasExited(pid, ops);
}

// The stop ladder. Returns { stopped, pid, waitedMs, signal }; throws
// `conversation_migration_database_busy` when a live holder survives.
function ensureMemdaOwnerStopped(memdaDbPath, options = {}) {
  const injected = options.ops || {};
  const ops = {
    kill: typeof injected.kill === 'function' ? injected.kill : process.kill,
    psRow: typeof injected.psRow === 'function' ? injected.psRow : _psRow,
    sleep: typeof injected.sleep === 'function' ? injected.sleep : sleepSync,
    now: typeof injected.now === 'function' ? injected.now : Date.now,
    myPid: Number.isInteger(injected.myPid) ? injected.myPid : process.pid,
    // A caller that injects its own process table owns liveness entirely -- probing the
    // real ps for a fake pid would be meaningless (and would fork a process per poll). The
    // real zombie probe is only armed on the real process.kill path.
    zombie: typeof injected.zombie === 'function' ? injected.zombie
      : (typeof injected.kill === 'function' ? () => false : _isZombiePid),
  };
  const instanceTag = options.instanceTag ? String(options.instanceTag) : null;
  const childExitWaitMs = Number.isFinite(options.childExitWaitMs)
    ? Math.max(0, Number(options.childExitWaitMs)) : _childExitWaitMs();
  const lockReleaseWaitMs = Number.isFinite(options.lockReleaseWaitMs)
    ? Math.max(0, Number(options.lockReleaseWaitMs)) : DEFAULT_LOCK_RELEASE_WAIT_MS;
  const pollMs = Number.isFinite(options.pollMs) ? Math.max(1, Number(options.pollMs)) : DEFAULT_POLL_MS;
  const startedAt = ops.now();

  const ownerPid = readWriteLockOwnerPid(memdaDbPath);
  if (ownerPid === null || ownerPid === ops.myPid || _hasExited(ownerPid, ops)) {
    // No usable record, our own pid, or a provably dead writer: nothing to stop, and no
    // ownership probe is even attempted.
    return { stopped: false, pid: null, waitedMs: 0, signal: null };
  }

  let daemonPid = null;
  let signal = null;
  if (options.configDir && instanceTag) {
    const candidate = _readMemdaDaemonPid(options.configDir);
    if (candidate !== null && !_hasExited(candidate, ops)) daemonPid = candidate;
  }
  if (daemonPid !== null) {
    const rows = ops.psRow(daemonPid);
    const row = (Array.isArray(rows) ? rows : []).find((entry) => Number(entry?.pid) === daemonPid) || null;
    const owned = isOwnedRow(row, {
      titles: new Set(processTitleCandidates('memda', instanceTag)),
      myPid: ops.myPid,
    });
    if (owned) {
      ops.kill(daemonPid, 'SIGTERM');
      signal = 'SIGTERM';
      if (!_waitForExit(daemonPid, childExitWaitMs, pollMs, ops)) {
        ops.kill(daemonPid, 'SIGKILL');
        signal = 'SIGKILL';
        _waitForExit(daemonPid, SIGKILL_GRACE_MS, pollMs, ops);
      }
    }
  }
  // The write-lock owner may be a different pid than the daemon (a worker, or a foreign
  // process). It gets the same short grace — the lock is released by process exit — and
  // then fails closed below. It is never signalled unless it IS the proven daemon pid.
  if (!_hasExited(ownerPid, ops)) _waitForExit(ownerPid, lockReleaseWaitMs, pollMs, ops);

  if (!_hasExited(ownerPid, ops)) {
    const error = new Error(
      `database is owned by a live process that is not this instance's Memda: memda pid=${ownerPid}`,
    );
    error.code = 'conversation_migration_database_busy';
    error.database = 'memda';
    error.ownerPid = ownerPid;
    throw error;
  }
  return {
    stopped: signal !== null,
    pid: daemonPid,
    waitedMs: Math.max(0, ops.now() - startedAt),
    signal,
  };
}

module.exports = {
  ensureMemdaOwnerStopped,
  pidAlive,
  readWriteLockOwnerPid,
};
