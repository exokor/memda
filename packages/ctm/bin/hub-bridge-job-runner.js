#!/usr/bin/env node
'use strict';

// The tiny
// DETACHED runner behind the hub job ops (`lib/hub-bridge-job-op.js`).
//
//   node <runner> <jobDir>
//
// The op writes `<jobDir>/meta.json` and spawns THIS script `detached: true` / `stdio: 'ignore'` /
// `.unref()`, so a long job survives the caller's disconnect AND a restart of the CTM that started
// it — the whole point (the hub `exec` op is capped at 120 s and holds the request open).
//
// It reads `meta.json` (`{argv, cwd, deadlineMs, ...}`), spawns `argv` in its OWN PROCESS GROUP
// (`detached: true`) with stdout+stderr appended to `<jobDir>/log`, and keeps `<jobDir>/status.json`
// current:
//
//   running  {state:'running', pid, runnerPid, startedAt, heartbeatAt}      (heartbeatAt every 30 s)
//   exited   {state:'exited', rc, signal, endedAt, timedOut, pid, runnerPid, startedAt, heartbeatAt}
//
// Every write is atomic (tmp + rename), so a reader never sees a half-written status. The deadline
// SIGTERMs the whole group and SIGKILLs it 1 s later, reporting rc 124 — the same "deadline" code
// `tools/bounded.js` uses. The child env is THIS process's env: the op spawned the runner with
// `execChildEnv(process.env)`, so secrets never round-trip through meta.json. On top of
// that the command also gets `HUB_JOB_DIR` (set here — the runner owns its `<jobDir>` argument) and
// `HUB_JOB_REPO_ROOT` (passed in by the runner's own env); neither is caller-supplied.
//
// The runner may use SYNC fs (it is its own process); the op module may not (CTM's main loop).
//
// It lives in `bin/` — not `lib/` — because it IS a process entrypoint, not a library: it runs only
// as `<runner> <jobDir>` under `require.main`, and its body is sync fs + one detached `spawn`, which
// is exactly what `lib/` may not contain (bin/main-thread-lint.js scans lib/** for main-thread sync
// fs / child_process; bin/** is outside those roots, like every other CTM CLI script). Its only
// library use is the two heartbeat/deadline constants lib/hub-bridge-job-op.js requires back, so the
// op's `lost` detector and this writer can never drift.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

// The one atomic tmp+rename write lives in the platform seam (packages/shared/platform/fs-replace.js), so this
// file never reaches for a raw `fs.renameSync` of its own (the platform-seam ratchet).
const { writeFileAtomicSync } = require('@memda/shared/platform/fs-replace.js');

// Shared with lib/hub-bridge-job-op.js (required from here) so the op's `lost` detector and the
// runner's heartbeat can never drift: a status with no heartbeat for `3 * HEARTBEAT_MS` is lost.
const HEARTBEAT_MS = 30000;
const KILL_GRACE_MS = 1000;
// The "deadline" code tools/bounded.js uses (its exit table: terminationReason 'deadline' -> 124).
const DEADLINE_RC = 124;
// A spawn that fails before exec (ENOENT) reports 127, the shell's own "command not found".
const SPAWN_ERROR_RC = 127;

/** Atomic JSON write through the platform seam: a reader never observes a partial status.json. */
function writeJsonAtomic(file, value) {
  writeFileAtomicSync(file, JSON.stringify(value));
}

/** SIGTERM/SIGKILL the whole process group led by `pid`; a group already gone is not an error. */
function killGroup(pid, signal) {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    // expected: the group is already gone (the command finished inside the same tick).
  }
}

/** True while ANY member of the group led by `pid` still exists (ESRCH = empty; EPERM = alive). */
function groupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return !!error && error.code === 'EPERM';
  }
}

// REF'd on purpose: on the deadline path the child handle is already gone, so an unref'd timer would
// let the loop drain and the process exit BEFORE the drain ran and the final status was written.
const drainSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/**
 * tools/bounded.js's DRAIN rule, applied to the deadline path: the SIGKILL is armed at the deadline,
 * but the runner resolves on the GROUP LEADER's close — so a TERM-ignoring MEMBER (a `sh -c '… &'`
 * grandchild) would outlive us if we exited there. After the leader closes, wait out the grace
 * window started at the SIGTERM, then SIGKILL whatever is left. Called only on the deadline path.
 */
async function drainGroup(pid, termAt, graceMs) {
  const endsAt = (Number.isFinite(termAt) ? termAt : Date.now()) + graceMs;
  while (groupAlive(pid) && Date.now() < endsAt) await drainSleep(25);
  if (groupAlive(pid)) killGroup(pid, 'SIGKILL');
}

async function main() {
  const jobDir = process.argv[2];
  if (!jobDir) {
    process.stderr.write('hub-bridge-job-runner: usage: node hub-bridge-job-runner.js <jobDir>\n');
    return 2;
  }
  let meta = null;
  try {
    meta = JSON.parse(fs.readFileSync(path.join(jobDir, 'meta.json'), 'utf8'));
  } catch {
    // HANDLE (exit 2): without meta.json there is nothing to run and nowhere to record a status.
    process.stderr.write(`hub-bridge-job-runner: cannot read meta.json under ${jobDir}\n`);
    return 2;
  }
  const argv = Array.isArray(meta.argv) ? meta.argv.map(String) : [];
  if (argv.length === 0) {
    process.stderr.write('hub-bridge-job-runner: meta.json names no argv\n');
    return 2;
  }
  const cwd = typeof meta.cwd === 'string' && meta.cwd ? meta.cwd : process.cwd();
  const deadlineMs = Number.isFinite(Number(meta.deadlineMs)) ? Number(meta.deadlineMs) : 1800000;

  const logPath = path.join(jobDir, 'log');
  const statusPath = path.join(jobDir, 'status.json');
  const startedAt = Date.now();
  const logFd = fs.openSync(logPath, 'a');
  const status = { state: 'running', pid: null, runnerPid: process.pid, startedAt, heartbeatAt: startedAt };

  let child = null;
  try {
    child = spawn(argv[0], argv.slice(1), {
      cwd,
      // The runner is the authority on `<jobDir>` (its own argument), so it sets HUB_JOB_DIR itself;
      // HUB_JOB_REPO_ROOT rides in from the launcher's env (lib/hub-bridge-job-op.js). Neither is
      // caller-supplied. process.env already carries execChildEnv's filtering.
      env: { ...process.env, HUB_JOB_DIR: path.resolve(jobDir) },
      // Its OWN process group, so the deadline can take out a whole pipeline, not just argv[0].
      detached: true,
      // stdout+stderr appended to <jobDir>/log; stdin closed.
      stdio: ['ignore', logFd, logFd],
    });
  } catch (error) {
    // REPORT via status.json: a synchronous spawn throw still records an exited job with rc 127.
    try { fs.closeSync(logFd); } catch { /* expected: nothing was flushed; the fd is being abandoned */ }
    status.state = 'exited';
    status.rc = SPAWN_ERROR_RC;
    status.signal = null;
    status.endedAt = Date.now();
    status.timedOut = false;
    status.heartbeatAt = status.endedAt;
    status.spawnError = String((error && error.message) || error);
    writeJsonAtomic(statusPath, status);
    return 0;
  }

  status.pid = Number.isInteger(child.pid) ? child.pid : null;
  writeJsonAtomic(statusPath, status);

  let timedOut = false;
  let termAt = null;
  const heartbeat = setInterval(() => {
    status.heartbeatAt = Date.now();
    try {
      writeJsonAtomic(statusPath, status);
    } catch {
      // expected: a transient rename failure; the next tick rewrites the same status.
    }
  }, HEARTBEAT_MS);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  const deadlineTimer = setTimeout(() => {
    timedOut = true;
    termAt = Date.now();
    killGroup(status.pid, 'SIGTERM');
  }, deadlineMs);
  if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();

  const finish = async (rc, signal, spawnError = null) => {
    clearInterval(heartbeat);
    clearTimeout(deadlineTimer);
    // The SIGKILL is armed for the deadline path, but the runner resolves on the LEADER's close —
    // drain the rest of the group first so a TERM-ignoring member cannot outlive us (tools/bounded.js).
    if (timedOut) await drainGroup(status.pid, termAt, KILL_GRACE_MS);
    try { fs.closeSync(logFd); } catch { /* expected: the child already closed the fd's writer side */ }
    const endedAt = Date.now();
    const final = {
      state: 'exited',
      pid: status.pid,
      runnerPid: process.pid,
      startedAt,
      heartbeatAt: endedAt,
      rc,
      signal: signal || null,
      endedAt,
      timedOut,
    };
    if (spawnError) final.spawnError = spawnError;
    writeJsonAtomic(statusPath, final);
  };

  // Stay alive until the child closes: the ChildProcess handle is ref'd, the heartbeat/deadline
  // timers are unref'd, and the log fd is not a loop ref — so once `close` fires the loop drains and
  // the runner exits 0. (Returning synchronously here would exit before the command ever finished.)
  return await new Promise((resolve) => {
    child.on('error', (error) => {
      finish(SPAWN_ERROR_RC, null, String((error && error.message) || error)).then(() => resolve(0));
    });
    // `close` (not `exit`) so the log fd's writer has been fully flushed by the child.
    child.on('close', (code, signal) => {
      let rc;
      if (timedOut) rc = DEADLINE_RC;
      else if (code !== null && code !== undefined) rc = Number(code);
      else {
        const number = os.constants.signals[signal];
        rc = Number.isInteger(number) ? 128 + number : null;
      }
      finish(rc, signal).then(() => resolve(0));
    });
  });
}

if (require.main === module) {
  main().then(
    (code) => { process.exit(code); },
    (error) => {
      process.stderr.write(`hub-bridge-job-runner: ${(error && error.message) || error}\n`);
      process.exit(70);
    },
  );
}

module.exports = { HEARTBEAT_MS, KILL_GRACE_MS, DEADLINE_RC, SPAWN_ERROR_RC, writeJsonAtomic, killGroup };
