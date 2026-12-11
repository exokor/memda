'use strict';

// Remote-lane placement: the
// HOME half of "create a lane on ANOTHER pool machine".
//
// WHY IT IS A SEPARATE MODULE. `lib/program/lane-create.js` is the local path whole — row, worktree,
// marker, launch, membership — and it is at its own-line budget (tools/function-size-lint.js freezes
// `createLane` at 211 lines) and under a 1,300-line file cap for this change set. A remote create is a
// DIFFERENT sequence: the home writes the row and the brief, then hands the WORK to the box over the
// pool transport and waits for a receipt. Nothing here cuts a worktree, writes a marker or spawns a
// session — the box does that (lib/program/peer-handlers-lane.js), using the SAME modules.
//
// THE SEQUENCE, and the reason for each step's position:
//   1. the lane row (owner mutation `programLaneCreate`), `machine_id = <box instance id>`,
//      `ctm_session_id = null` — a row with no session yet, exactly like the local path's step 6.
//   2. `placement_json.remote` = `{origin:'launched', state:'dispatched', request_id: <ticket>, …}` —
//      the DURABLE desired state the board reads and the reconciler re-derives work from.
//   3. the brief, rendered on the HOME with `Machine: <box name>`: the TL must read the name of the
//      machine it actually runs on, and the home is the only side that knows which box placement chose.
//   4. a `program.lane_launch` outbox row on the home's EXISTING peer outbox (`program_events`) — the
//      same table `lib/program/reconcile.js` already drives for `program.join`/`program.release`. Its
//      `payload_json` is the arg object, so a resend is byte-for-byte the first request.
//   5. ONE inline `sendToMachine` (30 s) — the EM does not wait for a reconciler tick.
//   6. `applyLaunchReceipt`, the ONE place a box answer is turned into home writes. The reconciler
//      calls it too, so a lost answer and a live one can never apply differently.
//
// IDEMPOTENCE (Stripe's rule). The `delivery_id` is `'launch:' + ticket_id` — derived from the
// HOME's own row, never minted per attempt — so the box can recognise a resend and answer the SAME
// receipt (lib/storage/program-launch-store.js). On this side the receipt is applied through
// compare-and-swap (`programLaneRebind` from NULL) plus an idempotent `programMemberUpsert`, so a
// second application is a no-op rather than a second membership.
//
// FAILURE SHAPES. A box that REFUSES (`ok:false` + a code) ends the home lane with that code and
// throws the typed refusal — the EM learns why. A box that does not ANSWER is NOT a refusal: the lane
// stays `dispatched` and the caller gets `launch_pending`, because the rule ("unreachable is unknown,
// not gone") forbids ending a lane on silence. `not_feasible` is the one code the home renames:
// It spells the EM-facing refusal `no_feasible_machine` and carries the box's `filtered` list.
//
// NO SSH, NO second dial path. Every byte below travels over `lib/program/peer-transport.js`, the
// one transport, which rides the CTM pool's own hub bridge — reached through the INJECTED
// `deps.sendToMachine` seam (see requireSeam), so this module requires neither the transport nor
// `../hub-bridge-box` and the program suite stays out of the db.js forward closure.

const { ProgramError } = require('./staffing');
const { activeRulings } = require('./store-read');
// The ONE pure label policy, read from the SHARED leaf — a require-free
// module — so this module never re-derives `name || id` and never adds an edge into the CTM label
// binding's blast radius. lib/machine-owner-label.js (which binds the same policy to the registry) would
// pull hub-role -> fleet-population-policy/replica-authority into every program test and tip
// hubFilesOver25Pct over its ceiling (tools/test-reach-lint.js); the shared leaf does not.
const { baseOwnerName, looksLikeMachineId } = require('@memda/shared/machine-owner-label');
// The enrollment row is keyed by the lane's ticket, so the remote path — which creates the
// row — settles it here, through the same helper (and the same owner-routed mutate) the local path uses.
const { settleEnrollment } = require('../lane-trial/enroll');
// "Ledger completeness": `endRemoteLane` below is an `ended_json` writer, so it records the
// lane-outcome ledger row exactly as the local failure path (lib/program/lane-create.js
// #endLaneAfterFailure) does. The module is already in the test-reach closure through lane-create.js.
const { recordLaneOutcome } = require('./lane-outcome');

/** The home waits 30 s for the box's receipt — the SAME budget a peer op gets (peer-transport). */
const REMOTE_LAUNCH_DEADLINE_MS = 30000;
/** How long after a dispatch the reconciler re-sends the SAME `delivery_id`. */
const LAUNCH_RESEND_AFTER_MS = 2 * 60_000;

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

/**
 * The three seams a remote create needs from the SERVER scope, injected through `ctx.deps` and wired by
 * `lib/program/lane-placement-wiring.js#buildRemoteLaneDeps(S)` through the programs API `configure`.
 *
 * WHY THEY ARE INJECTED (the "one dial path" rule). This module is required by `lib/program/lane-create.js`,
 * which is required by most of the program suite — so ANY require here is a require in every test that
 * touches a lane. `./lane-placement-wiring` reaches `./machine-registry` -> `db.js`, `./peer-transport`
 * reaches `../hub-bridge-box` -> `db.js`, and `../../git-utils` reaches the git execution authority —
 * so a require fallback would drag the whole `db.js` forward closure into the program suite
 * (tools/test-reach-lint.js `hubFilesOver25Pct`; the same reason `peer-handlers-lane.js` takes its
 * workspace/launcher seams from deps). The production values are therefore passed IN, never resolved here.
 *
 * A MISSING seam is a NAMED refusal — `launch_failed`, with the seam's own name in the message — never a
 * silent fallback: a hub that did not wire its transport would otherwise write a lane row it can never
 * launch.
 *
 * @param {object} deps the caller's `ctx.deps`
 * @param {string} name `sendToMachine` | `homeHeadSha` | `repoRemoteKeyOf`
 * @returns {Function} the seam
 * @throws {ProgramError} `launch_failed` when the seam is not a function
 */
function requireSeam(deps, name) {
  const seam = deps && deps[name];
  if (typeof seam !== 'function') {
    throw refuse('launch_failed', `the remote lane path is not wired: this hub has no ${name} seam`, {
      seam: name,
    });
  }
  return seam;
}

/** The kill switch is OFF and the EM named a machine. The refusal, with
 * the message text and the `filtered` row VERBATIM, under the `remote_lanes_disabled` code. Here rather than
 * in lane-create.js because both builders ARE the remote path's refusals, and lane-create.js is under a
 * 1,300-line cap for this change set. PURE. */
function remoteLanesDisabledRefusal(machine) {
  const name = String(machine == null ? '' : machine);
  return refuse('remote_lanes_disabled', `Machine ${name} is not reachable from this hub yet.`, {
    filtered: [{ machine: name, reason: 'machine_not_available' }],
  });
}

/** The switch is ON but `machine` is not among this hub's candidates at all — the same
 * code and `filtered` row today's create produced, so a caller that names a machine this pool does not
 * hold reads the same answer before and after the change. PURE. */
function machineNotAvailableRefusal(machine) {
  const name = String(machine == null ? '' : machine);
  return refuse('no_feasible_machine', `Machine ${name} is not reachable from this hub yet.`, {
    filtered: [{ machine: name, reason: 'machine_not_available' }],
  });
}

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  const ms = Number(value);
  const date = new Date(Number.isFinite(ms) ? ms : Date.now());
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  return Number.isFinite(Number(value)) ? Math.trunc(Number(value)) : Date.now();
}

/**
 * The injected clock, read as milliseconds. Every caller hands `now` as a FUNCTION (`lane-create.js`'s
 * `deps.now`, and the reconciler's `() => at`) so the clock stays injectable for tests; a raw value is
 * still accepted, because `toMs(Date.now())`-shaped callers exist elsewhere in the program modules.
 */
function clockMs(now) {
  return toMs(typeof now === 'function' ? now() : now);
}

function safeJson(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(String(raw));
  } catch {
    return null; // expected: a corrupt payload column is "no payload", never a throw
  }
}

/** The home row's `placement_json` and current binding, read in ONE statement. */
function readLaneState(db, ticketId) {
  try {
    const row = db.prepare('SELECT placement_json, ctm_session_id FROM program_lanes WHERE ticket_id = ?').get(String(ticketId));
    if (!row) return { placement: {}, sessionId: '' };
    return { placement: safeJson(row.placement_json) || {}, sessionId: String(row.ctm_session_id || '') };
  } catch {
    return { placement: {}, sessionId: '' }; // expected: a database with no program_lanes has no row to read
  }
}

/**
 * The `charter_repos`: the program's charter roots, deduped in order. A deliberate local copy of
 * `lib/program/program-adopt.js#charterRoots` (7 lines): this module is required BY `lane-create.js`,
 * and `program-adopt.js` requires `lane-create.js`, so importing it here would close a require cycle.
 */
function charterReposOf(program) {
  const repos = program && program.charter && Array.isArray(program.charter.repos) ? program.charter.repos : [];
  const roots = [];
  for (const repo of repos) {
    const root = repo && typeof repo === 'object' ? String(repo.root == null ? '' : repo.root).trim() : '';
    if (root && !roots.includes(root)) roots.push(root);
  }
  return roots;
}

/** The owner-facing name of the machine placement chose. The row's own
 *  `name` (already the owner's name, from machine-self/hostname) when it is a name, else the shared
 *  ladder (`baseOwnerName`): the row's displayName/hostname, the host parsed from a well-formed instance
 *  id, or `Unnamed machine` — NEVER the instance id, so a refusal or a `Machine:` line can never print
 *  an id (the rule the machine-label lint ratchets). */
function machineNameOf(machines, id) {
  const wanted = String(id == null ? '' : id);
  for (const row of Array.isArray(machines) ? machines : []) {
    if (!row || typeof row !== 'object') continue;
    if (String(row.id == null ? '' : row.id) !== wanted) continue;
    const name = String(row.name == null ? '' : row.name).trim();
    if (name && !looksLikeMachineId(name)) return name;
    return baseOwnerName(row);
  }
  // No row names this machine: the shared ladder still yields a name (host-from-id / `Unnamed machine`),
  // never the raw id.
  return baseOwnerName({ instanceId: wanted });
}

/**
 * The home HEAD of the branch this lane was cut from (`base_sha`). '' when the checkout has no
 * commit, is not a repo, or the reader is not wired — the box then falls back to `main` (its own rule),
 * never to a fabricated sha.
 */
async function readHeadSha(repoRoot, deps = {}) {
  const reader = requireSeam(deps, 'homeHeadSha');
  const root = String(repoRoot || '').trim();
  if (!root) return '';
  try {
    return String((await reader(root)) || '').trim();
  } catch {
    return ''; // expected: not a checkout / no commits / detached -> the box chooses the base itself
  }
}

/**
 * The one sender — the caller's `sendToMachine` seam, and ONLY that. In production it is
 * `lib/program/lane-placement-wiring.js#buildRemoteLaneDeps(S)`, wired into the programs API
 * `configure({...})` by `server/init/14.js`; the two-machine harness passes its transport stub.
 */
function senderOf(deps = {}) {
  return requireSeam(deps, 'sendToMachine');
}

/** This machine's own pool instance id — the `home_instance_id` the box checks the caller against. */
function homeInstanceIdOf(deps = {}) {
  if (typeof deps.selfInstanceId === 'function') {
    try {
      return String(deps.selfInstanceId() || '');
    } catch {
      return ''; // REPORT: identity not ready -> '' (the box then refuses the request, never mis-attributes it)
    }
  }
  return typeof deps.selfInstanceId === 'string' ? deps.selfInstanceId : '';
}

/**
 * The `program.lane_launch` arguments. Kept in ONE function so the outbox row's payload and the
 * inline send are the same object — a reconciler resend is then byte-for-byte the first request.
 */
function launchArgsFor(ctx, extra) {
  return {
    delivery_id: `launch:${extra.ticketId}`,
    program_id: ctx.programId,
    ticket_id: extra.ticketId,
    lane_slug: ctx.laneSlug,
    branch: extra.branch,
    repo_remote_key: extra.repoRemoteKey,
    base_sha: extra.baseSha,
    harness: ctx.harness,
    model_choice: ctx.modelChoice || {},
    review_level: ctx.reviewLevel === undefined ? null : ctx.reviewLevel,
    lane_policy: ctx.lanePolicy === undefined ? null : ctx.lanePolicy,
    review_policy: ctx.reviewPolicy === undefined ? null : ctx.reviewPolicy,
    trial_id: ctx.trialId === undefined ? null : ctx.trialId,
    trial_arm: ctx.trialArm === undefined ? null : ctx.trialArm,
    brief_text: extra.briefText,
    home_instance_id: extra.homeInstanceId,
    member_revision: 1,
    charter_repos: charterReposOf(ctx.program),
    label: String((ctx.program && ctx.program.label) || ''),
  };
}

/** Has this lane already been bound (to the SAME session)? The replay guard. */
async function bindRemoteLane({ db, mutate, ticketId, sessionId }) {
  const swapped = await mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId: sessionId });
  if (swapped && swapped.changes === 1) return;
  // The row was bound between the answer and this write — a replay of the SAME receipt is benign, a
  // DIFFERENT session is a lost race and must never be overwritten.
  const current = readLaneState(db, ticketId).sessionId;
  if (current && current === sessionId) return;
  throw refuse('binding_changed', 'The lane was bound by someone else during launch.', { ticket_id: ticketId });
}

/** Merge a patch into `placement_json.remote` (the durable remote state) and write the row. */
async function patchRemote(ctx, patch) {
  const { placement } = readLaneState(ctx.db, ctx.ticketId);
  const remote = { ...(placement.remote || {}), ...patch, last_contact_at: toIso(ctx.at) };
  await ctx.mutate('programLaneUpdate', {
    ticketId: ctx.ticketId,
    placementJson: JSON.stringify({ ...placement, remote }),
    updatedAt: toIso(ctx.at),
  });
}

/** The box refused. End the home lane with the box's own code and throw the typed refusal. */
async function endRemoteLane(ctx, code, message, extra = {}) {
  const { placement } = readLaneState(ctx.db, ctx.ticketId);
  const remote = { ...(placement.remote || {}), state: 'failed', last_error: code, last_contact_at: toIso(ctx.at) };
  await ctx.mutate('programLaneUpdate', {
    ticketId: ctx.ticketId,
    placementJson: JSON.stringify({ ...placement, remote }),
    endedJson: JSON.stringify({
      at: toIso(ctx.at), by: 'system', outcome: 'stopped', reason: code, detail: code, machine: ctx.machineName,
    }),
    updatedAt: toIso(ctx.at),
  });
  // A refused remote launch is a lane END path too, so it
  // records the same ledger row every other writer does. Idempotent and never throws, so it cannot
  // change the typed refusal below (the local path's `endLaneAfterFailure` shape).
  if (ctx.db) await recordLaneOutcome(ctx.ticketId, { db: ctx.db });
  throw refuse(code, message, extra);
}

/**
 * Apply ONE box answer — the SHARED half of the inline path and the reconciler.
 *
 * @param {{db:object, mutate:Function, now:Function, ticketId:string, machineId:string,
 *   machineName:string, eventId?:number|string, programId:string, peer:object|null}} ctx `peer` is the
 *   `sendToMachine` answer (`{ok:true,result}` | `{ok:false,code,…}`), or null when the send threw.
 * @returns {Promise<{state:'launched'|'dispatched', session_id?:string, worktree?:string,
 *   branch?:string, base_sha_used?:string}>} `launched` after the row, the binding, the member row and
 *   the outbox row are all written; `dispatched` when the box has not answered yet (not a failure)
 * @throws {ProgramError} the box's refusal code — the home lane is ended first
 */
async function applyLaunchReceipt(ctx) {
  const at = clockMs(ctx.now);
  const receipt = ctx.peer && ctx.peer.ok === true && ctx.peer.result && typeof ctx.peer.result === 'object'
    ? ctx.peer.result
    : null;

  // receipt: `{ok:true, state:'launched', ctm_session_id, worktree, branch, base_sha_used}`.
  if (receipt && receipt.ok === true && receipt.state === 'launched') {
    const sessionId = String(receipt.ctm_session_id || '');
    if (!sessionId) return { state: 'dispatched' }; // a launched receipt with no session is "not answered yet"
    await bindRemoteLane({ db: ctx.db, mutate: ctx.mutate, ticketId: ctx.ticketId, sessionId });
    await patchRemote({ ...ctx, at }, {
      state: 'launched',
      ctm_session_id: sessionId,
      worktree: String(receipt.worktree || ''),
      branch: String(receipt.branch || ''),
      base_sha_used: String(receipt.base_sha_used || ''),
      last_error: null,
    });
    await ctx.mutate('programMemberUpsert', {
      ctmSessionId: sessionId, programId: String(ctx.programId || ''), role: 'tl', ticketId: ctx.ticketId, joinedAt: toIso(at),
    });
    if (ctx.eventId !== undefined && ctx.eventId !== null) {
      await ctx.mutate('programEventSettle', { id: String(ctx.eventId), state: 'delivered', nowMs: at });
    }
    return {
      state: 'launched',
      session_id: sessionId,
      worktree: String(receipt.worktree || ''),
      branch: String(receipt.branch || ''),
      base_sha_used: String(receipt.base_sha_used || ''),
    };
  }

  // receipt: `{ok:false, error:{code,message}}` — a STORED refusal, so a resend answers the same.
  if (receipt && receipt.ok === false) {
    const error = receipt.error && typeof receipt.error === 'object' ? receipt.error : {};
    const code = String(error.code || 'launch_failed');
    const message = String(error.message || `Machine ${ctx.machineName} refused the launch.`);
    if (ctx.eventId !== undefined && ctx.eventId !== null) {
      await ctx.mutate('programEventSettle', { id: String(ctx.eventId), state: 'delivered', nowMs: at });
    }
    if (code === 'not_feasible') {
      // The EM-facing name for "the box cannot host this lane", with the box's own reasons.
      return endRemoteLane(ctx, 'no_feasible_machine', message, {
        filtered: Array.isArray(receipt.filtered) ? receipt.filtered : [],
        machine: ctx.machineId,
        machine_name: ctx.machineName,
      });
    }
    return endRemoteLane(ctx, code, message, { machine: ctx.machineId, machine_name: ctx.machineName });
  }

  // No answer, a timeout, or `{ok:true, state:'in_progress'}` (a concurrent duplicate saw the first
  // launch running). The lane is NOT ended on silence — it stays `dispatched` and the outbox row
  // keeps the request for the reconciler, which re-sends the SAME `delivery_id`.
  if (ctx.eventId !== undefined && ctx.eventId !== null) {
    await ctx.mutate('programEventSettle', {
      id: String(ctx.eventId),
      state: 'pending',
      nextRetryAtMs: at + LAUNCH_RESEND_AFTER_MS,
      lastError: receipt ? 'in_progress' : String((ctx.peer && ctx.peer.code) || 'no_answer'),
      nowMs: at,
    });
  }
  return { state: 'dispatched' };
}

/**
 * Create one lane on ANOTHER pool machine. Called by `createLane` when placement chose a
 * non-local machine; the caller's `ctx` carries everything the local path already resolved — the
 * program, the classified workspace, the placement record, the model choice and its helper functions
 * (`createLaneRow`, `renderBrief`, `now`) — so this module owns the REMOTE sequence only.
 *
 * @returns {Promise<object>} the `lane_create` result shape, plus `machine`; or `{launch_pending:true,
 *   ticket_id, machine, state:'dispatched'}` when the box has not answered yet
 * @throws {ProgramError} the box's refusal code (the home lane is ended first)
 */
async function createRemoteLane(ctx) {
  const { db, mutate, placement, workspace } = ctx;
  // The three SERVER-scope seams resolved BEFORE the first write, so a half-wired hub refuses with
  // nothing created (see requireSeam for why this module may not require any of them itself).
  requireSeam(ctx.deps, 'sendToMachine');
  requireSeam(ctx.deps, 'homeHeadSha');
  requireSeam(ctx.deps, 'repoRemoteKeyOf');
  const at = clockMs(ctx.now);
  const machineId = String(placement.chosen);
  const machineName = machineNameOf(ctx.machines, machineId) || machineId;
  const repoRoot = workspace.kind === 'git' ? String(workspace.path) : '';
  const baseSha = await readHeadSha(repoRoot, ctx.deps);
  const repoRemoteKey = await requireSeam(ctx.deps, 'repoRemoteKeyOf')(repoRoot);
  const homeInstanceId = homeInstanceIdOf(ctx.deps);
  const workspaceField = { kind: workspace.kind, path: workspace.path, branch: null };
  const remote = {
    origin: 'launched',
    state: 'dispatched',
    // Filled below: the row's own ticket id names the request, and it also names the branch
    // (`<slug>-<last 6 of the ticket>`, the SAME rule the local path uses).
    request_id: '',
    machine_name: machineName,
    requested: String(ctx.requestedMachine || ''),
    base_sha_requested: baseSha,
    base_sha_used: '',
    worktree: '',
    branch: '',
    ctm_session_id: null,
    last_contact_at: toIso(at),
    last_error: null,
    end_pending_remote: false,
  };

  // 1. the row. `createLaneRow` is the local path's own step 6 — the reuse and the
  // unbound-row fence included, so a remote create behaves exactly like a local one.
  const created = await ctx.createLaneRow(db, mutate, {
    programId: ctx.programId,
    slug: ctx.laneSlug,
    title: ctx.laneSlug,
    laneClass: ctx.laneClass,
    whySession: ctx.whySession,
    scopeMd: ctx.scopeMd,
    sourceMd: ctx.sourceMd,
    repoRoot: workspace.path,
    machineId,
    harness: ctx.harness,
    modelChoiceJson: JSON.stringify(ctx.modelChoice || {}),
    placementJson: JSON.stringify({ ...placement, workspace: workspaceField, remote }),
    doneCriteriaJson: ctx.doneCriteriaJson,
    ctmSessionId: null,
    createdAt: ctx.now(),
  });
  const ticketId = String(created.ticket_id);
  const branch = `${ctx.laneSlug}-${ticketId.slice(-6)}`;

  // 1b. the ENROLLMENT row (idempotent on `ticket_id`), now that the ticket exists — the
  // remote path's half of the local step 6b, through the same helper. Its identity rides the launch args
  // and the brief, so a trial-enrolled lane is enrolled wherever it runs.
  const { trialId, trialArm } = settleEnrollment(ctx.laneTrialMutate, {
    ticketId, enrollment: ctx.trialEnrollment, modelChoice: ctx.modelChoice, enrolledAt: toIso(at),
  });

  // 2. the row names its own request (and its branch) now that the ticket exists (the `remote` case).
  await mutate('programLaneUpdate', {
    ticketId,
    placementJson: JSON.stringify({ ...placement, workspace: workspaceField, remote: { ...remote, request_id: ticketId, branch } }),
    updatedAt: toIso(at),
  });

  // 3. the brief, rendered HERE (the home), naming the box the lane will run on.
  const briefText = ctx.renderBrief({
    program: ctx.program,
    laneSlug: ctx.laneSlug,
    ticketId,
    laneClass: ctx.laneClass,
    whySession: ctx.whySession,
    scopeMd: ctx.scopeMd,
    sourceMd: ctx.sourceMd,
    rulings: activeRulings(db, ['global', ctx.programId]),
    modelChoice: ctx.modelChoice,
    harness: ctx.harness,
    machine: machineName,
    criteria: ctx.doneCriteria,
    trialArm,
    // The worktree does not exist yet and is the BOX's to name; the TL learns its cwd from its own
    // launch. A `Workspace:` line naming a home path here would be a lie.
  });

  // 4. the outbox row, on the SAME `program_events` table the join/release reconciler already drives.
  const args = launchArgsFor({ ...ctx, trialId, trialArm }, { ticketId, branch, repoRemoteKey, baseSha, briefText, homeInstanceId });
  const enqueued = await mutate('programEventEnqueue', {
    programId: ctx.programId,
    targetCtmSessionId: machineId,
    kind: 'program.lane_launch',
    payload: args,
    nextRetryAtMs: at,
    createdAtMs: at,
  });
  const eventId = enqueued && enqueued.id !== undefined ? enqueued.id : null;

  // 5. ONE inline send. A transport that REJECTS is "no answer", never a failed create.
  let peer = null;
  try {
    peer = await senderOf(ctx.deps)({
      machineInstanceId: machineId,
      callerSessionId: String(ctx.callerSessionId || ''),
      op: 'program.lane_launch',
      args,
      deadlineMs: REMOTE_LAUNCH_DEADLINE_MS,
    });
  } catch (error) {
    // REPORT: the transport is documented never to reject; a reject is still just "no answer yet".
    console.warn('[program-lane-create] remote launch send failed:', (error && error.message) || error);
    peer = { ok: false, code: 'op_failed', message: (error && error.message) || String(error) };
  }

  // 6. the receipt.
  const outcome = await applyLaunchReceipt({ db, mutate, now: ctx.now, ticketId, machineId, machineName, eventId, programId: ctx.programId, peer });

  if (outcome.state !== 'launched') {
    // Not an error — the box has not answered yet and the reconciler owns the rest.
    return { launch_pending: true, ticket_id: ticketId, machine: machineName, machine_id: machineId, state: 'dispatched' };
  }

  // The door's own ledger link (a promoted EM's `program.promoted`), when the caller wired one.
  if (typeof ctx.recordDoorLink === 'function') {
    await ctx.recordDoorLink({ programId: ctx.programId, callerSessionId: ctx.callerSessionId, laneSessionId: outcome.session_id, laneSlug: ctx.laneSlug, ticketId });
  }

  return {
    ticket_id: ticketId,
    ctm_session_id: outcome.session_id,
    machine: machineName,
    machine_id: machineId,
    harness: ctx.harness,
    model_choice: ctx.modelChoice,
    placement,
    workspace: { kind: workspace.kind, path: String(outcome.worktree || ''), branch: outcome.branch || branch },
    review_policy: ctx.reviewPolicy === undefined || ctx.reviewPolicy === null ? 'none' : ctx.reviewPolicy,
    ...(ctx.reviewLevel ? { review_level: ctx.reviewLevel } : {}),
    ...(ctx.promoted ? { promoted: true, program_id: ctx.programId } : {}),
  };
}

module.exports = {
  createRemoteLane,
  applyLaunchReceipt,
  remoteLanesDisabledRefusal,
  machineNotAvailableRefusal,
  machineNameOf,
  readHeadSha,
  requireSeam,
  LAUNCH_RESEND_AFTER_MS,
  REMOTE_LAUNCH_DEADLINE_MS,
};
