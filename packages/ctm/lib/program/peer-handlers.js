'use strict';

// The MEMBER
// machine's half of the two-sided membership.
//
// On the machine that OWNS the adopted session there is no `program_members` row — the home keeps it
//  — so the member's own truth is a `program_member_claims` row plus the delivery inbox that
// makes a cross-machine op exactly-once. This module is the only writer of that pair:
//
//   * `program.join`    — the home's adopt saga arrives. Inbox hit ⇒ its stored answer, nothing else.
//                         Otherwise the session must be LOCAL and LIVE, must not already be a member,
//                         and then ONE transaction writes the claim, the inbox row and the
//                         `program.relay` brief the fresh TL will read.
//   * `program.release` — the home ended the lane: the claim becomes 'released' and the session is
//                         told once. Same one-transaction/inbox-dedupe shape.
//   * `program.claims_digest` — the HOME's half of the reconciler. It is the one
//                         handler here that runs on the home rather than the member: the member sends
//                         its index of claims for this home, and each ticket is answered 'active' (+
//                         newer fields), 'ended' or 'unknown'. See `digestAnswerFor`.
//
// WHY THE CHECKS ARE HERE. The home cannot see this machine's sessions (its catalog row is a list,
// not a runtime verdict), so "is this session live" is answered exactly once, by the machine that
// knows. A refusal is a RESULT (`{joined:false, code}`), not a thrown error: the home's saga
// compensates on `r.ok && !r.result.joined` and needs the code to type its 409.
//
// IDENTITY: `callCtx.callerSessionId` is the EM, attested by the hub (relay) or verified by the
// hub-bridge link (direct) — see lib/program/peer-transport.js's RELAY IDENTITY note. Nothing here
// re-derives the caller's machine, and nothing here trusts it beyond "the home says so".
//
// `productionPeerDeps()` is the ONE production bundle: the adopt path's readers and the two
// handlers wired from the same machine identity, so lib/api/programs.js and server/init/13.js
// each stay one thin line.

const { getMember, getProgramLabel } = require('./store-read');
// adopt-ended-lane: the home's stale-membership rule, imported rather than re-spelled —
// "this row is a leftover, not a membership" must mean the same thing on both sides of the pool.
const { staleMembershipReason } = require('./program-ops');
const { resolveProgramDb } = require('./membership');
const { sendToMachine } = require('./peer-transport');
// The
// `object.attest` op, and the ONE citation grammar its ≤5 cap is read from. Read-only by construction:
// the handler reads rows and signs — no store mutation, no inbox row, nothing that could be mistaken
// for authority.
const { buildRecord, signRecord, storeReaders } = require('../object-attestation');
const { REF_NOTES_MAX } = require('./reference-notes');
const { loadMemberIdentity } = require('../peer-identity');
// The two cross-machine session-ask ops. They are handlers on the
// SAME program transport, so they are spread into the same map below rather than registered apart.
const { createSessionAskPeerHandlers } = require('./session-ask-peer');
// The three session-group replication
// ops — the same precedent again. They ride the SAME closed op set (lib/program/program-op-names.js),
// so lib/program/peer-transport.js#registerProgramOps gives each its `relay.` form for free, and
// spread into the same map here. `session-group-peer.js` requires no transport, which is what makes
// "the receiver never re-sends" structural rather than a flag.
const { createSessionGroupPeerHandlers } = require('../session-group-peer');
// Remote-lane placement: the same precedent one more
// time — `program.lane_probe` rides this closed op set and spreads into this map, so a box that is not
// this machine is reached through its `relay.` form with no second transport. `createLanePeerHandlers`
// installs the probe, the launch (`program.lane_launch`) and the lifecycle op
// (`program.lane_control`).
const { createLanePeerHandlers } = require('./peer-handlers-lane');
// The repo's ONE session-status projection (lib/session-status.js#projectSessionStatus reads
// `_lifecycleState` / `_resumeAttemptState` / `_exited`). A liveness verdict phrased in raw field
// names would drift the moment a session grows another spelling of "ended".
const { projectSessionStatus } = require('../session-status');
// Owner resolver — the local
// check, the own-catalog answer, and ONE hub question on a miss. `productionPeerDeps()` binds it.
const { resolveSessionOwner } = require('./session-owner');
// The receive-side family note — one appended line when a cross-machine text names the OTHER
// build family's tools (the sender renders the text, so its tool names are not this machine's).
const { appendFamilyNote } = require('./peer-family-note');

/** The session a join/release delivery names. The home writes `target`; the older aliases are accepted
 *  so a re-sent delivery from a differently-spelled producer still resolves. */
function targetOf(args) {
  const raw = args.target !== undefined ? args.target
    : args.ctm_session_id !== undefined ? args.ctm_session_id
      : args.session_id;
  return String(raw == null ? '' : raw).trim();
}

/** "absent or exited". Absent is the caller's answer here; for a session object the verdict is
 *  the shared projection's phase — so 'parked' (still attachable, lib/session-park.js) is LIVE — with
 *  the two flat spellings ('exited'/'closed') read first, because a session handed in by a caller that
 *  never built a runtime object carries only those. */
function notLive(session) {
  if (!session || typeof session !== 'object') return true;
  const status = String(session.status == null ? '' : session.status).toLowerCase();
  if (status === 'exited' || status === 'closed') return true;
  try {
    return projectSessionStatus(session).phase === 'exited';
  } catch {
    return false; // REPORT: an unprojectable session object is not proof of an exit
  }
}

function toInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** A JSON column read that degrades to null (store-read.js's rule: a hand-edited row is not a throw). */
function safeJson(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null; // expected: a corrupt payload column is "no payload", never a throw
  }
}

/** A non-empty string, narrowed. */
function nonEmpty(value) {
  return value !== null && value !== undefined && String(value).trim() !== '';
}

/** Epoch ms → ISO, never throwing (the store's own toIso shape). */
function toIso(ms) {
  const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

/** The core handle the claims/inbox live on (the caller's, never a second one). Never throws. */
function programDb(deps) {
  try {
    const named = typeof deps.db === 'function' ? deps.db() : deps.db;
    if (named && typeof named.prepare === 'function') return named;
    return resolveProgramDb(deps);
  } catch {
    return null; // expected: no program handle resolves -> the handler answers from the store alone
  }
}

/** the answer a re-sent delivery gets. A missing table is "never applied", never a throw. */
function storedResult(db, deliveryId) {
  if (!db) return null;
  try {
    const row = db.prepare('SELECT result_json FROM program_inbox WHERE delivery_id = ?').get(deliveryId);
    if (!row) return null;
    const parsed = JSON.parse(String(row.result_json));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null; // expected: no program_inbox yet (or a corrupt row) -> treat the delivery as new
  }
}

/** The local `program_members` row, or null. Fail-soft: an unreadable table is "nothing to collide
 *  with", never a throw. */
function localMemberRow(db, sessionId) {
  try {
    return getMember(db, sessionId);
  } catch {
    return null; // expected: no program_members table -> nothing local to collide with
  }
}

/** The local ACTIVE claim row, or null. Fail-soft the same way. */
function activeClaimRow(db, sessionId) {
  try {
    return db.prepare("SELECT 1 AS found FROM program_member_claims WHERE ctm_session_id = ? AND state = 'active'").get(sessionId) || null;
  } catch {
    return null; // expected: no program_member_claims table -> no active claim
  }
}

/**
 * "no local program_members row, no active claim" — the two ways a session is already in a
 * program here. Fail-closed to "no membership": an unreadable table must not answer for one.
 *
 * adopt-ended-lane: a local row is only a MEMBERSHIP while the program and lane it names
 * are still live. A row whose program ENDED, whose ticket names NO lane, or whose lane ENDED is the same
 * leftover the home's own adopt path now takes over — `staleMembershipReason` (lib/program/
 * program-ops.js) is the ONE spelling of that rule, imported rather than copied, so both sides free
 * exactly the same rows for exactly the same reasons. The leftover is dropped through the one mutation
 * that ever ends a membership (`programMemberDelete`, the op releaseLane calls) BEFORE the claim below is
 * written, so this machine's bookkeeping matches the home's and the session is never in two programs.
 *
 * The claim half is deliberately unchanged: a claim is this machine's record of a REMOTE program's lane,
 * and there is no lane row here to read — it is ended by `program.release` and by nothing else.
 * @returns {Promise<boolean>} true when the session still is a member here
 */
async function alreadyMemberHere(db, sessionId, ownProgramId, deps) {
  if (!db) return false;
  const local = localMemberRow(db, sessionId);
  if (local) {
    const stale = staleMembershipReason(db, local, ownProgramId);
    if (!stale) return true;
    // RETHROW: a membership that cannot be dropped must not be replaced by a SECOND one for the same
    // session — the join fails loudly instead of leaving it broken in the store.
    await deps.mutate('programMemberDelete', { ctmSessionId: sessionId });
    return false;
  }
  return !!activeClaimRow(db, sessionId);
}

/**
 * The session's ACTIVE claim here, or null. This is the member machine's whole
 * membership record  — `program.deliver` requires one whose home is the caller, and the TL
 * forward reads it to learn where "home" is. Fail-closed: an unreadable table is no claim.
 */
function activeClaim(db, sessionId) {
  if (!db || !sessionId) return null;
  try {
    const row = db.prepare(`SELECT ctm_session_id, home_instance_id, program_id, ticket_id, label, lane_slug,
        member_revision FROM program_member_claims WHERE ctm_session_id = ? AND state = 'active'`).get(String(sessionId));
    if (!row) return null;
    return {
      ctmSessionId: String(row.ctm_session_id),
      homeInstanceId: String(row.home_instance_id || ''),
      programId: String(row.program_id || ''),
      ticketId: String(row.ticket_id || ''),
      label: String(row.label || ''),
      laneSlug: String(row.lane_slug || ''),
      memberRevision: Number(row.member_revision || 1),
    };
  } catch {
    return null; // expected: no program_member_claims table -> no claim, never a throw
  }
}

/** a delivery the store says it already applied is answered from the STORE's result, whatever
 *  this call computed — that stored answer is the one the earlier delivery returned. */
function dedupedResult(outcome, fallback) {
  if (outcome && outcome.deduped === true && outcome.resultJson) {
    try {
      const parsed = JSON.parse(String(outcome.resultJson));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      /* expected: an unparsable stored result falls back to the answer we computed */
    }
  }
  return fallback;
}

/**
 * `program.join` (member side).
 * @param {object} args {delivery_id, program_id, ticket_id, target, lane_slug, label, charter_repos,
 *   brief_text, home_instance_id, member_revision}
 * @param {{callerSessionId:string, machineInstanceId:string}} callCtx the hub-attested caller
 * @returns {Promise<{joined:boolean, code?:string, member_revision?:number}>}
 */
async function joinHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const deliveryId = String(a.delivery_id || '').trim();
  const target = targetOf(a);
  const now = deps.now();
  if (!deliveryId) return { joined: false, code: 'invalid_request' };
  if (!target) return { joined: false, code: 'session_not_found' };
  const programId = String(a.program_id || '').trim();
  const ticketId = String(a.ticket_id || '').trim();
  if (!programId || !ticketId) return { joined: false, code: 'invalid_request' };
  const db = programDb(deps);

  // FIRST: a delivery this machine already applied is answered from its stored result, whatever
  // has happened to the session since (a resend must never re-decide).
  const stored = storedResult(db, deliveryId);
  if (stored) return stored;

  const session = deps.getSession(target);
  if (notLive(session)) return { joined: false, code: 'session_not_live', session_id: target };
  // The joining program is the caller's own (`ownProgramId`): a local row that already names it is not
  // a transfer, so it keeps refusing — the same-program half of the rule.
  if (await alreadyMemberHere(db, target, programId, deps)) return { joined: false, code: 'already_member', session_id: target };

  const memberRevision = toInt(a.member_revision, 1) || 1;
  const result = { joined: true, member_revision: memberRevision };
  const label = String(a.label == null ? '' : a.label);
  const laneSlug = String(a.lane_slug == null ? '' : a.lane_slug);
  const briefText = String(a.brief_text == null ? '' : a.brief_text);
  const outcome = await deps.mutate('programClaimApply', {
    deliveryId,
    kind: 'program.join',
    nowMs: now,
    result,
    claim: {
      ctmSessionId: target,
      // The EM's machine, as the hub attests it — a producer that omits it named nothing, and the
      // calling machine is the honest fallback (the EM runs where the caller runs).
      homeInstanceId: String(a.home_instance_id || ctx.machineInstanceId || ''),
      programId,
      ticketId,
      label,
      laneSlug,
      charterRepos: Array.isArray(a.charter_repos) ? a.charter_repos.map((repo) => String(repo)) : [],
      memberRevision,
      joinedAtMs: now,
    },
    // the home rendered the brief; this machine only delivers it — the drain's verbatim kind
    // so the fresh TL reads the home's own words, never a re-render.
    relayEvent: { programId, targetCtmSessionId: target, text: briefText, clientMessageId: deliveryId, nextRetryAtMs: now },
  });
  // The race the pre-check above cannot win: two deliveries of the SAME id arriving together. The
  // store is the arbiter — its stored answer is the one the earlier delivery returned, and it is the
  // one the home must see.
  return dedupedResult(outcome, result);
}

/**
 * `program.deliver` (member side): the home's rendered prompt for one of ITS lanes that lives
 * here. Requires an ACTIVE claim for the target whose `home_instance_id` is the calling machine — the
 * one fact that makes the home authoritative about this session. Inbox + `program.relay` event in ONE transaction, so a re-sent delivery is its
 * stored answer.
 * @param {object} args {delivery_id, target, text}
 * @returns {Promise<{accepted:boolean, code?:string}>}
 */
async function deliverHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const deliveryId = String(a.delivery_id || '').trim();
  const target = targetOf(a);
  if (!deliveryId) return { accepted: false, code: 'invalid_request' };
  if (!target) return { accepted: false, code: 'session_not_found' };
  const db = programDb(deps);
  const stored = storedResult(db, deliveryId);
  if (stored) return stored;
  const claim = activeClaim(db, target);
  // the claim must belong to the CALLING machine. A delivery for a session that is not a
  // member here is a terminal fact, not a retry — the home's row can only be cleaned up by knowing it.
  if (!claim || String(claim.homeInstanceId || '') !== String(ctx.machineInstanceId || '')) {
    return { accepted: false, code: 'not_a_member_here' };
  }
  const now = deps.now();
  const programId = String(a.program_id || claim.programId || '');
  const result = { accepted: true };
  const outcome = await deps.mutate('programInboxApply', {
    deliveryId,
    kind: 'program.deliver',
    nowMs: now,
    result,
    relayEvent: {
      programId, targetCtmSessionId: target, text: a.text, clientMessageId: deliveryId, nextRetryAtMs: now,
    },
  });
  return dedupedResult(outcome, result);
}

/**
 * `program.notice` (member side): a plain notice to ANY local session here — no claim
 * needed, because a notice carries no authority and grants no membership. Queued as `program.relay`,
 * so the member's own drain delivers it.
 * @param {object} args {delivery_id, target, text}
 * @returns {Promise<{queued:boolean, code?:string}>}
 */
async function noticeHandler(args, _callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const deliveryId = String(a.delivery_id || '').trim();
  const target = targetOf(a);
  if (!deliveryId) return { queued: false, code: 'invalid_request' };
  if (!target) return { queued: false, code: 'session_not_found' };
  const db = programDb(deps);
  const stored = storedResult(db, deliveryId);
  if (stored) return stored;
  // "any local session". A target this machine does not know is a refusal — the notice has
  // nowhere to go, and the home must hear that rather than wait.
  if (deps.getSession(target) === null || deps.getSession(target) === undefined) {
    return { queued: false, code: 'session_not_found' };
  }
  const now = deps.now();
  const result = { queued: true };
  const outcome = await deps.mutate('programInboxApply', {
    deliveryId,
    kind: 'program.notice',
    nowMs: now,
    result,
    relayEvent: {
      programId: String(a.program_id || ''), targetCtmSessionId: target, text: a.text, clientMessageId: deliveryId, nextRetryAtMs: now,
    },
  });
  return dedupedResult(outcome, result);
}

/**
 * `program.call` (home side): a TL on another machine forwards one of its program routes here.
 * Inbox dedupe first (— the same delivery id is answered from its stored result), then the
 * route runs through `programsApi.dispatchInternal`, which is NOT reachable from HTTP and takes the
 * caller from the `callCtx` the hub attested, never from the forwarded body.
 * @param {object} args {delivery_id, method, path, query, body}
 * @returns {Promise<{status:number, payload:object}>}
 */
async function callHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  const deliveryId = String(a.delivery_id || '').trim();
  if (!deliveryId) return { status: 400, payload: { ok: false, code: 'invalid_request' } };
  const db = programDb(deps);
  const stored = storedResult(db, deliveryId);
  if (stored) return stored;
  // The home's route runner is INJECTED, never required: lib/api/programs.js requires THIS module (for
  // `productionPeerDeps`), so a require back — top-level or lazy, tools/dependency-lint.js reads both —
  // would be a cycle, and the repo's ceiling for cycles is 0. Every real machine injects it
  // (server/init/13.js, beside the other handlers); a handler set built without one cannot run a
  // forwarded route, and forbids falling back to local handling, so the delivery is REFUSED.
  const dispatch = deps.dispatchInternal;
  if (typeof dispatch !== 'function') {
    return { status: 503, payload: { ok: false, code: 'bridge_not_wired', message: 'this machine has no program route runner' } };
  }
  let answer;
  try {
    answer = await dispatch({
      method: String(a.method || ''),
      path: String(a.path || ''),
      query: a.query && typeof a.query === 'object' ? a.query : {},
      body: a.body && typeof a.body === 'object' ? a.body : {},
      callerSessionId: String(ctx.callerSessionId || ''),
      viaMachine: String(ctx.machineInstanceId || ''),
    });
  } catch (error) {
    // REPORT: a throwing dispatch is the caller's 500 with a typed code, never a rejected op — the
    // peer lane must be able to relay an answer for every delivery.
    console.error('[program-peers] program.call dispatch failed:', (error && error.message) || error);
    answer = { status: 500, payload: { ok: false, code: 'call_failed' } };
  }
  const result = {
    status: Number((answer && answer.status) || 500),
    payload: answer && answer.payload && typeof answer.payload === 'object' ? answer.payload : { ok: false, code: 'call_failed' },
  };
  const outcome = await deps.mutate('programInboxApply', { deliveryId, kind: 'program.call', nowMs: deps.now(), result });
  return dedupedResult(outcome, result);
}

/**
 * `program.release` (member side). The claim goes 'released' and the session is told once.
 * @returns {Promise<{released:boolean, code?:string}>}
 */
async function releaseHandler(args, callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const deliveryId = String(a.delivery_id || '').trim();
  const target = targetOf(a);
  if (!deliveryId) return { released: false, code: 'invalid_request' };
  if (!target) return { released: false, code: 'session_not_found' };
  const outcome = await deps.mutate('programClaimRelease', {
    deliveryId,
    sessionId: target,
    programId: String(a.program_id || ''),
    text: String(a.text == null ? '' : a.text),
    nowMs: deps.now(),
  });
  return { released: true, deduped: !!(outcome && outcome.deduped) };
}

/**
 * The HOME's answer for ONE ticket of a claims digest. Three facts, in this order:
 *
 *   1. no such lane here → 'unknown' (this machine cannot vouch for a ticket it never wrote);
 *   2. the lane has ENDED (`ended_json`) → 'ended' — the member must drop the claim;
 *   3. otherwise 'active', with the newer fields when this machine's revision is ahead of the one the
 *      member reports, or when the FIELDS drifted under an equal revision.
 *
 * WHY (3) ALSO COMPARES FIELDS. bumps `member_revision` "when label/charter repos/slug/
 * ended change" — but the LABEL is session title, read from `ctm_sessions` when shown
 * (lib/program/store-read.js#programLabel). Nothing on the EM's rename door knows it has to bump a
 * lane revision, and no program write happens at all when the EM's session is renamed. The digest is
 * therefore the one place that can notice: the member reports what it was last told, this machine
 * compares it with what is true NOW, and when they differ it bumps the lane's revision in the same
 * round trip (durable — the lane row carries the new revision for the next reader) and answers with
 * revision + 1 and the current fields. The member's own claim row is the durable record of what it was
 * told, so no new column and no second writer on the rename door is needed.
 */
function digestAnswerFor(db, lane, entry, at) {
  const ticketId = String(lane.ticket_id);
  const ended = safeJson(lane.ended_json);
  if (ended) return { ticket_id: ticketId, state: 'ended' };
  const fields = {
    label: getProgramLabel(db, lane.program_id),
    lane_slug: String(lane.slug == null ? '' : lane.slug),
    charter_repos: charterReposOf(db, lane.program_id),
  };
  const mine = toInt(lane.member_revision, 1) || 1;
  const theirs = toInt(entry && entry.member_revision, 0);
  if (theirs > mine) {
    // The member is AHEAD of this machine, which only a restored/rewound database explains. Answer with
    // this machine's own revision and fields: the member applies a strictly higher revision only, so
    // this is a no-op there rather than a silent rollback (never take a claim away on a guess).
    return { ticket_id: ticketId, state: 'active', member_revision: mine };
  }
  if (theirs < mine) return { ticket_id: ticketId, state: 'active', member_revision: mine, ...fields };
  // Equal revision: the only way to be behind is a field that changed without a bump (the label above).
  if (!drifted(entry, fields)) return { ticket_id: ticketId, state: 'active' };
  return { ticket_id: ticketId, state: 'active', member_revision: mine + 1, ...fields, bumped: true, at };
}

/** True when the member's reported fields differ from this machine's own. Compared in a stable order so the answer is
 *  deterministic; a field the member did not report at all is NOT a difference (an older producer). */
function drifted(entry, fields) {
  const reported = entry && typeof entry === 'object' ? entry : {};
  if (reported.label !== undefined && String(reported.label) !== fields.label) return true;
  if (reported.lane_slug !== undefined && String(reported.lane_slug) !== fields.lane_slug) return true;
  if (Array.isArray(reported.charter_repos)) {
    const theirs = reported.charter_repos.map((repo) => String(repo));
    if (theirs.length !== fields.charter_repos.length) return true;
    if (theirs.some((repo, index) => repo !== fields.charter_repos[index])) return true;
  }
  return false;
}

/** The program's declared repo roots, in charter order (the same read lib/program/program-ops.js
 *  #charterRoots makes — duplicated here rather than required, because program-ops.js requires THIS
 *  module's siblings and a require back would close a cycle). */
function charterReposOf(db, programId) {
  try {
    const row = db.prepare('SELECT charter_json FROM programs WHERE id = ?').get(String(programId));
    const charter = safeJson(row && row.charter_json);
    const repos = charter && Array.isArray(charter.repos) ? charter.repos : [];
    const roots = [];
    for (const repo of repos) {
      const root = repo && typeof repo === 'object' ? String(repo.root == null ? '' : repo.root).trim() : '';
      if (root && !roots.includes(root)) roots.push(root);
    }
    return roots;
  } catch {
    return []; // expected: no programs table -> no repos to report, never a throw
  }
}

/**
 * `program.claims_digest` (HOME side): one request per home, carrying the member's whole index of
 * claims for that home. The answer is per ticket and never throws — a lane this machine cannot read is
 * 'unknown', which the member reads as "drop".
 *
 * IDENTITY: the caller is a TL of this home (hub-attested, see lib/program/peer-transport.js's RELAY
 * IDENTITY note). The op carries no authority — it can only READ facts about lanes this machine already
 * owns — so the only check is that the frame was addressed to THIS machine (`args.home`).
 * @param {object} args {home, entries:[{ticket_id, member_revision, label, lane_slug, charter_repos}]}
 * @returns {Promise<{home:string, answers:Array<object>, refused?:string}>}
 */
async function claimsDigestHandler(args, _callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const db = programDb(deps);
  const home = String(a.home == null ? '' : a.home);
  const entries = Array.isArray(a.entries) ? a.entries : [];
  const self = selfInstanceId();
  // A digest addressed to a machine that is not this one is a routing error, not a fact about the
  // claims: answer NOTHING, so the member keeps every claim instead of dropping them on a
  // mis-route. Only checked when both sides are known (identity is '' before the DB is open).
  if (home && self && home !== self) return { home: self, answers: [], refused: 'wrong_home' };
  const at = deps.now();
  const answers = [];
  for (const entry of entries) {
    const ticketId = String((entry && entry.ticket_id) || '').trim();
    if (!ticketId) continue;
    let lane = null;
    try {
      lane = db ? db.prepare('SELECT * FROM program_lanes WHERE ticket_id = ?').get(ticketId) : null;
    } catch {
      lane = null; // expected: no program_lanes table -> nothing here to answer about
    }
    // a lane whose machine is THIS machine (or unset) is not a remote membership — a claim for it
    // cannot be this machine's to answer, so it is 'unknown' rather than an invented 'active'.
    if (!lane || !nonEmpty(lane.machine_id)) {
      answers.push({ ticket_id: ticketId, state: 'unknown' });
      continue;
    }
    answers.push(digestAnswerFor(db, lane, entry, at));
  }
  // The bump is a WRITE and therefore goes through the ONE owner mutation, never a bare statement
  // (the store owns every program write; this handler is just a caller of it).
  for (const answer of answers) {
    if (answer.bumped !== true) continue;
    try {
      await deps.mutate('programLaneMemberRevisionBump', { ticketId: answer.ticket_id, updatedAt: toIso(answer.at) });
    } catch (error) {
      // REPORT: the drift is level-triggered — the member's next digest reports the same stale fields
      // and this machine tries the bump again — so a failed bump is not worth failing the answer over.
      console.error('[program-peers] claims digest revision bump failed:', (error && error.message) || error);
    }
  }
  return { home: self || home, answers };
}

/**
 * The peer ops' agent-destined text fields — the text a SENDER rendered and a LOCAL agent is
 * about to read. `brief_text` (program.join), `text` (program.deliver / program.notice /
 * program.release), `question` (ask.deliver) and `answer` (ask.settle) are the whole list; every other
 * argument of every op is left exactly as it arrived.
 */
const PEER_TEXT_FIELDS = Object.freeze(['brief_text', 'text', 'question', 'answer']);

/**
 * The receive-side family note. The text arrived from ANOTHER machine — the call frame is the
 * proof (`callCtx.machineInstanceId`, hub-attested) — so a tool it names in the OTHER build family's
 * spelling is a tool this machine does not serve: ONE line is APPENDED to each agent-destined field
 * that names one (lib/program/peer-family-note.js). Nothing is rewritten, and a payload with nothing
 * to note comes back as the SAME object, uncopied, so ordinary traffic and every local producer stay
 * byte-identical.
 *
 * The frame's machine is stamped on the payload (`from_machine_instance_id`) exactly when a note was
 * added, so the machine that rendered the text travels with it. No consumer validates these payloads'
 * shape: every handler reads named fields and ignores the rest, lib/hub-bridge.js#runLocalOp passes
 * `args` through verbatim, and lib/hub-bridge-access.js only DIGESTS the args for its audit row
 * (compare: nothing).
 *
 * @param {object} args the op payload as it arrived
 * @param {{machineInstanceId?:string}} callCtx the hub-attested call frame
 * @returns {object} the same payload, or a copy with the noted fields (and the machine stamp)
 */
function notePeerPayload(args, callCtx) {
  const a = args && typeof args === 'object' ? args : {};
  const machineInstanceId = String((callCtx && callCtx.machineInstanceId) || '');
  let noted = null;
  for (const field of PEER_TEXT_FIELDS) {
    if (typeof a[field] !== 'string') continue;
    const text = appendFamilyNote(a[field]);
    if (text === a[field]) continue;
    if (!noted) noted = { ...a };
    noted[field] = text;
  }
  if (!noted) return a;
  if (machineInstanceId) noted.from_machine_instance_id = machineInstanceId;
  return noted;
}

/**
 * The handler set both ends of a program install on the op registry. `deps`:
 * @param {{mutate:Function, getSession:Function, db?:object|Function, dbModule?:object, now?:Function}} deps
 *   `mutate(op, args)` is the ONE owner mutation (lib/storage/program-store.js#mutate — a promise in
 *   production, resolved by the DB-owner worker); `getSession(id)` is the server's own reader
 *   (server-state) and is the liveness verdict asks for.
 * @returns {Record<string, Function>} handler map for lib/program/peer-transport.js#registerProgramOps
 */
function createProgramPeerHandlers(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const resolved = {
    ...deps,
    now: () => toInt(now(), Date.now()),
    mutate: typeof deps.mutate === 'function' ? deps.mutate : () => { throw new TypeError('program/peer-handlers: deps.mutate is required'); },
    getSession: typeof deps.getSession === 'function' ? deps.getSession : () => null,
  };
  const handlers = {
    // The cross-machine session ask. Both handlers are the same
    // op-registry shape as the six program ops, and share this machine's resolveTarget readers.
    ...createSessionAskPeerHandlers({
      ...resolved,
      db: resolved.db,
      getSession: resolved.getSession,
      selfInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : selfInstanceId,
      machineDisplayName: typeof deps.machineDisplayName === 'function' ? deps.machineDisplayName : machineDisplayName,
      askProgramId: deps.askProgramId,
      // The trust anchor the two ask handlers verify a stapled record against.
      memberKeyFor: typeof deps.memberKeyFor === 'function' ? deps.memberKeyFor : memberKeyFor,
    }),
    // The home's half of the object fetch. Read-only, and the SAME reader set /
    // identity seam the two ask handlers use — one machine, one answer about its own rows.
    'object.attest': (args, callCtx) => objectAttestHandler(args, callCtx, resolved),
    // The box
    // half — `program.lane_probe` (this box's placement facts, built by lib/program/lane-machine-facts.js,
    // the SAME builder the local candidate uses), `program.lane_launch` (cut the worktree and
    // launch the session for a home elsewhere) and `program.lane_control` (the lifecycle op): all three
    // are installed by `createLanePeerHandlers`.
    // `selfInstanceId` is the box's own id — the key the home addresses it by.
    ...createLanePeerHandlers({
      ...resolved,
      selfInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : selfInstanceId,
    }),
    // The session-group replication trio. `store` is this process's
    // session-group replica (lib/session-group-stamp.js#groupStore — the SAME singleton the HTTP write
    // path and the wire stamp hold), `closeSession` is the ONE owner close
    // (server/parts/39-handle-kill.js#handleKillAsync), and `getSession` is the liveness verdict. A
    // handler set built without a `store` still answers through that singleton; one built without a
    // `closeSession` refuses a close with `close_unavailable` rather than reporting a kill it never ran.
    ...createSessionGroupPeerHandlers({
      ...resolved,
      getSession: resolved.getSession,
      closeSession: deps.closeSession,
      selfInstanceId: typeof deps.selfInstanceId === 'function' ? deps.selfInstanceId : selfInstanceId,
    }),
    'program.join': (args, callCtx) => joinHandler(args, callCtx, resolved),
    'program.release': (args, callCtx) => releaseHandler(args, callCtx, resolved),
    // The member-side delivery pair and the home-side TL call.
    'program.deliver': (args, callCtx) => deliverHandler(args, callCtx, resolved),
    'program.notice': (args, callCtx) => noticeHandler(args, callCtx, resolved),
    'program.call': (args, callCtx) => callHandler(args, callCtx, resolved),
    // The home's half of the reconciler — the per-ticket answer that turns a
    // member's index of claims into "newer fields", "ended" or "unknown".
    'program.claims_digest': (args, callCtx) => claimsDigestHandler(args, callCtx, resolved),
  };
  // EVERY peer op's payload passes the receive-side family note first — the one point where a
  // cross-machine text is known to have arrived from another machine and is about to reach a local
  // agent. The handlers themselves are unchanged, so nothing else about an op moves.
  const noted = {};
  for (const [op, handler] of Object.entries(handlers)) {
    noted[op] = (args, callCtx) => handler(notePeerPayload(args, callCtx), callCtx);
  }
  return noted;
}

/** This machine's own pool instance id, or ''. Never throws (identity is not ready pre-DB-open). */
function selfInstanceId() {
  try {
    const identity = require('../instance-identity-access').getInstanceIdentity({ required: false });
    return String((identity && identity.instanceId) || '');
  } catch {
    return ''; // expected: no identity yet -> '' (the adopt path still names its lane and its target)
  }
}

/**
 * the display name of a machine this one knows, or ''. Names are for people and the instance id
 * is the key — this reader exists ONLY to render the origin machine on a remote ask's envelope
 * (`<title> on <name>`, lib/program/session-ask-peer.js#fromTitleFor), never to make a decision.
 * Never throws: an unknown machine renders as the title alone.
 *
 * This used to call
 * `listMachines({})` with NO db, and `_rows()` then answered `[]`, so every caller got `''` — a dead
 * reader. It now goes through the ONE label helper, which reads the registry with the process db and
 * maps the id through `canonicalMachineId` first (a renamed machine renders as its successor).
 */
function machineDisplayName(machineInstanceId) {
  const wanted = String(machineInstanceId || '');
  if (!wanted) return '';
  try {
    return require('../machine-owner-label').machineOwnerName(wanted, { fallback: '' });
  } catch {
    return ''; // expected: no registry in this process -> the title stands alone
  }
}

/**
 * The member key this machine PINS for one machine — the trust anchor an incoming
 * `ref_attestations` entry is verified against. The same read lib/hub-bridge-peer.js:449-475 makes of
 * `machines.peer_json.memberKey` (through the registry view's `peer` block), narrowed to an ENABLED row:
 * a disabled row is not a member this machine should keep trusting. `''` means "no pinned key", which
 * lib/object-attestation.js#verifyEntry types as `no_pinned_key` — never a silent pass. Never throws.
 */
function memberKeyFor(machineInstanceId) {
  const wanted = String(machineInstanceId || '');
  if (!wanted) return '';
  try {
    const listed = require('../machine-registry').listMachines({});
    const row = (listed && Array.isArray(listed.machines) ? listed.machines : [])
      .find((machine) => String(machine.instanceId || '') === wanted);
    if (!row || row.enabled === false) return '';
    return String((row.peer && row.peer.memberKey) || '');
  } catch {
    return ''; // expected: no registry in this process -> no anchor -> `no_pinned_key`, never a pass
  }
}

/**
 * `object.attest` (HOME side): a member machine that does not hold a cited id asks the
 * machine that homes its program for the origin's own record. This machine answers with records signed
 * by ITS member key — the caller passes them through untouched, and the eventual reader verifies them
 * against the key it pins for `record.origin`.
 *
 * READ-ONLY: it reads rows and signs; no store mutation, no inbox row, no
 * authority of any kind. At most REF_NOTES_MAX ids, one entry per id, `not_found` records for misses —
 * an id the home does not hold is ANSWERED, not refused, because the home's own signed "I do not hold
 * it" is the only thing that lets a reader print as "not found".
 *
 * @param {{ids?:string[], ask_id?:string, purpose?:string}} args
 * @returns {Promise<{ok:true, attestations:Array<{record:object,sig:string}>}|{ok:false, code:string}>}
 */
async function objectAttestHandler(args, _callCtx, deps) {
  const a = args && typeof args === 'object' ? args : {};
  const ids = (Array.isArray(a.ids) ? a.ids : [])
    .slice(0, REF_NOTES_MAX)
    .map((id) => String(id === undefined || id === null ? '' : id))
    .filter(Boolean);
  if (!ids.length) return { ok: false, code: 'invalid_request' };
  const at = deps.now();
  const readers = storeReaders({ db: () => programDb(deps), store: deps.mutate, now: () => at });
  const self = String(deps.selfInstanceId ? deps.selfInstanceId() : selfInstanceId());
  // The identity is read ONCE per op (and injectable), so a test can hold three machines with three
  // keys in one process — the same seam `machineDisplayName` and `selfInstanceId` already have.
  const identity = deps.identity || loadMemberIdentity();
  const attestations = [];
  for (const id of ids) {
    const record = buildRecord(id, {
      readers,
      selfInstanceId: self,
      askId: String(a.ask_id === undefined || a.ask_id === null ? '' : a.ask_id),
      purpose: String(a.purpose === undefined || a.purpose === null ? '' : a.purpose),
      now: at,
    });
    if (!record) continue; // neither a ruling nor a grant id: no entry at all
    const signed = signRecord(record, { identity });
    if (signed) attestations.push(signed);
  }
  return { ok: true, attestations };
}

/** The connected machines that hold a control link to us — a DIRECT program op is addressed to one of
 *  these (lib/hub-bridge-box.js#_selectAndSend matches `machine` against exactly this list). */
function directLinkFor(machineInstanceId) {
  try {
    const wanted = String(machineInstanceId || '');
    return require('../hub-bridge-box').listHubs().some((hub) => String(hub.hubInstanceId || '') === wanted);
  } catch {
    return false; // expected: no box lane wired -> nothing is dialled directly from here
  }
}

/** a pool member this machine may adopt on — the pool secret's membership AND 'always' trust. */
function machineInPool(machineInstanceId) {
  try {
    const pool = require('../machine-pool').getMachinePool();
    if (!pool || typeof pool.isMember !== 'function' || pool.hasPool() !== true) return false;
    if (pool.isMember(machineInstanceId) !== true) return false;
    return require('../hub-bridge-access').trustFor(machineInstanceId) === 'always';
  } catch {
    return false; // expected: no pool file / no trust file -> not a member this EM knows
  }
}

/** The catalog row a box listed for one of its sessions (its status is the liveness
 *  verdict the home can read without waking the machine). Null when it has never listed it. */
function mirrorRowFor(machineInstanceId, ctmSessionId) {
  try {
    const entry = require('../remote-machine-catalog').catalogFor(machineInstanceId);
    const row = entry && entry.byId ? entry.byId.get(String(ctmSessionId)) : null;
    return row || null;
  } catch {
    return null; // expected: no catalog for that machine -> the session is not proven live
  }
}

/**
 * The production bundle: every reader the peer ops need, resolved lazily so requiring this module boots
 * nothing. lib/api/programs.js spreads it into `programOpsDeps()` (the adopt path) and
 * server/init/13.js builds the handlers from the same identity.
 */
function productionPeerDeps() {
  return {
    selfInstanceId,
    machineDisplayName,
    directLinkFor,
    machineInPool,
    mirrorRowFor,
    getMirrorSessionMachine: (id) => require('../remote-machine-catalog').getMirrorSessionMachine(id),
    hubBridgeBox: require('../hub-bridge-box'),
    sendToMachine: (req) => sendToMachine(req, { hubBridgeBox: require('../hub-bridge-box') }),
    // The owner resolver the
    // three id-taking doors (adopt, ask, watch) share. The readers are the SAME production bundle the
    // adopt saga branches on; `extra` wins, so a caller adds what only it holds — `sessionExists` (the
    // local-session truth is a core-db row, and only the layer holding the handle can answer it) and
    // the EM's own `callerSessionId`.
    resolveSessionOwner: (id, extra = {}) => resolveSessionOwner(id, { ...sessionOwnerReaders(), ...extra }),
  };
}

/** The resolver's production readers — exactly the readers `productionPeerDeps()` already exposes. */
function sessionOwnerReaders() {
  return {
    selfInstanceId,
    getMirrorSessionMachine: (id) => require('../remote-machine-catalog').getMirrorSessionMachine(id),
    mirrorRowFor,
    hubBridgeBox: require('../hub-bridge-box'),
    poolEnabled: () => require('./pool-flag').programPoolEnabled(),
  };
}

module.exports = {
  createProgramPeerHandlers,
  productionPeerDeps,
  selfInstanceId,
  // Both readers the drain-side wiring needs — the display name every sentence
  // about a remote origin prints, and the pinned member key a top-level caller can anchor on. Exported
  // so lib/program/events-wiring.js reaches ONE implementation instead of a second registry read.
  machineDisplayName,
  memberKeyFor,
  directLinkFor,
  machineInPool,
  mirrorRowFor,
  // The claim reader the TL forward and the push-guard forward both read through, so
  // "this session is a member of that program on this machine" has one implementation.
  activeClaim,
  // The receive-side family note applied to one incoming payload — exported so the boundary
  // rule (and its no-copy/no-mutation promise) is testable without a transport.
  notePeerPayload,
};
