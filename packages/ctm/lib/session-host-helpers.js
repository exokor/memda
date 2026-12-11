'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hostRegistryDir } = require('./host-registry');
const { postSocketFrameObserved } = require('./hosted-input-dispatch');
const { moveToOwnScope, scopeMoveEnabled } = require('./systemd-scope');
const { primeHostPgid } = require('./restart-survival');

// A host process must survive the
// manager's own death (crash, restart) -- fork() alone still ties the child's
// lifetime to the parent's process group under launchd/most shells. `detached:
// true` + `child.unref()` decouples it; stdio must not inherit the parent's
// pipes (those close/error when the parent dies), so stdout/stderr route to a
// per-host append log file instead (template: lib/memda-supervisor.js's spawn
// call). Best-effort: any failure opening/creating the log dir/file
// falls back to 'ignore' rather than blocking the fork.
function _openHostLogFd(dataDir, hostId) {
  if (!dataDir || !hostId) return 'ignore';
  try {
    const dir = hostRegistryDir(dataDir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const safeId = String(hostId).replace(/[^A-Za-z0-9._-]/g, '_');
    return fs.openSync(path.join(dir, `${safeId}.log`), 'a');
  } catch {
    return 'ignore';
  }
}

// The wire leaf (guard, encode, write, swallowed-failure boundary) moved to
// lib/hosted-input-dispatch.js, where it observes its own outcome; this stays VOID for callers.
function _writeFrame(conn, obj) {
  postSocketFrameObserved(conn, obj);
}

const DEFAULT_START_TIMEOUT_MS = 5000;
const DEFAULT_KILL_TIMEOUT_MS = 3000;
// Must match the workers' EMPTY_EXIT_CODE / HOST_LINGER_EXPIRED_EXIT_CODE. Not require()'d from there:
// the workers run their fork-child wiring unconditionally at import.
const POOL_EMPTY_EXIT_CODE = 88;
const HOST_LINGER_EXPIRED_EXIT_CODE = 89;

// What requestPoolTrimMirrors resolves to when there is no pool to ask (or it went
// away / timed out). Frozen so a caller cannot mutate the shared instance; "we trimmed
// nothing" is the only honest answer in those cases.
const EMPTY_TRIM_MIRRORS_RESULT = Object.freeze({
  mirrorRowsTrimmed: 0, sessionsTrimmed: 0, sessionsSkippedVisible: 0, mirrors: [],
  sessionsRefused: null, // No pool to ask means no refusal counts either -- null, not undefined
  // The host also produces these; pass them through so an absent pool
  // or a timeout look like the honest "nothing happened" zeros, not a fabricated success.
  sessionsDeferred: 0, targetRows: 0, sweepRowBudget: 0, timedOut: false,
});

// How many tombstones (late-result trackers, keyed by requestId) `_poolRequest`
// keeps per RPC type before evicting the oldest. A late result is rare and diagnostic-only;
// this just bounds memory if the pool were to wedge and never reply to a run of
// requests -- it isn't a correctness requirement.
const POOL_RPC_LATE_TOMBSTONE_CAP = 32;

function _durationMs(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : fallback;
}

// Bounded wait used by terminate()/terminateAll() so an ack that never
// arrives (crashed/wedged host) can't hang server shutdown -- the caller always
// falls through to its existing SIGTERM (and, for kill(), SIGKILL) fallback.
function _sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

const TERMINATE_ACK_TIMEOUT_MS = 1500;

// stamp the FIRST
// main-thread touch of a headless message with the receiving thread's own clock, so server.js
// can price the receiver-loop leg (`frame-posted` -> `frame-arrived`) separately from the work
// it does after (`mirror-revision`). Read-only instrumentation: the property is NON-enumerable, so
// the message's shape is unchanged for every consumer that compares, spreads or serializes it (a
// pool host's `serialized` missing reply is deep-equal to the shared headlessMissingReplies table),
// and no decision anywhere reads it; server.js reads it off the same object. One helper for all three
// transports (the dedicated host's IPC channel and control socket both funnel through
// _handleChildMessage; the pool's fallback and the legacy worker path call it
// themselves), so the value means the same thing whichever carried the frame. Returns the
// message so a call site can chain it into its own emit.
function _stampMainArrival(message) {
  if (message && typeof message === 'object') {
    Object.defineProperty(message, '_mainArrivedAt', {
      value: Date.now(), enumerable: false, writable: true, configurable: true,
    });
  }
  return message;
}

// Bound for adoptHost's dial. Plain const, not a flag -- a boot reconcile
// pass adopting a handful of hosts is not a hot path.
//
// State carries headlessReady so adoption can rebuild a missing mirror without waiting for snapshots.
const ADOPT_DIAL_TIMEOUT_MS = 3000;
// On a systemd service host, move a freshly forked
// survivor (dedicated host or pool) into its own transient scope. Returns null when the move is not applicable
// (launchd, dev shell, flag off) so callers keep today's synchronous behaviour. The returned promise never
// rejects; `onSettled(result)` runs first (before any gated frame), and a failed move is REPORTED once.
function _startScopeMove(child, label, hostId, logger, onSettled) {
  // cache the freshly forked host's process-group
  // id on EVERY platform (cheap; on Linux a /proc read, elsewhere one async `ps`). The launchd/bare-shell
  // survival proof reads this cache synchronously from the restart guard, which must never exec. Never
  // throws, and a failed prime is REPORTED, never propagated -- the scope move below keeps today's path.
  const warnPgid = logger?.warn ? logger.warn.bind(logger) : console.warn;
  primeHostPgid(child.pid).then((r) => {
    if (!r.ok) warnPgid(`[host-scope] pgid prime failed host=${hostId} pid=${child.pid}: ${r.reason}`);
  }).catch((err) => {
    warnPgid(`[host-scope] pgid prime failed host=${hostId} pid=${child.pid}: ${err && err.message}`);
  });
  if (!scopeMoveEnabled()) return null;
  return moveToOwnScope(child.pid, { label }).then((result) => {
    if (!result.moved) {
      (logger?.warn ? logger.warn.bind(logger) : console.warn)(`[host-scope] move failed host=${hostId} pid=${child.pid} reason=${result.reason}`);
    }
    try { onSettled(result); } catch (err) {
      // REPORT: a bookkeeping failure must not strand the gated frames.
      (logger?.warn ? logger.warn.bind(logger) : console.warn)(`[host-scope] bookkeeping failed host=${hostId}: ${err && err.message}`);
    }
    return result;
  });
}

module.exports = {
  _openHostLogFd,
  _writeFrame,
  DEFAULT_START_TIMEOUT_MS,
  DEFAULT_KILL_TIMEOUT_MS,
  POOL_EMPTY_EXIT_CODE,
  HOST_LINGER_EXPIRED_EXIT_CODE,
  EMPTY_TRIM_MIRRORS_RESULT,
  POOL_RPC_LATE_TOMBSTONE_CAP,
  _durationMs,
  _sleep,
  TERMINATE_ACK_TIMEOUT_MS,
  _stampMainArrival,
  ADOPT_DIAL_TIMEOUT_MS,
  _startScopeMove,
};
