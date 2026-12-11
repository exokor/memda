'use strict';
// The `client-build-skew` session-diagnostic row (server.js handleClientInfo,
// ~57626-57632) recorded clientAssetEpoch/requiredAssetEpoch/reason but NOT which
// client hit the skew, and the reload-nudge call two lines below (~57637-57639)
// discarded its boolean "did I actually nudge this socket" result. That made a skew
// burst impossible to correlate back to one physical tab, and impossible to tell
// apart from "nudge was rate-limited/disabled and this client is still stuck".
//
// Pure helper so the shape of the row's `details` payload is unit-testable without
// booting server.js's WS stack; server.js is the only caller and must pass through
// exactly the fields below (source-pinned by tests/client-build-skew-row.test.js).
// `nudgeSuppressed` is optional and omitted entirely unless the caller passes a truthy reason
// (e.g. 'arm-budget') -- a skew row with nudged:false but no suppression reason still just
// means "this particular hello wasn't the asset-epoch-mismatch scenario", same as before.
function buildClientBuildSkewDetails({ clientAssetEpoch, requiredAssetEpoch, reason, clientId, nudged, nudgeSuppressed }) {
  const details = {
    clientAssetEpoch: String(clientAssetEpoch || '').slice(0, 16),
    requiredAssetEpoch: String(requiredAssetEpoch || '').slice(0, 16),
    reason: reason || '',
    clientId: String(clientId || '').slice(0, 12),
    nudged: !!nudged,
  };
  if (nudgeSuppressed) details.nudgeSuppressed = String(nudgeSuppressed).slice(0, 32);
  return details;
}

module.exports = { buildClientBuildSkewDetails };
