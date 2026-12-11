'use strict';

const { recordCtmWsOutbound } = require('../ws-causal-context');

// Serializes `data` exactly once -- recording the ctm.ws.outbound causal
// boundary via recordCtmWsOutbound (END-9C) -- and fans the same serialized
// payload out to every open client on `session`. Extracted out of
// lib/memda/turn.js's broadcastToSession closure so that hot path stays a
// single call, not an inline require + multiple statements.
function broadcastWsFrameToSession(session, data, wsSend) {
  const payload = recordCtmWsOutbound(data);
  for (const client of session.clients) {
    if (client.readyState === 1) wsSend(client, payload);
  }
}

module.exports = { broadcastWsFrameToSession };
