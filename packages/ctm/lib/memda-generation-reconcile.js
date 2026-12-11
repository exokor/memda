'use strict';

const ACTIVE_HEARTBEAT_DEADLINE = Number.MAX_SAFE_INTEGER;

function nextHeartbeatDeadline({ running, current = 0, now = Date.now(), graceMs = 90_000, heartbeat = false } = {}) {
  if (running) return ACTIVE_HEARTBEAT_DEADLINE;
  if (!heartbeat) return now + graceMs;
  if (Number(current) === ACTIVE_HEARTBEAT_DEADLINE) return now + graceMs;
  return Math.max(0, Number(current) || 0);
}

function shouldBroadcastHeartbeat({ running, deadline = 0, now = Date.now() } = {}) {
  return running === true || now <= Math.max(0, Number(deadline) || 0);
}

module.exports = {
  ACTIVE_HEARTBEAT_DEADLINE,
  nextHeartbeatDeadline,
  shouldBroadcastHeartbeat,
};
