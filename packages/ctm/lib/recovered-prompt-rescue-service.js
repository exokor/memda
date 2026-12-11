'use strict';

const {
  DEFAULT_TTL_MS,
  RESCUE_STATE,
  createLiveProviderEvidence,
  createRecoveredPromptCandidate,
  decideRecoveredPromptRescue,
} = require('./recovered-prompt-rescue');
const { inputDigest, validateProviderInteraction } = require('./approval-admission');

function _safeInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function _interaction(value) {
  const interaction = value?.interaction || value;
  const validation = validateProviderInteraction(interaction);
  return validation.valid && interaction?.kind === 'approval' ? interaction : null;
}

function _rescueTuple(tuple = {}) {
  return {
    sessionId: String(tuple.sessionId || ''),
    providerId: String(tuple.providerId || ''),
    resumeGeneration: _safeInt(tuple.resumeGeneration),
    processGeneration: _safeInt(tuple.processGeneration),
    activationEpoch: _safeInt(tuple.activationEpoch),
    outputGeneration: _safeInt(tuple.outputGeneration),
    recoveredFrameSeq: _safeInt(tuple.recoveredFrameSeq),
    nowMs: _safeInt(tuple.nowMs),
  };
}

function _shortcut(option) {
  const bytes = option?.input?.bytes;
  if (!Array.isArray(bytes) || bytes.length !== 1 || option.input.requiresEnter === true) return '';
  if (bytes[0] === 27) return 'escape';
  if (bytes[0] >= 32 && bytes[0] <= 126) return String.fromCharCode(bytes[0]);
  return '';
}

function _safeOptions(interaction) {
  if (!interaction?.approval?.options) return Object.freeze([]);
  return Object.freeze(interaction.approval.options.map((option) => Object.freeze({
    optionId: String(option.scope || ''),
    labelCode: String(option.labelCode || ''),
    shortcut: _shortcut(option),
    inputDigest: inputDigest(option.input),
  })));
}

function _locked(reasonCode, tuple = {}, details = {}) {
  const candidate = details.candidate || null;
  const interaction = details.interaction || null;
  return Object.freeze({
    schemaVersion: 1,
    state: RESCUE_STATE.LOCKED_UNVERIFIED,
    reasonCode: String(reasonCode || 'provider_prompt_unverified'),
    source: 'recovered_prompt_rescue',
    evidenceSource: '',
    providerId: String(tuple.providerId || ''),
    promptKind: String(candidate?.promptKind || ''),
    interactionId: null,
    promptId: candidate?.promptFingerprint || null,
    resumeGeneration: _safeInt(tuple.resumeGeneration),
    processGeneration: _safeInt(tuple.processGeneration),
    activationEpoch: _safeInt(tuple.activationEpoch),
    outputGeneration: _safeInt(tuple.outputGeneration),
    recoveredFrameSeq: _safeInt(tuple.recoveredFrameSeq),
    observedAtMs: _safeInt(tuple.nowMs),
    expiresAtMs: 0,
    options: _safeOptions(interaction),
  });
}

function _revalidating(tuple = {}) {
  return Object.freeze({
    ..._locked('revalidation_started', tuple),
    state: RESCUE_STATE.REVALIDATING,
  });
}

function _verified(decision, candidate, evidence, interaction, tuple) {
  const options = _safeOptions(interaction);
  return Object.freeze({
    schemaVersion: 1,
    state: RESCUE_STATE.VERIFIED_PENDING,
    reasonCode: decision.reasonCode,
    source: 'recovered_prompt_rescue',
    evidenceSource: evidence.evidenceSource,
    providerId: candidate.providerId,
    promptKind: candidate.promptKind,
    interactionId: decision.interactionId,
    promptId: candidate.promptFingerprint,
    resumeGeneration: candidate.resumeGeneration,
    processGeneration: candidate.processGeneration,
    activationEpoch: evidence.activationEpoch,
    outputGeneration: evidence.outputGeneration,
    recoveredFrameSeq: candidate.recoveredFrameSeq,
    observedAtMs: evidence.observedAtMs,
    expiresAtMs: evidence.expiresAtMs,
    options,
    humanInputGeneration: _safeInt(tuple.humanInputGeneration),
  });
}

function createRecoveredPromptRescueService(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const classifyProviderInteraction = typeof deps.classifyProviderInteraction === 'function'
    ? deps.classifyProviderInteraction
    : () => null;
  const currentTuple = typeof deps.currentTuple === 'function' ? deps.currentTuple : () => ({});
  const isLiveSession = typeof deps.isLiveSession === 'function' ? deps.isLiveSession : () => true;
  const publish = typeof deps.publish === 'function' ? deps.publish : () => {};
  const state = new WeakMap();

  function _publish(session, projection, privateState = null) {
    const prior = state.get(session) || {};
    state.set(session, { ...prior, ...(privateState || {}), projection });
    publish(session, projection);
    return projection;
  }

  function rememberLiveProviderInteraction(session, input = {}) {
    if (!session || typeof session !== 'object') return false;
    const interaction = _interaction(input.interaction);
    if (!interaction || interaction.providerId !== input.providerId) return false;
    const tuple = {
      sessionId: String(input.sessionId || session.id || ''),
      providerId: String(input.providerId || ''),
      resumeGeneration: _safeInt(input.resumeGeneration),
      processGeneration: _safeInt(input.processGeneration),
      activationEpoch: _safeInt(input.activationEpoch),
      outputGeneration: _safeInt(input.outputGeneration),
      recoveredFrameSeq: _safeInt(input.recoveredFrameSeq),
      humanInputGeneration: _safeInt(input.humanInputGeneration),
    };
    const observedAtMs = now();
    const live = { interaction, tuple, observedAtMs };
    const prior = state.get(session) || {};
    state.set(session, { ...prior, live });
    if (prior.candidate && prior.recoveredInteraction) {
      const current = { ...currentTuple(session), nowMs: now() };
      try {
        const evidence = createLiveProviderEvidence({
          ..._rescueTuple({ ...tuple, nowMs: observedAtMs }),
          interaction,
          evidenceSource: 'provider_native',
          ttlMs: DEFAULT_TTL_MS,
        });
        const decision = decideRecoveredPromptRescue({
          candidate: prior.candidate,
          evidence: [evidence],
          current,
        });
        if (decision.state === RESCUE_STATE.VERIFIED_PENDING
            && _safeInt(current.humanInputGeneration) === _safeInt(tuple.humanInputGeneration)) {
          _publish(session, _verified(
            decision, prior.candidate, evidence, decision.interaction, current,
          ), {
            candidate: prior.candidate,
            evidence,
            decision,
            interaction: decision.interaction,
            recoveredInteraction: prior.recoveredInteraction,
          });
        }
      } catch {
        _publish(session, _locked('live_evidence_invalid', current, {
          candidate: prior.candidate,
          interaction: prior.recoveredInteraction,
        }), {
          candidate: prior.candidate,
          evidence: null,
          decision: null,
          interaction: null,
          recoveredInteraction: prior.recoveredInteraction,
        });
      }
    }
    return true;
  }

  function revalidateRecoveredCandidate(session, input = {}) {
    const tuple = { ...currentTuple(session), nowMs: now() };
    _publish(session, _revalidating(tuple));
    if (isLiveSession(session) !== true) {
      return _publish(session, _locked('session_not_live', tuple));
    }
    const recoveredInteraction = _interaction(classifyProviderInteraction(
      String(input.viewportText || ''),
      String(input.providerId || tuple.providerId || ''),
    ));
    if (!recoveredInteraction) return _publish(session, _locked('provider_prompt_unsupported', tuple));
    let candidate;
    try {
      candidate = createRecoveredPromptCandidate({
        ..._rescueTuple(tuple),
        providerId: recoveredInteraction.providerId,
        interaction: recoveredInteraction,
      });
    } catch {
      return _publish(session, _locked('candidate_invalid', tuple));
    }
    const remembered = state.get(session)?.live || null;
    let evidence = null;
    if (remembered
        && remembered.interaction.providerId === recoveredInteraction.providerId
        && remembered.tuple.resumeGeneration === tuple.resumeGeneration
        && remembered.tuple.processGeneration === tuple.processGeneration
        && remembered.tuple.activationEpoch === tuple.activationEpoch
        && remembered.tuple.outputGeneration === tuple.outputGeneration
        && remembered.tuple.humanInputGeneration === tuple.humanInputGeneration) {
      try {
        evidence = createLiveProviderEvidence({
          ..._rescueTuple({ ...remembered.tuple, nowMs: remembered.observedAtMs }),
          interaction: remembered.interaction,
          evidenceSource: 'provider_native',
          ttlMs: DEFAULT_TTL_MS,
        });
      } catch {
        evidence = null;
      }
    }
    const decision = decideRecoveredPromptRescue({
      candidate,
      evidence: evidence ? [evidence] : [],
      current: tuple,
    });
    if (decision.state !== RESCUE_STATE.VERIFIED_PENDING || !evidence) {
      return _publish(session, _locked(decision.reasonCode, tuple, {
        candidate,
        interaction: recoveredInteraction,
      }), { candidate, evidence: null, decision, recoveredInteraction });
    }
    return _publish(
      session,
      _verified(decision, candidate, evidence, decision.interaction, tuple),
      {
        candidate,
        evidence,
        decision,
        interaction: decision.interaction,
        recoveredInteraction,
      },
    );
  }

  function authorizePendingInteraction(session, input = {}) {
    const record = state.get(session);
    if (!record?.candidate || !record?.evidence || !record?.interaction) {
      return { ok: false, reasonCode: 'provider_prompt_unverified' };
    }
    const tuple = { ...currentTuple(session), nowMs: now() };
    if (isLiveSession(session) !== true) {
      _publish(session, _locked('session_not_live', tuple, {
        candidate: record.candidate,
        interaction: record.interaction,
      }), {
        candidate: record.candidate,
        evidence: null,
        decision: null,
        interaction: null,
      });
      return { ok: false, reasonCode: 'session_not_live' };
    }
    if (_safeInt(tuple.humanInputGeneration) !== _safeInt(record.projection.humanInputGeneration)) {
      _publish(session, _locked('stale_human_input_generation', tuple, {
        candidate: record.candidate,
        interaction: record.interaction,
      }), {
        candidate: record.candidate,
        evidence: null,
        decision: null,
        interaction: null,
      });
      return { ok: false, reasonCode: 'stale_human_input_generation' };
    }
    const decision = decideRecoveredPromptRescue({
      candidate: record.candidate,
      evidence: [record.evidence],
      current: tuple,
    });
    let reasonCode = decision.reasonCode;
    if (decision.state === RESCUE_STATE.VERIFIED_PENDING) {
      if (String(input.interactionId || '') !== decision.interactionId) reasonCode = 'interaction_mismatch';
      else if (String(input.providerId || '') !== record.interaction.providerId) reasonCode = 'provider_mismatch';
      else if (String(input.promptId || '') !== record.interaction.promptId) reasonCode = 'prompt_mismatch';
      else return { ok: true, interaction: record.interaction, interactionId: decision.interactionId };
    }
    _publish(session, _locked(reasonCode, tuple, {
      candidate: record.candidate,
      interaction: record.interaction,
    }), {
      candidate: record.candidate,
      evidence: null,
      decision,
      interaction: null,
    });
    return { ok: false, reasonCode };
  }

  function snapshot(session) {
    const record = state.get(session);
    if (!record?.projection) return null;
    if (record.projection.state !== RESCUE_STATE.VERIFIED_PENDING) return record.projection;
    const tuple = { ...currentTuple(session), nowMs: now() };
    if (isLiveSession(session) !== true) {
      return _publish(session, _locked('session_not_live', tuple, {
        candidate: record.candidate,
        interaction: record.interaction,
      }), { candidate: record.candidate, evidence: null, decision: null, interaction: null });
    }
    if (_safeInt(tuple.humanInputGeneration) !== _safeInt(record.projection.humanInputGeneration)) {
      return _publish(session, _locked('stale_human_input_generation', tuple, {
        candidate: record.candidate,
        interaction: record.interaction,
      }), { candidate: record.candidate, evidence: null, decision: null, interaction: null });
    }
    const decision = decideRecoveredPromptRescue({
      candidate: record.candidate,
      evidence: [record.evidence],
      current: tuple,
    });
    if (decision.state === RESCUE_STATE.VERIFIED_PENDING) return record.projection;
    return _publish(session, _locked(decision.reasonCode, tuple, {
      candidate: record.candidate,
      interaction: record.interaction,
    }), { candidate: record.candidate, evidence: null, decision, interaction: null });
  }

  function clear(session) {
    return state.delete(session);
  }

  return Object.freeze({
    authorizePendingInteraction,
    clear,
    rememberLiveProviderInteraction,
    revalidateRecoveredCandidate,
    snapshot,
  });
}

module.exports = { createRecoveredPromptRescueService };
