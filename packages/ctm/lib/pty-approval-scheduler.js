'use strict';

const { setTimeout: defaultSleep } = require('node:timers/promises');
const { computeDeliveryBudget } = require('./approval-budget');
const { preflightDiagnostic } = require('./approval-preflight-evidence');

let _recurrenceSequence = 0;
function _nextRecurrenceSuffix() {
  _recurrenceSequence = (_recurrenceSequence + 1) % Number.MAX_SAFE_INTEGER;
  return `${Date.now().toString(36)}-${_recurrenceSequence.toString(36)}`;
}

// The scheduler now (a) derives
// its deadline/lease-TTL from computeDeliveryBudget() instead of a literal
// 2000ms, (b) runs the two-sample stability protocol — sample A,
// wait stabilityGapMs, sample B with priorFp = A.fp; deliverable iff B is
// present, samePrompt, and stable — (c) issues the write lease itself,
// AFTER the broker's episode has opened, for budget.leaseTtlMs, and
// (d) opens/succeeds the injected breaker off the FINAL episode outcome
// (Only delivery.state ∈ {sent, unknown} with an unaccepted
// resolution may open it; a not_sent/safe_prewrite budget exhaustion never
// does — see the split in lib/approval-breaker.js's own tests).

async function schedulePtyApproval(input = {}, dependencies = {}) {
  const {
    sessionId, session, context, headlessWorker, broadcastFn, decisionPayload,
    options = {},
  } = input;
  const {
    broker, humanInputGeneration, currentProviderInteraction,
    sendApprovalKeystroke, getProvider, validateTransitionResult,
    issueApprovalWriteLease,
    breaker,
    currentPolicyRevision = null,
    isAutoPaused = null,
    // The LEDGER's answer to "is this approvalId already
    // terminal?". The broker evicts terminal episodes after episodeTtlMs, so
    // `broker.get()` alone cannot see a terminal row older than 60s and the
    // scheduler reused the same approvalId — an upsert the store's
    // immutability guard then silently dropped. Optional: a caller that
    // supplies no probe keeps the pre-fix in-memory-only behaviour.
    isPersistedTerminal = null,
    approveDelayMs = 100, verifyWindowMs = 500,
    budget = computeDeliveryBudget(),
    requireStable = true,
    stabilityGapMs = Number(process.env.CTM_APPROVAL_STABILITY_GAP_MS ?? 150),
    // Injectable clock/sleep so budget-racing tests never wait on real time.
    now = approvalClock ? approvalClock.now : Date.now,
    sleep = approvalClock ? approvalClock.sleep : defaultSleep,
  } = dependencies;
  const interaction = options.interaction;
  // The scheduler is now the sole issuer of the write lease — a
  // pre-issued `options.lease` is no longer read. Callers pass `optionIndex`
  // (or fall back to `optionScope`, resolved once via the interaction's own
  // options) and the lease is created fresh inside `deliver()`, i.e. strictly
  // after the broker's episode has already opened.
  const optionIndex = Number.isInteger(options.optionIndex) ? options.optionIndex : -1;
  const inputGeneration = humanInputGeneration(sessionId);
  const processGeneration = Number(session?._processGeneration || session?._launchGeneration || 0);
  const ptyProcess = session?.ptyProcess;
  const suppliedIdentity = options.runtimeEpisodeIdentity;
  const suppliedApprovalId = String(suppliedIdentity?.approvalId || '');
  const interactionPromptId = String(interaction?.promptId || '');
  const interactionProviderId = String(interaction?.providerId || '');
  const suppliedIdentityValid = !!suppliedIdentity
    && suppliedApprovalId.startsWith('shadow:')
    && !!sessionId && !!interactionPromptId && !!interactionProviderId
    && String(suppliedIdentity.sessionId || '') === sessionId
    && String(suppliedIdentity.fingerprint || '') === interactionPromptId
    && String(suppliedIdentity.providerId || '') === interactionProviderId;
  if (suppliedIdentity && !suppliedIdentityValid) {
    return {
      status: 'runtime_episode_identity_rejected', sent: false, verified: false,
      reasonCode: 'revalidation_mismatch', transition: { status: 'rejected', evidenceCode: 'revalidation_mismatch' }, episode: null,
      // This exits before processReceipt/sampleEvidence ever runs — the
      // mirror was never consulted, so the breaker was never spent either.
      consulted: false,
    };
  }
  const baseEpisodeKey = suppliedIdentityValid
    ? suppliedApprovalId
    : `pty:${sessionId}:${interaction?.providerId || 'unknown'}:${interaction?.promptId || 'missing'}:${inputGeneration}`;
  const baseApprovalId = suppliedIdentityValid
    ? suppliedApprovalId
    : `pty:${sessionId}:${interaction?.promptId || 'missing'}:${inputGeneration}`;
  const priorEpisode = broker.get(baseEpisodeKey);
  let ledgerTerminal = false;
  let terminalProbeFailed = false;
  if (priorEpisode?.phase !== 'terminal' && typeof isPersistedTerminal === 'function') {
    try {
      ledgerTerminal = (await isPersistedTerminal(baseApprovalId)) === true;
    } catch (error) {
      // Standalone legacy PTY calls retain their no-suffix fallback. A supplied
      // server identity must instead be verified before it can be reused.
      if (suppliedIdentityValid) terminalProbeFailed = true;
      else void error;
    }
  } else if (suppliedIdentityValid && priorEpisode?.phase !== 'terminal') {
    terminalProbeFailed = true;
  }
  if (suppliedIdentityValid && (terminalProbeFailed || priorEpisode?.phase === 'terminal' || ledgerTerminal)) {
    // This is a DEAD identity, never 'revalidation_mismatch' — its
    // own reason key, and an always-non-null episode the caller can release
    // via shadowApprovalEpisodes.releaseTerminal() so it is never re-supplied.
    const deadReasonCode = terminalProbeFailed ? 'runtime_episode_unverified' : 'runtime_episode_terminal';
    return {
      status: deadReasonCode, sent: false, verified: false,
      reasonCode: deadReasonCode, transition: { status: terminalProbeFailed ? 'unknown' : 'terminal', evidenceCode: deadReasonCode },
      episode: priorEpisode || {
        approvalId: baseApprovalId, ctmSessionId: sessionId, provider: interaction?.providerId || 'unknown',
        providerRequestIds: interaction?.promptId ? [interaction.promptId] : [],
        phase: 'terminal', outcome: 'unavailable',
        delivery: { state: 'not_attempted', attemptId: null, reasonCode: 'runtime_episode_terminal' },
      },
      // A dead/unverifiable identity is rejected before processReceipt
      // ever runs — never a breaker spend.
      consulted: false,
    };
  }
  const recurrenceKey = (priorEpisode?.phase === 'terminal' || ledgerTerminal)
    ? `:${_nextRecurrenceSuffix()}`
    : '';
  const episodeKey = `${baseEpisodeKey}${recurrenceKey}`;
  const deadlineAtMs = now() + Math.max(1, Number(options.scheduleTimeoutMs || budget.deadlineMs));
  let deadlineExceeded = false;
  let lastTransition = null;
  const preflightDiagnostics = [];
  // True only once the headless mirror is actually about to be sampled
  // (set immediately before the first currentProviderInteraction call in
  // sampleEvidence) — the single fact the breaker spend below is gated on.
  let consulted = false;

  const receipt = await broker.processReceipt({
    approvalId: `${baseApprovalId}${recurrenceKey}`,
    episodeKey,
    ctmSessionId: sessionId,
    provider: interaction?.providerId || context?.providerId || 'unknown',
    providerRequestIds: interaction?.promptId ? [interaction.promptId] : [],
    actionHash: interaction?.approval?.actionDigest || '',
    requestedAtMs: interaction?.observedAtMs || now(),
    processGeneration,
    deadlineAtMs,
    policyDecision: 'allow',
    policyTrace: [decisionPayload?.decidedBy || 'existing_kernel_decision'],
    // Derived budget, not the broker's own hard-coded fallback.
    maxAttempts: budget.attempts,
    retryDelaysMs: budget.retryDelaysMs,
  }, {
    sampleEvidence: async ({ attempt } = {}) => {
      // One 'approval-attempt' row per preflight attempt — every
      // exit of this callback (not just the final sample-B path) is an attempt.
      const emitAttempt = (evidenceCode, diagnostic = null) => {
        try { options.onAttempt?.({ attempt, evidenceCode, diagnostic }); } catch (error) { void error; /* expected: diagnostics are best-effort */ }
      };
      // The SINGLE breaker spend point in the whole delivery path —
      // spent here, on the first preflight attempt of THIS schedule call,
      // strictly before the mirror is consulted. Every not-sent exit above
      // this point in the caller (dedup, policy kernel, deny lane, repeat-
      // escalation, dispatch-fence) returns without ever reaching here, so
      // none of them can burn a token. `source:'human_pending'` bypasses the
      // breaker entirely, exactly as it always has.
      if (attempt === 1 && options.source !== 'human_pending') {
        const gate = breaker && interactionPromptId ? breaker.allow(sessionId, interactionPromptId) : { ok: true };
        if (!gate.ok) {
          const breakerRefusal = gate.reasonCode === 'bucket_empty' ? 'attempts_exhausted' : 'breaker_open';
          emitAttempt(breakerRefusal);
          // terminal:true — the broker takes this as a hard stop with zero
          // retries (lib/approval-broker.js's `sample?.terminal === true`
          // check), never a safe_prewrite budget exhaustion that would retry.
          return { state: 'missing', evidenceCode: breakerRefusal, terminal: true };
        }
      }
      consulted = true;
      // Two-sample stability. Sample A establishes a baseline fp;
      // after stabilityGapMs, sample B must see the SAME fp (plus
      // present+samePrompt) to count as deliverable evidence. Both samples
      // together are ONE preflight attempt against budget.attempts.
      const sampleA = await currentProviderInteraction(
        sessionId, interaction, headlessWorker, options.snapshotProvider, { requireStable: false },
      );
      if (sampleA?.terminal) {
        emitAttempt(sampleA.evidenceCode);
        return { state: 'missing', evidenceCode: sampleA.evidenceCode, terminal: true };
      }
      if (now() >= deadlineAtMs) {
        deadlineExceeded = true;
        emitAttempt('approval_deadline_exceeded');
        return { state: 'missing', evidenceCode: 'approval_deadline_exceeded' };
      }
      if (!sampleA || sampleA.unavailable) {
        const snapshot = sampleA?.snapshot || {};
        const evidenceCode = snapshot.evidenceCode || sampleA?.evidenceCode || 'preflight_unavailable';
        emitAttempt(evidenceCode);
        return {
          state: 'missing',
          evidenceCode,
          writesPending: snapshot.writesPending === true,
          frameGeneration: snapshot.frameGeneration || 0,
          queueWaitMs: snapshot.queueWaitMs || 0,
        };
      }

      const remainingMs = Math.max(0, deadlineAtMs - now());
      if (remainingMs <= 0) {
        deadlineExceeded = true;
        emitAttempt('approval_deadline_exceeded');
        return { state: 'missing', evidenceCode: 'approval_deadline_exceeded' };
      }
      await sleep(Math.min(stabilityGapMs, remainingMs));
      if (now() >= deadlineAtMs) {
        deadlineExceeded = true;
        emitAttempt('approval_deadline_exceeded');
        return { state: 'missing', evidenceCode: 'approval_deadline_exceeded' };
      }

      const sampleB = requireStable
        ? await currentProviderInteraction(
          sessionId, interaction, headlessWorker, options.snapshotProvider,
          { requireStable: true, priorFp: sampleA.snapshot?.fp || '', priorApprovalFp: sampleA.snapshot?.approvalFp || '' },
        )
        : sampleA;
      if (sampleB?.terminal) {
        emitAttempt(sampleB.evidenceCode);
        return { state: 'missing', evidenceCode: sampleB.evidenceCode, terminal: true };
      }
      const snapshot = sampleB?.snapshot || {};
      const deliverable = !!sampleB && sampleB.unavailable !== true
        && sampleB.samePrompt === true && (!requireStable || sampleB.stable === true);
      if (!deliverable && preflightDiagnostics.length < 3) preflightDiagnostics.push(preflightDiagnostic(sampleA.snapshot, snapshot));
      const evidenceCode = deliverable ? 'same_prompt' : (sampleB?.evidenceCode || 'prompt_not_stable');
      emitAttempt(evidenceCode, deliverable ? null : preflightDiagnostic(sampleA.snapshot, snapshot));
      return {
        state: deliverable ? 'present' : 'missing',
        evidenceCode,
        writesPending: snapshot.writesPending === true,
        frameGeneration: snapshot.frameGeneration || 0,
        queueWaitMs: snapshot.queueWaitMs || 0,
      };
    },
    deliver: async ({ attemptId }) => {
      const remainingMs = Math.max(0, deadlineAtMs - now());
      if (remainingMs > 0) await sleep(Math.min(approveDelayMs, remainingMs));
      if (now() >= deadlineAtMs) {
        deadlineExceeded = true;
        return {
          attemptId,
          state: 'not_sent',
          retryClass: 'safe_prewrite',
          evidenceCode: 'approval_deadline_exceeded',
          deadlineExceeded: true,
        };
      }
      if (optionIndex < 0 || !interaction?.approval?.options?.[optionIndex]) {
        return {
          attemptId,
          state: 'not_sent',
          retryClass: 'safe_prewrite',
          evidenceCode: 'lease_or_writer_rejected',
        };
      }
      // The lease is issued HERE — inside the scheduler, strictly after
      // the broker episode opened (broker.open() already ran, synchronously
      // ahead of this callback, as the first step of processReceipt) — for
      // budget.leaseTtlMs, not a bare literal.
      let lease;
      try {
        lease = issueApprovalWriteLease({
          sessionId,
          interaction,
          optionIndex,
          humanInputGeneration: humanInputGeneration(sessionId),
          nowMs: now(),
          ttlMs: budget.leaseTtlMs,
        });
      } catch (error) {
        return {
          attemptId,
          state: 'not_sent',
          retryClass: 'safe_prewrite',
          evidenceCode: error?.message || 'lease_or_writer_rejected',
        };
      }
      try {
        const result = await sendApprovalKeystroke(session, context, headlessWorker, {
          interaction,
          lease,
          sessionId,
          optionIndex,
          humanInputGeneration: humanInputGeneration(sessionId),
          source: options.source,
          preWriteValidate: () => {
            if (humanInputGeneration(sessionId) !== inputGeneration
                || Number(session?._processGeneration || session?._launchGeneration || 0) !== processGeneration
                || session?.ptyProcess !== ptyProcess) return { valid: false, reasonCode: 'revalidation_mismatch' };
            if (options.source !== 'human_pending' && typeof isAutoPaused === 'function'
                && isAutoPaused(sessionId)) return { valid: false, reasonCode: 'auto_paused' };
            if (!options.expectedPolicyRevision) return { valid: true };
            if (typeof currentPolicyRevision !== 'function') return { valid: false, reasonCode: 'revalidation_mismatch' };
            try {
              const current = currentPolicyRevision();
              return current && current === options.expectedPolicyRevision
                ? { valid: true }
                : { valid: false, reasonCode: 'revalidation_mismatch' };
            } catch (error) { return { valid: false, reasonCode: 'revalidation_mismatch' }; }
          },
        });
        // A refusal BEFORE the PTY write (lease/mutex/user-driving) is
        // not_sent/safe_prewrite — retried within budget, never breaker fuel.
        // Only a throw AFTER the write starts is unsafe/unknown.
        if (result && result.sent === true) {
          return {
            attemptId,
            state: 'sent',
            retryClass: 'none',
            evidenceCode: 'provider_input_executed',
            providerRequestId: interaction?.promptId || '',
          };
        }
        if (result && result.refusedBeforeWrite === true) {
          return {
            attemptId,
            state: 'not_sent',
            retryClass: 'safe_prewrite',
            evidenceCode: result.reasonCode || 'lease_or_writer_rejected',
          };
        }
        return {
          attemptId,
          state: 'unknown',
          retryClass: 'unsafe_possible_duplicate',
          evidenceCode: (result && result.reasonCode) || 'writer_callback_failed',
          providerRequestId: interaction?.promptId || '',
        };
      } catch (error) {
        return {
          attemptId,
          state: 'unknown',
          retryClass: 'unsafe_possible_duplicate',
          evidenceCode: error?.code || 'writer_callback_failed',
          providerRequestId: interaction?.promptId || '',
        };
      }
    },
    waitForResolution: async () => {
      await sleep(Number(options.verifyDelayMs || verifyWindowMs));
      const after = await currentProviderInteraction(
        sessionId, interaction, headlessWorker,
        options.verifySnapshotProvider || options.snapshotProvider,
        { requireStable: false },
      );
      const provider = getProvider(interaction?.providerId);
      const transition = after && provider && typeof provider.verifyTransition === 'function'
        ? provider.verifyTransition(
          interaction,
          after.interaction,
          interaction,
          interaction.approval.options[optionIndex],
        )
        : { status: 'unavailable', evidenceCode: 'transition_evidence_unavailable' };
      const valid = validateTransitionResult(transition);
      lastTransition = valid
        ? transition
        : { status: 'unavailable', evidenceCode: 'transition_evidence_unavailable' };
      if (headlessWorker && session.id) {
        try {
          headlessWorker.postMessage({
            type: 'verify-end',
            sessionId: session.id,
            failed: !(valid && transition.status === 'resolved'),
          });
        } catch (error) { void error; }
      }
      // A resolution the broker's RESOLUTIONS set doesn't recognize
      // used to be laundered into a manual-review episode. `failed` IS in
      // that set, so an unresolved transition now terminalizes directly as
      // provider_failed/transition_unverified and the breaker (below) opens
      // on it — no reviewer detour for a plain "sent but didn't verify".
      return valid && transition.status === 'resolved'
        ? { resolution: 'accepted', evidenceCode: transition.evidenceCode }
        : { resolution: 'failed', evidenceCode: 'transition_unverified' };
    },
  });

  const episode = receipt.episode;
  const verified = episode?.outcome === 'approved';
  const deliveryState = episode?.delivery?.state;
  const sent = ['sent', 'acknowledged', 'unknown'].includes(deliveryState);
  if (receipt.joined) {
    return {
      status: 'skipped-stale',
      sent: false,
      verified: false,
      transition: { status: 'skipped-stale', evidenceCode: 'episode_joined' },
      episode,
      consulted,
    };
  }
  const promptId = interaction?.promptId || '';
  if (verified) {
    broadcastFn(sessionId, session, decisionPayload);
    // A clean delivery closes the breaker and refills its bucket.
    if (breaker && promptId) breaker.succeed(sessionId, promptId);
  } else if (breaker && promptId && (deliveryState === 'sent' || deliveryState === 'unknown')) {
    // ONLY a sent-or-unknown delivery whose resolution wasn't
    // accepted may open the breaker — a not_sent/safe_prewrite budget
    // exhaustion (deliveryState stays 'not_sent') never does.
    breaker.open(sessionId, promptId, 'transition_unverified');
  }
  const status = verified ? 'resolved'
    : (deadlineExceeded ? 'timeout' : (lastTransition?.status || episode?.outcome || 'unavailable'));
  return {
    status,
    sent,
    verified,
    transition: lastTransition || {
      status,
      evidenceCode: episode?.delivery?.reasonCode || (verified ? 'provider_resolved' : 'provider_unavailable'),
    },
    episode,
    preflightDiagnostics,
    consulted,
  };
}

// Test seam: null in production, so Date.now and
// timers/promises.setTimeout apply. approval-agent validates the lease on approvalNow(), the same
// clock that issued it.
let approvalClock = null;
function approvalNow() { return approvalClock ? approvalClock.now() : Date.now(); }
function _setApprovalClock(clock) { approvalClock = clock || null; }

module.exports = { schedulePtyApproval, approvalNow, _setApprovalClock };
