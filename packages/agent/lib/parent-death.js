'use strict';

// Shared parent-death watch for forked (child_process) memda workers.
//
// macOS has no PDEATHSIG, so a hard-killed daemon (SIGKILL, crash) leaves its
// forked children running with no parent to signal them. Those orphans keep
// holding open sqlite handles on the brain DB (pinning the WAL) for as long
// as the machine is up. This helper gives every forked worker two
// independent ways to notice its parent is gone and shut itself down:
//
//   1. `process.on('disconnect', ...)` — fires when the parent closes the
//      IPC channel on a graceful shutdown (most common path).
//   2. A `setInterval` backstop that polls `process.ppid`: once the real
//      parent dies without disconnecting (e.g. SIGKILL), the OS reparents
//      the orphan to launchd/init (ppid becomes 1 on macOS/Linux). This is
//      the only signal available for that case.
//
// `worker_threads` Workers do NOT need this — they die with their owning
// process automatically. Only install this in entrypoints that run as
// genuine OS child processes (spawned via `child_process.fork`).
//
// This module intentionally has zero non-builtin dependencies so it is safe
// to require at the very top of a worker entrypoint, before anything else
// (including the brain module) has been loaded.
//
// IMPORTANT — self-initiated shutdown: several workers already close their
// own DB handle and call `process.disconnect()` (or `transport.close()` /
// `ownerPort.close()`) themselves as part of handling a graceful 'close'
// message from the client. That self-inflicted disconnect would otherwise
// also fire THIS watch's 'disconnect' listener, re-running `onShutdown` and
// calling `exit(0)` a second time — the watch would hijack the worker's own
// shutdown sequence instead of firing only on genuine parent death. Any
// worker with its own graceful-close path MUST call the returned `stop()`
// at the START of that path (before closing its DB / disconnecting) to
// disarm the watch first.
//
// LIMITATION — the forced-exit deadline (`shutdownDeadlineMs`) is an
// event-loop `setTimeout`. It can only preempt an `onShutdown` that is
// hanging *asynchronously* (e.g. a promise that never settles). It CANNOT
// interrupt a synchronous native call blocked inside libuv/better-sqlite3
// (e.g. a `db.close()` stuck waiting on a busy sqlite lock) — a synchronous
// block starves the very event loop the deadline timer needs to fire on.
// That failure mode is bounded instead by sqlite's own `busy_timeout`
// pragma (see `brain.js`), which guarantees a native call can only block
// for a bounded number of milliseconds before erroring out on its own.

const DEFAULT_POLL_MS = 5000;
const MIN_POLL_MS = 1000;
const MAX_POLL_MS = 60000;
const DEFAULT_SHUTDOWN_DEADLINE_MS = 3000;

function clampPollMs(value, fallback = DEFAULT_POLL_MS) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Math.trunc(n)));
}

/**
 * Install the parent-death watch on the current process.
 *
 * No-op (returns `{ installed: false, stop() {} }`) when:
 *   - `MEMDA_PARENT_DEATH_WATCH=0` is set (debugging escape hatch), or
 *   - the process has no IPC channel to its parent (`typeof process.send
 *     !== 'function'`) — this is what makes the helper safe to call from
 *     the main daemon process by mistake: the daemon isn't forked with an
 *     IPC channel, so it never installs the ppid poll.
 *
 * @param {object} options
 * @param {() => (void|Promise<void>)} [options.onShutdown] - graceful
 *   shutdown hook (close DB handles, release locks, flush). Run at most
 *   once. If it hangs *asynchronously*, a forced `process.exit(1)` fires
 *   after `shutdownDeadlineMs` — note this cannot preempt a synchronous
 *   native block (see the LIMITATION note above the function).
 * @param {string} [options.label] - worker name, used only in log lines.
 * @param {number} [options.pollMs] - override for
 *   `MEMDA_PARENT_DEATH_POLL_MS` / the default, clamped to [1000, 60000].
 * @param {number} [options.shutdownDeadlineMs] - forced-exit deadline.
 * @param {() => number} [options.getPpid] - test seam for `process.ppid`.
 * @param {boolean} [options.hasIpc] - test seam for the
 *   `typeof process.send === 'function'` check.
 * @param {NodeJS.ProcessEnv} [options.env] - test seam for `process.env`.
 * @param {Console} [options.logger] - test seam for logging.
 * @param {NodeJS.Process} [options.proc] - test seam for `process` itself
 *   (the disconnect listener target).
 * @param {(code: number) => void} [options.exit] - test seam for
 *   `process.exit`.
 * @param {typeof setInterval} [options.setIntervalImpl] - test seam.
 * @param {typeof clearInterval} [options.clearIntervalImpl] - test seam.
 * @param {typeof setTimeout} [options.setTimeoutImpl] - test seam.
 * @param {typeof clearTimeout} [options.clearTimeoutImpl] - test seam.
 * @returns {{ installed: boolean, stop: () => void }} `stop()` disarms the
 *   watch entirely: it clears the poll interval, removes the 'disconnect'
 *   listener, and makes any subsequent disconnect/ppid trigger a no-op.
 *   Workers that perform their own graceful shutdown MUST call `stop()`
 *   first (see the self-initiated-shutdown note above).
 */
function installParentDeathWatch(options = {}) {
  const {
    onShutdown = () => {},
    label = 'worker',
    getPpid = () => process.ppid,
    hasIpc = typeof process.send === 'function',
    shutdownDeadlineMs = DEFAULT_SHUTDOWN_DEADLINE_MS,
    env = process.env,
    logger = console,
    proc = process,
    exit = (code) => process.exit(code),
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
  } = options;

  if (env.MEMDA_PARENT_DEATH_WATCH === '0' || !hasIpc) {
    return { installed: false, stop() {} };
  }

  const pollMs = clampPollMs(
    options.pollMs !== undefined ? options.pollMs : env.MEMDA_PARENT_DEATH_POLL_MS,
  );

  let shuttingDown = false;
  let stopped = false;
  let interval = null;

  function forceExit() {
    try { logger?.error?.(`[parent-death:${label}] onShutdown did not finish within ${shutdownDeadlineMs}ms; forcing exit`); } catch { /* expected: we are already committed to exit(1) on the next line regardless of whether this diagnostic log write succeeds */ }
    exit(1);
  }

  function shutdown(reason) {
    if (shuttingDown || stopped) return;
    shuttingDown = true;
    if (interval) { clearIntervalImpl(interval); interval = null; }
    const forceTimer = setTimeoutImpl(forceExit, shutdownDeadlineMs);
    forceTimer.unref?.();
    Promise.resolve()
      .then(() => onShutdown(reason))
      .catch((err) => {
        try { logger?.error?.(`[parent-death:${label}] onShutdown threw`, err); } catch { /* expected: the following .then() calls exit(0) unconditionally, so a logger failure here cannot change the shutdown outcome */ }
      })
      .then(() => {
        clearTimeoutImpl(forceTimer);
        exit(0);
      });
  }

  const onDisconnect = () => shutdown('disconnect');
  try {
    proc.on('disconnect', onDisconnect);
  } catch (err) {
    // REPORT: if this registration fails, the disconnect-triggered shutdown
    // path silently never installs — but the ppid poll below still catches
    // reparenting, so we log for visibility instead of throwing out of
    // install.
    try { logger?.error?.(`[parent-death:${label}] failed to register disconnect listener`, err); } catch { /* expected: logger itself is best-effort here; nothing downstream depends on this line succeeding */ }
  }

  // Reparenting is "ppid changed since install", not "ppid is 1": a macOS orphan goes to
  // launchd (pid 1), but a Linux orphan goes to the nearest subreaper (`systemd --user`), so
  // `=== 1` alone never fired there.
  // A process launched with ppid 1 (under launchd) keeps it, so it is never "changed".
  let initialPpid = null;
  try { initialPpid = getPpid(); } catch { /* expected: unknown at install -- only === 1 can fire */ }
  interval = setIntervalImpl(() => {
    let ppid;
    try { ppid = getPpid(); } catch { return; }
    if (ppid === 1 || (initialPpid !== null && ppid !== initialPpid)) shutdown('ppid-reparented');
  }, pollMs);
  interval.unref?.();

  return {
    installed: true,
    // Fully disarms the watch: after this, neither a self-initiated
    // `process.disconnect()` nor a stray ppid tick can trigger `onShutdown`
    // or `exit()`. Workers with their own graceful-close path call this
    // FIRST, before doing anything else in that path (see module docstring).
    stop() {
      stopped = true;
      if (interval) { clearIntervalImpl(interval); interval = null; }
      try { proc.removeListener?.('disconnect', onDisconnect); } catch { /* expected: stop() runs during teardown where proc may already be exiting and have stripped its own listeners, or proc is a test double without a full EventEmitter surface; either way the interval clear above already disarms the watch */ }
    },
  };
}

module.exports = { installParentDeathWatch, clampPollMs, DEFAULT_POLL_MS, MIN_POLL_MS, MAX_POLL_MS };
