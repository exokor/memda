'use strict';

// The MEASURED launch rung, kept out of worker-delegate-args.js so that the resolver
// stays a pure, brain-free fold. This module owns the three facts the rung needs and nothing else:
//
//   1. the routing_job INPUT's shape (the closed role/job/condition enums), validated
//      here so a malformed one is a WARNING on the result, never a throw;
//   2. which STORED measured rule the job names — one read of the ACTIVE notes, keyed by
//      `routingMeasuredKey` (the same code-derived identity the store writes under);
//   3. the rule applies ONLY against the incumbent it was measured against. The caller hands
//      in the ladder's would-be winner (the fold WITHOUT the rung) and the servability check it
//      already uses for every stored pick, so a stale rule — an incumbent the owner has since
//      changed, or a preference this machine cannot serve — is SKIPPED with its reason, never
//      silently applied.
//
// The module holds no model, route or provider name: every value it reports comes from the
// stored rule or from the caller's own listing.

const { boolFlag } = require('../lib/env-flags');
const { routingMeasuredKey } = require('../brain/agent-memory-writing');
const { vendorDefaultFor, foldDelegateLadder } = require('./delegate-vendor-default');

// `routing_job: { role, job, condition }` — the study ROLES a measured rule can exist for.
// `lead` is deliberately absent: the lead's own routing is selectLaneModel's, not the delegate
// ladder's; origin:'measured' notes stay out of it.
const MEASURED_RUNG_ROLES = Object.freeze(['worker', 'reviewer']);

/** The rung's own flag — default ON, `MEMDA_MEASURED_ROUTING=0` is today's ladder. */
function measuredRungEnabled() {
  return boolFlag('MEMDA_MEASURED_ROUTING', true);
}

/** A non-empty trimmed string, or null. */
function _text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * Validate the call's `routing_job` against the closed enums. A missing/absent member, an
 * unknown role, or a non-string job/condition is `{ok:false}` — the caller IGNORES the input and
 * says so in `routing_job_warning`; it never throws and never guesses a role.
 * @param {unknown} raw
 * @returns {{ok:true, role:string, job:string, condition:string} | {ok:false, reason:string}}
 */
function normaliseRoutingJob(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, reason: 'routing_job_invalid' };
  const role = _text(raw.role);
  if (!role || !MEASURED_RUNG_ROLES.includes(role)) return { ok: false, reason: 'routing_job_role_invalid' };
  const job = _text(raw.job);
  if (!job) return { ok: false, reason: 'routing_job_job_invalid' };
  const condition = _text(raw.condition);
  if (!condition) return { ok: false, reason: 'routing_job_condition_invalid' };
  // A member that cannot be a `/`-joined KEY part (whitespace, `..`) names no stored rule, so it is
  // malformed input rather than a lookup that happens to miss -- reuse the store's OWN key rule
  // (`routingMeasuredKey`) so the two can never disagree about what is keyable.
  if (!routingMeasuredKey({ role, job, conditionKey: condition })) return { ok: false, reason: 'routing_job_invalid' };
  return { ok: true, role, job, condition };
}

/** The route in the caller's listing that serves `model` for `agent`, or null. */
function routeServingModel(listing, model, agent) {
  const rows = listing && Array.isArray(listing.routes) ? listing.routes : [];
  const row = rows.find((r) => r && Array.isArray(r.models) && r.models.includes(model)
    && (!Array.isArray(r.agents) || r.agents.length === 0 || r.agents.includes(agent)));
  return row ? row.route : null;
}

/**
 * Resolve the rule's `prefer` (a model id) into the rung VALUE `{key, model, route_id, lane}`
 * the fold inserts — the same two shapes a stored pick resolves to: a model the listing serves for
 * this agent becomes a ROUTED rung on that route; a model the listing does not carry is only
 * launchable when it IS this agent's own vendor default (the bottom rung's literal), which is a
 * NATIVE rung. Anything else is unservable.
 * @returns {{lane:'routed', model:string, route_id:string} | {lane:'native', model:string, route_id:string} | null}
 */
function resolvePreferRung({ prefer, agent, listing }) {
  const model = _text(prefer);
  if (!model) return null;
  const route = routeServingModel(listing, model, agent);
  if (route) return { lane: 'routed', model, route_id: route };
  const vendor = vendorDefaultFor(agent);
  if (vendor && vendor.lane === 'native' && vendor.model === model) return { lane: 'native', model, route_id: '' };
  return null;
}

/**
 * The ACTIVE measured rule this launch names, resolved to a rung value — or the reason
 * it must be skipped.
 *
 * The caller passes the pieces (never a live brain): `listActiveNotes({statuses})` is the store's
 * existing read bound to the caller's one brain handle, `wouldBe` is the fold WITHOUT the rung
 * (the would-be winner), and `servable` is the resolver's existing champion-servability check.
 *
 * @param {{routingJob:{role:string,job:string,condition:string}, wouldBe:{model?:string}|object,
 *   listing:object, agent:string, listActiveNotes:Function, servable:Function}} input
 * @returns {{measured:object|null, rule:{key:string, applied:boolean, skip_reason:string|null}|null}}
 *   `rule` is the decision-record fact; `measured` is the rung value, present only
 *   when the rule actually applies.
 */
function resolveMeasuredRung({ routingJob, wouldBe, listing, agent, listActiveNotes, servable }) {
  const key = routingMeasuredKey({ role: routingJob.role, job: routingJob.job, conditionKey: routingJob.condition });
  if (!key) return { measured: null, rule: null };
  let notes = [];
  try {
    const read = typeof listActiveNotes === 'function' ? listActiveNotes({ statuses: ['active'] }) : null;
    notes = read && Array.isArray(read.notes) ? read.notes : [];
  } catch {
    // expected: an unreadable rule store is "no rule" -- the ladder resolves exactly as it does
    // with no measurements at all, never a failed launch.
    notes = [];
  }
  const note = notes.find((n) => n && n.key === key) || null;
  // Only an ACTIVE rule may change a pick. A stored row that is disputed/retracted is not
  // even a candidate, and a row whose measured STATE is not 'active' is skipped untouched.
  if (!note || note.status !== 'active') return { measured: null, rule: null };
  if (note.verdict !== 'active') return { measured: null, rule: null };
  // The rule was measured against ONE incumbent. If the ladder's own pick has moved off it,
  // applying the rule would silently overrule the owner's newer choice.
  const incumbent = note.incumbent && _text(note.incumbent.model) ? _text(note.incumbent.model) : '';
  const winnerModel = wouldBe && typeof wouldBe.model === 'string' ? wouldBe.model : '';
  if (incumbent !== winnerModel) {
    return { measured: null, rule: { key, applied: false, skip_reason: 'incumbent_changed' } };
  }
  const rung = resolvePreferRung({ prefer: note.prefer, agent, listing });
  if (!rung) return { measured: null, rule: { key, applied: false, skip_reason: 'unservable' } };
  const ok = typeof servable === 'function'
    ? servable({ champion: { route: rung.route_id, model: rung.model } })
    : true;
  if (!ok) return { measured: null, rule: { key, applied: false, skip_reason: 'unservable' } };
  return { measured: { key, model: rung.model, route_id: rung.route_id, lane: rung.lane }, rule: { key, applied: true, skip_reason: null } };
}

/**
 * The launch's own `routing_job` member, normalised ONCE. A missing/absent job answers
 * `{job:null, warning:null}` (nothing to report); a malformed one answers `{job:null, warning:<reason>}`
 * so the caller IGNORES it and REPORTS the reason as `routing_job_warning` -- never a throw, never a
 * guessed role. The single source both the delegate resolver and the HTTP read share.
 * @param {unknown} raw  the caller's `routing_job` value (already JSON-parsed where it arrived as text)
 * @returns {{job:{role:string,job:string,condition:string}|null, warning:string|null}}
 */
function routingJobOf(raw) {
  if (raw === undefined || raw === null) return { job: null, warning: null };
  const job = normaliseRoutingJob(raw);
  return job.ok ? { job, warning: null } : { job: null, warning: job.reason };
}

/**
 * The measured rung for ONE launch, resolved the SAME way for every caller (the MCP
 * delegate resolver and CTM's `GET /api/models/delegate-prefs` read). Normalises the job,
 * honours the flag, reads the ACTIVE notes through the caller's own brain handle, and resolves the
 * rule against the ladder's WOULD-BE winner (the fold WITHOUT the rung) -- never a second copy of
 * the comparison above or the `prefer` resolution.
 *
 * The caller injects every ambient fact (`prefs`, `listing`, `listActiveNotes`, `servable`), so this
 * module stays brain-free and the two callers can never fold different champions.
 * @param {{routingJobRaw:unknown, prefs:object, agent:string, listing:object,
 *   listActiveNotes?:Function|null, servable?:Function|null}} input
 * @returns {{measured:object|null, rule:{key:string,applied:boolean,skip_reason:string|null}|null,
 *   warning:string|null}}
 */
function measuredRungForLaunch({ routingJobRaw, prefs, agent, listing, listActiveNotes, servable } = {}) {
  const { job, warning } = routingJobOf(routingJobRaw);
  if (!job || !measuredRungEnabled()) return { measured: null, rule: null, warning };
  if (typeof listActiveNotes !== 'function') return { measured: null, rule: null, warning };
  const wouldBe = foldDelegateLadder(prefs, agent).effective;
  const { measured, rule } = resolveMeasuredRung({ routingJob: job, wouldBe, listing, agent, listActiveNotes, servable });
  return { measured, rule, warning };
}

module.exports = {
  MEASURED_RUNG_ROLES,
  measuredRungEnabled,
  normaliseRoutingJob,
  routeServingModel,
  resolvePreferRung,
  resolveMeasuredRung,
  routingJobOf,
  measuredRungForLaunch,
};
