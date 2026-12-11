'use strict';

// Heavy read-pool ops run in the existing bulk-read CHILD process, not a worker thread. A V8 fatal
// OOM inside a worker thread aborts the WHOLE server and cannot be caught;
// only a process boundary contains it. This module owns the routing decision, the typed rejection a
// child death produces, and the once-per-op-per-minute REPORT for the fall-back path, so
// lib/read-pool-client.js -- which sits at EXACTLY its 1500-line cap -- only calls in.

const envFlags = require('./env-flags');

// Flag default ON in source, per project rule (`!== '0'`). Read through lib/env-flags.js so the
// raw-read flag lint stays satisfied (tools/flag-lint.js).
function isolationEnabled() {
  return envFlags.readPoolClientEnv.processIsolation() !== '0';
}

// True when this request must run behind the process boundary. `client._bulkService` is the field
// lib/read-pool-client.js installs (null when bulkProcessEnabled is false / CTM_BULK_READ_PROCESS=0).
// A quarantined bulk service (open circuit) could not terminate its prior process (lib/bulk-read-
// service-client.js terminate()) and is not usable, so the caller falls back to the thread route.
function shouldIsolate(spec, client) {
  if (!isolationEnabled()) return false;
  if (!spec || spec.isolation !== 'process') return false;
  const bulk = client && client._bulkService;
  if (!bulk) return false;
  return typeof bulk.isQuarantined !== 'function' || !bulk.isQuarantined();
}

// The typed rejection a bulk child death produces. `signal`/`exitCode` are carried so the pool can
// tell a fatal abort (SIGABRT / rc 134) from an ordinary exit and feed its memory-death counter.
function isolateAbortedError({ op, exitCode, signal } = {}) {
  return Object.assign(
    new Error(`read-pool isolated op aborted with the bulk child process: ${op}`),
    {
      code: 'CTM_READ_POOL_ISOLATE_ABORTED', op, exitCode: exitCode ?? null, signal: signal ?? null,
    },
  );
}

// One REPORT line per op per minute when an isolation:'process' op cannot use the process boundary.
// REPORT only: routing has already fallen back to the thread route by the caller. Module-level
// throttle (like the pool's own _lastCoalesceLogAt) so a caller that never reaches this module's
// other state still gets the line at most once a minute per op.
const UNAVAILABLE_LOG_INTERVAL_MS = 60_000;
const _unavailableLogAt = new Map();

function noteIsolationUnavailable(op, client) {
  const now = Date.now();
  if (now - (_unavailableLogAt.get(op) || 0) < UNAVAILABLE_LOG_INTERVAL_MS) return;
  _unavailableLogAt.set(op, now);
  const line = `[read-pool] process isolation unavailable for op=${op}; using the thread route`;
  try {
    // The pool always installs a logger (options.logger || console); a client built without one
    // simply gets no line -- REPORT is best-effort and must never fail the fallback it describes.
    const logger = client?.logger;
    if (typeof logger?.warn === 'function') logger.warn(line);
    else if (typeof logger?.info === 'function') logger.info(line);
  } catch { /* expected: a broken logger must not fail routing */ }
}

// A co-tenant cut off because ANOTHER request's timeout recycled the shared
// bulk child did nothing wrong, so it is retried exactly once (a read is idempotent) instead of
// surfacing the failure to its caller. Never retried: an isolate abort (a real crash -- retrying only
// re-forks into the same fault) or the op's OWN timeout (a wedged read must not be re-dispatched).
const PEER_RECYCLE_MAX_ATTEMPTS = 2;

// Dispatch one op through the bulk child. Shared by the isolated route and the existing batch route
// so the client keeps a single, small call site. `options.release`, when present, is the batch
// route's class-slot release (the isolated route holds no class slot); it releases once, however many
// attempts the retry needed. Only an isolation:'process' op passes maxOutputBytes/isolation to the
// service and only it feeds the memory-death counter.
async function requestIsolated(client, op, payload, declaration, options = {}) {
  const isolated = declaration?.isolation === 'process';
  // The caller's own budget bounds the WHOLE call, retry included. `deadline` is 0 when the caller
  // gave no timeout (the bulk client then applies its own default per attempt).
  const totalTimeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 0;
  const deadline = totalTimeoutMs > 0 ? Date.now() + totalTimeoutMs : 0;
  try {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await client._bulkService.request(op, payload, {
          // A retry gets only what is LEFT of the caller's budget: a peer recycle must not extend a
          // caller's deadline into a second full timeout.
          timeoutMs: attempt === 1 || deadline === 0
            ? options.timeoutMs
            : Math.max(1, deadline - Date.now()),
          inputBytes: options.inputBytes,
          coalesceKey: options.coalesceKey,
          signal: options.signal,
          ...(isolated ? { maxOutputBytes: declaration.maxOutputBytes, isolation: 'process' } : {}),
        });
      } catch (error) {
        // The bulk child died with this op in flight. A fatal abort (SIGABRT, or rc 134 through a
        // shell) feeds the pool's existing memory-limit death counter, so a signature that aborts the
        // child twice is quarantined exactly as a thread-worker OOM death would be.
        // A deliberate peer recycle is NOT a death and is deliberately NOT recorded here.
        if (isolated
          && error?.code === 'CTM_READ_POOL_ISOLATE_ABORTED'
          && (error.signal === 'SIGABRT' || error.exitCode === 134)) {
          client._recordMemoryLimitDeath([{ op, signature: options.signature }]);
        }
        if (error?.code !== 'CTM_BULK_PEER_RECYCLED' || attempt >= PEER_RECYCLE_MAX_ATTEMPTS) throw error;
        // Respect the caller's remaining budget and abort signal: an already-aborted caller is
        // rejected by the retry's own request() guard, and a budget already spent earns no dispatch.
        if (options.signal?.aborted) throw error;
        if (deadline > 0 && deadline - Date.now() <= 0) throw error;
      }
    }
  } finally {
    options.release?.();
  }
}

module.exports = {
  isolationEnabled,
  shouldIsolate,
  isolateAbortedError,
  noteIsolationUnavailable,
  requestIsolated,
  UNAVAILABLE_LOG_INTERVAL_MS,
  PEER_RECYCLE_MAX_ATTEMPTS,
};
