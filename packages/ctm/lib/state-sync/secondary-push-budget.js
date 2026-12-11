'use strict';
// The push budget:
// per-recipient-socket admission for secondary pushes -- at most one push per
// `minIntervalMs`, and at most one unacknowledged push outstanding at a time. Pure
// decision logic so it's testable without booting a server; server.js owns the
// per-ws `_secondaryPushLedger` Map keyed by sessionId.
//
// admit({ entry, now, minIntervalMs, ackTimeoutMs }) -> { admit: boolean, reason }
// entry = { sentAt, ackedAt } | undefined.
function admit({ entry, now, minIntervalMs = 1000, ackTimeoutMs = 5000 }) {
  const nowNum = Number(now) || 0;
  if (!entry) return { admit: true, reason: 'ok' };
  const sentAt = Number(entry.sentAt) || 0;
  const ackedAt = Number(entry.ackedAt) || 0;
  if (nowNum - sentAt < minIntervalMs) {
    return { admit: false, reason: 'interval' };
  }
  const acked = ackedAt >= sentAt;
  const timedOut = nowNum - sentAt >= ackTimeoutMs;
  if (acked || timedOut) {
    return { admit: true, reason: 'ok' };
  }
  return { admit: false, reason: 'unacked' };
}

module.exports = { admit };
