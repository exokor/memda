'use strict';

// The supervisor action
// for a host whose libuv thread pool is dead. The monitor report is a fact, the
// readiness ledger's recordThreadpool turns that fact into ONE verdict per
// stall episode, and this module is what acts on it:
//
//   evacuate first, revive second, never keep.
//
// Evacuation is a single handoffHost(..., { reason: 'evacuate-threadpool' })
// attempt -- NEVER handoffHostWithRetry: the retry exists for transient spawn
// races on healthy hosts, and on a stalled host the second attempt just repeats
// the same wait. A
// successful handoff keeps the agents (their PTYs are inherited by the
// successor, which has a fresh pool); anything else falls through to the
// existing revive path, which kills the wedged host and lets its sessions cold
// resume.
//
// A stalled host is NEVER marked staleHost and NEVER left on the 10-minute retry.
// This module writes no stale flag and schedules nothing. It also never
// declares a host dead itself -- that is the orchestrator's `successor-lost-
// after-release` path, whose outcome is reported here as 'lost'.
//
// Dependency-injected exactly like lib/host-health-revive.js: no process globals,
// no server.js require, every collaborator passed in. Single-flight per hostId
// (a Map<hostId, Promise> that exists only for the duration of one active call),
// so two stall frames for the same host cannot start two handoffs.

// The own-pool adapter scan lives in lib/own-pool-handoff.js (session-host-manager.js is
// frozen and this module already carries its own budget); an empty Map unless `hostId` is really
// the manager's own pool slot.
const { ownPoolAdapters } = require('./own-pool-handoff');

function createEvacuateStalledHost({
  manager,
  handoffHost,
  reviveUnresponsiveHost,
  recordSessionDiagnostic,
  hostHealth = null,
  log = console.warn,
  handoffOpts = {},
} = {}) {
  const _inFlight = new Map(); // hostId -> Promise<outcome>

  // The sessions this host is routing RIGHT NOW -- captured before the handoff,
  // which is what re-points (or tears down) their adapters: an own pool's
  // adapters carry no `_hostId` at all, so the `_hostId === hostId` scan above
  // found none of them and the log read `sessions=0` for a host with live sessions.
  // The own-pool map is keyed by the SAME hostId the
  // verdict carries, so the two scans cannot disagree; the Set also keeps an
  // adapter that carries both shapes (mid-handoff) counted once.
  function routedSessionIds(hostId) {
    const ids = new Set(ownPoolAdapters(manager, hostId).keys());
    for (const [sessionId, adapter] of manager.hosts) {
      if (adapter && adapter._hostId === hostId && !adapter.closed) ids.add(sessionId);
    }
    return [...ids];
  }

  async function evacuateOnce(id, verdict) {
    const sessionIds = routedSessionIds(id);
    const oldestPendingMs = Number(verdict && verdict.oldestPendingMs) || 0;
    let result = null;
    let handoffReason = null;
    try {
      result = await handoffHost(manager, id, {
        ...handoffOpts, reason: 'evacuate-threadpool', hostHealth, recordSessionDiagnostic,
      });
      handoffReason = result && typeof result.reason === 'string' ? result.reason : null;
    } catch (err) {
      // handoffHost is documented never to reject (it returns { ok:false, attempted, reason });
      // defend anyway and let the catch-all branch below decide (revive).
      log(`[host-evacuate-error] host=${id} handoffHost threw: ${err?.message || err}`); // REPORT: treated as an unattempted failure below
      result = null;
    }

    let outcome;
    if (result && result.ok === true) {
      outcome = 'evacuated';
    } else if (result && result.attempted === false && handoffReason === 'owner-recovery-pending') {
      // A live owner is still recovering; nothing to do yet. Re-arm the ledger's
      // episode evaluation (episode start is kept) so the next stalled frame
      // decides again the moment the owner is done.
      outcome = 'deferred';
      hostHealth?.resetThreadpoolEpisode?.(id);
    } else if (result && result.ok === false && handoffReason === 'successor-lost-after-release') {
      // The orchestrator already declared this host dead and tore its adapters
      // down; its sessions cold resume. Reviving would be a second kill.
      outcome = 'lost';
    } else {
      // Any other ok:false (attempted or not) -- the old host cannot be replaced,
      // so fall back to the terminal path: kill it and let the sessions resume.
      let revived = null;
      try {
        revived = await reviveUnresponsiveHost(id, {
          misses: 0,
          stall: { op: 'threadpool', sessionId8: '', durationMs: oldestPendingMs },
        });
      } catch (err) {
        log(`[host-evacuate-error] host=${id} reviveUnresponsiveHost threw: ${err?.message || err}`); // REPORT: outcome stays unknown below
      }
      if (revived === 'killed') outcome = 'revived';
      else if (revived === 'capped') outcome = 'capped';
      else outcome = 'unknown-host'; // 'unknown-host', a throw, or any unrecognized result
    }

    log(`[host-evacuate] host=${id} outcome=${outcome} reason=${handoffReason || '-'} sessions=${sessionIds.length} oldestPendingMs=${oldestPendingMs}`);
    for (const sessionId of sessionIds) {
      recordSessionDiagnostic?.(sessionId, 'host-evacuate', { hostId: id, outcome, reason: handoffReason, oldestPendingMs });
    }
    return outcome;
  }

  return async function evacuateStalledHost(hostId, verdict) {
    const id = String(hostId || '');
    if (!id) return 'unknown-host';
    const existing = _inFlight.get(id);
    if (existing) return existing;
    const p = evacuateOnce(id, verdict).finally(() => { _inFlight.delete(id); });
    _inFlight.set(id, p);
    return p;
  };
}

// The BOOT half of the escalation.
// Reconcile has just adopted every surviving host, so each adopted host's own
// state-reply threadpool snapshot is fed to the same readiness ledger the live
// onThreadpoolReport path feeds, and the ids the ledger verdicts 'evacuate'
// right now are returned -- the caller passes that Set as
// runUpgradePendingHandoffs({ skipHostIds }) so a host already on the
// evacuation path is never ALSO handed off by the upgrade pass.
//
// A missing/shapeless snapshot is an older-build host (its state reply carried no
// threadpool field): today's behaviour, untouched. A host the manager no longer
// routes is skipped too -- the ledger is keyed by hostId, so acting on a stale
// id could only arm a timer for a host nobody serves.
//
// A stalled snapshot that is not due YET (oldestPendingMs under the deadline)
// returns null and arms the ledger's own timer, whose onEvacuate fires later:
// that host is deliberately NOT in the skip set -- its upgrade handoff may
// still run, and the orchestrator's single-flight channel is per-host while a
// failed upgrade handoff already ends in stale/retry.
function evacuateStalledAdoptedHosts({
  hostHealth,
  evacuateStalledHost,
  threadpoolByHostId,
  ownsHostId,
  log = console.warn,
} = {}) {
  const skipHostIds = new Set();
  if (!hostHealth || typeof hostHealth.recordThreadpool !== 'function') return skipHostIds;
  if (!threadpoolByHostId || typeof threadpoolByHostId.entries !== 'function') return skipHostIds;
  // REPORT disposition for both failure shapes (a rejection and a synchronous
  // throw): boot must not block on -- or be aborted by -- one evacuation.
  const report = (id, err) => log(`[host-evacuate-boot] host=${id} evacuation failed: ${err?.message || err}`);
  for (const [hostId, snapshot] of threadpoolByHostId) {
    const id = String(hostId || '');
    const snap = snapshot && typeof snapshot === 'object' ? snapshot : null;
    if (!id || !snap || (snap.state !== 'ok' && snap.state !== 'stalled')) continue; // older-build host: no state change
    if (typeof ownsHostId === 'function' && !ownsHostId(id)) continue; // no longer routed: nothing to evacuate
    const verdict = hostHealth.recordThreadpool(id, snap);
    if (!verdict) continue; // not due yet (the ledger's own timer may fire later) -- never skipped
    skipHostIds.add(id);
    try { Promise.resolve(evacuateStalledHost(id, verdict)).catch((err) => report(id, err)); }
    catch (err) { report(id, err); } // REPORT: evacuateStalledHost never rejects, but a synchronous throw must not abort boot
  }
  return skipHostIds;
}

module.exports = { createEvacuateStalledHost, evacuateStalledAdoptedHosts };
