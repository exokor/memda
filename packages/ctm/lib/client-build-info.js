'use strict';

const MAX_CLIENT_INFO_FIELDS = 16;
const MAX_CLIENT_INFO_STRING = 120;
const TERMINAL_PROTOCOL_EPOCH = 2;

function boundedScalar(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value.slice(0, MAX_CLIENT_INFO_STRING);
  return undefined;
}

function sanitizeClientInfo(input, now = Date.now()) {
  const msg = input && typeof input === 'object' ? input : {};
  const out = {};
  for (const key of ['loadedVersion', 'loadedAsset', 'assetEpoch', 'webglBundle', 'loadedAt', 'surface', 'terminalProtocol', 'geometryOwnerEligible']) {
    const value = boundedScalar(msg[key]);
    if (value !== undefined) out[key] = value;
  }
  if (msg.terminalCapabilities && typeof msg.terminalCapabilities === 'object') {
    out.terminalCapabilities = {};
    for (const key of [
      'stateSyncReceipts', 'frameGateV2',
      'reconcileDamping', 'restoreSigV2', 'wakeStagedV2', 'flowSeedExempt',
      'frameContentV2', 'geometryClaimV2',
    ]) {
      if (typeof msg.terminalCapabilities[key] === 'boolean') {
        out.terminalCapabilities[key] = msg.terminalCapabilities[key];
      }
    }
  }
  out.at = Number.isFinite(now) ? now : Date.now();
  return out;
}

function terminalProtocolDecision(clientEpoch, serverEpoch = TERMINAL_PROTOCOL_EPOCH) {
  const client = Number(clientEpoch);
  const server = Number(serverEpoch);
  if (!Number.isInteger(client) || client <= 0) return { compatible: false, reason: 'client-epoch-missing' };
  if (!Number.isInteger(server) || server <= 0) return { compatible: false, reason: 'server-epoch-missing' };
  if (client !== server) return { compatible: false, reason: 'epoch-mismatch' };
  return { compatible: true, reason: 'match' };
}

function clientBuildDiagnosticDetails(build) {
  if (!build || typeof build !== 'object') return {};
  const details = {};
  for (const [key, value] of Object.entries(build)) {
    if (Object.keys(details).length >= MAX_CLIENT_INFO_FIELDS) break;
    const scalar = boundedScalar(value);
    if (scalar !== undefined) details[key.slice(0, 32)] = scalar;
  }
  return details;
}

function clientBuildAsset(build) {
  return build && typeof build.loadedAsset === 'string' ? build.loadedAsset.slice(0, MAX_CLIENT_INFO_STRING) : null;
}

function clientBuildHasDiagnosticIdentity(build) {
  return !!(build && typeof build === 'object' && (
    (typeof build.loadedAsset === 'string' && build.loadedAsset.trim())
    || (typeof build.webglBundle === 'string' && build.webglBundle.trim())
  ));
}

function pruneClientAttachDiagnosticStore(store, maxEntries = 256) {
  if (!store || typeof store !== 'object') return 0;
  const entries = Object.keys(store).map((key) => ({ key, ts: Number(store[key] || 0) }));
  if (entries.length <= maxEntries) return 0;
  entries.sort((a, b) => a.ts - b.ts || a.key.localeCompare(b.key));
  const removeCount = Math.ceil(entries.length / 2);
  for (const entry of entries.slice(0, removeCount)) delete store[entry.key];
  return removeCount;
}

function markClientAttachDiagnosticDue(store, clientId, now = Date.now(), windowMs = 5 * 60 * 1000) {
  if (!store || typeof store !== 'object') return false;
  const key = String(clientId || 'unknown');
  const ts = Number.isFinite(now) ? now : Date.now();
  const last = Number(store[key] || 0);
  if (last && ts - last < windowMs) return false;
  store[key] = ts;
  return true;
}

module.exports = {
  MAX_CLIENT_INFO_FIELDS,
  MAX_CLIENT_INFO_STRING,
  TERMINAL_PROTOCOL_EPOCH,
  boundedScalar,
  clientBuildAsset,
  clientBuildDiagnosticDetails,
  clientBuildHasDiagnosticIdentity,
  markClientAttachDiagnosticDue,
  pruneClientAttachDiagnosticStore,
  sanitizeClientInfo,
  terminalProtocolDecision,
};
