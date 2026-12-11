'use strict';

// The delegate route decision record:
// the champion is the folded ladder result -- the stored pick -- and there
// is NO sampler and NO picker in this round: every routed launch writes exactly ONE
// `delegate_route_decisions` row saying which pair won (`champion`, the stored pick, or `override`,
// the route/model the lead named) and why. The stats query is `readDelegateStats`
// (lib/helper-rules/store.js) — imported, never re-implemented.
//
// Kept free of constants, rng and model-id literals: every model name that can appear here
// arrives as an argument from the caller's listing.

const { randomUUID } = require('node:crypto');
const { readDelegateStats } = require('../lib/helper-rules/store');

/** A pair normalised for the record: both halves are strings ('' when the call had none). */
function _pair(pair) {
  const p = pair && typeof pair === 'object' ? pair : {};
  return {
    route: p.route == null ? '' : String(p.route),
    model: p.model == null ? '' : String(p.model),
  };
}

/**
 * The decision, pure and total. `explicit` is the caller's own fact — it named a route or a
 * model — which is exactly the fact the resolver already encodes as `source: 'explicit'`; the
 * champion is the folded ladder pair and `chosen` is the pair that actually won.
 *
 * `chosen.reason` from the identity tier ('pinned', 'pinned:model', 'auto-failover-from:x', …) is
 * never dropped: it moves into the parenthetical, so the sentence always STARTS with champion or
 * override and the identity-tier wording is still readable.
 *
 * A launch that
 * carried a `routing_job` also reports the measured RULE it consulted. When the rule's rung WON, the
 * record's `source` is `'rule'` and `reason` is the rule key; when the rule was consulted but SKIPPED
 * (`incumbent_changed`, or an unservable preference) the source stays the actual winner and the
 * reason reads `skip:<skip_reason>:<key>`, so the skip is as visible as the application.
 *
 * @param {{task?:object, harness?:string, champion?:{route?:string|null, model?:string|null},
 *          chosen?:{route?:string|null, model?:string|null, reason?:string}, explicit?:boolean,
 *          routeReason?:string, rule?:{key?:string, applied?:boolean, skip_reason?:string|null}|null}} [input]
 * @returns {{source:'champion'|'override'|'rule', reason:string, chosen_reason:string,
 *            champion:{route:string, model:string}, chosen:{route:string, model:string}}}
 */
function decideRouteRecord({ champion, chosen, explicit, routeReason, rule } = {}) {
  const entry = rule && typeof rule === 'object' && typeof rule.key === 'string' && rule.key ? rule : null;
  let source = explicit ? 'override' : 'champion';
  let reason = explicit ? (routeReason || 'override') : '';
  if (entry && entry.applied === true) {
    source = 'rule';
    reason = entry.key;
  } else if (entry && typeof entry.skip_reason === 'string' && entry.skip_reason) {
    reason = `skip:${entry.skip_reason}:${entry.key}`;
  }
  const pair = _pair(chosen);
  const existing = chosen && typeof chosen.reason === 'string' ? chosen.reason : '';
  return {
    source,
    reason,
    chosen_reason: `${existing ? `${source} (${existing})` : source}: ${pair.route}:${pair.model}`,
    champion: _pair(champion),
    chosen: pair,
  };
}

/**
 * One `delegate_route_decisions` row. Never throws into the caller — a decision row is
 * telemetry, so a brain outage or a refused CHECK must not fail a launch.
 * @param {object} d brain handle (read-write)
 * @param {{workerId?:string|null, taskClass?:string, harness?:string, champion?:object,
 *          chosen?:object, source?:string, reason?:string, stats?:Array}} input
 * @returns {{id:string} | {id:null, error:string}}
 */
function recordRouteDecision(d, { workerId, taskClass, harness, champion, chosen, source, reason, stats } = {}) {
  try {
    const id = randomUUID();
    const winner = _pair(champion);
    const pick = _pair(chosen);
    d.prepare(`INSERT INTO delegate_route_decisions
        (id, worker_id, task_class, harness, champion_route, champion_model,
         chosen_route, chosen_model, source, reason, inputs_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id,
      workerId == null || workerId === '' ? null : String(workerId),
      String(taskClass == null ? '' : taskClass),
      String(harness == null ? '' : harness),
      winner.route, winner.model, pick.route, pick.model,
      source,
      typeof reason === 'string' ? reason : '',
      JSON.stringify({ candidates: Array.isArray(stats) ? stats : [] }),
    );
    return { id };
  } catch (error) {
    // REPORT: the row is never on the launch's critical path -- the caller gets the reason, not a throw
    return { id: null, error: error && error.message ? error.message : String(error) };
  }
}

/**
 * One stats read, guarded: `readDelegateStats` already swallows its own SQL errors, and this
 * adds the "no usable handle / module blew up" case, so a launch never fails on a missing stat.
 * Both vocabularies are forwarded: `agent` is the column's ('claude' | 'codex' | 'dsh') and
 * `harness` the caller's alias; the store's lib/harness-agent.js map is the one place that
 * reconciles them.
 * @param {object} d brain handle (any)
 * @param {{agent?:string, harness?:string, taskClass?:string}} [input]
 * @returns {Array<object>} the candidates array, or [] on any error
 */
function readStatsSafe(d, { agent, harness, taskClass } = {}) {
  try {
    const rows = readDelegateStats(d, { agent, harness, task_class: taskClass });
    return Array.isArray(rows) ? rows : [];
  } catch {
    // expected: a decision record without stats is still a decision record -- never a throw
    return [];
  }
}

/**
 * Fire-and-forget the decision record and hand back the MCP result's `route_decision`
 * (`{ source, reason }`). The write rides the brain-write seam (`helperRulesRecordRouteDecision`,
 * registered in loops/brain-write.js), so it reaches the owner process exactly like the outcome
 * row does; a brain outage warns nowhere and never fails the launch.
 * `agent` is what the stats filter needs; `harness` is still what the row's harness column
 * records, so both travel and neither is derived from the other here.
 * @param {{brainWrite:Function, readDb:Function, decision:object, workerId?:string|null,
 *          taskClass?:string, agent?:string, harness?:string}} input
 * @returns {{source:string, reason:string}}
 */
function emitRouteDecision({ brainWrite, readDb, decision, workerId, taskClass, agent, harness }) {
  const record = decision && typeof decision === 'object' ? decision : {};
  // A measured-rung win is its own source; every other non-override stays 'champion'.
  const source = record.source === 'override' ? 'override' : (record.source === 'rule' ? 'rule' : 'champion');
  const reason = typeof record.reason === 'string' ? record.reason : '';
  try {
    const stats = readStatsSafe(typeof readDb === 'function' ? readDb() : null, { agent, harness, taskClass });
    Promise.resolve(brainWrite('helperRulesRecordRouteDecision', {
      workerId: workerId == null ? null : workerId,
      taskClass,
      harness,
      champion: record.champion || null,
      chosen: record.chosen || null,
      source,
      reason,
      stats,
    })).catch(() => { /* expected: the decision row is telemetry -- never an unhandled rejection */ });
  } catch {
    // expected: no writable brain / no readable handle -- the launch keeps its own outcome
  }
  return { source, reason };
}

module.exports = { decideRouteRecord, recordRouteDecision, readStatsSafe, emitRouteDecision };
