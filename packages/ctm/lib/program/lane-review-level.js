'use strict';

// The CREATE-TIME review-level decision for ONE lane create.
//
// It answers one question — "does this lane get a review level, and which one?" — from DECLARED inputs
// only (work_type / work_shape / scope_paths / lane_class), and returns either `null` (this lane is not
// covered: the flag is off, the lane is adopted, it is a trial lane, or its lead is not the delegate /
// economy model) or the record the caller writes to the lane marker and returns on the create result.
//
// WHY A SEPARATE MODULE. `lib/program/lane-create.js` sits at its 1 500-line cap
// (lint/file-size.config.json), so the rule (the refusals, the level lookup and the policy mapping)
// lives here and the create site pays three lines for it.
//
// THE PROTECTED LIST IS THE RULE'S OWN LIST. `economyEligibility` (lib/program/lane-model.js) matches
// `[...charter.protected_paths, ...laneTierPolicy(policy).deny_paths]`; this module builds the SAME list
// through the SAME `laneTierPolicy` normaliser and the SAME `DENY_PATHS` default, so the two rules can
// never disagree about what "protected" means ("protected surfaces").
//
// ORDERING (this is the load-bearing decision). The decision is taken from the
// DECLARED work_type/scope BEFORE the model is resolved, because an explicit `model_tier:'economy'` on a
// protected scope is refused `economy_not_allowed` by `recommendLaneModel` — the analysis never runs. The
// caller therefore calls this function twice:
//   * BEFORE the model choice, with `choice:null` and the requested tier: this is where the refusals
//     fire and where `forceDefaultTier` (level L3) is read, so the create site can move the lead to the
//     tier default BEFORE `recommendLaneModel` would refuse the economy request;
//   * AFTER the model choice, with the resolved `choice` and the trial arm: the FINAL, trial-aware record
//     (a trial lane returns null).
// Both calls are pure and cheap; the second is the one whose value is written.

const { ProgramError } = require('./staffing');
const { DENY_PATHS, TOOLING_GLOBS, laneTierPolicy, economyEligibility, recommendLaneModel } = require('./lane-model');
const { readStaffing, listHealthyOptions, rankOptions } = require('./staffing');
// One rule, one home: the SAME native-lead predicate `staffing.js` and the lead-model switch ask, so
// "is this lead native for this harness?" cannot drift between the create site and the writer that refuses
// a routed native pair. A leaf module — no cycle.
const { isNativeLeadModel } = require('../native-lead-model');
// The two LEAVES the placement's own usage-limit reader uses (`lib/program/
// lane-create.js#readUsageLimitEpisodes` / `placementProviderId`). Requiring the leaves — never
// lane-create.js itself, which requires THIS module — keeps the dependency graph acyclic while the
// probe still reads the SAME state placement reads.
const { adapterForHarness } = require('../usage-limit/adapters');
const { currentUsageLimitService } = require('../usage-limit/current-service');
const { WORK_TYPES, resolveWorkType, reviewLevelFor, levelToPolicy } = require('../lane-review/review-level');
// The transform command grammar + tool allowlist. A transform lane's `transform_cmd`
// must PARSE here — the replay at land submit runs it verbatim, so a marker naming an unlisted tool,
// a shell operator or an escaping path is refused at create, not discovered at landing.
const { parseTransformCmd, transformToolNames } = require('../lane-review/transform-tools');
const { reviewByWorkTypeEnabled, finalReviewPolicyEnabled } = require('../lane-review/final-review-flag');
// The PURE role-pair rule, beside
// the tier-default read it composes with (the STRONG role IS the TL staffing entry read below).
const { resolveRolePair } = require('../lane-policy/role-pair');
// The PURE cell
// rule — the lane's nature from its two declared fields and its risk from paths and class. `riskOf`
// asks `reviewLevelFor`, so the risk recorded here and the level decided above can never disagree.
const { natureOf, riskOf, cellOf, JUDGEMENT_KINDS, cellRuleLevel, cellCalibration } = require('../lane-policy/lead-policy');
// The flag (`CTM_LEAD_POLICY`, default ON) and the deterministic exploration share
// step 7 uses. Both are read through their ONE owner — `lib/env-flags.js` for the flag and
// `./lane-model-rules` for `exploreFor`/`laneExploreEnabled` — so the create site cannot drift from the
// recommender it feeds.
const flags = require('../env-flags');
const { exploreFor, laneExploreEnabled } = require('./lane-model-rules');
// The not-ended lanes the probation concurrency cap counts, normalised through the
// store's own row reader (`toLaneRow`). store-read.js exposes no all-programs lane LIST read (the
// store-wide count), so the one read below is the same `program_lanes` SELECT that
// lib/program/lane-create.js#liveLaneWorkspaces already makes.
const { toLaneRow } = require('./store-read');
// The recipe_ref check needs an ASYNC git read. `lib/process-launch` is the same seam
// `lib/program/lane-workspace.js` already uses (`promisify(execFile)`) — a sync spawn anywhere in
// `lib/**` is a main-thread-lint failure, and CTM's server must never block on a child process.
const { promisify } = require('util');
const { execFile } = require('../process-launch');
// The ONE policy resolver, so the level's floor and the flag's economy default are resolved
// in exactly one place (this module only supplies the level).
const { resolveReviewPolicy } = require('./lane-create-args');
// Step 3: the trial/model resolution this module sequences (lane-create.js#createLane pays one
// call for the whole of it). No cycle: lib/lane-trial/enroll.js requires ./lane-model, ./lane-create-args
// and ../env-flags, never this module.
const { laneTrialChoice } = require('../lane-trial/enroll');

// S1–S3: the work types that write nothing tracked/protected, so an empty scope is legal for them and
// the S12 overlay never applies. Mirrors lib/lane-review/review-level.js#WRITES_NOTHING_PROTECTED.
const NO_SCOPE_REQUIRED = Object.freeze(['facts', 'design_doc', 'docs']);

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

/** The declared `work_type`, snake_case (the door) or camelCase (a caller). */
function declaredWorkType(args) {
  return args && args.work_type === undefined ? args.workType : (args ? args.work_type : undefined);
}

/** The declared `transform_cmd`, snake_case (the door) or camelCase (a caller). */
function declaredTransformCmd(args) {
  return args && args.transform_cmd === undefined ? args.transformCmd : (args ? args.transform_cmd : undefined);
}

/** The non-empty trimmed strings of a scope list (the same "declared scope" test the rule uses). */
function declaredScope(scopePaths) {
  return (Array.isArray(scopePaths) ? scopePaths : [])
    .filter((path) => typeof path === 'string' && path.trim())
    .map((path) => path.trim());
}

/** The refusal: `invalid_request` naming the field the EM must fill in. */
function fieldRefusal(field, message) {
  return new ProgramError('invalid_request', message, { field });
}

/**
 * The TL staffing entry for `harness` — its `{model, route}` (what an L3 lane's lead is placed on
 * and the STRONG role). Read through the SAME `readStaffing` seam the harness picker uses; an
 * unreadable row, or one with no model, is `null` (never a guess). The sibling `tierDefaultModel` below
 * is this entry's bare model, so the two can never read the row differently.
 * @param {{harness:string, staffingDeps?:object}} args
 * @returns {{model:string, route:string|null}|null}
 */
function tierDefaultStaffing({ harness, staffingDeps } = {}) {
  try {
    const staffing = readStaffing(staffingDeps || {});
    const entry = staffing && staffing.tl && staffing.tl[harness];
    if (!entry || typeof entry.model !== 'string' || !entry.model.trim()) return null;
    const route = typeof entry.route === 'string' ? entry.route.trim() : '';
    return { model: entry.model.trim(), route: route || null };
  } catch {
    // REPORT: an unreadable staffing row is "no tier default" — never an invented lead.
    return null;
  }
}

/**
 * The tier default MODEL for `harness` — the TL staffing row's own model. `''` when the row is
 * unreadable or model-less, so the staffing-default comparison simply does not fire.
 * @param {{harness:string, staffingDeps?:object}} args
 * @returns {string}
 */
function tierDefaultModel(args = {}) {
  const entry = tierDefaultStaffing(args);
  return entry ? entry.model : '';
}

/**
 * This lane's `(strong, economy)` role pair — the STRONG role from the TL staffing entry
 * for the lane's harness (the SAME read `tierDefaultModel` makes) and the ECONOMY role from the injected
 * delegate default the rule already resolved (`ruleArgs.delegateDefault`). The create site writes the
 * returned `pairKey` (and the two role models) onto the lane marker.
 *
 * A throw while resolving is REPORTED once and records NO pair (`null`) — a lane whose roles cannot be
 * read keeps today's marker and is created unchanged, never failed.
 *
 * @param {{harness:string, staffingDeps?:object, economy?:{model?:string, route?:string|null}|null}} input
 * @returns {{strong:{model:string, route:string|null}|null, economy:{model:string, route:string|null}|null,
 *   pairKey:string|null, degenerate:boolean}|null}
 */
function laneRolePair({ harness, staffingDeps, economy } = {}) {
  try {
    return resolveRolePair({ strong: tierDefaultStaffing({ harness, staffingDeps }), economy });
  } catch (error) {
    // REPORT: an unresolvable role pair records nothing (the lane keeps today's marker), never a throw.
    console.warn('[program-lane-create] could not resolve this lane\'s role pair (no pair recorded):', (error && error.message) || error);
    return null;
  }
}

/**
 * The protected glob list the review-level rule matches on — the SAME list `economyEligibility` Q2
 * builds (`[...charterProtectedPaths, ...laneTierPolicy(policy).deny_paths]`), through the same
 * normaliser and the same default, so the two rules never disagree.
 * @returns {string[]}
 */
function protectedGlobs(protectedPaths, policy) {
  return [...(Array.isArray(protectedPaths) ? protectedPaths : []), ...laneTierPolicy(policy).deny_paths];
}

// --- The lane's CELL (work_type/nature/risk) ---------------------------------------------------

const execFileAsync = promisify(execFile);
/** The read bound on the one recipe_ref probe. A hung git must not hold a lane create open. */
const GIT_READ_TIMEOUT_MS = 5000;
/** A bare commit id — 7..40 lowercase hex — names a commit rather than a tracked path. */
const COMMIT_REF_RE = /^[0-9a-f]{7,40}$/;
/** The length bound on `recipe_ref`. */
const RECIPE_REF_MAX = 512;

/** The declared `judgement_kinds`, snake_case (the door) or camelCase (a caller). */
function declaredJudgementKinds(args) {
  return args && args.judgement_kinds === undefined ? args.judgementKinds : (args ? args.judgement_kinds : undefined);
}

/** The declared `recipe_ref`, snake_case (the door) or camelCase (a caller). */
function declaredRecipeRef(args) {
  return args && args.recipe_ref === undefined ? args.recipeRef : (args ? args.recipe_ref : undefined);
}

/** The declared `judgement_kinds` list, de-duplicated in first-seen order (its entries validated below). */
function cleanJudgementKinds(declared) {
  const out = [];
  for (const raw of Array.isArray(declared) ? declared : []) {
    if (typeof raw !== 'string' || !JUDGEMENT_KINDS.includes(raw)) {
      throw fieldRefusal(
        'judgement_kinds',
        `judgement_kind_unknown:${raw === null || raw === undefined ? '' : String(raw)} — judgement_kinds must be one of: ${JUDGEMENT_KINDS.join(', ')}.`,
      );
    }
    if (!out.includes(raw)) out.push(raw);
  }
  return out;
}

/**
 * The async git runner the recipe_ref probe uses: `deps.runGit` in tests, else a real async spawn
 * through CTM's process seam. An unlaunchable git, a timeout and a non-zero exit all read the same to
 * the caller — "the ref does not resolve" — so nothing here throws.
 * @param {object} deps
 * @returns {(args:string[], opts:{cwd:string}) => Promise<{status:number, stdout:string, stderr:string}>}
 */
function gitRunner(deps) {
  if (deps && typeof deps.runGit === 'function') return deps.runGit;
  return async (args, { cwd } = {}) => {
    try {
      const out = await execFileAsync('git', ['--no-optional-locks', ...args], {
        cwd, encoding: 'utf8', timeout: GIT_READ_TIMEOUT_MS,
      });
      return { status: 0, stdout: String(out.stdout == null ? '' : out.stdout), stderr: '' };
    } catch (error) {
      // expected: a non-zero exit, a missing git or a timeout — each just means "does not resolve".
      return { status: Number.isInteger(error && error.status) ? error.status : 1, stdout: '', stderr: '' };
    }
  };
}

/** Is `ref` a legal repo-relative path (its `#anchor` already stripped)? */
function repoRelativeOk(ref) {
  if (!ref) return false;
  if (ref.startsWith('/') || /^[A-Za-z]:[\\/]/.test(ref)) return false; // absolute, posix or Windows
  if (ref.includes('\\') || /[\r\n]/.test(ref)) return false;
  return !ref.split('/').includes('..');
}

/**
 * Does a declared `recipe_ref` resolve? A 7..40 hex commit reachable from HEAD
 * (`merge-base --is-ancestor` exit 0), or a repo-relative tracked path present at HEAD
 * (`cat-file -e HEAD:<path>` exit 0; an optional `#anchor` is stripped and NOT checked). A non-string,
 * an over-long ref, no git workspace, a git error and a timeout are all `false`.
 */
async function recipeRefResolves(raw, repoRoot, runGit) {
  if (typeof raw !== 'string') return false;
  const ref = raw.trim();
  if (!ref || ref.length > RECIPE_REF_MAX) return false;
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) return false;
  // A bare commit id is a commit only; anything else is a path with an optional `#anchor` (not checked).
  let gitArgs;
  if (COMMIT_REF_RE.test(ref)) {
    gitArgs = ['merge-base', '--is-ancestor', ref, 'HEAD'];
  } else {
    const hash = ref.indexOf('#');
    const relPath = hash === -1 ? ref : ref.slice(0, hash);
    if (!repoRelativeOk(relPath)) return false;
    gitArgs = ['cat-file', '-e', `HEAD:${relPath}`];
  }
  let res;
  try {
    res = await runGit(gitArgs, { cwd: repoRoot });
  } catch {
    // expected: a launch failure, a rejection or a timeout all mean "the ref does not resolve".
    return false;
  }
  return Boolean(res && res.status === 0);
}

/**
 * This lane's CELL, or `null` when the lane has no cell to record (an adopted lane, or a
 * work_type that does not resolve — never a refusal for an UNDECLARED type).
 *
 * The two declared fields are VALIDATED here, before any write, whether or not the lane is
 * economy-led and whether or not the review-by-work-type flag is on: an unknown judgement kind and an
 * unresolvable recipe_ref are `invalid_request` naming their field. Nothing else is refused —
 * an undeclared nature is computed as judgement (`nature_undeclared`), never rejected.
 * A declared recipe_ref on a no-code type is still validated, but the nature stays `none`.
 *
 * @param {{args?:object, laneClass?:string, workShape?:string, scopePaths?:string[], protectedPaths?:string[],
 *   policy?:object, repoRoot?:string, adopted?:boolean, deps?:object}} input
 * @returns {Promise<null|{cell:string, workType:string, nature:string, natureReason:string, risk:string,
 *   riskHit:string|null, judgementKinds:string[], recipeRef:string|null}>}
 * @throws {ProgramError} invalid_request (field judgement_kinds | recipe_ref)
 */
async function resolveLaneCell({
  args = {}, laneClass, workShape, scopePaths, protectedPaths, policy, repoRoot = '', adopted = false, deps = {},
} = {}) {
  if (adopted) return null;
  const resolved = resolveWorkType({ workType: declaredWorkType(args), workShape: workShape || '', laneClass });
  if (!resolved.workType || !WORK_TYPES.includes(resolved.workType)) return null;
  const workType = resolved.workType;

  const declared = declaredJudgementKinds(args);
  if (declared !== undefined && !Array.isArray(declared)) {
    throw fieldRefusal(
      'judgement_kinds',
      `judgement_kinds must be an array of: ${JUDGEMENT_KINDS.join(', ')}.`,
    );
  }
  const judgementKinds = cleanJudgementKinds(declared);

  const rawRecipe = declaredRecipeRef(args);
  const declaresRecipe = rawRecipe !== undefined && rawRecipe !== null && rawRecipe !== '';
  let recipeRef = null;
  let recipeRefDeclaredResolves = false;
  if (declaresRecipe) {
    recipeRefDeclaredResolves = await recipeRefResolves(rawRecipe, repoRoot, gitRunner(deps));
    if (!recipeRefDeclaredResolves) {
      throw fieldRefusal(
        'recipe_ref',
        `recipe_ref_unresolved: ${typeof rawRecipe === 'string' ? rawRecipe : JSON.stringify(rawRecipe)} — name a tracked repo path (optional #anchor) or a commit reachable from main.`,
      );
    }
    recipeRef = String(rawRecipe).trim();
  }

  const transformReplayable = workType === 'transform' && Boolean(text(declaredTransformCmd(args)));
  const { nature, reason } = natureOf({
    workType, judgementKinds, recipeRef, recipeRefResolves: recipeRefDeclaredResolves, transformReplayable,
  });
  const scopes = declaredScope(scopePaths);
  const protectedList = protectedGlobs(protectedPaths, policy);
  const { risk, hit } = riskOf({
    workType, laneClass, scopePaths: scopes, protectedGlobs: protectedList, toolingGlobs: TOOLING_GLOBS,
  });
  return {
    cell: cellOf({ workType, nature, risk }),
    workType,
    nature,
    natureReason: reason,
    risk,
    riskHit: hit,
    judgementKinds,
    recipeRef,
  };
}

/**
 * Decide this lane's review level, or `null` when the lane is not covered.
 *
 * @param {{args?:object, choice?:object|null, laneClass?:string, workShape?:string, scopePaths?:string[],
 *   protectedPaths?:string[], policy?:object, delegateModel?:string, tierDefaultModel?:string,
 *   modelTier?:string, trialArm?:'A'|'B'|null, adopted?:boolean, env?:object}} input `choice` is the
 *   resolved model choice (its `tier`/`model` are the "economy-led" evidence); when it is absent the
 *   check falls back to `modelTier`/`tierDefaultModel` (the caller's pre-resolution call).
 * @returns {null|{workType:string, workTypeSource:string, level:string, scenario:string, reasons:string[],
 *   allowedWrites:string[], protectedGlobs:string[], transformCmd:string|null, reviewPolicy:string,
 *   forceDefaultTier:boolean}} `protectedGlobs` is the EXACT protected list this decision matched on —
 *   the caller carries it onto the lane marker so the commit/land re-classification reads the same list.
 * @throws {ProgramError} invalid_request for a missing/unknown `work_type`, an empty scope on a writing
 *   type, or a missing `transform_cmd` on `transform` — every one naming its own field.
 */
function decideLaneReviewLevel({
  args = {}, choice = null, laneClass, workShape, scopePaths, protectedPaths, policy,
  delegateModel, tierDefaultModel: tierDefault = '', modelTier = 'auto', trialArm = null, adopted = false,
  economyClassEligible = true, env,
} = {}) {
  if (!reviewByWorkTypeEnabled(env)) return null;
  if (adopted) return null; // An adopted session is untouched (its scope is its brief, not a path list)
  if (trialArm === 'A' || trialArm === 'B') return null; // A trial lane keeps its own door (arm B 'checkpoint')
  if (choice && choice.trial) return null; // the resolved choice says the same thing

  const requestedTier = text(modelTier) || 'auto';
  const delegate = text(delegateModel);
  const chosen = choice ? text(choice.model) : '';
  // Economy-led = the economy tier, OR the lead model IS the delegate default (a program whose
  // staffing default is the delegate records tier:'default' with that model). An explicit `economy`
  // REQUEST only counts when its class gate passes (`economyClassEligible`, Q1): a `design`/`risky` class
  // asking for economy is refused `economy_not_allowed` and is never led by anything, so its own refusal
  // keeps precedence over the work_type one.
  const economyTier = (requestedTier === 'economy' && economyClassEligible)
    || (choice ? text(choice.tier) === 'economy' : false);
  const onDelegateModel = Boolean(delegate)
    && (chosen ? chosen === delegate : text(tierDefault) === delegate);
  if (!economyTier && !onDelegateModel) return null;

  const resolved = resolveWorkType({ workType: declaredWorkType(args), workShape: workShape || '', laneClass });
  if (!resolved.workType) {
    throw fieldRefusal(
      'work_type',
      `work_type is required on an economy-led lane (the tier or staffing-default delegate lead): one of ${WORK_TYPES.join(', ')}.`,
    );
  }
  if (!WORK_TYPES.includes(resolved.workType)) {
    throw fieldRefusal('work_type', `work_type must be one of ${WORK_TYPES.join(', ')}.`);
  }

  const scopes = declaredScope(scopePaths);
  const transformCmd = text(declaredTransformCmd(args));
  if (resolved.workType === 'transform' && !transformCmd) {
    throw fieldRefusal(
      'transform_cmd',
      'transform_cmd is required for work_type \'transform\': the command that reproduces the change byte-for-byte.',
    );
  }
  // The command must PARSE under the grammar the replay runs — `node <tool> …args`
  // (or `git mv <a> <b>`) joined by ' && ', no shell, no absolute/`..` paths. An unparsable command is
  // refused here, naming the reason and the admitted tools, so a lane can never be created at L0 on a
  // command the replay could not run.
  if (resolved.workType === 'transform') {
    const parsed = parseTransformCmd(transformCmd);
    if (!parsed.ok) {
      throw fieldRefusal(
        'transform_cmd',
        `transform_cmd is not a runnable transform: ${parsed.reason}. Steps are 'node <tool> …args' or 'git mv <a> <b>', joined by ' && '; allowed tools: ${transformToolNames().join(', ')}.`,
      );
    }
  }
  if (!NO_SCOPE_REQUIRED.includes(resolved.workType) && !scopes.length) {
    throw fieldRefusal(
      'scope_paths',
      `scope_paths must be non-empty for work_type '${resolved.workType}': name the repo-relative paths this lane owns.`,
    );
  }

  // The EXACT protected list this decision matched on rides the record, so the caller
  // can put it on the lane marker and the later commit/land re-classification matches what create did.
  const protectedList = protectedGlobs(protectedPaths, policy);
  const level = reviewLevelFor({
    workType: resolved.workType,
    laneClass,
    scopePaths: scopes,
    protectedGlobs: protectedList,
    toolingGlobs: TOOLING_GLOBS,
  });
  const mapped = levelToPolicy(level.level);
  return {
    workType: resolved.workType,
    workTypeSource: resolved.source,
    level: level.level,
    scenario: level.scenario,
    reasons: level.reasons,
    allowedWrites: level.allowedWrites,
    protectedGlobs: protectedList,
    transformCmd: transformCmd || null,
    reviewPolicy: mapped.reviewPolicy,
    forceDefaultTier: level.level === 'L3',
  };
}

/**
 * The level an L3 lane falls back to when no Opus (tier-default) lead can be placed — L2, with
 * the fallback named on the marker. Pure: the caller hands the L3 record back in.
 * @param {object} record the L3 decision
 * @returns {object} the same record, moved to L2 and carrying `reviewLevelFallback`
 */
function fallbackToL2(record) {
  const mapped = levelToPolicy('L2');
  return {
    ...record,
    level: 'L2',
    reviewPolicy: mapped.reviewPolicy,
    forceDefaultTier: false,
    reviewLevelFallback: 'no_opus_lead',
  };
}

// --- The L3 lead is a NATIVE lead model AT CREATION --------------------------------------------------

/**
 * The lead agent whose native rows a harness's lead runs on — `staffing.js#leadAgentOf`, kept to the same
 * two names (it is not exported, and this module must not reach into another file's internals).
 * @returns {string}
 */
function leadAgentOf(harness) {
  const name = text(harness);
  return name === 'claude-code' ? 'claude' : name;
}

/** Is `model` a NATIVE lead model for `harness`? */
function isNativeLead(harness, model) {
  return isNativeLeadModel(leadAgentOf(harness), text(model));
}

/**
 * The top-ranked HEALTHY NATIVE lead option for `harness`, read from the SAME catalog the
 * staffing resolver reads (`listHealthyOptions`, an uncapped read). `listHealthyOptions` answers in the
 * harness's own preference order and `rankOptions(options, '')` scores every row equally (an empty query
 * shares no prefix and no token), so the first NATIVE row is the top-ranked one. `null` when the catalog
 * serves none — never a guessed or spelled model id (the vendor-name census forbids one, and a
 * hard-coded id would rot).
 * @returns {Promise<object|null>} `{model, health, route?, identityId?, displayName?}` or null
 */
async function nativeLeadOption({ harness, deps = {} } = {}) {
  let options;
  try {
    options = await listHealthyOptions(harness, deps);
  } catch {
    // REPORT: an unreadable catalog is "no native option", never an invented lead; the caller falls back.
    return null;
  }
  return rankOptions(options, '').find((option) => option && isNativeLead(harness, option.model)) || null;
}

/**
 * The model_choice an L3 lane is CREATED on. The plan requires a native (Opus) lead
 * "whatever the program staffing default says"; the takeover is only for a lane RAISED to L3
 * mid-way, so a lead that is not native is replaced here, before anything launches. The replacement keeps
 * the resolved choice's own evidence (`tier`/`signal`/`refusals`/`delegate_default`) and records WHY the
 * lead moved (`source:'review_level'`, `reason:'review_level_l3_native_lead'`), so the board can say so.
 * `null` when the catalog serves no native option.
 * @returns {Promise<object|null>}
 */
async function l3NativeChoice(choice, harness, deps) {
  const native = await nativeLeadOption({ harness, deps });
  if (!native) return null;
  return {
    ...choice,
    model: native.model,
    route: null, // a native lead runs on the CLI's own rows, never through a route
    effort: (choice && choice.effort) || null,
    source: 'review_level',
    reason: 'review_level_l3_native_lead',
  };
}

/**
 * Place an L3 lane's lead. Returns `{record, choice}` —
 *   * not an L3 verdict ⇒ unchanged;
 *   * an L3 verdict whose Opus lead cannot be PLACED (the probe says no) ⇒ the EXISTING fallback (the
 *     resolved lead, L2, 'final2', `reviewLevelFallback:'no_opus_lead'`), whatever model it names;
 *   * an L3 verdict on an ALREADY-native lead ⇒ unchanged (it is the Opus lead the plan asks for);
 *   * an L3 verdict on a NON-native lead (the staffing-default-delegate case) ⇒ the catalog's
 *     top-ranked native option, at L3 — or the same fallback when the catalog serves none.
 * @returns {Promise<{record:object|null, choice:object}>}
 */
async function placeL3Lead({ record, choice, harness, staffingDeps = {}, deps = {} }) {
  if (!record || !record.forceDefaultTier) return { record, choice };
  // First: an Opus lead that cannot be PLACED is the fallback, whatever model the choice names.
  if (!opusLeadPlaceable(deps, harness)) return { record: fallbackToL2(record), choice };
  if (isNativeLead(harness, choice && choice.model)) return { record, choice };
  const native = await l3NativeChoice(choice, harness, staffingDeps);
  return native ? { record, choice: native } : { record: fallbackToL2(record), choice };
}

// --- the placement probe ----------------------------------------------------------------------------

/** The usage-limit provider id a lane HARNESS maps to (the registry adapter's own declaration). */
function providerForHarness(harness) {
  const name = text(harness);
  if (!name) return '';
  try {
    const adapter = adapterForHarness(name);
    return adapter ? text(String(adapter.providerId)) : '';
  } catch {
    // REPORT: no adapter declares the harness — no provider, so no usage-limit fact is invented below.
    return '';
  }
}

/** The local box's raw usage-limit rows: the injected seam (`deps.usageLimitEpisodes`, array or
 *  zero-arg function) wins, else the boot-configured service; an unreadable list is `[]`. */
function usageLimitRows(deps = {}) {
  let rows = deps.usageLimitEpisodes === undefined ? null : deps.usageLimitEpisodes;
  if (rows === null) {
    try {
      const service = currentUsageLimitService();
      rows = service && typeof service.list === 'function' ? service.list() : [];
    } catch {
      // expected: no configured service is "no limits", never an invented exclusion
      return [];
    }
  }
  try {
    rows = typeof rows === 'function' ? rows() : rows;
  } catch {
    // expected: an unreadable episode list is "no limits", never an invented exclusion
    return [];
  }
  return Array.isArray(rows) ? rows : [];
}

/**
 * Can a tier-default (Opus) lead be PLACED for `harness` on this box? Placement skips a
 * box+provider already sitting on an OPEN usage-limit episode, so "an open episode for this harness's
 * provider" is exactly the state that refuses the lead — read through the SAME seam and the SAME two
 * leaves the placement itself reads (`lane-create.js#readUsageLimitEpisodes`/`placementProviderId`).
 * `deps.opusLeadPlaceable` (a function of the harness, or a boolean) wins: the injectable seam a test
 * drives. An unknown provider, or a reader that throws, is "placeable" — never invent a refusal.
 * @param {object} deps the create site's deps
 * @param {string} harness
 * @returns {boolean}
 */
function opusLeadPlaceable(deps = {}, harness) {
  if (typeof deps.opusLeadPlaceable === 'function') return deps.opusLeadPlaceable(harness) !== false;
  if (typeof deps.opusLeadPlaceable === 'boolean') return deps.opusLeadPlaceable;
  const named = text(deps.usageLimitProviderId);
  const providerId = named || providerForHarness(harness);
  if (!providerId) return true;
  return !usageLimitRows(deps).some((row) => row && typeof row === 'object'
    && text(String(row.providerId)) === providerId
    && row.open !== false
    && !(Number(row.disprovedAtMs) > 0));
}

// --- the create site's ONE call ---------------------------------------------------------------------

/** The class gate Q1 of `economyEligibility` — does the lane's CLASS admit the economy tier at all? */
function classAdmitsEconomy(ruleArgs) {
  try {
    return economyEligibility(ruleArgs).signal.q1 === true;
  } catch {
    // REPORT: an unreadable rule is not a licence — no class admission, so no refusal is invented.
    return false;
  }
}

/**
 * The create-site entry point: everything `createLane` needs from this rule in ONE object, so the
 * frozen `createLane` pays a single call for it (tools/function-size-lint.js's own-line ratchet).
 *
 * ORDERING (the load-bearing decision). A non-`auto` request is checked BEFORE the model
 * is resolved, because an explicit `model_tier:'economy'` on a protected scope is refused
 * `economy_not_allowed` by `recommendLaneModel` and the level would never be computed — so the
 * refusals fire here, and an L3 verdict moves the request to `default` FIRST, which is the existing
 * tier-default path (`defaultChoice` → `resolveStaffing('tl', harness)`), never a new staffing call. An
 * `auto` request never throws, so it is resolved first and the (trial-aware) verdict is taken after.
 *
 * @param {{args?:object, ruleArgs?:object, workspace?:object, harness:string, staffingDeps?:object}} input
 * @returns {{ruleArgs:object, choiceTier:string, record:Function}} `record(modelChoice, trialArm)` → the
 *   level record (or `null`); `resolveLaneReview` owns the L3 lead placement that follows it
 */
function planLaneReviewLevel({ args = {}, ruleArgs = {}, workspace = {}, harness, staffingDeps = {} } = {}) {
  const modelTier = text(ruleArgs.modelTier) || 'auto';
  const admitted = classAdmitsEconomy(ruleArgs);
  const levelInput = {
    args,
    laneClass: ruleArgs.laneClass,
    workShape: ruleArgs.workShape,
    scopePaths: ruleArgs.scopePaths,
    protectedPaths: ruleArgs.protectedPaths,
    policy: ruleArgs.policy,
    delegateModel: ruleArgs.delegateDefault && ruleArgs.delegateDefault.model,
    tierDefaultModel: tierDefaultModel({ harness, staffingDeps }),
    modelTier,
    economyClassEligible: admitted,
    adopted: Boolean(workspace && workspace.adopt),
  };
  const pre = modelTier === 'auto' ? null : decideLaneReviewLevel({ ...levelInput, choice: null, trialArm: null });
  const choiceTier = pre && pre.forceDefaultTier ? 'default' : modelTier;
  return {
    ruleArgs: choiceTier === modelTier ? ruleArgs : { ...ruleArgs, modelTier: choiceTier },
    choiceTier,
    /**
     * The level record for a RESOLVED `choice` + trial arm (the refusals included), or `null`. The
     * L3 lead placement and the fallback are the caller's (`placeL3Lead`), because they need the
     * catalog read the async create site owns.
     */
    record(choice, trialArm) {
      return decideLaneReviewLevel({ ...levelInput, choice, trialArm });
    },
  };
}

/**
 * The create RESULT's level fields. `work_type` / `review_level` / `review_level_scenario` are
 * present only when a level was decided; `review_policy` is always the resolved policy (the contract,
 * unchanged). One function so `createLane`'s result literal stays at its own-line budget.
 */
function laneReviewFields(record, reviewPolicy) {
  const out = { review_policy: reviewPolicy };
  if (record) {
    out.work_type = record.workType;
    out.review_level = record.level;
    out.review_level_scenario = record.scenario;
  }
  return out;
}

// --- The create-time LEAD policy ------------------------------------------------

/**
 * The not-ended lanes ACROSS EVERY PROGRAM in this store whose persisted
 * `modelChoice.policy` is an ECONOMY lead on PROBATION for the same (pairKey, cell) — the probation
 * concurrency cap's count.
 *
 * SCOPE. Store-wide, not per-program: the cap is a budget for the (pair, cell), and the same cell can be
 * created under more than one program, so counting only the create site's own program would let N
 * programs each run PROBATION_CONCURRENT_MAX probation lanes. `lib/program/store-read.js` exposes NO
 * all-programs lane LIST read (`listLanes` is per-program and there is no programs-list read), so the one
 * read here is the same `SELECT * FROM program_lanes WHERE ended_json IS NULL` that
 * `lib/program/lane-create.js#liveLaneWorkspaces` already makes, normalised through the store's own
 * `toLaneRow`. An unreadable store counts nothing.
 */
function economyInFlightForCell(db, pairKey, cell) {
  const pair = text(pairKey);
  const wanted = text(cell);
  if (!db || typeof db.prepare !== 'function' || !pair || !wanted) return 0;
  let rows;
  try {
    rows = db.prepare('SELECT * FROM program_lanes WHERE ended_json IS NULL').all();
  } catch {
    // REPORT: no program_lanes table (an older core, a fixture) counts nothing — never an invented lane.
    return 0;
  }
  let count = 0;
  for (const row of Array.isArray(rows) ? rows : []) {
    const lane = toLaneRow(row);
    if (!lane || lane.ended) continue;
    const policy = lane.modelChoice && lane.modelChoice.policy;
    if (!policy || text(policy.lead) !== 'economy' || text(policy.basis) !== 'probation') continue;
    if (text(policy.pairKey) !== pair || text(policy.cell) !== wanted) continue;
    count += 1;
  }
  return count;
}

/**
 * The review LEVEL the policy records for an ECONOMY lead — the SAME `reviewLevelFor` inputs
 * `decideLaneReviewLevel` uses, so the two can never disagree. `null` when the level cannot be computed.
 */
function policyReviewLevel(cell, ruleArgs) {
  if (!cell || !cell.workType) return null;
  try {
    const level = reviewLevelFor({
      workType: cell.workType,
      laneClass: ruleArgs && ruleArgs.laneClass,
      scopePaths: declaredScope(ruleArgs && ruleArgs.scopePaths),
      protectedGlobs: protectedGlobs(ruleArgs && ruleArgs.protectedPaths, ruleArgs && ruleArgs.policy),
      toolingGlobs: TOOLING_GLOBS,
    });
    return level.level || null;
  } catch {
    // REPORT: an uncomputable level records no review on the policy — never an invented level.
    return null;
  }
}

/**
 * The `leadPolicy` input object the recommender's auto path reads — the lane's cell, its role
 * pair, the pair's calibration for the cell, the probation count, the deterministic exploration verdict
 * (the step-7 share AND the explore flag) and, for an economy lead, the resolved review level.
 */
function buildLeadPolicy({ cell, rolePair, ruleArgs = {}, db }) {
  const pairKey = text(rolePair && rolePair.pairKey);
  const rules = Array.isArray(ruleArgs.rules) ? ruleArgs.rules : [];
  return {
    cell: cell.cell,
    workType: cell.workType,
    nature: cell.nature,
    risk: cell.risk,
    pair: { pairKey, degenerate: Boolean(rolePair && rolePair.degenerate) },
    // Pre-fetched rules only; on the normal path the rules are fetched LATER, inside
    // `rulesChoice`, which fills this in from the list it fetched.
    calibration: cellCalibration(rules, pairKey, cell.cell),
    economyInFlightForCell: economyInFlightForCell(db, pairKey, cell.cell),
    explore: laneExploreEnabled() && exploreFor(ruleArgs.ticketId),
    stated: null,
    review: policyReviewLevel(cell, ruleArgs),
  };
}

/**
 * The ONE call `createLane` makes — this lane create's MODEL, its TRIAL arm and its review
 * LEVEL + policy, resolved together so the ORDERING below is expressed once and `createLane` pays two
 * lines for it (tools/function-size-lint.js's own-line ratchet; lib/program/lane-create.js sits at its
 * 1 500-line cap).
 *
 * ORDERING. The level is taken BEFORE the model resolution whenever the request is not `auto`, because an
 * explicit `model_tier:'economy'` on a protected scope is refused `economy_not_allowed` by
 * `recommendLaneModel` and the level would never be computed; an L3 verdict therefore moves the request
 * to `default` FIRST — the EXISTING tier-default path (`defaultChoice` → `resolveStaffing('tl', harness)`,
 * the same one an explicit `model_tier:'default'` takes), never a new staffing call. An `auto` request
 * never throws, so it resolves first and the verdict is taken after, where the trial arm is known (
 * a trial lane keeps its own door). See `planLaneReviewLevel` for the rest.
 *
 * @param {{args?:object, ruleArgs?:object, workspace?:object, harness:string, staffingDeps?:object,
 *   deps?:object, programId:string, laneArgs:object, reviewPolicyArg?:string, recommend?:Function}} input
 * @returns {Promise<{modelChoice:object, trialEnrollment:object|null, reviewLevel:object|null,
 *   reviewPolicy:string}>}
 */
async function resolveLaneReview({
  args, ruleArgs, workspace, harness, staffingDeps = {}, deps = {}, programId, laneArgs, reviewPolicyArg, recommend,
} = {}) {
  // The lane's CELL, validated FIRST — its two declared fields are refused here, before the
  // trial decision, the lane row or any worktree, whether or not the review-by-work-type flag is on.
  const cell = await resolveLaneCell({
    args,
    laneClass: ruleArgs && ruleArgs.laneClass,
    workShape: ruleArgs && ruleArgs.workShape,
    scopePaths: ruleArgs && ruleArgs.scopePaths,
    protectedPaths: ruleArgs && ruleArgs.protectedPaths,
    policy: ruleArgs && ruleArgs.policy,
    repoRoot: workspace && workspace.kind === 'git' ? String(workspace.path || '') : '',
    adopted: Boolean(workspace && workspace.adopt),
    deps,
  });
  const plan = planLaneReviewLevel({ args, ruleArgs, workspace, harness, staffingDeps });
  // The lane's (strong, economy) role pair — resolved ONCE here so both the policy input and
  // the marker's `lanePolicy` read the same value.
  const rolePair = laneRolePair({ harness, staffingDeps, economy: ruleArgs && ruleArgs.delegateDefault });
  // The create-time LEAD policy, built only when the flag is on AND there is a cell
  // AND a role pair (no cell / no pair ⇒ today's path, no `policy` key). It rides the rule args the
  // recommender already receives, so the auto path decides the lane's lead from its cell.
  const plannedRuleArgs = flags.leadPolicyEnabled() && cell && rolePair
    ? { ...plan.ruleArgs, leadPolicy: buildLeadPolicy({ cell, rolePair, ruleArgs: plan.ruleArgs, db: deps.db, programId }) }
    : plan.ruleArgs;
  const { modelChoice, enrollment } = await laneTrialChoice(
    {
      programId, laneArgs, ruleArgs: plannedRuleArgs, harness, staffingDeps, modelTier: plan.choiceTier,
      recommend: typeof recommend === 'function' ? recommend : recommendLaneModel,
    },
    {
      db: deps.db,
      laneTrialMutate: deps.laneTrialMutate || (deps.dbModule && deps.dbModule.laneTrialStoreMutate),
      dbModule: deps.dbModule,
    },
  );
  const trialArm = enrollment ? enrollment.arm : null;
  // The L3 lead is a NATIVE lead AT CREATION (so its placement can read the catalog), and a
  // lead that cannot be placed falls back to L2 — `placeL3Lead` owns both, in that order.
  const { record, choice } = await placeL3Lead({
    record: plan.record(modelChoice, trialArm), choice: modelChoice, harness, staffingDeps, deps,
  });
  return {
    modelChoice: choice,
    trialEnrollment: enrollment || null,
    reviewLevel: record,
    // The lane's lead policy — the (strong, economy) role
    // pair, the cell AND the policy decision the recommender made — resolved here so `createLane`
    // keeps its frozen own-line budget; it rides the marker write (each half null when it cannot be
    // resolved / does not exist).
    lanePolicy: {
      rolePair,
      cell,
      // The decision the recommender attached (`{lead, review, basis, cell, pairKey, evidence,
      // reasons}`), or null when no policy decided (flag off, no cell/pair, or a stated/ticket rule won).
      policy: (choice && choice.policy) || null,
    },
    // The policy is resolved AFTER the fallback, so an L3 lane that fell to L2 is gated 'final2'.
    reviewPolicy: resolveReviewPolicy({
      requested: reviewPolicyArg, args, enrolledArm: trialArm, tier: choice && choice.tier,
      flagOn: finalReviewPolicyEnabled(), levelPolicy: record ? record.reviewPolicy : '',
    }),
  };
}

module.exports = {
  decideLaneReviewLevel, fallbackToL2, tierDefaultModel, tierDefaultStaffing, laneRolePair,
  protectedGlobs, NO_SCOPE_REQUIRED, resolveLaneCell,
  opusLeadPlaceable, isNativeLead, nativeLeadOption, placeL3Lead, planLaneReviewLevel, laneReviewFields,
  resolveLaneReview,
  // The create-time lead policy's own building blocks, exported so the rule mapping
  // and the probation count are unit-testable without standing up a create site.
  cellRuleLevel, cellCalibration, economyInFlightForCell, buildLeadPolicy,
};
