'use strict';

function claudeJsonlOfBytes(agentSessionId, minBytes = 6 * (1 << 20)) {
  const filler = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'wp6 payload '.repeat(48) } })}\n`;
  const header = `${JSON.stringify({ type: 'session_meta', sessionId: agentSessionId, cwd: '/origin/proj' })}\n`;
  // Size the two fixed records once instead of repeatedly rescanning a growing transcript.
  const copies = Math.max(0, Math.floor((minBytes - Buffer.byteLength(header)) / Buffer.byteLength(filler)) + 1);
  const footer = `${JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'wp6 done' } })}\n`;
  return header + filler.repeat(copies) + footer;
}

module.exports = { claudeJsonlOfBytes };
