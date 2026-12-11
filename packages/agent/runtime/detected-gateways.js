'use strict';

// Gateway credentials discovered by plugin-registered credential detectors
// (packages/shared/plugin-host api.credentials.registerDetector with `gateway: 'portkey'`).
// Read-only: nothing here writes a gateway — POST /api/models/gateways/import/:detectorId
// does, server-side, on an explicit user click. No plugins -> always empty.

const pluginHost = require('@memda/shared/plugin-host');

function _portkeyGatewayFromDetector(detector, opts) {
  if (!detector || detector.gateway !== 'portkey') return null;
  const result = pluginHost.runCredentialDetector(detector, opts);
  const headers = result && result.headers;
  const apiKey = headers && headers['x-portkey-api-key'];
  if (!apiKey) return null;
  return {
    detectorId: detector.id,
    label: detector.label,
    source: result.source,
    apiKey,
    apiKeyMasked: pluginHost.maskSecret(apiKey),
    customHeaders: headers,
    baseUrl: result.baseUrl || '',
  };
}

/** Every detected, importable Portkey-style gateway credential. */
function listDetectedPortkeyGateways(opts = {}) {
  return pluginHost.listCredentialDetectors()
    .map((detector) => _portkeyGatewayFromDetector(detector, opts))
    .filter(Boolean);
}

/** One detector's importable gateway credential, or null (unknown id / nothing detected). */
function getDetectedPortkeyGateway(detectorId, opts = {}) {
  return _portkeyGatewayFromDetector(pluginHost.getCredentialDetector(String(detectorId || '')), opts);
}

module.exports = { listDetectedPortkeyGateways, getDetectedPortkeyGateway };
