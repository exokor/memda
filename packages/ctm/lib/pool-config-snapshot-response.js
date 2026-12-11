'use strict';

// The GET /api/pool/config response for a snapshot, as a LEAF module (it requires only the conditional-JSON
// seam), so tests can drive the exact production response without importing the route and its router/proxy
// graph (test-reach-lint hub ceiling).
//
// The validator: a strong ETag over the snapshot with every member's `readAt` removed. `readAt` is the hub's read
// clock — it moves on every sweep while the caller never acts on it — so leaving it in the validator turned
// every 15 s revalidation into a full ~700 KB body over a metered relay tunnel. `readAt` stays in the
// RESPONSE body; only the validator ignores it (the existing `options.etagBody` seam,
// lib/api/conditional-json.js).

const { sendConditionalJson } = require('./api/conditional-json');

function poolConfigEtagBody(snap) {
  if (!snap || !Array.isArray(snap.members)) return snap;
  return {
    ...snap,
    members: snap.members.map((member) => {
      if (!member || typeof member !== 'object') return member;
      const copy = { ...member };
      delete copy.readAt;
      return copy;
    }),
  };
}

function sendPoolConfigSnapshot(req, res, snap) {
  return sendConditionalJson(req, res, 200, snap, {}, { etagBody: poolConfigEtagBody(snap) });
}

module.exports = { poolConfigEtagBody, sendPoolConfigSnapshot };
