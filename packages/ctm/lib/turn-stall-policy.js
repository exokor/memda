'use strict';

const {
  TURN_OUTPUT_QUIET_BACKSTOP_MS,
  turnOutputQuietBackstopDecision,
} = require('./turn-output-quiet-backstop');

function finiteTimestamp(value) {
  const timestamp = Number(value);
  return Number.isFinite(timestamp) && timestamp > 0 ? timestamp : 0;
}

function evidenceAge(now, timestamp) {
  const value = finiteTimestamp(timestamp);
  return value ? Math.max(0, now - value) : null;
}

function evaluateTurnStall({
  now = 0,
  turnOpenAt = 0,
  lastPtyAt = 0,
  lastBusyAt = 0,
  lastHookAt = 0,
  lastTranscriptGrowthAt = 0,
  lastCpuActiveAt = 0,
  thresholdMs = TURN_OUTPUT_QUIET_BACKSTOP_MS,
  processAlive = false,
  stallVerdictEnabled = true,
} = {}) {
  const current = Number(now) || 0;
  const windowMs = Number(thresholdMs) > 0
    ? Number(thresholdMs)
    : TURN_OUTPUT_QUIET_BACKSTOP_MS;
  const evidence = [
    finiteTimestamp(turnOpenAt),
    finiteTimestamp(lastPtyAt),
    finiteTimestamp(lastBusyAt),
    finiteTimestamp(lastHookAt),
    finiteTimestamp(lastTranscriptGrowthAt),
    finiteTimestamp(lastCpuActiveAt),
  ];
  const lastLivenessAt = Math.max(...evidence);
  const legacy = turnOutputQuietBackstopDecision({
    enabled: true,
    hasLifecycle: true,
    isMemda: false,
    activeTurnOpen: true,
    waitingForInput: false,
    exited: false,
    intentionalKill: false,
    lastLivenessAt,
    now: current,
    windowMs,
  });

  if (legacy.action === 'rearm') return legacy;
  const quietMs = lastLivenessAt > 0 ? Math.max(0, current - lastLivenessAt) : windowMs;
  if (!stallVerdictEnabled || !processAlive) return { action: 'close', quietMs };
  return {
    action: 'stall',
    quietMs,
    evidenceAges: {
      pty: evidenceAge(current, lastPtyAt),
      busy: evidenceAge(current, lastBusyAt),
      hook: evidenceAge(current, lastHookAt),
      transcript: evidenceAge(current, lastTranscriptGrowthAt),
    },
  };
}

function shouldAutoNudgeStalledTurn({
  now = 0,
  stalledAt = 0,
  thresholdMs = TURN_OUTPUT_QUIET_BACKSTOP_MS,
  hasPendingInput = false,
  alreadyNudged = false,
  enabled = true,
} = {}) {
  if (!enabled || !hasPendingInput || alreadyNudged) return false;
  const stalled = finiteTimestamp(stalledAt);
  if (!stalled) return false;
  const windowMs = Number(thresholdMs) > 0
    ? Number(thresholdMs)
    : TURN_OUTPUT_QUIET_BACKSTOP_MS;
  return (Number(now) || 0) - stalled >= windowMs;
}

module.exports = { evaluateTurnStall, shouldAutoNudgeStalledTurn };
