'use strict';

// Synthetic fixture (tests/baseline-owner-lint.test.js): a fan-out that forwards the host tuple
// verbatim -- no ledger read, no planner, no rewritten baseSeq, no `|| msg.seq` fallback.

function handleWsMessage(msg) {
  if (msg.type === 'other') {
    return;
  }
  if (msg.type === 'frame') {
    const session = sessions.get(msg.sessionId);
    for (const client of session.clients) {
      const payload = { ...msg, socketGeneration: client.socketGeneration };
      client.send(payload);
    }
    return;
  }
  if (msg.type === 'ack') {
    return;
  }
}

module.exports = { handleWsMessage };
