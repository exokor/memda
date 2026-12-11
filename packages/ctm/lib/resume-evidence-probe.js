'use strict';

const DEFAULT_PROBE_DELAY_MS = 1500;
const DEFAULT_PROBE_INTERVAL_MS = 2000;
const DEFAULT_PROBE_MAX_ATTEMPTS = 5;
const DEFAULT_PROBE_T2_INTERVAL_MS = 15000;
const DEFAULT_PROBE_T2_MAX_ATTEMPTS = 7;
const PROBE_RESPONSE_WINDOW_MS = 1000;

function finiteNonNegative(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function resumeEvidenceProbeEnabled(env = process.env) {
  return String(env.CTM_RESUME_EVIDENCE_PROBE || '') === '1';
}

function resumeProbeTelemetryEnabled(env = process.env) {
  return String(env.CTM_RESUME_PROBE_TELEMETRY || '') !== '0';
}

function resumeProbeEscalationEnabled(env = process.env) {
  return String(env.CTM_RESUME_PROBE_ESCALATION || '') !== '0';
}

function evidenceProbeDecision({
  paintedAt,
  liveComposerSeenAt,
  now,
  probesSoFar = 0,
  lastProbeAt = 0,
  dialogOpen = false,
  probeDelayMs = DEFAULT_PROBE_DELAY_MS,
  probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS,
  maxAttempts = DEFAULT_PROBE_MAX_ATTEMPTS,
  t2IntervalMs = DEFAULT_PROBE_T2_INTERVAL_MS,
  t2MaxAttempts = DEFAULT_PROBE_T2_MAX_ATTEMPTS,
  escalationEnabled = true,
} = {}) {
  if (dialogOpen) return { probe: false, reason: 'dialog-open', nextCheckMs: null };
  if (liveComposerSeenAt != null) return { probe: false, reason: 'have-evidence', nextCheckMs: null };

  const delay = Math.max(0, finiteNonNegative(probeDelayMs, DEFAULT_PROBE_DELAY_MS));
  const interval = Math.max(0, finiteNonNegative(probeIntervalMs, DEFAULT_PROBE_INTERVAL_MS));

  // Before the child's first-draw
  // evidence exists, its event loop has not started — crossterm's EventStream (and the SIGWINCH
  // handler it installs) is constructed lazily on first poll, which happens only after the rollout
  // load finishes. SIGWINCH's default disposition is ignore, so a probe written into this window is
  // not delayed, it is destroyed by the kernel with zero chance of ever being observed. Never issue
  // it — this is the gate the pre-existing 'not-painted' dead end (nextCheckMs:null, permanent) did
  // not enforce. Unlike that dead end, this rechecks at the tier-1 cadence so that once first-draw
  // evidence lands, probing resumes without needing a second external trigger.
  if (paintedAt == null) {
    return { probe: false, reason: 'child-not-listening', nextCheckMs: delay || interval || 1 };
  }

  const at = finiteNonNegative(now);
  const painted = finiteNonNegative(paintedAt);
  const sincePaint = Math.max(0, at - painted);
  if (sincePaint < delay) {
    return { probe: false, reason: 'too-early', nextCheckMs: delay - sincePaint };
  }

  const attempts = Math.max(0, Math.floor(finiteNonNegative(probesSoFar)));
  const budget = Math.max(0, Math.floor(finiteNonNegative(maxAttempts, DEFAULT_PROBE_MAX_ATTEMPTS)));
  if (attempts >= budget) {
    const t2Interval = Math.max(
      1,
      finiteNonNegative(t2IntervalMs, DEFAULT_PROBE_T2_INTERVAL_MS),
    );
    // Budget exhausted with escalation off used to
    // return nextCheckMs:null — a permanent dead end for a still-live attempt. Keep
    // rechecking at the tier-2 cadence: no further probes are ever issued from this branch
    // (escalation stays off), but a passively-observed 'have-evidence' resolution must still be
    // reachable instead of the attempt being stuck reporting stale state forever.
    if (!escalationEnabled) {
      return { probe: false, reason: 'probe-budget-spent', nextCheckMs: t2Interval };
    }
    const t2Budget = Math.max(
      0,
      Math.floor(finiteNonNegative(t2MaxAttempts, DEFAULT_PROBE_T2_MAX_ATTEMPTS)),
    );
    if (attempts >= budget + t2Budget) {
      // Total cap (5 + 7 = 12) reached: no more probes, ever, for this attempt — but the
      // same reasoning as above applies, so this recheck at the tier-2 cadence rather than dead-end.
      return { probe: false, reason: 'probe-cap-reached', nextCheckMs: t2Interval, tier: 2 };
    }
    if (attempts === budget) {
      const sinceLast = lastProbeAt > 0 ? Math.max(0, at - finiteNonNegative(lastProbeAt)) : 0;
      if (sinceLast < t2Interval) {
        return {
          probe: false,
          reason: 'probe-budget-spent',
          nextCheckMs: t2Interval,
          tier: 2,
        };
      }
    } else {
      const last = finiteNonNegative(lastProbeAt);
      const sinceLast = last > 0 ? Math.max(0, at - last) : t2Interval;
      if (last > 0 && sinceLast < t2Interval) {
        return {
          probe: false,
          reason: 'debounced',
          nextCheckMs: t2Interval - sinceLast,
          tier: 2,
        };
      }
    }
    return {
      probe: true,
      reason: 'probe-for-evidence-t2',
      nextCheckMs: t2Interval,
      tier: 2,
    };
  }

  const last = finiteNonNegative(lastProbeAt);
  const sinceLast = last > 0 ? Math.max(0, at - last) : interval;
  if (last > 0 && sinceLast < interval) {
    return { probe: false, reason: 'debounced', nextCheckMs: interval - sinceLast };
  }

  return { probe: true, reason: 'probe-for-evidence', nextCheckMs: interval };
}

module.exports = {
  DEFAULT_PROBE_DELAY_MS,
  DEFAULT_PROBE_INTERVAL_MS,
  DEFAULT_PROBE_MAX_ATTEMPTS,
  DEFAULT_PROBE_T2_INTERVAL_MS,
  DEFAULT_PROBE_T2_MAX_ATTEMPTS,
  PROBE_RESPONSE_WINDOW_MS,
  evidenceProbeDecision,
  resumeEvidenceProbeEnabled,
  resumeProbeEscalationEnabled,
  resumeProbeTelemetryEnabled,
};
