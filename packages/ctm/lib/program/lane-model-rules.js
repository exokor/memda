'use strict';

// The DECISION that picks the TL lane's model when the routing
// RULES speak, instead of the lane-class gate Q1 alone.
//
// WHY THIS MODULE EXISTS. shipped a pure class gate: `design`/`risky` lanes were
// refused the delegate tier outright (`lane-model.js#DEFAULT_ONLY_CLASSES`), whatever the owner preferred and
// whatever the fleet had learned. The rule is that a *stated* rule, a
// *capability* rule and a *learned* rule all outrank the class, and that a deterministic 1-in-5 share of
// undecided lanes runs the delegate model so an `unfit` can ever be disputed. This file is that order.
//
// WHAT IS HERE AND WHAT IS NOT.
//   * The ORDER is `selectLaneModel` below — pure, synchronous, and unit-testable with
//     no DB, no catalog and no network.
//   * The GATES Q2..Q5 are NOT re-implemented here: they stay in `lane-model.js#economyEligibility`, and
// this module only reads its verdict (`eligibility.allowed`). Q1's class gate is REMOVED from step 1
//
// * The RULE STORE is Memda's. This module never reads it: rules arrive PRE-FETCHED
// (`args.rules`), or through an injected `deps.fetchRoutingRules` the caller wires to the existing
// population read-through op `agent_memory.recall {type:'routing'}`. A fetch that refuses is
// `rules_unavailable`, and the caller falls back to the legacy class gate.
//
// ANTI-GOALS HONOURED HERE: no model name, no vendor, no "strong model", and — deliberately — no
// keyword or cue list mapping brief words to models or needs. The only vocabulary this file knows is the
// closed NEEDS set (owned by ./lane-create-args) and the verdict/origin tokens of the rule payload.
//
// jobKey GRAMMAR  is mirrored EXACTLY from packages/agent/brain/agent-memory-writing.js#routingJobKey
// (`class=<lane_class>[+shape=<work_shape>][+need=<need>]`) so a rule written by the home job matches the
// lane it was written about. CTM must not require Memda code (a CTM-lib → Memda-brain edge is a cycle),
// so the two-part string is re-derived here from the structured fields and the structured fields are what
// the matcher compares.

const crypto = require('node:crypto');
// The shared env-flags core — the ONE truthiness parser both projects delegate to. Required directly
// (rather than through lib/env-flags.js) so this file needs no edit outside its own ownership list; the
// core reads an unregistered name against the caller-supplied default, exactly as the ON-unless-'0'
// polarity this module pins.
const envFlags = require('../../../../tools/lib-env-flags-core');
// The create-time LEAD policy (role, not model). Pure, no I/O — this module only calls it.
const { leadPolicyFor } = require('../lane-policy/lead-policy');

// the two switches, ON in source unless the value is a falsy token (`'0'`, false/no/off).
const LANE_MODEL_RULES_FLAG = 'CTM_SA_LANE_MODEL_RULES';
const LANE_EXPLORE_FLAG = 'CTM_SA_LANE_EXPLORE';
// "a deterministic 1-in-5 share gets the delegate model: sha256(ticket_id)[0..8] mod 5 == 0".
const EXPLORE_ONE_IN = 5;
// the reason a rules-aware call records when the rule store could not be read (home unreachable).
const RULES_UNAVAILABLE_REASON = 'rules_unavailable';
// a rule for the same registry FAMILY but a different model VERSION is shown, never steered.
const RELATED_SOURCE = 'related';

/** True unless `CTM_SA_LANE_MODEL_RULES` is a falsy token. Default ON. */
function laneModelRulesEnabled() {
  return envFlags.boolFlag(LANE_MODEL_RULES_FLAG, true);
}

/** True unless `CTM_SA_LANE_EXPLORE` is a falsy token. Default ON. */
function laneExploreEnabled() {
  return envFlags.boolFlag(LANE_EXPLORE_FLAG, true);
}

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * the jobKey the lane's own facts spell, mirroring `packages/agent/brain/agent-memory-writing.js#routingJobKey`
 * EXACTLY — `class=<lane_class>`, then `+shape=<work_shape>` when a shape was claimed, then
 * `+need=<need>` when a need is keyed. `null`/absent members are simply not part of the key.
 * @param {{laneClass?:string|null, shape?:string|null, need?:string|null}} job
 * @returns {string}
 */
function routingJobKey({ laneClass = null, shape = null, need = null } = {}) {
  const parts = [];
  if (typeof laneClass === 'string' && laneClass) parts.push(`class=${laneClass}`);
  if (typeof shape === 'string' && shape) parts.push(`shape=${shape}`);
  if (typeof need === 'string' && need) parts.push(`need=${need}`);
  return parts.join('+');
}

/**
 * the deterministic exploration verdict for one ticket id — the first 8 hex chars of
 * `sha256(ticket_id)` read as a base-16 integer, modulo `oneIn` (default EXPLORE_ONE_IN). The SAME id
 * always answers the same way, and the share over many ids is 1/`oneIn`.
 * @param {string} ticketId
 * @param {number} [oneIn]
 * @returns {boolean}
 */
function exploreFor(ticketId, oneIn = EXPLORE_ONE_IN) {
  const id = String(ticketId === undefined || ticketId === null ? '' : ticketId);
  const n = Number.isSafeInteger(Number(oneIn)) && Number(oneIn) > 0 ? Number(oneIn) : EXPLORE_ONE_IN;
  const digest = crypto.createHash('sha256').update(id, 'utf8').digest('hex');
  return parseInt(digest.slice(0, 8), 16) % n === 0;
}

/** The verdict tokens a rule payload may carry. Anything else is not a rule this order acts on. */
const VERDICTS = Object.freeze(['fit', 'unfit', 'lacks']);
const ORIGINS = Object.freeze(['stated', 'capability', 'summarized']);

/** A rule's stable id: its own `id` when the read view supplied one, else its code-derived `key`. */
function ruleIdOf(rule) {
  const id = text(rule && rule.id);
  return id || text(rule && rule.key);
}

/**
 * A rule's job (its key's job segment) as structured fields — `rule.job` when the payload carries one,
 * else parsed out of its `key` (`…/class=design+need=web_research/unfit`). Parsing the key rather than
 * trusting a second copy is what keeps the match honest against a hand-built payload.
 */
function jobOfRule(rule) {
  if (!isPlainObject(rule)) return {};
  if (isPlainObject(rule.job)) return rule.job;
  const key = text(rule.key);
  const segment = key.split('/').find((part) => part.startsWith('class='));
  const job = {};
  for (const token of String(segment || '').split('+')) {
    const [name, ...rest] = token.split('=');
    const value = rest.join('=');
    if (name === 'class' && value) job.class = value;
    else if (name === 'shape' && value) job.shape = value;
    else if (name === 'need' && value) job.need = value;
  }
  return job;
}

/** The rule's `route`, from the payload or parsed out of a capability key (`routing/capability/<route>/…`). */
function routeOfRule(rule) {
  if (!isPlainObject(rule)) return '';
  const route = text(rule.route);
  if (route) return route;
  const key = text(rule.key);
  if (key.startsWith('routing/capability/')) return key.split('/')[2] || '';
  return '';
}

/** A rule's declared need — `rule.need`, else its job's `need`. */
function needOfRule(rule) {
  const direct = text(rule && (rule.need || rule.tool));
  if (direct) return direct;
  return text(jobOfRule(rule).need);
}

/**
 * does this rule's jobKey MATCH the lane's job? Broader rules cover narrower jobs, so
 * a rule matches when its class equals the lane's, its shape is absent or equal, and its need is absent
 * or DECLARED. A rule keyed on a need the lane did not declare never matches.
 */
function ruleMatchesJob(rule, job, declaredNeeds) {
  const ruleJob = jobOfRule(rule);
  const laneClass = text(job && job.laneClass);
  if (!ruleJob.class || !laneClass || ruleJob.class !== laneClass) return false;
  if (ruleJob.shape && ruleJob.shape !== text(job && job.shape)) return false;
  if (ruleJob.need && !(Array.isArray(declaredNeeds) ? declaredNeeds : []).includes(ruleJob.need)) return false;
  return true;
}

/** Only ACTIVE rules steer: a `disputed`/`retracted` rule stays visible and stops deciding. */
function isActive(rule) {
  const status = text(rule && rule.status);
  return !status || status === 'active';
}

/** The shape `model_choice.rules[]` records: `{id, key, origin, verdict, counts}`. */
function ruleRecord(rule, extra = {}) {
  return {
    id: ruleIdOf(rule),
    key: text(rule && rule.key),
    origin: text(rule && rule.origin),
    verdict: rule && rule.verdict === null ? null : text(rule && rule.verdict),
    counts: isPlainObject(rule && rule.counts) ? rule.counts : null,
    ...extra,
  };
}

/** The rules this order may act on: active, with a known origin and verdict. */
function steerableRules(rules) {
  return (Array.isArray(rules) ? rules : []).filter((rule) => isPlainObject(rule)
    && isActive(rule)
    && ORIGINS.includes(text(rule.origin))
    && (rule.verdict === null || rule.verdict === undefined || VERDICTS.includes(text(rule.verdict))));
}

/** The first active GLOBAL stated rule carrying the given `prefer` token, or null. */
function statedPreference(rules, prefer) {
  for (const rule of rules) {
    if (text(rule.origin) !== 'stated') continue;
    if (text(rule.prefer) !== prefer) continue;
    const scope = isPlainObject(rule.scope) ? rule.scope : { kind: 'global' };
    if (text(scope.kind) && text(scope.kind) !== 'global') continue;
    return rule;
  }
  return null;
}

/**
 * The first active stated rule SCOPED to this ticket that NAMES a model, or null. A
 * ticket-scoped stated rule IS a per-lane model request, so a rule that names no model cannot be
 * step 2's answer and falls through to the preference steps.
 */
function statedTicketRule(rules, ticketId) {
  const id = text(ticketId);
  if (!id) return null;
  for (const rule of rules) {
    if (text(rule.origin) !== 'stated') continue;
    if (!text(rule.model)) continue;
    const scope = isPlainObject(rule.scope) ? rule.scope : null;
    if (!scope || text(scope.kind) !== 'ticket' || text(scope.id) !== id) continue;
    return rule;
  }
  return null;
}

/** The first active capability `lacks` rule for the delegate's route whose need is declared (step 3). */
function capabilityRefusal(rules, delegateRoute, declaredNeeds) {
  const route = text(delegateRoute);
  if (!route) return null;
  for (const rule of rules) {
    if (text(rule.origin) !== 'capability' || text(rule.verdict) !== 'lacks') continue;
    if (routeOfRule(rule) !== route) continue;
    const need = needOfRule(rule);
    if (!need || !declaredNeeds.includes(need)) continue;
    return rule;
  }
  return null;
}

/**
 * The first active learned rule for ONE model and jobKey — `unfit` (step 4) and `fit` (step 5) read the
 * same shape. `verdict` is the token this call wants; a `lacks` capability rule is never a learned one.
 */
function learnedRule(rules, model, job, declaredNeeds, verdict) {
  const wanted = text(model);
  if (!wanted) return null;
  for (const rule of rules) {
    if (text(rule.origin) !== 'summarized') continue;
    if (text(rule.verdict) !== verdict) continue;
    if (text(rule.model) !== wanted) continue;
    if (!ruleMatchesJob(rule, job, declaredNeeds)) continue;
    return rule;
  }
  return null;
}

/**
 * the rules written for ANOTHER VERSION of the delegate's family — same family prefix
 * (`<family>-…`), different exact model id. They are reported as `related` (the Model: line shows them)
 * and NEVER steer.
 */
function relatedRules(rules, model) {
  const id = text(model);
  const family = id ? id.split('-')[0] : '';
  if (!family) return [];
  const out = [];
  for (const rule of rules) {
    if (text(rule.origin) !== 'summarized') continue;
    const ruleModel = text(rule.model);
    if (!ruleModel || ruleModel === id) continue;
    if (ruleModel.split('-')[0] !== family) continue;
    out.push(rule);
  }
  return out;
}

/**
 * "Selection order" — the ONE decision, given the gates' verdict, the TL default and the
 * pre-fetched rules. Pure and synchronous: every input is data the caller already holds.
 *
 * The RESULT is the decision's meaning, not a `model_choice` shape (the caller adds the tier's own
 * model/route). `tier` says which candidate won and mirrors the stored token (`economy` = the delegate
 * default, `default` = the TL staffing default); `source` is the closed provenance the ledger column
 * allows (`rule`|`stated`|`exploration`); `reason` is the one why-token the `Model:` line prints;
 * `refusals` is the evidence a refusal carries (the gate's own reason, or the deciding rule's id) and is
 * EMPTY when nothing refused the delegate; `model`/`route` name the model ONLY when a stated rule named
 * one (step 2) — otherwise the caller resolves the tier's own model.
 *
 * @param {{eligibility:{allowed:boolean,reason:string,delegate_default:object|null},
 *   fallback:object, rules:Array, needs:string[], jobKey:{laneClass:string,shape:string|null},
 *   ticketId:string, exploreOneIn?:number, explore?:boolean}} args
 * @returns {{tier:'economy'|'default', source:'rule'|'stated'|'exploration', reason:string,
 *   refusals:string[], rules:Array, related:Array, model:string|null, route:string|null}}
 */
function selectLaneModel(args = {}) {
  const eligibility = isPlainObject(args.eligibility) ? args.eligibility : { allowed: false, reason: 'lane_class_not_eligible' };
  const declaredNeeds = Array.isArray(args.needs) ? args.needs.filter((need) => typeof need === 'string' && need.trim()) : [];
  const jobKey = isPlainObject(args.jobKey) ? args.jobKey : {};
  const rules = steerableRules(args.rules);
  const decide = (tier, source, reason, extra = {}) => ({
    tier, source, reason, refusals: [], rules: [], related: [], model: null, route: null, ...extra,
  });

  // 1. gates Q2..Q5 (Q1 is deliberately NOT read here — it is the legacy fallback, not a gate). The
  // delegate is refused, so the TL default wins, and the gate's own reason is the why-token.
  if (eligibility.allowed !== true) {
    const reason = text(eligibility.reason) || 'lane_class_not_eligible';
    return decide('default', 'rule', reason, { refusals: [reason] });
  }

  // 2. a stated rule scoped to THIS ticket → its model (source 'stated'). A ticket-scoped stated rule is
  // a per-lane MODEL request, so it decides through the model it names.
  const ticketRule = statedTicketRule(rules, args.ticketId);
  if (ticketRule) {
    return decide('default', 'stated', text(ticketRule.reason) || 'owner_stated', {
      rules: [ruleRecord(ticketRule)], model: text(ticketRule.model) || null, route: text(ticketRule.route) || null,
    });
  }

  const delegate = isPlainObject(eligibility.delegate_default) ? eligibility.delegate_default : null;
  const delegateModel = text(delegate && delegate.model);
  const delegateRoute = text(delegate && delegate.route);

  // 3. a capability 'lacks' rule on the delegate's route for a DECLARED need → refuse delegate.
  const capability = capabilityRefusal(rules, delegateRoute, declaredNeeds);
  if (capability) {
    const reason = ruleIdOf(capability) || 'capability_lacks';
    return decide('default', 'rule', reason, { refusals: [reason], rules: [ruleRecord(capability)] });
  }

  // 4. a learned 'unfit' (delegate model, this jobKey) active → refuse delegate.
  const unfit = learnedRule(rules, delegateModel, jobKey, declaredNeeds, 'unfit');
  if (unfit) {
    const reason = ruleIdOf(unfit) || 'learned_unfit';
    return decide('default', 'rule', reason, { refusals: [reason], rules: [ruleRecord(unfit)] });
  }

  // 5. stated prefer:'delegate' (5a) OR a learned 'fit' (5b, delegate model, jobKey) active → delegate.
  const preferDelegate = statedPreference(rules, 'delegate');
  if (preferDelegate) {
    return decide('economy', 'stated', text(preferDelegate.reason) || 'owner_stated', { rules: [ruleRecord(preferDelegate)] });
  }
  // When the caller hands in a LEAD policy, step 5b (learned fit) and step 7 (exploration) are
  // REPLACED by the policy below (which runs after the stated prefer:'default' step). The learned
  // 'fit' read is skipped so a policy economy/strong lead is not shadowed by it; the stated steps 5a/6
  // still outrank the policy.
  const leadPolicyInput = isPlainObject(args.leadPolicy) ? args.leadPolicy : null;
  if (!leadPolicyInput) {
    const fit = learnedRule(rules, delegateModel, jobKey, declaredNeeds, 'fit');
    if (fit) {
      return decide('economy', 'rule', ruleIdOf(fit) || 'learned_fit', { rules: [ruleRecord(fit)] });
    }
  }

  // 6. stated prefer:'default' → tlDefault.
  const preferDefault = statedPreference(rules, 'default');
  if (preferDefault) {
    return decide('default', 'stated', text(preferDefault.reason) || 'owner_stated', { rules: [ruleRecord(preferDefault)] });
  }

  // 7. policy: the cell decides the LEAD (role, never a model). It replaces the exploration/legacy
  // step below. `source` is `policy`, `reason` is the basis the policy recorded.
  if (leadPolicyInput) {
    const policy = leadPolicyFor(leadPolicyInput);
    const tier = policy.lead === 'economy' ? 'economy' : 'default';
    return decide(tier, 'policy', policy.basis, { policy });
  }

  // 7 (legacy). no deciding rule → deterministic exploration (1-in-EXPLORE_ONE_IN), else the TL default.
  // same-family other-version rules are shown here (they never steer) on the same line.
  const related = relatedRules(rules, delegateModel).map((rule) => ruleRecord(rule, { verdict: 'related', source: RELATED_SOURCE }));
  if (args.explore !== false && exploreFor(args.ticketId, args.exploreOneIn)) {
    return decide('economy', 'exploration', 'exploration', { related });
  }
  // step 7 (legacy): a lane today's class gate already sends to the delegate (an eligible class, or a
  // bounded implementation work_shape) still qualifies when no rule decides.
  if (args.legacyQualifies === true) return decide('economy', 'rule', text(args.legacyReason) || 'lane_class_eligible', { related });
  return decide('default', 'rule', 'no_deciding_rule', { related });
}

/**
 * the rules for ONE lane, fetched through the EXISTING population read-through op
 * `agent_memory.recall {type:'routing'}` — as an INJECTED `deps.fetchRoutingRules` (a CTM-lib → Memda
 * edge would be a cycle, and this module holds no network client). The dep answers a bare rule ARRAY
 * or the historical `{ok:true, rules}` envelope. A missing dep, a throwing dep or a dep that
 * answers `{ok:false}` is `{ok:false, code:'rules_unavailable'}` — the caller then keeps the legacy
 * class gate and marks the choice.
 *
 * @param {object} deps the caller's deps bundle (may carry `fetchRoutingRules`)
 * @param {object} input the read the rule store needs (a session to scope the reach, the lane's needs)
 * @returns {Promise<{ok:true, rules:Array}|{ok:false, code:string, detail:string}>}
 */
async function fetchLaneRoutingRules(deps = {}, input = {}) {
  const fetchRules = deps && deps.fetchRoutingRules;
  if (typeof fetchRules !== 'function') {
    return { ok: false, code: RULES_UNAVAILABLE_REASON, detail: RULES_UNAVAILABLE_REASON };
  }
  try {
    // The injected dep answers EITHER a bare rule ARRAY (the production
    // `lib/program/economy-wiring.js#buildEconomyDeps` dep — it throws on failure rather than
    // returning a status) OR the historical `{ok:true, rules}` envelope. Both mean the same thing.
    const answer = await fetchRules({ type: 'routing', ...input });
    if (Array.isArray(answer)) return { ok: true, rules: answer };
    if (isPlainObject(answer) && answer.ok === true) {
      return { ok: true, rules: Array.isArray(answer.rules) ? answer.rules : [] };
    }
    // The envelope's own cause rides `detail`; the typed marker stays `code`.
    return { ok: false, code: RULES_UNAVAILABLE_REASON, detail: text(answer && answer.code) || 'read_failed' };
  } catch (error) {
    // expected: an unreachable home / a refused read is "no rules", which the caller reports typed.
    // The read's REAL cause (the client's own `error.code`, e.g. `transport`) rides `detail`,
    // so a routing-read outage is no longer flattened into a bare `rules_unavailable`.
    return { ok: false, code: RULES_UNAVAILABLE_REASON, detail: text(error && error.code) || 'threw' };
  }
}

module.exports = {
  LANE_MODEL_RULES_FLAG, LANE_EXPLORE_FLAG, EXPLORE_ONE_IN, RULES_UNAVAILABLE_REASON, RELATED_SOURCE,
  VERDICTS, ORIGINS,
  laneModelRulesEnabled, laneExploreEnabled,
  routingJobKey, exploreFor, jobOfRule, routeOfRule, needOfRule, ruleMatchesJob, ruleIdOf, ruleRecord,
  selectLaneModel, fetchLaneRoutingRules,
};
