'use strict';

// The primary's per-host deadline ledger. Readiness is measured for a host's whole life via every
// deadlined request it serves, recorded here as a miss or a reply -- adoption's hello->state liveness
// probe never seeds this. A host is 'unresponsive' once it has missThreshold consecutive hard misses
// with no reply in between, OR its stall file reports durationMs >= stallThresholdMs at the moment of
// any single miss. Once capped (crash cap tripped -- server.js's call, not this module's), no further
// RPCs go to that host; markCapped freezes the verdict until forgetHost. Pure/in-memory except the
// injectable readStall hook.
//
// A hard serialize
// miss on a host that sent ANY frame after that request was issued (the
// injectable lastFrameAt hook) is readiness, not liveness -- it latches
// 'degraded' (reported once, cleared by a reply, never a kill). Only a silent
// host still reaches 'unresponsive'; the stall-file shortcut is unchanged.
//
// No deps beyond node:fs/node:path for the default readStall -- kept free of
// process globals (server.js binds dataDir into the readStall it injects).

const fs = require('node:fs');
const { hostStallFilePath } = require('./host-registry');
const { CRASH_CAP_WINDOW_MS } = require('./host-crash-cap');

// Default readStall(hostId): synchronous best-effort read of the stall
// file for a bound dataDir. Never throws -- a missing/torn/malformed file all
// resolve to null, same posture as every other registry read in this repo.
function readStallFromDataDir(dataDir, hostId) {
  try {
    const raw = fs.readFileSync(hostStallFilePath(dataDir, hostId), 'utf8');
    const parsed = JSON.parse(raw);
    return (parsed && typeof parsed === 'object') ? parsed : null;
  } catch {
    return null;
  }
}

// The evacuation deadline for a continuously stalled libuv threadpool: a recovered stall is brief,
// an unrecovered one is not, so 30 s equals the existing hard-miss floor below.
const THREADPOOL_EVACUATE_MS = 30000;

function createHostHealthLedger({
  missThreshold = 2,
  stallThresholdMs = 30000,
  readStall = null,
  // lastFrameAt(hostId) -> number, the manager's per-host frame
  // clock ("the host sent any frame", any transport). Optional: without it the
  // ledger behaves exactly as it did before.
  lastFrameAt = null,
  now = Date.now,
  // The stall-evacuation episode's clock/timers/action seam. All
  // three default to the real thing, so every existing caller is unaffected.
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onEvacuate = null,
  log = console.warn,
} = {}) {
  // hostId -> { misses, lastMissAt, lastReplyAt, verdict, degraded, ...threadpool episode }
  const hosts = new Map();

  function entryFor(hostId) {
    let entry = hosts.get(hostId);
    if (!entry) {
      entry = {
        misses: 0, lastMissAt: 0, lastReplyAt: 0, verdict: 'ok', cappedUntil: 0, degraded: false,
        // Per-host stall episode: 0 = no episode in progress.
        threadpoolStalledSince: 0, threadpoolOldestPendingMs: 0, evacuateFired: false, threadpoolTimer: null,
      };
      hosts.set(hostId, entry);
    }
    return entry;
  }

  function _cancelThreadpoolTimer(entry) {
    if (!entry || !entry.threadpoolTimer) return;
    clearTimer(entry.threadpoolTimer);
    entry.threadpoolTimer = null;
  }

  function _threadpoolResult(entry, id) {
    return {
      action: 'evacuate',
      hostId: id,
      oldestPendingMs: Number(entry.threadpoolOldestPendingMs) || 0,
      stalledForMs: now() - entry.threadpoolStalledSince,
    };
  }

  // Fires an episode exactly once: marks it fired BEFORE calling out, so a
  // re-entrant recordThreadpool from onEvacuate cannot double-fire.
  function _markFired(entry, id) {
    entry.evacuateFired = true;
    entry.threadpoolTimer = null;
    return _threadpoolResult(entry, id);
  }

  // The armed-timer path is the ONLY one that calls out: an immediate verdict is
  // returned to the caller of recordThreadpool instead (one action per
  // episode, never both).
  function _fireEvacuate(entry, id) {
    const result = _markFired(entry, id);
    if (typeof onEvacuate !== 'function') return; // no action bound -- the episode is still marked fired
    try { onEvacuate(result); }
    catch (err) { log(`[host-health] host=${id} onEvacuate threw: ${err?.message || err}`); } // REPORT: a timer callback must never throw into the event loop
  }

  // 'unresponsive-capped' used to be permanent -- markCapped
  // set it forever and recordMiss short-circuited on any non-'ok' verdict, so
  // EVERY snapshot for EVERY session on that host was answered timedOut for the
  // rest of the primary's life, even long after the crash-cap window that
  // justified the cap had emptied. The cap now carries the crash cap's OWN window
  // as its TTL: once it expires the host is simply unknown again (a fresh miss
  // can re-verdict it, a reply clears it early).
  function _expireCappedIfDue(entry) {
    if (!entry || entry.verdict !== 'unresponsive-capped') return;
    if (!(entry.cappedUntil > 0) || now() < entry.cappedUntil) return;
    entry.verdict = 'ok';
    entry.misses = 0;
    entry.cappedUntil = 0;
  }

  function recordMiss(hostId, { sessionId, kind, deadlineMs, issuedAt } = {}) {
    const id = String(hostId || '');
    if (!id) return null;
    // Soft (short-deadline, or explicitly non-'hard') misses never count -- the
    // verdict is defined in terms of the hard deadline family only (>= 30s floor).
    if (kind !== 'hard' || !(Number(deadlineMs) >= 30000)) return null;
    const entry = entryFor(id);
    _expireCappedIfDue(entry);
    // Once a host already carries a verdict, further misses are idempotent --
    // no state change, verdict() keeps reporting it until forgetHost.
    if (entry.verdict !== 'ok') return null;
    let stall = null;
    if (typeof readStall === 'function') {
      try { stall = readStall(id); } catch { stall = null; }
    }
    // Unchanged: the host's own stall report is proof it is wedged, and
    // it still wins over any frame (a stalled host can relay PTY bytes).
    if (stall && Number(stall.durationMs) >= stallThresholdMs) {
      entry.misses += 1;
      entry.lastMissAt = now();
      entry.verdict = 'unresponsive';
      return { verdict: 'unresponsive', misses: entry.misses, stall };
    }
    // The host sent a frame at or after this request was issued --
    // a deadlined request family timing out on a TALKING host is readiness, not
    // liveness. Report 'degraded' once per host since the last reply; never
    // count it toward the miss threshold, never verdict the host unresponsive.
    if (typeof lastFrameAt === 'function' && Number.isFinite(issuedAt)) {
      const frameAt = Number(lastFrameAt(id));
      if (Number.isFinite(frameAt) && frameAt >= issuedAt) {
        if (entry.degraded !== true) {
          entry.degraded = true;
          return { verdict: 'degraded', misses: entry.misses, lastFrameAgoMs: now() - frameAt };
        }
        return null;
      }
    }
    // No frame of any kind since the first missed request was issued --
    // today's path. Two such misses (missThreshold) is a silent host.
    entry.misses += 1;
    entry.lastMissAt = now();
    if (entry.misses >= missThreshold) {
      entry.verdict = 'unresponsive';
      return { verdict: 'unresponsive', misses: entry.misses, stall: stall || null };
    }
    return null;
  }

  function recordReply(hostId) {
    const id = String(hostId || '');
    if (!id) return;
    const entry = entryFor(id);
    entry.misses = 0;
    entry.lastReplyAt = now();
    // The host answered, so whatever readiness conclusion was latched is
    // stale evidence -- the next talking miss reports once again.
    entry.degraded = false;
    // The host answered -- whatever the cap concluded is stale evidence.
    if (entry.verdict === 'unresponsive-capped') {
      entry.verdict = 'ok';
      entry.cappedUntil = 0;
    }
  }

  function verdict(hostId) {
    const entry = hosts.get(String(hostId || ''));
    if (!entry) return 'ok';
    _expireCappedIfDue(entry);
    return entry.verdict;
  }

  function markCapped(hostId) {
    const id = String(hostId || '');
    if (!id) return;
    const entry = entryFor(id);
    entry.verdict = 'unresponsive-capped';
    entry.cappedUntil = now() + CRASH_CAP_WINDOW_MS;
  }

  // The host's own threadpool snapshot as a verdict, not a
  // banner. Returns { action:'evacuate', hostId, oldestPendingMs, stalledForMs }
  // exactly ONCE per stall episode, and only for a host whose pool is either
  // reported stalled with an already-overdue op (oldestPendingMs >= 30 s) or
  // has been continuously stalled for >= 30 s with no 'ok' frame in between.
  function recordThreadpool(hostId, snapshot) {
    const id = String(hostId || '');
    const state = snapshot && snapshot.state;
    if (!id || (state !== 'ok' && state !== 'stalled')) return null; // unknown shape -- no state change
    if (state === 'ok') {
      const entry = hosts.get(id);
      if (!entry) return null; // nothing was in progress -- no entry to create
      _cancelThreadpoolTimer(entry);
      entry.threadpoolStalledSince = 0;
      entry.threadpoolOldestPendingMs = 0;
      entry.evacuateFired = false;
      return null;
    }
    const entry = entryFor(id);
    if (!entry.threadpoolStalledSince) entry.threadpoolStalledSince = now(); // first stalled frame starts the episode
    if (entry.evacuateFired) return null; // already acted on this episode
    entry.threadpoolOldestPendingMs = Number(snapshot.oldestPendingMs) || 0;
    const stalledForMs = now() - entry.threadpoolStalledSince;
    if (entry.threadpoolOldestPendingMs >= THREADPOOL_EVACUATE_MS || stalledForMs >= THREADPOOL_EVACUATE_MS) {
      _cancelThreadpoolTimer(entry);
      return _markFired(entry, id);
    }
    // Not yet due: arm ONE timer for the remainder of the window (never stack --
    // an existing timer already targets the same deadline and its own `hosts.get`
    // liveness check keeps it honest across forget/move).
    if (!entry.threadpoolTimer) {
      const timer = setTimer(() => {
        if (hosts.get(id) !== entry || entry.threadpoolStalledSince <= 0 || entry.evacuateFired) return;
        _fireEvacuate(entry, id);
      }, Math.max(1, THREADPOOL_EVACUATE_MS - stalledForMs));
      timer?.unref?.();
      entry.threadpoolTimer = timer || null;
    }
    return null;
  }

  // Re-arm RE-EVALUATION without forgetting the episode (used when an
  // evacuation was deferred -- owner recovery pending): the next stalled frame
  // re-decides immediately, keeping the episode's original stalledSince.
  function resetThreadpoolEpisode(hostId) {
    const entry = hosts.get(String(hostId || ''));
    if (!entry) return;
    _cancelThreadpoolTimer(entry);
    entry.evacuateFired = false;
  }

  function forgetHost(hostId) {
    const id = String(hostId || '');
    _cancelThreadpoolTimer(hosts.get(id));
    hosts.delete(id);
  }

  // A handoff replaces the host process, not its health history -- carry
  // the entry over: the successor is a fresh process with a fresh
  // libuv pool, so its stall episode is dropped -- its own frames decide.
  function moveHost(fromId, toId) {
    const from = String(fromId || ''); const to = String(toId || '');
    if (!from || !to || from === to) return;
    const entry = hosts.get(from);
    hosts.delete(from);
    if (!entry) return;
    _cancelThreadpoolTimer(entry);
    entry.threadpoolStalledSince = 0;
    entry.threadpoolOldestPendingMs = 0;
    entry.evacuateFired = false;
    _cancelThreadpoolTimer(hosts.get(to)); // a superseded entry's armed timer must never fire for its successor
    hosts.set(to, entry);
  }

  function snapshot() {
    const out = {};
    for (const [hostId, entry] of hosts) {
      out[hostId] = {
        misses: entry.misses,
        lastMissAt: entry.lastMissAt,
        lastReplyAt: entry.lastReplyAt,
        verdict: entry.verdict,
        cappedUntil: entry.cappedUntil || 0,
        threadpoolStalledSince: entry.threadpoolStalledSince || 0,
        evacuateFired: entry.evacuateFired === true,
        // A talking host that missed a hard deadline since its last
        // reply -- readiness, reported once, never a kill.
        degraded: entry.degraded === true,
      };
    }
    return { hosts: out };
  }

  return { recordMiss, recordReply, recordThreadpool, verdict, markCapped, forgetHost, moveHost, resetThreadpoolEpisode, snapshot };
}

module.exports = { createHostHealthLedger, readStallFromDataDir, THREADPOOL_EVACUATE_MS };
