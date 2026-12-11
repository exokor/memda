'use strict';

function sourceKeyForDbOwnerPayload(payload = {}) {
  const direct = payload.filePath || payload.jsonlPath || payload.path
    || payload.sessionId || payload.ctmSessionId || payload.agentSessionId
    || payload.canonicalSessionId || payload.logicalSessionKey || payload.sourceId;
  if (direct) return String(direct);
  if (Array.isArray(payload.sourceIds) && payload.sourceIds[0]) return String(payload.sourceIds[0]);
  const firstArg = Array.isArray(payload.args) ? payload.args[0] : null;
  return String(firstArg?.filePath || firstArg?.jsonlPath || firstArg?.path
    || firstArg?.sessionId || firstArg?.ctmSessionId || firstArg?.agentSessionId
    || firstArg?.canonicalSessionId || firstArg?.logicalSessionKey || firstArg?.sourceId || '');
}

function createDbOwnerOpQuarantine({
  now = () => Date.now(),
  cooldownMs = 60 * 1000,
  threshold = 2,
  wedgeWindowMs = Number(process.env.CTM_DB_OWNER_WEDGE_WINDOW_MS) || 120 * 1000,
  wedgeLimit = Number(process.env.CTM_DB_OWNER_WEDGE_LIMIT) || 3,
} = {}) {
  const states = new Map();
  let consecutiveOp = '';
  let consecutiveCount = 0;
  let quarantineCount = 0;
  const deadlineWindow = [];

  function keyFor(op, sourceKey = '') {
    const source = String(sourceKey || '').trim();
    return source ? `${op}:${source}` : String(op || '');
  }

  function recordDeadline(op, sourceKey = '') {
    const timestamp = now();
    const key = keyFor(op, sourceKey);
    consecutiveCount = consecutiveOp === key ? consecutiveCount + 1 : 1;
    consecutiveOp = key;
    deadlineWindow.push({ at: timestamp, op: String(op || ''), sourceKey: String(sourceKey || '') });
    while (deadlineWindow.length && deadlineWindow[0].at < timestamp - Math.max(1, wedgeWindowMs)) deadlineWindow.shift();
    const wedgeSuspect = deadlineWindow.length >= Math.max(1, wedgeLimit);
    if (consecutiveCount < threshold) return wedgeSuspect ? { wedgeSuspect: true } : null;
    const state = {
      until: timestamp + Math.max(1, cooldownMs),
      reason: 'consecutive_deadlines',
      op: String(op || ''),
      sourceKey: String(sourceKey || ''),
    };
    states.set(key, state);
    quarantineCount += 1;
    return { ...state, wedgeSuspect };
  }

  function resetStreak() {
    consecutiveOp = '';
    consecutiveCount = 0;
  }

  function recordSuccess(op, sourceKey = '') {
    resetStreak();
    states.delete(keyFor(op, sourceKey));
  }

  function recordOtherFailure() {
    resetStreak();
  }

  function admit(op, sourceKey = '') {
    const key = keyFor(op, sourceKey);
    const state = states.get(key);
    if (!state) return { allowed: true, probation: false, retryAfterMs: 0 };
    const retryAfterMs = Math.max(0, state.until - now());
    if (retryAfterMs > 0) return { allowed: false, probation: false, retryAfterMs };
    states.delete(key);
    return { allowed: true, probation: true, retryAfterMs: 0 };
  }

  function snapshot() {
    return {
      quarantineCount,
      consecutiveOp,
      consecutiveCount,
      windowDeadlineCount: deadlineWindow.length,
      quarantinedOps: [...states.values()].map((state) => ({ ...state })),
    };
  }

  return {
    admit,
    recordDeadline,
    recordSuccess,
    recordOtherFailure,
    snapshot,
  };
}

module.exports = { createDbOwnerOpQuarantine, sourceKeyForDbOwnerPayload };
