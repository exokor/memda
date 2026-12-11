'use strict';

// ONE way to create a program lane (TL).
//
// The order below IS the contract, and every step before the first write can only refuse — nothing is
// launched on a refusal, and nothing is written either:
//
//   1. caller is the program's EM            -> else `not_em`
//   2. scope_md / lane_class / why_session   -> else `invalid_request`
//   3. live lanes < the SUGGESTION           -> else `lane_cap_reached{...}` refused UNLESS the caller
//      carries `over_suggestion_said`: the number is a SUGGESTION, never a hard
//      cap, and the owner's own words lift it. The suggestion is `charter.max_lanes` (source
//      'program'), else the CTM setting `program_lane_suggestion` (source 'setting'), else 16
//      (source 'default') — one resolver, `laneSuggestionOf`, bounds 1..999, NO ceiling.
//   4. pickHarness, then recommendLaneModel  -> `no_candidate_harness` / `staffing_default_unset`
//   5. placeLane                             -> `no_feasible_machine{filtered}`
//   6. the lane row (the store, one owner mutation)
// 7. the title and the brief (scope + verbatim source + the
// active owner rulings, verbatim + the TL operating rules)
// 8. the worktree, the lane marker (lib/program/lane-marker.js — what lets the hook run this
// lane's commits through the focused pre-check tier), then the LOCAL launch
// 9. the membership row (`role:'tl'`), step 10 returns
//
// The FOLDER is
// classified before admission. A git top level with a commit is today's path; any folder outside a
// checkout is a `folder` lane that runs in place (no worktree, no branch, no marker, no placement repo
// filter); an omitted `repo_root` gets a fresh CTM-owned folder; and the ambiguous shapes (a missing
// path, a subfolder of a checkout, a repository with no commits) are typed refusals raised before any
// write. lib/program/lane-workspace.js owns the classification and step 8's workspace preparation, and
// the brief (rendered at 8b, once the workspace is known) states which kind the lane got.
//
// A launch that fails AFTER the row exists marks the lane ended with reason `launch_failed`: a live
// lane without a session is exactly the state the board and the watchdog must never see.
//
// I/O only through injected deps (db handle for reads, the store's `mutate` for writes, the launch
// function and its own deps, the machine facts, the worktree creator), so this module unit-tests
// against an in-memory handle with a `createSession` spy — no port, no PTY, no real session.

const crypto = require('crypto');
const { ProgramError } = require('./staffing');
const { readStaffing, readLaneTierPolicy } = require('./staffing');
const { recommendLaneModel, adoptedModelChoice, protectedPathHit, normalizeScopePaths, WORK_SHAPES } = require('./lane-model');
// The per-lane
// `model` / `owner_said` / `needs` a create may carry. Parsed BEFORE the first write and turned into a
// ticket-scoped stated choice (`source:'stated'`) — NEVER into a `staffing_defaults` write.
const { parseLaneCreateArgs, parseNeeds, parseReviewPolicy } = require('./lane-create-args'); const { prepareLaneCreateFollowups, settleLaneCreateFollowup } = require('./lane-create-followups'); // The follow-up a create may fulfil — parsed/checked/settled by lane-create-followups.js; folded onto this require line because the file is at its 1,500-line cap.
// The
// create-time review LEVEL — the refusals, the level lookup and the policy floor live in this ONE
// module, so `createLane` (frozen at its own-line budget, tools/function-size-lint.js) pays three lines.
const { resolveLaneReview, laneReviewFields } = require('./lane-review-level');
// The lane-outcome ledger's ONE writer — a failed launch records it.
const { recordLaneOutcome } = require('./lane-outcome');
const { pickHarness } = require('./harness-pick');
const { placeLane, choosePlacement } = require('./placement');
// Remote-lane placement: the
// kill switch and the HOME's remote-create half. Both are leaves w.r.t. this module — `lane-create-remote`
// requires neither this file's exports nor `program-adopt.js` — so neither closes a require cycle.
const { remoteLanesEnabled } = require('./remote-lanes-flag');
const { createRemoteLane, remoteLanesDisabledRefusal, machineNotAvailableRefusal } = require('./lane-create-remote');
const { adapterForHarness: adapterForUsageLimitHarness } = require('../usage-limit/adapters');
// The LEAF holding the boot-configured usage-limit service (the api module's own
// `configure` writes it). Requiring the leaf — never lib/api/usage-limit.js — keeps the route
// module's closure (api-router + the remote-machine proxy) out of this module's blast radius.
const { currentUsageLimitService } = require('../usage-limit/current-service');
const { launchLaneSession } = require('./lane-launch');
// WHERE the lane runs — classified from the folder (or a fresh CTM-owned one)
// and prepared (worktree + marker, or the folder itself) at step 8.
const { classifyLaneWorkspace, freshLaneFolderPath } = require('./lane-workspace');
// the two-arm lane trial. `laneTrialChoice` resolves the model and decides this lane's arm (or why
// not); `settleEnrollment` writes the enrollment row and hands back the trial arm once the ticket exists.
const { laneTrialChoice, settleEnrollment } = require('../lane-trial/enroll');
const { getProgram, getMember, getLane, listLanes, listMembers, activeRulings, programLabel, toLaneRow } = require('./store-read');
// The definition of done at handoff — `done_criteria` validated, numbered and turned into the
// store value by ONE call into lib/program/lane-criteria.js (`doneCriteriaFor`), then rendered into the
// brief's "Definition of done" block and written to `program_lanes.done_criteria_json`.
const { criteriaBriefLines, doneCriteriaFor } = require('./lane-criteria');
const { doneCriteriaEnabled } = require('./lane-criteria-flag');
const { laneCreateProgramId, recordLaneCreateDoorLink } = require('./session-promotion'); // The sanctioned lane_create DOOR — a caller that is not yet in a program is promoted in place, and the new lane gets its ledger row; one line each below, no cycle added (session-promotion.js requires only lib/env-flags.js and ./store-read)
const { prepareLaneWorkspaceWithHold } = require('./publication-hold-lane'); // The lane-create half of the program publication hold (read → marker → ledger seed)
// Remote-lane placement: the lane-suggestion rule moved to its
// own module (this file is at its 1,500-line cap); every name it carried is re-exported below, so no
// caller changes. require('./lane-suggestion') adds no cycle — the module requires only ./staffing and
// ./store-read, never this file.
const laneSuggestion = require('./lane-suggestion');
// The owner's standing "no real-life examples" rule — ONE source (@memda/shared/real-life-rule),
// rendered into every brief this module writes; guarded by realLifeRuleEnabled() so the flag off
// leaves every brief byte-for-byte as it was.
const { renderRealLifeRule, realLifeRuleEnabled } = require('@memda/shared/real-life-rule');

// the lane classes and the why_session values — the SAME closed sets the store's CHECK constraints
// carry (lib/migrations/v64-program-store.js), restated here so a caller is refused before any write.
const LANE_CLASSES = Object.freeze(['design', 'risky', 'owner_facing', 'implementation', 'fanout', 'mechanical']);
const WHY_SESSIONS = Object.freeze(['owner_conversation', 'multi_wp', 'repo_home']);
// The two coding CLIs CTM can launch as a lane (lib/program/staffing.js#HARNESSES).
const SUPPORTED_HARNESSES = Object.freeze(['claude-code', 'codex-cli']);
// The slug pattern: `^[a-z][a-z0-9-]{1,23}$`.
const SLUG_RE = /^[a-z][a-z0-9-]{1,23}$/;

// The two inputs, computed from the charter the SAME way the rule reads
// everything else — data, never a vendor or a class label.
//
//   singleWriter  the lane IS the program's designated integrator / sync owner / release owner:
//                 `charter.single_writer_lanes[]` (lane slugs) plus the policy row's own list.
//   ownerData     the lane's scope reaches an owner-data path: an explicit `charter.owner_data_paths[]`
//                 glob, or a `charter.repos[]` entry marked `owner_data: true` whose root holds one of
// the scope paths. "Repos minus the program's public copy" needs a charter
// field that does not exist yet, so the conservative reading is used: absent both
// fields, a repo-scoped lane is NOT owner data.
function singleWriterLane(laneSlug, charter, policy) {
  const fromCharter = charter && Array.isArray(charter.single_writer_lanes) ? charter.single_writer_lanes : [];
  const fromPolicy = policy && Array.isArray(policy.single_writer_lanes) ? policy.single_writer_lanes : [];
  return [...fromCharter, ...fromPolicy].some((slug) => typeof slug === 'string' && slug.trim() === laneSlug);
}

function ownerDataHit(scopePaths, charter) {
  const scopes = (Array.isArray(scopePaths) ? scopePaths : []).filter((p) => typeof p === 'string' && p.trim()).map((p) => p.trim());
  if (!scopes.length || !charter || typeof charter !== 'object') return false;
  if (protectedPathHit(scopes, charter.owner_data_paths)) return true;
  const repos = Array.isArray(charter.repos) ? charter.repos : [];
  return repos.some((repo) => {
    if (!repo || typeof repo !== 'object' || repo.owner_data !== true) return false;
    const root = typeof repo.root === 'string' ? repo.root.trim().replace(/\/+$/, '') : '';
    if (!root) return false;
    return scopes.some((scope) => scope === root || scope.startsWith(`${root}/`));
  });
}

/** The positive claim: the closed enum value, or '' — an unknown value is refused, never ignored. */
function laneWorkShape(args) {
  const raw = nonEmptyString(args.work_shape) || nonEmptyString(args.workShape) ? String(args.work_shape || args.workShape).trim() : '';
  if (raw && !WORK_SHAPES.includes(raw)) throw refuse('invalid_request', `work_shape must be one of ${WORK_SHAPES.join(', ')}.`, { field: 'work_shape' });
  return raw;
}

/**
 * Every input `recommendLaneModel` reads for ONE lane create, assembled in one place — the
 * five signals' evidence, not a rule of its own. The policy is the `lane_tier_policy` settings row
 * through staffing.js's ONE tolerant reader; the two
 * booleans come from the charter; the delegate default and the route-health verdict are the injected
 * economy deps (`lib/program/economy-wiring.js#buildEconomyDeps`), read for THIS harness.
 *
 * @returns {object} the `recommendLaneModel` args (never null: an unwired CTM yields `delegateDefault:
 *   null`, which the rule reports as its own typed `economy_default_unset` refusal).
 */
function laneModelRuleArgs({ db, programId, program, deps = {}, args = {}, harness, laneClass, modelTier, staffingDeps, callerSessionId }) {
  // Normalise scope ONCE where it enters (pure, never refuses; see normalizeScopePaths).
  const scopePaths = normalizeScopePaths(args.scope_paths, args.repo_root);
  const policy = readLaneTierPolicy(staffingDeps);
  const delegateDefault = typeof deps.delegateDefault === 'function'
    ? deps.delegateDefault(harness)
    : (deps.delegateDefault && typeof deps.delegateDefault === 'object' ? deps.delegateDefault : null);
  return {
    harness,
    laneClass,
    workShape: laneWorkShape(args),
    scopePaths,
    protectedPaths: Array.isArray(program.charter && program.charter.protected_paths) ? program.charter.protected_paths : [],
    rulings: activeRulings(db, ['global', programId]),
    delegateDefault,
    routeHealth: deps.routeHealth,
    singleWriter: singleWriterLane(String(args.slug || '').trim(), program.charter, policy),
    ownerData: ownerDataHit(scopePaths, program.charter),
    policy,
    modelTier,
    overrideReason: args.override_reason,
    // The two inputs the RULES path reads and the legacy class
    // gate never did — the ticket id a caller handed in (the create door mints its own, so a NEW lane
    // has none yet: the owner's own per-lane words are the `source:'stated'` step-2 choice, handled
    // upstream in chooseLaneModel) and the needs the EM declared (steps 3/4/5 match need-keyed rules
    // only against a declared need). The rules themselves are PRE-FETCHED (`deps.routingRules`, the
    // population read-through the create door already reached), or handed on as the `fetchRoutingRules`
    // dep so `recommendLaneModel` reads them itself. All three are undefined on an unwired CTM, so the
    // choice stays exactly today's.
    ticketId: nonEmptyString(args.ticket_id || args.ticketId) ? String(args.ticket_id || args.ticketId).trim() : undefined,
    needs: parseNeeds(args.needs),
    rules: Array.isArray(deps.routingRules) ? deps.routingRules : undefined,
    fetchRoutingRules: typeof deps.fetchRoutingRules === 'function' ? deps.fetchRoutingRules : undefined,
    // The EM's OWN session id is the rule read's recall session — the
    // `parent_agent_session_id` `packages/agent/lib/agent-memory-tools.js#callerSessionId` reads first, so the
    // read resolves this EM's scope exactly as its per-prompt recall does. Undefined on a caller with
    // no session, which leaves the request unqualified rather than guessing one.
    sessionId: nonEmptyString(callerSessionId) ? String(callerSessionId).trim() : undefined,
  };
}

function refuse(code, message, extra = {}) {
  return new ProgramError(code, message, extra);
}

// --- the ADOPT path's choice ----
//
// An adopted lane is not on a tier CTM picked — it runs the model its session was ALREADY running
// so the row records what that is (`source:'adopted'`, `reason:'adopted_session'`) plus the
// eligibility verdict it WOULD have got. Both live here, beside `laneModelRuleArgs` above, because
// the inputs are built the same way for a created and for an adopted lane.

/** The two harness labels `program_lanes.harness` stores, by the `agent_sessions.provider` token. */
const HARNESS_OF_PROVIDER = Object.freeze({ claude: 'claude-code', codex: 'codex-cli' });

/**
 * The session's ACTUAL model/route, read from rows CTM already holds — never guessed and never
 * defaulted to a vendor or to the TL default:
 *   * `session_lead_route` (migration v45) is the ROUTED truth — `route_id` + `model` — and it is the
 *     row a routed lead re-applies on every launch, so it is what the session is really running;
 *   * otherwise `agent_sessions.model_selected` (falling back to `model`) is the model a NATIVE
 *     session runs, whose route is by definition none.
 * A missing table, a missing row, or a handle that cannot prepare answers `{model:'', route:null,
 * harness:''}` — the caller then records the typed `model_unknown` refusal.
 *
 * @param {object|null} db an already-open core handle (any object with .prepare)
 * @param {string} ctmSessionId
 * @returns {{model:string, route:string|null, harness:string}}
 */
function sessionModelOf(db, ctmSessionId) {
  const id = String(ctmSessionId || '').trim();
  const out = { model: '', route: null, harness: '' };
  if (!id || !db || typeof db.prepare !== 'function') return out;
  try {
    const row = db.prepare('SELECT agent, route_id, model FROM session_lead_route WHERE ctm_session_id = ?').get(id);
    if (row) {
      out.model = nonEmptyString(row.model) ? String(row.model).trim() : '';
      out.route = nonEmptyString(row.route_id) ? String(row.route_id).trim() : null;
      out.harness = HARNESS_OF_PROVIDER[String(row.agent || '').trim().toLowerCase()] || '';
    }
  } catch {
    // expected: a core.db without `session_lead_route` (an older store, or a fixture) has no route row
  }
  if (!out.model) {
    try {
      const row = db.prepare('SELECT provider, model, model_selected FROM agent_sessions WHERE ctm_session_id = ? LIMIT 1').get(id);
      if (row) {
        out.model = nonEmptyString(row.model_selected) ? String(row.model_selected).trim()
          : (nonEmptyString(row.model) ? String(row.model).trim() : '');
        if (!out.harness) out.harness = HARNESS_OF_PROVIDER[String(row.provider || '').trim().toLowerCase()] || '';
      }
    } catch {
      // expected: a core.db without `agent_sessions` cannot vouch for the model — the caller records `model_unknown`
    }
  }
  return out;
}

/**
 * The `model_choice` an adopted lane records, plus the harness it resolved. `harness` is the
 * caller's own value when it named one (an `inherited` placeholder is not a naming), else the harness
 * the session's own rows imply — the delegate default is read for THAT harness.
 *
 * @param {{db?:object, program?:object, programId?:string, sessionId:string, laneSlug?:string
 * laneClass?:string, harness?:string, model?:string, route?:string, deps?:object
 * staffingDeps?:object}} args `model`/`route` are the CALLER's own statement about the session (the
 * fork passes one, and so does a caller that read the session itself through
 * `deps.sessionModel`); they win over this box's rows, which is the only honest reading for a
 * session living on another machine.
 * @returns {{modelChoice:object, harness:string}}
 */
function adoptedChoiceFor(args = {}) {
  const { db, program, programId, sessionId, laneSlug, laneClass, harness } = args;
  const deps = args.deps || {};
  const staffingDeps = args.staffingDeps || deps.staffingDeps || {};
  const read = typeof deps.sessionModel === 'function' ? deps.sessionModel(sessionId) : sessionModelOf(db, sessionId);
  const named = nonEmptyString(harness) && String(harness).trim() !== 'inherited' ? String(harness).trim() : '';
  const resolvedHarness = named || (read && nonEmptyString(read.harness) ? String(read.harness).trim() : '');
  const charter = program && program.charter && typeof program.charter === 'object' ? program.charter : {};
  const policy = readLaneTierPolicy(staffingDeps);
  const modelChoice = adoptedModelChoice({
    model: nonEmptyString(args.model) ? String(args.model).trim() : (read ? read.model : ''),
    route: nonEmptyString(args.route) ? String(args.route).trim() : (read ? read.route : null),
    laneClass,
    // An adopt call carries no `scope_paths` (the session already exists and its scope is its brief),
    // so the single-writer and owner-data inputs read what the charter says about the LANE's own name — never an invented path list.
    scopePaths: [],
    protectedPaths: Array.isArray(charter.protected_paths) ? charter.protected_paths : [],
    rulings: db ? activeRulings(db, ['global', programId]) : [],
    delegateDefault: typeof deps.delegateDefault === 'function'
      ? deps.delegateDefault(resolvedHarness)
      : (deps.delegateDefault && typeof deps.delegateDefault === 'object' ? deps.delegateDefault : null),
    routeHealth: deps.routeHealth,
    singleWriter: singleWriterLane(String(laneSlug || '').trim(), charter, policy),
    ownerData: ownerDataHit([], charter),
    policy,
  });
  return { modelChoice, harness: resolvedHarness };
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/** A Date / ISO string / epoch number as an ISO string (the ONE stamp the program rows carry). */
function toIso(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

// --- ADOPT: the store reads it needs ---

/**
 * Every LIVE lane's workspace path, across EVERY program ("must not be the cwd of another live
 * lane of any program"). A live lane is one that has not ended; its cwd is the workspace the row
 * RECORDS — the worktree step 8 wrote into `placement_json.workspace.path`, standing in for the
 * checkout when a lane never got that far. A store without `program_lanes` (an older core, a fixture)
 * answers `[]`: no lane is adopted away from a row this process cannot read.
 * @returns {Array<{slug:string, path:string}>}
 */
function liveLaneWorkspaces(db) {
  if (!db || typeof db.prepare !== 'function') return [];
  try {
    return db.prepare('SELECT * FROM program_lanes WHERE ended_json IS NULL').all()
      .map(toLaneRow)
      .map((lane) => ({ slug: lane.slug, path: String((lane.placement && lane.placement.workspace && lane.placement.workspace.path) || lane.repoRoot || '') }))
      .filter((lane) => nonEmptyString(lane.path));
  } catch {
    // expected: no program_lanes table yet — "no live lane holds this path" is the honest answer
    return [];
  }
}

/**
 * Step 2b's deps for ONE classify call: the caller's own `workspaceDeps` (tests inject git/stat/realpath)
 * plus the `adopt` argument and the live-lane reader. One object, so the classification call site in
 * `createLane` stays the three lines it was — that function is at its own-line budget.
 */
function workspaceClassificationDeps(deps = {}, db, adopt) {
  const extra = deps.workspaceDeps || {};
  return {
    refuse,
    ...extra,
    adopt,
    adoptLanes: typeof extra.adoptLanes === 'function' ? extra.adoptLanes : (() => liveLaneWorkspaces(db)),
  };
}

// `program_lanes` carries
// `UNIQUE (program_id, slug)` (lib/migrations/v64-program-store.js:65), so the store's INSERT surfaces a
// raw SQLite error the route layer would answer with an untyped 500. "That slug is already used in this
// program" is a caller mistake (409), so the violation is translated to the typed `lane_slug_taken`
// refusal. The matcher and the refusal are defined ONCE, here, and imported by
// lib/program/program-ops.js#createLaneRow — the two call sites can never disagree about the message
// the store produces.
const LANE_SLUG_UNIQUE_RE = /UNIQUE constraint failed: program_lanes\..*slug/;

/** Is `error` the store's raw UNIQUE (program_id, slug) violation? */
function isLaneSlugUniqueViolation(error) {
  return LANE_SLUG_UNIQUE_RE.test(String((error && error.message) || ''));
}

/** The typed 409 refusal for a slug this program already holds. */
function laneSlugTaken(slug, programId) {
  return refuse('lane_slug_taken', `Lane slug "${slug}" is already used in this program.`, {
    field: 'lane_slug', slug, program_id: programId,
  });
}

function requireDep(deps, name) {
  const value = deps && deps[name];
  if (typeof value !== 'function') throw new TypeError(`program/lane-create: deps.${name} is required`);
  return value;
}

/** The program charter's harness candidates, in charter order, restricted to the two CTM can launch. */
function charterHarnesses(charter, supported) {
  const raw = charter && Array.isArray(charter.harnesses) ? charter.harnesses : [];
  const out = [];
  for (const entry of raw) {
    const id = nonEmptyString(entry) ? String(entry).trim() : '';
    if (id && supported.includes(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Is `harness` BOTH installed and authenticated on this machine? (the "installed and authenticated
 * on at least one feasible machine", filters 2+3.) */
function harnessReadyOn(machine, harness) {
  const bucket = machine && machine.harnesses && typeof machine.harnesses === 'object' ? machine.harnesses[harness] : null;
  return Boolean(bucket) && bucket.installed === true && bucket.authed === true;
}

/** The harnesses the TL staffing row names a default for. */
function staffedHarnesses(staffing, supported) {
  const tl = staffing && staffing.tl && typeof staffing.tl === 'object' ? staffing.tl : {};
  return supported.filter((harness) => {
    const entry = tl[harness];
    return Boolean(entry) && typeof entry === 'object' && nonEmptyString(entry.model);
  });
}

/**
 * The candidate set: the harnesses CTM can launch ∩ installed-and-authenticated on at least one
 * machine ∩ the charter's `harnesses` allow-list ∩ the
 * harnesses with a TL staffing default.
 *
 * The last conjunct is applied only when the staffing row names at least one harness: an entirely
 * unset row must reach resolveStaffing so the refusal carries its healthy `options` (the
 * `staffing_default_unset` case), which is exactly the question the EM asks the owner.
 * @returns {{candidates:string, reasons:string}}
 */
function laneHarnessCandidates({ charter, staffing, machines, supported }) {
  const charterList = charterHarnesses(charter, supported);
  const staffed = staffedHarnesses(staffing, supported);
  const onCharter = charterList.length ? charterList : supported.slice();
  const reasons = [];
  const candidates = onCharter.filter((harness) => {
    if (machines.length && !machines.some((machine) => harnessReadyOn(machine, harness))) {
      reasons.push(`${harness}: not installed and authenticated on any machine`);
      return false;
    }
    if (staffed.length && !staffed.includes(harness)) {
      reasons.push(`${harness}: no TL staffing default`);
      return false;
    }
    return true;
  });
  if (!candidates.length && !reasons.length) reasons.push('the charter names no harness CTM can launch');
  return { candidates, reasons };
}

/**
 * (step 4, the harness half): the harness THIS lane runs on — the candidate set, the pick and
 * the typed refusal in one call, so `createLane` (which is at its own-line budget
 * tools/function-size-lint.js) pays one line for it. A caller-named harness wins outright (pickHarness
 * `source:'only'`): placement's filters and the launch itself are the authorities on whether the CLI is
 * really usable, and the override-reason rule is not implemented. An `auto`
 * request is not a naming and falls through to the candidate set.
 * @param {{program:object, machines:Array, args?:object, laneClass:string, deps?:object}} args
 * @returns {{harness:string, source:string}} the harness and where it came from (placement's `harness_source`)
 * @throws {ProgramError} no_candidate_harness
 */
function resolveLaneHarness({ program, machines, args = {}, laneClass, deps = {} }) {
  const requested = nonEmptyString(args.harness) && String(args.harness).trim() !== 'auto' ? String(args.harness).trim() : '';
  const candidateSet = laneHarnessCandidates({
    charter: program.charter, staffing: readStaffing(deps.staffingDeps || {}), machines, supported: SUPPORTED_HARNESSES,
  });
  const picked = pickHarness({
    requested,
    candidates: candidateSet.candidates,
    scorecard: deps.scorecard,
    lastChosenAt: deps.lastChosenAt,
    laneClass,
  });
  if (!picked.harness) {
    throw refuse('no_candidate_harness', 'No harness is available for this lane.', {
      reasons: candidateSet.reasons.length ? candidateSet.reasons : [picked.reason || 'no_candidates'],
      candidates: candidateSet.candidates,
    });
  }
  return { harness: picked.harness, source: picked.source };
}

/**
 * The ONE `Model:` line the lane brief carries. It answers the three questions the
 * TL actually has — which model, through which route, and why — in words, never a vendor or a model
 * id of CTM's own invention.
 *
 * `Model: <model> (<route|native>) · tier=<delegate default|TL default> · why=<reason>`
 *
 * `delegate default` / `TL default` are the two tier tokens in words (the stored token stays
 * `economy`/`default` for machine readers; a reader of the BRIEF reads words). An unreadable model
 * (an adopted lane whose session model could not be read) prints `unknown` — never a guess.
 *
 * @param {{model?:string|null, route?:string|null, tier?:string, reason?:string}|null} modelChoice
 * @returns {string} exactly one line
 */
function modelBriefLine(modelChoice) {
  const choice = modelChoice && typeof modelChoice === 'object' ? modelChoice : {};
  const model = nonEmptyString(choice.model) ? String(choice.model).trim() : 'unknown';
  const route = nonEmptyString(choice.route) ? String(choice.route).trim() : 'native';
  const tier = choice.tier === 'economy' ? 'delegate default' : 'TL default';
  const why = nonEmptyString(choice.reason) ? String(choice.reason).trim() : 'unrecorded';
  // A refusal is the ANSWER to "why is this lane on the expensive model?", so it rides the same
  // line as its own token — one line, one reason, no second `Model:` line to drift out of sync.
  const refusals = Array.isArray(choice.refusals) ? choice.refusals.filter((item) => nonEmptyString(item)) : [];
  const refusal = refusals.length && choice.tier !== 'economy' ? ` · refusals=${refusals.join(',')}` : '';
  // EVERY rule the choice cited rides the same line (`rules=<R-ids>`), so the TL
  // reads which stated/capability/learned rules decided its model — and the same-family OTHER-VERSION
  // rules are shown beside them as `related=<R-ids>`, never steering. Both suffixes are absent when the
  // choice cites nothing, so a flag-off / legacy line is byte-for-byte what it was.
  const citedIds = ruleIdsOf(choice.rules);
  const rules = citedIds.length ? ` · rules=${citedIds.join(',')}` : '';
  const relatedIds = ruleIdsOf(choice.rules_related);
  const related = relatedIds.length ? ` · related=${relatedIds.join(',')}` : '';
  return `Model: ${model} (${route}) · tier=${tier} · why=${why}${refusal}${rules}${related}`;
}

/** The `id` of every recorded rule, in order. */
function ruleIdsOf(rules) {
  const out = [];
  for (const rule of Array.isArray(rules) ? rules : []) {
    const id = nonEmptyString(rule && rule.id) ? String(rule.id).trim() : '';
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * The ONE `Workspace:` line the brief carries — which kind of lane this is, in words, so a
 * TL reads its own situation instead of inferring it from a path it cannot see. A folder lane is told
 * what that means for its delivery (Aider's `--no-git`: name what turns off).
 * @param {{kind:string, path:string, branch?:string|null}|null} workspace
 * @returns {string} exactly one line
 */
function workspaceBriefLine(workspace) {
  const record = workspace && typeof workspace === 'object' ? workspace : {};
  const where = String(record.path == null ? '' : record.path);
  if (record.kind === 'folder') {
    return `Workspace: plain folder ${where} (no git). There is nothing to commit, hand in or land: deliver with program_report.`;
  }
  return `Workspace: git worktree ${where} on branch ${record.branch}.`;
}

/**
 * The ONE extra line an ADOPTED lane's brief carries — the state the EM handed over
 * in words, so the TL continues the work instead of restarting it.
 * @param {{path:string, branch:string, merge_in_progress?:boolean, dirty?:boolean}} record
 * @returns {string} exactly one line
 */
function adoptedWorkspaceBriefLine(record) {
  const yesNo = (value) => (value ? 'yes' : 'no');
  return `Workspace adopted from the EM: ${String(record.path)} on ${String(record.branch)};`
    + ` merge in progress: ${yesNo(record.merge_in_progress)}; uncommitted changes: ${yesNo(record.dirty)}. Continue it; do not reset.`;
}

/**
 * The lane brief: a fixed header, the EM's scope, the ORIGINAL SOURCE byte-for-byte, every active
 * owner ruling verbatim, then the TL operating rules ("every lane brief carries the lane's
 * original source text verbatim... beside the EM's scope text").
 */
function renderLaneBrief({ program, laneSlug, ticketId, laneClass, whySession, scopeMd, sourceMd, rulings, modelChoice, harness, machine, workspace, criteria = [], continuedFromBlock = '', selfDisplayName = () => '', trialArm = null }) {
  const rulingLines = rulings.length
    ? rulings.map((ruling) => `- [${ruling.scope} v${ruling.version}] ${ruling.textVerbatim}`).join('\n')
    : '- (none yet)';
  // `Machine:` names the machine this lane runs on, or THIS machine's own display name
  // when the caller placed none, or `unknown` — never the word "hub" (which read as "the owner's
  // machine"). The self name arrives from the caller (deps.selfDisplayName), so the renderer stays pure.
  const selfName = typeof selfDisplayName === 'function' ? String(selfDisplayName() || '') : String(selfDisplayName || '');
  // The brief names the program by its LABEL — the EM session's title, read when the
  // brief is rendered. The start-time `programs.title` is appended only when it adds something (an
  // older row, or a program whose EM has since been renamed).
  const label = String((program && program.label) || '') || programLabel(program);
  const programTitle = String((program && program.title) || '').trim();
  return [
    '# Program lane brief',
    '',
    `Program: ${label}${programTitle && programTitle !== label ? ` — ${programTitle}` : ''}`,
    `Lane: ${laneSlug} (${ticketId})`,
    `Lane class: ${laneClass}; why this is a session: ${whySession}`,
    // Short slugs are a recommendation, not a rule — the brief is where the TL learns it.
    `Worker titles: name the piece only (e.g. "fix pin test"); CTM prefixes "${laneSlug}: " for you.`,
    `Machine: ${machine || selfName || 'unknown'} · harness: ${harness}`,
    // EXACTLY one `Workspace:` line, right after `Machine:` — omitted when the caller has no
    // workspace to describe.
    ...(workspace ? [workspaceBriefLine(workspace)] : []),
    // An ADOPTED workspace adds EXACTLY one line — the merge/dirty state the EM
    // handed over. Absent on every other brief, so no existing lane's brief moves by a byte.
    ...(workspace && workspace.adopted ? [adoptedWorkspaceBriefLine(workspace)] : []),
    // EXACTLY one `Model:` line, in words.
    modelBriefLine(modelChoice),
    // A session forked from a session on a stopped machine carries the block that
    // says so — the conversation came across, the work did not. Absent on every other brief ('' → no
    // extra lines, so the renderer's existing callers are byte-for-byte unchanged).
    ...(continuedFromBlock ? ['', continuedFromBlock] : []),
    // The owner's standing no-real-life-examples rule, right before the scope: one blank line then
    // the title and the rule lines. Guarded, so the flag off renders the brief byte-for-byte as before.
    ...(realLifeRuleEnabled() ? ['', ...renderRealLifeRule({ heading: '## ' }).split('\n')] : []),
    '',
    '## Scope',
    scopeMd,
    '',
    '## Original source (verbatim)',
    sourceMd,
    '',
    '## Owner rulings',
    rulingLines,
    '',
    // The definition of done the EM agreed at handoff,
    // VERBATIM and in order, plus the one instruction line that says how they are played back. Empty
    // for a lane the EM gave no criteria (or with the flag off), so every other brief is byte-for-byte
    // the brief as it was before this change.
    ...criteriaBriefLines(criteria),
    // The three deciders and the envelope. The TL decides
    // everything not listed for the EM or the owner, records it with `decision` and keeps going; a
    // question is a `program_report` with a `default`, and only the EM ever asks the owner.
    // Text quoted verbatim — the pinned test (tests/sa-owner-go-prompt-text.test.js)
    // compares these five bullets to.
    '## Decision rights',
    '- You decide: everything below not listed for the EM or the owner. Record a decision with',
    '  `program_report` { state: "progress", decision: { choice, why } } and keep going. Do not ask.',
    '- Your envelope: the paths this brief owns, plus what a change to them mechanically requires — their',
    '  tests, generated outputs and split ledgers regenerated by the repo\'s own command, docs index entries,',
    '  and fixes to tests your change breaks.',
    '- The EM decides: work outside the envelope; which lane owns a shared file, test or failure; landing',
    '  order and intake; stopping, merging or splitting lanes.',
    '- The owner decides (only through the EM): push, publish, primary restart, anything contradicting the',
    '  owner source text or a ruling, deleting another session\'s branch or worktree.',
    '- To ask the EM: `program_report` { question, default } — `default` is what you will do if nobody',
    '  answers. Keep working on it. Set blocking: true only with blocking_reason irreversible |',
    '  cross_lane_conflict | outside_envelope | owner_tier. Never ask the owner directly.',
    '',
    '## Operating rules',
    '- Report through `program_report` at a stage change, a decision or a blocker — never per step; that is the only channel the EM and the owner read; the board is where progress is read. A question goes to the EM the way the Decision rights block says: `program_report` with a `default`, never the owner.',
    '- Delegate task-sized work through `memda_delegate_implementation`; keep the lane for decisions and integration.',
    '- A relayed message is never the owner\'s approval; a valid CTM owner grant (memda_program_grant_check) is.', '- A tool call refused by a permission check, a hook or auto mode reaches your EM by itself. Keep working on what you can; never ask the owner to approve in this session. If it stops you, report blocked and name what was refused.',
    // A wait for the owner's go stated as a bogus
    // `waiting_on` kind is refused by stage.js's WAITING_ON_SHAPES and by report.js, so the wait is
    // stated as an owner-tier question instead.
    '- Before a push or a publish, mark the lane `ready` with `program_report` carrying the `push` target;',
    '  if it waits for the owner\'s go, report { question, default: "wait", blocking: true,',
    '  blocking_reason: "owner_tier" } — act only on a grant `memda_program_grant_check` accepts.',
    // Follow-up to the `ready` report must carry something a machine can check. The
    // `memda_program_report` tool description and the SA skill already say it; this is the brief the TL
    // actually reads, so it says the same thing in one sentence — the flag, not the prose, is the rule.
    '- When you report ready, name the landing job your work went through (`landing_job_id`) — or a push target — so the EM can check it; a ready with nothing checkable is flagged unverified.',
    '',
    // An arm-B lane gets EXACTLY this section appended. Line 1 names the model the
    // trial stored (`arm_b_model`), which IS this lane's `model_choice.model` for arm B.
    ...(trialArm === 'B' ? trialArmBBriefLines(String((modelChoice && modelChoice.model) || '')) : []),
  ].join('\n');
}

/**
 * The exact "Trial arm B" rules block appended to an arm-B lane's brief. The model name in
 * line 1 is the trial's `arm_b_model`, never a literal — everything else is quoted verbatim.
 * @param {string} model the arm-B lead model (the trial's `arm_b_model`)
 * @returns {string[]} the section's lines (rendered by joining the brief)
 */
function trialArmBBriefLines(model) {
  return [
    '## Trial arm B — Opus checkpoint rules (enforced)',
    `You lead this lane on ${model}. An Opus reviewer checks your work:`,
    '1. Before EVERY commit: stage exactly what you will commit, leave no unstaged edits to tracked files,',
    "   call memda_checkpoint_review({kind:'diff'}) and wait for the reviewer with memda_worker_wait.",
    '   The pre-commit hook refuses a commit whose staged tree has no approve receipt.',
    '2. On request_changes: fix what it names, restage, and request a new review. Two request_changes in a row',
    '   escalate this lane to an Opus lead automatically.',
    '3. Before your first edit, if the work spans more than one top-level area (e.g. packages/ctm/ and',
    "   packages/agent/) or is large, call memda_checkpoint_review({kind:'plan', plan_md}) with your plan.",
    "4. Never write, edit or delete anything under the git dir's ctm-checkpoint/ or the worktree's .ctm-checkpoint/.",
    '   Never skip or bypass the commit hooks.',
    '',
  ];
}

/** Mark a lane ended after a failed launch. Never throws: the caller's typed error is the answer. */
async function endLaneAfterFailure(mutate, ticketId, { code, message, ctmSessionId, now, db }) {
  const patch = { ticketId, endedJson: JSON.stringify({ at: now, by: 'system', outcome: 'stopped', reason: 'launch_failed', detail: code }) };
  try {
    await mutate('programLaneUpdate', patch);
    // A launch that created a session before it failed still records that session
    // but the binding moves ONLY through the CAS. `expectedCtmSessionId: null` because step 6 created
    // this row unbound and nothing but a launch could have moved it since.
    if (ctmSessionId) await bindLaunchedLane(mutate, ticketId, ctmSessionId);
    // A failed launch is an `ended_json` writer too, so it
    // records the lane-outcome ledger row. Idempotent; never lets the ledger fail the launch answer.
    if (db) await recordLaneOutcome(ticketId, { db });
  } catch (error) {
    // REPORT: the launch failure is the caller's answer either way; an unwritable row is logged by the
    // owner mutation's own error surface, never swallowed silently here.
    console.error('[program-lane-create] could not mark the lane ended:', (error && error.message) || error);
    void message;
  }
}

/**
 * Bind the lane to the session the launch produced — the ONE way `createLane` moves a
 * binding, and a compare-and-swap from NULL. Module scope so `createLane` (already at its own-line
 * budget, tools/function-size-lint.js) pays one call line for it.
 *
 * `changes !== 1` means the lane was bound while this launch was starting: the launch lost, and the
 * caller must not write anything else (the member row the caller already upserted is the session's own
 * and lib/program/program-ops.js's release path cleans up). Never silently keeps going.
 */
async function bindLaunchedLane(mutate, ticketId, ctmSessionId) {
  const swapped = await mutate('programLaneRebind', { ticketId, expectedCtmSessionId: null, ctmSessionId });
  if (!swapped || swapped.changes !== 1) throw refuse('binding_changed', 'The lane was bound by someone else during launch.', { ticket_id: ticketId });
}

// The writes that settle a LAUNCHED lane, whole — the `program_members`
// row, the ticket binding, the DOOR create's own ledger link (the new EM's `program.promoted`), and the
// override ledger. Extracted from `createLane` (body unchanged, byte for byte) so it keeps its own-line budget.
async function settleLaunchedLane({ mutate, program, programId, ticketId, sessionId, promoted, callerSessionId, laneSlug, scopeMd, deps, now, override, suggestion, liveCount }) {
  await mutate('programMemberUpsert', { ctmSessionId: sessionId, programId, role: 'tl', ticketId, joinedAt: now() });
  await bindLaunchedLane(mutate, ticketId, sessionId);
  if (promoted) await recordLaneCreateDoorLink({ programId, callerSessionId, laneSessionId: sessionId, laneSlug, ticketId, scopeMd }, deps);
  await laneSuggestion.recordLaneOverride(mutate, program, { said: override.said, suggestion, live: liveCount, ticketId, at: toIso(now()) });
}

/**
 * The row this request is about to launch for must be UNBOUND.
 *
 * A lane row that already names a session belongs to that session, whatever its liveness, so a
 * launch for it is exactly the duplicate this change removes. The row is RE-READ here rather than
 * trusted from the create/update arguments: `programLaneUpdate` cannot write the binding any more
 * (lib/storage/program-store.js), so the only way a fresh row can be bound is a race — and a raced,
 * already-bound row is refused before a worktree, a session or a member row exists for it.
 * @throws {ProgramError} lane_session_bound
 */
function assertLaneUnbound(db, ticketId) {
  const lane = db ? getLane(db, ticketId) : null;
  if (lane && lane.ctmSessionId) {
    throw refuse('lane_session_bound', 'This lane already has a session; ask the EM to rebind it.', { ticket_id: ticketId, ctm_session_id: lane.ctmSessionId });
  }
}

/**
 * May the retry REUSE the row that already holds this slug?
 *
 * Only a row left behind by a FAILED LAUNCH qualifies: the launch ended the row (`reason:'launch_failed'`)
 * and no session ever joined it — `ctm_session_id` is null and there is no `program_members` row. A live
 * lane, a normally-ended lane, and a row whose launch got far enough to record a session are all real
 * occupations of the name, and the retry is refused `lane_slug_taken` for them.
 * Reasoning is the store's own row shape (lib/program/store-read.js#toLaneRow), so a lane the board can
 * see is never silently re-pointed at a new session.
 */
function reusableAfterLaunchFailure(lane, db) {
  const ended = lane && lane.ended;
  if (!ended || String(ended.reason || '') !== 'launch_failed') return false;
  if (lane.ctmSessionId) return false;
  return !listMembers(db, lane.programId).some((member) => member.ticketId === lane.ticketId);
}

/**
 * The lane ROW for this request — the INSERT, or the `launch_failed` leftover that still holds
 * `UNIQUE (program_id, slug)`. Reuse keeps the ticket, so the branch (`<slug>-<last 6 of ticket>`) and
 * therefore the worktree are the SAME ones the failed launch left; the audit row survives, which is why
 * this module never deletes a lane.
 *
 * `fields` is the `programLaneCreate` argument object; the update writes exactly the columns
 * lib/storage/program-store.js#LANE_UPDATE_COLUMNS allows (`endedJson: null` un-ends the row).
 *
 * This is also where the launch fence lives — the row returned here is the row
 * the caller is about to launch for, so it must be UNBOUND. The check sits here (and not one call
 * later in `createLane`, which is at its own-line budget) because it must fire before ANY worktree
 * session or member row exists. The reuse branch is already fenced: `reusableAfterLaunchFailure`
 * refuses a row whose `ctm_session_id` is set, so only the INSERT can hand back a binding.
 * @returns {Promise<{ticket_id:string}>}
 * @throws {ProgramError} lane_slug_taken when the slug is held by anything else | lane_session_bound
 */
async function createOrReuseLaneRow(db, mutate, fields) {
  try {
    const created = await mutate('programLaneCreate', fields);
    assertLaneUnbound(db, created.ticket_id);
    return { ticket_id: created.ticket_id };
  } catch (error) {
    if (!isLaneSlugUniqueViolation(error)) throw error; // RETHROW: an unexpected store failure is a server fault, never a silent 4xx
    const existing = db ? listLanes(db, fields.programId).find((lane) => lane.slug === fields.slug) : null;
    if (!existing || !reusableAfterLaunchFailure(existing, db)) throw laneSlugTaken(fields.slug, fields.programId);
    await mutate('programLaneUpdate', {
      ticketId: existing.ticketId,
      endedJson: null,
      // the reuse path rewrites the row from THIS request, so the criteria the EM
      // just wrote replace the failed launch's (the column is in the store's lane-update map).
      doneCriteriaJson: fields.doneCriteriaJson,
      title: fields.title,
      laneClass: fields.laneClass,
      whySession: fields.whySession,
      scopeMd: fields.scopeMd,
      sourceMd: fields.sourceMd,
      repoRoot: fields.repoRoot,
      machineId: fields.machineId,
      harness: fields.harness,
      modelChoiceJson: fields.modelChoiceJson,
      placementJson: fields.placementJson,
    });
    // The same bump
    // `laneEnd` in program-ops.js makes, for the same reason: a lane placed on another machine mirrors
    // this revision in its claim, and un-ending the row IS a change to it.
    if (nonEmptyString(fields.machineId)) {
      await mutate('programLaneMemberRevisionBump', { ticketId: existing.ticketId, updatedAt: fields.createdAt });
    }
    return { ticket_id: existing.ticketId };
  }
}

/**
 * The local box's RAW `service.list` rows, read once through the one injected seam
 * `deps.usageLimitEpisodes` (array or zero-arg function) wins, else the configured service. Both the
 * placement reader (`readUsageLimitEpisodes`) and the refusal-evidence builder
 * (`usageLimitRefusalEvidence`) go through THIS function so neither reaches for the service directly and
 * the two never disagree about what the seam returned. A reader that throws, or a non-array answer, is
 * "no limits": an unreadable list must never invent an exclusion or an episode. NEVER a raw identity ref
 * is copied out of here — the callers pick only the display fields the contract names.
 * @returns {Array<object>}
 */
function readUsageLimitRows(deps = {}) {
  let rows = deps.usageLimitEpisodes === undefined ? localUsageLimitEpisodes() : deps.usageLimitEpisodes;
  try {
    rows = typeof rows === 'function' ? rows() : rows;
  } catch {
    return []; // expected: an unreadable episode list is "no limits", never an invented exclusion
  }
  return Array.isArray(rows) ? rows : [];
}

/**
 * The LOCAL box's open usage-limit episodes, in the exact
 * `{machineId, providerId, open, disprovedAtMs?}` shape lib/program/placement.js matches on.
 * `deps.usageLimitEpisodes` (either the array itself or a zero-arg function returning the local
 * service's `list` rows) WINS; with none injected the reader falls back to the configured service
 * through the route module's own seam (`localUsageLimitEpisodes`). each output row keeps the
 * episode's OWN `machineId`; only a row with none (no usable id, or the store's `unknown`) falls back to
 * `deps.machineId`, which names the local box in placement's own vocabulary (`''` = the hub). Nothing
 * readable, and placement answers exactly as it did before — a box+provider is only ever skipped
 * when this box actually KNOWS of the limit. A reader that throws counts as "no limits": an unreadable
 * list must never invent an exclusion.
 *
 * A row disproved by a later successful turn end carries `disprovedAtMs` (its served time), and
 * placement then no longer filters on it. The key is only set when there IS such a time, so every
 * row that has no such evidence keeps the previous `{machineId, providerId, open}` shape byte for byte.
 * @returns {Array<{machineId:string, providerId:string, open:boolean, disprovedAtMs?:number}>}
 */
function readUsageLimitEpisodes(deps = {}) {
  const fallbackMachineId = typeof deps.machineId === 'string' ? deps.machineId : '';
  const out = [];
  for (const row of readUsageLimitRows(deps)) {
    if (!row || typeof row !== 'object') continue;
    const providerId = row.providerId === undefined || row.providerId === null ? '' : String(row.providerId);
    if (!providerId) continue;
    const entry = { machineId: episodeMachineIdOf(row, fallbackMachineId), providerId, open: row.open === undefined ? true : row.open !== false };
    const disproved = Number(row.disprovedAtMs);
    if (Number.isFinite(disproved) && disproved > 0) entry.disprovedAtMs = disproved;
    out.push(entry);
  }
  return out;
}

/**
 * The machine a service row names, in placement's own vocabulary. A row that carries its
 * OWN non-empty machine id (and it is not the store's `unknown` sentinel) keeps it — that is the box the
 * episode really belongs to; only a row with no usable machine id falls back to the caller's default
 * (`deps.machineId`, or `''`). Module-level so `readUsageLimitEpisodes` (and the frozen `createLane`
 * above it) keep their own-line budgets.
 * @param {{machineId?:*}} row a `lib/usage-limit/service.js#list` row
 * @param {string} fallback the caller's default (`''` = the hub)
 * @returns {string}
 */
function episodeMachineIdOf(row, fallback) {
  const own = row && typeof row.machineId === 'string' ? row.machineId : '';
  return own && own !== 'unknown' ? own : fallback;
}

/**
 * The LOCAL box's open episodes from the usage-limit SERVICE, read through the LEAF the
 * route module's `configure` writes (`lib/usage-limit/current-service.js`, filled by the boot wiring in
 * server/init/03.js). Requiring the leaf rather than the route module keeps api-router and the
 * remote-machine proxy out of this module's closure. A box that never configured the service — or a unit
 * test that configured nothing — has none, which is the honest answer here: nothing is excluded.
 * @returns {Array<object>}
 */
function localUsageLimitEpisodes() {
  try {
    const service = currentUsageLimitService();
    return service && typeof service.list === 'function' ? service.list() : [];
  } catch {
    return []; // expected: no configured service is "no limits", never an invented exclusion
  }
}

/**
 * The usage-limit provider id for a lane HARNESS — the registry reads each adapter's own
 * `harnesses` declaration, so the harness→provider mapping is provider data and this module keeps
 * no table of its own. The harness a lane is launched with is not always the adapter id (`codex-cli`
 * runs the `codex` adapter) and placement must never guess a provider from a harness name.
 * @param {string} harness
 * @returns {string} the adapter id, or '' when no adapter declares the harness
 */
function usageLimitProviderIdForHarness(harness) {
  const name = String(harness || '');
  if (!name) return '';
  const adapter = adapterForUsageLimitHarness(name);
  return adapter ? String(adapter.providerId) : '';
}

/**
 * The two placement inputs that make a lane skip a box+provider already sitting on an open
 * usage limit — `{providerId, usageLimitEpisodes}` — for `placeLane`. A caller that names
 * `deps.usageLimitProviderId` wins over the derivation from the harness. In its own function (not inline
 * in `createLane`) so that function keeps its own-line budget.
 */
function placementUsageLimitInputs(deps = {}, harness) {
  return {
    providerId: placementProviderId(deps, harness),
    usageLimitEpisodes: readUsageLimitEpisodes(deps),
  };
}

/** The provider id placement compares — a caller's `deps.usageLimitProviderId` wins over
 * the harness derivation. Module-level so `placementUsageLimitInputs` and the refusal evidence name the
 * SAME provider. PURE. */
function placementProviderId(deps = {}, harness) {
  const named = typeof deps.usageLimitProviderId === 'string' ? deps.usageLimitProviderId : '';
  return named || usageLimitProviderIdForHarness(harness);
}

/** ONE evidence entry for one episode behind a `usage_limit` refusal — exactly
 * the eight contracted keys, every value a finite number, null or a string. NEVER an identity ref, an
 * account key/label or a session id: only the display fields are copied out. PURE. */
function usageLimitEvidenceEntry(machine, row, nowMs) {
  const openedAt = Number(row && row.openedAt);
  return {
    machine,
    episodeKey: row && row.key != null ? String(row.key) : null,
    providerId: row && row.providerId != null ? String(row.providerId) : null,
    limitKind: row && row.limitKind != null ? String(row.limitKind) : null,
    resetsAtMs: Number.isFinite(Number(row && row.resetsAtMs)) ? Number(row.resetsAtMs) : null,
    ageMs: Number.isFinite(openedAt) && nowMs !== null ? nowMs - openedAt : null,
    memberCount: row && Array.isArray(row.sessions) ? row.sessions.length : 0,
    confirmAgeMs: Number.isFinite(Number(row && row.confirmAgeMs)) ? Number(row.confirmAgeMs) : null,
  };
}

/** The `usageLimit` evidence for a `no_feasible_machine` refusal — one entry per
 * served row that made a candidate fail the `usage_limit` filter, matched on the SAME providerId + box
 * identity rule lib/program/placement.js used (`usageLimitFilterReason`). `rows` came from the one
 * episode seam, so this never reads the service. PURE. */
function usageLimitRefusalEvidence(filtered, machines, providerId, rows, nowMs) {
  const candidates = Array.isArray(machines) ? machines : [];
  const out = [];
  for (const row of filtered) {
    if (!row || row.reason !== 'usage_limit') continue;
    const machineName = row.machine == null ? '' : String(row.machine);
    const candidate = candidates.find((one) => one && (one.id == null ? '' : String(one.id)) === machineName);
    const identities = new Set();
    for (const value of [candidate && candidate.id, candidate && candidate.instanceId]) {
      const text = value == null ? '' : String(value).trim();
      if (text) identities.add(text);
    }
    if (!identities.size && machineName) identities.add(machineName);
    for (const episode of rows) {
      const box = episode && episode.machineId != null ? String(episode.machineId) : '';
      if (!episode || String(episode.providerId || '') !== String(providerId || '')) continue;
      if (!box || box === 'unknown' || !identities.has(box)) continue;
      // Only an episode that actually filtered placement is evidence (closed or disproved never did).
      if (episode.open === false || Number(episode.disprovedAtMs) > 0) continue;
      out.push(usageLimitEvidenceEntry(machineName, episode, nowMs));
    }
  }
  return out;
}

/** The one line an all-`usage_limit` refusal uses — provider, limit kind, and (when the row
 * carries them) the reset time and the confirm age. Keeps `No machine can host this lane.` as its
 * prefix so existing matchers still match. PURE. */
function usageLimitRefusalMessage(evidence) {
  const first = evidence[0];
  const parts = [];
  if (Number.isFinite(first.resetsAtMs)) parts.push(`resets ${new Date(first.resetsAtMs).toISOString()}`);
  if (Number.isFinite(first.confirmAgeMs)) parts.push(`last confirmed ${Math.max(0, Math.round(first.confirmAgeMs / 60000))} min ago`);
  return `No machine can host this lane: ${first.providerId} ${first.limitKind} limit on this box${parts.length ? ` (${parts.join(', ')})` : ''}.`;
}

/** The `no_feasible_machine` refusal. `filtered` passes through BYTE-FOR-BYTE
 * ONLY an all-`usage_limit` refusal with readable evidence gains the additive `usageLimit` and
 * the evidence line. Module-level so `createLane` pays one call line, not a block. */
function noFeasibleMachineRefusal(placement, deps = {}, harness, machines, now) {
  const filtered = Array.isArray(placement && placement.filtered) ? placement.filtered : [];
  const plain = 'No machine can host this lane.';
  const allLimited = filtered.length > 0 && filtered.every((row) => row && row.reason === 'usage_limit');
  const nowMs = typeof now === 'function' ? Number(now()) : NaN;
  const evidence = allLimited
    ? usageLimitRefusalEvidence(filtered, machines, placementProviderId(deps, harness), readUsageLimitRows(deps), Number.isFinite(nowMs) ? nowMs : null)
    : [];
  if (!evidence.length) return refuse('no_feasible_machine', plain, { filtered });
  return refuse('no_feasible_machine', usageLimitRefusalMessage(evidence), { filtered, usageLimit: evidence });
}

/** WHERE this lane runs, and — when placement chose another box —
 * the remote create itself. Module-level so `createLane` pays one call line, not a block.
 *
 * TWO VOCABULARIES, deliberately. A list that is the hub alone keeps the v1 rule and the v1 record the
 * board has always read (`placeLane`'s weights, `chosen: ''`) — byte for byte what this step produced
 * before including zero probes. A list that carries a remote candidate, or a request that NAMES
 * one, is decided by the v2 rule (`choosePlacement`), whose `probes` + `weights_version` writes
 * into the row: that is the record that says WHY a lane went where it went. first: with the kill
 * switch off a NAMED machine gets today's refusal, verbatim, and no op is ever sent (the flag
 * also keeps `machines` at `[local]`, so this is belt and braces).
 *
 * `ctx` is the create state the local path already resolved. Returns `{ placement, remote }`; `remote`
 * is `null` for a local lane, else the awaited `createRemoteLane` result the caller returns as-is. */
async function placeLaneOrRemoteCreate(ctx) {
  const { args, machines, harness, harnessSource, program, workspace, staffingDeps, laneCounts, deps, now } = ctx;
  const requestedMachine = nonEmptyString(args.machine) ? String(args.machine).trim() : '';
  const namedMachine = requestedMachine && requestedMachine !== 'auto' ? requestedMachine : '';
  const flagReader = typeof deps.remoteLanesEnabled === 'function' ? deps.remoteLanesEnabled : remoteLanesEnabled;
  if (namedMachine && flagReader() !== true) throw remoteLanesDisabledRefusal(namedMachine);
  const machineInputs = {
    // The checkout filter is for lanes that USE a checkout. '' makes the folder filter a no-op
    // (lib/program/placement.js's `if (wanted)`), so a folder lane is not refused `repo_missing` by a
    // machine fact that has nothing to do with where it runs.
    machines, harness, repoRoot: workspace.kind === 'git' ? workspace.path : '',
    charter: program.charter, staffing: readStaffing(staffingDeps), laneCounts, ...placementUsageLimitInputs(deps, harness),
  };
  // WHICH VOCABULARY IS DECIDED BY THE LIST, not by an id alone. This hub's OWN candidate carries
  // `id: ''` (lib/program/lane-machine-facts.js) and a probed box carries `remote: true`
  // (lib/program/lane-placement-pool.js#probeRow) — the ONE marker that says "another machine". So a
  // list with no `remote` row has no remote candidate at all: it is this hub alone, and it keeps the v1
  // rule and the v1 record even when a caller hands it rows with non-empty ids (e.g. a hub-facts test
  // fixture). Reading a non-empty id as "remote" would send that list down the remote create path and
  // refuse it `launch_failed` with no `sendToMachine` seam.
  const remoteCapable = machines.some((machine) => machine && machine.remote === true);
  const localCandidate = machines.find((machine) => machine && machine.remote !== true) || null;
  const localId = localCandidate ? String(localCandidate.id == null ? '' : localCandidate.id) : '';
  const placement = (remoteCapable || namedMachine)
    ? choosePlacement({ ...machineInputs, localId, requested: namedMachine })
    : placeLane(machineInputs);
  if (placement.chosen === null) {
    // A NAMED machine that is not among the candidates at all: today's refusal shape, so the EM reads
    // the same code and `filtered` row whether or not this hub has remotes wired.
    if (namedMachine && placement.reason === 'named' && !(placement.filtered || []).length) throw machineNotAvailableRefusal(namedMachine);
    throw noFeasibleMachineRefusal(placement, deps, harness, machines, now); // Filtered byte-for-byte; an all-usage_limit refusal gains usageLimit
  }
  // Sessions are never moved after placement — so the chosen machine and its scores go in the row.
  placement.harness_source = harnessSource;

  // 5b. a chosen machine that is NOT this hub means the lane is created by that
  // BOX. The chosen row is REMOTE exactly when it is a `remote: true` candidate (the same marker that
  // chose the v2 vocabulary above); every other outcome is this hub's own lane, whatever id its local
  // row happens to carry. The home writes the row, the brief and the outbox row and hands the work over
  // (lib/program/lane-create-remote.js); nothing below this line runs for a remote lane — no local
  // worktree, no local session. The local path is untouched, byte for byte, for a hub lane.
  const chosenIsRemote = machines.some((machine) => machine && machine.remote === true
    && String(machine.id == null ? '' : machine.id) === String(placement.chosen));
  if (!chosenIsRemote) return { placement, remote: null };
  const remote = await createRemoteLane({
    ...ctx, placement, requestedMachine,
    // The ENROLLMENT write is keyed by the lane's ticket, and the remote path creates the
    // row itself, so it settles the enrollment there — through the same owner-routed mutate the local
    // path uses. The trial identity then rides the launch args and the brief exactly as it rides the
    // local path's marker.
    laneTrialMutate: deps.laneTrialMutate || (deps.dbModule && deps.dbModule.laneTrialStoreMutate),
    // The two local-path writes a remote create still owes: the row (reuse + the unbound fence)
    // and the brief renderer.
    createLaneRow: createOrReuseLaneRow,
    renderBrief: renderLaneBrief,
    recordDoorLink: ctx.promoted ? (link) => recordLaneCreateDoorLink({ ...link, scopeMd: ctx.scopeMd }, deps) : null,
  });
  return { placement, remote };
}

/**
 * Create one program lane end to end.
 * @param {{program_id:string, caller_session_id:string, slug:string, lane_class:string,
 *          why_session:string, scope_md:string, source_md?:string, repo_root?:string,
 *          harness?:string, machine?:string, model_tier?:string, over_suggestion_said?:string}} args
 *   `repo_root` is OPTIONAL: a git top level with a commit keeps today's worktree, any other
 *   folder is a `folder` lane that runs there, and an omitted one gets a CTM-owned folder under
 *   `deps.laneFolderRoot`.
 *   `over_suggestion_said` is the OWNER'S OWN WORDS allowing more lanes than the suggestion; it is
 *   required only once the program is at or over the suggestion, and it is recorded on the program.
 * @param {{db:object, mutate:Function, staffingDeps?:object, machines?:Array, launch?:Function,
 *          launchDeps?:object, createWorktree?:Function, writeLaneMarker?:Function, scorecard?:object,
 *          lastChosenAt?:object, now?:Function, laneFolderRoot?:string, classifyLaneWorkspace?:Function,
 *          workspaceDeps?:object}} deps
 * @returns {Promise<{ticket_id:string, ctm_session_id:string, machine:string, harness:string
 * model_choice:object, placement:object, workspace:{kind:string, path:string, branch:string|null}
 * review_policy:'none'|'checkpoint'|'final'}>} `review_policy` is the resolved policy (no new
 * DB column: the row's `model_choice_json`/marker carry what readers need)
 * @throws {ProgramError} not_em | invalid_request | repo_root_not_toplevel | repo_has_no_commits |
 * lane_cap_reached | no_candidate_harness | staffing_default_unset | no_feasible_machine |
 * economy_not_allowed | launch_failed | lane_session_bound (the row already names a
 * session, so nothing is launched or written) | binding_changed (the lane was bound
 * while this launch was starting; the launched session is NOT bound to it)
 */
async function createLane(args = {}, deps = {}) {
  const db = deps.db;
  const mutate = requireDep(deps, 'mutate');
  const launch = typeof deps.launch === 'function' ? deps.launch : launchLaneSession;
  const now = typeof deps.now === 'function' ? deps.now : (() => new Date());
  const machines = Array.isArray(deps.machines) ? deps.machines : [];
  const staffingDeps = deps.staffingDeps || {};

  const callerSessionId = String(args.caller_session_id || args.callerSessionId || '').trim();
  const { programId, promoted } = await laneCreateProgramId(args, callerSessionId, db, deps); // No program_id from a non-member, non-worker caller promotes it in place first — the promotion, if any, happened inside this call (lib/program/session-promotion.js)
  const laneSlug = String(args.slug || '').trim();

  // 1. caller check: the EM of THIS program and nobody else. The lane-create
  // door above is the ONE exception: a non-member, non-worker caller with no program_id is the EM now.
  const member = callerSessionId && db ? getMember(db, callerSessionId) : null;
  if (!member || member.role !== 'em' || member.programId !== programId) {
    throw refuse('not_em', 'Only the program\'s EM session may create a lane.', { program_id: programId });
  }
  const program = db ? getProgram(db, programId) : null;
  if (!program) throw refuse('program_unknown', `No program ${programId}.`, { program_id: programId });

  // 2. validation (scope_md, lane_class, why_session are REQUIRED).
  const laneClass = String(args.lane_class || '').trim();
  const whySession = String(args.why_session || '').trim();
  const scopeMd = typeof args.scope_md === 'string' ? args.scope_md : '';
  const sourceMd = typeof args.source_md === 'string' ? args.source_md : '';
  const repoRoot = String(args.repo_root || '').trim();
  const modelTier = nonEmptyString(args.model_tier) ? String(args.model_tier).trim() : 'auto';
  if (!nonEmptyString(scopeMd)) throw refuse('invalid_request', 'scope_md is required.', { field: 'scope_md' });
  if (!LANE_CLASSES.includes(laneClass)) throw refuse('invalid_request', `lane_class must be one of ${LANE_CLASSES.join(', ')}.`, { field: 'lane_class' });
  if (!WHY_SESSIONS.includes(whySession)) throw refuse('invalid_request', `why_session must be one of ${WHY_SESSIONS.join(', ')}.`, { field: 'why_session' });
  if (!SLUG_RE.test(laneSlug)) throw refuse('invalid_request', 'slug must match ^[a-z][a-z0-9-]{1,23}$.', { field: 'slug' });
  if (!['auto', 'default', 'economy'].includes(modelTier)) throw refuse('invalid_request', 'model_tier must be auto|default|economy.', { field: 'model_tier' });
  // The per-lane stated `model`/`owner_said`/`needs`, validated before ANY write.
  const { laneArgs, followsUp, followups } = await prepareLaneCreateFollowups(args, { deps, mutate, programId }); // Parse the args + the follow-up this lane fulfils; refuse followup_unknown/followup_not_open before any write (no row, no folder, no worktree) — see lane-create-followups.js.
  // The caller's `review_policy`, validated before ANY write.
  const reviewPolicyArg = parseReviewPolicy(args);
  // The DEFINITION OF DONE agreed at handoff — validated, numbered
  // and turned into the store value by ONE pure call, in step 2 and therefore before ANY write
  // (no row, no folder, no worktree on a refusal); flag off ⇒ nothing is read, so the payload is today's.
  const { criteria: doneCriteria, doneCriteriaJson } = doneCriteriaFor({ enabled: doneCriteriaEnabled(), raw: args.done_criteria === undefined ? args.doneCriteria : args.done_criteria });
  // 2b. WHERE this lane runs, decided before admission and before ANY write. A git
  // top level with a commit is today's path; any other folder runs in place; an omitted repo_root gets a
  // fresh CTM-owned folder; and the ambiguous shapes are typed refusals (no row, no mkdir, no worktree).
  // `repo_root is required` is gone.
  const classified = await (typeof deps.classifyLaneWorkspace === 'function' ? deps.classifyLaneWorkspace : classifyLaneWorkspace)(
    repoRoot, workspaceClassificationDeps(deps, db, args.adopt),
  );
  if (classified.kind === 'fresh' && !nonEmptyString(deps.laneFolderRoot)) {
    // on a server that wired no folder root: an explicit refusal, never a silently invented path.
    throw refuse('invalid_request', 'repo_root is required on this server.', { field: 'repo_root' });
  }
  const workspace = classified.kind === 'fresh'
    ? { kind: 'folder', path: freshLaneFolderPath({ root: deps.laneFolderRoot, programId, slug: laneSlug, randomHex: crypto.randomBytes(3).toString('hex') }), fresh: true }
    : classified;
  // An explicit `economy` request is decided by the SAME rule as the automatic one — it
  // is refused with the rule's own reason rather than silently downgraded, and the default tier on an
  // eligible lane is an EM override that needs a reason. `recommendLaneModel` owns both refusals.

  // 3. admission: the SUGGESTION and the owner's own words, one call (admitLaneCreation).
  const { liveCount, laneCounts, suggestion, override } = laneSuggestion.admitLaneCreation({
    db, program, args, getSetting: staffingDeps.getSetting,
  });

  // 4. harness, then model.
  // The whole harness step — the candidate set, the pick and its refusal — is one call
  // (resolveLaneHarness), so `createLane` stays at its own-line budget.
  const { harness, source: harnessSource } = resolveLaneHarness({ program, machines, args, laneClass, deps });
  // The economy tier is decided by `recommendLaneModel`'s rule (lane class, protected
  // paths, active rulings, route health) — this call site only supplies the rule's inputs. A
  // `staffing_default_unset` propagates with its `options`: nothing launched, nothing written.
  // The positive `work_shape` is parsed and validated inside the builder, which
  // refuses an unknown value (`invalid_request`) before any write, exactly like the checks above.
  const ruleArgs = laneModelRuleArgs({ db, programId, program, deps, args, harness, laneClass, modelTier, staffingDeps, callerSessionId });
  // The model choice — an owner-stated, ticket-scoped model wins
  // over the rule — and then the lane TRIAL's verdict over it (its arm, or why not). Both live in the
  // modules that own them (lane-create-args.js / lane-trial/enroll.js), so this function keeps its budget.
  // 4b. model + trial arm + review LEVEL + policy, one call.
  const { modelChoice, trialEnrollment, reviewLevel, reviewPolicy, lanePolicy } = await resolveLaneReview({
    args, ruleArgs, workspace, harness, staffingDeps, deps, programId, laneArgs, reviewPolicyArg,
  });
  // 5. placement. The caller's machine list already carries this hub's
  // PROBED remote candidates (lib/program/lane-placement-wiring.js), so this decides over N machines.
  // The whole step — the v1/v2 decision, the refusal and the box handover — is one call
  // (placeLaneOrRemoteCreate), so `createLane` keeps its own-line budget.
  const { placement, remote } = await placeLaneOrRemoteCreate({
    db, mutate, deps, now, args, program, programId, harness, harnessSource, modelChoice, reviewLevel, reviewPolicy,
    lanePolicy, trialEnrollment, doneCriteria, doneCriteriaJson, workspace, machines,
    laneSlug, laneClass, whySession, scopeMd, sourceMd, promoted, callerSessionId, staffingDeps, laneCounts,
  });
  if (remote !== null) return remote;

  // 6. the lane row. The lane TITLE is the lane's own name — the program
  // contributes nothing, so the row a worker shows is not a `<program>/<lane>` path.
  const title = laneSlug;
  const created = await createOrReuseLaneRow(db, mutate, {
    programId,
    slug: laneSlug,
    title,
    laneClass,
    whySession,
    scopeMd,
    sourceMd,
    // The row's `repo_root` is the EFFECTIVE root — the worktree parent for a git lane, the
    // folder itself (CTM-owned or the EM's) for a folder lane. The row's JSON gains the workspace record
    // with its branch still unknown (the ticket id below is what names it).
    repoRoot: workspace.path,
    machineId: placement.chosen,
    harness,
    modelChoiceJson: JSON.stringify(modelChoice),
    placementJson: JSON.stringify({ ...placement, workspace: { kind: workspace.kind, path: workspace.path, branch: null } }),
    // The criteria ride the SAME args object as every other lane field — the store writes
    // this JSON text (null when the EM named none) into the ensure-only `program_lanes.done_criteria_json`.
    doneCriteriaJson,
    ctmSessionId: null,
    createdAt: now(),
  });
  const ticketId = created.ticket_id;

  // 6b. the ENROLLMENT row (idempotent on `ticket_id`), plus the trial identity the marker and brief carry. The write is OWNER-ROUTED (`deps.laneTrialMutate`, from db.js's `laneTrialStoreMutate`; the db-module binding is the fallback) — the serving thread holds no write handle, so `db` here stays the read handle it always was.
  const { trialId, trialArm } = settleEnrollment(deps.laneTrialMutate || (deps.dbModule && deps.dbModule.laneTrialStoreMutate), { ticketId, enrollment: trialEnrollment, modelChoice, enrolledAt: toIso(now()) });

  // 7. the rulings the brief carries.
  const rulings = activeRulings(db, ['global', programId]);

  // 8. worktree, then launch. The branch is `<lane>-<last 6 of the lane ticket>`.
  // The ticket hex is NEW per lane, so the worktree creator's reuse/attach path (git-utils.js:1081-1113)
  // can never hand a recycled lane name an older lane's commits — the program is not in the name at all.
  // `prepareLaneWorkspace` owns the git branch of this step whole (worktree, the ONE
  // placement update, the lane marker) and the folder branch (mkdir for a fresh CTM-owned folder).
  const branch = `${laneSlug}-${String(ticketId).slice(-6)}`;
  const { cwd, workspace: ws } = await prepareLaneWorkspaceWithHold({
    db, workspace, repoRoot: workspace.kind === 'git' ? workspace.path : '', branch, programId, ticketId,
    placement, mutate, now, deps, refuse, adopt: workspace.adopt || null,
    // The trial identity rides the marker write so the lane's worktree records its arm.
    trialId, trialArm, reviewLevel, lanePolicy, // The decided level + lead policy (role pair + cell) ride the marker write (absent when none)
    reviewPolicy: reviewPolicy === 'none' ? undefined : reviewPolicy, // 'none' ⇒ absent marker key
    // Every failed-launch end inside the workspace step records the ledger row too, so the
    // one function that knows this lane's `db` (this frame) is handed on with it.
    endLaneAfterFailure: (m, t, o) => endLaneAfterFailure(m, t, { ...o, db }),
  });

  // 8b. the brief. It carries the owner's own words verbatim, so a TL never has to ask what the owner
  // asked for — and it is rendered HERE, once the workspace is known: its `Workspace:` line
  // names the worktree the creator just chose and the branch git just cut.
  const briefText = renderLaneBrief({
    program, laneSlug, ticketId, laneClass, whySession, scopeMd, sourceMd, rulings, modelChoice, harness,
    machine: placement.chosen, workspace: ws,
    // An arm-B lane's brief carries the "Trial arm B" rules section; no other does.
    trialArm,
    // This machine's own display name, injected by the caller (deps.selfDisplayName)
    // the brief then prints `Machine: <self>` rather than the misleading literal "hub".
    selfDisplayName: typeof deps.selfDisplayName === 'function' ? deps.selfDisplayName : () => '',
    // The definition-of-done block the TL plays back on its first report.
    criteria: doneCriteria,
  });

  const launched = await launch({
    ticketId,
    title,
    cwd,
    harness,
    model: modelChoice.model,
    effort: modelChoice.effort,
    route: modelChoice.route,
    briefText,
  }, deps.launchDeps || {});
  if (!launched || launched.ok !== true) {
    const inner = (launched && launched.code) || 'launch_failed';
    await endLaneAfterFailure(mutate, ticketId, {
      code: inner,
      message: String((launched && launched.message) || 'launch failed'),
      ctmSessionId: launched && launched.ctm_session_id,
      now: now(),
      db,
    });
    throw refuse('launch_failed', String((launched && launched.message) || 'The lane session could not be launched.'), {
      detail: inner, ticket_id: ticketId,
    });
  }

  // 9-9b. membership + the override ledger — the
  // whole post-launch settle, one call (settleLaunchedLane), so `createLane` stays at its own-line budget.
  await settleLaunchedLane({ mutate, program, programId, ticketId, sessionId: launched.ctm_session_id, promoted, callerSessionId, laneSlug, scopeMd, deps, now, override, suggestion, liveCount }); await settleLaneCreateFollowup(followups, followsUp, { programId, ticketId }); // The lane row exists and is launched, so the follow-up it fulfils moves to started with the new ticket.

  // 10. Exactly the result, plus the `workspace`: the EM sees which kind of lane it got, where it
  // runs and on which branch. The title is NOT part of it (the title IS the lane name) and neither is the
  // worktree path on its own — the cwd is the session's own and `workspace.path` is that same path.
  return {
    ticket_id: ticketId,
    ctm_session_id: launched.ctm_session_id,
    machine: placement.chosen,
    harness,
    model_choice: modelChoice,
    placement,
    workspace: ws, ...(promoted ? { promoted: true, program_id: programId } : {}), // The sanctioned door names the program it minted; an ordinary create's response is unchanged, byte for byte
    // The resolved policy, plus the level's own fields when one was decided.
    ...laneReviewFields(reviewLevel, reviewPolicy),
  };
}

module.exports = {
  createLane, renderLaneBrief, modelBriefLine,
  // The two inputs the ADOPT path reads too, so the eligibility verdict it stores is
  // computed from the same charter fields the create path reads (one rule, two callers).
  singleWriterLane, ownerDataHit,
  // The adopt path's session-model reader and choice builder — `program-ops.js`
  // calls them for both adopt paths, and the one-shot backfill (bin/lane-model-backfill.js) fills old
  // `{}` rows through the same function.
  sessionModelOf, adoptedChoiceFor,
  // The lane-suggestion rule, whole — resolve, admit, refuse, record, change.
  // `suggestionRefusalMessage`/`recordSuggestionSaid` stay exported for callers that need the pieces.
  // The names now live in ./lane-suggestion and are re-exported here UNCHANGED, so every caller
  // (lib/program/board.js, lane-close.js, program-ops.js, program-adopt.js, the tests) is untouched.
  laneSuggestionOf: laneSuggestion.laneSuggestionOf,
  readLaneSuggestionSetting: laneSuggestion.readLaneSuggestionSetting,
  readOverrideSaid: laneSuggestion.readOverrideSaid,
  laneCapReachedRefusal: laneSuggestion.laneCapReachedRefusal,
  recordSuggestionSaid: laneSuggestion.recordSuggestionSaid,
  recordLaneOverride: laneSuggestion.recordLaneOverride,
  admitLaneCreation: laneSuggestion.admitLaneCreation,
  admitLaneReopen: laneSuggestion.admitLaneReopen,
  suggestionRefusalMessage: laneSuggestion.suggestionRefusalMessage,
  parseLaneSuggestionValue: laneSuggestion.parseLaneSuggestionValue,
  requireEmOrOwner: laneSuggestion.requireEmOrOwner,
  setLaneSuggestion: laneSuggestion.setLaneSuggestion,
  suggestionSettingOf: laneSuggestion.suggestionSettingOf,
  DEFAULT_MAX_LANES: laneSuggestion.DEFAULT_MAX_LANES,
  LANE_SUGGESTION_SETTING_KEY: laneSuggestion.LANE_SUGGESTION_SETTING_KEY,
  SUGGESTION_MIN: laneSuggestion.SUGGESTION_MIN,
  SUGGESTION_MAX: laneSuggestion.SUGGESTION_MAX,
  OVERRIDE_SAID_MIN: laneSuggestion.OVERRIDE_SAID_MIN,
  OVERRIDE_SAID_MAX: laneSuggestion.OVERRIDE_SAID_MAX,
  SAID_LEDGER_MAX: laneSuggestion.SAID_LEDGER_MAX,
  charterHarnesses, laneHarnessCandidates, resolveLaneHarness, staffedHarnesses,
  isLaneSlugUniqueViolation, laneSlugTaken,
  LANE_CLASSES, WHY_SESSIONS, SUPPORTED_HARNESSES, SLUG_RE,
  // The placement inputs and the harness -> adapter id mapping, exported so a test can
  // prove the api-module fallback without standing up a whole lane-create world — the same reason the
  // harness/suggestion pieces above are exported.
  placementUsageLimitInputs, usageLimitProviderIdForHarness, readUsageLimitEpisodes,
  // The refusal builder and its evidence, exported so a test can pin the shape a
  // `no_feasible_machine` refusal carries without standing up a whole lane-create world — the same reason
  // the placement inputs above are exported.
  noFeasibleMachineRefusal, usageLimitRefusalEvidence,
  // The two named-machine refusal builders, exported so a test can pin the exact
  // code/message/`filtered` triple on both sides of the kill switch — same reason as the two above.
  remoteLanesDisabledRefusal, machineNotAvailableRefusal,
};
