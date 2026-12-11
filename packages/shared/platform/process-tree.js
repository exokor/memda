'use strict';

// Process
// trees, stop requests and liveness.
//
// Node core only. Every function takes its platform as an argument; the win32 branch shells out
// through the injected `run` (default: a promisified child_process.execFile) so the whole module is
// exercised on the Linux gate.

const { execFile } = require('node:child_process');
const { descendantsOf } = require('./proc-info.js');

// `run(file, args, options) -> Promise<{ stdout, stderr }>` — the one system-call shape this seam
// injects. Rejects with the execFile error (carrying `.code`).
function defaultRun(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error) {
        error.stdout = stdout;
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

// Spawn options for a child that must die with its parent.
//   POSIX : { detached: true }                      (own process group, killed by killTree)
//   win32 : { detached: false, windowsHide: true }  (stays in libuv's kill-on-close job)
function attachedGroupOptions({ platform = process.platform } = {}) {
  return platform === 'win32' ? { detached: false, windowsHide: true } : { detached: true };
}

// Spawn options for a child that must outlive its parent (session hosts; the supervisor's form C).
function survivorOptions({ platform = process.platform } = {}) {
  return platform === 'win32' ? { detached: true, windowsHide: true } : { detached: true };
}

function errorCode(error) {
  return error && typeof error.code === 'string' ? error.code : undefined;
}

// A descendant inventory on win32 is a PowerShell CIM query, refused outright under a
// non-interactive logon and 7.5 s cold when it is answered. A stop must never be held open
// by an inventory that cannot be read, so this bound is deliberately far below HANDOFF_DEADLINE_MS.
const TREE_TARGETS_TIMEOUT_MS = 2000;

// Stop pid and everything below it. Never throws; reports through its result.
//   POSIX : process.kill(-pid, signal), falling back to process.kill(pid, signal) on ESRCH/EPERM.
//   win32 : taskkill.exe /PID <pid> /T, plus /F only when the caller asks for the forceful step
//           (`force`, or a SIGKILL `signal`) — so a caller's "request, wait, then force" ladder is
//           two real steps there too. `/F` stays the DEFAULT (today's single-call callers, which
//           pass no `force`, keep the always-forceful stop they have always had).
//
// A REFUSED taskkill is not a stopped process. `taskkill /T /F` can be refused —
// "ERROR: Access denied" — for a child under a non-interactive logon, while `process.kill` on the
// same pid works. The old branch
// returned {ok:false} and every caller treated it as "signalled", which is how a daemon could
// outlive the process that owned it and keep its port. So a refused/failed taskkill now falls back to
// terminating the target pid directly, and reports `method: 'pid'`.
//
// The fallback default is HOST-guarded: `process.kill` only when the host really is win32. A caller
// that merely SIMULATES win32 on a POSIX host (every win32 test on the Linux gate) gets `terminate: null`,
// so a rejecting `run` can never signal a real, made-up pid on the host — the refused-taskkill result
// stays {ok:false, method:'taskkill', forced, code}, exactly as before this change.
async function killTree(pid, { signal = 'SIGTERM', platform = process.platform, run = defaultRun, force = true, terminate = process.platform === 'win32' ? process.kill : null } = {}) {
  const target = Number(pid);
  const forceful = force || signal === 'SIGKILL';
  if (!Number.isInteger(target) || target <= 0) {
    return { ok: false, method: platform === 'win32' ? 'taskkill' : 'pid', forced: platform === 'win32' && forceful, code: 'EINVAL' };
  }
  if (platform === 'win32') {
    const args = ['/PID', String(target), '/T'];
    if (forceful) args.push('/F');
    try {
      await run('taskkill.exe', args, { windowsHide: true });
      return { ok: true, method: 'taskkill', forced: forceful };
    } catch (error) {
      if (typeof terminate !== 'function') {
        return { ok: false, method: 'taskkill', forced: forceful, code: errorCode(error) };
      }
      try {
        terminate(target, forceful ? 'SIGKILL' : signal);
        return { ok: true, method: 'pid', forced: forceful, code: errorCode(error) };
      } catch (killError) {
        return { ok: false, method: 'taskkill', forced: forceful, code: errorCode(error) || errorCode(killError) };
      }
    }
  }
  try {
    process.kill(-target, signal);
    return { ok: true, method: 'pgid', forced: false };
  } catch (groupError) {
    const code = errorCode(groupError);
    if (code !== 'ESRCH' && code !== 'EPERM') {
      return { ok: false, method: 'pgid', forced: false, code };
    }
    try {
      process.kill(target, signal);
      return { ok: true, method: 'pid', forced: false };
    } catch (error) {
      return { ok: false, method: 'pid', forced: false, code: errorCode(error) };
    }
  }
}

// The pid set a "stop this tree" pass must reach, given the roots the caller already knows.
//   POSIX : the roots, unchanged. A group signal (killTree(-pid)) already covers the tree, and the
//           caller's `ps` snapshot is POSIX's own inventory — nothing here may change that.
//   win32 : the roots PLUS every descendant this platform can enumerate, so each level is stopped
//           directly instead of trusting taskkill's own /T walk (a
//           descendant whose parent already exited may escape it). The inventory read is
//           best-effort and bounded: a non-interactive (ssh network) logon is refused even
//           `Get-CimInstance`, and then the roots are simply all there is.
// Never throws: an unreadable inventory is "no descendants known", never a failed stop.
async function treeStopTargets(roots, { platform = process.platform, run = defaultRun, timeoutMs = TREE_TARGETS_TIMEOUT_MS } = {}) {
  const found = new Set();
  for (const root of Array.isArray(roots) ? roots : [roots]) {
    const pid = Number(root);
    if (Number.isInteger(pid) && pid > 0) found.add(pid);
  }
  if (platform !== 'win32' || found.size === 0) return [...found];
  for (const root of [...found]) {
    let children = [];
    try {
      children = await descendantsOf(root, { platform, run, timeoutMs });
    } catch {
      continue; // expected: a refused or unreadable win32 inventory is "no descendants known", never a failed stop
    }
    for (const child of children || []) {
      const pid = Number(child);
      if (Number.isInteger(pid) && pid > 0) found.add(pid);
    }
  }
  return [...found];
}

// Signal ONLY the process group `-pid`, synchronously, with NO single-pid fallback. For a caller
// whose proof of ownership is the group itself: ESRCH (group empty) and EPERM (not ours) are
// different answers, and signalling the bare pid after EPERM could hit a reused pid.
//   POSIX : process.kill(-pid, signal) -> { ok: true } or { ok: false, code }.
//   win32 : no process groups -> { ok: false, code: 'ENOTSUP' }; use killTree there.
function signalGroup(pid, { signal = 'SIGTERM', platform = process.platform } = {}) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return { ok: false, code: 'EINVAL' };
  if (platform === 'win32') return { ok: false, code: 'ENOTSUP' };
  try {
    process.kill(-target, signal);
    return { ok: true };
  } catch (error) {
    return { ok: false, code: errorCode(error) };
  }
}

// Stop a terminal's processes through node-pty. Returns boolean "a stop was sent".
//   POSIX : process.kill(-pty.pid, signal); on error, report it and process.kill(pty.pid, signal).
//   win32 : pty.kill() with no argument — node-pty throws when a signal is passed on Windows.
function killPty(ptyProcess, { signal = 'SIGHUP', platform = process.platform, report } = {}) {
  if (!ptyProcess || typeof ptyProcess.kill !== 'function') return false;
  const reported = (error) => { if (typeof report === 'function') report(error); };
  if (platform === 'win32') {
    try {
      ptyProcess.kill();
      return true;
    } catch (error) {
      reported(error);
      return false;
    }
  }
  const pid = Number(ptyProcess.pid);
  try {
    process.kill(-pid, signal);
    return true;
  } catch (groupError) {
    reported(groupError);
  }
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    reported(error);
    return false;
  }
}

// True when a "terminate, wait, kill" ladder has a meaningful first step.
function supportsGracefulSignal({ platform = process.platform } = {}) {
  return platform !== 'win32';
}

// Liveness by pid. process.kill(pid, 0); EPERM counts as alive. Same on every platform.
function isAlive(pid) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return false;
  try {
    process.kill(target, 0);
    return true;
  } catch (error) {
    return errorCode(error) === 'EPERM';
  }
}

const wiredProcs = new WeakSet();

// Wire a "please stop" message to the function a signal listener already calls. Idempotent per
// process: a second call for the same `proc` registers nothing.
function onShutdownRequest(onShutdown, { signals = ['SIGTERM', 'SIGINT'], proc = process } = {}) {
  if (wiredProcs.has(proc)) return;
  wiredProcs.add(proc);
  proc.on('message', (message) => {
    if (message && typeof message === 'object' && message.type === 'platform-shutdown') {
      onShutdown(typeof message.reason === 'string' ? message.reason : 'stop');
    }
  });
  for (const signal of signals) {
    proc.on(signal, () => onShutdown(signal));
  }
}

// Ask a child we forked to stop. win32: a message on the fork IPC channel. POSIX: today's signal.
// Returns boolean "request was delivered".
function requestShutdown(child, { reason = 'stop', platform = process.platform } = {}) {
  if (!child) return false;
  if (platform === 'win32') {
    if (typeof child.send !== 'function') return false;
    try {
      child.send({ type: 'platform-shutdown', reason });
      return true;
    } catch {
      return false; // expected: the IPC channel is gone — the child is already stopping
    }
  }
  try {
    child.kill('SIGTERM');
    return true;
  } catch {
    return false; // expected: the child already exited
  }
}

module.exports = {
  attachedGroupOptions,
  survivorOptions,
  killTree,
  treeStopTargets,
  signalGroup,
  killPty,
  supportsGracefulSignal,
  isAlive,
  onShutdownRequest,
  requestShutdown,
};
