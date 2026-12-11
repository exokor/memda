'use strict';

function createRecoverySchedulingPolicy(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const starvationAlarmMs = Math.max(1_000, Number(
    options.starvationAlarmMs ?? process.env.CTM_RECOVERY_STARVATION_ALARM_MS,
  ) || 10 * 60 * 1_000);
  const pacedDegradationEnabled = options.pacedDegradationEnabled !== undefined
    ? options.pacedDegradationEnabled !== false
    : process.env.CTM_RECOVERY_PACED_DEGRADATION !== '0';
  const consumeMinimumProgressToken = typeof options.consumeMinimumProgressToken === 'function'
    ? options.consumeMinimumProgressToken
    : () => false;
  const jobs = new Map();

  function evaluate({ jobName, pressure = {}, hardGate = null, status = {}, backlog = {} } = {}) {
    const name = String(jobName || '').trim() || 'recovery';
    const state = jobs.get(name) || {
      lastTokenGeneration: 0,
      lastProgressCursor: null,
      pendingSince: 0,
      lastForcedAt: 0,
      hardGateSince: 0,
      hardGateReason: null,
    };
    jobs.set(name, state);

    const hardAllowed = !hardGate || hardGate.allowed !== false;
    const hardReason = hardAllowed ? null : String(hardGate.reason || 'hard-gate');
    const reasonBreakdown = {
      hard: hardReason,
      activeThrash: pressure.activeThrash === true,
      shedding: pressure.shedding === true,
    };
    if (!hardAllowed) {
      if (state.hardGateReason !== hardReason) {
        state.hardGateReason = hardReason;
        state.hardGateSince = now();
      }
      const defaultDenialMs = hardReason === 'sleep-wake-grace' ? 45_000
        : ['restore-admission', 'restore-storm', 'db-worker-degraded', 'conversation-import-running'].includes(hardReason)
          ? 10 * 60 * 1_000 : Infinity;
      const configuredDenialMs = Number(hardGate?.maxDenialMs);
      const maxDenialMs = Number.isFinite(configuredDenialMs) && configuredDenialMs > 0
        ? Math.max(1_000, configuredDenialMs) : defaultDenialMs;
      if (Number.isFinite(maxDenialMs) && now() - state.hardGateSince >= maxDenialMs) {
        state.hardGateSince = now();
        return allowed('hard-gate-deadline', 0.25, true, reasonBreakdown);
      }
      return denied(hardReason, reasonBreakdown);
    }
    state.hardGateSince = 0;
    state.hardGateReason = null;

    if (!pacedDegradationEnabled && pressure.shedding === true) {
      return denied('load-shedding-legacy', reasonBreakdown);
    }
    const generation = Math.max(0, Number(pressure.batchTokenGeneration) || 0);
    if (pressure.activeThrash !== true) {
      // Chronic capacity pressure is intentionally full-speed for recovery. Retire any token
      // issued during that green period so a later real-thrash window is not stuck on a stale
      // generation that this job already progressed through at full pace.
      state.lastTokenGeneration = Math.max(state.lastTokenGeneration, generation);
      if (pressure.allowBatchSlice === true) consumeMinimumProgressToken();
      clearPendingIfDone(state, status, backlog);
      return allowed('green', 1, false, reasonBreakdown);
    }

    const progressCursor = Math.max(0, Number(status.productiveSteps) || 0);
    const pending = Number(backlog.count) > 0
      || Number(backlog.lagBytes) > 0
      || Number(status.remaining) > 0
      || status.lastResult?.hasMore === true;
    if (pending) {
      if (state.lastProgressCursor !== progressCursor) {
        state.lastProgressCursor = progressCursor;
        state.pendingSince = now();
      } else if (state.pendingSince <= 0) {
        state.pendingSince = now();
      }
    } else {
      state.pendingSince = 0;
      state.lastProgressCursor = progressCursor;
    }

    if (generation > 0 && generation > state.lastTokenGeneration) {
      state.lastTokenGeneration = generation;
      // The load-pressure controller only issues the next generation after the outstanding
      // global token is consumed. Every recovery job may still observe this generation once;
      // consuming it changes controller issuance state, not the immutable generation number.
      consumeMinimumProgressToken();
      return allowed('minimum-progress-token', 0.5, false, reasonBreakdown);
    }

    const starvationBase = Math.max(state.pendingSince, state.lastForcedAt);
    if (pending && starvationBase > 0 && now() - starvationBase >= starvationAlarmMs) {
      state.lastForcedAt = now();
      return allowed('starvation-deadline', 0.5, true, reasonBreakdown);
    }
    return denied('active-thrash', reasonBreakdown);
  }

  function clearPendingIfDone(state, status, backlog = {}) {
    if (Number(backlog.count) <= 0 && Number(backlog.lagBytes) <= 0
        && Number(status.remaining) <= 0 && status.lastResult?.hasMore !== true) {
      state.pendingSince = 0;
    }
  }

  return { evaluate, starvationAlarmMs };
}

function allowed(reason, sliceBudgetScale, forced, reasonBreakdown) {
  return { allowed: true, reason, sliceBudgetScale, forced, reasonBreakdown };
}

function denied(reason, reasonBreakdown) {
  return { allowed: false, reason, sliceBudgetScale: 0, forced: false, reasonBreakdown };
}

module.exports = { createRecoverySchedulingPolicy };
