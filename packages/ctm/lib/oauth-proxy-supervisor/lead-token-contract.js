'use strict';

// The lead-token registration contract: the owner/deployment-id validators, the native-passthrough
// transport carrier, and the normalizer/identity-key the registration paths share. Moved VERBATIM out of
// lib/oauth-proxy-supervisor.js (frozen line ceiling; precedent lib/cloudflare-setup/local.js).
// These functions are pure -- none reads or writes the supervisor's module state -- and the
// supervisor requires them back under the same names, so no caller or test changes.

const SAFE_LEAD_OWNER_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+\-]{0,255}$/;
const SAFE_LEAD_DEPLOYMENT_ID = /^[@A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/;
// The immutable
// transport carrier of a native-passthrough owner, mirrored from lib/model-proxy/tokens.js (this
// module deliberately keeps its own validator copy — it never requires the token registry). The
// carrier and the public certificate fingerprint are carried through registration, adoption and
// replay exactly as recorded, so a fresh child is told the same transport the owner was registered
// on rather than a defaulted one. None of it is a secret: the certificate and its digest are public,
// and only the private key (which never passes through this module) can authenticate the peer.
// The public settings-resource locator (`nativeSettingsRef`, exactly 32 lowercase hex, minted by the
// parent as crypto.randomBytes(16).toString('hex')) rides with them for the same reason: it names the
// private settings directory reserved for the exact attempt, so a replay must re-state the recorded
// locator rather than invent one, and it is never authentication.
const LEAD_NATIVE_TRANSPORTS = Object.freeze(['legacy-bearer', 'mtls-v1']);
const LEAD_NATIVE_TRANSPORT_LEGACY = 'legacy-bearer';
const LEAD_NATIVE_TRANSPORT_MTLS = 'mtls-v1';
const LEAD_NATIVE_CERT_FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const LEAD_NATIVE_SETTINGS_REF_RE = /^[0-9a-f]{32}$/;

function _safeLeadDeploymentId(value) {
  return typeof value === 'string' && SAFE_LEAD_DEPLOYMENT_ID.test(value)
    && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function _leadTokenSuffix(token) {
  return String(token).slice(-4);
}

function _leadEntryKey(entry) {
  const bindings = Array.isArray(entry.bindings) ? entry.bindings.map((binding) => ({
    alias: binding.alias,
    wireModelId: binding.wireModelId,
    harness: binding.harness,
    metadataRevision: binding.metadataRevision,
  })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : [];
  // The carrier and its certificate are part of identity: replaying a token on a different transport
  // (or with a different certificate) is a rebind, never an upgrade. An absent carrier resolves to the
  // legacy lane, matching the registration default.
  const isNative = entry.purpose === 'native-claude-passthrough';
  const nativeTransport = isNative ? (entry.nativeTransport || LEAD_NATIVE_TRANSPORT_LEGACY) : null;
  const native = nativeTransport === LEAD_NATIVE_TRANSPORT_MTLS;
  return JSON.stringify({
    ctmSessionId: entry.ctmSessionId,
    aliases: [...(entry.aliases || [])].sort(),
    bindings,
    processGeneration: entry.processGeneration,
    purpose: entry.purpose || 'routed-primary',
    delegateScope: entry.delegateScope === true,
    harness: entry.harness || null,
    providerThreadId: entry.providerThreadId || null,
    transitionId: entry.transitionId ?? null,
    nativeTransport,
    nativeCertFingerprint: native ? (entry.nativeCertFingerprint || null) : null,
    // The public settings locator is identity for the same reason: the same token may not silently start
    // pointing at a different reserved directory.
    nativeSettingsRef: native ? (entry.nativeSettingsRef || null) : null, usageLog: entry.usageLog || null, // The usage mark is identity
  });
}

function _normalizeLeadRegistration({ ctmSessionId, aliases, bindings, processGeneration, transitionId,
  purpose = 'routed-primary', delegateScope = false, harness, providerThreadId, nativeTransport,
  nativeCertFingerprint, nativeSettingsRef, usageLog } = {}) {
  if (typeof ctmSessionId !== 'string' || !SAFE_LEAD_OWNER_ID.test(ctmSessionId)
      || !Array.isArray(aliases) || aliases.length === 0 || aliases.length > 64
      || aliases.some((alias) => !_safeLeadDeploymentId(alias))
      || new Set(aliases).size !== aliases.length
      || !Number.isSafeInteger(processGeneration) || processGeneration < 1
      || typeof delegateScope !== 'boolean') return null;
  if (purpose !== 'routed-primary' && purpose !== 'native-claude-passthrough') return null; if (usageLog != null && (usageLog !== 'dsh' || purpose !== 'routed-primary')) return null; // 'dsh' usage mark, routed leads only
  if (nativeTransport != null && !LEAD_NATIVE_TRANSPORTS.includes(nativeTransport)) return null;
  if (nativeCertFingerprint != null
      && (typeof nativeCertFingerprint !== 'string' || !LEAD_NATIVE_CERT_FINGERPRINT_RE.test(nativeCertFingerprint))) return null;
  // A primitive string or nothing, exactly as for the digest: the settings locator is 32 lowercase hex.
  if (nativeSettingsRef != null
      && (typeof nativeSettingsRef !== 'string' || !LEAD_NATIVE_SETTINGS_REF_RE.test(nativeSettingsRef))) return null;
  // Both native fields belong to a native-passthrough owner only; a routed-primary owner keeps its
  // exact existing registration shape.
  if ((nativeTransport != null || nativeCertFingerprint != null || nativeSettingsRef != null)
      && purpose !== 'native-claude-passthrough') return null;
  // Exactly one carrier, and the fingerprint and public settings locator belong to the mTLS one only.
  if (nativeTransport === LEAD_NATIVE_TRANSPORT_MTLS && nativeCertFingerprint == null) return null;
  if (nativeCertFingerprint != null && nativeTransport !== LEAD_NATIVE_TRANSPORT_MTLS) return null;
  if (nativeTransport === LEAD_NATIVE_TRANSPORT_MTLS && nativeSettingsRef == null) return null;
  if (nativeSettingsRef != null && nativeTransport !== LEAD_NATIVE_TRANSPORT_MTLS) return null;
  if (transitionId != null && (typeof transitionId !== 'string' || !/^[A-Za-z0-9._:@/+\-]{1,160}$/.test(transitionId))) return null;
  if (purpose === 'native-claude-passthrough') {
    if (aliases.length !== 1 || aliases[0] !== 'anthropic-oauth' || !Array.isArray(bindings) || bindings.length !== 0
        || harness !== 'claude-code' || typeof providerThreadId !== 'string'
        || !SAFE_LEAD_OWNER_ID.test(providerThreadId) || transitionId != null) return null;
    return { ctmSessionId, aliases: [...aliases], bindings: [], processGeneration, purpose,
      delegateScope, harness, providerThreadId,
      ...(nativeTransport === LEAD_NATIVE_TRANSPORT_MTLS ? { nativeTransport, nativeCertFingerprint, nativeSettingsRef } : {}) };
  }
  if (!Array.isArray(bindings) || bindings.length < 1 || bindings.length > 64) return null;
  const normalizedBindings = [];
  const bindingKeys = new Set();
  for (const binding of bindings) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)
        || Object.keys(binding).length !== 4
        || !['alias', 'wireModelId', 'harness', 'metadataRevision'].every((key) => Object.hasOwn(binding, key))
        || !_safeLeadDeploymentId(binding.alias) || !_safeLeadDeploymentId(binding.wireModelId)
        || !['codex-cli', 'claude-code'].includes(binding.harness)
        || typeof binding.metadataRevision !== 'string' || !/^[a-f0-9]{64}$/.test(binding.metadataRevision)) return null;
    const normalized = { alias: binding.alias, wireModelId: binding.wireModelId,
      harness: binding.harness, metadataRevision: binding.metadataRevision };
    const bindingKey = JSON.stringify(normalized);
    if (bindingKeys.has(bindingKey)) return null;
    bindingKeys.add(bindingKey);
    normalizedBindings.push(normalized);
  }
  const bindingAliases = [...new Set(normalizedBindings.map((binding) => binding.alias))].sort();
  if (bindingAliases.length !== aliases.length || aliases.some((alias) => !bindingAliases.includes(alias))) return null;
  const bindingHarnesses = [...new Set(normalizedBindings.map((binding) => binding.harness))];
  const derivedHarness = bindingHarnesses.length === 1 ? bindingHarnesses[0] : null;
  if (harness != null && (!['codex-cli', 'claude-code'].includes(harness) || harness !== derivedHarness)) return null;
  if (delegateScope && !derivedHarness) return null;
  const normalizedHarness = harness || derivedHarness;
  if (providerThreadId != null && (typeof providerThreadId !== 'string' || !SAFE_LEAD_OWNER_ID.test(providerThreadId))) return null;
  return { ctmSessionId, aliases: [...aliases], bindings: normalizedBindings, processGeneration,
    purpose, delegateScope, ...(normalizedHarness ? { harness: normalizedHarness } : {}), ...(providerThreadId ? { providerThreadId } : {}),
    ...(transitionId != null ? { transitionId } : {}), ...(usageLog ? { usageLog } : {}) };
}

module.exports = {
  _safeLeadDeploymentId,
  _leadTokenSuffix,
  _leadEntryKey,
  _normalizeLeadRegistration,
};
