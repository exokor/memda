'use strict';

// (packages/agent/): the PURE,
// leaf-side bounds for the two things that move across the recall seam —
//   * the conversation tail the hook sends, re-bounded to MEMORY_CONTEXT_MAX_CHARS; and
//   * The planner's own telemetry Memda's recall result now carries (`observation.plan_outcome`,
//     `observation.planner_ms` and the top-level `shadow_ids`), which CTM must admit with bounds and
//     otherwise DROP — never default, never pattern-match through, never invent.
//
// It imports nothing: no db, no env-flags, no CTM hub module. The broker (at its 1500-line cap) keeps
// only call sites; this module is where a hostile value is bounded or refused.

const PLAN_OUTCOMES = Object.freeze([
  'planned', 'declined', 'fallback_timeout', 'fallback_error', 'fallback_parse',
  'planner_unavailable', 'planner_off',
]);
const PLAN_OUTCOME_SET = new Set(PLAN_OUTCOMES);
const MAX_PLANNER_MS = 60000;
const MAX_SHADOW_IDS = 5;
const MAX_SHADOW_ID_CHARS = 64;
const MEMORY_CONTEXT_MAX_CHARS = 4000;
// (packages/agent/): the verifier's
// per-note labels Memda's recall result now carries top-level (`verifier_labels`, one {id, label} per
// SHOWN candidate, in display order). Bounded at CTM's write boundary exactly like `shadow_ids`: a value
// CTM cannot prove is refused WHOLE (never a partial read, never coerced), so the ledger stores only
// well-shaped labels. `MAX_VERIFIER_LABELS` is the store's own `MAX_NOTES` cap; the verifier's card is
// smaller (`VERIFIER_CARD_SIZE` = 10) and its own producer already caps the list well under this.
const MAX_VERIFIER_LABELS = 20;
const MAX_VERIFIER_ID_CHARS = 64;
const MAX_VERIFIER_LABEL_CHARS = 32;
// The provider's own per-turn key, the ONE stable id the holdout hashes. Bounded like
// every other crossing value; the wire argument is simply absent when it is missing or over-long.
const MAX_PROMPT_ID_CHARS = 128;

// One of the closed PLAN_OUTCOMES, or undefined — a near-miss string is refused, never coerced.
function boundedPlanOutcome(value) {
  return typeof value === 'string' && PLAN_OUTCOME_SET.has(value) ? value : undefined;
}

// A non-negative integer of at most MAX_PLANNER_MS, or undefined — a float, a numeric string, NaN or an
// out-of-range value is refused, never rounded or clamped.
function boundedPlannerMs(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_PLANNER_MS ? value : undefined;
}

// (packages/agent/): the
// recall result's stage timing, candidate count and empty reason the tools layer now puts INSIDE its
// `observation` — the fields the v76 ledger had no column for. CTM admits each with the SAME bound the
// planner fields get and DROPS anything it cannot prove, never defaults and never pattern-matches a
// near-miss through:
//   * `retrieval_ms` / `verifier_ms` — a stage's wall time, an integer in [0, 60000] (or NULL = not
//     measured: an old row, or a stage that did not run);
//   * `candidate_count` — the notes that ENTERED the verifier (before the cap), an integer in the same
//     range (or NULL);
//   * `empty_reason` — a literal of the CLOSED recall reason vocabulary below, or NULL on a delivered
//     row. This is a CTM-side COPY of the agent's own export: the CTM test (`packages/ctm/tests/
//     memory-injections-plan.test.js`) and the agent test (`packages/agent/tests/memory-stage-timing.test.js`)
//     each pin their copy to the SAME six literals, so a vocabulary change on either side fails a test
//     instead of drifting silently.
// Kept as a bare leaf (no cross-package import) exactly like the rest of this file.
const EMPTY_REASONS = Object.freeze([
  'planner_declined', 'verifier_withheld', 'no_candidates', 'no_signal_terms', 'budget_omitted', 'candidates_withheld',
]);
const EMPTY_REASON_SET = new Set(EMPTY_REASONS);

// A non-negative integer of at most MAX_PLANNER_MS (the same 60000 bound), or undefined — a float, a
// numeric string, NaN or an out-of-range value is refused, never rounded or clamped.
function boundedStageMs(value) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_PLANNER_MS ? value : undefined;
}

// One of the closed EMPTY_REASONS, or undefined — a near-miss/absent/non-string value is refused, never
// coerced. NULL on the wire (undefined here) is the delivered-row case and the honest unknown alike.
function boundedEmptyReason(value) {
  return typeof value === 'string' && EMPTY_REASON_SET.has(value) ? value : undefined;
}

// At most MAX_SHADOW_IDS distinct, non-empty strings of at most MAX_SHADOW_ID_CHARS, in producer order.
// Malformed entries are dropped WHOLE (never truncated into a different id); an empty result is undefined
// — a list with nothing admissible is no list at all.
function boundedShadowIds(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const out = [];
  for (const id of value) {
    if (out.length >= MAX_SHADOW_IDS) break;
    if (typeof id !== 'string' || !id || id.length > MAX_SHADOW_ID_CHARS) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length ? out : undefined;
}

// The planner fields an observation may carry, each OMITTED when absent/malformed (never defaulted), so
// an observation that carried only counts is byte-identical to before.
function boundedPlanFields(raw) {
  const out = {};
  const outcome = boundedPlanOutcome(raw.plan_outcome);
  const ms = boundedPlannerMs(raw.planner_ms);
  if (outcome !== undefined) out.plan_outcome = outcome;
  if (ms !== undefined) out.planner_ms = ms;
  return out;
}

// The stage timing / candidate count / empty reason an observation may carry, each OMITTED
// when absent/malformed — so an earlier payload (or a record that measured nothing) stays byte-identical.
function boundedStageFields(raw) {
  const out = {};
  const retrievalMs = boundedStageMs(raw.retrieval_ms);
  const verifierMs = boundedStageMs(raw.verifier_ms);
  const candidateCount = boundedStageMs(raw.candidate_count);
  const emptyReason = boundedEmptyReason(raw.empty_reason);
  if (retrievalMs !== undefined) out.retrieval_ms = retrievalMs;
  if (verifierMs !== undefined) out.verifier_ms = verifierMs;
  if (candidateCount !== undefined) out.candidate_count = candidateCount;
  if (emptyReason !== undefined) out.empty_reason = emptyReason;
  return out;
}

// boundedObservation's return: fold the telemetry the producer put INSIDE the observation into the
// already-bounded object. An absent/malformed value is OMITTED (never defaulted), so an observation
// that carried only counts is byte-identical to before, and one that carried nothing valid still lands on
// the same `null` honest-unknown. It admits the stage fields on the same rule.
function withObservationPlan(out, raw, known) {
  const plan = boundedPlanFields(raw);
  const stage = boundedStageFields(raw);
  if (!Object.keys(plan).length && !Object.keys(stage).length) return known > 0 ? out : null;
  return { ...out, ...plan, ...stage };
}

// The recall result's own top-level `shadow_ids`, bounded; `{}` when there is nothing to
// carry, so the normalized result stays byte-identical to the pre-feature one.
function shadowFields(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const ids = boundedShadowIds(payload.shadow_ids);
  return ids === undefined ? {} : { shadow_ids: ids };
}

// The per-note verifier labels, or undefined — a non-array is refused WHOLE, and a single
// malformed entry (a non-object, an empty/over-long id or label) refuses the WHOLE list, so a hostile
// payload can never smuggle a partial card through. An EMPTY array is a VALID, non-null answer: a verdict
// ran and labelled nothing (a fail-closed turn), which the ledger keeps DISTINCT from "no verdict ran"
// (undefined -> NULL). Lengths are the bounded wire values, never the note text.
function boundedVerifierLabels(value) {
  if (!Array.isArray(value)) return undefined;
  if (value.length > MAX_VERIFIER_LABELS) return undefined;
  const out = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return undefined;
    const id = entry.id;
    const label = entry.label;
    if (typeof id !== 'string' || !id || id.length > MAX_VERIFIER_ID_CHARS) return undefined;
    if (typeof label !== 'string' || !label || label.length > MAX_VERIFIER_LABEL_CHARS) return undefined;
    out.push({ id, label });
  }
  return out;
}

// The recall result's own top-level `verifier_labels`, bounded; `{}` when there is nothing to carry, so
// the normalized result stays byte-identical to the pre-feature one (an absent list is simply not spread,
// and the ledger column stays NULL).
function verifierLabelFields(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const labels = boundedVerifierLabels(payload.verifier_labels);
  return labels === undefined ? {} : { verifier_labels: labels };
}

// The conversation tail, re-bounded to the measured cap, NEWEST kept; undefined for a
// non-string/empty value, so the recall argument `context_tail` is simply absent.
function boundContextTail(value) {
  if (typeof value !== 'string' || !value) return undefined;
  return value.length > MEMORY_CONTEXT_MAX_CHARS ? value.slice(value.length - MEMORY_CONTEXT_MAX_CHARS) : value;
}

// A non-empty string of at most MAX_PROMPT_ID_CHARS, or undefined — an over-long or non-string value is
// refused, never truncated into a different turn key. The recall call forwards it ONLY to the recall
// arguments (the holdout's input); it never rides an audited payload, a diagnostic or a log line.
function boundedPromptId(value) {
  return typeof value === 'string' && value && value.length <= MAX_PROMPT_ID_CHARS ? value : undefined;
}

// The per-note RETRIEVAL provenance Memda's
// recall result now carries (`note.recall_provenance`), re-bounded at CTM's write boundary. The three
// fields are the closed leg, the planner-query INDEX and the 1-based search position — never the query
// TEXT (the ledger's own v76/v85/v87 rule: ids, counts, closed codes and times only; the query index is
// what lets a reader JOIN the row back to the planner's own per-turn query list).
// `session_artifacts`: a candidate read from the CALLER's own session_artifacts ledger rather
// than from the brain store — its own closed leg literal, so the ledger row says which source produced
// the note. The three brain legs are unchanged.
const RECALL_LEGS = Object.freeze(['planned', 'lexical', 'standing', 'session_artifacts']);
const RECALL_LEG_SET = new Set(RECALL_LEGS);

// ONE provenance entry: the three bounded fields, each NULL when it is missing or out of its own domain.
// A non-object entry, or one whose every field is refused, is null — an unmeasured provenance is never
// invented. A field a future caller grows beyond these three (a `query`, a text) is simply NOT read.
function boundedRecallEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  const leg = typeof entry.leg === 'string' && RECALL_LEG_SET.has(entry.leg) ? entry.leg : null;
  const queryIndex = Number.isInteger(entry.query_index) && entry.query_index >= 0 ? entry.query_index : null;
  const queryRank = Number.isInteger(entry.query_rank) && entry.query_rank >= 1 ? entry.query_rank : null;
  if (leg === null && queryIndex === null && queryRank === null) return null;
  return { leg, query_index: queryIndex, query_rank: queryRank };
}

// The per-note provenance list, POSITION-PRESERVING (index i describes note i), or undefined for a
// non-array — so the store can align it with the id list exactly as it does ranks/scores. An entry that
// bounds to nothing stays null IN PLACE rather than being dropped, so the alignment never shifts.
function boundedRecallProvenance(value) {
  return Array.isArray(value) ? value.map(boundedRecallEntry) : undefined;
}

// ONE ledger meta entry for a recall note — the ranking evidence (rank/score) plus the note's
// retrieval provenance (`recall_provenance`), each field null when absent or malformed. Lives HERE, in the
// leaf owner of the bounds, so lib/agent-memory-broker.js#includedMeta (which sits exactly on its own
// file-size cap) adds a CALL, not a line of logic. The query TEXT is never read; only its index crosses.
function recallMetaEntry(note) {
  const recall = note && note.recall_provenance && typeof note.recall_provenance === 'object' ? note.recall_provenance : null;
  return {
    rank: note && Number.isInteger(note.rank) ? note.rank : null,
    score: note && Number.isFinite(note.score) ? note.score : null,
    leg: recall ? recall.leg : null,
    query_index: recall ? recall.query_index : null,
    query_rank: recall ? recall.query_rank : null,
  };
}

// The delivery record's own copy of the recall result's planner telemetry: the
// bounded observation — plan_outcome / planner_ms ONLY, never a field the ledger does not store — and the
// bounded top-level shadow_ids. Both keys are OMITTED when there is nothing admissible, so a record for a
// turn with no plan is byte-identical to the earlier one.
function deliveryPlanFields(result) {
  const out = {};
  const observation = result && result.observation;
  if (observation && typeof observation === 'object' && !Array.isArray(observation)) {
    // The delivery record carries the stage timing / candidate count / empty reason too, so
    // `recordInjectionLedger` reads them off the SAME bounded observation the recall result produced.
    const planned = { ...boundedPlanFields(observation), ...boundedStageFields(observation) };
    if (Object.keys(planned).length) out.observation = planned;
  }
  const ids = boundedShadowIds(result && result.shadow_ids);
  if (ids !== undefined) out.shadow_ids = ids;
  // The verifier's per-note labels ride the SAME delivery record as `shadow_ids`, bounded by
  // the same leaf reader; omitted (the column stays NULL) when the turn carried no verdict.
  const labels = boundedVerifierLabels(result && result.verifier_labels);
  if (labels !== undefined) out.verifier_labels = labels;
  return out;
}

module.exports = {
  PLAN_OUTCOMES, MAX_PLANNER_MS, MAX_SHADOW_IDS, MAX_SHADOW_ID_CHARS, MEMORY_CONTEXT_MAX_CHARS, MAX_PROMPT_ID_CHARS,
  MAX_VERIFIER_LABELS, MAX_VERIFIER_ID_CHARS, MAX_VERIFIER_LABEL_CHARS,
  RECALL_LEGS,
  // The closed empty-reason vocabulary and its two bounded readers (stage ms + reason).
  EMPTY_REASONS, boundedStageMs, boundedEmptyReason,
  boundedPlanOutcome, boundedPlannerMs, boundedShadowIds, withObservationPlan, shadowFields, boundContextTail,
  boundedPromptId, boundedRecallEntry, boundedRecallProvenance, recallMetaEntry, deliveryPlanFields,
  boundedVerifierLabels, verifierLabelFields,
};
