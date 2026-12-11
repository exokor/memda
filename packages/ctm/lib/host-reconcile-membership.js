'use strict';

// boot-reconcile membership truth: which live host actually
// runs each startup session comes from the probe's own `state.sessions` -- never
// from a registry record's `sessionIds` hint, which can be stale (copied from a
// predecessor) while another host really runs the session. Pure functions only;
// server.js is a frozen-size file, so the logic lives here.

// sessionId of every state.sessions entry that is actually RUNNING on this host.
function runningSessionIds(state) {
  const sessions = state && Array.isArray(state.sessions) ? state.sessions : [];
  const out = [];
  for (const entry of sessions) {
    if (!entry || !entry.sessionId || entry.phase !== 'running') continue;
    out.push(String(entry.sessionId));
  }
  return out;
}

// First-writer-wins index: a session already mapped to a different hostId keeps its
// primary and the new record becomes an alternate. Returns { duplicate, keptHostId,
// otherHostId } so the caller can emit one diagnostic per duplicate.
function indexAliveHost(aliveHostIndex, sessionId, record) {
  const key = String(sessionId);
  const hostId = String(record && record.hostId);
  const entry = aliveHostIndex.get(key);
  if (!entry) {
    aliveHostIndex.set(key, { record, alternates: [] });
    return { duplicate: false };
  }
  const keptHostId = String(entry.record && entry.record.hostId);
  if (keptHostId === hostId) return { duplicate: false };
  if (!entry.alternates.some((alt) => String(alt && alt.hostId) === hostId)) entry.alternates.push(record);
  return { duplicate: true, keptHostId, otherHostId: hostId };
}

// Next untried alternate for a session whose primary host missed it, or null.
// Tolerant of a missing/foreign index (returns null), so callers need no guard.
function nextAlternate(aliveHostIndex, sessionId, triedHostIds) {
  const entry = aliveHostIndex && typeof aliveHostIndex.get === 'function' ? aliveHostIndex.get(String(sessionId)) : null;
  const tried = triedHostIds || new Set();
  const alternates = (entry && Array.isArray(entry.alternates)) ? entry.alternates : [];
  for (const alt of alternates) {
    if (alt && !tried.has(String(alt.hostId))) return alt;
  }
  return null;
}

// Remove a dead host from the index entirely: drop it from every entry's
// alternates, and where it was the primary, promote the first remaining alternate
// (or delete the entry when none is left).
function dropHost(aliveHostIndex, hostId) {
  const dead = String(hostId);
  for (const [sessionId, entry] of Array.from(aliveHostIndex.entries())) {
    entry.alternates = (entry.alternates || []).filter((alt) => String(alt && alt.hostId) !== dead);
    if (String(entry.record && entry.record.hostId) !== dead) continue;
    if (entry.alternates.length) entry.record = entry.alternates.shift();
    else aliveHostIndex.delete(sessionId);
  }
}

// Batch form of indexAliveHost for the boot reconcile: sorts alive hosts by hostId
// ascending (deterministic regardless of probe completion order -- the lowest hostId
// is primary, any other host actually running the session is an alternate), indexes
// every session, and calls onDuplicate(sessionId, { keptHostId, otherHostId }) once
// per duplicate so the caller can emit the diagnostic + warn without growing logic.
function indexAliveHosts(aliveHostIndex, aliveHosts, onDuplicate) {
  aliveHosts.sort((a, b) => String(a.record.hostId) < String(b.record.hostId) ? -1 : 1);
  for (const { record, matching } of aliveHosts) {
    for (const sessionId of matching) {
      const { duplicate, keptHostId, otherHostId } = indexAliveHost(aliveHostIndex, sessionId, record);
      if (duplicate && onDuplicate) onDuplicate(sessionId, { keptHostId, otherHostId });
    }
  }
}

module.exports = { runningSessionIds, indexAliveHost, nextAlternate, dropHost, indexAliveHosts };
