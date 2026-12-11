'use strict';

function parkedSessionMessage(reason, idleMin) {
  const normalizedReason = String(reason || 'manual');
  const minutes = Math.max(0, Math.floor(Number(idleMin) || 0));
  if (normalizedReason === 'idle' || normalizedReason === 'freeze-expired') {
    return `Session parked after ${minutes} minutes of inactivity.`;
  }
  if (['cap', 'prewarm-cap', 'interactive-preempt'].includes(normalizedReason)) {
    return 'Session parked to keep the live-session limit available.';
  }
  if (normalizedReason === 'prewarm-expired') return 'Unused prewarmed session parked.';
  return 'Session parked to relieve system memory pressure.';
}

module.exports = { parkedSessionMessage };
