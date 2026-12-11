'use strict';

// Hard ceiling on a rendering-test run, enforced from OFF the main thread.
//
// Why this exists: two Playwright runs were found alive at 20h49m and 9h51m, burning ~50% of a
// core each and starving the CTM primary's event loop into 200-950ms off-CPU stalls. The config's
// `timeout` only bounds a single test body, so nothing bounded the run itself — one had already
// lost its browsers (zero children) and was spinning with no test in flight, and the other still
// held its dev CTM because globalTeardown never got to run.
//
// Playwright's own `globalTimeout` closes the common case (a run waiting on a promise that never
// settles) and is set in playwright.config.js. It cannot close this one: a timer is a main-thread
// timer, and a main thread that is spinning will never fire it. A worker thread has its OWN event
// loop, so it keeps ticking through a wedged main thread — and process.kill(process.pid) from a
// worker signals the whole process, not just the worker. That is the only layer that can reach a
// spun-out runner, so it sits BELOW globalTimeout with extra grace: if either graceful path works,
// this never fires.

const fs = require('fs');
const { Worker, isMainThread, workerData } = require('worker_threads');

// How long past the graceful ceiling (globalTimeout) to wait before resorting to SIGKILL. Leaves
// room for globalTeardown to kill the dev-server process group on its own.
const GRACE_MS = 120000;
let successfulWatchdog = null;

if (!isMainThread && workerData && workerData.__ctmRunWatchdog) {
  const { deadlineMs, pid } = workerData;
  setTimeout(() => {
    const why =
      `[run-watchdog] rendering run exceeded ${Math.round(deadlineMs / 1000)}s and did not exit on ` +
      `its own — SIGKILL pid ${pid}. Every graceful path (per-test timeout, globalTimeout, ` +
      'globalTeardown) failed to stop it; a run left spinning starves the CTM primary\'s event loop.\n';
    // fs.writeSync to fd 2, NOT console.error: a worker's console output is proxied through the
    // MAIN thread, which in the case this watchdog exists for is spinning and will never relay it.
    // The one message that explains the kill would be dropped exactly when it is needed. A direct
    // synchronous write to the fd goes around the wedged thread. (Verified by test: with
    // console.error the process died silently.)
    try { fs.writeSync(2, why); } catch { /* stderr gone; kill anyway */ }
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone — nothing to kill */ }
  }, deadlineMs);
  // Deliberately NOT unref'd: this timer is the worker's only reason to stay alive.
}

/**
 * Arm the hard watchdog for a run whose graceful ceiling is `globalTimeoutMs`.
 *
 * The worker is unref'd, so it does not hold the runner open: a clean run exits and takes the
 * watchdog with it, and only a runner that OUTLIVES its own deadline ever gets signalled. There is
 * therefore nothing to disarm in teardown.
 *
 * Never throws — failing to arm a watchdog must not fail the run it is guarding.
 */
function armRunWatchdog(globalTimeoutMs) {
  const ceiling = Math.max(60000, Number(globalTimeoutMs) || 0);
  const deadlineMs = ceiling + GRACE_MS;
  try {
    const worker = new Worker(__filename, {
      workerData: { __ctmRunWatchdog: true, deadlineMs, pid: process.pid },
      // stdout/stderr are left UNPIPED (the default) so the worker writes straight through to the
      // runner's stderr. Piping them would route output into a stream that nothing drains, which
      // can fill and block — the very class of wedge this watchdog exists to break.
    });
    worker.unref();
    return worker;
  } catch {
    return null;
  }
}

// A runner can reach this helper first through the release-only preload and later through
// globalSetup. Keep the first successfully armed worker for the process: both paths protect the
// same self PID and a second worker buys no extra protection.
function ensureRunWatchdog(globalTimeoutMs) {
  if (successfulWatchdog) return successfulWatchdog;
  const worker = armRunWatchdog(globalTimeoutMs);
  if (worker) successfulWatchdog = worker;
  return worker;
}

module.exports = { armRunWatchdog, ensureRunWatchdog, GRACE_MS };
