'use strict';

// The manager's
// OWN pool -- the host THIS boot forked, never adopted -- takes the evacuation path an
// adopted host already takes.
//
// When the manager's own pool reports a threadpool stall, lib/host-handoff-orchestrator.js's
// `liveAdapters()` selects only `adapter._hostId === hostId && adapter._adopted`, so the handoff
// answers `no-control-connection` and the fallback revive kills the host and every agent on it. An
// own-pool adapter carries neither field: `_pooled === true`, no `_hostId` (set only by
// adoptHost), no `_adopted`, no `_socketConn`, no `_socketPath` -- and its frames travel on
// the MANAGER's own pool control connection (`_poolSocketConn`), not on a per-adopted-host
// socket.
//
// This module is the ONE place that knows how to recognise the own pool and reach its
// transport. It is a size-driven split as much as a design one: lib/session-host-manager.js
// is frozen at 2052 lines (lint/file-size-freeze.json), so the own-pool half of the manager's
// own hostId lookup lives here too (`hostIdForSession`).
//
// Every function takes the owning SessionHostManager instance as its first argument and reads
// only fields the manager itself would read: `_poolHostId`, `_poolSocketPath`,
// `_poolSocketConn`, `_poolChild`, `_poolPid()`, `hosts`.

// True for exactly as long as this manager's pool slot IS `hostId` (see _ensurePool: the slot
// is `pool-<pid>`, nulled by the exit handler, never transferred.)
function isOwnPoolHost(manager, hostId) {
  const id = String(hostId || '');
  return !!id && id === manager?._poolHostId;
}

// The adapters this manager's own pool is routing RIGHT NOW: pooled, never adopted, still open,
// and either unlabelled (an own-pool adapter has no `_hostId`) or already labelled with this
// pool's hostId (mid-handoff, after repoint). Empty unless `hostId` really is this manager's
// own pool -- an adopted host's behaviour is untouched by construction.
function ownPoolAdapters(manager, hostId) {
  const adapters = new Map();
  if (!isOwnPoolHost(manager, hostId)) return adapters;
  for (const [sessionId, adapter] of manager.hosts) {
    if (!adapter || !adapter._pooled || adapter._adopted || adapter.closed) continue;
    if (adapter._hostId && adapter._hostId !== hostId) continue;
    adapters.set(sessionId, adapter);
  }
  return adapters;
}

// The own pool's control connection -- the socket its `_ensurePool` dial hello'd as CONTROLLER,
// and therefore the one the pool writes its `handoff-*` frames on. Null when this manager does
// not own that pool, or the slot's connection is gone.
function ownPoolControlConn(manager, hostId) {
  if (!isOwnPoolHost(manager, hostId)) return null;
  const conn = manager._poolSocketConn;
  return conn && !conn.destroyed ? conn : null;
}

// The own pool's identity for the handoff's own bookkeeping: the old host's control-socket path
// (unlinked after a release) and its pid (the liveness probe that decides whether an unacked
// release really happened). `_poolChild.pid` is only the fallback for a slot whose pid lookup is
// gone; both name the same process while the slot is live.
function ownPoolEndpoint(manager) {
  return {
    socketPath: manager?._poolSocketPath,
    pid: manager?._poolPid?.() || manager?._poolChild?.pid || 0,
  };
}

// Moved out of lib/session-host-manager.js (frozen size) -- the manager's thin `hostIdForSession`
// delegates here. The readiness ledger keys every miss/reply by host id, not session id, and this
// is its one lookup from a sessionId. Works for a dedicated host (hostId == sessionId), a session
// routed to this manager's own live pool (`_poolHostId`), and an ADOPTED session (`host._hostId`
// is the foreign record's hostId, set by adoptHost) alike.
function hostIdForSession(manager, sessionId) {
  const host = manager?.hosts?.get(sessionId);
  if (!host) return null;
  if (host._hostId) return host._hostId;
  // Own-pool sessions carry no `_hostId` (the host ledger does not track them).
  if (host._pooled && manager._poolHostId) return manager._poolHostId;
  return null;
}

module.exports = { isOwnPoolHost, ownPoolAdapters, ownPoolControlConn, ownPoolEndpoint, hostIdForSession };
