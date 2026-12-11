'use strict';

const crypto = require('node:crypto');

function clean(value, max = 500) {
  return String(value || '').trim().slice(0, max);
}

function createReviewEvaluationKey(input = {}) {
  const material = [
    clean(input.fingerprint),
    clean(input.actionDigest),
    clean(input.policyRevision),
    clean(input.evidenceVersion),
    String(Math.max(0, Number(input.requestRevision) || 0)),
  ].join('\n');
  return crypto.createHash('sha256').update(material).digest('hex');
}

function reviewEvaluationChanged(hold, input) {
  return !hold || clean(hold.evaluationKey, 64) !== createReviewEvaluationKey(input);
}

function createApprovalBufferStore(logger = console) {
  const buffers = new Map();
  function get(sessionId) {
    let buffer = buffers.get(sessionId);
    if (!buffer) {
      buffer = {
        lastCheck: 0, cooldown: 0, reviewing: false, pending: '', _workerPending: false,
        deferredTimer: null, _lastDebug: 0, manualReview: null, runtimeApproval: null,
      };
      buffers.set(sessionId, buffer);
    }
    return buffer;
  }
  function clearManualReview(sessionId, reason = '') {
    const buffer = buffers.get(sessionId);
    if (!buffer?.manualReview) return;
    buffer.manualReview = null;
    if (reason) logger.log(`[shadow-approver] cleared manual-review hold for session ${sessionId.slice(0, 8)} (${reason})`);
  }
  return { buffers, get, clearManualReview };
}

function reviewEvaluationInput({ admittedInteraction, hold, policyRevision }) {
  return {
    fingerprint: admittedInteraction.interaction.promptId,
    actionDigest: admittedInteraction.interaction.approval?.actionDigest || '',
    policyRevision,
    evidenceVersion: admittedInteraction.context.analysisRevision || admittedInteraction.interaction.evidenceVersion || '',
    requestRevision: Number(hold?.requestRevision || 0),
  };
}

function manualReviewHold({ fingerprint, approvalId, decision, evaluationInput, humanInputGeneration, now = Date.now() }) {
  return {
    fingerprint, approvalId,
    evaluationKey: createReviewEvaluationKey(evaluationInput),
    policyRevision: evaluationInput.policyRevision,
    actionDigest: decision.actionHash || evaluationInput.actionDigest,
    evidenceVersion: evaluationInput.evidenceVersion,
    assessedEvidenceVersion: decision.analysisRevision || '',
    requestRevision: evaluationInput.requestRevision, humanInputGeneration,
    ts: now, label: decision.label || decision.decidedBy || 'approval',
    decisionId: Number(decision.decisionId) || 0,
    decidedBy: decision.decidedBy || '', lastSkipLogAt: 0,
  };
}

function reviewEvidenceDetail(decision = {}) {
  const reasoning = clean(decision.reasoning, 420);
  const patternId = decision.blocklistPatternId;
  const rawRole = /^raw(?:_|$)/.test(String(decision.semanticRole || ''));
  const rawRule = rawRole || (!decision.analysisRevision && (
    (patternId !== null && patternId !== undefined && patternId !== '') || decision.decidedBy === 'blocklist'
  ));
  if (rawRule) {
    return clean(`Raw-text policy rule matched; CTM has not verified that the matched operation will execute. ${reasoning}`, 500);
  }
  return reasoning;
}

function validateReviewReevaluation(input = {}) {
  const sessionId = clean(input.sessionId, 160);
  const approvalId = clean(input.approvalId, 220);
  const fingerprint = clean(input.fingerprint, 300);
  const attention = input.attention || null;
  const hold = input.hold || null;
  const episode = input.episode || null;
  if (episode?.settled || attention?.state === 'expired') return { ok: false, state: 'expired' };
  if (input.providerOwned) return { ok: false, state: 'unverified' };
  if (!sessionId || !approvalId || !fingerprint
      || attention?.kind !== 'pending_review' || attention?.state !== 'waiting'
      || clean(attention.requestId, 220) !== approvalId
      || clean(hold?.approvalId, 220) !== approvalId
      || clean(hold?.fingerprint, 300) !== fingerprint
      || clean(episode?.approvalId, 220) !== approvalId
      || clean(episode?.sessionId, 160) !== sessionId
      || clean(episode?.fingerprint, 300) !== fingerprint
      || (Number.isFinite(Number(input.humanInputGeneration))
        && Number(input.humanInputGeneration) !== Number(hold?.humanInputGeneration || 0))) {
    return { ok: false, state: 'stale' };
  }
  return { ok: true, state: 'accepted' };
}

function requestManualReviewReevaluation(input = {}) {
  const { sessionId, approvalId, snapshotText, getSession, buffers, approvalAgent,
    providerIdForSession, attentionFrame, currentEpisode, handleDetection } = input;
  const session = getSession(sessionId);
  const buffer = buffers.get(sessionId);
  const providerId = session ? providerIdForSession(session) : '';
  const admitted = session && approvalAgent.classifyProviderInteraction(snapshotText, providerId);
  const validation = validateReviewReevaluation({
    sessionId, approvalId, fingerprint: admitted?.valid ? admitted.interaction?.promptId : '',
    attention: attentionFrame(sessionId).state, hold: buffer?.manualReview,
    episode: currentEpisode(sessionId) || buffer?.runtimeApproval,
    humanInputGeneration: approvalAgent.humanInputGeneration(sessionId),
    providerOwned: !!(session?._approvalHookEnabled || session?._codexApprovalProxyOwnsApprovals),
  });
  if (!validation.ok) return validation;
  if (buffer.reviewing) return { ok: true, state: 'accepted', joined: true };
  buffer.manualReview.requestRevision = Number(buffer.manualReview.requestRevision || 0) + 1;
  handleDetection(sessionId, snapshotText, providerId, 'manual-reevaluate');
  return { ok: true, state: 'accepted', joined: false };
}

function createReviewEvaluationToken({ episode, sessionId, fingerprint, humanInputGeneration, policyRevision, requestRevision }) {
  return Object.freeze({ episode, sessionId, fingerprint, humanInputGeneration, policyRevision, requestRevision });
}

function reviewEvaluationTokenIsCurrent({ token, sessionId, buffer, currentEpisode, humanInputGeneration, policyRevision }) {
  return !!token && !!buffer
    && buffer.runtimeApproval === token.episode && currentEpisode === token.episode
    && token.sessionId === sessionId && token.episode?.sessionId === sessionId
    && token.episode?.settled !== true && token.fingerprint === token.episode?.fingerprint
    && Number(token.humanInputGeneration) === Number(humanInputGeneration)
    && String(token.policyRevision || '') === String(policyRevision || '')
    && Number(token.requestRevision || 0) === Number(buffer.manualReview?.requestRevision || 0);
}

// The fixed, ordered vocabulary of identity terms —
// `reviewEvaluationStaleReason` returns the FIRST of these that fails, so a
// stale-result log line always names WHY, never just THAT.
const REVIEW_EVALUATION_STALE_TERMS = Object.freeze([
  'buffer', 'runtimeApproval', 'currentEpisode', 'session', 'settled',
  'fingerprint', 'humanInputGeneration', 'requestRevision',
]);

function reviewEvaluationStaleReason({ token, sessionId, buffer, currentEpisode, humanInputGeneration }) {
  if (!token || !buffer) return 'buffer';
  if (buffer.runtimeApproval !== token.episode) return 'runtimeApproval';
  if (currentEpisode !== token.episode) return 'currentEpisode';
  if (token.sessionId !== sessionId || token.episode?.sessionId !== sessionId) return 'session';
  if (token.episode?.settled === true) return 'settled';
  if (token.fingerprint !== token.episode?.fingerprint) return 'fingerprint';
  if (Number(token.humanInputGeneration) !== Number(humanInputGeneration)) return 'humanInputGeneration';
  if (Number(token.requestRevision || 0) !== Number(buffer.manualReview?.requestRevision || 0)) return 'requestRevision';
  return '';
}

function reviewEvaluationIdentityIsCurrent(args) {
  return reviewEvaluationStaleReason(args) === '';
}

async function expireStaleReviewDecision({ dbModule, decisionId, sessionId, fingerprint, actionHash, report }) {
  if (!decisionId) return { ok: false, code: 'decision_missing', changed: 0 };
  try {
    return await dbModule.expireStaleHeldApprovalDecision({
      decisionId, sessionId, permissionContextId: fingerprint, actionHash,
    });
  } catch (error) {
    if (typeof report === 'function') report(error);
    return { ok: false, code: 'expiration_failed', changed: 0 };
  }
}

function createReviewEvaluationRuntime(input = {}) {
  let {
    episode, sessionId, fingerprint, buffer, evaluationInput, humanInputGeneration,
    currentEpisode, currentHumanInputGeneration, currentPolicyRevision,
    broadcast, expireDecision, report, onStale = () => {},
  } = input;
  currentEpisode ||= () => input.episodes.current(sessionId);
  currentHumanInputGeneration ||= () => input.approvalAgent.humanInputGeneration(sessionId);
  currentPolicyRevision ||= () => input.approvalAgent.getApprovalBlocklistPolicyRevision();
  expireDecision ||= value => input.dbModule.expireStaleHeldApprovalDecision(value);
  const token = createReviewEvaluationToken({
    episode, sessionId, fingerprint, humanInputGeneration,
    policyRevision: evaluationInput.policyRevision,
    requestRevision: evaluationInput.requestRevision,
  });
  let decision = null;
  const staleReason = () => reviewEvaluationStaleReason({
    token, sessionId, buffer, currentEpisode: currentEpisode(),
    humanInputGeneration: currentHumanInputGeneration(),
  });
  const identityIsCurrent = () => staleReason() === '';
  const policyIsCurrent = () => reviewEvaluationTokenIsCurrent({
    token, sessionId, buffer, currentEpisode: currentEpisode(),
    humanInputGeneration: currentHumanInputGeneration(), policyRevision: currentPolicyRevision(),
  });
  async function compensate(result) {
    if (result?.auditDecision !== 'escalated' || !result?.decisionId) return;
    try {
      await expireDecision({
        decisionId: result.decisionId, sessionId,
        permissionContextId: fingerprint, actionHash: evaluationInput.actionDigest,
      });
    } catch (error) {
      if (typeof report === 'function') report(error);
    }
  }
  async function rejectIfStale(result) {
    const reason = staleReason();
    if (!reason) return '';
    await compensate(result);
    return reason;
  }
  async function validateEscalation({ result, requestSnapshot, classify, providerId }) {
    if (!policyIsCurrent()) {
      await compensate(result);
      return false;
    }
    const snapshot = await requestSnapshot();
    const current = snapshot?.state === 'present' ? classify(snapshot.text, providerId) : null;
    if (!policyIsCurrent() || !current?.valid || current.interaction?.promptId !== fingerprint) {
      await compensate(result);
      return false;
    }
    return true;
  }
  return {
    capture(sid, session, payload) {
      const reason = staleReason();
      if (reason) { onStale?.({ phase: 'capture', reason, payloadType: payload?.type }); return 0; }
      if (payload?.type === 'approval-decision') {
        decision = payload;
        if (payload.decision === 'escalated') return 0;
      }
      return broadcast(sid, session, payload);
    },
    get decision() { return decision; },
    identityIsCurrent, policyIsCurrent, rejectIfStale, validateEscalation,
  };
}

function requestChangedPolicyRecheck({ buffer, sessionId, policyRevision, postMessage, report }) {
  if (buffer.reviewing || !buffer.manualReview
      || policyRevision === buffer.manualReview.policyRevision
      || buffer.manualReview.recheckRequestedPolicyRevision === policyRevision) return false;
  buffer.manualReview.recheckRequestedPolicyRevision = policyRevision;
  try {
    postMessage({ type: 'recheck', sessionId, requestId: `approval-policy-${policyRevision}` });
    return true;
  } catch (error) {
    buffer.manualReview.recheckRequestedPolicyRevision = '';
    if (typeof report === 'function') report(error);
    return false;
  }
}

async function supersedePriorManualReview({ dbModule, priorHold, replacementDecisionId, sessionId, fingerprint, report }) {
  if (!priorHold?.decisionId || !replacementDecisionId) return { ok: false, code: 'replacement_missing', changed: 0 };
  try {
    return await dbModule.supersedeHeldApprovalDecision({
      decisionId: priorHold.decisionId, replacementDecisionId, sessionId,
      permissionContextId: fingerprint,
    });
  } catch (error) {
    if (typeof report === 'function') report(error);
    return { ok: false, code: 'supersession_failed', changed: 0 };
  }
}

module.exports = {
  createApprovalBufferStore, createReviewEvaluationKey, createReviewEvaluationRuntime, createReviewEvaluationToken, expireStaleReviewDecision, manualReviewHold,
  requestChangedPolicyRecheck, requestManualReviewReevaluation, reviewEvaluationChanged, reviewEvaluationInput,
  reviewEvaluationIdentityIsCurrent, reviewEvaluationStaleReason, reviewEvaluationTokenIsCurrent, reviewEvidenceDetail, supersedePriorManualReview, validateReviewReevaluation,
};
