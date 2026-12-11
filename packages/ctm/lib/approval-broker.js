'use strict';

const {
  createApprovalEpisode,
  reduceApprovalEpisode,
} = require('./approval-episode-v2');

const PREFLIGHT_RETRY_DELAYS_MS = Object.freeze([250, 750]);
const DELIVERY_RESULTS = new Set(['not_sent', 'sent', 'acknowledged', 'unknown']);
const RESOLUTIONS = new Set(['accepted', 'declined', 'cancelled', 'cleared', 'failed']);

function createApprovalBroker(options = {}) {
  const evaluatePolicy = typeof options.evaluatePolicy === 'function'
    ? options.evaluatePolicy
    : async () => ({ decision: 'ask', trace: ['policy_unavailable'] });
  const recordEvent = typeof options.recordEvent === 'function' ? options.recordEvent : async () => {};
  const reviewer = typeof options.reviewer === 'function'
    ? options.reviewer
    : async () => ({ result: 'unavailable', reasonCode: 'reviewer_unavailable' });
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : ms => new Promise(resolve => setTimeout(resolve, ms));
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const makeAttemptId = typeof options.makeAttemptId === 'function'
    ? options.makeAttemptId
    : (() => { let sequence = 0; return () => `approval-attempt-${Date.now()}-${++sequence}`; })();
  const log = typeof options.log === 'function' ? options.log : () => {};
  // Retry timing/attempt-count is derived from computeDeliveryBudget()
  // via the request (lib/pty-approval-scheduler.js sets request.retryDelaysMs /
  // request.maxAttempts from `budget`), never a bare module constant. A caller
  // that doesn't supply a budget (existing non-PTY adapters/tests) keeps today's
  // exact numbers — computeDeliveryBudget()'s own defaults are these same values.
  const defaultRetryDelaysMs = PREFLIGHT_RETRY_DELAYS_MS;
  // Terminal episodes are evicted lazily (no timers) once older
  // than episodeTtlMs, swept on open()/get() — lib/approval-broker.js:29 no
  // longer grows without bound under a detection storm ("Detection
  // storm replay").
  const episodeTtlMs = Math.max(1, Number(options.episodeTtlMs ?? 60000) || 60000);

  const episodes = new Map();
  const runs = new Map();
  const reviewerRuns = new Map();

  function sweepTerminalEpisodes() {
    const nowMs = now();
    for (const [key, state] of episodes) {
      if (state.phase === 'terminal' && state.terminalAtMs > 0 && (nowMs - state.terminalAtMs) > episodeTtlMs) {
        episodes.delete(key);
      }
    }
  }

  function keyFor(request) {
    return String(request?.episodeKey || '').trim();
  }

  function current(key) {
    return episodes.get(key) || null;
  }

  function transition(key, type, patch = {}) {
    const state = current(key);
    if (!state) throw Object.assign(new Error('approval episode missing'), { code: 'CTM_APPROVAL_EPISODE_MISSING' });
    const result = reduceApprovalEpisode(state, {
      type,
      sequence: state.sequence + 1,
      atMs: now(),
      ...patch,
    });
    if (!result.ok) {
      const error = new Error(`Approval episode transition rejected: ${result.violation}`);
      error.code = 'CTM_APPROVAL_EPISODE_TRANSITION_REJECTED';
      error.reasonCode = result.violation;
      throw error;
    }
    episodes.set(key, result.state);
    return result.state;
  }

  async function emit(name, state, details = {}) {
    try {
      await recordEvent(name, state, details);
    } catch (error) {
      log('[approval-broker] recorder failed', error?.message || 'unknown');
    }
  }

  async function open(request) {
    sweepTerminalEpisodes();
    const key = keyFor(request);
    if (!key) throw Object.assign(new Error('episodeKey required'), { code: 'CTM_APPROVAL_EPISODE_KEY_REQUIRED' });
    const existing = current(key);
    if (existing) return existing;
    const state = createApprovalEpisode({ ...request, requestedAtMs: request.requestedAtMs || now() });
    episodes.set(key, state);
    await emit('approval_episode_opened', state, {
      providerRequestId: state.providerRequestIds[0] || '',
    });
    return state;
  }

  async function terminalEvent(key, details = {}) {
    const state = current(key);
    if (state?.phase === 'terminal') await emit('approval_episode_terminal', state, details);
    return state;
  }

  async function unavailableAfterManual(key, manual, reasonCode) {
    if (!manual.approved) return manual.episode;
    transition(key, 'unavailable', { reasonCode });
    return terminalEvent(key, { reasonCode });
  }

  async function manualize(key, reasonCode, requestedReviewer = reviewer) {
    let state = current(key);
    if (!state || state.phase === 'terminal') return { episode: state, approved: false };
    if (state.reviewerCalls === 0) {
      state = transition(key, 'manual_review_started', { actionSurface: 'recovery' });
      await emit('approval_manual_review_started', state, { reasonCode, actionSurface: 'recovery' });
    }
    let reviewRun = reviewerRuns.get(key);
    if (!reviewRun) {
      reviewRun = Promise.resolve()
        .then(() => requestedReviewer({ episode: current(key), reasonCode }))
        .catch(error => ({ result: 'unavailable', reasonCode: error?.code || 'reviewer_failed' }));
      reviewerRuns.set(key, reviewRun);
    }
    const result = await reviewRun;
    state = current(key);
    if (!state || state.phase === 'terminal') return { episode: state, approved: false };
    if (result?.result === 'approved') {
      state = transition(key, 'reviewer_decided', { decision: 'allow' });
      return { episode: state, approved: true };
    }
    if (result?.result === 'denied') {
      state = transition(key, 'reviewer_decided', { decision: 'deny' });
      await terminalEvent(key, { reasonCode: result.reasonCode || 'reviewer_denied' });
      return { episode: state, approved: false };
    }
    state = transition(key, 'reviewer_unavailable', {
      reasonCode: result?.reasonCode || 'reviewer_unavailable',
    });
    await terminalEvent(key, { reasonCode: result?.reasonCode || reasonCode || 'reviewer_unavailable' });
    return { episode: state, approved: false };
  }

  async function processImpl(request, adapter = {}) {
    const key = keyFor(request);
    let state = await open(request);
    if (state.phase === 'terminal') return state;

    if (state.phase === 'received') state = transition(key, 'admit');
    const policy = await evaluatePolicy({ request, episode: state });
    const decision = ['allow', 'ask', 'deny'].includes(policy?.decision) ? policy.decision : 'ask';
    state = transition(key, 'policy_decided', {
      decision,
      trace: Array.isArray(policy?.trace) ? policy.trace : [policy?.reasonCode || 'policy_unavailable'],
    });
    await emit('approval_policy_decided', state, {
      reasonCode: policy?.reasonCode || '',
      latencyMs: Math.max(0, now() - state.requestedAtMs),
    });

    if (decision === 'deny') {
      state = transition(key, 'provider_resolved', { resolution: 'declined', reasonCode: 'policy_deny' });
      await emit('approval_provider_resolved', state, { reasonCode: 'policy_deny' });
      return terminalEvent(key, { reasonCode: 'policy_deny' });
    }
    if (decision === 'ask') {
      const manual = await manualize(key, policy?.reasonCode || 'manual_review', adapter.reviewer || reviewer);
      if (!manual.approved) return manual.episode;
      state = manual.episode;
    }

    const needsEvidence = typeof adapter.sampleEvidence === 'function';
    if (needsEvidence && state.phase === 'policy_decided') state = transition(key, 'await_evidence');
    const maxAttempts = state.retry.maxAttempts;
    // Read from the request (lib/pty-approval-scheduler.js sets this
    // from computeDeliveryBudget()); default matches the earlier constant.
    const retryDelaysMs = Array.isArray(request.retryDelaysMs) && request.retryDelaysMs.length
      ? request.retryDelaysMs
      : defaultRetryDelaysMs;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      state = current(key);
      let sample = { state: 'present', evidenceCode: 'structured_request' };
      if (needsEvidence) {
        try {
          sample = await adapter.sampleEvidence({
            request,
            episode: state,
            attempt: attempt + 1,
            deadlineAtMs: request.deadlineAtMs || 0,
          });
        } catch (error) {
          sample = { state: 'missing', evidenceCode: error?.code || 'snapshot_failed' };
        }
        await emit('approval_preflight_sampled', state, {
          attempt: attempt + 1,
          evidenceCode: sample?.evidenceCode || 'snapshot_invalid',
          reasonCode: sample?.state || 'missing',
          queueWaitMs: sample?.queueWaitMs || 0,
          frameGeneration: sample?.frameGeneration || 0,
          writesPending: sample?.writesPending === true,
        });
        if (sample?.state !== 'present') {
          state = transition(key, 'preflight_unavailable', {
            reasonCode: sample?.evidenceCode || 'snapshot_missing',
            nextAtMs: attempt < retryDelaysMs.length
              ? now() + retryDelaysMs[attempt]
              : 0,
          });
          // A terminal evidence code (host_contract_mismatch, or the
          // deadline itself) gets ZERO retries — it is never "safe_prewrite"
          // exhaustion, it is a hard stop.
          if (sample?.evidenceCode === 'approval_deadline_exceeded' || sample?.terminal === true) {
            const reasonCode = sample?.evidenceCode || 'approval_deadline_exceeded';
            transition(key, 'unavailable', { reasonCode });
            return terminalEvent(key, { reasonCode });
          }
          if (attempt < maxAttempts - 1) {
            await sleep(retryDelaysMs[attempt] || retryDelaysMs.at(-1));
            continue;
          }
          const manual = await manualize(key, 'preflight_exhausted', adapter.reviewer || reviewer);
          return unavailableAfterManual(key, manual, 'evidence_still_unavailable');
        }
      }

      const attemptId = makeAttemptId();
      state = transition(key, 'delivery_started', { attemptId });
      let delivery;
      try {
        delivery = typeof adapter.deliver === 'function'
          ? await adapter.deliver({ request, episode: state, sample, attemptId })
          : { state: 'not_sent', retryClass: 'safe_prewrite', evidenceCode: 'delivery_unavailable' };
      } catch (error) {
        delivery = {
          state: error?.callbackMayHaveRun === true ? 'unknown' : 'not_sent',
          retryClass: error?.callbackMayHaveRun === true ? 'unsafe_possible_duplicate' : 'safe_prewrite',
          evidenceCode: error?.code || 'delivery_failed',
        };
      }
      if (!DELIVERY_RESULTS.has(delivery?.state)) {
        state = transition(key, 'provider_failed', { reasonCode: 'delivery_result_invalid' });
        return terminalEvent(key, { reasonCode: 'delivery_result_invalid' });
      }
      state = transition(key, 'delivery_result', {
        deliveryState: delivery.state,
        reasonCode: delivery.evidenceCode || '',
      });
      await emit('approval_delivery_attempted', state, {
        providerRequestId: delivery.providerRequestId || request.providerRequestIds?.[0] || '',
        evidenceCode: delivery.evidenceCode || '',
        reasonCode: delivery.retryClass || 'none',
      });
      if (delivery.state === 'not_sent' && delivery.deadlineExceeded === true) {
        transition(key, 'unavailable', { reasonCode: 'approval_deadline_exceeded' });
        return terminalEvent(key, { reasonCode: 'approval_deadline_exceeded' });
      }

      if (delivery.state === 'not_sent') {
        state = transition(key, 'preflight_unavailable', {
          reasonCode: delivery.evidenceCode || 'callback_not_run',
          nextAtMs: attempt < retryDelaysMs.length
            ? now() + retryDelaysMs[attempt]
            : 0,
        });
        if (delivery.retryClass === 'safe_prewrite' && attempt < maxAttempts - 1) {
          await sleep(retryDelaysMs[attempt] || retryDelaysMs.at(-1));
          continue;
        }
        const manual = await manualize(key, 'delivery_not_sent', adapter.reviewer || reviewer);
        return unavailableAfterManual(key, manual, 'delivery_still_not_sent');
      }

      let resolution;
      try {
        resolution = typeof adapter.waitForResolution === 'function'
          ? await adapter.waitForResolution({ request, episode: state, delivery })
          : { resolution: 'unavailable', evidenceCode: 'provider_resolution_unavailable' };
      } catch (error) {
        resolution = { resolution: 'unavailable', evidenceCode: error?.code || 'provider_resolution_failed' };
      }
      if (!RESOLUTIONS.has(resolution?.resolution)) {
        const manual = await manualize(key, resolution?.evidenceCode || 'delivery_unknown', adapter.reviewer || reviewer);
        return unavailableAfterManual(key, manual, 'provider_resolution_still_unknown');
      }
      state = transition(key, 'provider_resolved', {
        resolution: resolution.resolution,
        reasonCode: resolution.evidenceCode || '',
      });
      await emit('approval_provider_resolved', state, {
        evidenceCode: resolution.evidenceCode || '',
        reasonCode: resolution.resolution,
      });
      return terminalEvent(key, { reasonCode: resolution.evidenceCode || resolution.resolution });
    }

    const manual = await manualize(key, 'preflight_exhausted', adapter.reviewer || reviewer);
    return unavailableAfterManual(key, manual, 'preflight_still_exhausted');
  }

  function startProcess(request, adapter = {}) {
    const key = keyFor(request);
    const existing = current(key);
    if (existing?.phase === 'terminal') return { run: Promise.resolve(existing), joined: true };
    const active = runs.get(key);
    if (active) return { run: active, joined: true };
    const run = processImpl(request, adapter).finally(() => runs.delete(key));
    runs.set(key, run);
    return { run, joined: false };
  }

  function process(request, adapter = {}) {
    return startProcess(request, adapter).run;
  }

  async function processReceipt(request, adapter = {}) {
    const started = startProcess(request, adapter);
    return { episode: await started.run, joined: started.joined };
  }

  function interrupt(episodeKey, reasonCode = 'interrupted') {
    const state = current(String(episodeKey || ''));
    if (!state || state.phase === 'terminal') return state;
    const next = transition(state.episodeKey, 'interrupt', { reasonCode });
    void terminalEvent(state.episodeKey, { reasonCode });
    return next;
  }

  return Object.freeze({
    open,
    process,
    processReceipt,
    interrupt,
    get: episodeKey => { sweepTerminalEpisodes(); return current(String(episodeKey || '')); },
    snapshot: () => Object.freeze([...episodes.values()]),
    size: () => episodes.size,
  });
}

module.exports = {
  PREFLIGHT_RETRY_DELAYS_MS,
  createApprovalBroker,
};
