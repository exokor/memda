'use strict';

// RE-ATTEST WHEN THE WORDS ARRIVE.
//
// THE PROBLEM. A grant request can come back `transcript_behind`
// because the owner's prompt had not reached the v2 store yet. The EM has no reason to wait — and no
// path makes the grant activate when the row finally arrives, so it re-asks (minting a second card).
//
// THE RULE. A pending grant with a non-empty quote whose rule-(1) attestation missed is
// stamped `pending_reason`. THIS module re-attests that row with
// its STORED quote and standing flag when (a) a targeted/delta import commits and admits owner rows for
// the session, or (b) the 15 s backstop tick runs. An activation fires the SAME `routeGrantIssued` the
// request path uses, so the lane is told with no EM call and no click. Re-attestation stops when the
// owner-words window (created_at + OWNER_WORDS_WINDOW_MS) closes; that row's `pending_reason` is cleared.
//
// WHY IT IS ITS OWN MODULE. lib/program/grants.js sits at the 1500-line ratchet, so the registry, the
// window judgement and the timer live here; grants.js only requires this file, builds one instance and
// re-exports `reattestPendingForSession`. ALL I/O IS INJECTED (`store`, `db`, `now`, the store's own
// `attemptOwnerWords`/`readGrant`, the freshness seam and `routeGrantIssued`), so a unit test drives it
// over an in-memory handle with a fake clock and a spy.
//
// THE TIMER IS ARMED ONLY WHILE WORK EXISTS: no timer exists when no row qualifies, and a tick
// that finds nothing left disarms it. It is `unref`d so a lone tick never holds the process up.

const flags = require('../env-flags');
const { pendingWindowExpired } = require('./grant-clocks');
const { isStandingTarget } = require('./standing-renewal');
const { pendingReasonFor } = require('./owner-words-reasons');

// The backstop cadence and its per-tick ceiling, both fixed here.
const GRANT_REATTEST_TICK_MS = 15000;
const GRANT_REATTEST_MAX_SESSIONS_PER_TICK = 8;

// the switch. Default ON.
// OFF: no stamp-driven tick and no import trigger — re-attestation never runs.
const REATTEST_FLAG = 'CTM_GRANT_REATTEST';

// the read-your-writes reason, reused verbatim so a failed refresh reads the same in the ledger.
const REATTEST_IMPORT_REASON = 'grant-attest-read-your-writes';

// The owner-words window when the caller passes none; must equal grants.js#OWNER_WORDS_WINDOW_MS.
const DEFAULT_OWNER_WORDS_WINDOW_MS = 2 * 60 * 60 * 1000;

function reattestEnabled() {
  return flags.boolFlag(REATTEST_FLAG, true);
}

function str(value) {
  return value === null || value === undefined ? '' : String(value).trim();
}

/**
 * Build one re-attest registry over an injected bag.
 *
 * store(op, args) the program store's single owner mutation
 *   db (handle | () => handle)            the READ handle
 *   now()                                 the clock in ms (fake in a test)
 *   toGrantRow(row)                       the grants module's own row mapper
 * attemptOwnerWords(row, em, action, target, quote, opts) the request path's own attestation
 * readGrant(id) the committed row by id (for routeGrantIssued)
 * routeGrantIssued(grant) the delivery (the lane is told); absent -> no delivery
 * ensureTranscriptFresh(sessionId, {reason}) the read-your-writes seam; absent -> no refresh
 * ownerWordsWindowMs OWNER_WORDS_WINDOW_MS (default 2 h)
 *
 * @returns {{reattestPendingForSession:Function, noteConversationAdmitted:Function,
 *   notePendingStamped:Function, runTickOnce:Function, armTick:Function, disarmTick:Function,
 *   hasArmedTimer:Function, tickIntervalMs:number}}
 */
function createGrantReattest(deps = {}) {
  const store = typeof deps.store === 'function' ? deps.store : null;
  const dbOf = deps.db;
  const toGrantRow = typeof deps.toGrantRow === 'function' ? deps.toGrantRow : (row) => row;
  const attemptOwnerWords = typeof deps.attemptOwnerWords === 'function' ? deps.attemptOwnerWords : null;
  const readGrant = typeof deps.readGrant === 'function' ? deps.readGrant : null;
  const routeGrantIssued = typeof deps.routeGrantIssued === 'function' ? deps.routeGrantIssued : null;
  const ensureTranscriptFresh = typeof deps.ensureTranscriptFresh === 'function' ? deps.ensureTranscriptFresh : null;
  const nowMs = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const ownerWordsWindowMs = Number.isFinite(Number(deps.ownerWordsWindowMs)) && Number(deps.ownerWordsWindowMs) > 0
    ? Number(deps.ownerWordsWindowMs) : DEFAULT_OWNER_WORDS_WINDOW_MS;
  const tickMs = Number.isFinite(Number(deps.tickMs)) && Number(deps.tickMs) > 0 ? Number(deps.tickMs) : GRANT_REATTEST_TICK_MS;
  const maxSessions = Number.isFinite(Number(deps.maxSessionsPerTick)) && Number(deps.maxSessionsPerTick) > 0
    ? Math.trunc(Number(deps.maxSessionsPerTick)) : GRANT_REATTEST_MAX_SESSIONS_PER_TICK;

  let timer = null;
  // Re-entrancy guard, one entry per session mid-re-attest. The re-attest path reaches the store
  // through `attemptOwnerWords` -> `ownerEvidence` -> `ensureTranscriptFresh`, which on the request
  // path asks for an import; that import completing re-fires trigger (a) for the SAME session. Without
  // this guard that nested trigger would re-enter a re-attest already in flight. Skipping it is safe:
  // the outer pass reads the store after its own import commits, so the nested pass would see the same
  // rows with no fresher evidence.
  const inFlight = new Set();

  function handle() { return typeof dbOf === 'function' ? dbOf() : dbOf; }
  function nowValue() { const v = Number(nowMs()); return Number.isFinite(v) ? v : Date.now(); }
  function nowIso() { return new Date(nowValue()).toISOString(); }
  function windowStartIso() { return new Date(nowValue() - ownerWordsWindowMs).toISOString(); }

  /** Every stamped pending row a session REQUESTED (the policy filters run per row, below). */
  function pendingRowsForSession(emSessionId) {
    const db = handle();
    if (!db || typeof db.prepare !== 'function' || !emSessionId) return [];
    try {
      return db.prepare(
        "SELECT * FROM program_grants WHERE state = 'pending' AND pending_reason IS NOT NULL AND requested_by = ? ORDER BY created_at ASC, id ASC",
      ).all(String(emSessionId)).map(toGrantRow).filter(Boolean);
    } catch {
      // expected: no program_grants table yet — nothing can await re-attestation
      return [];
    }
  }

  /** The tick query: the DISTINCT requester sessions with a row still inside the owner-words window. */
  function qualifyingSessions(limit) {
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return [];
    try {
      return db.prepare(
        "SELECT DISTINCT requested_by FROM program_grants WHERE state = 'pending' AND pending_reason IS NOT NULL AND created_at > ? ORDER BY requested_by ASC LIMIT ?",
      ).all(windowStartIso(), Math.max(1, limit)).map((row) => str(row.requested_by)).filter(Boolean);
    } catch {
      // expected: no program_grants table yet — no session qualifies
      return [];
    }
  }

  /** The arm condition, verbatim: is there ANY stamped row inside the window? */
  function hasQualifyingRow() {
    const db = handle();
    if (!db || typeof db.prepare !== 'function') return false;
    try {
      return !!db.prepare(
        "SELECT 1 FROM program_grants WHERE state = 'pending' AND pending_reason IS NOT NULL AND created_at > ? LIMIT 1",
      ).get(windowStartIso());
    } catch {
      // expected: no program_grants table yet — nothing qualifies
      return false;
    }
  }

  /** The stamp: one `programGrantSetState` write of `pending_reason`. Never throws into a caller. */
  async function stampPendingReason(id, pendingReason) {
    if (!store || !id) return false;
    try {
      await store('programGrantSetState', {
        id, state: 'pending', fromStates: ['pending'], pendingReason, updatedAt: nowIso(),
      });
      return true;
    } catch (error) {
      // REPORT: the row keeps its old reason; a failed stamp costs one repeated attempt on the next miss.
      console.error('[program-grant-reattest] pending-reason stamp failed:', (error && error.message) || error);
      return false;
    }
  }

  /** Clear `pending_reason` (set it NULL) so a row past its window is never re-attested again. */
  function clearPendingReason(id) {
    return stampPendingReason(id, null);
  }

  /** Stamp the rule-(1) miss named by a mapped miss, then re-arm the tick. */
  async function noteOwnerWordsMiss(row, mapped) {
    const pendingReason = pendingReasonFor(mapped);
    if (!pendingReason || !row || !row.id) return false;
    await stampPendingReason(row.id, pendingReason);
    notePendingStamped();
    return true;
  }

  /** Has this row's owner-words window closed (`created_at + ownerWordsWindowMs <= now`)? */
  function windowClosed(grant) {
    const created = Date.parse(str(grant && grant.createdAt));
    return !(Number.isFinite(created) && created + ownerWordsWindowMs > nowValue());
  }

  /** Re-attest ONE stored row with its stored quote + standing flag; activate, or clear a dead window. */
  async function reattestRow(grant) {
    if (!grant || !grant.id) return null;
    if (!str(grant.quote)) { await clearPendingReason(grant.id); return { id: grant.id, state: 'pending', reason: 'quote_empty' }; }
    if (windowClosed(grant) || pendingWindowExpired(grant, nowValue())) {
      await clearPendingReason(grant.id);
      return { id: grant.id, state: 'pending', reason: 'window_closed' };
    }
    if (typeof attemptOwnerWords !== 'function') return { id: grant.id, state: 'pending', reason: 'evidence_unavailable' };
    const row = { id: grant.id, createdAt: grant.createdAt, label: grant.label, ttlMs: grant.ttlMs, expiresAt: grant.expiresAt, target: grant.target };
    const result = await attemptOwnerWords(row, str(grant.requestedBy), grant.action, grant.target, grant.quote, {
      programId: grant.programId, standing: isStandingTarget(grant.target),
    });
    if (result && result.state === 'active' && typeof routeGrantIssued === 'function') {
      // A re-attested activation fires the SAME routeGrantIssued the request path uses.
      try {
        const fresh = typeof readGrant === 'function' ? readGrant(grant.id) : null;
        if (fresh) await routeGrantIssued(fresh);
      } catch (error) {
        // REPORT: the row is committed active either way; the lane can always check it by id.
        console.error('[program-grant-reattest] routeGrantIssued failed:', (error && error.message) || error);
      }
    }
    return { id: grant.id, state: (result && result.state) || 'pending', reason: (result && result.reason) || 'pending' };
  }

  /** for one session: re-attest every stamped pending row it requested (guarded against re-entry). */
  async function reattestPendingForSession(emSessionId) {
    const id = str(emSessionId);
    if (!reattestEnabled() || !id) return [];
    if (inFlight.has(id)) return []; // see `inFlight`: a nested import-completion trigger for this session
    inFlight.add(id);
    try {
      const rows = pendingRowsForSession(id);
      const out = [];
      for (const grant of rows) out.push(await reattestRow(grant));
      return out;
    } finally {
      inFlight.delete(id);
    }
  }

  // Trigger (a). says the trigger fires on an import COMMIT, so the store is already as fresh as
  // that import can make it — no call here, which also keeps
  // this path from nesting another import inside the import it was told about.
  /** Trigger (a): a targeted/delta import admitted rows — re-attest the sessions that await grants. */
  async function noteConversationAdmitted(sessionIds) {
    if (!reattestEnabled()) return [];
    const ids = [...new Set((Array.isArray(sessionIds) ? sessionIds : [sessionIds]).map(str).filter(Boolean))];
    const out = [];
    for (const sessionId of ids) {
      if (pendingRowsForSession(sessionId).length === 0) continue; // no awaiting grant -> nothing to do
      out.push(...await reattestPendingForSession(sessionId));
    }
    return out;
  }

  /** One backstop tick: for at most maxSessions sessions, then; disarm when nothing is left. */
  async function runTickOnce() {
    if (!reattestEnabled()) { disarmTick(); return []; }
    const sessions = qualifyingSessions(maxSessions);
    const out = [];
    for (const sessionId of sessions) {
      if (ensureTranscriptFresh) {
        try { await ensureTranscriptFresh(sessionId, { reason: REATTEST_IMPORT_REASON }); } catch {
          /* expected: a failed refresh leaves the read as-is */
        }
      }
      out.push(...await reattestPendingForSession(sessionId));
    }
    if (!hasQualifyingRow()) disarmTick();
    return out;
  }

  /** Arm the tick iff the flag is on AND a qualifying row exists; idempotent while armed. */
  function armTick() {
    if (!reattestEnabled()) return false;
    if (timer) return true;
    if (!hasQualifyingRow()) return false;
    timer = setInterval(() => {
      runTickOnce().catch((err) => {
        console.warn('[grant-reattest] tick failed:', err && err.message ? err.message : err);
      });
    }, tickMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    return true;
  }

  function disarmTick() {
    if (timer) { clearInterval(timer); timer = null; }
  }

  function hasArmedTimer() { return !!timer; }

  /** Re-arm from the stamp in item 1. */
  function notePendingStamped() { return armTick(); }

  return {
    reattestPendingForSession,
    noteConversationAdmitted,
    noteOwnerWordsMiss,
    notePendingStamped,
    runTickOnce,
    armTick,
    disarmTick,
    hasArmedTimer,
    tickIntervalMs: tickMs,
  };
}

// The production instance, bound ONCE by the store that owns `attemptOwnerWords` (grants.js). Null
// until then — a process that never built a grants surface re-attests nothing, never a guess.
let _production = null;

function bindProductionGrantReattest(instance) {
  _production = instance || null;
  // Arm the backstop from the binding too, so a CTM that restarts with rows already stamped re-attests
  // them without waiting for the next stamp. `armTick` is a no-op unless a row is inside its window.
  if (_production && typeof _production.armTick === 'function') {
    try { _production.armTick(); } catch {
      /* expected: an unavailable store leaves the tick unarmed; the next stamp re-tries */
    }
  }
  return _production;
}

function hasProductionGrantReattest() {
  return !!_production;
}

/** Trigger (a), reached from the import completion (server/parts/09-notify-conversation.js). */
function noteConversationAdmitted(sessionIds) {
  if (!_production || typeof _production.noteConversationAdmitted !== 'function') return Promise.resolve([]);
  return _production.noteConversationAdmitted(sessionIds);
}

/**
 * Attach the re-attest surface to a freshly built grants surface — the ONE call site
 * grants.js needs, which sits at its 1500-line cap, so the registry construction lives here instead.
 * Builds the registry over the surface's own seams, publishes it as the process's production instance
 * (what the import-completion trigger reaches), and returns the surface plus the two re-exports the
 * rest of CTM reads: `reattestPendingForSession` (a direct re-attest) and `reattestTick` (the backstop).
 *
 * @param {object} surface the object `createGrants` is about to return (all its existing members)
 * @param {object} deps the same injected bag `createGrants` took (`store`, `db`, `now`, `toGrantRow`,
 *   `attemptOwnerWords`, `readGrant`, `ensureTranscriptFresh`, `routeGrantIssued`, `ownerWordsWindowMs`)
 * @returns {object} `surface` with `reattestPendingForSession` and `reattestTick` added
 */
function attachReattest(surface, deps = {}) {
  const reattest = createGrantReattest({
    store: deps.store, db: deps.db, now: deps.now, toGrantRow: deps.toGrantRow,
    attemptOwnerWords: deps.attemptOwnerWords, readGrant: deps.readGrant,
    ensureTranscriptFresh: deps.ensureTranscriptFresh, routeGrantIssued: deps.routeGrantIssued,
    ownerWordsWindowMs: deps.ownerWordsWindowMs,
  });
  // Publish ONLY a surface that can deliver. Two production callers build grants with NO seams
  // (lib/object-attestation.js#storeReaders, lib/api/permissions.js#pushGrantsSurface): binding them
  // last-write-wins would point trigger (a) at a registry whose `routeGrantIssued` is null, so a
  // re-attested activation would never tell the lane — silently defeating. The API's own surface
  // (lib/api/programs/parts/03-register.js:159) always carries the seam, and it is the one that should
  // own the publication.
  if (typeof deps.routeGrantIssued === 'function') bindProductionGrantReattest(reattest);
  return {
    ...surface,
    reattestPendingForSession: reattest.reattestPendingForSession,
    reattestTick: reattest,
  };
}

module.exports = {
  GRANT_REATTEST_TICK_MS,
  GRANT_REATTEST_MAX_SESSIONS_PER_TICK,
  REATTEST_FLAG,
  REATTEST_IMPORT_REASON,
  reattestEnabled,
  createGrantReattest,
  attachReattest,
  bindProductionGrantReattest,
  hasProductionGrantReattest,
  noteConversationAdmitted,
};
