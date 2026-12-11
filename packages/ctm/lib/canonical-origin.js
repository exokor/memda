'use strict';

const { isLoopbackHostName } = require('./transport-security');
// The phone-ingress predicate + its code live in their own leaf (see that file for why), and
// are RE-EXPORTED below so every existing caller/test keeps importing them from here.
const { machineUrlIsPhoneIngress, MACHINE_URL_PHONE_INGRESS } = require('./machine-url-ingress');
// The managed-tunnel suffixes are plugin-contributed
// (`api.network.addManagedTunnelSuffix`), read at CALL TIME — never cached at module load.
const pluginHost = require('@memda/shared/plugin-host');

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function splitOrigins(value) {
  if (Array.isArray(value)) return value.map(cleanString).filter(Boolean);
  return cleanString(value).split(/[\s,]+/).map((item) => item.trim()).filter(Boolean);
}

function normalizeOrigin(value) {
  const raw = cleanString(value);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

function isLoopbackHost(hostname) {
  return isLoopbackHostName(cleanString(hostname));
}

function isMicrosoftDevTunnelOrigin(origin) {
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host === 'devtunnels.ms' || host.endsWith('.devtunnels.ms');
  } catch {
    return false;
  }
}

// The MANAGED-tunnel origin — `https://<slug>.<zone>`,
// exactly (no path, query, fragment, port or credentials). Returns its hostname, or '' when the
// origin is not well-formed; the registered suffixes are read at call time, so a registration
// that happens later in the process is honoured.
function managedTunnelHostnameFor(origin) {
  const raw = cleanString(origin);
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return '';
    if (url.username || url.password) return '';
    if (url.pathname !== '' && url.pathname !== '/') return '';
    if (url.search || url.hash) return '';
    return url.hostname.toLowerCase();
  } catch {
    return '';
  }
}

// The registered managed-tunnel suffix this origin belongs to, or ''. Kept for the callers that
// still ask "is this a managed tunnel?" rather than "whose label is it?".
function managedTunnelSuffixFor(origin) {
  const hostname = managedTunnelHostnameFor(origin);
  if (!hostname) return '';
  return pluginHost.listManagedTunnelSuffixes().find((suffix) => hostname.endsWith(suffix)) || '';
}

function isRelayOrigin(origin) {
  return managedTunnelSuffixFor(origin) !== '';
}

// The label of a managed-tunnel origin — whatever
// product transport name the registering plugin declared on its suffix (the relay pseudo-plugin
// declares `memda` for its tenant zone), '' for an origin that is not a managed tunnel. The
// plugin host owns the registry and the longest-suffix-wins rule.
function managedTunnelProvider(origin) {
  return pluginHost.managedTunnelProviderFor(managedTunnelHostnameFor(origin));
}

function isEphemeralTunnelOrigin(origin) {
  if (isMicrosoftDevTunnelOrigin(origin)) return true;
  try {
    const host = new URL(origin).hostname.toLowerCase();
    return host.endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}

function isStableRemoteOrigin(origin) {
  if (!origin) return false;
  try {
    const url = new URL(origin);
    if (url.protocol !== 'https:') return isLoopbackHost(url.hostname);
    if (isLoopbackHost(url.hostname)) return false;
    return !isEphemeralTunnelOrigin(origin);
  } catch {
    return false;
  }
}

function candidate(source, origin, stable, detail = '') {
  const normalized = normalizeOrigin(origin);
  if (!normalized) return null;
  return {
    source,
    origin: normalized,
    stable: stable == null ? isStableRemoteOrigin(normalized) : !!stable,
    // One provider label per candidate — the label the registering
    // plugin declared for a managed-tunnel origin, else the source that named it.
    provider: managedTunnelProvider(normalized) || source,
    detail,
  };
}

function firstCandidate(candidates) {
  return candidates.find(Boolean) || null;
}

function buildCanonicalOriginStatus(options = {}) {
  const env = options.env || process.env;
  const manifest = options.manifest || {};
  const currentOrigin = normalizeOrigin(options.currentOrigin || options.current_origin || '');
  const allowedOrigins = [
    ...splitOrigins(options.allowedOrigins),
    ...splitOrigins(manifest.executionHost?.allowedOrigins),
    ...splitOrigins(env.CTM_ALLOWED_ORIGINS),
  ];
  const explicitCandidates = [
    candidate('canonical_env', env.CTM_CANONICAL_PUBLIC_ORIGIN || env.CTM_STABLE_PUBLIC_ORIGIN),
    candidate('public_origin_env', env.CTM_PUBLIC_ORIGIN),
    candidate('external_origin_env', env.CTM_EXTERNAL_ORIGIN),
  ].filter(Boolean);
  const explicitStable = explicitCandidates.find((item) => item.stable) || null;
  const explicitAny = firstCandidate(explicitCandidates);
  const hosted = candidate(
    'hosted_manifest',
    manifest.executionHost?.publicOrigin,
    isStableRemoteOrigin(normalizeOrigin(manifest.executionHost?.publicOrigin || '')),
    manifest.executionHost?.kind || ''
  );
  const allowedStable = allowedOrigins
    .map((origin) => candidate('allowed_origin', origin, isStableRemoteOrigin(normalizeOrigin(origin))))
    .find((item) => item && item.stable);
  const allowedAny = allowedOrigins
    .map((origin) => candidate('allowed_origin', origin, false))
    .find(Boolean);
  const current = candidate(
    currentOrigin && isEphemeralTunnelOrigin(currentOrigin) ? 'current_ephemeral_origin' : 'current_request_origin',
    currentOrigin,
    isStableRemoteOrigin(currentOrigin)
  );
  const selected = firstCandidate([explicitStable, hosted && hosted.stable ? hosted : null, allowedStable, current, hosted, allowedAny, explicitAny]);
  const warnings = [];
  if (!selected) warnings.push('no_public_origin_available');
  if (selected && !selected.stable) warnings.push('canonical_origin_not_stable');
  if (currentOrigin && selected && selected.origin !== currentOrigin) warnings.push('current_origin_differs_from_canonical');
  if (currentOrigin && isEphemeralTunnelOrigin(currentOrigin)) warnings.push('current_origin_is_ephemeral');
  return {
    ok: !!selected,
    origin: selected?.origin || '',
    source: selected?.source || '',
    stable: !!selected?.stable,
    // A managed-tunnel origin's declared label, else the source.
    provider: selected?.provider || managedTunnelProvider(selected?.origin || '') || selected?.source || '',
    current_origin: currentOrigin,
    currentOrigin,
    warnings,
    candidates: [...explicitCandidates, hosted, allowedStable, current].filter(Boolean),
  };
}

module.exports = {
  buildCanonicalOriginStatus,
  isEphemeralTunnelOrigin,
  isMicrosoftDevTunnelOrigin,
  isRelayOrigin,
  machineUrlIsPhoneIngress,
  MACHINE_URL_PHONE_INGRESS,
  managedTunnelProvider,
  managedTunnelSuffixFor,
  isStableRemoteOrigin,
  normalizeOrigin,
};
