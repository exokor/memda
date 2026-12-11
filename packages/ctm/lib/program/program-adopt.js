'use strict';

// The ADOPT paths, extracted from
// lib/program/program-ops.js so that file stays inside its own size budget (tools/file-size-lint.js).
//
// WHAT MOVED, AND WHY IT IS A MOVE AND NOT A REWRITE. `program_adopt` has two halves: the LOCAL half
// (`adoptLocalSession` — a lane row + a membership row + one brief, for a session of this machine) and
// the REMOTE saga (`adoptOnMemberMachine` — the joining/compensating dance across the pool), both
// reached through `adoptSession`. They were the largest single block of program-ops.js and they
// already had their own private helpers (`sendProgramOp`, `answerLost`, `compensateAdopt`,
// `assertMachineAddressable`, `legacyOwner`, `ownerReadersOf`, `charterRoots`, `mintLaneTicket`).
// Behaviour is byte-identical: the same code, in its own module.
//
// THE ONE DEPENDENCY DIRECTION. This module never requires program-ops.js: it needs the program's
// `lane.message` writer, so `program-ops.js` hands it in through `deps.enqueueLaneMessage` (the same
// injection lib/program/lane-rebind.js already receives) and re-exports `adoptSession`,
// `adoptLocalSession` and `staleMembershipReason` unchanged, so every existing caller — the
// `program_adopt` door, lib/program/peer-handlers.js, lib/program/continue-locally.js and every test —
// keeps working without a change.
//
// Pure + deps-injected (db / mutate / now / sessionExists / getTitle / sendToMachine /
// enqueueLaneMessage / the owner resolver readers), the same discipline lane-rebind.js and
// lane-close.js follow, so it unit-tests against a temp DB with no server.

const crypto = require('node:crypto');

const { ProgramError } = require('./staffing');
const { getMember, getProgram, programLabel, getLane, activeRulings } = require('./store-read');
const { LANE_CLASSES, renderLaneBrief, isLaneSlugUniqueViolation, laneSlugTaken, adoptedChoiceFor } = require('./lane-create');
const { rebindLane } = require('./lane-rebind');
const { programPoolEnabled } = require('./pool-flag');
const { mirrorOwnerStatus } = require('./session-owner');
const { canContinueLocally, continueLocally } = require('./continue-locally');
// The machine label: the machine named in the lane brief, and every refusal, is a LABEL,
// never `machineName || machineInstanceId`.
const { ownerNameOf } = require('../machine-owner-label');

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function toIso(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : new Date();
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isFinite(ms) ? ms : Date.now();
}

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

function requireMutate(deps) {
  if (typeof deps.mutate !== 'function') throw new TypeError('program/program-ops: deps.mutate is required');
  return deps.mutate;
}

function requireDb(deps) {
  if (!deps.db) throw new TypeError('program/program-ops: deps.db is required');
  return deps.db;
}

/** The program's one `lane.message` writer, injected by program-ops.js (see the header). */
function requireLaneMessageWriter(deps) {
  if (typeof deps.enqueueLaneMessage !== 'function') {
    throw new TypeError('program/program-adopt: deps.enqueueLaneMessage is required');
  }
  return deps.enqueueLaneMessage;
}

/** The caller's membership row, or null. */
function memberOf(db, callerSessionId) {
  return callerSessionId ? getMember(db, callerSessionId) : null;
}

// `program_lanes` carries `UNIQUE (program_id, slug)`. The store's INSERT surfaces the
// violation as a raw SQLite error, which the route layer would answer with an untyped 500; "that slug is
// already used in this program" is a caller mistake (409), so it is translated here. The matcher and the
// refusal are lane-create.js's (ONE spelling of the store's message is kept — that module
// needs the same translation for the lane door); anything else rethrows untouched.
async function createLaneRow(mutate, args) {
  try {
    return await mutate('programLaneCreate', args);
  } catch (error) {
    if (isLaneSlugUniqueViolation(error)) throw laneSlugTaken(args.slug, args.programId);
    throw error; // RETHROW: an unexpected store failure is a server fault, never a silent 4xx
  }
}

/**
 * adopt-ended-lane: the STALE-MEMBERSHIP rule. `program_members` holds one row per session
 * (and has exactly one deleter — `programMemberDelete`, reached through `releaseLane`, whose route
 * needs the CTM runtime bearer. No MCP tool and no CTM UI button reaches it, so a session whose lane
 * simply ENDED (or was never given a ticket, or whose program ended) kept its membership row forever:
 * It then refused every later `program_adopt` with `already_member`, and nothing the EM owns could
 * free it.
 *
 * The reason a leftover row no longer blocks, or `null` when the row is a real membership:
 *   * the caller's OWN program — re-adopting into the program the row already names is not a transfer,
 *     it is the same program saying the same thing twice;
 *   * `'program_ended'` — `programs.state = 'ended'` is the umbrella fact: the release already forced
 *     every lane of that program to end before the flip, and a non-active program has no EM at
 *     all, so there is no board left for the row to serve. Checked BEFORE the lane, so the real case
 *     this exists for (an ended program whose lanes all show ended) reports the program, not the lane;
 *   * `'no_lane'`       — the row names no ticket, or a ticket with no lane row.
 *   * `'lane_ended'`    — the lane row exists and carries `ended_json`.
 * A live lane in ANOTHER program is a membership, not a leftover, and still blocks.
 * @param {object|null} db an already-open core handle
 * @param {{programId:string, ticketId:string|null}|null} member the row under test
 * @param {string} ownProgramId the program the caller is adopting INTO
 * @returns {'program_ended'|'no_lane'|'lane_ended'|null}
 */
function staleMembershipReason(db, member, ownProgramId) {
  if (!member) return null;
  if (String(member.programId) === String(ownProgramId)) return null;
  const program = getProgram(db, member.programId);
  if (program && program.state === 'ended') return 'program_ended';
  // A live program's EM has no lane row either, and is never a leftover: taking it would orphan the
  // program it runs.
  if (program && String(program.emCtmSessionId || '') === String(member.ctmSessionId || '')) return null;
  const lane = member.ticketId ? getLane(db, member.ticketId) : null;
  if (!lane) return 'no_lane';
  return lane.ended ? 'lane_ended' : null;
}

/**
 * The takeover notice: the OLD program's EM is told once that the session left it. Best-effort by
 * construction — the takeover it reports has already happened (the membership row is gone), so a notice
 * that cannot be written never fails the adopt.
 *
 * One writer, not two: `enqueueLaneMessage` is the very event `releaseLane` notifies with, so the
 * takeover adds no second way of writing that kind. lib/program/events.js#activeEmTarget: only an
 * ACTIVE program has an EM target, so a program that already ended is skipped rather than left with an
 * event that can never be delivered.
 * @returns {Promise<number|null>} the event id, when one was written
 */
async function notifyTakeover(deps, db, member, reason) {
  const program = getProgram(db, member.programId);
  if (!program || program.state !== 'active') return null;
  const emSessionId = String(program.emCtmSessionId || '').trim();
  if (!emSessionId) return null;
  const label = program.label || programLabel(program);
  try {
    return await requireLaneMessageWriter(deps)({
      programId: member.programId,
      target: emSessionId,
      text: `lane taken over: session ${member.ctmSessionId} now belongs to another program`
        + ` (left "${label}" ${member.programId}: ${reason})`,
    });
  } catch (error) {
    // REPORT: the membership is already deleted and the new one is about to be written — an
    // undeliverable notice (a router whose store is gone, an EM the transport refuses) is reported and
    // never allowed to take the adopt down with it.
    console.error('[program-adopt] takeover notice failed:', (error && error.message) || error);
    return null;
  }
}
// --- POST /api/programs/:id/adopt ------------------------------------------------------------------

// The far half of `program_adopt`. Everything below is reached
// only when the target is NOT a session of this machine AND the pool flag is on; the local path
// above it is byte-for-byte the one it has always been.

/** The program's declared repository roots (`charter.repos[].root`), the same read the local brief makes. */
function charterRoots(program) {
  const repos = program && program.charter && Array.isArray(program.charter.repos) ? program.charter.repos : [];
  const roots = [];
  for (const repo of repos) {
    const root = repo && typeof repo === 'object' ? String(repo.root == null ? '' : repo.root).trim() : '';
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/**
 * Step 3: the HOME must know the ticket id BEFORE its one transaction, because the brief it
 * stores in the outbox payload names it ("Lane: <slug> (<ticket>)"). Same format the store mints for a
 * lane it names itself (`lane_` + 8 random bytes, lib/storage/program-store.js#newId) — the store op
 * takes an explicit `ticketId` for exactly this reason, so there is still ONE writer of the row.
 */
function mintLaneTicket() {
  return `lane_${crypto.randomBytes(8).toString('hex')}`;
}

/** The caller's core handle as a VALUE (deps.db is a handle on the route path, a reader in other
 *  callers) — the brief's active rulings are read from it, never from a second handle. */
function coreHandleOf(deps) {
  const named = typeof deps.db === 'function' ? deps.db() : deps.db;
  return named && typeof named.prepare === 'function' ? named : null;
}

/** This machine's own pool instance id, or '' — the `home_instance_id` the member stores on its claim. */
function selfInstanceId(deps) {
  if (typeof deps.selfInstanceId === 'string') return deps.selfInstanceId;
  if (typeof deps.selfInstanceId === 'function') {
    try {
      return String(deps.selfInstanceId() || '');
    } catch {
      return ''; // REPORT: identity not ready — the claim then carries '', never a wrong machine id
    }
  }
  return '';
}

/**
 * One program op on the wire. The transport is injected (`deps.sendToMachine`) so tests route it
 * in-process; without one the real primitive is used with the caller's box lane. A transport that
 * THROWS (its documented contract is "never rejects") is answered as unreachable rather than 500.
 */
async function sendProgramOp(deps, req) {
  const send = typeof deps.sendToMachine === 'function'
    ? deps.sendToMachine
    : (request) => require('./peer-transport').sendToMachine(request, { hubBridgeBox: deps.hubBridgeBox });
  try {
    return await send(req);
  } catch (error) {
    return {
      ok: false,
      code: 'machine_unreachable',
      message: String((error && error.message) || 'transport_error'),
      retryable: true,
    };
  }
}

/**
 * "Answer lost": the op WAS sent and no answer came back inside the deadline. The transport
 * folds that case into `machine_unreachable` (lib/program/peer-transport.js#PEER_ERROR_MAP maps
 * `hub_unreachable` — the code lib/hub-bridge-box.js#_send's deadline timer settles with
 * `{code:'hub_unreachable', message:'deadline'}` — onto it), and the message is the one field that
 * still separates "the machine never had it" from "the machine had it and we stopped listening".
 */
function answerLost(peer) {
  return !!(peer && peer.ok !== true && String(peer.message || '') === 'deadline');
}

/** The compensating half of the saga. The caller's own refusal is the answer; a failed
 *  compensation is REPORTED with the ticket it could not undo, never turned into that answer. */
async function compensateAdopt(mutate, ticketId, code, deps) {
  try {
    await mutate('programAdoptCompensate', { ticketId, code, updatedAt: toIso(deps.now) });
  } catch (error) {
    console.error(`[program-adopt] could not compensate lane ${ticketId}:`, (error && error.message) || error);
  }
}

/**
 * The pool rule: "only enforce pool membership when the target would need a
 * DIRECT link; via relay it is enough that sendToMachine can reach it". A target machine is dialled
 * DIRECTLY exactly when it holds a control link to us — lib/hub-bridge-box.js#_selectAndSend matches
 * `machine` against `_connectedHubs()` with `_matchHub` and, on a miss, relays any RELAYABLE op
 * through another member (`sendOp = 'relay.' + op`); program ops are in RELAYABLE_OPS
 * (lib/hub-bridge.js:53). So `deps.directLinkFor` answers that question, and where it is not wired the
 * check is skipped — a machine that cannot tell the two apart must not invent a refusal the send below
 * will answer honestly anyway.
 */
function assertMachineAddressable(deps, machineInstanceId, machineName) {
  let direct = false;
  if (typeof deps.directLinkFor === 'function') {
    try {
      direct = deps.directLinkFor(machineInstanceId) === true;
    } catch {
      direct = false; // REPORT: an unreadable link table leaves the send to answer for reachability
    }
  }
  if (!direct) return;
  if (typeof deps.machineInPool !== 'function') return;
  let inPool = false;
  try {
    inPool = deps.machineInPool(machineInstanceId) === true;
  } catch {
    inPool = false; // REPORT: a pool file we cannot read is not a membership
  }
  if (inPool) return;
  throw refuse('machine_not_in_pool', `Machine ${machineName} is not a pool member this EM may adopt on.`, {
    machine: machineInstanceId, machineName,
  });
}

/**
 * The mirror-only lookup `adoptOnMemberMachine` used before the pool path, kept for a caller that injects only
 * `getMirrorSessionMachine` (every existing test): this machine's own catalog answers, or nothing does.
 * The row's liveness is mapped with the resolver's OWN rule (lib/program/session-owner.js), so the two
 * paths can never disagree about what a catalog row means.
 * @returns {{owner:'machine', machineInstanceId:string, machineName:string, status:string, via:'catalog'}|null}
 */
function legacyOwner(deps, adoptedSessionId) {
  const machine = typeof deps.getMirrorSessionMachine === 'function'
    ? deps.getMirrorSessionMachine(adoptedSessionId)
    : null;
  if (!machine || !machine.machineInstanceId) return null;
  const machineInstanceId = String(machine.machineInstanceId);
  return {
    owner: 'machine',
    machineInstanceId,
    machineName: ownerNameOf(machine),
    status: mirrorOwnerStatus({
      source: machine.source,
      row: typeof deps.mirrorRowFor === 'function' ? deps.mirrorRowFor(machineInstanceId, adoptedSessionId) : null,
    }),
    via: 'catalog',
  };
}

/**
 * `{...deps, callerSessionId}`: the readers THIS caller holds win over the resolver's production
 * defaults, so a door built on injected readers (a test, another embedder) resolves against them and
 * never against the live catalog or the real hub lane. Only defined readers are passed; a string
 * `selfInstanceId` (see selfInstanceId(deps) above) is wrapped, since the resolver calls it.
 */
function ownerReadersOf(deps) {
  const out = {};
  for (const key of ['getMirrorSessionMachine', 'mirrorRowFor', 'hubBridgeBox', 'poolEnabled']) {
    if (deps[key] !== undefined && deps[key] !== null) out[key] = deps[key];
  }
  if (deps.selfInstanceId !== undefined && deps.selfInstanceId !== null) out.selfInstanceId = () => selfInstanceId(deps);
  return out;
}

/**
 * Steps 2-4. The target lives on another machine: one owner mutation writes the whole home side
 * (lane 'joining' + members row + the `program.join` outbox row), the op goes to the member, and the
 * answer moves the saga — joined | refused (compensate, 409) | unreachable (compensate, 503) |
 * answer lost (leave 'joining' for the reconciler).
 *
 * "where does it run, and is it
 * live?" is ONE question, asked through `resolveSessionOwner` — local, then this machine's own catalog,
 * then ONE hub question on a miss. A box EM therefore adopts a SIBLING-BOX session it cannot see in any
 * local catalog (box-a's rows for the other box are roster placeholders, so the mirror lookup found nothing).
 * A hub that could not be ASKED refuses `machine_unreachable` naming the hub's own failure — never
 * `session_not_found`, which is reserved for an authoritative "not there". Everything from
 * `assertMachineAddressable` on is unchanged.
 */
async function adoptOnMemberMachine(args, deps, ctx) {
  const { mutate, programId, program, adoptedSessionId, laneSlug, laneClass } = ctx;
  // The resolver's production readers carry no local-session truth (that is a core-db row only this
  // layer holds) and no caller identity: the door hands both in through `extra`, exactly as
  // prescribed. A caller that injects only `getMirrorSessionMachine` keeps the earlier lookup.
  const owner = typeof deps.resolveSessionOwner === 'function'
    ? await deps.resolveSessionOwner(adoptedSessionId, {
      ...ownerReadersOf(deps), sessionExists: deps.sessionExists, callerSessionId: ctx.callerSessionId,
    })
    : legacyOwner(deps, adoptedSessionId);
  if (!owner || owner.owner !== 'machine' || !owner.machineInstanceId) {
    if (owner && owner.owner === 'unreachable') {
      throw refuse('machine_unreachable', `Could not ask the hub which machine runs ${adoptedSessionId} (${owner.reason}).`, {
        ctm_session_id: adoptedSessionId, reason: owner.reason,
      });
    }
    throw refuse('session_not_found', `No live session ${adoptedSessionId}.`, { ctm_session_id: adoptedSessionId });
  }
  const machineInstanceId = String(owner.machineInstanceId);
  const machineName = ownerNameOf(owner);
  const at = { ctm_session_id: adoptedSessionId, machine: machineInstanceId, machineName };
  // Step 2: liveness travels WITH the machine. An at-rest sync-mirror row is a PARKED row
  // (lib/remote-machine-catalog.js `_mirrorSessionRow` writes status 'parked' for exactly these) and a
  // catalog row that is absent, exited or closed is not a session to adopt either — nothing is live to
  // claim in either case.
  if (String(owner.status || '') === 'parked') {
    throw refuse('session_not_live', `Session ${adoptedSessionId} is parked on ${machineName}.`, at);
  }
  if (String(owner.status || '') === 'exited') {
    throw refuse('session_not_live', `Session ${adoptedSessionId} is not running on ${machineName}.`, at);
  }
  assertMachineAddressable(deps, machineInstanceId, machineName);

  const label = program.label || programLabel(program);
  const charterRepos = charterRoots(program);
  const whySession = nonEmptyString(args.why_session) ? String(args.why_session).trim() : 'owner_conversation';
  const scopeMd = typeof args.scope_md === 'string' ? args.scope_md : '';
  const sourceMd = typeof args.source_md === 'string' ? args.source_md : '';
  const harness = nonEmptyString(args.harness) ? String(args.harness).trim() : 'inherited';
  const ticketId = mintLaneTicket();
  // The session is on ANOTHER machine, so this box's rows cannot answer for it — unless
  // the caller named a model (the fork path passes the owner's own statement) the choice is
  // `model:null` + the typed `model_unknown` refusal, never a guess from this box's catalog.
  const adopted = adoptedChoiceFor({ db: coreHandleOf(deps), program, programId, sessionId: adoptedSessionId, laneSlug, laneClass, harness, model: args.model, deps });
  const modelChoice = adopted.modelChoice;
  // The HOME renders the brief (its rulings, its label) and the member delivers it verbatim —
  // the same renderer the local path uses, told that this session's machine is not this one.
  const briefText = renderLaneBrief({
    program,
    laneSlug,
    ticketId,
    laneClass,
    whySession,
    scopeMd,
    sourceMd,
    rulings: activeRulings(coreHandleOf(deps), ['global', programId]),
    modelChoice,
    harness: adopted.harness || harness,
    machine: machineName,
  });
  const self = selfInstanceId(deps);

  // Step 3: ONE transaction — no lane the member never hears about, no claim the home never
  // recorded.
  const created = await mutate('programAdoptRemote', {
    ticketId,
    programId,
    ctmSessionId: adoptedSessionId,
    slug: laneSlug,
    title: laneSlug,
    laneClass,
    whySession,
    scopeMd,
    sourceMd,
    repoRoot: typeof args.repo_root === 'string' ? args.repo_root : '',
    machineId: machineInstanceId,
    harness: harness === 'inherited' ? null : harness,
    // The lane row carries the model the session really runs — the write that used to
    // be `{}` for every adopted lane.
    modelChoiceJson: JSON.stringify(modelChoice),
    briefText,
    label,
    charterRepos,
    createdAt: nowMs(deps.now),
    nextRetryAtMs: nowMs(deps.now),
  });
  const laneTicketId = created && created.ticket_id ? String(created.ticket_id) : ticketId;

  // Step 4. The delivery id is fixed when the source row is written, so a resend is the
  // SAME delivery and the member's inbox makes the effect exactly-once.
  const peer = await sendProgramOp(deps, {
    machineInstanceId,
    callerSessionId: ctx.callerSessionId,
    op: 'program.join',
    args: {
      delivery_id: `${self}:join:${created && created.event_id != null ? created.event_id : laneTicketId}`,
      program_id: programId,
      ticket_id: laneTicketId,
      target: adoptedSessionId,
      lane_slug: laneSlug,
      label,
      charter_repos: charterRepos,
      brief_text: briefText,
      home_instance_id: self,
      member_revision: 1,
    },
  });

  const update = { ticketId: laneTicketId, updatedAt: toIso(deps.now) };
  if (peer && peer.ok === true && peer.result && peer.result.joined === true) {
    await mutate('programLaneJoinState', { ...update, joinState: 'active' });
    return { ticket_id: laneTicketId, machine: machineName, join_state: 'active' };
  }
  if (peer && peer.ok === true) {
    // The member answered and said no (session_not_live | already_member | session_not_found).
    const code = String((peer.result && peer.result.code) || 'op_failed');
    await compensateAdopt(mutate, laneTicketId, code, deps);
    throw refuse(code, `The session's machine refused the join (${code}).`, { ...at, ticket_id: laneTicketId });
  }
  if (answerLost(peer)) {
    // The op WAS sent. Nothing is compensated — the lane stays 'joining' so the reconciler
    // re-sends the SAME delivery id; a claim the member already applied is then a no-op.
    return { ticket_id: laneTicketId, machine: machineName, join_state: 'joining' };
  }
  const code = String((peer && peer.code) || 'op_failed');
  await compensateAdopt(mutate, laneTicketId, code, deps);
  if (code === 'machine_unreachable') {
    // Unreachable is unknown, never gone — never `target_gone`, never a claim that the work is
    // lost. That turns into the owner's choice: "start the same session here".
    if (args.continue_locally === true) {
      // Steps 1-3. It is the OWNER's answer to the refusal above, never the EM's own idea — the
      // tool description and the sa skill say so. The remote lane stays compensated: what is
      // created here is a new local lane for a new local session, and the source's machine is told
      // once when it answers again.
      const continued = await continueLocally({
        callerSessionId: ctx.callerSessionId,
        sourceId: adoptedSessionId,
        programId,
        program,
        machineInstanceId,
        machineName,
        laneSlug,
        laneClass,
        whySession,
        scopeMd,
        sourceMd,
        repoRoot: typeof args.repo_root === 'string' ? args.repo_root : '',
        model: args.model,
        harness: args.harness,
        machine: nonEmptyString(args.machine) ? String(args.machine).trim() : '',
      }, {
        ...deps,
        mutate,
        db: coreHandleOf(deps),
        selfInstanceId: self,
        adoptLocalSession: (localArgs) => adoptLocalSession(localArgs, deps, {
          mutate, db: requireDb(deps), programId, program,
          adoptedSessionId: String(localArgs.ctm_session_id || ''),
          laneSlug: String(localArgs.lane_slug || ''),
          laneClass: String(localArgs.lane_class || ''),
        }),
      });
      return {
        ticket_id: continued.ticket_id,
        ctm_session_id: continued.ctm_session_id,
        continued_from: continued.continued_from,
        continued_locally: true,
        join_state: 'active',
      };
    }
    throw refuse('machine_unreachable', `Machine ${machineName} could not be reached.`, {
      ...at,
      ticket_id: laneTicketId,
      // The refusal carries the offer. `false` means "nothing measured it" (no cache reader is
      // wired) — never "this machine has no cached conversation" — so the caller cannot misread it.
      continue_locally_available: await canContinueLocally(adoptedSessionId, deps, { program }),
    });
  }
  throw refuse(code === 'peer_without_program_pool' ? 'peer_without_program_pool' : code,
    `The join could not be delivered (${code}).`, { ...at, ticket_id: laneTicketId });
}

/**
 * `program_adopt` (EM only). A lane row for an existing session plus a membership row (role
 * 'tl'). The session is NOT relaunched, retitled or moved: it simply joins the program.
 *
 * The target may be a session of another pool machine — see `adoptOnMemberMachine`.
 * With a `ticket_id` this is
 * instead the EM's REBIND of an existing lane — see lib/program/lane-rebind.js#rebindLane.
 * @returns {Promise<{ticket_id:string, machine?:string, join_state?:string, rebound?:true}>}
 */
async function adoptSession(args = {}, deps = {}) {
  const mutate = requireMutate(deps);
  const db = requireDb(deps);
  const callerSessionId = String(args.callerSessionId || '').trim();
  const adoptedSessionId = String(args.ctm_session_id || args.ctmSessionId || '').trim();
  const laneSlug = String(args.lane_slug || args.laneSlug || '').trim();
  const laneClass = String(args.lane_class || args.laneClass || '').trim();

  // The program is the caller's own: resolve it from membership rather than letting the caller name
  // one it does not manage.
  const member = memberOf(db, callerSessionId);
  if (!member || member.role !== 'em' || !member.programId) {
    throw refuse('not_em', 'Only a program EM may adopt a session.', { ctmSessionId: callerSessionId });
  }
  const programId = args.program_id || args.programId || member.programId;
  const program = getProgram(db, programId);
  if (!program) throw refuse('program_not_found', 'Unknown program.', { program_id: programId });
  if (member.programId !== programId) {
    throw refuse('not_em', 'Only the program EM may adopt a session.', { ctmSessionId: callerSessionId, program_id: programId });
  }
  // Adopt's REBIND mode. A `ticket_id` turns "make this session a new lane's
  // TL" into "move THIS lane's binding to this session" — `lane_slug`/`lane_class` are then ignored,
  // because the lane row already exists. Everything else (the CAS, both memberships, both notices,
  // the refusals) lives in lib/program/lane-rebind.js.
  if (nonEmptyString(args.ticket_id) || nonEmptyString(args.ticketId)) {
    return rebindLane({
      callerSessionId,
      ticketId: String(args.ticket_id || args.ticketId).trim(),
      ctmSessionId: adoptedSessionId,
      reason: args.reason,
      expectedCtmSessionId: args.expected_ctm_session_id !== undefined ? args.expected_ctm_session_id : args.expectedCtmSessionId,
    }, {
      // `rebindLane` asks the box of a LAUNCHED remote lane through the SAME
      // transport seam the adopt saga and the reconciler use — `sendToMachine` and `selfInstanceId`,
      // carried on the surrounding `deps` (server/init/14.js spreads the production peer bundle into
      // the programs `configure({...})` call). Spread FIRST, then the keys this door already bound.
      ...deps,
      db, mutate, now: deps.now, sessionExists: deps.sessionExists, getTitle: deps.getTitle,
      enqueueLaneMessage: (opts) => requireLaneMessageWriter(deps)(opts),
    });
  }
  if (!adoptedSessionId) throw refuse('invalid_request', 'program_adopt needs ctm_session_id.', { field: 'ctm_session_id' });
  if (!nonEmptyString(laneSlug)) throw refuse('invalid_request', 'program_adopt needs lane_slug.', { field: 'lane_slug' });
  if (!LANE_CLASSES.includes(laneClass)) throw refuse('invalid_request', `lane_class must be one of ${LANE_CLASSES.join(', ')}.`, { field: 'lane_class' });
  // An unknown or ended session is refused before any row is written — an earlier adopt wrote a
  // membership for a session that may not exist, and nothing could undo it. Without an injected
  // reader the check cannot run (a caller that never wired one keeps the old behaviour), so this is
  // fail-open ONLY for the dep and fail-closed for the answer.
  const localTarget = typeof deps.sessionExists === 'function' ? deps.sessionExists(adoptedSessionId) === true : null;
  if (localTarget === false) {
    // NOT a session of this machine. With the pool flag OFF this is exactly today's
    // refusal, byte for byte — no mirror lookup, no row, no op.
    if (!programPoolEnabled()) {
      throw refuse('session_not_found', `No live session ${adoptedSessionId}.`, { ctm_session_id: adoptedSessionId });
    }
    return adoptOnMemberMachine(args, deps, {
      mutate, programId, program, adoptedSessionId, laneSlug, laneClass, callerSessionId,
    });
  }
  // The session the owner continued is adopted through THIS path — the same one
  // an ordinary local adopt takes, so there is still one lane row, one membership row and one brief.
  return adoptLocalSession(args, deps, {
    mutate, db, programId, program, adoptedSessionId, laneSlug, laneClass,
  });
}

/**
 * The LOCAL half of `program_adopt`, extracted so the fork `continueLocally`
 * creates is adopted through the path every local adopt already takes: one `programLaneCreate`, one
 * `programMemberUpsert`, one `lane.message` brief from lane-create.js#renderLaneBrief. `continuedFromBlock`
 * is the ONLY thing the fork adds — the "Not here" block a forked session's brief must carry.
 * @returns {Promise<{ticket_id:string}>}
 */
async function adoptLocalSession(args = {}, deps = {}, ctx = {}) {
  const { mutate, db, programId, program, adoptedSessionId, laneSlug, laneClass } = ctx;
  // The refusal is about a LIVE membership. A leftover row — its lane ended, no lane at all, or its
  // program ended (see staleMembershipReason) — is a takeover, not a refusal: it is deleted through the
  // ONE mutation a membership ever ends by, from releaseLane, BEFORE the new lane and membership are
  // written, so the session is never briefly in two programs. `took_over` tells the EM what happened.
  const existing = memberOf(db, adoptedSessionId);
  const takeoverReason = staleMembershipReason(db, existing, programId);
  if (existing && !takeoverReason) {
    throw refuse('already_member', 'That session is already a program member.', { ctm_session_id: adoptedSessionId });
  }
  if (existing) {
    await mutate('programMemberDelete', { ctmSessionId: adoptedSessionId });
    await notifyTakeover(deps, db, existing, takeoverReason);
  }

  // An adopted session's lane title is the LANE's own name — the program contributes no
  // prefix, so two lanes of two programs with the same name read the same on their own boards.
  const title = laneSlug;
  // The model this session ACTUALLY runs, recorded with `source:'adopted'` and the
  // eligibility verdict it would have got. Computed BEFORE the row is written, so the row, the brief
  // and the event can never disagree about it.
  const adopted = adoptedChoiceFor({
    db, program, programId, sessionId: adoptedSessionId, laneSlug, laneClass,
    harness: args.harness, model: args.model, deps, staffingDeps: deps.staffingDeps,
  });
  const modelChoice = adopted.modelChoice;
  const created = await createLaneRow(mutate, {
    programId,
    slug: laneSlug,
    title,
    laneClass,
    whySession: nonEmptyString(args.why_session) ? String(args.why_session).trim() : 'owner_conversation',
    scopeMd: typeof args.scope_md === 'string' ? args.scope_md : '',
    sourceMd: typeof args.source_md === 'string' ? args.source_md : '',
    repoRoot: typeof args.repo_root === 'string' ? args.repo_root : '',
    ctmSessionId: adoptedSessionId,
    // `program_lanes.harness` is NULL for an unnamed harness; the resolved one is what the choice read.
    harness: adopted.harness || null,
    modelChoiceJson: JSON.stringify(modelChoice),
    createdAt: nowMs(deps.now),
  });
  const ticketId = created.ticket_id;
  await mutate('programMemberUpsert', {
    ctmSessionId: adoptedSessionId,
    programId,
    role: 'tl',
    ticketId,
    joinedAt: toIso(deps.now),
  });
  // The adopted session learns WHAT it just joined — exactly one `lane.message` carrying the
  // same brief a launched lane gets (lane-create.js#renderLaneBrief is the one renderer). The session is
  // already running with its own model and harness, so the brief reports those as inherited rather than
  // claiming a choice CTM never made for it.
  await requireLaneMessageWriter(deps)({
    programId,
    target: adoptedSessionId,
    // The brief names the program's EM, so the adopted session reads who put it here.
    from: String(program.emCtmSessionId || '').trim(),
    text: renderLaneBrief({
      program,
      laneSlug,
      ticketId,
      laneClass,
      whySession: nonEmptyString(args.why_session) ? String(args.why_session).trim() : 'owner_conversation',
      scopeMd: typeof args.scope_md === 'string' ? args.scope_md : '',
      sourceMd: typeof args.source_md === 'string' ? args.source_md : '',
      rulings: activeRulings(db, ['global', programId]),
      // The SAME choice the row just recorded — the brief reports what the session really
      // runs (and why), never a placeholder.
      modelChoice,
      harness: adopted.harness || 'inherited',
      machine: nonEmptyString(args.machine) ? String(args.machine).trim() : '',
      // A forked session's first prompt says what did NOT come across. Absent for every other adopt.
      continuedFromBlock: nonEmptyString(args.continuedFromBlock) ? String(args.continuedFromBlock) : '',
    }),
  });
  return {
    ticket_id: ticketId,
    // Present only when a stale membership was taken over, so an ordinary adopt's result is exactly the
    // object it has always been. `ticket_id` is the OLD lane's ticket (null when the row had none).
    ...(existing
      ? { took_over: { program_id: existing.programId, ticket_id: existing.ticketId || null, reason: takeoverReason } }
      : {}),
  };
}

module.exports = {
  adoptSession,
  adoptOnMemberMachine,
  adoptLocalSession,
  staleMembershipReason,
  notifyTakeover,
  // The adopt-private helpers, exported for the tests that pin them (and for a caller that wants the
  // same reads): the owner resolver readers, the machine-addressability rule and the ticket mint.
  charterRoots,
  mintLaneTicket,
  coreHandleOf,
  selfInstanceId,
  sendProgramOp,
  answerLost,
  compensateAdopt,
  assertMachineAddressable,
  legacyOwner,
  ownerReadersOf,
  requireLaneMessageWriter,
};
