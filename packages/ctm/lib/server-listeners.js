'use strict';

const { isLoopbackHost } = require('./transport-security');
const { createRetryPolicy, invariant } = require('./kernel');
const { attachIngressListener, ingressListenerPaths } = require('./plugin-ingress');
const { armedInstanceLock, exitOnInstanceLocked, INSTANCE_LOCK_EXIT } = require('./instance-lock');
// the foreign-port-holder report (lsof + boot row) lives in its own small module; the coordinator
// takes it as the default `reportHolder` below.
const { reportForeignPortHolder } = require('./foreign-port-holder');

function buildCtmListenerConfigs({ host, port, tlsEnabled, pluginIngress = false, dataDir, outboundOnly = false }) {
  const primaryHost = ((h) => (outboundOnly === true && !isLoopbackHost(h) ? '127.0.0.1' : h))(String(host || '127.0.0.1').trim() || '127.0.0.1'); // An outbound-only machine binds loopback only; the boot hands the fact in so this stays pure, and it also stops the loopback-http companion below duplicating the loopback bind
  const primaryPort = Number.isFinite(Number(port)) ? Number(port) : 3456;
  // An outbound-only machine holds NO non-loopback listener, so TLS has nothing to
  // protect: it belonged to the tailnet address, and the loopback clients (MCP tools, hooks, lanes) speak plain
  // HTTP to :port, as the `loopback-http` listener served them before the switch. server/init/06.js hands this
  // builder the host AFTER the bind policy rewrote it to loopback, and a box with no CTM_HOST is loopback from
  // the start, so the rule keys on the switch itself, not on a host that was rewritten here.
  const primarySecure = !!tlsEnabled && outboundOnly !== true;
  const listeners = [{
    id: 'primary',
    host: primaryHost,
    port: primaryPort,
    scheme: primarySecure ? 'https' : 'http',
    secure: primarySecure,
  }];

  // Core binds EVERY registered plugin ingress listener. A plugin never
  // supplies an entry itself: lib/plugin-ingress.js owns preparation (0700 own dir, stale own
  // socket only, inside dataDir) and skips a listener whose socketPath() is '' or outside dataDir
  // so nothing registered means no ingress listener at all.
  if (pluginIngress) {
    for (const entry of ingressListenerPaths(dataDir === undefined ? {} : { dataDir })) {
      listeners.push({
        id: `ingress:${entry.pluginId}:${entry.listenerId}`,
        path: entry.path,
        scheme: 'http',
        secure: false,
        ingress: { pluginId: entry.pluginId, listenerId: entry.listenerId },
      });
    }
  }

  if (!isLoopbackHost(primaryHost)) {
    listeners.push({
      id: 'loopback-http',
      host: '127.0.0.1',
      port: primaryPort,
      scheme: 'http',
      secure: false,
    });
  }

  return listeners;
}

function hostForUrl(host) {
  const value = String(host || '').trim();
  return value.includes(':') && !value.startsWith('[') ? `[${value}]` : value;
}

function listenerUrl(listener, hostOverride = '') {
  const host = hostForUrl(hostOverride || listener.host);
  return `${listener.scheme}://${host}:${listener.port}/`;
}

// Errors that mean "the bind address is not currently assigned to any local
// interface" — typically because Tailscale logged out, a NIC was unplugged, or
// an IPv6-only address vanished. These are not permanent: a slow background
// retry recovers automatically when the interface reappears.
const INTERFACE_MISSING_CODES = new Set(['EADDRNOTAVAIL', 'EINVAL']);

const DEFAULT_FAST_RETRY_BASE_MS = 1000;
const DEFAULT_MAX_FAST_ATTEMPTS = 5;
const DEFAULT_SLOW_RETRY_MS = 30_000;

function classifyListenerError(err) {
  const code = err && err.code ? String(err.code) : null;
  const message = (err && err.message) ? String(err.message) : String(err || '');
  if (code === 'EADDRINUSE') return { kind: 'transient-port', code, message };
  if (code && INTERFACE_MISSING_CODES.has(code)) return { kind: 'interface-missing', code, message };
  return { kind: 'permanent', code, message };
}

// Coordinates `listen()` retries across a set of listener entries.
//
// Soft-degrade policy: if the primary bind fails because its interface is
// missing (e.g. Tailscale IP not currently assigned), the loopback fallback
// listener — already in the same listeners array via buildCtmListenerConfigs —
// keeps serving. The missing-interface listener is retried in the background
// at slowRetryMs cadence so remote access is restored automatically when the
// interface returns, without a CTM restart.
//
// Fatal exit (via onFatal) is only triggered when every listener has failed
// AND no retry is pending — i.e. nothing will ever serve.
//
// Dependency injection (timers, logger, onFatal) makes the coordinator
// testable without binding real ports or calling process.exit.
function createListenerRetryCoordinator({
  listeners,
  logger = console,
  onFatal = (msg) => { try { console.error(msg); } catch {} process.exit(1); },
  // the process exit for a lost instance lock (75 = EX_TEMPFAIL). Injected so a unit test can
  // observe the code without ending its runner; the real boot gets process.exit.
  exit = (code) => process.exit(code),
  // The armed instance-lock promise (lib/instance-lock.js), or null when nothing armed it (tests, or
  // CTM_INSTANCE_LOCK=0). Injected so unit tests can drive both paths without a real socket.
  getInstanceLock = armedInstanceLock,
  // the foreign-holder report (lsof + boot row). Injected so a unit test observes the call
  // without spawning lsof or writing a real ledger row.
  reportHolder = reportForeignPortHolder,
  setTimeoutFn = (fn, delay) => {
    const t = setTimeout(fn, delay);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  },
  clearTimeoutFn = clearTimeout,
  fastRetryBaseMs = DEFAULT_FAST_RETRY_BASE_MS,
  maxFastAttempts = DEFAULT_MAX_FAST_ATTEMPTS,
  slowRetryMs = DEFAULT_SLOW_RETRY_MS,
} = {}) {
  if (!Array.isArray(listeners) || listeners.length === 0) {
    throw new Error('createListenerRetryCoordinator requires a non-empty listeners array');
  }

  // The fast-retry delay (`fastRetryBaseMs * attempt`, i.e. LINEAR, not
  // exponential — the port a previous CTM process just released is expected back within a few
  // seconds, so backing off further would only slow the common case) now comes from
  // lib/kernel/retry-policy via a delayFn override instead of an inline multiply, so this call
  // site and lib/restore-backoff.js share one tested delay-curve implementation. The VALUES are
  // unchanged: delayFn reproduces the exact prior formula.
  const _fastRetryPolicy = createRetryPolicy({
    baseMs: fastRetryBaseMs,
    maxMs: fastRetryBaseMs * Math.max(1, maxFastAttempts),
    maxAttempts: maxFastAttempts,
    delayFn: (attempt) => fastRetryBaseMs * attempt,
  });

  // Every ingress listener is marked, sealed and unlinked at
  // bind/close by its {pluginId, listenerId} mark.
  for (const listener of listeners) {
    if (!listener.server) continue;
    if (listener.ingress && typeof listener.ingress === 'object') {
      attachIngressListener(listener, {
        pluginId: listener.ingress.pluginId,
        listenerId: listener.ingress.listenerId,
        logger,
      });
    }
  }
  const entries = listeners.map((listener) => ({
    listener,
    state: 'idle',
    slowRetryTimer: null,
    everListening: false,
    everFailed: false,
    // True once we've logged the current "interface missing" outage. Gates the
    // slow-retry warning to ONE line per outage episode instead of every
    // slowRetryMs tick (otherwise a logged-out Tailscale floods the log forever).
    interfaceMissingLogged: false,
  }));
  let fastRetryAttempts = 0;
  let fastRetryTimer = null;
  let started = false;
  let stopped = false;
  let startPromise;
  // true once the instance lock is held by THIS process. A primary-port EADDRINUSE then proves a
  // FOREIGN holder, so it is fatal-now (exit 75) instead of a retry.
  let lockHeld = false;

  const fmtAddr = (l) => (l.path || `${l.host}:${l.port}`);
  // An ingress listener serves only its plugin's traffic, so a bound ingress socket is
  // never proof CTM is reachable.
  const servesClients = (e) => !e.listener.ingress;
  const anyClientListening = () => entries.some((e) => e.state === 'listening' && servesClients(e));
  const anyRetryPending = () => {
    if (fastRetryTimer) return true;
    for (const e of entries) {
      if (e.state === 'pending') return true;
      if (e.slowRetryTimer) return true;
    }
    return false;
  };

  function clearSlowRetry(entry) {
    if (entry.slowRetryTimer) {
      clearTimeoutFn(entry.slowRetryTimer);
      entry.slowRetryTimer = null;
    }
  }

  function startListen(entry) {
    if (stopped) return;
    entry.state = 'pending';
    try {
      if (entry.listener.path) entry.listener.server.listen(entry.listener.path); else entry.listener.server.listen(entry.listener.port, entry.listener.host);
    } catch (err) {
      // Some listen() failures throw synchronously instead of emitting 'error'.
      // Route through the same handler so policy stays consistent.
      handleError(entry, err);
    }
  }

  function scheduleFastRetry() {
    if (stopped || fastRetryTimer) return null;
    fastRetryAttempts += 1;
    const delay = _fastRetryPolicy.delayForAttempt(fastRetryAttempts);
    // handleError() already refuses to schedule another fast retry once
    // fastRetryAttempts >= maxFastAttempts (routes to maybeFatal instead) — this invariant
    // expresses that guard from the delay-computation side too, so a future refactor that
    // reorders those checks can't silently arm a retry beyond the documented ceiling.
    invariant(fastRetryAttempts <= maxFastAttempts, 'server-listeners: fast retry scheduled beyond maxFastAttempts', { fastRetryAttempts, maxFastAttempts });
    fastRetryTimer = setTimeoutFn(() => {
      fastRetryTimer = null;
      if (stopped) return;
      for (const e of entries) {
        if (e.state === 'pending' || e.state === 'listening') continue;
        if (e.slowRetryTimer) continue;
        startListen(e);
      }
    }, delay);
    return delay;
  }

  function scheduleSlowRetry(entry) {
    if (stopped || entry.slowRetryTimer) return;
    entry.slowRetryTimer = setTimeoutFn(() => {
      entry.slowRetryTimer = null;
      if (stopped || entry.state === 'listening') return;
      startListen(entry);
    }, slowRetryMs);
  }

  function maybeFatal(entry, message) {
    if (stopped) return;
    if (anyClientListening() || anyRetryPending()) {
      logger.error(
        `[startup] ${entry.listener.id} listener ${fmtAddr(entry.listener)} failed: ${message} — ` +
        (anyClientListening() ? 'continuing on other listener(s).' : 'waiting on other listener(s).')
      );
      return;
    }
    onFatal(`[FATAL] ${entry.listener.id} listener ${fmtAddr(entry.listener)}: ${message}`);
  }

  function handleListening(entry) {
    const isRecovery = entry.everFailed;
    entry.state = 'listening';
    clearSlowRetry(entry);
    if (isRecovery) {
      logger.log(
        `[startup] ${entry.listener.id} listener re-bound at ${fmtAddr(entry.listener)} ` +
        '(recovered after earlier bind failure).'
      );
    }
    entry.everListening = true;
    entry.everFailed = false;
    // A successful (re)bind ends any outage — re-arm the one-shot warning so a
    // future down→up→down cycle logs again.
    entry.interfaceMissingLogged = false;
  }

  function handleError(entry, err) {
    if (stopped) return;
    entry.state = 'failed';
    entry.everFailed = true;
    const decision = classifyListenerError(err);

    if (decision.kind === 'transient-port') {
      // the lock is held, so no same-dataDir CTM can be holding this port — a primary-port
      // EADDRINUSE is a foreign process. Name it, write the boot row, and exit 75 (never retry: the
      // process must die before the LAN listener is started). reportHolder() may be async (the real
      // one runs `lsof`); the exit waits for its diagnostic/ledger write, and a throw can never skip
      // the exit — both settle branches exit.
      if (lockHeld && entry.listener.id === 'primary') {
        const report = reportHolder({ port: entry.listener.port, logger });
        if (report && typeof report.then === 'function') {
          report.then(() => exit(INSTANCE_LOCK_EXIT), () => exit(INSTANCE_LOCK_EXIT));
        } else {
          exit(INSTANCE_LOCK_EXIT);
        }
        return;
      }
      if (fastRetryTimer) {
        logger.error(
          `[startup] ${entry.listener.id} ${fmtAddr(entry.listener)} EADDRINUSE; ` +
          'covered by pending retry.'
        );
        return;
      }
      if (fastRetryAttempts >= maxFastAttempts) {
        maybeFatal(entry, `EADDRINUSE after ${maxFastAttempts} attempts`);
        return;
      }
      const delay = scheduleFastRetry();
      logger.error(
        `[startup] ${entry.listener.id} ${fmtAddr(entry.listener)} EADDRINUSE ` +
        `(attempt ${fastRetryAttempts}/${maxFastAttempts}), retrying in ${delay}ms...`
      );
      return;
    }

    if (decision.kind === 'interface-missing') {
      scheduleSlowRetry(entry);
      // Log ONCE per outage episode, not on every slowRetryMs tick. The slow
      // retry keeps running silently; handleListening() re-arms this flag when
      // the interface returns, so a new outage logs again.
      if (!entry.interfaceMissingLogged) {
        entry.interfaceMissingLogged = true;
        const tail = anyClientListening()
          ? 'Other listener(s) still serving in the meantime.'
          : 'No other listener bound yet; CTM will become reachable when the interface returns or another listener binds.';
        logger.warn(
          `[startup] ${entry.listener.id} listener ${fmtAddr(entry.listener)} ${decision.code}: ` +
          `bind interface not available — retrying every ${Math.round(slowRetryMs / 1000)}s (further attempts logged once on recovery). ${tail}`
        );
      }
      // Safety invariant only: never exits while this entry's slow retry is
      // pending (anyRetryPending() is true). Checked inline so repeat failures
      // don't re-log the "continuing on other listener(s)" line.
      if (!anyClientListening() && !anyRetryPending()) {
        onFatal(`[FATAL] ${entry.listener.id} listener ${fmtAddr(entry.listener)}: ${decision.code}: ${decision.message}`);
      }
      return;
    }

    maybeFatal(entry, decision.message);
  }

  function bindAll() {
    for (const entry of entries) startListen(entry);
  }

  function start() {
    if (started) return startPromise;
    started = true;
    for (const entry of entries) {
      entry.listener.server.on('listening', () => handleListening(entry));
      entry.listener.server.on('error', (err) => handleError(entry, err));
    }
    // No TCP port is bound until the instance lock is HELD. When nothing armed a lock (a unit
    // test, or CTM_INSTANCE_LOCK=0) this is the earlier synchronous bind, unchanged.
    const lock = typeof getInstanceLock === 'function' ? getInstanceLock() : null;
    if (!lock || typeof lock.then !== 'function') {
      lockHeld = false;
      bindAll();
      return undefined;
    }
    startPromise = lock.then((result) => {
      if (stopped) return;
      if (result && result.ok === false && result.code === 'instance_locked') {
        exitOnInstanceLocked(result, { log: logger, exit });
        return;
      }
      lockHeld = true;
      bindAll();
    }, (error) => {
      // REPORT: an unexpected lock failure must not be a reason to skip boot — bind as before (the lock
      // is a guard, never a brake on an otherwise-healthy start).
      try { logger.error(`[instance-lock] acquire failed: ${(error && error.message) || 'unknown error'}`); } catch { /* expected: logging never throws on the boot path */ }
      bindAll();
    });
    return startPromise;
  }

  function stop() {
    stopped = true;
    if (fastRetryTimer) { clearTimeoutFn(fastRetryTimer); fastRetryTimer = null; }
    for (const entry of entries) clearSlowRetry(entry);
  }

  function snapshot() {
    return entries.map((e) => ({
      id: e.listener.id,
      state: e.state,
      slowRetryScheduled: !!e.slowRetryTimer,
      everListening: e.everListening,
    }));
  }

  return { start, stop, snapshot };
}

// -----------------------------------
// The primary booted, `runBootRepairs` timed out, and the unguarded promise
// chain in server.js (`_prepareDbOwnerAndArm().then(...).catch(() => {
// process.exitCode = 1 })`) skipped `_listenerCoordinator.start()` entirely —
// with no retry. `process.exitCode` is inert until the event loop drains,
// and a live worker thread kept it alive forever: the process served
// nothing, and never exited, for 13+ minutes until killed by hand. The
// helpers below are the pure, unit-tested decision cores for the fix; the
// real timers/process.exit/worker-request wiring lives in server.js next to
// the state (db-owner client, `_isShuttingDown`, WAL checkpoint helpers)
// they need to touch.

// Runs an ordered list of boot steps `{ name, run }`. A step's rejection
// must never silently skip every step after it — specifically listener
// activation.
//
// - degradedListen=true (default-on kill switch CTM_BOOT_DEGRADED_LISTEN):
//   a step's failure is recorded and reported via onStepFailure, then the
//   NEXT step still runs — so a failed repairs pass, media-store prep, or
//   analysis-cache migration can never prevent listener activation from
//   being attempted.
// - degradedListen=false: replicates the old fail-closed behavior — the
//   first failure aborts the whole sequence (subsequent steps, including
//   listener activation, never run) and the error propagates to the caller.
async function runGuardedBootSequence(steps, {
  degradedListen = true,
  onStepStart = () => {},
  onStepFailure = () => {},
} = {}) {
  const failures = [];
  const completed = [];
  for (const step of steps) {
    onStepStart(step.name);
    try {
      await step.run();
      completed.push(step.name);
    } catch (error) {
      failures.push({ name: step.name, error });
      onStepFailure(step.name, error);
      if (!degradedListen) {
        const wrapped = new Error(`boot step "${step.name}" failed (fail-closed boot): ${error.message}`);
        wrapped.code = 'CTM_BOOT_STEP_FAILED';
        wrapped.cause = error;
        throw wrapped;
      }
    }
  }
  return { degraded: failures.length > 0, failures, completed };
}

// process.exitCode is sticky — it only takes effect once the event
// loop drains, which never happens while a listener is bound. Once the
// listener-start step has actually completed, any earlier (now-handled, now
// logged/reported) step failure must not leave a stale non-zero exit code
// hanging over an otherwise-serving process.
function clearStaleExitCodeIfServing(completedStepNames, listenerStepName, { get, set }) {
  if (!Array.isArray(completedStepNames) || !completedStepNames.includes(listenerStepName)) return false;
  if (!get()) return false;
  set(0);
  return true;
}

const BOOT_REPAIRS_RETRY_DELAYS_MS = [5_000, 15_000, 60_000];

// Pure backoff-schedule decision for the bounded background retry of a
// failed `runBootRepairs` pass: given how many attempts have already
// run, what's the next delay — or null once retries are exhausted. Kept
// separate from the actual setTimeout wiring so the schedule itself is
// unit-testable without real timers.
function nextBootRepairsRetryDelayMs(attempt, delays = BOOT_REPAIRS_RETRY_DELAYS_MS) {
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > delays.length) return null;
  return delays[attempt - 1];
}

const DEFAULT_BOOT_LISTENER_DEADLINE_MS = 120_000;
const MIN_BOOT_LISTENER_DEADLINE_MS = 30_000;

function resolveBootListenerDeadlineMs(rawValue) {
  const parsed = Number(rawValue);
  const value = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BOOT_LISTENER_DEADLINE_MS;
  return Math.max(MIN_BOOT_LISTENER_DEADLINE_MS, value);
}

// Generic safety net for ANY future boot wedge (not just the
// repairs-timeout class it was born from). If no listener has bound
// within deadlineMs of arming, force-exit via `exit(1)` — a REAL
// process.exit, never process.exitCode — so launchd's KeepAlive
// (ThrottleInterval=5s) can respawn a clean process. process.exitCode alone
// is inert while anything (a worker thread, a timer) keeps the event loop
// alive; that inertness is exactly what turned the boot-repairs timeout
// into a 13-minute listener-less zombie instead of a 5-second respawn.
function createBootListenerWatchdog({
  deadlineMs = DEFAULT_BOOT_LISTENER_DEADLINE_MS,
  logger = console,
  exit = (code) => process.exit(code),
  setTimeoutFn = (fn, delay) => {
    const t = setTimeout(fn, delay);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  },
  clearTimeoutFn = clearTimeout,
  isShuttingDown = () => false,
  getStage = () => 'unknown',
} = {}) {
  const resolvedDeadlineMs = resolveBootListenerDeadlineMs(deadlineMs);
  let bound = false;
  let fired = false;
  let timer = setTimeoutFn(() => {
    timer = null;
    if (bound || fired) return;
    if (isShuttingDown()) return;
    fired = true;
    try {
      logger.error(
        `[boot-watchdog] FATAL: no listener bound within ${resolvedDeadlineMs}ms of boot ` +
        `(last boot stage reached: "${getStage()}"). Forcing exit so launchd can respawn CTM.`
      );
    } catch { /* expected: watchdog must still exit even if logging throws */ }
    exit(1);
  }, resolvedDeadlineMs);

  return {
    deadlineMs: resolvedDeadlineMs,
    markListening() {
      bound = true;
      if (timer) { clearTimeoutFn(timer); timer = null; }
    },
    cancel() {
      if (timer) { clearTimeoutFn(timer); timer = null; }
    },
    get fired() { return fired; },
  };
}

async function _runFallbackCheckpointSafely(runFallback, label, reason, logger) {
  if (typeof runFallback !== 'function') return;
  try {
    await runFallback();
    logger.log?.(`[${label}] fallback checkpoint completed (reason=${reason}).`);
  } catch (error) {
    logger.error(`[${label}] fallback checkpoint failed (reason=${reason}):`, error.message);
  }
}

// Runs `runPrimary()` (expected to request a TRUNCATE checkpoint) bounded
// by `timeoutMs`. If it doesn't settle in time, or it rejects, falls back to
// `runFallback()` (expected to be a best-effort/non-throwing PASSIVE
// checkpoint) so a clean shutdown/restart with a tight exit budget always
// makes forward progress instead of hanging on a slow/denied checkpoint.
// Timers are injectable and unref'd so a hung primary check never itself
// holds the process open. Returns which path actually completed so callers
// can log/assert on it.
async function runBoundedCheckpointWithFallback({
  label = 'checkpoint',
  timeoutMs = 2000,
  runPrimary,
  runFallback,
  logger = console,
  setTimeoutFn = (fn, delay) => {
    const t = setTimeout(fn, delay);
    if (t && typeof t.unref === 'function') t.unref();
    return t;
  },
  clearTimeoutFn = clearTimeout,
} = {}) {
  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeoutFn(() => resolve({ timedOut: true }), timeoutMs);
  });
  let outcome;
  try {
    outcome = await Promise.race([
      Promise.resolve().then(runPrimary).then(() => ({ timedOut: false })),
      timeoutPromise,
    ]);
  } catch (error) {
    if (timer) clearTimeoutFn(timer);
    logger.error(`[${label}] primary checkpoint failed (${error.message}); falling back.`);
    await _runFallbackCheckpointSafely(runFallback, label, 'error', logger);
    return { mode: 'fallback', reason: 'error' };
  }
  if (timer) clearTimeoutFn(timer);
  if (!outcome.timedOut) {
    logger.log?.(`[${label}] primary checkpoint completed.`);
    return { mode: 'primary', reason: 'ok' };
  }
  logger.warn(`[${label}] primary checkpoint exceeded ${timeoutMs}ms; falling back.`);
  await _runFallbackCheckpointSafely(runFallback, label, 'timeout', logger);
  return { mode: 'fallback', reason: 'timeout' };
}

module.exports = {
  buildCtmListenerConfigs,
  hostForUrl,
  listenerUrl,
  classifyListenerError,
  createListenerRetryCoordinator,
  // exported so its own unit test can prove the lsof/boot-row reporting without a real bind.
  reportForeignPortHolder,
  // Exposed for tests / callers that want to tune defaults via env:
  DEFAULT_FAST_RETRY_BASE_MS,
  DEFAULT_MAX_FAST_ATTEMPTS,
  DEFAULT_SLOW_RETRY_MS,
  // Additional exports:
  runGuardedBootSequence,
  clearStaleExitCodeIfServing,
  nextBootRepairsRetryDelayMs,
  BOOT_REPAIRS_RETRY_DELAYS_MS,
  createBootListenerWatchdog,
  resolveBootListenerDeadlineMs,
  DEFAULT_BOOT_LISTENER_DEADLINE_MS,
  MIN_BOOT_LISTENER_DEADLINE_MS,
  runBoundedCheckpointWithFallback,
};
