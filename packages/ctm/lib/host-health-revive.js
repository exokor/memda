'use strict';

// The supervisor action for a host the readiness
// ledger (hostHealth) has verdicted unresponsive, extracted out of server.js
// into its own dependency-injected module so it has a real test seam (no
// more hand-mirroring the ledger verdict in a test) and so the in-flight dedup can never
// leak a stale hostId (the old `_revivedHostIds` Set in server.js
// was a permanent "already revived" marker that was never cleared, so a
// later host process that reused the same `pool-<pid>` hostId after a
// restart returned 'unknown-host' forever).
//
// Fix: `_inFlight` is a Map<hostId, Promise> that exists ONLY for the
// duration of one active revive call -- concurrent callers for the same
// hostId share the SAME in-flight promise (single-flight), and the entry is
// deleted the instant that call settles, whatever the outcome
// (killed/capped/unknown-host). There is nothing left to leak: a hostId that
// is later reused (by a fresh pool process, after `hostHealth.forgetHost`
// reset the ledger's own verdict for it) starts with zero history here.
//
// Dependency-free beyond its injected collaborators -- no process globals,
// no server.js require.

function _stallSummary(stall) {
  if (!stall) return 'none';
  return `${stall.op || '?'}/${String(stall.sessionId8 || '').slice(0, 8)}/${Number(stall.durationMs) || 0}`;
}

function createReviveUnresponsiveHost({
  hostHealth,
  hostRecordForId,
  readHostCrashes,
  recordHostCrash,
  isCrashCapTripped,
  shutdownHost,
  recordSessionDiagnostic,
  log = console.warn,
  now = Date.now,
} = {}) {
  const _inFlight = new Map(); // hostId -> Promise<'killed'|'capped'|'unknown-host'|'foreign'|'pid-reused'>

  async function reviveOnce(id, verdictResult) {
    const record = hostRecordForId(id);
    if (!record) {
      // The manager no longer routes anything for this
      // hostId (the host is already gone, or its sessions moved). Leaving the
      // ledger entry behind LATCHES its 'unresponsive' verdict: recordMiss
      // short-circuits on a non-'ok' verdict, so the id could never recover --
      // and a later host reusing the same `pool-<pid>` id would inherit it.
      hostHealth.forgetHost(id);
      return 'unknown-host';
    }
    const sessionIds = Array.isArray(record.sessionIds) ? record.sessionIds : [];
    const misses = Number(verdictResult?.misses) || 0;
    const stall = _stallSummary(verdictResult?.stall);
    const details = { hostId: id, misses, sessions: sessionIds.length, stall };
    let deaths = [];
    try { deaths = await readHostCrashes(); } catch (e) { log(`[host-health] host=${id} read-host-crashes failed: ${e?.message || e}`); }
    if (isCrashCapTripped(deaths, now())) {
      hostHealth.markCapped(id);
      log(`[host-health] host=${id} verdict=unresponsive-capped misses=${misses} sessions=${sessionIds.length} stall=${stall}`);
      for (const sid of sessionIds) recordSessionDiagnostic(sid, 'host-unresponsive-capped', details);
      return 'capped';
    }
    try { await recordHostCrash(); } catch (e) { log(`[host-health] host=${id} record-host-crash failed: ${e?.message || e}`); }
    // A shutdown failure must not abort the rest of this
    // decision. `forgetHost` is what lets a LATER miss re-verdict the same host
    // (and what keeps the ledger from latching on a host that is already gone);
    // skipping it because the kill threw would wedge this host in the ledger
    // forever. Record the failure, then forget it either way.
    let outcome = '';
    try { outcome = await shutdownHost(record); }
    catch (e) { log(`[host-health] host=${id} shutdown failed: ${e?.message || e}`); }
    hostHealth.forgetHost(id);
    // A refusal sent no signal -- say so instead of 'killed'.
    const refused = outcome === 'foreign' || outcome === 'pid-reused';
    log(`[host-health] host=${id} verdict=${refused ? `unresponsive-refused(${outcome})` : 'unresponsive'} misses=${misses} sessions=${sessionIds.length} stall=${stall}`);
    for (const sid of sessionIds) recordSessionDiagnostic(sid, refused ? 'host-unresponsive-refused' : 'host-unresponsive', details);
    return refused ? outcome : 'killed';
  }

  return async function reviveUnresponsiveHost(hostId, verdictResult) {
    const id = String(hostId || '');
    if (!id) return 'unknown-host';
    const existing = _inFlight.get(id);
    if (existing) return existing;
    const p = reviveOnce(id, verdictResult).finally(() => { _inFlight.delete(id); });
    _inFlight.set(id, p);
    return p;
  };
}

module.exports = { createReviveUnresponsiveHost };
