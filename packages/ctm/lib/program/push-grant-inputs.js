'use strict';

// The
// push-guard INPUT readers, in ONE module, so the PreToolUse push guard (lib/api/permissions.js) and
// the landing publication guard (lib/program/landing-publication-guard.js) can never disagree about
// what a lane holds. Before this, the three readers lived in lib/api/permissions.js — a route module —
// and the landing guard (a lib/program module) may not require a lib/api module (that edge is the
// wrong direction and lib/program/* is loaded on CTM's start path).
//
// MOVED VERBATIM: the bodies below are the ones lib/api/permissions.js ran (its ~lines 629 programLane,
// 678 readPushGrants, 707-731 the memoized grants surface + consumePushUse), with the one change the
// move requires: the process-wide `_deps.dbModule` a module-level closure used to read is now an
// explicit `deps.dbModule` argument, so permissions.js keeps its configured handle and the guard passes
// its own. Behaviour is otherwise byte-for-byte what it was (its own tests pin that).
//
// The claim-backed (cross-machine) read/consume stays where it belongs — lib/api/permissions.js's
// `remotePushGuardInputs` goes through the forward, which is a route-module concern. The cross-machine
// lane is a recorded follow-up: a claim-backed lane's hold is read through the
// server layer's claim forward, not here.

const { programContextFor, resolveProgramDb } = require('./membership');
const { toGrantRow, createGrantsForDbModule, standingGrantee } = require('./grants');
const { listReadyPushTargets } = require('./report');

/**
 * The session's program membership, shaped for the guard — or null (a non-program session, or no
 * program tables at all), which is what leaves every other session's decision unchanged.
 * `home` is set ONLY when the context came from an active `program_member_claims` row
 * — i.e. the lane's program lives on ANOTHER machine (`lib/program/membership.js#claimContextFor`).
 * A local membership row leaves it `''`.
 *
 * @param {string} sessionId
 * @param {{dbModule?:object|null}} [deps]
 * @returns {{isProgram:true, role:string, sessionId:string, programId:string, home:string}|null}
 */
function programLane(sessionId, deps = {}) {
  if (!sessionId) return null;
  const context = programContextFor(String(sessionId), { dbModule: deps && deps.dbModule });
  if (!context) return null;
  return {
    isProgram: true, role: context.role, sessionId: String(sessionId), programId: context.programId,
    home: String(context.home || ''),
  };
}

/** The grantee's own `git_push` rows, PLUS the caller's program's ACTIVE program-wide standing rows. A
 *  read failure is an EMPTY list — the guard reads that as "no matching grant", i.e. a denial, never
 *  an allow. */
function readPushGrants(sessionId, programId, deps = {}) {
  const db = resolveProgramDb({ dbModule: deps && deps.dbModule });
  if (!db || typeof db.prepare !== 'function' || !sessionId) return [];
  const rows = [];
  try {
    rows.push(...db.prepare("SELECT * FROM program_grants WHERE grantee_session_id = ? AND action = 'git_push'")
      .all(String(sessionId)).map(toGrantRow));
  } catch {
    // expected: no program_grants table yet (a CTM that never ran a program) — no grant can match
    return [];
  }
  // A STANDING grant's grantee is the PROGRAM (`program:<programId>`,
  // lib/program/grants.js#standingGrantee), so the per-lane read above can never return one. The
  // caller's own program's ACTIVE standing rows ride along here; push-guard still decides whether one
  // covers this push (remote + ref, the lane's READY report for the exact sha, and one spent use).
  if (programId) {
    try {
      rows.push(...db.prepare("SELECT * FROM program_grants WHERE grantee_session_id = ? AND action = 'git_push' AND state = 'active'")
        .all(standingGrantee(programId)).map(toGrantRow));
    } catch {
      // expected: same as above — no program_grants table, so no standing grant exists
      void 0;
    }
  }
  return rows;
}

// The ONE grants surface a standing use is spent through. Built from the SAME dbModule the
// reads above resolve (so the store is the module's single owner mutation and the handle is the one
// resolveProgramDb already routes), and memoized per dbModule so a burst of calls shares one instance
// rather than opening a handle per call.
let _pushGrants = null;
let _pushGrantsModule = null;

function pushGrantsSurface(dbModule) {
  if (!dbModule || typeof dbModule !== 'object') return null;
  if (_pushGrantsModule !== dbModule) {
    _pushGrants = createGrantsForDbModule(dbModule);
    _pushGrantsModule = dbModule;
  }
  return _pushGrants;
}

/** Spend exactly one use of a standing grant for this lane, recording the sha + READY report id.
 *  A missing/throwing surface answers `{ok:false}`, which push-guard reads as a DENY (fail closed). */
function consumePushUse(grant, lane, use, deps = {}) {
  const grants = pushGrantsSurface(deps && deps.dbModule);
  if (!grants || typeof grants.consumeGrant !== 'function') {
    return { ok: false, consumed_uses: 0, reason: 'store_unavailable' };
  }
  return grants.consumeGrant({
    id: grant && grant.id,
    callerSessionId: lane.sessionId,
    result: { sha: use && use.sha, report_id: use && use.report_id },
  });
}

/**
 * The three inputs `push-guard.decidePush` (and `publication-hold.decideLandingPublish`) take for a
 * LOCAL lane: its grant rows, its READY push targets, and the one-use consumer. Read SYNCHRONOUSLY, as
 * the hook path always has.
 *
 * @param {{sessionId:string, programId:string}} lane
 * @param {{dbModule?:object|null}} [deps]
 * @returns {{grants:Array, readyTargets:Array, consume:Function}}
 */
function localPushGuardInputs(lane, deps = {}) {
  return {
    grants: readPushGrants(lane.sessionId, lane.programId, deps),
    readyTargets: listReadyPushTargets(
      resolveProgramDb({ dbModule: deps && deps.dbModule }), lane.programId, { laneSessionId: lane.sessionId },
    ),
    consume: (grant, use) => consumePushUse(grant, lane, use, deps),
  };
}

module.exports = {
  programLane,
  readPushGrants,
  consumePushUse,
  localPushGuardInputs,
};
