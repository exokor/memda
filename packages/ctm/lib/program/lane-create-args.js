'use strict';

// Where a PER-LANE, OWNER-STATED model request is parsed and turned into
// the lane's `model_choice`.
//
// WHY THIS MODULE EXISTS. A one-lane model request used to be honoured
// through the only door that named a model — `setStaffing`,
// the single writer of the GLOBAL `staffing_defaults` row — so every new lane on the box briefly ran
// the one lane's model. This module closes that door: `memda_program_lane_create` accepts `model` (with the
// owner's own words, `owner_said`) and `needs`, and the request becomes a TICKET-SCOPED stated choice
// recorded on THIS lane (`source:'stated'`) — it never touches `staffing_defaults` ("Neither ever
// writes staffing_defaults").
//
// The parsing/validation lives here, not in lib/api/programs/parts/02-handle-post.js: that file sits at
// its 1 500-line cap (lint/file-size.config.json) and may not grow, so the handler only passes the three
// fields through (the same net-zero line every other field rides).
//
// WHAT IS *NOT* HERE (deliberately):
//   * the FIDELITY check (`owner_said_not_found`) compares the owner's words with the retained
//     owner prompts on the memory home — that store lives elsewhere, so this module exports the refusal code and
//     leaves the check to the writer that holds the prompts;
//   * the rule STORE (`routing/<role>/stated/<sha12(text)>`) lives elsewhere; this module records the stated
//     choice on the lane, which is this module's deliverable;
//   * `NEEDS` is the closed set. It is defined HERE because the `lane-outcome.js`
//     (a parallel module) is not on this branch; when the branches meet, ONE of the two
//     modules must own the constant and the other must re-export it.

const { ProgramError, resolveModelOption } = require('./staffing');
// The closed set of review policies a
// create may name, and the default the rule resolves. One definition, shared with the marker
// writer (lib/program/lane-marker.js).
const { REVIEW_POLICIES } = require('../lane-review/constants');

// The CLOSED set of needs an EM may declare at lane create. A need outside this set is
// `needs_invalid` — never silently dropped, never invented ("Needs come from the closed set").
const NEEDS = Object.freeze(['web_research', 'long_context', 'multi_repo']);

// The refusal codes of the lane-create/end doors. `owner_said_not_found` and `drop_cause_required`
// are named here so the whole vocabulary has ONE home, even where the check itself lives in another
// module (the fidelity check lives elsewhere; `drop_cause_required` is in program-ops.js).
const REFUSAL_CODES = Object.freeze({
  OWNER_SAID_REQUIRED: 'owner_said_required',
  OWNER_SAID_NOT_FOUND: 'owner_said_not_found',
  NEEDS_INVALID: 'needs_invalid',
  DROP_CAUSE_REQUIRED: 'drop_cause_required',
});

// The choice a stated, ticket-scoped request records. `source:'stated'` is the token the selection
// order (step 2) and the ledger's `choice_source` read; `reason` says why in words.
const STATED_SOURCE = 'stated';
const STATED_REASON = 'owner_stated';

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * `needs` must be an array drawn from the CLOSED `NEEDS` set. An absent value is `[]` (the
 * EM declared nothing, which is the ordinary case); anything else is validated, deduped, and refused
 * `needs_invalid` with the offending list — the same "unknown value is refused, never ignored" rule
 * `work_shape` follows (lane-create.js#laneWorkShape).
 * @param {unknown} raw
 * @returns {string[]} the declared needs, in the caller's order, deduped
 */
function parseNeeds(raw) {
  if (raw === undefined || raw === null) return [];
  const invalid = () => new ProgramError(
    REFUSAL_CODES.NEEDS_INVALID,
    `needs must be an array drawn from ${NEEDS.join(', ')}.`,
    { field: 'needs', needs: NEEDS.slice() },
  );
  if (!Array.isArray(raw)) throw invalid();
  const out = [];
  for (const item of raw) {
    const need = text(item);
    if (!need || !NEEDS.includes(need)) throw invalid();
    if (!out.includes(need)) out.push(need);
  }
  return out;
}

/**
 * Parse ONE lane create's `model` / `owner_said` / `needs`. Pure; throws the typed refusal
 * (a `ProgramError`) BEFORE any write, so a bad request leaves no row, no folder, no worktree.
 *
 *   * `model` REQUIRES `owner_said`: a per-lane model is the owner's own request for THIS lane, and the
 *     request is only as good as the words behind it (→ 400 `owner_said_required`). The reverse is a
 *     no-op, not an error: words with no model name nothing to run.
 *   * `needs` ⊆ NEEDS (→ 400 `needs_invalid`).
 *
 * @param {object} args the lane-create args (snake_case from the HTTP door, camelCase from a caller)
 * @returns {{model:string, ownerSaid:string, needs:string[]}}
 */
function parseLaneCreateArgs(args = {}) {
  const model = text(args.model !== undefined ? args.model : args.model_id);
  const ownerSaid = text(args.owner_said !== undefined ? args.owner_said : args.ownerSaid);
  if (model && !ownerSaid) {
    throw new ProgramError(
      REFUSAL_CODES.OWNER_SAID_REQUIRED,
      "A per-lane model needs the owner's own words for THIS lane: pass owner_said verbatim, or ask the owner before naming a model.",
      { field: 'owner_said' },
    );
  }
  return { model, ownerSaid, needs: parseNeeds(args.needs) };
}

/**
 * The `follows_up` follow-up id a create may name. Pure — absent/blank is ''; the
 * existence/open check needs the program store and lives in lib/program/followups.js
 * (#validateLaneCreateFollowsUp), called by lane-create.js BEFORE any write.
 * @param {object} args the lane-create args (snake_case from the HTTP door, camelCase from a caller)
 * @returns {string} the trimmed `fu_…` id, or ''
 */
function parseFollowsUp(args = {}) {
  return text(args.follows_up === undefined ? args.followsUp : args.follows_up);
}

/**
 * The `model_choice` a per-lane stated request records. It is a `default`-tier choice — the
 * named model is the lane's model, and the tier token stays `default` so every existing reader
 * (modelBriefLine, the board's `model_tier_label`) renders it without a new token — with
 * `source:'stated'` and the owner's verbatim words beside it.
 *
 * "Registry model id or phrase": the owner's words are RESOLVED through the
 * catalog first (lib/program/staffing.js#resolveModelOption — the SAME resolver `setStaffing` writes
 * from), so `model`/`route` here are the catalog's canonical pair the launch layer can run, never the
 * phrase itself ("opus 5.5" is stored as the wire id it names). `effort` stays null: the stated choice
 * names the model only, and the launch layer is the authority on the rest.
 * @param {{model:string, route?:string|null, ownerSaid?:string}} args
 * @returns {{tier:'default', model:string, route:string|null, effort:null, reason:string,
 *   source:'stated', owner_said?:string}}
 */
function statedModelChoice({ model, route = null, ownerSaid = '' } = {}) {
  const named = text(model);
  const routed = text(route);
  const choice = {
    tier: 'default',
    model: named,
    route: routed || null,
    effort: null,
    reason: STATED_REASON,
    source: STATED_SOURCE,
  };
  const said = text(ownerSaid);
  // The owner's words ride the choice verbatim ("the owner's verbatim words plus structured
  // slots") — omitted when there are none, so a choice built without words stays byte-identical.
  if (said) choice.owner_said = said;
  return choice;
}

/**
 * The ONE model choice a create records — owner-stated wins, else
 * the rule's recommendation — plus the `needs_declared` slot. Extracted from `createLane` (which is at
 * its own-line budget, tools/function-size-lint.js) so the choice, its resolution and its refusal live in
 * one place:
 *
 *   * `laneArgs.model` present ⇒ the OWNER'S choice: resolved through the catalog
 *     (`resolveModelOption`) so the row carries the canonical `model`+`route`; an unknown model is the
 *     resolver's own `invalid_model` refusal, thrown before the caller writes anything.
 *   * otherwise ⇒ `recommend(ruleArgs, staffingDeps)`, the model-fit rule (`recommendLaneModel`).
 *
 * `recommend` is injected (never required here) so this module stays free of the lane-model dependency.
 * @param {{laneArgs:{model:string, ownerSaid:string, needs:string[]}, ruleArgs:object, harness:string,
 *   staffingDeps:object, recommend:Function}} args
 * @returns {Promise<object>} the lane's `model_choice` (with `needs_declared` when needs were declared)
 */
async function chooseLaneModel({ laneArgs, ruleArgs, harness, staffingDeps = {}, recommend } = {}) {
  const baseChoice = laneArgs.model
    ? statedModelChoice({
      // The owner's phrase resolved to the catalog's canonical wire id + route, then the words and
      // the declared needs on top — the resolved extra fields (`health`, identity) are not part of a choice.
      ...await resolveModelOption(harness, { model: laneArgs.model }, staffingDeps),
      ownerSaid: laneArgs.ownerSaid,
    })
    : await recommend(ruleArgs, staffingDeps);
  // The needs the EM DECLARED ride the choice (they are an input to the model-fit rules, not a
  // second decision); omitted when none were declared, so an ordinary create is unchanged.
  return laneArgs.needs.length ? { ...baseChoice, needs_declared: laneArgs.needs } : baseChoice;
}

/**
 * The CREATE-side `review_policy` argument, validated BEFORE any write —
 * an unknown value is refused `invalid_request` (field `review_policy`), never silently ignored (the
 * same "unknown value is refused" rule `work_shape`/`needs` follow). Absent / `undefined` / `null`
 * is `''` ("the create site decides"), which is the ordinary case.
 * @param {object} args the lane-create args (snake_case from the HTTP door, camelCase from a caller)
 * @returns {string} one of REVIEW_POLICIES, or '' when the caller named none
 * @throws {ProgramError} invalid_request
 */
function parseReviewPolicy(args = {}) {
  const raw = args.review_policy === undefined ? args.reviewPolicy : args.review_policy;
  if (raw === undefined || raw === null) return '';
  const value = text(raw);
  if (!value || !REVIEW_POLICIES.includes(value)) {
    throw new ProgramError(
      'invalid_request',
      `review_policy must be one of ${REVIEW_POLICIES.join(', ')}.`,
      { field: 'review_policy', review_policies: REVIEW_POLICIES.slice() },
    );
  }
  return value;
}

/**
 * The ORDERED policies — a
 * caller may only NAME a policy at or above the level's own (none < final < final2); going below it is
 * the same "say why" refusal `'none'` on an economy lane has always needed. `checkpoint` is outside the
 * order (it is the trial's own door, and a trial lane carries no level), so it is never lowered.
 */
const POLICY_ORDER = Object.freeze(['none', 'final', 'final2']);

/**
 * The ONE review policy a lane create resolves, AFTER the trial
 * enrollment verdict and the model choice are known — pure, so the matrix unit-tests without a store:
 *
 *   * a caller-named policy that is LOWER than the lane's floor needs the EM's `override_reason`:
 *     the floor is the level's own policy (`levelPolicy`) when the review-level rule decided one,
 *     else `'final'` on an economy lane ("`'none'` on an economy lane needs `override_reason`") —
 *     otherwise `invalid_request` (field `review_policy`). This is checked FIRST, so a refusal happens
 *     even on an arm-B lane the caller is trying to un-gate;
 *   * an enrolled ARM B lane is `'checkpoint'` — the trial's Opus checkpoint door, unchanged
 *     ("A trial-enrolled arm-B lane is `'checkpoint'` (unchanged)");
 *   * otherwise the LEVEL's policy wins when the rule decided one (L0 → 'none', L1 → 'final',
 *     L2 → 'final2'; L3 → 'none', because an L3 lane is Opus-led, not final-review-gated);
 *   * a lane with no level and a resolved lead `tier` of `economy` is `'final'` while the flag is on
 *     (`CTM_FINAL_REVIEW_POLICY`, default ON in source);
 *   * every other lane is `'none'`.
 *
 * @param {{requested?:string, args?:object, enrolledArm?:'A'|'B'|null, tier?:string, flagOn?:boolean,
 *   overrideReason?:string, levelPolicy?:string}} args `args` (the raw lane-create args) is read for the
 *   EM's `override_reason`/`overrideReason` when `overrideReason` is not given, so the create site's call
 *   stays one expression.
 * @returns {'none'|'checkpoint'|'final'|'final2'}
 * @throws {ProgramError} invalid_request
 */
function resolveReviewPolicy({ requested = '', args = null, enrolledArm = null, tier = '', flagOn = true, overrideReason, levelPolicy = '' } = {}) {
  const name = text(requested);
  const reason = overrideReason !== undefined ? overrideReason
    : (args && typeof args === 'object' ? (args.override_reason === undefined ? args.overrideReason : args.override_reason) : '');
  // Arm B forces the economy tier (lib/lane-trial/enroll.js#armChoice), so `tier === 'economy'` already
  // covers it; the arm is named as well so the rule holds even if a caller passes a bare arm.
  const economy = text(tier) === 'economy' || enrolledArm === 'B';
  // The floor: the level's own policy when the rule decided one, else the economy lane's 'final'. It is
  // the FLOOR (never below it without a reason), not the answer — the answer below still honours the flag.
  const level = text(levelPolicy);
  const floor = level || (economy ? 'final' : 'none');
  if (name && name !== 'checkpoint' && POLICY_ORDER.indexOf(name) < POLICY_ORDER.indexOf(floor) && !text(reason)) {
    throw new ProgramError(
      'invalid_request',
      `review_policy '${name}' is below this lane's '${floor}': pass override_reason to say why this lane skips the review the policy would give it.`,
      { field: 'review_policy' },
    );
  }
  if (name) return name;
  if (enrolledArm === 'B') return 'checkpoint';
  if (level) return level;
  return economy && flagOn ? 'final' : 'none';
}

module.exports = {
  NEEDS, REFUSAL_CODES, STATED_SOURCE, STATED_REASON,
  parseNeeds, parseLaneCreateArgs, statedModelChoice, chooseLaneModel,
  parseReviewPolicy, resolveReviewPolicy, parseFollowsUp,
};
