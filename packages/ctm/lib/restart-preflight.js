'use strict';

// Restart/resume: before a restart the primary already KNOWS what will happen to each
// live session -- adopted by the next boot (compatible host), handed off to a successor host
// (upgrade-pending host), or revived with `--resume` (no live host / stale host / not hosted at all).
// This module only reads state it is given; it never touches a host.

function aliveFn(isProcessAlive) {
  return typeof isProcessAlive === 'function' ? isProcessAlive : require('./host-registry').isProcessAlive;
}

// `hostCodeDiffers(hostId, record)`: true when the live host's LOADED code differs from the files on
// disk now -- the next boot will adopt it as upgrade-pending and hand it off, so predict a handoff.
//
// `proxy`: what the next boot will do with the model proxy, already computed by
// `lib/oauth-proxy-supervisor.js:proxyPreflight()`. It is passed THROUGH, never recomputed here: this
// module reads session/host state, and the proxy is a different process with a different truth. A caller
// with no proxy answer gets the honest default -- 'none', with the three measurements null rather than
// guessed -- so the surface has one shape and the three session arrays below stay byte-for-byte what they
// have always been.
function computeRestartPreflight({ sessions, sessionHostManager, hostRecords, isProcessAlive, isRunning, isHosted, isExited, hostCodeDiffers, proxy = null } = {}) {
  const aliveOnce = aliveFn(isProcessAlive);
  // Many sessions sharing one host pid cost ONE liveness read, not one per session --
  // `alive(record.pid)` below is memoized per distinct pid for the whole invocation.
  const aliveByPid = new Map();
  const alive = (pid) => {
    if (!aliveByPid.has(pid)) aliveByPid.set(pid, aliveOnce(pid));
    return aliveByPid.get(pid);
  };
  const differsFn = typeof hostCodeDiffers === 'function' ? hostCodeDiffers : () => false;
  const differsByHost = new Map(); // one disk hash per host per preflight, not per session
  const codeDiffers = (hostId, record) => {
    if (!differsByHost.has(hostId)) differsByHost.set(hostId, !!differsFn(hostId, record));
    return differsByHost.get(hostId);
  };
  const recordById = new Map();
  for (const r of Array.isArray(hostRecords) ? hostRecords : []) {
    if (r && r.hostId) recordById.set(String(r.hostId), r);
  }
  const willAdopt = [];
  const willHandoff = [];
  const willRevive = [];
  for (const session of Array.from(sessions || [])) {
    if (!session) continue;
    const sessionId = String(session.id || session.sessionId || '');
    if (!sessionId) continue;
    // An exited session has no live work to lose, whether or not a host record survives.
    if (typeof isExited === 'function' && isExited(session)) continue;
    const hostId = sessionHostManager && typeof sessionHostManager.hostIdForSession === 'function'
      ? sessionHostManager.hostIdForSession(sessionId)
      : null;
    const hosted = !!hostId || (typeof isHosted === 'function' && !!isHosted(session));
    if (!hosted) {
      // Only a running legacy in-process session is lost by a restart; idle/parked ones have no live process.
      const running = typeof isRunning === 'function' ? !!isRunning(session) : false;
      if (running) willRevive.push({ sessionId, reason: 'not-hosted' });
      continue;
    }
    if (!hostId) { willRevive.push({ sessionId, reason: 'no-host-record' }); continue; }
    const compat = sessionHostManager.hostCompatibility && sessionHostManager.hostCompatibility.get(hostId);
    if (compat && compat.staleHost) { willRevive.push({ sessionId, reason: 'stale-host' }); continue; }
    const record = recordById.get(String(hostId))
      || (typeof sessionHostManager.hostRecordForId === 'function' ? sessionHostManager.hostRecordForId(hostId) : null);
    if (!record) { willRevive.push({ sessionId, reason: 'no-host-record' }); continue; }
    if (!alive(record.pid)) { willRevive.push({ sessionId, reason: 'host-dead' }); continue; }
    if (compat?.reason === 'upgrade-pending' || codeDiffers(String(hostId), record)) willHandoff.push(sessionId);
    else willAdopt.push(sessionId);
  }
  return { willAdopt, willHandoff, willRevive, proxy: proxy ?? { action: 'none', pid: null, openStreams: null, closureDiffers: null } };
}

module.exports = { computeRestartPreflight };
