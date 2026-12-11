'use strict';

// Where the lead-model switch (lib/lead-model-switch.js) hears the model observations CTM
// already produces. The coding-agent model sync resolves each session's model off the main loop
// (read-pool `resolveAgentModels`): a Claude result carries the session's transcript truth, whose
// `lastTurn`/`lastTurnAtMs` is the latest assistant row (`transcript:turn`); a Codex result carries
// the rollout's latest `turn_context` (`codex:turn-context`) when this module asked for it. This
// module wraps that resolver (server.js passes it to createCodingAgentModelSync) and forwards ONLY
// those two turn sources to the switch service. Nothing else is observed here: hook:PostModelSwitch
// and the Codex state-db model never reach the service, so they can never settle a request.
//
// Both result shapes are read. Legacy callers carry `modelTruth`/`turnContext`; a
// session with a native model owner resolves through the read-pool collector and carries
// `observations: []` instead (lib/coding-session-model-adapters.js), whose completed turn arrives as
// `kind: 'completed-turn'` with `source` `'transcript:turn'` (Claude) or `'codex:turn-context'`.
//
// Module-level sink on purpose (same shape as lib/telemetry-receiver.js init): the resolver is
// wired at server boot before the service's dependencies exist; attach() runs once they do.

let sink = null;

function attach(nextSink) {
  sink = nextSink && typeof nextSink.wants === 'function' && typeof nextSink.observe === 'function' ? nextSink : null;
}

/*
 * A scanner-produced result is qualified by explicit scan PROOF, not by
 * the word "found" alone:
 *
 *  - the field being ABSENT is the legacy shape and keeps the old behavior exactly;
 *  - a PRESENT but null / non-object / unrecognized `scanCoverage` is NOT legacy, and it is not an
 *    unqualified success either -- it is an unproven scan and settles nothing;
 *  - a proven context requires `latestContext === 'found'` AND a typed terminal outcome, because the
 *    latest context alone only says Codex WROTE a turn_context; it does not say the turn finished. A
 *    `pending`/`unknown` outcome therefore never settles, while a failed/aborted one still reaches the
 *    switch with its own outcome intact.
 *
 * The guard is deliberately about the CONTEXT facet alone: a genuinely proven pair is never rejected
 * because an unrelated facet such as selection backfill is still partial.
 */
const SETTLED_OUTCOMES = new Set(['completed', 'failed', 'aborted']);

function scanTurnIsQualified(result) {
  if (!result || !Object.hasOwn(result, 'scanCoverage')) return true;
  const coverage = result.scanCoverage;
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return false;
  return coverage.latestContext === 'found';
}

// The outcome the scanner actually proved for the latest context, or null when it proved none.
function provenTurnOutcome(turn) {
  const outcome = turn && typeof turn.outcome === 'string' ? turn.outcome : null;
  return outcome && SETTLED_OUTCOMES.has(outcome) ? outcome : null;
}

// The owner fields every Claude observation derives from its result (`withCapturedRouteOwner`
// then overrides them from the item's captured owner when it has one).
function claudeObservedOwner(result) {
  return {
    ...(Number.isSafeInteger(result.processGeneration) ? { processGeneration: result.processGeneration } : {}),
    ...(typeof result.providerSessionId === 'string' ? { providerThreadId: result.providerSessionId } : {}),
    ...(typeof result.profileFingerprint === 'string' ? { profileFingerprint: result.profileFingerprint } : {}),
    ...(typeof result.routeId === 'string' ? { routeId: result.routeId } : {}),
  };
}

/*
 * A REFUSED Claude turn, as the switch consumes it. `model` is EMPTY on purpose -- the
 * refusal names no model, which is exactly why the switch's `no_model` guard used to swallow it. The
 * failure is only open while it is NEWER than the newest successful turn; a good turn after it wins.
 */
function claudeFailureObservation(failure, observedOwner) {
  const atMs = Number(failure.atMs) || 0;
  const status = Number.isSafeInteger(failure.status) ? failure.status : null;
  return {
    model: '', outcome: 'failed', apiErrorStatus: status, error: `API Error ${status == null ? 'unknown' : status}`,
    source: 'transcript:turn', observedAtMs: atMs,
    ...(failure.turnId ? { turnId: String(failure.turnId) } : {}),
    ...observedOwner,
  };
}

function turnObservationFrom(item, result) {
  if (!result) return null;
  if (item?.agentType === 'claude') {
    const truth = result.modelTruth;
    if (truth && truth.lastTurnFailure && Number(truth.lastTurnFailure.atMs) > Number(truth.lastTurnAtMs || 0)) {
      return withCapturedRouteOwner(claudeFailureObservation(truth.lastTurnFailure, claudeObservedOwner(result)), item);
    }
    if (truth && truth.lastTurn && Number(truth.lastTurnAtMs) > 0) {
      return withCapturedRouteOwner({
        model: String(truth.lastTurn), effort: truth.effort || null, source: 'transcript:turn', observedAtMs: Number(truth.lastTurnAtMs),
        ...(truth.lastTurnId ? { turnId: String(truth.lastTurnId) } : {}),
        ...(Number.isSafeInteger(result.processGeneration) ? { processGeneration: result.processGeneration } : {}),
        ...(typeof result.providerSessionId === 'string' ? { providerThreadId: result.providerSessionId } : {}),
        ...(typeof result.profileFingerprint === 'string' ? { profileFingerprint: result.profileFingerprint } : {}),
        ...(typeof result.routeId === 'string' ? { routeId: result.routeId } : {}),
      }, item);
    }
    return nativeTurnObservation(item, result);
  }
  if (item?.agentType === 'codex') {
    const turn = result.turnContext;
    /*
     * The typed-outcome rule is a SCANNER rule, and it applies only when the field that
     * carries the scanner's proof is PRESENT on this result. `Object.hasOwn` (not a truthiness test) is
     * what makes "absent" mean legacy: a scanner result with a malformed or unrecognized `scanCoverage`
     * is unproven and settles nothing, while a caller that never heard of the qualifier keeps its previous
     * behaviour exactly -- including a turn_context with no outcome at all.
     */
    const scanned = Object.hasOwn(result, 'scanCoverage');
    const outcome = scanned ? (scanTurnIsQualified(result) ? provenTurnOutcome(turn) : null) : null;
    if (turn && turn.model && Number(turn.observedAtMs) > 0 && (!scanned || outcome)) {
      const obs = {
        model: String(turn.model), effort: turn.effort || null, source: 'codex:turn-context', observedAtMs: Number(turn.observedAtMs),
        ...(turn.turnId ? { turnId: String(turn.turnId) } : {}),
        ...(Number.isSafeInteger(turn.processGeneration) ? { processGeneration: turn.processGeneration } : {}),
        ...(typeof turn.providerSessionId === 'string' ? { providerThreadId: turn.providerSessionId } : {}),
      };
      // Codex writes turn_context BEFORE the API call: the switch settles on the turn's outcome too.
      // A SCANNER result carries the typed outcome it proved; a LEGACY result carries whatever outcome it
      // always carried, under the ORIGINAL rule: an explicitly `null` outcome is still carried (with its
      // error field), and only `undefined` -- the property being absent -- adds nothing. The strict
      // non-null requirement applies to a scanner claim, where `pending`/`unknown` must not settle.
      if (scanned ? outcome !== null : turn.outcome !== undefined) {
        obs.outcome = scanned ? outcome : turn.outcome;
        obs.error = turn.error || null;
      }
      return withCapturedRouteOwner(obs, item);
    }
    // The observations path is the COMPLETED-pair path: a scanned result must prove that facet, while a
    // legacy result (no scanCoverage at all) keeps its old reading.
    if (scanned) {
      const coverage = result.scanCoverage;
      if (!coverage || typeof coverage !== 'object' || coverage.completed !== 'found') return null;
    }
    return nativeTurnObservation(item, result);
  }
  return null;
}

// A native owner's result (read-pool-model-collector) carries no modelTruth/turnContext; the turn is
// one of the typed `observations`. Native only emits turns that already completed, so hearing one
// this way always confirms — Codex keeps its outcome, Claude's observations never carry one.
function nativeTurnObservation(item, result) {
  const source = item?.agentType === 'claude' ? 'transcript:turn' : item?.agentType === 'codex' ? 'codex:turn-context' : null;
  if (!source || !Array.isArray(result.observations)) return null;
  let best = null;
  // A refused turn arrives as its OWN observation kind; it is not a turn, so it never
  // competes for `best` -- it only wins by being newer than the newest completed turn.
  let bestFailure = null;
  for (const o of result.observations) {
    if (!o || o.source !== source) continue;
    if (o.kind === 'failed-turn') {
      const at = Number(o.observedAtMs);
      if (!Number.isFinite(at) || at < 0) continue;
      if (!bestFailure || at > bestFailure.at) bestFailure = { at, status: o.apiErrorStatus, turnId: o.sourceRevision || null,
        processGeneration: o.processGeneration, providerThreadId: o.providerSessionId || null,
        profileFingerprint: o.profileFingerprint || null, routeId: o.routeId || null };
      continue;
    }
    if (o.kind !== 'completed-turn') continue;
    if (typeof o.value !== 'string' || !o.value.length) continue;
    const at = Number(o.observedAtMs);
    if (!Number.isFinite(at) || at < 0) continue;
      if (!best || at > best.observedAtMs) best = {
        model: o.value, effort: o.effort || null, source, observedAtMs: at, outcome: o.outcome,
        turnId: o.sourceRevision || null, processGeneration: o.processGeneration,
        providerThreadId: o.providerSessionId || null,
        profileFingerprint: o.profileFingerprint || null, routeId: o.routeId || null,
      };
  }
  // A refusal newer than the newest successful turn is the answer; equal timestamps keep the
  // completed turn, matching the decoder's own (timestamp, index) preference.
  if (bestFailure && (!best || bestFailure.at > best.observedAtMs)) {
    return withCapturedRouteOwner({
      model: '', outcome: 'failed', apiErrorStatus: Number.isSafeInteger(bestFailure.status) ? bestFailure.status : null,
      error: `API Error ${Number.isSafeInteger(bestFailure.status) ? bestFailure.status : 'unknown'}`,
      source, observedAtMs: bestFailure.at,
      ...(bestFailure.turnId ? { turnId: String(bestFailure.turnId) } : {}),
      ...(Number.isSafeInteger(bestFailure.processGeneration) ? { processGeneration: bestFailure.processGeneration } : {}),
      ...(bestFailure.providerThreadId ? { providerThreadId: String(bestFailure.providerThreadId) } : {}),
      ...(bestFailure.profileFingerprint ? { profileFingerprint: String(bestFailure.profileFingerprint) } : {}),
      ...(bestFailure.routeId ? { routeId: String(bestFailure.routeId) } : {}),
    }, item);
  }
  if (!best) return null;
  const obs = { model: String(best.model), effort: best.effort, source: best.source, observedAtMs: best.observedAtMs };
  if (best.turnId) obs.turnId = String(best.turnId);
  if (Number.isSafeInteger(best.processGeneration)) obs.processGeneration = best.processGeneration;
  if (best.providerThreadId) obs.providerThreadId = String(best.providerThreadId);
  if (best.profileFingerprint) obs.profileFingerprint = String(best.profileFingerprint);
  if (best.routeId) obs.routeId = String(best.routeId);
  if (item.agentType === 'codex') { obs.outcome = best.outcome || 'completed'; obs.error = null; }
  return withCapturedRouteOwner(obs, item);
}

function withCapturedRouteOwner(observation, item) {
  const owner = item?.owner;
  if (!owner) return observation;
  if (Number.isSafeInteger(owner.processGeneration)) observation.processGeneration = owner.processGeneration;
  if (typeof owner.providerSessionId === 'string') observation.providerThreadId = owner.providerSessionId;
  if (Object.hasOwn(owner, 'profileFingerprint')) observation.profileFingerprint = owner.profileFingerprint;
  if (Object.hasOwn(owner, 'factsRevision')) observation.factsRevision = owner.factsRevision;
  if (Object.hasOwn(owner, 'routeId')) observation.routeId = owner.routeId;
  return observation;
}

// (sessionId) => boolean: does a pending lead-model request want this session's next turn?
function wants(sessionId) {
  return !!sink && sink.wants(sessionId) === true;
}

function observeSelection(sessionId, observation) {
  const current = sink;
  if (!current || typeof current.observeSelection !== 'function') return { settled: false, ignored: 'not_attached' };
  return current.observeSelection(sessionId, observation);
}

function wrapResolver(inner) {
  return async function resolveAgentModelsWithLeadObservations(items) {
    const list = Array.isArray(items) ? items : [];
    const current = sink;
    const wanted = new Set(current ? list.filter((it) => current.wants(it.id)).map((it) => String(it.id)) : []);
    const outgoing = wanted.size
      ? list.map((it) => (it.agentType === 'codex' && wanted.has(String(it.id)) ? { ...it, wantTurnContext: true } : it))
      : list;
    const results = await inner(outgoing);
    if (current && wanted.size && Array.isArray(results)) {
      const itemsById = new Map(list.map((it) => [String(it.id), it]));
      const answered = new Set();
      for (const result of results) {
        const id = String(result && result.id);
        if (!wanted.has(id)) continue;
        answered.add(id);
        const obs = turnObservationFrom(itemsById.get(id), result);
        // A pending switch settles only on this observation; every drop point is otherwise silent.
        const trace = (verdict) => console.warn(`[lead-model-observer] ${id.slice(0, 8)} ${JSON.stringify({
          partial: result?.partial ?? null, coverage: result?.scanCoverage ?? result?.modelScanCheckpoint?.coverage ?? null,
          turnContext: result?.turnContext ? { model: result.turnContext.model, outcome: result.turnContext.outcome ?? null } : null,
          observations: Array.isArray(result?.observations) ? result.observations.map((o) => `${o?.kind}:${o?.source}`) : null,
          obs: obs ? { model: obs.model, outcome: obs.outcome ?? null, turnId: obs.turnId ?? null,
            processGeneration: obs.processGeneration ?? null, providerThreadId: obs.providerThreadId ?? null,
            routeId: obs.routeId ?? null, hasProfile: Object.hasOwn(obs, 'profileFingerprint'),
            hasFacts: Object.hasOwn(obs, 'factsRevision') } : null,
          verdict })}`);
        if (obs) {
          const report = (error) => console.warn(`[lead-model-observer] observe failed for ${id.slice(0, 8)}: ${error && error.message || error}`);
          try { Promise.resolve(current.observe(id, obs)).then((verdict) => trace(verdict), report); } // REPORT: an observer failure must never break model sync
          catch (error) { report(error); }
        } else trace({ settled: false, ignored: 'no_turn_observation' });
      }
      for (const id of wanted) {
        if (!answered.has(id)) console.warn(`[lead-model-observer] ${id.slice(0, 8)} {"verdict":"no_result"}`);
      }
    }
    return results;
  };
}

module.exports = { attach, wants, observeSelection, wrapResolver, turnObservationFrom };
