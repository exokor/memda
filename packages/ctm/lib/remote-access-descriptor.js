'use strict';

const REQUIRED_CHECKS = [
  'public_unauth_api_rejected',
  'public_static_bootstrap_ok',
  'public_ws_ticket_required',
  'instance_identity_match',
  'private_path_alive',
];
const OPTIONAL_CHECKS = new Set([
  'scoped_token_limits',
  'revocation_closes_access',
  'wan_exposure_scan',
]);
const CAPABILITY_KEYS = [
  'terminalPty',
  'sessionHostProcess',
  'sessionHostPool',
  'memdaProxy',
  'remoteClientAuth',
  'localEdge',
  'localMacosBridge',
  'stateSync',
  'remoteSubmissionLedger',
  // Whether the box's ctm-relay-client is connected (from the relay probe); 'unknown' until fed.
  'relayConnected',
];
const VALID_CAPABILITY_STATES = new Set(['available', 'unavailable', 'unknown']);

function _origin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const raw = value.trim();
    const root = raw.match(/^https?:\/\/([^/?#\\\s]+)(\/?)$/i);
    if (!root) return null;
    const authority = root[1];
    const url = new URL(raw);
    if (authority.includes('@') || url.username || url.password) return null;
    if (url.pathname !== '' && url.pathname !== '/') return null;
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function _timestamp(receipt) {
  const value = receipt && (receipt.checked_at ?? receipt.ran_at);
  if (typeof value !== 'string' || !value.trim()) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

function _boundedInstanceId(value) {
  return typeof value === 'string' ? value.trim().slice(0, 160) : '';
}

function _check(id, receipt, instanceId, checkedAt, duplicates) {
  const rows = Array.isArray(receipt?.checks) ? receipt.checks.filter((row) => row && row.id === id) : [];
  const receiptInstanceId = receipt?.instanceId;
  const hasReceiptInstanceId = typeof receiptInstanceId === 'string' && receiptInstanceId.trim() !== '';
  const identitiesMatch = instanceId !== '' && hasReceiptInstanceId && receiptInstanceId === instanceId;
  let evidence = 'pending';
  let reason = 'missing_evidence';
  if (id === 'instance_identity_match' && instanceId !== '' && hasReceiptInstanceId && receiptInstanceId !== instanceId) {
    evidence = 'failed';
    reason = 'identity_mismatch';
  } else if (duplicates.has(id)) {
    reason = 'ambiguous_evidence';
  } else if (rows.length === 1 && checkedAt && identitiesMatch) {
    const status = rows[0].status;
    if (status === 'pass') {
      evidence = 'verified';
      reason = 'verified';
    } else if (status === 'fail') {
      evidence = 'failed';
      reason = 'failed';
    } else if (status === 'unavailable') {
      evidence = 'unavailable';
      reason = 'unavailable';
    }
  }
  return { id, evidence, checkedAt: evidence === 'pending' ? null : checkedAt, reason, required: REQUIRED_CHECKS.includes(id) || rows.some((row) => row.required === true) };
}

// The `memda` record of a connection-health payload, if this call
// carries one. `getConnectionHealth()`'s payload keeps its per-transport records
// in `methods`; a caller may also hand the record over directly. Absent is not an
// error — the manifest path's cached health (lib/instance-manifest-runtime.js)
// carries acceptance checks only, so relayConnected stays whatever was fed, and
// NOTHING here ever triggers a probe.
function _relayRecord(connectionHealth) {
  if (!connectionHealth || typeof connectionHealth !== 'object') return null;
  if (Array.isArray(connectionHealth.methods)) {
    return connectionHealth.methods.find((row) => row && row.method === 'memda') || null;
  }
  return connectionHealth.memda && typeof connectionHealth.memda === 'object' ? connectionHealth.memda : null;
}

// ok -> available; degraded/error -> unavailable; not_configured (or any
// unrecognised state) -> unknown. Exactly the three states the descriptor allows.
function _relayConnectedState(record) {
  if (!record) return null;
  if (record.state === 'ok') return 'available';
  if (record.state === 'degraded' || record.state === 'error') return 'unavailable';
  return 'unknown';
}

function buildRemoteAccessDescriptor({
  manifest = {},
  managedTunnel = null,
  connectionHealth = null,
  ownerStatus = null,
  capabilities = null,
} = {}) {
  void ownerStatus;
  const instanceId = _boundedInstanceId(manifest?.instanceId);
  const canonicalOrigin = _origin(manifest?.executionHost?.publicOrigin);
  const observedOrigin = _origin(managedTunnel?.origin);
  const originState = canonicalOrigin && observedOrigin
    ? (canonicalOrigin === observedOrigin ? 'stable' : 'migration-required')
    : 'unconfigured';
  const checkedAt = _timestamp(connectionHealth);
  const receiptChecks = Array.isArray(connectionHealth?.checks) ? connectionHealth.checks : [];
  const ids = new Set([...REQUIRED_CHECKS, ...OPTIONAL_CHECKS]);
  const duplicates = new Set();
  for (const id of ids) {
    if (receiptChecks.filter((row) => row && row.id === id).length > 1) duplicates.add(id);
  }
  const checks = REQUIRED_CHECKS.map((id) => _check(id, connectionHealth, instanceId, checkedAt, duplicates));
  for (const row of receiptChecks) {
    if (row && OPTIONAL_CHECKS.has(row.id) && !checks.some((check) => check.id === row.id)) {
      checks.push(_check(row.id, connectionHealth, instanceId, checkedAt, duplicates));
    }
  }
  const capabilityStates = {};
  const relayConnected = _relayConnectedState(_relayRecord(connectionHealth));
  for (const key of CAPABILITY_KEYS) {
    let state = VALID_CAPABILITY_STATES.has(capabilities?.[key]) ? capabilities[key] : 'unknown';
    if (manifest?.capabilities?.[key] === false) state = 'unavailable';
    if (key === 'localMacosBridge' && manifest?.executionHost?.os === 'linux') state = 'unavailable';
    // The relay probe's own record wins while it is in the payload.
    if (key === 'relayConnected' && relayConnected) state = relayConnected;
    capabilityStates[key] = state;
  }
  capabilityStates.desktopPush = 'unavailable';
  capabilityStates.desktopOffline = 'unavailable';

  return {
    schemaVersion: 1,
    instanceId,
    canonicalOrigin,
    observedOrigin,
    originState,
    surfaces: {
      desktop: canonicalOrigin ? `${canonicalOrigin}/` : null,
      mobile: canonicalOrigin ? `${canonicalOrigin}/m/` : null,
    },
    checks,
    capabilities: capabilityStates,
  };
}

module.exports = { buildRemoteAccessDescriptor };
