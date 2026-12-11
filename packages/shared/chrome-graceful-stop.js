'use strict';

// C2 (disk-leak-fixes): stop a Chrome that WE launched through a graceful ladder instead of
// SIGKILLing it straight away.
//
// macOS: a SIGKILL skips Chrome's own shutdown, so the browser never gets to reap its GPU/renderer/
// utility helpers and never removes the per-user scratch it created while starting
// (`$TMPDIR/../X/com.google.Chrome.code_sign_clone` and friends). The one ladder every launcher in
// this repo shares is "ask, wait, force":
//
//   1. graceful — `closeBrowser()` (CDP `Browser.close` over an ALREADY-OPEN connection) when the
//      caller has one, otherwise SIGTERM the tree of the pid we spawned;
//   2. wait     — poll until the process is gone, up to `graceMs`;
//   3. force    — SIGKILL the tree only if it is still alive after the grace.
//
// The caller removes its own throwaway profile directory AFTER this resolves, so that directory is
// gone only once Chrome has exited (or been forced).
//
// Ownership rule: only a pid the caller hands in is ever signalled, and the POSIX group signal is
// the negative of that same pid — i.e. the process group the caller created by spawning it detached.
// Nothing here searches for, or kills, a process it was not given.
//
// Every native primitive goes through the platform seam (packages/shared/platform/process-tree.js):
// `killTree` already does the POSIX group signal with a single-pid fallback and the win32
// `taskkill /T` tree stop, and `isAlive` is the seam's pid liveness. No raw `process.kill` lives
// outside the seam.

const { killTree, isAlive: seamIsAlive } = require('./platform/process-tree.js');

// How long Chrome gets to exit after the graceful request before it is forced. A few seconds: long
// enough for Chrome to flush its profile and reap its helpers, short enough that a capture or close
// path is not held open.
const CHROME_STOP_GRACE_MS = 3000;
// How often the wait loop re-checks liveness. Small next to the grace so a graceful exit is noticed
// promptly.
const CHROME_STOP_POLL_MS = 50;

function defaultSleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// The platform seam's tree stop. `force: false` keeps win32's graceful `taskkill /T` on the SIGTERM
// step (a SIGKILL signal still forces `/F`); POSIX ignores `force` and signals the group.
function defaultSignalTree(pid, signal, platform) {
  return killTree(pid, { signal, platform, force: false });
}

// A ChildProcess reports exit through `exitCode` (a number) or `signalCode` (a signal name); both
// are `null` while it runs. A fake child in a test sets either once it has "exited".
function childHasExited(child) {
  if (!child) return false;
  return typeof child.exitCode === 'number' || typeof child.signalCode === 'string';
}

/**
 * Stop one Chrome process tree gracefully, then forcibly only if it outlives the grace.
 *
 * @param {object}   [options]
 * @param {object}   [options.child]        the spawned ChildProcess (its `pid` is the target)
 * @param {number}   [options.pid]          explicit target pid; defaults to `child.pid`
 * @param {Function} [options.closeBrowser] async () => void: ask Chrome to close over an EXISTING CDP
 *                                          connection (`Browser.close`). When given, it replaces the
 *                                          SIGTERM first step — a CDP shutdown is the graceful path.
 * @param {Function} [options.signalTree]   seam: (pid, signal, platform) => Promise<{ok}|void>
 * @param {Function} [options.isAlive]      seam: (pid) => boolean
 * @param {Function} [options.sleep]        seam: (ms) => Promise<void>
 * @param {Function} [options.now]          seam: () => number (ms)
 * @param {number}   [options.graceMs]      how long to wait for exit before forcing
 * @param {number}   [options.pollMs]       wait-loop poll interval
 * @param {string}   [options.platform]     process platform (win32 → the seam's taskkill path)
 * @returns {Promise<{pid:(number|null), signalled:string[], escalated:boolean, exited:boolean}>}
 */
async function stopChromeGracefully({
  child = null,
  pid,
  closeBrowser = null,
  signalTree = defaultSignalTree,
  isAlive = seamIsAlive,
  sleep = defaultSleep,
  now = Date.now,
  graceMs = CHROME_STOP_GRACE_MS,
  pollMs = CHROME_STOP_POLL_MS,
  platform = process.platform,
} = {}) {
  const target = Number(pid != null ? pid : (child && child.pid));
  const result = { pid: null, signalled: [], escalated: false, exited: false };
  if (!Number.isInteger(target) || target <= 0) return result;
  result.pid = target;

  const gone = () => childHasExited(child) || !isAlive(target);

  // 1. graceful: a CDP Browser.close when the caller has a connection, else SIGTERM the tree.
  if (typeof closeBrowser === 'function') {
    try {
      await closeBrowser();
      result.signalled.push('Browser.close');
    } catch {
      // expected: the CDP connection is already closing or Chrome is already exiting — the wait
      // and, if needed, the SIGKILL below still run
    }
  } else {
    try {
      const signalled = await signalTree(target, 'SIGTERM', platform);
      if (!(signalled && signalled.ok === false)) result.signalled.push('SIGTERM');
    } catch {
      // expected: the tree is already gone (ESRCH), or the signal could not be delivered — a stop
      // that cannot be requested is not fatal; the escalation below is the backstop
    }
  }

  // 2. wait for exit, bounded by the grace.
  const deadline = now() + Math.max(0, Number(graceMs) || 0);
  while (now() < deadline) {
    if (gone()) { result.exited = true; return result; }
    await sleep(pollMs);
  }
  if (gone()) { result.exited = true; return result; }

  // 3. force: still alive after the grace.
  try {
    await signalTree(target, 'SIGKILL', platform);
    result.signalled.push('SIGKILL');
    result.escalated = true;
  } catch {
    // expected: the tree exited between the last liveness check and the signal
  }
  result.exited = gone();
  return result;
}

module.exports = {
  stopChromeGracefully,
  CHROME_STOP_GRACE_MS,
  CHROME_STOP_POLL_MS,
};
