'use strict';

const { isReservedWorkerModel } = require('./coding-session-model-adapters');

const SOURCE_GROUPS = {
  claude: {
    selection: ['hook:PostModelSwitch', 'hook:SessionStart', 'transcript:identity', 'db:restore'],
    resolved: ['hook:PostModelSwitch', 'hook:SessionStart', 'transcript:identity', 'db:restore'],
    'completed-turn': ['transcript:turn', 'db:restore'],
  },
  codex: {
    selection: ['codex:thread-settings', 'codex:state-db', 'codex:link', 'db:restore'],
    resolved: ['codex:thread-settings', 'codex:state-db', 'codex:link', 'db:restore'],
    'completed-turn': ['codex:turn-context', 'db:restore'],
  },
  gemini: {
    selection: ['gemini:selection', 'db:restore'],
    resolved: ['gemini:selection', 'db:restore'],
    'completed-turn': ['gemini:transcript-turn', 'db:restore'],
  },
  opencode: {
    selection: ['opencode:session-store', 'opencode:plugin-model', 'db:restore'],
    resolved: ['opencode:session-store', 'opencode:plugin-model', 'db:restore'],
    'completed-turn': ['opencode:message', 'db:restore'],
  },
  // DeepSeek Harness (ACP): the bridge's `configOptions` (session/new, session/resume,
  // config_option_update) is both the selection and the resolved model; a settled turn confirms it.
  dsh: {
    selection: ['dsh:config-option', 'db:restore'],
    resolved: ['dsh:config-option', 'db:restore'],
    'completed-turn': ['dsh:turn', 'db:restore'],
  },
};

function normalizedString(value, required = false) {
  if (value == null && !required) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  let byteLength = 0;
  for (const char of trimmed) byteLength += char.codePointAt(0) > 0xffff ? 4 : char.codePointAt(0) > 0x7ff ? 3 : char.codePointAt(0) > 0x7f ? 2 : 1;
  if (byteLength > 256 || (required && !trimmed)) return { ok: false };
  if (trimmed.includes('<synthetic>')) return { ok: false };
  return { ok: true, value: trimmed || null };
}

function validateObservation(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const stringKeys = ['ctmSessionId', 'agentType', 'providerSessionId', 'kind', 'value', 'providerId', 'selectionKind', 'effort', 'source', 'sourceRevision', 'outcome'];
  const fields = {};
  for (const key of stringKeys) {
    const optional = ['providerId', 'selectionKind', 'effort', 'sourceRevision', 'outcome'].includes(key);
    const result = normalizedString(input[key], !optional);
    if (!result.ok) return null;
    fields[key] = result.value;
  }
  if (!Object.hasOwn(SOURCE_GROUPS, fields.agentType) || !['selection', 'resolved', 'completed-turn'].includes(fields.kind)) return null;
  if (!Number.isSafeInteger(input.processGeneration) || input.processGeneration < 0 || !Number.isFinite(input.observedAtMs) || input.observedAtMs < 0) return null;
  if (!SOURCE_GROUPS[fields.agentType][fields.kind].includes(fields.source)) return null;
  if (fields.selectionKind !== null && !['concrete', 'alias', 'policy'].includes(fields.selectionKind)) return null;
  if (fields.kind === 'resolved' && ['alias', 'policy'].includes(fields.selectionKind)) return null;
  if (fields.outcome !== null && !['completed', 'failed'].includes(fields.outcome)) return null;
  if (fields.kind === 'completed-turn') {
    if (fields.outcome !== 'completed' || fields.value === null || fields.selectionKind !== 'concrete') return null;
  }
  if (fields.kind === 'selection' && ['alias', 'policy'].includes(fields.selectionKind) && fields.value === null) return null;
  /*
   * The reserved delegate alias is refused by VALUE for every kind, whatever
   * selectionKind a caller claims for it -- a lead session's own model can never be what its
   * subagents ask the proxy for. `validFact`/`validPrior` deliberately stay permissive, so a row
   * already persisted with the alias still loads (the projection skips the fact; history is never
   * rewritten or dropped).
   */
  if (isReservedWorkerModel(fields.value)) return null;
  return { ...fields, processGeneration: input.processGeneration, observedAtMs: input.observedAtMs };
}

function isNormalized(value, required = false) {
  const result = normalizedString(value, required);
  return result.ok && result.value === value;
}

function validFact(fact, agentType, kind) {
  if (fact === null) return true;
  if (!fact || typeof fact !== 'object' || Array.isArray(fact)) return false;
  if (!isNormalized(fact.value, true) || !isNormalized(fact.providerId) ||
      !isNormalized(fact.selectionKind) || !isNormalized(fact.effort) ||
      !isNormalized(fact.source, true) || !isNormalized(fact.sourceRevision) ||
      !Number.isFinite(fact.observedAtMs) || fact.observedAtMs < 0 ||
      !SOURCE_GROUPS[agentType][kind].includes(fact.source)) return false;
  if (fact.selectionKind !== null && !['concrete', 'alias', 'policy'].includes(fact.selectionKind)) return false;
  if (kind === 'resolved' && ['alias', 'policy'].includes(fact.selectionKind)) return false;
  if (kind === 'completed-turn' && fact.selectionKind !== 'concrete') return false;
  return true;
}

function validPrior(prior) {
  if (!prior || typeof prior !== 'object' || Array.isArray(prior)) return false;
  if (!isNormalized(prior.ctmSessionId, true) || !isNormalized(prior.providerSessionId, true) ||
      !isNormalized(prior.agentType, true) || !Object.hasOwn(SOURCE_GROUPS, prior.agentType) ||
      !Number.isSafeInteger(prior.processGeneration) || prior.processGeneration < 0 ||
      !Number.isSafeInteger(prior.revision) || prior.revision < 0) return false;
  return validFact(prior.selection, prior.agentType, 'selection') &&
    validFact(prior.resolved, prior.agentType, 'resolved') &&
    validFact(prior.lastCompletedTurn, prior.agentType, 'completed-turn');
}

function canonicalCursor(value) {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value) ? BigInt(value) : null;
}

/*
 * Two Codex sources that look comparable and are not.
 *
 * `codex:thread-settings` is a native per-model-change EVENT written into the rollout by the CLI.
 * `codex:state-db` is a FALLBACK row read out of state_5.sqlite whose `updated_at(_ms)` is a generic
 * row-change timestamp -- it moves when the thread is renamed or resumed, and says nothing about when
 * the model changed. Ordering the two by wall clock (or, as this comparator used to do when their
 * ranks tied, by the source STRING) therefore is not authority: it let a fallback replace real native
 * evidence and then refused to let the native evidence repair it back.
 *
 * The rule is narrow on purpose -- SAME valid Codex owner, and only the selection/resolved slots
 * (`target !== 'lastCompletedTurn'`): the completed-turn slot keeps its own cross-source ordering, so
 * a native settings event can never reorder completed-turn evidence. Same-source numeric cursor
 * ordering, db:restore semantics and every other source pairing are likewise untouched.
 */
function codexProvenanceRank(source) {
  if (source === 'codex:thread-settings') return 2;
  if (source === 'codex:state-db') return 0;
  return null;
}

function sameOwner(state, obs) {
  return state.ctmSessionId === obs.ctmSessionId && state.agentType === obs.agentType &&
    state.providerSessionId === obs.providerSessionId && state.processGeneration === obs.processGeneration;
}

function sourceRank(source) {
  if (source === 'db:restore') return 0;
  if (source.endsWith(':link')) return 1;
  if (source.startsWith('transcript:') || source === 'gemini:transcript-turn') return 2;
  return 3;
}

function factFrom(obs) {
  return {
    value: obs.value,
    providerId: obs.providerId,
    selectionKind: obs.selectionKind,
    effort: obs.effort,
    source: obs.source,
    observedAtMs: obs.observedAtMs,
    sourceRevision: obs.sourceRevision,
  };
}

function sameFact(a, b) {
  return a && Object.keys(b).every((key) => a[key] === b[key]);
}

function sameModelChoice(a, b) {
  return a && a.value === b.value && a.providerId === b.providerId && a.selectionKind === b.selectionKind &&
    a.effort === b.effort && a.source === b.source;
}

function reduceModelObservation(prior, observation) {
  const obs = validateObservation(observation);
  if (!obs) return { state: prior, changed: false, rejected: 'invalid' };
  if (prior !== null && !validPrior(prior)) return { state: prior, changed: false, rejected: 'invalid' };
  if (prior !== null && !sameOwner(prior, obs)) return { state: prior, changed: false, rejected: 'owner' };
  const target = obs.kind === 'selection' ? 'selection' : obs.kind === 'resolved' ? 'resolved' : 'lastCompletedTurn';
  const fact = factFrom(obs);
  const state = prior || {
    ctmSessionId: obs.ctmSessionId,
    agentType: obs.agentType,
    providerSessionId: obs.providerSessionId,
    processGeneration: obs.processGeneration,
    revision: 0,
    selection: null,
    resolved: null,
    lastCompletedTurn: null,
  };
  const current = state[target];
  if (sameFact(current, fact)) return { state: prior || { ...state, revision: 1 }, changed: false };
  const stableChoice = target !== 'lastCompletedTurn' && sameModelChoice(current, fact);
  if (current) {
    if (current.source === fact.source) {
      if (current.sourceRevision !== null && current.sourceRevision === fact.sourceRevision) {
        if (fact.observedAtMs < current.observedAtMs) return { state: prior, changed: false, rejected: 'stale' };
        if (stableChoice) return { state: prior, changed: false };
        return { state: prior, changed: false, rejected: 'invalid' };
      }
      const currentCursor = canonicalCursor(current.sourceRevision);
      const candidateCursor = canonicalCursor(fact.sourceRevision);
      if (currentCursor !== null && candidateCursor !== null) {
        if (candidateCursor < currentCursor) return { state: prior, changed: false, rejected: 'stale' };
        if (candidateCursor > currentCursor) {
          if (state.revision === Number.MAX_SAFE_INTEGER) return { state: prior, changed: false, rejected: 'invalid' };
          const nextFact = stableChoice ? { ...current, sourceRevision: fact.sourceRevision } : fact;
          return { state: { ...state, [target]: nextFact, revision: state.revision + 1 }, changed: true };
        }
      }
    }
    if (current.source === 'db:restore' && fact.source !== 'db:restore') {
      // A live value always supersedes restored state, independent of wall timestamps.
    } else if (fact.source === 'db:restore' && current.source !== 'db:restore') {
      return { state: prior, changed: false, rejected: 'stale' };
    } else if (target !== 'lastCompletedTurn' && state.agentType === 'codex'
        && codexProvenanceRank(fact.source) !== null && codexProvenanceRank(current.source) !== null
        && codexProvenanceRank(fact.source) !== codexProvenanceRank(current.source)) {
      if (codexProvenanceRank(fact.source) < codexProvenanceRank(current.source)) {
        return { state: prior, changed: false, rejected: 'stale' };
      }
      // A recovered native settings event repairs an already-persisted fallback winner even when the
      // recovered event is OLDER than the row timestamp the fallback was derived from.
    } else if (fact.observedAtMs < current.observedAtMs) {
      return { state: prior, changed: false, rejected: 'stale' };
    } else if (fact.observedAtMs === current.observedAtMs) {
      const candidateRank = sourceRank(fact.source);
      const currentRank = sourceRank(current.source);
      if (candidateRank < currentRank || (candidateRank === currentRank && fact.source > current.source)) {
        return { state: prior, changed: false, rejected: 'stale' };
      }
    }
  }
  if (stableChoice) {
    if (current.sourceRevision === fact.sourceRevision) return { state: prior, changed: false };
    if (state.revision === Number.MAX_SAFE_INTEGER) return { state: prior, changed: false, rejected: 'invalid' };
    const nextFact = { ...current, sourceRevision: fact.sourceRevision };
    return { state: { ...state, [target]: nextFact, revision: state.revision + 1 }, changed: true };
  }
  if (state.revision === Number.MAX_SAFE_INTEGER) return { state: prior, changed: false, rejected: 'invalid' };
  return { state: { ...state, [target]: fact, revision: state.revision + 1 }, changed: true };
}

module.exports = { reduceModelObservation, validateModelState: validPrior };
