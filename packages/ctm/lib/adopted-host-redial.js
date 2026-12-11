'use strict';

// Thread C: recovery for an adopted host's write connection.
//
// Failure mode: a session survives a CTM restart, its adoption logged
// `outcome=adopted reattachMs=0`, but every later keyframe request gets
// afterward got `route: 'hosted-missing'` / `reason: 'host-missing'` forever --
// an infinite activation-deadline retry loop ("Terminal activation stalled")
// while the client's own liveness signal kept reporting `ptyAlive: true`.
// Root cause: session-host-manager.js's adoptHost() gives an adopted adapter
// (pooled OR dedicated) a per-instance `_post` override that writes to ONE
// dial socket with no
// fallback at all: once that socket died, every future write failed forever
// even though the host's own PTY was untouched. This module redials instead.
//
// Extracted into its own file (rather than living inline in
// session-host-manager.js) because that file sits at its file-size-lint
// ceiling -- this is a size-driven split, not a design one; every function
// here takes the owning SessionHostManager instance (`manager`) as its first
// argument and reads/writes exactly the fields session-host-manager.js itself
// would have (`manager.hosts`, `manager._adoptedHostRedials`,
// `manager._adoptedHostRedialAttempts`, `manager._terminatingAdoptedRedials`,
// `manager._serverBootId`, `manager._routeAdoptedFrame`, `manager._unregister`,
// `manager._removeHostRecordAsync`, `manager.logger`, `manager.hostRecordForId`,
// `manager.hostCompatibility`, `manager.emit`).

// The exit event carries `hostPidAliveAtDeclare` -- the manager's own
// observation of whether the host process was still alive when the host was
// declared dead. Borrowed from lib/host-registry.js so there is exactly one
// liveness probe in the codebase, never a re-implementation.
const { isProcessAlive } = require('./host-registry');

function _sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
}

// Review correction #2: an earlier draft had no terminal state on repeated
// exhaustion -- every failed write started another unbounded dial forever,
// even against a permanently dead host. Fixed backoff ladder instead: attempts
// 1..5 at 0/1/2/4/8s (index 0 is attempt 1). Plain consts, not env flags --
// this is a bounded recovery ladder, not a tunable.
const ADOPT_REDIAL_MAX_ATTEMPTS = 5;
const ADOPT_REDIAL_BACKOFF_MS = [0, 1000, 2000, 4000, 8000];

// Review fix (b): a host that completes the handshake and then drops
// immediately (flapping) must not reset the attempt counter to 0 on connect --
// that produces close -> redial(0ms) -> close -> redial(0ms) forever at
// attempt 1, never reaching the terminal exhaustion path below. A fresh
// connection must survive this long before its predecessor's failed-attempt
// history is forgotten; a close before that counts as a failed attempt and
// advances the ladder exactly like a dial failure does.
const ADOPT_REDIAL_STABLE_MS = 5000;

// Review fix (b) + reused by the dial-failure `.catch()` below: the
// SAME terminal path a dead host's own close would otherwise have taken.
//
// "declaring the
// host dead" used to synthesize the exits immediately and never stop the host
// process. If the host was only UNREACHABLE (CTM overloaded, dial ladder
// exhausted) it is still running an agent on the same transcript while the
// session is respawned with --resume -- two writers, one transcript. Repo
// policy is "evacuate first, revive second, never keep" (see the header of
// lib/host-health-revive.js), so the host is stopped through an INJECTED
// collaborator (`manager.retireDeadHost`, wired by server.js) BEFORE any exit
// is emitted, and the evidence travels on the exit event itself. Still
// synchronous from the caller's point of view: returns true the moment the
// adapters are unregistered, with the exits emitted once the retire settles.
function _declareHostDead(manager, hostId, attemptNumber) {
  if (manager.isRecoveryProtectedHost?.(hostId)) return false;
  manager._adoptedHostRedialAttempts.delete(hostId);
  // Resolve the record BEFORE unregistering anything -- hostRecordForId()
  // iterates manager.hosts, so once the loop below has unregistered the last
  // adapter there is no record left to hand the retire collaborator.
  const record = manager.hostRecordForId?.(hostId) || null;
  const hostPidAliveAtDeclare = !!(record && isProcessAlive(record.pid));
  manager.logger.warn?.(`[session-host-registry] adopted-host redial exhausted hostId=${hostId} after ${attemptNumber} attempts -- declaring host dead pidAlive=${hostPidAliveAtDeclare}`);
  const victims = [];
  for (const [sessionId, adapter] of manager.hosts) {
    if (adapter._hostId !== hostId || !adapter._adopted || adapter.closed) continue;
    adapter.closed = true;
    manager._unregister(sessionId, adapter);
    victims.push(adapter);
  }
  Promise.resolve(manager.retireDeadHost ? manager.retireDeadHost(record) : false)
    .catch((err) => { // REPORT: a failed retire is logged and the exits still fire (hostRetired:false)
      manager.logger.warn?.(`[session-host-registry] retire dead host ${hostId} failed: ${err?.message || err}`);
      return false;
    })
    .then((retired) => {
      for (const adapter of victims) {
        adapter._emitExitOnce({ exitCode: 1, signal: null, hostClosed: true, reason: 'adopted-redial-exhausted', hostRetired: retired === true, hostPidAliveAtDeclare });
      }
      manager._removeHostRecordAsync(hostId);
      // A dead host leaves no retry behind --
      // without its compat entry handoffStale() returns null and never re-arms a
      // stale retry for a process that is already gone.
      manager.hostCompatibility?.delete(hostId);
      // Announce the death so the primary's readiness
      // ledger forgets this hostId -- the ONE terminal path for an adopted host.
      manager.emit?.('host-exit', { hostId, kind: 'adopted' });
    });
  return true;
}

// Single-flight re-dial for an adopted host's write connection -- called from
// session-host-manager.js's `_post` override on write failure and from both
// the initial adopt connection's and every redialed connection's own `close`
// handler, so a connection death (however it is observed) is ONLY ever fatal
// once the attempt ladder below is exhausted -- one terminal path, not several
// near-duplicates racing each other (an eager immediate-kill-on-close used to
// race this exact redial and usually win, tearing down a session the redial
// could have recovered).
//
// `dialFn`/`dialTimeoutMs` are threaded in from session-host-manager.js
// (`_dialControlSocketWithRetry` / `ADOPT_DIAL_TIMEOUT_MS`) rather than
// required here, so this module carries no dependency on that file's private
// dial implementation.
//
// Self-chaining: a failed (non-exhausted) attempt schedules attempt N+1
// itself from `.finally()`, once the map entry it guards on is clear --
// nothing external has to call back in to advance the ladder, since a truly
// dead host produces no further writes to trigger one. A successful redial
// resets the attempt counter. On exhaustion, every still-open adapter for
// this hostId is torn down the SAME way the manager's own dead-host path
// already does it (`_unregister` + `_removeHostRecordAsync` +
// `_emitExitOnce`), never a parallel kill path.
function redialAdoptedHost(manager, hostId, socketPath, dialFn, dialTimeoutMs) {
  if (manager._terminatingAdoptedRedials || manager._adoptedHostRedials.has(hostId)) return;
  // A host whose PROCESS is
  // already gone can never be redialed -- walking the ladder only burns ADOPT_REDIAL_BACKOFF_MS plus
  // 5 x ADOPT_DIAL_TIMEOUT_MS (~30s live) while every keystroke arriving in the meantime is refused by
  // the per-instance `_post` override and dropped in silence. lib/host-adopt-dial.js:28 already refuses
  // a pid-dead host at the BOOT dial (`if (!isProcessAlive(record.pid)) return { ok:false, reason:'pid-dead' }`);
  // this is that same single liveness probe (lib/host-registry.js's isProcessAlive) applied before each
  // ladder attempt, so the terminal path is reached at once instead of after the ladder. A record with
  // no positive pid (e.g. a pool host this boot never forked) says nothing -- the ladder runs unchanged,
  // because a missing pid must never be read as a dead host.
  const hostRecord = manager.hostRecordForId?.(hostId) || null;
  const hostPid = Number(hostRecord?.pid) || 0;
  if (hostPid > 0 && !isProcessAlive(hostPid)) {
    manager.logger?.warn?.(`[session-host-registry] adopted-host redial skips hostId=${hostId}: host pid ${hostPid} is not alive`);
    _declareHostDead(manager, hostId, (manager._adoptedHostRedialAttempts.get(hostId) || 0) + 1);
    return;
  }
  const attemptNumber = (manager._adoptedHostRedialAttempts.get(hostId) || 0) + 1;
  const backoffIndex = Math.min(attemptNumber - 1, ADOPT_REDIAL_BACKOFF_MS.length - 1);
  let scheduleNextAttempt = false;
  let originConnection = null;
  const attempt = _sleep(ADOPT_REDIAL_BACKOFF_MS[backoffIndex])
    .then(() => dialFn(socketPath, {
      serverBootId: manager._serverBootId,
      timeoutMs: dialTimeoutMs,
      onFrame: (msg) => manager._routeAdoptedFrame(hostId, msg, originConnection),
    }))
    .then((conn) => {
      originConnection = conn;
      // Review fix (a): a dial that resolves after terminateAll has
      // already run has nowhere to land -- destroy it rather than leaking a
      // live socket with no adapter and no owner.
      if (manager._terminatingAdoptedRedials) {
        try { conn.destroy(); } catch { /* expected: already gone */ } // HANDLE: nothing left to serve
        return;
      }
      let repointed = false;
      for (const adapter of manager.hosts.values()) {
        // Skip adapters this redial no longer applies to: a different hostId,
        // never adopted, or already torn down since this dial began.
        if (adapter._hostId !== hostId || !adapter._adopted || adapter.closed) continue;
        adapter._socketConn = conn;
        repointed = true;
      }
      // Fix (a), second case: every session this redial was for already exited
      // (e.g. the exhaustion path below beat this late dial to it) -- same
      // leak, same fix.
      if (!repointed) {
        try { conn.destroy(); } catch { /* expected: already gone */ } // HANDLE: nothing left to serve
        return;
      }
      // Fix (b): don't reset the attempt counter the instant the handshake
      // completes -- wait for the connection to prove it is actually stable.
      let stabilized = false;
      const stableTimer = setTimeout(() => {
        stabilized = true;
        manager._adoptedHostRedialAttempts.delete(hostId);
      }, ADOPT_REDIAL_STABLE_MS);
      stableTimer.unref?.();
      // This redialed connection can die again -- route its close through the
      // SAME single-flight recovery rather than killing immediately, so a
      // flaky link gets the full attempt ladder, not just one retry.
      conn.on('close', () => {
        clearTimeout(stableTimer);
        let stillLive = false;
        for (const adapter of manager.hosts.values()) {
          if (adapter._hostId === hostId && adapter._socketConn === conn && !adapter.closed) { stillLive = true; break; }
        }
        if (!stillLive) return;
        if (stabilized) {
          redialAdoptedHost(manager, hostId, socketPath, dialFn, dialTimeoutMs);
          return;
        }
        // Fix (b): closed before surviving the stability window -- this
        // counts as a failed attempt, same ladder/exhaustion as a dial
        // failure below, so a flapping host still reaches the terminal path.
        if (attemptNumber < ADOPT_REDIAL_MAX_ATTEMPTS) {
          manager._adoptedHostRedialAttempts.set(hostId, attemptNumber);
          redialAdoptedHost(manager, hostId, socketPath, dialFn, dialTimeoutMs);
          return;
        }
        _declareHostDead(manager, hostId, attemptNumber);
      });
    })
    .catch((err) => {
      manager.logger.warn?.(`[session-host-registry] adopted-host redial failed hostId=${hostId} attempt=${attemptNumber}/${ADOPT_REDIAL_MAX_ATTEMPTS}: ${err?.message || err}`);
      if (attemptNumber < ADOPT_REDIAL_MAX_ATTEMPTS) {
        manager._adoptedHostRedialAttempts.set(hostId, attemptNumber);
        scheduleNextAttempt = true; // HANDLE:.finally() below advances the ladder
        return;
      }
      _declareHostDead(manager, hostId, attemptNumber);
    })
    .finally(() => {
      manager._adoptedHostRedials.delete(hostId);
      if (scheduleNextAttempt && !manager._terminatingAdoptedRedials) redialAdoptedHost(manager, hostId, socketPath, dialFn, dialTimeoutMs);
    });
  manager._adoptedHostRedials.set(hostId, attempt);
}

module.exports = { redialAdoptedHost, declareHostDead: _declareHostDead, ADOPT_REDIAL_MAX_ATTEMPTS, ADOPT_REDIAL_BACKOFF_MS, ADOPT_REDIAL_STABLE_MS };
