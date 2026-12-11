'use strict';

const DEFAULT_FLAGS = require('./env-flags');

const OWNER_TUNNEL_HEADER_PASSTHROUGH_REQUIRED = 'owner_tunnel_header_passthrough_required';
const ORIGIN_MIGRATION_REQUIRED = 'devtunnel_origin_migration_required';

function isOwnerAuthConfigured(options = {}) {
  if (options.ownerAuthConfigured === true || options.ownerAuthConfigured === false) {
    return options.ownerAuthConfigured;
  }
  const flags = options.ownerTunnelFlags || DEFAULT_FLAGS;
  const strFlag = typeof flags.strFlag === 'function'
    ? flags.strFlag.bind(flags)
    : DEFAULT_FLAGS.strFlag;
  return !!strFlag('CTM_MICROSOFT_CLIENT_ID', '')
    || !!strFlag('CTM_MICROSOFT_CLIENT_SECRET_FILE', '');
}

function headerPassthroughRequiredError() {
  const error = new Error('Microsoft owner authentication requires Dev Tunnels to preserve Host and Origin headers.');
  error.code = OWNER_TUNNEL_HEADER_PASSTHROUGH_REQUIRED;
  return error;
}

function originMigrationRequiredError() {
  const error = new Error('The saved Microsoft Dev Tunnel URL is preserved. Perform a deliberate local migration before changing its origin.');
  error.code = ORIGIN_MIGRATION_REQUIRED;
  error.originPublicationMismatch = true;
  return error;
}

function originMigrationRequiredResponse() {
  const error = originMigrationRequiredError();
  return { ok: false, error_code: error.code, error: error.message };
}

function originMigrationRestoreState(savedState, message, at) {
  return {
    ...savedState,
    last_restore_failed_at: at,
    restore_error: String(message || originMigrationRequiredError().message).slice(0, 800),
  };
}

function originMigrationRestoreResponse(state, managedTunnel) {
  return {
    ok: false,
    restored: false,
    error_code: ORIGIN_MIGRATION_REQUIRED,
    error: state.restore_error,
    managed_tunnel: managedTunnel,
  };
}

function strictRootOrigin(value) {
  if (typeof value !== 'string' || value === '' || value !== value.trim() || /[\\\u0000-\u001f\u007f?#]/.test(value)) return '';
  const match = /^https:\/\/([^/]+)\/?$/i.exec(value);
  if (!match || /\s/.test(match[1])) return '';
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password
      || (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

function normalizedTunnelId(value) {
  if (typeof value !== 'string') return '';
  const id = value.trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{2,59}$/.test(id) ? id : '';
}

function preflightOriginContinuity(savedState = {}, options = {}) {
  const savedRaw = savedState.origin;
  const savedOrigin = savedRaw !== undefined && savedRaw !== null && savedRaw !== '' ? strictRootOrigin(savedRaw) : '';
  const flags = options.ownerTunnelFlags || DEFAULT_FLAGS;
  const strFlag = typeof flags.strFlag === 'function' ? flags.strFlag.bind(flags) : DEFAULT_FLAGS.strFlag;
  const canonicalRaw = strFlag('CTM_CANONICAL_PUBLIC_ORIGIN', '');
  const canonicalOrigin = canonicalRaw !== undefined && canonicalRaw !== null && canonicalRaw !== ''
    ? strictRootOrigin(canonicalRaw) : '';
  if ((savedRaw !== undefined && savedRaw !== null && savedRaw !== '' && !savedOrigin)
    || (canonicalRaw !== undefined && canonicalRaw !== null && canonicalRaw !== '' && !canonicalOrigin)
    || (savedOrigin && canonicalOrigin && savedOrigin !== canonicalOrigin)) return originMigrationRequiredResponse();
  return null;
}

function assertPublishedOrigin({ savedState = {}, selectedTunnelId, observedURLs = {}, options = {} }) {
  if (preflightOriginContinuity(savedState, options)) throw originMigrationRequiredError();
  const observedRaw = observedURLs.origin_url || observedURLs.origin || '';
  const observedOrigin = strictRootOrigin(observedRaw);
  if (!observedOrigin) throw originMigrationRequiredError();
  const observedHostname = new URL(observedOrigin).hostname.toLowerCase();
  if (observedHostname === 'devtunnels.ms' || !observedHostname.endsWith('.devtunnels.ms')) throw originMigrationRequiredError();

  const savedOriginRaw = savedState.origin;
  if (savedOriginRaw !== undefined && savedOriginRaw !== null && savedOriginRaw !== '') {
    const savedOrigin = strictRootOrigin(savedOriginRaw);
    const savedId = normalizedTunnelId(savedState.tunnel_id);
    const selectedId = normalizedTunnelId(selectedTunnelId);
    if (!savedOrigin || savedOrigin !== observedOrigin || !savedId || savedId !== selectedId) {
      throw originMigrationRequiredError();
    }
  }

  const flags = options.ownerTunnelFlags || DEFAULT_FLAGS;
  const strFlag = typeof flags.strFlag === 'function' ? flags.strFlag.bind(flags) : DEFAULT_FLAGS.strFlag;
  const canonicalRaw = strFlag('CTM_CANONICAL_PUBLIC_ORIGIN', '');
  if (canonicalRaw !== undefined && canonicalRaw !== null && canonicalRaw !== '') {
    const canonicalOrigin = strictRootOrigin(canonicalRaw);
    if (!canonicalOrigin || canonicalOrigin !== observedOrigin) throw originMigrationRequiredError();
  }
  return observedOrigin;
}

function acceptsDefaultHeaders(state, options, normalizeMode, defaultMode) {
  return !isOwnerAuthConfigured(options)
    && normalizeMode(state.host_header_mode || state.header_mode) === defaultMode;
}

function managedHostHeaderStatus(processInfo, acceptsDefault) {
  const required = !acceptsDefault;
  const missing = !!processInfo.running && !processInfo.header_passthrough && required;
  return {
    header_passthrough_required: required,
    needs_restart_for_header_passthrough: missing,
    ...(missing ? {
      error_code: OWNER_TUNNEL_HEADER_PASSTHROUGH_REQUIRED,
      error: headerPassthroughRequiredError().message,
    } : {}),
  };
}

function validateAdoptedHost(adopted, options) {
  if (isOwnerAuthConfigured(options) && adopted.header_passthrough !== true) {
    throw headerPassthroughRequiredError();
  }
  return adopted;
}

function requireHeaderFallbackAllowed(options, error, isHeaderFailure) {
  if (isOwnerAuthConfigured(options) && isHeaderFailure) throw headerPassthroughRequiredError();
  if (options.disableHeaderPassthroughFallback || !isHeaderFailure) throw error;
}

async function ownershipRecoveryError(error, savedState, options, appendEvent, isOwnershipError) {
  const tunnelId = String(savedState?.tunnel_id || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{2,59}$/i.test(tunnelId) || !isOwnershipError(error)) return error;
  try {
    await appendEvent({
      type: 'origin_migration_required',
      detail: 'Saved tunnel account authorization changed; saved ID and URL retained.',
    }, options);
  } catch {
    console.warn('[devtunnel] host event could not be persisted');
  }
  const mapped = new Error('Saved tunnel ID and URL are retained. Reauthenticate with the owning account or perform a deliberate local migration.');
  mapped.code = 'devtunnel_origin_migration_required';
  return mapped;
}

function hostStartErrorCode(error, fallback, isOwnershipError) {
  if (error?.code === 'CTM_TUNNEL_CENSUS_UNKNOWN' || error?.code === 'devtunnel_connector_unknown') return 'devtunnel_connector_unknown';
  if (error?.code === 'ENOENT') return 'devtunnel_cli_missing';
  if (error?.code === OWNER_TUNNEL_HEADER_PASSTHROUGH_REQUIRED) return error.code;
  if (error?.code === 'devtunnel_origin_migration_required') return error.code;
  return isOwnershipError(error) ? 'devtunnel_tunnel_unauthorized' : fallback;
}

function isConnectorUnknown(error) {
  return error?.code === 'CTM_TUNNEL_CENSUS_UNKNOWN' || error?.code === 'devtunnel_connector_unknown';
}

function connectorUnknownResponse(managedTunnel) {
  return {
    ok: false,
    error_code: 'devtunnel_connector_unknown',
    error: 'Microsoft Dev Tunnel process ownership cannot be verified yet. Retry before changing tunnel state.',
    management_state: 'unknown',
    managed_tunnel: managedTunnel || { configured: false, running: false, process_state: 'unknown' },
  };
}

async function connectorCensusPreflight(preflight, tunnelId, savedState, processInfo, options) {
  try {
    await preflight(tunnelId, savedState, options);
    return null;
  } catch (error) {
    if (!isConnectorUnknown(error)) throw error;
    const managed = savedState?.tunnel_id
      ? { configured: true, ...savedState, ...(processInfo || {}) }
      : { configured: false, running: false, process_state: 'unknown' };
    return connectorUnknownResponse(managed);
  }
}

async function connectorCensusPreflightIfNeeded(alreadyProved, preflight, tunnelId, savedState, processInfo, options) {
  return alreadyProved ? null : connectorCensusPreflight(preflight, tunnelId, savedState, processInfo, options);
}

async function prepareReplacementCensus({ savedState, processInfo, input, processUsable, normalizeTunnelId, createTunnelId, preflight, options }) {
  if (processInfo?.process_state === 'unknown') {
    return { response: connectorUnknownResponse({ configured: true, ...savedState, ...processInfo }) };
  }
  const savedOriginConfigured = savedState?.origin !== undefined && savedState?.origin !== null && savedState.origin !== '';
  let selectedRequest = input?.tunnel_id;
  if (selectedRequest === undefined || selectedRequest === null || selectedRequest === '') selectedRequest = input?.tunnelId;
  const requestIsNonblank = selectedRequest !== undefined && selectedRequest !== null && selectedRequest !== '';
  if (savedOriginConfigured && requestIsNonblank) {
    const requestedId = normalizedTunnelId(selectedRequest);
    const savedId = normalizedTunnelId(savedState.tunnel_id);
    if (!requestedId || !savedId || requestedId !== savedId) return { response: originMigrationRequiredResponse() };
  }
  const originResponse = preflightOriginContinuity(savedState, options);
  if (originResponse) return { response: originResponse };
  const reusableHost = processInfo && processUsable(processInfo, savedState, options) && savedState.origin;
  const requested = normalizeTunnelId(input.tunnel_id || input.tunnelId || savedState.tunnel_id || '');
  const tunnelId = reusableHost ? savedState.tunnel_id : (requested || createTunnelId());
  let preflightDone = false;
  if (!reusableHost && processInfo?.running) {
    const response = await connectorCensusPreflight(preflight, tunnelId, savedState, processInfo, options);
    if (response) return { response };
    preflightDone = true;
  }
  return { reusableHost, tunnelId, preflightDone };
}

module.exports = {
  ORIGIN_MIGRATION_REQUIRED,
  OWNER_TUNNEL_HEADER_PASSTHROUGH_REQUIRED,
  acceptsDefaultHeaders,
  connectorUnknownResponse,
  assertPublishedOrigin,
  connectorCensusPreflight,
  connectorCensusPreflightIfNeeded,
  prepareReplacementCensus,
  headerPassthroughRequiredError,
  hostStartErrorCode,
  isOwnerAuthConfigured,
  isConnectorUnknown,
  managedHostHeaderStatus,
  ownershipRecoveryError,
  preflightOriginContinuity,
  originMigrationRequiredError,
  originMigrationRequiredResponse,
  originMigrationRestoreResponse,
  originMigrationRestoreState,
  requireHeaderFallbackAllowed,
  validateAdoptedHost,
};
