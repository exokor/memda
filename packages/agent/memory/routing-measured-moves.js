'use strict';

// The MEASURED fold's
// MOVE — the one object an owner-visible state change turns into.
//
// THE RULE. "Every state change (into or out of `active`/`demoted`) is a move. It is sent to
// the EM through the cell-move route with kind:'measured'." So this module owns exactly one decision —
// "is this a deciding transition?" — and one record — the move and its kv notice. The wall keeps the
// fold's own bookkeeping (`applyMeasuredFold`) and the wire (`routing-rules.js#recordCellMoves`) apart.
//
// WHAT IT IS NOT. It authors nothing: the state, the preferred candidate and every number below
// are `packages/shared/routing-rule-compute.js#computeRule`'s output, read off the computed rule. It names no
// model, route or provider — a model id is a value that arrived in `rule.prefer`. It holds no
// copy of the state vocabulary: the two deciding states are the rule's own words, and the
// "no prior state yet" reading is `computeRule`'s own not-enough-data state, so a first activation is
// reported as `insufficient -> active` exactly as the worked example does.

/** The two states whose ENTRY or EXIT is a move the owner must see. */
const DECIDING_STATES = Object.freeze(['active', 'demoted']);

/**
 * The `from` of a rule the store holds no state for yet. It is `computeRule`'s own "not enough data
 * to move" state (`insufficient`), not an invented sentinel: a brand-new activation therefore reads
 * `insufficient -> active`, which is the same sentence the fold's own text uses for the same data.
 */
const NO_PRIOR_STATE = 'insufficient';

/** The move kind on the wire (`kind:'measured'`). */
const MEASURED_MOVE_KIND = 'measured';

/** True for a non-empty, trimmed string. */
function _text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/** True when `state` is one of the two deciding states. */
function isDecidingState(state) {
  return DECIDING_STATES.includes(_text(state));
}

/**
 * Is the `from -> to` transition one the owner must be told about? A transition INTO or OUT OF
 * `active`/`demoted` is; every other pair (e.g. `insufficient -> inconclusive`, or no change at all) is
 * not, and sends nothing.
 */
function isDecidingTransition(from, to) {
  const a = _text(from);
  const b = _text(to);
  if (!a || !b || a === b) return false;
  return isDecidingState(a) || isDecidingState(b);
}

/** The two references name the same candidate (model + route — `computeRule`'s own identity). */
function _sameRef(a, b) {
  if (!a || !b) return false;
  return _text(a.model) === _text(b.model) && (_text(a.route) || '') === (_text(b.route) || '');
}

/** The computed candidate `ref` names, or null. */
function _candidateOf(rule, ref) {
  if (!ref) return null;
  const candidates = Array.isArray(rule && rule.candidates) ? rule.candidates : [];
  return candidates.find((cand) => _sameRef(cand, ref)) || null;
}

/** The candidate's own primary-metric reading, or null when the metric carries none. */
function _pNonInferiorOfCandidate(cand) {
  const primary = cand && cand.metrics && cand.primaryId ? cand.metrics[cand.primaryId] : null;
  const value = primary ? primary.pNonInferior : null;
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * The non-inferiority reading that explains the move — P(non-inferior) of the PREFERRED
 * candidate, or, when the preference IS the incumbent (a demotion, or a move off a rule), the best
 * challenger's. The numbers come off the computed rule; nothing is re-derived.
 */
function pNonInferiorOf(rule) {
  const prefer = rule && rule.prefer ? rule.prefer : null;
  const incumbent = rule && rule.incumbent ? rule.incumbent : null;
  const preferred = _candidateOf(rule, prefer);
  if (preferred && !_sameRef(prefer, incumbent)) return _pNonInferiorOfCandidate(preferred);
  const challengers = (Array.isArray(rule && rule.candidates) ? rule.candidates : [])
    .filter((cand) => !_sameRef(cand, incumbent))
    .map(_pNonInferiorOfCandidate)
    .filter((value) => value !== null);
  return challengers.length ? Math.max(...challengers) : null;
}

/**
 * The cost ratio of the preferred candidate over the incumbent, to 2 dp — the same
 * reading CTM's `bin/routing-evidence.js rules` prints. `null` when the preference IS the incumbent, or
 * when either mean is missing (never a fabricated `0`).
 */
function costRatioOf(rule) {
  const prefer = rule && rule.prefer ? rule.prefer : null;
  const incumbent = rule && rule.incumbent ? rule.incumbent : null;
  if (!prefer || !incumbent || _sameRef(prefer, incumbent)) return null;
  const preferCand = _candidateOf(rule, prefer);
  const incumbentCand = _candidateOf(rule, incumbent);
  const preferUsd = preferCand ? preferCand.usd : null;
  const incumbentUsd = incumbentCand ? incumbentCand.usd : null;
  if (!Number.isFinite(preferUsd) || !Number.isFinite(incumbentUsd) || incumbentUsd === 0) return null;
  return Math.round((preferUsd / incumbentUsd) * 100) / 100;
}

/**
 * The ONE move a folded rule produced, or `null` when the transition is not
 * the rule's. PURE — the same rule and the same prior state always give the same move.
 *
 * @param {{key:string, role:string, job:string, conditionKey:string, priorState?:string|null,
 *          rule:object, counts?:object|null}} args `priorState` is the state the store held BEFORE this
 *   fold (`null`/absent for a key the store holds no row for).
 * @returns {{kind:string, key:string, role:string, job:string, condition:string, from:string, to:string,
 *   prefer:string|null, incumbent:object|null, pNonInferior:number|null, n_judgeable:number,
 *   cost_ratio:number|null}|null}
 */
function measuredMoveOf({ key, role, job, conditionKey, priorState = null, rule = null, counts = null } = {}) {
  const ruleKey = _text(key);
  const to = _text(rule && rule.state);
  if (!ruleKey || !to) return null;
  const from = _text(priorState) || NO_PRIOR_STATE;
  if (!isDecidingTransition(from, to)) return null;
  const prefer = rule.prefer && _text(rule.prefer.model) ? _text(rule.prefer.model) : null;
  const incumbent = rule.incumbent && _text(rule.incumbent.model)
    ? { model: _text(rule.incumbent.model), route: _text(rule.incumbent.route) || '' }
    : null;
  const n = counts && Number.isFinite(Number(counts.n)) ? Number(counts.n) : 0;
  return {
    kind: MEASURED_MOVE_KIND,
    key: ruleKey,
    role: _text(role),
    job: _text(job),
    condition: _text(conditionKey),
    from,
    to,
    // The model id is a DATA value off the computed rule: this module knows no vocabulary.
    prefer,
    incumbent,
    pNonInferior: pNonInferiorOf(rule),
    n_judgeable: n,
    cost_ratio: costRatioOf(rule),
  };
}

/**
 * The kv-checkpoint reading of one measured move (the sibling of `cellMoveNotice`): the run record's own
 * line for the moved rule. The EM message the move becomes is CTM's (`lib/api/lead-policy-cell-moves.js`
 * — its own message template), so the two do not share a template that could drift.
 */
function measuredMoveNotice(move) {
  const p = move.pNonInferior === null || move.pNonInferior === undefined ? '-' : Number(move.pNonInferior).toFixed(2);
  const cost = move.cost_ratio === null || move.cost_ratio === undefined ? '-' : `x${Number(move.cost_ratio).toFixed(2)}`;
  return {
    kind: MEASURED_MOVE_KIND,
    key: move.key,
    role: move.role,
    job: move.job,
    condition: move.condition,
    from: move.from,
    to: move.to,
    prefer: move.prefer,
    incumbent: move.incumbent,
    p_non_inferior: move.pNonInferior,
    n_judgeable: move.n_judgeable,
    cost_ratio: move.cost_ratio,
    text: `${move.from} → ${move.to}: measured rule ${move.key} — n=${move.n_judgeable}, P(NI) ${p}, cost ${cost}.`,
  };
}

module.exports = {
  DECIDING_STATES,
  NO_PRIOR_STATE,
  MEASURED_MOVE_KIND,
  isDecidingState,
  isDecidingTransition,
  pNonInferiorOf,
  costRatioOf,
  measuredMoveOf,
  measuredMoveNotice,
};
