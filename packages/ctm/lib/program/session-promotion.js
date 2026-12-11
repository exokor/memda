'use strict';

// PROMOTION — a session that creates or drives
// another session becomes a real program EM, in place, and the target is adopted into it.
//
// THE STANDING DESIGN RULE: automatic in-place promotion is on by default, and every session
// the new EM creates or drives is followed up — the program view must show the structure of the
// sessions it leads.
// `AUTO_PROMOTE_ENABLED` defaults ON in source, is read
// through the ONE flag parser (`lib/env-flags.js#boolFlag`, so tools/flag-lint.js passes — never a raw
// `process.env` read), and only `CTM_SA_AUTO_PROMOTE=0` turns it off. This AMENDS the "detection only
// suggests" to "detection promotes, and says so in one line".
//
// THREE PIECES, each independently testable
//
// promotionDecision({caller, target, link}) PURE. The table: ten reasons -> one action.
// onSessionLink(link, deps) EFFECTFUL. startProgram / adoptSession, then ONE
// program event, idempotent per (caller, target).
// promotionNoticesFor(dbModule, target) The notice carrier: the caller's OWN next hook
// response is handed the promotion rows it is owed
// once per event id, and they are settled delivered.
// laneCreateProgramId / recordLaneCreateDoorLink the SANCTIONED DOOR. A
// `memda_program_lane_create` with no program_id from a
// non-member, non-worker caller promotes the caller first
//                                                (signal `lane_create`) and then creates the lane; the
//                                                ledger row for the new lane and the EM's one
//                                                `program.promoted` event are written by the second call.
//
// WHY THIS FILE OWNS NO STORE OF ITS OWN. Every read and write goes through deps the boot wiring
// injects (`server/init/03.js`), so this module requires no `db.js`, no api router and no program
// store: the same "I/O only through injected deps" rule lib/program/lane-create.js follows, which is
// what keeps tools/test-reach-lint.js's hub ceiling intact.
//
// A LISTENER FAULT IS NEVER THROWN INTO THE WS PATH. `lib/session-links.js#setOnLinkRecorded` runs the
// listener as a SIDE path: a throw (or a rejected promise) is REPORTED and swallowed there, and this
// module reports its own faults the same way — a refused promotion (`already_member`,
// `machine_unreachable`) is REPORTED in the event payload and in the notice, never raised.

const { boolFlag } = require('../env-flags');

// --- the standing consent -------------------------------------------------------------------

const AUTO_PROMOTE_FLAG = 'CTM_SA_AUTO_PROMOTE';

/**
 * Is automatic in-place promotion on? Default ON in source; only `0`/`false`/`no`/`off` (the
 * one parser's falsy set) turns it off. Read through `lib/env-flags.js`, never `process.env` directly.
 * @returns {boolean}
 */
function AUTO_PROMOTE_ENABLED() {
  return boolFlag(AUTO_PROMOTE_FLAG, true);
}

/** The standing design rule. `text` is the one-line rule every notice repeats. */
const RULING = Object.freeze({
  id: 'promotion_default',
  text: 'A session that creates or drives another becomes its program EM',
});

// The three doors a lane is reached through and the one sentence every notice ends on.
const LANE_DOORS = Object.freeze([
  'memda_program_lane_message (work)',
  'memda_program_lane_key (dialog keys)',
  'memda_program_lane_approval (approvals)',
]);
const RAW_WS_REFUSED = 'Raw WebSocket input to a lane is refused.';

// The two event kinds this module writes and the carrier claims. `program.promoted` is a caller that
// became an EM; `program.auto_adopted` is an existing EM adopting the target it drove.
const EVENTS = Object.freeze({ promoted: 'program.promoted', adopted: 'program.auto_adopted' });
const PROMOTION_KINDS = Object.freeze([EVENTS.promoted, EVENTS.adopted]);

// The SAME 24 h hold the ride carrier uses (lib/program/events.js#RIDE_HOLD_MS), so the
// ordinary drain never wakes a session for a promotion row — it reaches the EM on its own next hook.
const PROMOTION_HOLD_MS = 24 * 60 * 60 * 1000;
const LEASE_OWNER = 'session-promotion';
const LEASE_MS = 60_000;
const NOTICE_MAX = 5;
const NOTICE_OVERFLOW = 'promotion_notice_overflow';
const SLUG_RE = /^[a-z][a-z0-9-]{1,23}$/;

// The three lane.reasons the pure table can answer. 'notice' and 'none' both do nothing effectful;
// the wording ("link only, plus a notice") is the message a worker/TL caller gets from
// the ordinary program surfaces, not a second event this module writes.
const ACTIONS = Object.freeze({ promote: 'promote', adopt: 'adopt', notice: 'notice', none: 'none' });

// --- the pure decision table -----------------------------------------------------------------

function _id(value) {
  return value == null ? '' : String(value).trim();
}

function callerIdOf(caller) {
  return caller ? _id(caller.sessionId || caller.ctmSessionId) : '';
}

function targetIdOf(target, link) {
  // `link` is the camelCase listener payload lib/session-links.js#_listenerPayload builds — the ONE
  // shape this seam speaks. The old snake_case alias (`link.target_ctm_session_id`) is gone: it papered
  // over the seam handing a raw sqlite row to a reader keyed on camelCase, which is what silently made
  // every promotion `unattributed` until the store was fixed to translate.
  const fromTarget = target ? _id(target.sessionId || target.ctmSessionId) : '';
  return fromTarget || _id(link && link.targetSessionId);
}

/**
 * PURE: the promotion decision for one `session_links` row. `caller`/`target` are FACT objects
 * (the readers' output), not ids, so the table is asserted directly
 *
 *   caller  {sessionId, isWorker, memberRole, programId} | null   (null = unattributed)
 *   target  {sessionId, isMember, parentSessionId}       | null
 *   link    the session_links row ({via, kind, callerSessionId, targetSessionId})
 *
 * Precedence is deliberate and documented: the flag and the caller's existence short-circuit first
 * then the four "the target must NOT be adopted" exclusions (self, own worker, member of any
 * program, and an ask — "asking another session a question is not managing it"), then the caller's own
 * role. The four reasons names that not even a member caller can promote on are the 'none' rows.
 *
 * @returns {{action: 'promote'|'adopt'|'notice'|'none', reason: string}}
 */
function promotionDecision({ caller, target, link, enabled } = {}) {
  const on = enabled === undefined ? AUTO_PROMOTE_ENABLED() : enabled === true;
  if (!on) return { action: ACTIONS.none, reason: 'disabled' };
  const callerId = callerIdOf(caller);
  if (!callerId) return { action: ACTIONS.none, reason: 'unattributed' };
  if (_id(link && link.via) === 'session_ask') return { action: ACTIONS.none, reason: 'ask' };
  const targetId = targetIdOf(target, link);
  if (targetId && targetId === callerId) return { action: ACTIONS.none, reason: 'self' };
  const parent = target ? _id(target.parentSessionId || target.parent_ctm_session_id) : '';
  if (parent && parent === callerId) return { action: ACTIONS.none, reason: 'own_worker' };
  if (target && target.isMember) return { action: ACTIONS.none, reason: 'target_member' };
  if (caller && caller.isWorker) return { action: ACTIONS.notice, reason: 'worker' };
  const role = caller ? _id(caller.memberRole) : '';
  if (role === 'tl') return { action: ACTIONS.notice, reason: 'tl' };
  if (role === 'em') return { action: ACTIONS.adopt, reason: 'em' };
  return { action: ACTIONS.promote, reason: 'non_member' };
}

// --- derived adopt args ------------------------------------------------------------------

/** Lowercase, non-alphanumerics to `-`, trimmed to the lane SLUG_RE, or '' when nothing valid remains. */
function slugifyTitle(title) {
  const base = String(title == null ? '' : title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
  return SLUG_RE.test(base) ? base : '';
}

/** `lane_slug` = the slugified target title, else `lane-<first 8 of the target id>`. */
function laneSlugFor(target, deps) {
  const title = typeof deps.sessionTitle === 'function' ? deps.sessionTitle(target.sessionId) : '';
  const slug = slugifyTitle(title);
  if (slug) return slug;
  const id = String(target.sessionId || '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return `lane-${(id || 'session').slice(0, 8)}`;
}

/**
 * The adopt arguments mandates. `scope_md` is the one line the adopted session reads about how
 * it got here, and it names the rule the promotion rests on.
 */
function derivedAdoptArgs({ caller, target, deps = {} }) {
  const callerTitle = (typeof deps.sessionTitle === 'function' ? deps.sessionTitle(caller.sessionId) : '') || caller.sessionId;
  return {
    lane_slug: laneSlugFor(target, deps),
    lane_class: 'implementation',
    scope_md: `Adopted automatically: ${callerTitle} created/drove this session (owner ruling ${RULING.id}).`,
  };
}

// --- facts (the readers the pure table consumes) ---------------------------------------------------

function defaultGetMember(db, ctmSessionId) {
  return require('./store-read').getMember(db, ctmSessionId);
}

function defaultSessionIsWorker(db, ctmSessionId) {
  if (!db || typeof db.prepare !== 'function' || !ctmSessionId) return false;
  try {
    return Boolean(db.prepare('SELECT 1 FROM worker_sessions WHERE ctm_session_id = ?').get(_id(ctmSessionId)));
  } catch {
    return false; // expected: no worker_sessions table — nothing is a delegated worker
  }
}

function defaultSessionParentOf(db, ctmSessionId) {
  if (!db || typeof db.prepare !== 'function' || !ctmSessionId) return '';
  try {
    const row = db.prepare('SELECT parent_ctm_session_id FROM worker_sessions WHERE ctm_session_id = ?').get(_id(ctmSessionId));
    return row ? _id(row.parent_ctm_session_id) : '';
  } catch {
    return ''; // expected: no worker_sessions table — no worker parent to nest under
  }
}

function callerFacts(link, deps) {
  const sessionId = _id(link && link.callerSessionId);
  if (!sessionId) return null;
  const db = deps.db;
  let member = null;
  try {
    member = (typeof deps.getMember === 'function' ? deps.getMember : defaultGetMember)(db, sessionId);
  } catch {
    member = null; // expected: an unreadable membership row means "no member", the promote path
  }
  const isWorker = typeof deps.sessionIsWorker === 'function'
    ? deps.sessionIsWorker(sessionId) === true
    : defaultSessionIsWorker(db, sessionId);
  return {
    sessionId,
    isWorker,
    memberRole: member ? _id(member.role) : '',
    programId: member ? _id(member.programId || member.program_id) : '',
  };
}

function targetFacts(link, deps) {
  const sessionId = _id(link && link.targetSessionId);
  if (!sessionId) return null;
  const db = deps.db;
  let member = null;
  try {
    member = (typeof deps.getMember === 'function' ? deps.getMember : defaultGetMember)(db, sessionId);
  } catch {
    member = null; // expected: an unreadable membership row means "not a member"
  }
  return {
    sessionId,
    isMember: Boolean(member),
    parentSessionId: typeof deps.sessionParentOf === 'function' ? _id(deps.sessionParentOf(sessionId)) : defaultSessionParentOf(db, sessionId),
  };
}

// --- the effectful step ----------------------------------------------------------------

function _report(deps, label, error) {
  const detail = String((error && error.message) || error || label).slice(0, 300);
  const line = `[session-promotion] ${label}: ${detail}`;
  if (typeof deps.report === 'function') deps.report(label, error);
  else console.warn(line);
}

/**
 * One in-flight promotion per caller session id. A single turn can record TWO links for the same caller
 * back to back — the `spawn` link (it created the target) and the `drive` link (it then sent input) —
 * and each fires this listener. Idempotence per (caller, target) does NOT cover that: the two links have
 * different targets, and both `inserted:true`, so both would take the `promote` branch and mint a SECOND
 * program for one EM. Chaining each caller's runs makes the second wait for the first and then re-read
 * membership, by which point the caller is already an EM and the decision is `adopt`, not `promote`.
 */
const _IN_FLIGHT = new Map();

/**
 * Run one promotion/adoption for a recorded link. Idempotent per (caller, target): a bump of
 * an existing link (`inserted:false`) is a no-op, and a target that is already a member of ANY program
 * resolves to `target_member`/`none` before any write — so a second link for the same pair writes no
 * second event. Two links for the same CALLER are serialized (see `_IN_FLIGHT`) so one caller
 * gets one program.
 *
 * The work is DEFERRED one macrotask: this listener runs on the core owner-write thread that recorded
 * the link (lib/session-links.js#recordSessionLinkRouted), and `startProgram`/`adoptSession` enqueue
 * their own owner writes. Yielding first keeps the recorder's critical section from re-entering the
 * owner-write queue synchronously, and the caller's promise still resolves with the outcome.
 *
 * @param {object} link the session_links listener payload (with `inserted`, camelCase)
 * @param {object} deps injected: db, startProgram, adoptSession, programDeps|programDepsFn, enqueueEvent,
 *   now, report, enabled, sessionTitle, getMember, sessionIsWorker, sessionParentOf
 * @returns {Promise<object>} the decision plus what happened, never throwing
 */
function onSessionLink(link, deps = {}) {
  const callerSessionId = _id(link && link.callerSessionId);
  const previous = callerSessionId ? _IN_FLIGHT.get(callerSessionId) : null;
  const run = Promise.resolve(previous)
    .catch(() => undefined) // a faulted predecessor must never block its successor
    .then(() => new Promise((resolve) => { setImmediate(() => resolve(_runPromotion(link, deps))); }))
    .catch((error) => {
      // REPORT: a promotion fault is a side path — the link is already recorded, and the WS create/
      // input frame that recorded it must never see this rejection.
      _report(deps, 'promotion failed', error);
      return { action: 'none', reason: 'error', error: String((error && error.message) || error) };
    });
  if (callerSessionId) {
    _IN_FLIGHT.set(callerSessionId, run);
    run.then(() => { if (_IN_FLIGHT.get(callerSessionId) === run) _IN_FLIGHT.delete(callerSessionId); });
  }
  return run;
}

async function _runPromotion(link, deps) {
  if (!link || link.inserted === false) return { action: 'none', reason: 'duplicate' };
  const caller = callerFacts(link, deps);
  const target = targetFacts(link, deps);
  const decision = promotionDecision({ caller, target, link, enabled: deps.enabled });
  if (decision.action !== ACTIONS.promote && decision.action !== ACTIONS.adopt) return { ...decision, program_id: null, event_id: null };
  const programDeps = typeof deps.programDepsFn === 'function' ? deps.programDepsFn() : (deps.programDeps || {});
  const adoptArgs = derivedAdoptArgs({ caller, target, deps });
  let programId = decision.action === ACTIONS.adopt ? caller.programId : null;
  let adopted = null;
  let refused = null;
  try {
    if (decision.action === ACTIONS.promote) programId = await _promote(caller, target, link, adoptArgs, deps, programDeps);
    adopted = await _adopt(caller, target, adoptArgs, deps, programDeps);
  } catch (error) {
    // REPORT: a refusal (already_member, machine_unreachable, …) is recorded in the payload and the
    // notice below, never raised into the caller that recorded the link.
    refused = { code: _id((error && error.code) || 'promotion_failed'), message: String((error && error.message) || error).slice(0, 300) };
    _report(deps, `promotion refused (${refused.code})`, error);
  }
  const kind = decision.action === ACTIONS.promote ? EVENTS.promoted : EVENTS.adopted;
  const eventId = await _writeEvent({ kind, decision, caller, target, link, programId, adoptArgs, adopted, refused, deps });
  return { action: decision.action, reason: decision.reason, program_id: programId, event_id: eventId, adopted, refused };
}

/** The program-ops bundle for one call: a function when the boot wiring supplies one, else the object. */
function programDepsOf(deps) {
  return typeof deps.programDepsFn === 'function' ? deps.programDepsFn() : (deps.programDeps || {});
}

/** The membership row, or null: an unreadable/absent table means "no member", never a throw. */
function _memberOrNull(db, ctmSessionId) {
  try {
    return defaultGetMember(db, ctmSessionId);
  } catch {
    return null; // expected: no program_members table on this handle — nothing is a member
  }
}

/** The caller becomes an EM in place. `programDeps` is the real program-ops bundle. */
async function _promote(caller, target, link, adoptArgs, deps, programDeps) {
  const started = await deps.startProgram({
    callerSessionId: caller.sessionId,
    title: typeof deps.sessionTitle === 'function' ? deps.sessionTitle(caller.sessionId) : '',
    // Every promotion names its signal AND the ruling it rests on.
    promotion: { signal: _id(link.via), ruling_id: RULING.id, target_ctm_session_id: target.sessionId, scope_md: adoptArgs.scope_md },
  }, programDeps);
  return _id(started && (started.program_id || started.programId));
}

/** The caller (already an EM) adopts the target it drove. */
async function _adopt(caller, target, adoptArgs, deps, programDeps) {
  return deps.adoptSession({
    callerSessionId: caller.sessionId,
    ctm_session_id: target.sessionId,
    lane_slug: adoptArgs.lane_slug,
    lane_class: adoptArgs.lane_class,
    scope_md: adoptArgs.scope_md,
  }, programDeps);
}

/** The payload, ONE program event, plus whatever the caller needs to read the notice back. */
function promotionEventPayload({ decision, caller, target, link, programId, adoptArgs, adopted, refused }) {
  const payload = {
    program_id: programId,
    em_ctm_session_id: caller.sessionId,
    signal: _id(link.via),
    target_ctm_session_id: target.sessionId,
    ruling: { id: RULING.id, text: RULING.text },
    adopted_lanes: [adoptArgs.lane_slug],
    adoption: { lane_slug: adoptArgs.lane_slug, lane_class: adoptArgs.lane_class, scope_md: adoptArgs.scope_md, ticket_id: _id(adopted && adopted.ticket_id) || null },
  };
  if (refused) payload.refused = refused;
  return payload;
}

/**
 * The program event writer this module appends through. `deps.enqueueEvent` is the injection seam the
 * unit tests use; without one the call goes to the SAME store op the event router enqueues with
 * (`programEventEnqueue`), reached through `deps.dbModule`. That is deliberate: `program.promoted` /
 * `program.auto_adopted` are not members of `lib/program/events-render.js#EVENT_KINDS`, so the router's
 * own `enqueue` would refuse them (TypeError) — the raw op is the honest writer for a kind the renderer
 * does not know yet, and the row is held out of the ordinary drain by PROMOTION_HOLD_MS.
 */
function eventWriterFor(deps) {
  if (typeof deps.enqueueEvent === 'function') return deps.enqueueEvent;
  const store = storeFor(deps.dbModule);
  if (!store) return null;
  return (args) => store('programEventEnqueue', {
    programId: args.programId,
    targetCtmSessionId: args.targetCtmSessionId,
    kind: args.kind,
    payloadJson: JSON.stringify(args.payload),
    nextRetryAtMs: args.nextRetryAtMs,
    createdAtMs: args.createdAtMs,
  });
}

/** Append ONE program event, held PROMOTION_HOLD_MS out. REPORTED, never thrown; the id, or null. */
async function appendPromotionEvent(deps, { programId, targetCtmSessionId, kind, payload }) {
  const write = eventWriterFor(deps);
  if (typeof write !== 'function') return null;
  const at = typeof deps.now === 'function' ? deps.now() : Date.now();
  try {
    const result = await write({ programId, targetCtmSessionId, kind, payload, nextRetryAtMs: at + PROMOTION_HOLD_MS, createdAtMs: at });
    return result && result.id !== undefined && result.id !== null ? Number(result.id) : null;
  } catch (error) {
    // REPORT: the promotion already happened; a missing notice row is reported and never re-raised.
    _report(deps, 'promotion event enqueue failed', error);
    return null;
  }
}

function _writeEvent(args) {
  const { deps, caller, programId } = args;
  return appendPromotionEvent(deps, {
    programId,
    targetCtmSessionId: caller.sessionId,
    kind: args.kind,
    payload: promotionEventPayload(args),
  });
}

// --- the sanctioned lane_create door ---------------------------

/**
 * Resolve the program a `memda_program_lane_create` call runs under. An EMPTY `program_id`
 * from a caller that is neither a member nor a delegated worker is the SANCTIONED DOOR: the caller is
 * promoted in place first — the same standing consent a link would trigger, with signal
 * `lane_create` — and the lane is then created under the program the promotion minted.
 *
 * Passed through untouched: a named program, the flag off, no caller identity, a caller that is already
 * a member and a delegated worker (a
 * worker never becomes an EM by asking for a lane).
 *
 * @param {object} args the createLane args (program_id / programId)
 * @param {string} callerSessionId
 * @param {{prepare:Function}} db the core read handle
 * @param {object} deps injected: startProgram, programDeps|programDepsFn, sessionTitle, sessionIsWorker, enabled
 * @returns {Promise<{programId:string, promoted:boolean}>}
 */
async function laneCreateProgramId(args = {}, callerSessionId, db, deps = {}) {
  const requested = _id(args.program_id || args.programId);
  const unchanged = { programId: requested, promoted: false };
  const on = deps.enabled === undefined ? AUTO_PROMOTE_ENABLED() : deps.enabled === true;
  if (requested || !on || !callerSessionId || !db || typeof deps.startProgram !== 'function') return unchanged;
  if (_memberOrNull(db, callerSessionId)) return unchanged;
  const isWorker = typeof deps.sessionIsWorker === 'function'
    ? deps.sessionIsWorker(callerSessionId) === true
    : defaultSessionIsWorker(db, callerSessionId);
  if (isWorker) return unchanged;
  const started = await deps.startProgram({
    callerSessionId,
    title: typeof deps.sessionTitle === 'function' ? deps.sessionTitle(callerSessionId) : '',
    promotion: { signal: 'lane_create', ruling_id: RULING.id },
  }, programDepsOf(deps));
  return { programId: _id(started && (started.program_id || started.programId)), promoted: true };
}

/**
 * The lane is live under the program the promotion minted, so record
 * the ledger row for it — `{kind:'spawn', via:'lane_create', attribution:'door'}` — and append the ONE
 * `program.promoted` event the new EM is owed.
 *
 * The link is recorded through the ordinary owner-routed writer, i.e. through the very listener
 * hangs off, and it deliberately does NOT re-trigger a promotion: by this point the caller is the EM of
 * the program and the lane is already a `tl` member of it, which is the `target_member` exclusion.
 * The brief itself reaches the lane through the workspace step's gated brief delivery — this function
 * types nothing into a PTY.
 *
 * @param {{programId:string, callerSessionId:string, laneSessionId:string, laneSlug?:string
 *          ticketId?:string, scopeMd?:string, machineId?:string}} link
 * @param {object} deps injected: recordLink (test seam), dbModule, enqueueEvent, now
 * @returns {Promise<{recorded:boolean, event_id:number|null}>} never throws
 */
async function recordLaneCreateDoorLink(link = {}, deps = {}) {
  const programId = _id(link.programId);
  const callerSessionId = _id(link.callerSessionId);
  const laneSessionId = _id(link.laneSessionId);
  if (!programId || !callerSessionId || !laneSessionId) return { recorded: false, event_id: null };
  const laneSlug = _id(link.laneSlug);
  const row = {
    callerSessionId, targetSessionId: laneSessionId, kind: 'spawn', via: 'lane_create',
    machineId: _id(link.machineId), attribution: 'door',
  };
  let recorded = false;
  try {
    const write = typeof deps.recordLink === 'function'
      ? deps.recordLink
      : (value) => require('../session-links').recordSessionLinkRouted(value, { dbModule: deps.dbModule, label: 'recordLaneCreateLink' });
    await write(row);
    recorded = true;
  } catch (error) {
    // REPORT: the lane is already live; a failed ledger write is reported and never un-creates it.
    _report(deps, 'lane_create link record failed', error);
  }
  const eventId = await appendPromotionEvent(deps, {
    programId,
    targetCtmSessionId: callerSessionId,
    kind: EVENTS.promoted,
    payload: {
      program_id: programId,
      em_ctm_session_id: callerSessionId,
      signal: 'lane_create',
      target_ctm_session_id: laneSessionId,
      ruling: { id: RULING.id, text: RULING.text },
      adopted_lanes: laneSlug ? [laneSlug] : [],
      adoption: {
        lane_slug: laneSlug, lane_class: 'implementation', scope_md: _id(link.scopeMd), ticket_id: _id(link.ticketId) || null,
      },
    },
  });
  return { recorded, event_id: eventId };
}

// --- the notice carrier ------------------------------------------------------------------------

/** The payload of an event, from EITHER carrier: the writer hands back the object it enqueued, while a
 *  CLAIMED row (lib/storage/program-store.js#toEventRow) carries only the stored `payloadJson` text. */
function eventPayloadOf(event = {}) {
  if (event.payload && typeof event.payload === 'object') return event.payload;
  if (typeof event.payloadJson !== 'string' || !event.payloadJson) return {};
  try {
    const parsed = JSON.parse(event.payloadJson);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {}; // expected: an unparseable row renders the fallback line, never throws at the reader
  }
}

/** The ONE line the promoted EM reads. Names the program, the lanes, the ruling and the doors. */
function programPromotionNoticeText(event = {}) {
  const payload = eventPayloadOf(event);
  const label = _id(payload.program_label || payload.program_title || payload.program_id) || 'program';
  const lanes = Array.isArray(payload.adopted_lanes) ? payload.adopted_lanes.filter(Boolean) : [];
  const laneText = lanes.length ? lanes.join(', ') : 'none';
  const quoted = payload.ruling && payload.ruling.text ? String(payload.ruling.text) : RULING.text;
  const lines = [
    `Program ${label}: this session is its EM (${_id(event.kind) || 'promotion'}).`,
    `Owner ruling ${RULING.id}: "${quoted}".`,
    `Adopted lanes: ${laneText}.`,
    `Doors: ${LANE_DOORS.join(', ')}.`,
  ];
  if (payload.refused && payload.refused.code) {
    lines.push(`The adoption was refused (${_id(payload.refused.code)}): ${_id(payload.refused.message)}.`);
  }
  lines.push(RAW_WS_REFUSED);
  return lines.join(' ');
}

/** The store surface behind one db module (the shape lib/program/events/parts/01-stage-before.js uses). */
function storeFor(dbModule) {
  if (!dbModule || typeof dbModule !== 'object') return null;
  const mutable = typeof dbModule.programStoreMutate === 'function';
  const ownerAction = typeof dbModule.runDbOwnerMutationAction === 'function';
  if (!mutable && !ownerAction) return null;
  // Two explicit returns, not a concise-arrow ternary: the owner-mutation disposition scan
  // (main-write-owner-migration.test.js) cannot see a hand-off through `?`/`:`.
  return (op, opArgs) => {
    if (mutable) return dbModule.programStoreMutate(op, opArgs);
    return dbModule.runDbOwnerMutationAction('programStoreMutate', [op, opArgs]);
  };
}

/**
 * Claim this target's pending promotion rows, render one line each and settle them `delivered`.
 * Delivered ONCE per event id: the claim lease is the mutual exclusion, and the settle is the record.
 * Nothing here wakes a session, types into a PTY or starts a turn, and a module with no program
 * store answers an empty result rather than guessing a handle.
 *
 * @param {object} dbModule the server's db module (programStoreMutate / runDbOwnerMutationAction)
 * @param {string} target the EM's ctm session id
 * @param {{now?:Function}} [options]
 * @returns {Promise<{count:number, notices:Array<{receipt_id:null, text:string}>}>}
 */
async function promotionNoticesFor(dbModule, target, options = {}) {
  const store = storeFor(dbModule);
  const value = _id(target);
  const nothing = { count: 0, notices: [] };
  if (!store || !value) return nothing;
  const at = typeof options.now === 'function' ? options.now() : Date.now();
  const claimed = await store('programEventClaimForTarget', {
    targetCtmSessionId: value, leaseOwner: LEASE_OWNER, leaseMs: LEASE_MS, nowMs: at, kinds: [...PROMOTION_KINDS],
  }) || [];
  const notices = [];
  const delivered = [];
  for (const event of claimed) {
    if (!PROMOTION_KINDS.includes(_id(event.kind))) continue;
    // A row past the bound goes back to `pending` on its own retry clock — the EM's next hook takes
    // the rest, and the honest "there is more" is never silently dropped.
    if (delivered.length >= NOTICE_MAX) {
      await store('programEventSettle', { id: event.id, state: 'pending', nextRetryAtMs: event.nextRetryAtMs, lastError: NOTICE_OVERFLOW, nowMs: at });
      continue;
    }
    delivered.push(event);
    notices.push({ receipt_id: null, text: programPromotionNoticeText(event) });
  }
  for (const event of delivered) {
    await store('programEventSettle', { id: event.id, state: 'delivered', deliveredAtMs: at, nowMs: at });
  }
  return { count: delivered.length, notices };
}

// carrier: the three events the provider wrappers actually render (the same list
// lib/api/ingress.js#RIDE_CARRIER_EVENTS claims for its own rows). Any other hook_event_name produces a
// response nothing prints, so claiming a row for it would settle a notice no reader was ever handed.
const PROMOTION_CARRIER_EVENTS = Object.freeze(['PostToolUse', 'UserPromptSubmit', 'Stop']);

/**
 * Append this session's promotion notices to an already composed hook response — the ONE call
 * lib/api/ingress.js makes, on its Claude hook path (a Codex EM reads the same rows through its own
 * program calls, `takeInbox`'s per-target claim op). SYNCHRONOUS whenever there is nothing to append (a
 * session-less payload, or an event the wrapper does not render), so an ordinary hook answer stays byte
 * for byte what it was.
 *
 * @param {object} payload the hook payload (`ctm_id`, `hook_event_name`)
 * @param {object|Promise<object>} body the response composed so far
 * @param {object} dbModule the server's db module (programStoreMutate / runDbOwnerMutationAction)
 * @returns {object|Promise<object>} the body with `notices` appended, or the body unchanged
 */
function promotionNoticeBody(payload, body, dbModule) {
  const sessionId = payload && typeof payload.ctm_id === 'string' ? payload.ctm_id : '';
  const event = String((payload && payload.hook_event_name) || '');
  if (!sessionId || !PROMOTION_CARRIER_EVENTS.includes(event)) return body;
  // SYNCHRONOUS when there is nothing to append. A db module with no program store can never answer a
  // claim (`promotionNoticesFor` would return `nothing`), so the hook response must stay byte for byte
  // the one the caller would have got: the same synchronous-viability guard
  // lib/api/ingress.js#appendRideNotices applies to its own carrier before it awaits anything. Without
  // it every Stop/PostToolUse/UserPromptSubmit response is a Promise even on a store-less CTM (or a
  // test's fake db), which reorders the response against the caller's own read.
  if (!storeFor(dbModule)) return body;
  return _noticeBodyAsync(dbModule, sessionId, body);
}

/** The async half: await the composed body, then the promotion rows. A fault is REPORTED, never raised. */
async function _noticeBodyAsync(dbModule, sessionId, body) {
  const composed = await body;
  let result = null;
  try {
    result = await promotionNoticesFor(dbModule, sessionId);
  } catch (error) {
    // REPORT: a carrier fault is a missing notice, never a failed hook — the composed body is answered.
    console.error('[session-promotion] notice carrier failed:', (error && error.message) || error);
    return composed;
  }
  if (!result || !Array.isArray(result.notices) || !result.notices.length) return composed;
  const notices = composed && Array.isArray(composed.notices) ? composed.notices.slice() : [];
  notices.push(...result.notices);
  return { ...(composed || {}), notices };
}

module.exports = {
  AUTO_PROMOTE_ENABLED,
  AUTO_PROMOTE_FLAG,
  RULING,
  LANE_DOORS,
  RAW_WS_REFUSED,
  EVENTS,
  PROMOTION_KINDS,
  PROMOTION_HOLD_MS,
  LEASE_OWNER,
  LEASE_MS,
  NOTICE_MAX,
  ACTIONS,
  promotionDecision,
  onSessionLink,
  // The sanctioned `memda_program_lane_create` door — the two calls
  // lib/program/lane-create.js pays one line each for (its createLane is at its own-line budget).
  laneCreateProgramId,
  recordLaneCreateDoorLink,
  appendPromotionEvent,
  derivedAdoptArgs,
  slugifyTitle,
  laneSlugFor,
  programPromotionNoticeText,
  promotionNoticeBody,
  PROMOTION_CARRIER_EVENTS,
  promotionNoticesFor,
};
