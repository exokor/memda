'use strict';

// Per-launch worker tokens. In-memory ONLY — never persisted, never logged. A token is
// `ctmw_<32 hex>`, bound to {ctmSessionId, aliases[], expiresAt}.

const crypto = require('node:crypto');
const { createRequestBudget, carryFromLimits } = require('./request-budget');
const { createRequestBudgetStore, UUID_RE } = require('./request-budget-store');
const routes = require('./routes');
// The ONE bounded line a lead token's tombstone writes. Pure formatting — this module
// is what decides WHETHER a tombstone happened, so the line is produced here and never in a caller.
const { tombstoneLine } = require('./lead-revoke-log');

const TOKEN_PREFIX = 'ctmw_';
const TOKEN_RE = /^ctmw_[0-9a-f]{32}$/;
// Lead tokens: CTM-generated,
// no worker budget policy or expiry. They are bound to exact deployed model tuples,
// not to an alias-only capability. `ctml_` keeps them disjoint from worker tokens.
const LEAD_TOKEN_PREFIX = 'ctml_';
const LEAD_TOKEN_RE = /^ctml_[0-9a-f]{32}$/;
const LEAD_HARNESSES = new Set(['codex-cli', 'claude-code']);
const SAFE_DEPLOYMENT_ID = /^[@A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/;
const LEAD_PURPOSES = new Set(['routed-primary', 'native-claude-passthrough']);
// An OPTIONAL mark on a lead
// token saying its requests must also be written to a per-request usage file. Only 'dsh' exists — the
// DeepSeek Harness lane, whose ACP wire carries no token counts — and a token without the field is
// byte-for-byte the binding it has always been (the proxy writes nothing for it).
const LEAD_USAGE_LOGS = new Set(['dsh']);
const NATIVE_CLAUDE_ALIAS = 'anthropic-oauth';
const SAFE_OWNER_ID = /^[A-Za-z0-9][A-Za-z0-9._:@/+\-]{0,255}$/;
// The
// immutable transport carrier of a native-passthrough owner. 'legacy-bearer' is the /r/ +
// CTM-Bearer lane a legacy owner was registered on; 'mtls-v1' is the fixed
// `https://127.0.0.1:<port>/native-lead/v1` lane, where the presented client certificate (named by a
// PUBLIC SHA-256 fingerprint) identifies the owner. Neither the certificate nor its digest is a secret:
// TLS proves possession of the PRIVATE KEY, and the fingerprint only indexes the live registry entry
// that the listener then re-checks. Carrier and fingerprint are fixed at registration: the same token
// can never be rebound from one carrier to the other (replaying an mTLS owner through the legacy lane
// would substitute the shared keychain OAuth, the exact incident this repair removes), and one
// certificate can never belong to two live owners.
// An mTLS owner also names the PUBLIC settings-resource locator (`nativeSettingsRef`, exactly 32
// lowercase hex) that the parent reserves for the exact attempt before dispatch. It is a directory
// reference rather than a proof of anything, so it never authorizes a request on its own — and it is
// fixed at registration for the same reason the carrier and the certificate are.
const NATIVE_TRANSPORTS = Object.freeze(['legacy-bearer', 'mtls-v1']);
const NATIVE_TRANSPORT_LEGACY = 'legacy-bearer';
const NATIVE_TRANSPORT_MTLS = 'mtls-v1';
// The SHA-256 digest of the whole DER client leaf, lowercase hex. A digest is public metadata,
// never authorization: the live registry entry it resolves to is.
const NATIVE_CERT_FINGERPRINT_RE = /^[a-f0-9]{64}$/;
// The PUBLIC settings-resource locator of an mTLS owner: exactly 32 lowercase hex characters. It is not
// authentication and never a credential — the parent mints it before dispatch (a later package:
// crypto.randomBytes(16).toString('hex')) so that the exact attempt's private settings directory can be
// reserved, and later adopted, by an identity the parent already knows even when the worker's own reply
// never arrives. Because it names a resource rather than proving anything, it has no place in an endpoint
// path or an Authorization header; it is only carried beside the identity that owns the directory.
const NATIVE_SETTINGS_REF_RE = /^[0-9a-f]{32}$/;

function _safeDeploymentId(value) {
  return typeof value === 'string' && SAFE_DEPLOYMENT_ID.test(value) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

/** @type {Map<string, {ctmSessionId:string, aliases:Set<string>, expiresAt:number, revoked:boolean}>} */
let _tokens = new Map();
// Fingerprint -> token, INSIDE this registry rather than a second authority. Registration,
// revoke and reset keep it in step with _tokens, and every lookup re-verifies the live entry, so a
// stale row can never outlive its owner or confer authorization on its own.
let _nativeCertOwners = new Map();

function _newTokenString() {
  return TOKEN_PREFIX + crypto.randomBytes(16).toString('hex');
}

function _isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Display-only per-model rates resolved from the route's feed-carried
// pricing at the moment a budget is built for a binding. Unpriced model → null
// (the journal then records pricingBasis 'unpriced'). Never consulted by
// admission/renewal/stop. Used by `mintWorkerToken`.
function _ratesForBinding(binding) {
  const routeRow = binding ? routes.getRoute(binding.routeId) : null;
  return routeRow && _isPlainObject(routeRow.pricing) && routeRow.pricing[binding.modelId] != null
    ? routeRow.pricing[binding.modelId]
    : null;
}

/**
 * @param {{ctmSessionId:string, aliases:string[], ttlMs:number, generation?:number, modelId?:string, routeId?:string, harness?:string, policyRevision?:string, capabilityRevision?:string, policy?:object, clock?:object}} opts
 *   `clock` is an IN-PROCESS test seam only: the HTTP admin path in oauth-proxy.js
 *   forwards a fixed field list and never a caller-supplied clock. Production mints use the
 *   default OS awake clock inside createRequestBudget.
 * @returns {string} token
 */
function mintWorkerToken({ ctmSessionId, aliases, ttlMs, generation, modelId, routeId, harness, policyRevision, capabilityRevision, capabilityBasis, policy, carry, delegationInvocationId, dataDir, clock }) {
  if (!ctmSessionId || typeof ctmSessionId !== 'string') {
    throw new Error('mintWorkerToken: ctmSessionId required');
  }
  if (!Array.isArray(aliases) || aliases.length === 0) {
    throw new Error('mintWorkerToken: aliases[] required');
  }
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 60 * 60 * 1000;
  let token = _newTokenString();
  while (_tokens.has(token)) token = _newTokenString(); // practically unreachable, defensive
  if (delegationInvocationId !== undefined && (typeof delegationInvocationId !== 'string' || !/^[A-Za-z0-9._:@/+\-]{1,160}$/.test(delegationInvocationId))) {
    throw new TypeError('mintWorkerToken: delegationInvocationId must be a bounded opaque ID');
  }
  const binding = Number.isSafeInteger(generation) && generation > 0 && typeof modelId === 'string' && modelId
    ? { ctmSessionId, generation, modelId, routeId: routeId || aliases[0], harness: harness || '', policyRevision: policyRevision || '', capabilityRevision: capabilityRevision || '', capabilityBasis: capabilityBasis || '', ...(delegationInvocationId ? { delegationInvocationId } : {}) }
    : null;
  // Display-only per-model rates resolved once at mint time from the
  // route's feed-carried pricing. Unpriced model → null (journal records
  // pricingBasis 'unpriced'). Never consulted by admission/renewal/stop.
  const rates = _ratesForBinding(binding);
  const register = (budget) => {
    _tokens.set(token, { ctmSessionId, aliases: new Set(aliases), binding, budget, expiresAt: Date.now() + ttl, revoked: false });
    return token;
  };
  const timing = clock ? { clock } : {}; // the production awake clock is created at mint
  if (!binding || !policy || !UUID_RE.test(ctmSessionId)) {
    const budget = binding && policy
      ? createRequestBudget({ identity: binding, policy: { ...policy, revision: policy.revision || policyRevision }, rates, carry, ...timing }) : null;
    return register(budget);
  }
  const durable = createRequestBudgetStore({ identity: binding, ...(typeof dataDir === 'string' && dataDir ? { dataDir } : {}) });
  // A token is registered only once its budget's own initialization is durable, so no
  // admission can be serialized ahead of an initial clock-fault stop. The `ready` promise is the
  // budget's FIRST serialized mutation (a no-op when initialization had nothing to write).
  const startDurable = async (options) => {
    const budget = createRequestBudget({ identity: binding, policy: { ...policy, revision: policy.revision || policyRevision }, rates, store: durable, carry, ...options, ...timing });
    await budget.ready;
    return register(budget);
  };
  return durable.read().then(
    (records) => startDurable({ records, resumeLostToken: true }),
    () => startDurable({ storageError: true }),
  );
}

/**
 * Register a CTM-generated lead token. Identical replays are idempotent and
 * preserve revocation state. Lead tokens have no worker budget or expiry, but
 * are bound to exact deployed model tuples and one process generation.
 * @param {{ token: string, ctmSessionId: string, aliases: string[], bindings: object[], processGeneration: number, transitionId?: string }} opts
 * @returns {{ token: string }} throws TypeError on a bad shape
 */
function _normalizeLeadBindings(bindings, aliases) {
  if (!Array.isArray(bindings) || bindings.length < 1 || bindings.length > 64) {
    throw new TypeError('registerLeadToken: bindings[] must contain 1-64 exact deployment tuples');
  }
  const normalized = [];
  const seen = new Set();
  for (const binding of bindings) {
    if (!_isPlainObject(binding)
        || Object.keys(binding).length !== 4
        || !['alias', 'wireModelId', 'harness', 'metadataRevision'].every((key) => Object.hasOwn(binding, key))
        || !_safeDeploymentId(binding.alias)
        || !_safeDeploymentId(binding.wireModelId)
        || !LEAD_HARNESSES.has(binding.harness)
        || typeof binding.metadataRevision !== 'string' || !/^[a-f0-9]{64}$/.test(binding.metadataRevision)) {
      throw new TypeError('registerLeadToken: each binding must be an exact {alias, wireModelId, harness, metadataRevision} tuple');
    }
    const tuple = { alias: binding.alias, wireModelId: binding.wireModelId, harness: binding.harness, metadataRevision: binding.metadataRevision };
    const key = JSON.stringify(tuple);
    if (seen.has(key)) throw new TypeError('registerLeadToken: duplicate deployment tuple');
    seen.add(key);
    normalized.push(tuple);
  }
  const bindingAliases = [...new Set(normalized.map((binding) => binding.alias))].sort();
  const suppliedAliases = [...new Set(aliases)].sort();
  if (bindingAliases.length !== suppliedAliases.length || bindingAliases.some((alias, i) => alias !== suppliedAliases[i])) {
    throw new TypeError('registerLeadToken: aliases must exactly match bound deployment aliases');
  }
  normalized.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return normalized;
}

function _sameLeadRegistration(entry, next) {
  return entry && entry.kind === 'lead'
    && entry.ctmSessionId === next.ctmSessionId
    && entry.processGeneration === next.processGeneration
    && entry.purpose === next.purpose
    && entry.delegateScope === next.delegateScope
    && entry.harness === next.harness
    && entry.providerThreadId === next.providerThreadId
    && entry.transitionId === next.transitionId
    // The usage mark is immutable identity like every other field here — an absent value reads as
    // null, so a replay of the exact same registration stays idempotent while turning the mark on (or
    // off) for a live token is a rebind, never an upgrade.
    && (entry.usageLog || null) === (next.usageLog || null)
    // Carrier and fingerprint comparison uses the RESOLVED values: an owner registered before the
    // fields existed (or one whose caller omits them) is on 'legacy-bearer' with no fingerprint, so
    // replaying it as an explicit 'legacy-bearer' stays idempotent while a switch to 'mtls-v1' — or a
    // different certificate — is a rebind and conflicts.
    && _resolvedNativeTransport(entry) === _resolvedNativeTransport(next)
    && _resolvedNativeCertFingerprint(entry) === _resolvedNativeCertFingerprint(next)
    && _resolvedNativeSettingsRef(entry) === _resolvedNativeSettingsRef(next)
    && JSON.stringify([...entry.aliases].sort()) === JSON.stringify([...next.aliases].sort())
    && JSON.stringify(entry.bindings) === JSON.stringify(next.bindings);
}

// The carrier an entry is ACTUALLY on. Only a native-passthrough owner has one: a routed-primary
// owner keeps its existing protocol (the SQL/registration default never applies to its purpose).
function _resolvedNativeTransport(registration) {
  if (!registration || registration.purpose !== 'native-claude-passthrough') return null;
  return registration.nativeTransport || NATIVE_TRANSPORT_LEGACY;
}

// The certificate fingerprint an entry is actually bound to, or null on the legacy lane. A legacy
// owner therefore never resolves to a fingerprint, and an mTLS owner always resolves to the exact
// digest it was registered with.
function _resolvedNativeCertFingerprint(registration) {
  if (_resolvedNativeTransport(registration) !== NATIVE_TRANSPORT_MTLS) return null;
  return registration.nativeCertFingerprint || null;
}

// The public settings locator an entry is actually bound to, or null on the legacy lane. Like the
// fingerprint it is stored only for the mTLS carrier, and a legacy owner therefore never resolves to one.
function _resolvedNativeSettingsRef(registration) {
  if (_resolvedNativeTransport(registration) !== NATIVE_TRANSPORT_MTLS) return null;
  return registration.nativeSettingsRef || null;
}

// A live lead entry: present, still a lead, not revoked and not expired. Lead tokens have no TTL
// (expiresAt === Infinity), so this is the revocation/expiry half of the same rule `authorize()` uses.
function _liveLeadEntry(token) {
  const entry = _tokens.get(token);
  if (!entry || entry.kind !== 'lead') return null;
  if (entry.revoked || Date.now() > entry.expiresAt) return null;
  return entry;
}

function _normalizeLeadRegistration({ ctmSessionId, aliases, bindings, processGeneration, transitionId,
  purpose = 'routed-primary', delegateScope = false, harness, providerThreadId, nativeTransport,
  nativeCertFingerprint, nativeSettingsRef, usageLog } = {}) {
  if (!LEAD_PURPOSES.has(purpose)) throw new TypeError('registerLeadToken: unknown purpose');
  // `usageLog` is an optional mark, and 'dsh' is the only value it has. `typeof`-first for
  // the same reason the native fields are: an array- or object-wrapped value must be refused rather
  // than coerced and then stored as something no downstream comparison could ever match.
  if (usageLog != null && (typeof usageLog !== 'string' || !LEAD_USAGE_LOGS.has(usageLog))) {
    throw new TypeError('registerLeadToken: unknown usageLog');
  }
  if (typeof delegateScope !== 'boolean') throw new TypeError('registerLeadToken: delegateScope must be boolean');
  if (typeof ctmSessionId !== 'string' || !SAFE_OWNER_ID.test(ctmSessionId)) {
    throw new TypeError('registerLeadToken: ctmSessionId required');
  }
  if (nativeTransport != null && !NATIVE_TRANSPORTS.includes(nativeTransport)) {
    throw new TypeError('registerLeadToken: unknown nativeTransport');
  }
  // `typeof` FIRST: RegExp.test()/`!= null` coerce, so a single-element array (`['<' + 64 hex + '>']`)
  // or any other String-coercible object would pass a bare `.test()` and then be STORED as that object
  // — a fingerprint the ingress could never re-derive from a certificate. A digest is a primitive
  // string or it is refused, before anything reaches the registry.
  if (nativeCertFingerprint != null
      && (typeof nativeCertFingerprint !== 'string' || !NATIVE_CERT_FINGERPRINT_RE.test(nativeCertFingerprint))) {
    throw new TypeError('registerLeadToken: nativeCertFingerprint must be a 64-character lowercase hex SHA-256 digest');
  }
  // Same `typeof`-first rule for the public settings locator: 32 lowercase hex characters, exact. An
  // array-wrapped or boxed value would coerce under a bare `.test()` and then be stored as an object no
  // directory lookup could ever match.
  if (nativeSettingsRef != null
      && (typeof nativeSettingsRef !== 'string' || !NATIVE_SETTINGS_REF_RE.test(nativeSettingsRef))) {
    throw new TypeError('registerLeadToken: nativeSettingsRef must be a 32-character lowercase hex resource reference');
  }
  // Both native fields are accepted only where a native carrier is meaningful. A routed-primary owner
  // keeps its existing shape: it must not silently acquire a native field (nor an mTLS claim).
  if ((nativeTransport != null || nativeCertFingerprint != null || nativeSettingsRef != null)
      && purpose !== 'native-claude-passthrough') {
    throw new TypeError('registerLeadToken: native carrier fields are accepted only for native Claude passthrough');
  }
  // Exactly one of the two carriers, and the fingerprint and the public settings locator belong to
  // the mTLS one only. Every refusal happens here, before anything reaches the registry.
  if (nativeTransport === NATIVE_TRANSPORT_MTLS && nativeCertFingerprint == null) {
    throw new TypeError('registerLeadToken: mtls-v1 requires the client certificate fingerprint');
  }
  if (nativeCertFingerprint != null && nativeTransport !== NATIVE_TRANSPORT_MTLS) {
    throw new TypeError('registerLeadToken: legacy-bearer accepts no certificate fingerprint');
  }
  if (nativeTransport === NATIVE_TRANSPORT_MTLS && nativeSettingsRef == null) {
    throw new TypeError('registerLeadToken: mtls-v1 requires the public settings reference');
  }
  if (nativeSettingsRef != null && nativeTransport !== NATIVE_TRANSPORT_MTLS) {
    throw new TypeError('registerLeadToken: legacy-bearer accepts no settings reference');
  }
  if (!Array.isArray(aliases) || aliases.length === 0 || aliases.length > 64
      || !aliases.every(_safeDeploymentId)
      || new Set(aliases).size !== aliases.length) {
    throw new TypeError('registerLeadToken: aliases[] must be a bounded array of unique non-empty route aliases');
  }
  if (!Number.isSafeInteger(processGeneration) || processGeneration < 1) {
    throw new TypeError('registerLeadToken: processGeneration must be a positive safe integer');
  }
  if (transitionId != null && (typeof transitionId !== 'string' || !/^[A-Za-z0-9._:@/+\-]{1,160}$/.test(transitionId))) {
    throw new TypeError('registerLeadToken: transitionId must be a bounded opaque ID');
  }
  if (purpose === 'native-claude-passthrough') {
    if (aliases.length !== 1 || aliases[0] !== NATIVE_CLAUDE_ALIAS
        || !Array.isArray(bindings) || bindings.length !== 0
        || harness !== 'claude-code' || typeof providerThreadId !== 'string'
        || !SAFE_OWNER_ID.test(providerThreadId) || transitionId != null) {
      throw new TypeError('registerLeadToken: native Claude purpose requires the fixed OAuth alias, Claude thread, generation, empty bindings, and no transition');
    }
    // The fields are stored only for the mTLS carrier, so a legacy owner — including one whose caller
    // named 'legacy-bearer' explicitly — keeps its exact legacy entry and projection. Its resolved
    // carrier is 'legacy-bearer' either way (see _resolvedNativeTransport), and neither a certificate nor
    // a settings locator is ever manufactured for it.
    return { ctmSessionId, aliases: new Set(aliases), bindings: [], processGeneration,
      purpose, delegateScope, harness, providerThreadId,
      ...(nativeTransport === NATIVE_TRANSPORT_MTLS ? { nativeTransport, nativeCertFingerprint, nativeSettingsRef } : {}),
      ...(usageLog ? { usageLog } : {}) };
  }
  if (providerThreadId != null && (typeof providerThreadId !== 'string' || !SAFE_OWNER_ID.test(providerThreadId))) {
    throw new TypeError('registerLeadToken: providerThreadId must be a bounded identifier');
  }
  const normalizedBindings = _normalizeLeadBindings(bindings, aliases);
  const bindingHarnesses = [...new Set(normalizedBindings.map((binding) => binding.harness))];
  const derivedHarness = bindingHarnesses.length === 1 ? bindingHarnesses[0] : undefined;
  if (harness != null && (!LEAD_HARNESSES.has(harness) || !derivedHarness || harness !== derivedHarness)) {
    throw new TypeError('registerLeadToken: routed harness must match every exact binding');
  }
  if (delegateScope && !derivedHarness) {
    throw new TypeError('registerLeadToken: delegate scope requires one coherent routed harness');
  }
  const coherentHarness = harness || derivedHarness;
  return { ctmSessionId, aliases: new Set(aliases), bindings: normalizedBindings,
    processGeneration, purpose, delegateScope, ...(coherentHarness ? { harness: coherentHarness } : {}),
    ...(providerThreadId ? { providerThreadId } : {}), ...(transitionId != null ? { transitionId } : {}),
    ...(usageLog ? { usageLog } : {}) };
}

function registerLeadToken(registration = {}) {
  // ONE validation engine: the synchronous path and the asynchronous ticket path run the
  // exact same shape/normalization function, so the two can never drift apart. The commit re-runs the
  // live half against the then-current registry and writes only if it still passes.
  const validated = validateLeadTokenRegistration(registration);
  return _commitLeadRegistration(validated.token, validated.entry);
}

// The bounded code a REFUSED revocation replay carries. A static string -- never a
// token, a fingerprint or any other caller value -- so the native admin path can map it to a 409 without
// ever echoing input.
const LEAD_TOKEN_REVOKED_CODE = 'lead_token_revoked';

/**
 * The PURE half of lead-token registration: the field allowlist, the token grammar, and every
 * shape/normalization rule, including the immutable carrier/fingerprint/settings-ref pairing
 * (Exactly one carrier, the certificate digest and the public settings locator belong to
 * `mtls-v1`, and `legacy-bearer` accepts neither).
 *
 * It reads no registry state and writes nothing, which is what lets the native admin path validate a
 * registration BEFORE it awaits TLS readiness and validate it again at commit: the same function
 * produces the same immutable input both times, while the LIVE half (`_leadRegistrationConflictMessage`
 * below) is asked read-only before the ticket exists and again inside the commit. The two halves are the
 * complete rule set — neither call site re-implements any part of it.
 *
 * @param {object} registration the caller's registration body, `token` included
 * @returns {{token:string, entry:object}} the exact immutable entry a commit would write
 * @throws {TypeError} the same bounded, caller-value-free messages `registerLeadToken` has always thrown
 */
function validateLeadTokenRegistration(registration = {}) {
  const allowedFields = new Set(['token', 'ctmSessionId', 'aliases', 'bindings', 'processGeneration',
    'transitionId', 'purpose', 'delegateScope', 'harness', 'providerThreadId', 'nativeTransport',
    'nativeCertFingerprint', 'nativeSettingsRef', 'usageLog']);
  if (!registration || typeof registration !== 'object' || Array.isArray(registration)
      || Object.keys(registration).some((key) => !allowedFields.has(key))) {
    throw new TypeError('registerLeadToken: unknown registration field');
  }
  const { token, ...normalizedInput } = registration;
  if (typeof token !== 'string' || !LEAD_TOKEN_RE.test(token)) {
    throw new TypeError('registerLeadToken: token must match ctml_<32 hex>');
  }
  return { token, entry: { ..._normalizeLeadRegistration(normalizedInput), expiresAt: Infinity, revoked: false, kind: 'lead' } };
}

// The live half of registration: idempotent replay of an identical entry, and the two checks that
// need the registry (a rebind of an existing token, and a certificate already held by another LIVE
// owner). Every refusal happens before the write, so a refused registration leaves the registry
// exactly as it was.
function _commitLeadRegistration(token, next) {
  const conflict = _leadRegistrationConflictMessage(token, next);
  if (conflict) throw new TypeError(conflict);
  // A REVOKED owner is a tombstone, not an upgrade. Only an EXACT replay of a
  // revoked registration reaches here (a differing one is already the rebind conflict above), and it is
  // refused with the bounded code BEFORE the idempotent-replay short-circuit below: acknowledging it as
  // a successful grant is exactly the lie this fix removes, because the revoke released this owner's
  // certificate index row too, so the "granted" token resolved to no live owner at all.
  const revokedRefusal = _revokedLeadRegistrationRefusal(token, next);
  if (revokedRefusal) throw revokedRefusal;
  // The idempotent-replay case writes the same entry again; that is what makes a replay a no-op.
  const existing = _tokens.get(token);
  if (existing && _sameLeadRegistration(existing, next)) return { token };
  const fingerprint = _resolvedNativeCertFingerprint(next);
  _tokens.set(token, next);
  if (fingerprint) _nativeCertOwners.set(fingerprint, token);
  return { token };
}

/**
 * The revocation half of the LIVE registration rules: an EXACT replay of a revoked lead
 * registration is refused, with a bounded code and no write. It reads and writes nothing else, so asking
 * it before a ticket exists and again inside the commit is the same answer.
 *
 * A DIFFERING registration of a revoked token is NOT answered here -- the rebind conflict above owns it,
 * so every immutable-field rule and the duplicate-certificate rule keep their existing refusal. And since
 * a revoke releases the fingerprint in the same step, a different NEW token may still take that released
 * certificate over: this refusal is about the revoked IDENTITY, never about the certificate.
 *
 * @returns {Error|null} the coded TypeError the caller must throw, or null when this is not a replay of a
 *   revoked registration
 */
function _revokedLeadRegistrationRefusal(token, next) {
  const existing = _tokens.get(token);
  if (!existing || existing.kind !== 'lead' || !existing.revoked) return null;
  if (!_sameLeadRegistration(existing, next)) return null;
  const error = new TypeError('registerLeadToken: a revoked token cannot be re-registered');
  error.code = LEAD_TOKEN_REVOKED_CODE;
  return error;
}

/**
 * The read-only LIVE half of lead-token registration: everything that depends on the CURRENT registry.
 *
 * Two rules live here, and they are the complete set:
 *   1. a token that is already registered may only replay its own identical entry — a different session,
 *      generation, tuple, carrier, certificate or settings reference is a rebind, never an upgrade;
 *   2. "a certificate cannot belong to two live token owners". A superseded owner releases its
 *      fingerprint in revokeWorkerToken/resetTokens, so a NEW token may take a released certificate over
 *      while two LIVE owners can never share one. A token replaying its own entry is not a second owner.
 *
 * It writes nothing, which is what lets `beginLeadTokenRegistration()` ask this question BEFORE a ticket
 * (or a TLS listener) exists and the commit ask it again after the await — one engine, two call sites, no
 * second validator and no second authority.
 *
 * @returns {string|null} the exact TypeError message the caller must throw, or null when the registration
 *   is conflict-free
 */
function _leadRegistrationConflictMessage(token, next) {
  const existing = _tokens.get(token);
  if (existing && !_sameLeadRegistration(existing, next)) {
    return 'registerLeadToken: conflicting token registration cannot rebind session, generation, deployment tuple, carrier, certificate, or settings reference';
  }
  const fingerprint = _resolvedNativeCertFingerprint(next);
  if (fingerprint) {
    const bound = _nativeCertOwners.get(fingerprint);
    if (bound && bound !== token && _liveLeadEntry(bound)) {
      return 'registerLeadToken: client certificate is already bound to another live owner';
    }
  }
  return null;
}

// ── pending-registration tickets ───────────────────────────────────────────────
//
// The native admin path must await TLS readiness between "this registration is well formed" and "this
// registration is live on the child". A plain revalidation cannot close the window that opens: validate
// an ABSENT token, acknowledge a concurrent DELETE with 204 (nothing to revoke, because the entry does
// not exist yet), then commit a brand-new live grant the caller already gave up on.
//
// A ticket is the fix, and it is deliberately ONLY operation bookkeeping:
//   * it never enters `_tokens`, so it can never authorize a request and there is no half-live owner
//     between begin() and commit();
//   * it captures the VALIDATED IMMUTABLE input, so nothing the caller does to its own object while the
//     await is in flight can change what commits;
//   * `revokeWorkerToken`/`resetTokens` invalidate every already-identified pending ticket for their
//     scope even when no live entry exists, so a DELETE that finds nothing still fences the operation;
//   * `cancel()` removes the ticket outright, so there is no tombstone and no unbounded historical
//     revocation map — only the tickets that are genuinely still in flight exist.
//
// Static, bounded refusal codes. A caller never sees a value it supplied.
const LEAD_REGISTRATION_TICKET_CODES = Object.freeze({
  SETTLED: 'native_token_registration_settled',
  INVALIDATED: 'native_token_registration_invalidated',
  REFUSED: 'native_token_registration_refused',
});
// A conservative ceiling on concurrent in-flight native registrations, so a caller that begins tickets
// and never settles them cannot grow process memory without bound.
const MAX_PENDING_LEAD_REGISTRATIONS = 64;

/** @type {Set<{token:string, entry:object, state:string}>} */
let _pendingLeadRegistrations = new Set();

// Invalidate every ticket whose token is `token`. A non-string token invalidates NOTHING on purpose: an
// admin DELETE with a missing/odd token must never be able to mass-cancel other callers' in-flight
// registrations, and "invalidate everything" is spelled by resetTokens() below, not by an absent value.
function _invalidatePendingLeadRegistrationsForToken(token) {
  if (typeof token !== 'string' || token === '') return 0;
  let invalidated = 0;
  for (const ticket of _pendingLeadRegistrations) {
    if (ticket.token !== token) continue;
    ticket.state = 'invalidated';
    _pendingLeadRegistrations.delete(ticket);
    invalidated += 1;
  }
  return invalidated;
}

/**
 * Open an opaque pending-registration ticket for a lead token.
 *
 * Validates BEFORE anything is awaited — the shape half through the shared engine, and the LIVE half
 * (`_leadRegistrationConflictMessage`) read-only against the current registry — so a malformed OR
 * already-conflicting registration never creates a ticket and never reaches the listener (no CA load, no
 * bind). It captures the validated immutable input; `commit()` re-runs the live half against the
 * then-current registry and only then writes; `cancel()` retires the ticket without a grant.
 *
 * @param {object} registration the same body `registerLeadToken` accepts
 * @returns {{commit:()=>{ok:true,token:string}|{ok:false,code:string}, cancel:()=>void}}
 * @throws {TypeError} when the registration is malformed, or when too many tickets are already open
 */
function beginLeadTokenRegistration(registration = {}) {
  const validated = validateLeadTokenRegistration(registration);
  // Read-only conflict check BEFORE the ticket exists. The same engine runs again inside
  // commit(), so a registration that conflicts only because of a concurrent mutation is still refused
  // there — this early call is what keeps a doomed registration from ever loading a CA or binding a port.
  const conflict = _leadRegistrationConflictMessage(validated.token, validated.entry);
  if (conflict) throw new TypeError(conflict);
  // A revoked owner is refused HERE, before the ticket exists, so a doomed replay never
  // loads a CA and never binds a port. The commit below asks the same question again, so a revocation
  // that lands while the caller is awaiting is refused there too.
  const revokedRefusal = _revokedLeadRegistrationRefusal(validated.token, validated.entry);
  if (revokedRefusal) throw revokedRefusal;
  if (_pendingLeadRegistrations.size >= MAX_PENDING_LEAD_REGISTRATIONS) {
    throw new TypeError('beginLeadTokenRegistration: too many pending registrations');
  }
  const ticket = { token: validated.token, entry: validated.entry, state: 'pending' };
  _pendingLeadRegistrations.add(ticket);
  return Object.freeze({
    /**
     * Commit the captured registration. Refuses — with a bounded code and no grant — when the ticket was
     * cancelled, already committed, or invalidated by a revoke/reset that landed while the caller was
     * awaiting, and when the live revalidation now conflicts.
     */
    commit() {
      if (ticket.state === 'invalidated') return { ok: false, code: LEAD_REGISTRATION_TICKET_CODES.INVALIDATED };
      if (ticket.state !== 'pending') return { ok: false, code: LEAD_REGISTRATION_TICKET_CODES.SETTLED };
      ticket.state = 'committing';
      _pendingLeadRegistrations.delete(ticket);
      try {
        const result = _commitLeadRegistration(ticket.token, ticket.entry);
        ticket.state = 'committed';
        return { ok: true, token: result.token };
      } catch (err) {
        // The live checks refused (a concurrent owner took this certificate, or the token was rebound):
        // the bounded code is all the caller learns — never the underlying message, which is internal.
        ticket.state = 'refused';
        // ...and a revocation refusal keeps its OWN bounded code, so the native admin path answers 409
        // `lead_token_revoked` at commit time exactly as it does on the synchronous path.
        if (err && err.code === LEAD_TOKEN_REVOKED_CODE) return { ok: false, code: LEAD_TOKEN_REVOKED_CODE };
        return { ok: false, code: LEAD_REGISTRATION_TICKET_CODES.REFUSED };
      }
    },
    /** Retire the ticket. Idempotent, and never removes anybody else's ticket. */
    cancel() {
      if (ticket.state === 'pending') ticket.state = 'cancelled';
      _pendingLeadRegistrations.delete(ticket);
    },
  });
}

function pendingLeadRegistrationCount() {
  return _pendingLeadRegistrations.size;
}

function authorizeLeadRequest(token, request = {}) {
  const entry = _tokens.get(token);
  if (!entry || entry.kind !== 'lead') return { ok: false, reason: 'missing' };
  if (entry.revoked) return { ok: false, reason: 'revoked' };
  if (entry.purpose !== 'routed-primary') return { ok: false, reason: 'purpose' };
  if (!_isPlainObject(request)
      || (Object.hasOwn(request, 'ctmSessionId') && request.ctmSessionId !== entry.ctmSessionId)
      || (Object.hasOwn(request, 'sessionId') && request.sessionId !== entry.ctmSessionId)
      || (Object.hasOwn(request, 'generation') && request.generation !== entry.processGeneration)
      || (Object.hasOwn(request, 'modelId') && request.modelId !== request.wireModelId)
      || (Object.hasOwn(request, 'routeId') && request.routeId !== request.alias)) {
    return { ok: false, reason: 'binding' };
  }
  const fields = ['alias', 'wireModelId', 'harness', 'metadataRevision', 'processGeneration'];
  if (fields.some((field) => !Object.hasOwn(request, field))
      || request.processGeneration !== entry.processGeneration
      || (entry.transitionId !== undefined && request.transitionId !== entry.transitionId)
      || (request.transitionId !== undefined && request.transitionId !== entry.transitionId)) {
    return { ok: false, reason: 'binding' };
  }
  const match = entry.bindings.some((binding) => fields.slice(0, 4).every((field) => binding[field] === request[field]));
  return match ? { ok: true } : { ok: false, reason: 'binding' };
}

function authorizeNativeLeadRequest(token, request = {}) {
  const entry = _tokens.get(token);
  if (!entry || entry.kind !== 'lead') return { ok: false, reason: 'missing' };
  if (entry.revoked) return { ok: false, reason: 'revoked' };
  if (entry.purpose !== 'native-claude-passthrough') return { ok: false, reason: 'purpose' };
  if (!_isPlainObject(request) || request.alias !== NATIVE_CLAUDE_ALIAS || request.harness !== 'claude-code'
      || request.processGeneration !== entry.processGeneration
      || request.harness !== entry.harness
      || (Object.hasOwn(request, 'ctmSessionId') && request.ctmSessionId !== entry.ctmSessionId)
      || (Object.hasOwn(request, 'providerThreadId') && request.providerThreadId !== entry.providerThreadId)
      || (Object.hasOwn(request, 'transitionId') && request.transitionId != null)) {
    return { ok: false, reason: 'binding' };
  }
  return { ok: true };
}

function leadTokenBinding(token) {
  const entry = _tokens.get(token);
  if (!entry || entry.kind !== 'lead') return null;
  return {
    ctmSessionId: entry.ctmSessionId,
    aliases: [...entry.aliases],
    bindings: entry.bindings.map((binding) => ({ ...binding })),
    processGeneration: entry.processGeneration,
    purpose: entry.purpose,
    delegateScope: entry.delegateScope,
    ...(entry.harness ? { harness: entry.harness } : {}),
    ...(entry.providerThreadId ? { providerThreadId: entry.providerThreadId } : {}),
    ...(entry.transitionId !== undefined ? { transitionId: entry.transitionId } : {}),
    // The carrier and its certificate ride the binding projection exactly as supplied, so an owner on
    // the mTLS lane is distinguishable downstream and a pre-existing owner keeps its byte-identical
    // shape (absence = 'legacy-bearer' with no fingerprint; see leadTokenNativeTransport).
    ...(entry.nativeTransport ? { nativeTransport: entry.nativeTransport } : {}),
    ...(entry.nativeCertFingerprint ? { nativeCertFingerprint: entry.nativeCertFingerprint } : {}),
    ...(entry.nativeSettingsRef ? { nativeSettingsRef: entry.nativeSettingsRef } : {}),
    // The usage mark rides the binding projection exactly as supplied, so the proxy's
    // completion path can tell a dsh lane from every other lead without a second registry. Absent on
    // every registration that never set it, so those projections stay byte-for-byte unchanged.
    ...(entry.usageLog ? { usageLog: entry.usageLog } : {}),
  };
}

/**
 * The resolved transport carrier of a lead token: 'legacy-bearer' | 'mtls-v1' for a native
 * passthrough owner, null for every other kind. An owner registered before the field existed
 * resolves to 'legacy-bearer' — never to an upgraded carrier.
 * @param {string} token
 * @returns {string|null}
 */
function leadTokenNativeTransport(token) {
  const entry = _tokens.get(token);
  if (!entry || entry.kind !== 'lead') return null;
  return _resolvedNativeTransport(entry);
}

/**
 * Resolve a client certificate fingerprint to the LIVE token that owns it — the mTLS ingress
 * lookup. Never a new authority: the fingerprint is public metadata and the answer is the
 * existing registry entry, re-verified on every call. A revoked, expired, missing, non-native or
 * non-lead entry resolves null, as does any value that is not a 64-character lowercase hex digest.
 * @param {string} fingerprint SHA-256 digest of the whole DER client certificate
 * @returns {string|null} the live ctml_ token, or null
 */
function leadTokenForNativeCertificate(fingerprint) {
  if (typeof fingerprint !== 'string' || !NATIVE_CERT_FINGERPRINT_RE.test(fingerprint)) return null;
  const token = _nativeCertOwners.get(fingerprint);
  if (!token) return null;
  const entry = _liveLeadEntry(token);
  // Re-verify the entry itself, so a stale index row can never answer for a token that has since been
  // revoked, rebound or replaced: the index is an accelerator for this registry, not a second source
  // of truth.
  if (!entry || _resolvedNativeTransport(entry) !== NATIVE_TRANSPORT_MTLS
      || _resolvedNativeCertFingerprint(entry) !== fingerprint) return null;
  return token;
}

/**
 * @param {string} token
 * @param {{ttlMs:number}} opts
 * @returns {boolean} true if extended, false if the token is unknown
 */
function extendWorkerToken(token, { ttlMs } = {}) {
  const entry = _tokens.get(token);
  if (!entry || entry.revoked) return false;
  const ttl = Number.isFinite(ttlMs) && ttlMs > 0 ? ttlMs : 60 * 60 * 1000;
  entry.expiresAt = Date.now() + ttl;
  return true;
}

/**
 * @param {string} token
 * @returns {boolean} true if a live token was revoked
 */
function revokeWorkerToken(token) {
  // A revoke fences the OPERATION, not just the live entry. A DELETE that arrives while a
  // native registration is still awaiting TLS readiness finds no `_tokens` row — and must still stop
  // that registration from committing later, which is why the pending tickets are invalidated here,
  // before the early return below. No tombstone is kept: an invalidated ticket is simply retired, so
  // revoking a token that has neither an entry nor a ticket stores nothing at all.
  _invalidatePendingLeadRegistrationsForToken(token);
  const entry = _tokens.get(token);
  if (!entry) return false;
  entry.revoked = true;
  // Revoking the owner releases its certificate in the same step, so a revoked token's
  // fingerprint can never resolve to a live owner — and the certificate becomes reusable by a later
  // owner (a fresh registration), never by this one.
  if (entry.nativeCertFingerprint && _nativeCertOwners.get(entry.nativeCertFingerprint) === token) {
    _nativeCertOwners.delete(entry.nativeCertFingerprint);
  }
  if (entry.budget && typeof entry.budget.dispose === 'function') entry.budget.dispose();
  return true;
}

/**
 * The proxy child's `DELETE /_admin/tokens` (`oauth-proxy.js::_handleAdmin`, whose own-lines budget is
 * already spent) as ONE call: read the row BEFORE the revoke and write exactly one bounded tombstone
 * line for a lead grant. A tombstone of a lead token used to be silent, so nothing could name what removed a live lead's
 * grant. Observation only: the revoke itself and its return value are unchanged, and a SECOND DELETE of
 * the same token finds `revoked:true` and writes nothing.
 * @param {string} token
 * @returns {boolean} exactly what `revokeWorkerToken(token)` returns
 */
function revokeWorkerTokenWithTombstoneLog(token) {
  const summary = leadTokenEntrySummary(token);
  if (summary && summary.kind === 'lead' && !summary.revoked) {
    process.stderr.write(tombstoneLine({ token, sessionId: summary.ctmSessionId }));
  }
  return revokeWorkerToken(token);
}

// ── Generation warming: the replay gap ────────────────────────────────────────────────────────
//
// A freshly spawned child holds an EMPTY token table until CTM's lead-token replay lands in it
// (lib/oauth-proxy-supervisor.js::_replayLeadTokens POSTs each row AFTER the child's listener is up).
// A live CLI's request arriving inside that gap presents a well-formed token this generation has simply
// not been told about yet — not an identity it refused — so answering 401 'token missing' there is both
// a lie and FATAL (the Anthropic/OpenAI SDKs retry 503, never 401). A child CTM's SUPERVISOR spawned
// therefore starts WARMING and answers `503 proxy_tokens_warming` (`Retry-After: 1`) for a well-formed
// token it does not know. The window ends on the supervisor's ONE replay-complete signal, or on its own
// after LEAD_REPLAY_WARMING_MS (so a lost signal cannot wedge a child into 503 forever). Nothing else
// ends it: in particular the per-token `POST /_admin/tokens` a multi-token replay issues one at a time
// must not, or a CLI holding a LATER token would be refused fatally in the middle of its own replay.
//
// A proxy started by hand — or embedded in-process by a `require('../oauth-proxy').start()` — has no
// supervisor and no replay coming, so it is NOT warming and keeps the earlier answer (401 'token missing')
// from its very first request. The gate is the launcher's own existing contract, not a new knob: pinned
// OAUTH_PROXY_PORT is what oauth-proxy.js documents as its spawn contract (line 6/31) and what the
// supervisor sets for exactly the children it spawns (_spawnFresh, lib/oauth-proxy-supervisor.js).
//
// Nothing else is relaxed: an absent or malformed token is refused at once (it is never warming-gated)
// and a known-revoked one still reads 'revoked'.
const LEAD_REPLAY_WARMING_MS = 15 * 1000;
let _warmingUntil = String(process.env.OAUTH_PROXY_PORT || '').trim() ? Date.now() + LEAD_REPLAY_WARMING_MS : 0;

/**
 * End the warming window. Called by the child's admin handler on the supervisor's replay-complete
 * signal — the one signal there is. Idempotent.
 * @param {number} [now] injected clock (test seam only)
 */
function endTokenWarming(now = Date.now()) {
  _warmingUntil = now;
}

/**
 * @param {number} [now] injected clock (test seam only)
 * @returns {boolean} true while an unknown well-formed token must be answered 503, not 401
 */
function leadTokensWarming(now = Date.now()) {
  return now < _warmingUntil;
}

/** Test seam: re-arm the window at an explicit start, so the 15 s self-exit needs no real sleep. */
function _armTokenWarmingForTest(startedAt = Date.now()) {
  _warmingUntil = startedAt + LEAD_REPLAY_WARMING_MS;
}

/**
 * @param {unknown} token
 * @returns {boolean} true for the exact `ctmw_<32 hex>` / `ctml_<32 hex>` shapes
 */
function isWellFormedToken(token) {
  return typeof token === 'string' && (TOKEN_RE.test(token) || LEAD_TOKEN_RE.test(token));
}

// ── Revocations CTM could not deliver ─────────────────────────────────────────────────────────
//
// A revoke that lands while NO child is running deletes the registry row with nothing left to tell the
// next generation about it, so a late request from a dying CLI used to read 'missing' — hiding the real
// cause. CTM relays those ids to the next child (POST /_admin/tokens/revoked) and the child remembers
// them as bounded tombstones: at most REVOKE_TOMBSTONE_MAX ids, each for at most REVOKE_TOMBSTONE_TTL_MS,
// oldest dropped first. A tombstone can only ever produce 'revoked'; it never authorizes anything.
const REVOKE_TOMBSTONE_MAX = 256;
const REVOKE_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
/** @type {Map<string, number>} token -> expiresAt, insertion-ordered (oldest first) */
const _revokedTombstones = new Map();

function _pruneRevokedTombstones(now) {
  for (const [token, expiresAt] of _revokedTombstones) if (now >= expiresAt) _revokedTombstones.delete(token);
  while (_revokedTombstones.size > REVOKE_TOMBSTONE_MAX) _revokedTombstones.delete(_revokedTombstones.keys().next().value);
}

/**
 * @param {unknown} list well-formed token strings CTM revoked while no child was running
 * @param {number} [now] injected clock (test seam only)
 * @returns {number} how many ids were remembered
 */
function rememberRevokedTokens(list, now = Date.now()) {
  if (!Array.isArray(list)) return 0;
  let stored = 0;
  for (const token of list) {
    if (!isWellFormedToken(token)) continue;
    _revokedTombstones.delete(token); // re-insert, so eviction order is by arrival
    _revokedTombstones.set(token, now + REVOKE_TOMBSTONE_TTL_MS);
    stored += 1;
  }
  _pruneRevokedTombstones(now);
  return stored;
}

function _tombstoned(token, now) {
  const expiresAt = _revokedTombstones.get(token);
  if (expiresAt === undefined) return false;
  if (now >= expiresAt) {
    _revokedTombstones.delete(token);
    return false;
  }
  return true;
}

/** Test seam: forget every tombstone, so the next case starts from a cold generation. */
function _resetRevokedTombstonesForTest() {
  _revokedTombstones.clear();
  _warmingUntil = Date.now() + LEAD_REPLAY_WARMING_MS;
}

// ── (CTM side): the revocations CTM owes the NEXT child ───────────────────────────────────────
//
// A revoke that lands while no child runs (lib/oauth-proxy-supervisor.js::revokeLeadToken) cannot be
// delivered to a child that does not exist, so CTM keeps the ids it could not deliver and relays them on
// the next replay: `POST /_admin/tokens/revoked`, whose child handler calls rememberRevokedTokens(). The
// store is a Map the CALLER owns (`token -> expiresAtMS`, insertion-ordered, so eviction is oldest-first)
// -- CTM's own process memory is the only state and there is nothing to reset between cases -- and it is
// bounded by exactly the two constants above, so the two sides cannot drift.
//
// The transport is INJECTED (the caller's authenticated admin channel) and every call is best effort:
// relayUndeliveredRevocations() reports its own failures and never throws, because a lost relay is
// retried by the next replay and a lost replay-complete signal only costs the child its own
// LEAD_REPLAY_WARMING_MS bound.
//
// Placement: the natural home is lib/oauth-proxy-supervisor/lead-revoke-relay.js (the
// lib/oauth-proxy-supervisor/*.js extraction precedent). It lives HERE because
// lib/oauth-proxy-supervisor.js sits at its frozen line ceiling (see its line 29 require, merged for the
// same reason) and this module already owns the revocation-tombstone policy both sides share.
function rememberUndeliveredRevocation(store, token, now = Date.now()) {
  if (!(store instanceof Map) || !isWellFormedToken(token)) return false;
  store.delete(token); // re-insert, so eviction order is by arrival
  store.set(token, now + REVOKE_TOMBSTONE_TTL_MS);
  return true;
}

/**
 * The ids CTM still owes a child, oldest first. Prunes on read -- expiry plus the count ceiling -- so the
 * store needs no timer and can never grow past REVOKE_TOMBSTONE_MAX.
 * @param {Map<string, number>} store
 * @param {number} [now] injected clock (test seam only)
 * @returns {string[]}
 */
function pendingUndeliveredRevocations(store, now = Date.now()) {
  if (!(store instanceof Map)) return [];
  for (const [token, expiresAt] of store) if (now >= expiresAt) store.delete(token);
  while (store.size > REVOKE_TOMBSTONE_MAX) store.delete(store.keys().next().value);
  return [...store.keys()];
}

/**
 * Deliver what CTM owes a child over the caller's authenticated admin channel: the undelivered revocations
 * first (so a late request from a dying CLI reads 'revoked', not 'missing'), then -- only when the caller
 * says the replay has finished -- the ONE replay-complete signal that ends the child's warming window.
 * Best effort by construction: a failed POST is reported and the other one is still attempted.
 * @param {Map<string, number>} store
 * @param {{port: number, adminRequest: Function, replayComplete?: boolean, log?: (line: string) => void}} opts
 * @returns {Promise<number>} how many revocations were relayed
 */
async function relayUndeliveredRevocations(store, { port, adminRequest, replayComplete = false, log = (line) => process.stderr.write(line) } = {}) {
  const relayed = pendingUndeliveredRevocations(store);
  const post = async (path, body) => {
    try {
      await adminRequest({ port, method: 'POST', path, body });
    } catch (err) {
      log(`[model-proxy-tokens] relay ${path} failed: ${String(err && err.message || err).slice(0, 200)}\n`);
    }
  };
  if (relayed.length) await post('/_admin/tokens/revoked', { tokens: relayed });
  if (replayComplete) await post('/_admin/tokens/replay-complete', {});
  return relayed.length;
}

/**
 * @param {string} token
 * @param {string} alias
 * @returns {{ok:true}|{ok:false, reason:'missing'|'expired'|'alias'|'revoked'}}
 */
function authorize(token, alias) {
  if (!token || typeof token !== 'string' || (!TOKEN_RE.test(token) && !LEAD_TOKEN_RE.test(token))) {
    return { ok: false, reason: 'missing' };
  }
  const entry = _tokens.get(token);
  if (!entry) return { ok: false, reason: _tombstoned(token, Date.now()) ? 'revoked' : 'missing' };
  if (entry.revoked) return { ok: false, reason: 'revoked' };
  if (Date.now() > entry.expiresAt) return { ok: false, reason: 'expired' };
  if (!entry.aliases.has(alias)) return { ok: false, reason: 'alias' };
  return { ok: true };
}

/**
 * Read-only view of a live token entry. The worker
 * alias swap needs the token's session id and kind; `authorize()` is unchanged.
 * @param {string} token
 * @returns {{ctmSessionId:string, kind:string, aliases:string[]}|null} null when missing or revoked
 */
function tokenEntry(token) {
  const entry = _tokens.get(token);
  if (!entry || entry.revoked) return null;
  return { ctmSessionId: entry.ctmSessionId, kind: entry.kind || 'worker', aliases: [...entry.aliases],
    ...(entry.kind === 'lead' ? { purpose: entry.purpose, delegateScope: entry.delegateScope,
      processGeneration: entry.processGeneration, ...(entry.harness ? { harness: entry.harness } : {}),
      ...(entry.providerThreadId ? { providerThreadId: entry.providerThreadId } : {}) } : {}) };
}

/**
 * Read-only tombstone-readable summary of ONE token row, including a REVOKED one — unlike `tokenEntry()`
 * above, which deliberately answers null for a revoked token. The child's `DELETE /_admin/tokens` handler needs the
 * `kind` and the already-revoked bit BEFORE it revokes, so it can write exactly one tombstone line for a
 * lead and none for its second DELETE; the token map itself is never exposed.
 * @param {string} token
 * @returns {{kind:string, revoked:boolean, ctmSessionId:string|null}|null} null when the token is unknown
 */
function leadTokenEntrySummary(token) {
  const entry = _tokens.get(token);
  if (!entry) return null;
  return { kind: entry.kind || 'worker', revoked: entry.revoked === true, ctmSessionId: entry.ctmSessionId || null };
}

const BINDING_IDENTITY_FIELDS = ['ctmSessionId', 'generation', 'modelId', 'routeId', 'harness', 'policyRevision',
  'capabilityRevision', 'capabilityBasis', 'delegationInvocationId'];

/**
 * The explicit
 * identity comparison admitRequest has always performed, exposed side-effect free so
 * a boundary that must refuse BEFORE reserving budget (the translated-route
 * safeguards negotiation) refuses exactly as admission would, with the same code.
 * No reservation, no journal write, no state change: a mismatching request is
 * refused identically whether this or admitRequest runs it.
 * @param {string} token
 * @param {object} [request] the request's own claimed identity fields
 * @returns {{accepted:true}|{accepted:false, code:'worker_token_binding_mismatch'}}
 */
function validateRequestBinding(token, request = {}) {
  const entry = _tokens.get(token);
  // Tokens with no budget (or no entry at all) are exempt, exactly as admitRequest returns.
  if (!entry || !entry.budget) return { accepted: true };
  // Refuse conflicting explicit identity before merging trusted binding: spreading
  // binding last prevents forgery but alone would silently turn a mismatch into success.
  const claimed = _isPlainObject(request) ? request : {};
  for (const field of BINDING_IDENTITY_FIELDS) {
    if (Object.hasOwn(claimed, field) && claimed[field] !== entry.binding?.[field]) {
      return { accepted: false, code: 'worker_token_binding_mismatch' };
    }
  }
  return { accepted: true };
}

async function admitRequest(token, request = {}) {
  const entry = _tokens.get(token);
  if (!entry || !entry.budget) return { accepted: true, exempt: true, requestId: '' };
  const binding = validateRequestBinding(token, request);
  if (!binding.accepted) return { accepted: false, code: binding.code };
  // Caller supplied request fields can never replace token-bound identity.
  return await entry.budget.admit({ ...request, ...entry.binding });
}

async function completeRequest(token, requestId, telemetry) {
  const entry = _tokens.get(token);
  if (!entry || !entry.budget) return true;
  return await entry.budget.complete(requestId, { ...telemetry,
    ...(entry.binding?.delegationInvocationId ? { invocationId: entry.binding.delegationInvocationId } : {}),
    ...(entry.binding?.ctmSessionId ? { workerSessionId: entry.binding.ctmSessionId } : {}),
    ...(entry.binding?.generation ? { workerGeneration: entry.binding.generation } : {}),
  });
}

function budgetSnapshot(token) {
  const entry = _tokens.get(token);
  return entry && entry.budget ? entry.budget.snapshot() : null;
}

function workerBinding(token) {
  const entry = _tokens.get(token);
  return entry && entry.binding ? { ...entry.binding } : null;
}

async function budgetSnapshotForWorker(ctmSessionId, generation) {
  for (const entry of _tokens.values()) {
    if (entry.ctmSessionId === ctmSessionId && entry.budget
        && (generation === undefined || entry.binding.generation === Number(generation))) {
      return entry.budget.snapshot();
    }
  }
  if (typeof ctmSessionId !== 'string' || !UUID_RE.test(ctmSessionId)
      || !Number.isSafeInteger(Number(generation)) || Number(generation) < 1) return null;
  const identity = { ctmSessionId, generation: Number(generation), modelId: 'recovered', routeId: 'recovered', policyRevision: '' };
  try {
    const store = createRequestBudgetStore({ identity });
    const records = await store.read();
    if (!records.length) return null;
    // A journal may open with a stop/lease record; the base limits ride on the first admit. A snapshot-only replay arms no timer.
    const firstAdmit = records.find((record) => record.type === 'admit');
    // The carry rides on the admit limits, so the recovered budget reports
    // the same task scope the live one had (a v1 admit yields the default carry).
    const budget = createRequestBudget({ identity, policy: firstAdmit ? firstAdmit.limits : undefined, rates: null, records, setTimer: () => null, carry: firstAdmit ? carryFromLimits(firstAdmit.limits) : undefined });
    await budget.ready; // the replay's initialization is part of its own serialized sequence (nothing to write here)
    const recovered = budget.snapshot();
    budget.dispose();
    return recovered;
  } catch {
    return { generation: Number(generation), requestCount: null, knownOutputTokens: null, reservedOutputTokens: null, terminalCode: 'worker_budget_storage_error' };
  }
}

/**
 * Is a worker credential LIVE in
 * THIS process for `(ctmSessionId, generation)`? A caller that holds no local row -- CTM's boot
 * survivor census after a restart, whose proxy was adopted and kept its table -- asks here instead of
 * inferring from its own memory (ask the authority). True for an imported (handoff) row too.
 * `generation === undefined` is the "any generation" mode: true iff ANY live non-lead entry exists for
 * that session (the admin GET has no generation to compare when the query is absent or unusable).
 * Never throws: anything that is not a usable session id or generation answers false.
 * @param {string} ctmSessionId
 * @param {number|string|undefined} generation
 * @param {number} now the caller's clock (in-process seam, like mintWorkerToken's `clock`)
 * @returns {boolean}
 */
function isWorkerTokenLive(ctmSessionId, generation, now = Date.now()) {
  if (typeof ctmSessionId !== 'string' || ctmSessionId === '') return false;
  const anyGeneration = generation === undefined;
  let wanted = 0;
  if (!anyGeneration) {
    if (typeof generation === 'symbol') return false; // Number() would throw; never throw here
    wanted = Number(generation);
    if (!Number.isSafeInteger(wanted) || wanted < 1) return false;
  }
  for (const entry of _tokens.values()) {
    if (!entry || entry.kind === 'lead') continue;
    if (entry.ctmSessionId !== ctmSessionId) continue;
    if (entry.revoked === true) continue;
    if (!(entry.expiresAt > now)) continue;
    // Only a generation-bound query constrains the binding: "any generation" is the presence question.
    if (!anyGeneration && (!entry.binding || entry.binding.generation !== wanted)) continue;
    return true;
  }
  return false;
}

// Lease renewal: the live budget of this worker generation journals and applies it.
async function renewWorkerLease(ctmSessionId, { generation, lease } = {}) {
  for (const entry of _tokens.values()) {
    if (!entry.revoked && entry.budget && entry.binding
        && entry.binding.ctmSessionId === ctmSessionId && entry.binding.generation === generation) {
      return entry.budget.renewLease({ generation, lease });
    }
  }
  return { accepted: false, code: 'worker_budget_not_found' };
}

// Lead stop: the live budget of this worker generation journals the stop (idempotent).
// `kind:'worker_exited'` additionally REVOKES every non-lead entry bound to
// `(ctmSessionId, generation)` -- an entry a handoff imported has `budget: null`, so the stop loop
// alone would skip it and leave a token that still authorizes after its worker is gone. The revoke runs
// first, then the unchanged stopNow of the first live budget: a caller gets that stop result plus
// `revoked: n`, and a binding whose only entry was imported answers `{ accepted: true, revoked: n }`
// instead of `worker_budget_not_found`. Every other kind behaves exactly as before.
async function stopWorkerBudget(ctmSessionId, { generation, kind, mode, reason, requestedBy } = {}) {
  // Resolve the budget entry BEFORE the revoke below: the loop's own `!entry.revoked` guard would
  // otherwise skip the very entry this call exists to stop.
  let liveEntry = null;
  for (const entry of _tokens.values()) {
    if (!entry.revoked && entry.budget && entry.binding
        && entry.binding.ctmSessionId === ctmSessionId && entry.binding.generation === generation) {
      liveEntry = entry;
      break;
    }
  }
  let revoked = 0;
  if (kind === 'worker_exited') {
    for (const entry of _tokens.values()) {
      if (entry.kind === 'lead' || entry.revoked === true || !entry.binding
          || entry.binding.ctmSessionId !== ctmSessionId || entry.binding.generation !== generation) continue;
      entry.revoked = true;
      revoked += 1;
    }
  }
  if (liveEntry) {
    const result = await liveEntry.budget.stopNow({ kind, mode, reason, requestedBy });
    return revoked > 0 ? { ...result, revoked } : result;
  }
  if (revoked > 0) return { accepted: true, revoked };
  return { accepted: false, code: 'worker_budget_not_found' };
}

function resetTokens() {
  for (const entry of _tokens.values()) if (entry.budget && typeof entry.budget.dispose === 'function') entry.budget.dispose();
  _tokens = new Map();
  _nativeCertOwners = new Map();
  // A reset drops the whole registry, so every in-flight registration is orphaned by definition. This is
  // the ONE place that means "every ticket": each is marked invalidated (so a later commit refuses) and
  // the bookkeeping set is emptied, leaving no tombstone and no half-settled ticket behind.
  for (const ticket of _pendingLeadRegistrations) ticket.state = 'invalidated';
  _pendingLeadRegistrations.clear();
}

function tokenCount() {
  return _tokens.size;
}

// ── State export ────────────────────────────────────────────────
//
// The token registry is memory-only, and the handoff successor is a DIFFERENT process, so the rows
// have to travel over IPC. Two shapes live in `_tokens` and they are not equally serializable:
//   * a lead entry is plain data (its `aliases` is the only non-JSON member, a Set);
//   * a worker entry additionally owns a live `budget` handle (lib/model-proxy/request-budget.js: a
//     journal, a clock, in-process callbacks). That handle is PROCESS state, not a row -- it is
//     deliberately NOT serialized, and the imported row carries `budget: null`, exactly the shape
//     `mintWorkerToken` already produces for a token minted without a policy. Authorization
//     (`authorize()`, `tokenEntry()`) is therefore preserved byte-for-byte, while admission accounting
//     stays with the owner that holds the journal. Nothing re-mints or replays a worker token, and a
//     journal-replayed budget is read-only (request-budget.js: no cross-boot active resumption), so an
//     imported worker row stays budget-EXEMPT for the rest of its generation -- a known gap, deferred.

/** @returns {Array<{token:string, entry:object}>} every NON-REVOKED row, in IPC-safe (plain JSON) form. */
function exportAll() {
  const rows = [];
  for (const [token, entry] of _tokens) {
    if (!entry || entry.revoked) continue;
    if (entry.kind === 'lead') {
      rows.push({ token, entry: { ...entry, aliases: [...entry.aliases] } });
      continue;
    }
    rows.push({
      token,
      entry: {
        kind: 'worker',
        ctmSessionId: entry.ctmSessionId,
        aliases: [...entry.aliases],
        binding: entry.binding || null,
        expiresAt: entry.expiresAt,
        revoked: false,
      },
    });
  }
  return rows;
}

/**
 * Register each exported row verbatim. A row that is not shaped like an export is SKIPPED
 * rather than throwing: a successor that cannot read one row must still come up serving the rest, and
 * the row it skipped simply authorizes nothing. Re-registering an identical lead row is a no-op, which
 * is what makes an overlap between this and a later CTM replay harmless.
 * @returns {number} how many rows were registered
 */
function importAll(rows) {
  if (!Array.isArray(rows)) return 0;
  let imported = 0;
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) continue;
    const { token, entry } = row;
    if (typeof token !== 'string' || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (!Array.isArray(entry.aliases) || entry.aliases.some((alias) => typeof alias !== 'string')) continue;
    const next = entry.kind === 'lead'
      ? { ...entry, aliases: new Set(entry.aliases), expiresAt: Infinity, revoked: entry.revoked === true }
      : {
        kind: 'worker',
        ctmSessionId: entry.ctmSessionId,
        aliases: new Set(entry.aliases),
        binding: entry.binding || null,
        expiresAt: typeof entry.expiresAt === 'number' ? entry.expiresAt : Infinity,
        revoked: entry.revoked === true,
        // The budget handle is process state and is re-derived by its owner, never carried across
        // processes (see the export note above).
        budget: null,
      };
    _tokens.set(token, next);
    // The certificate -> token index is part of the registry, so a rehydrated mTLS owner keeps
    // resolving by fingerprint without a replay from CTM.
    const fingerprint = _resolvedNativeCertFingerprint(next);
    if (fingerprint) _nativeCertOwners.set(fingerprint, token);
    imported += 1;
  }
  return imported;
}

module.exports = {
  TOKEN_PREFIX,
  TOKEN_RE,
  LEAD_TOKEN_PREFIX,
  LEAD_TOKEN_RE,
  LEAD_PURPOSES,
  NATIVE_CLAUDE_ALIAS,
  NATIVE_TRANSPORTS,
  NATIVE_TRANSPORT_LEGACY,
  NATIVE_TRANSPORT_MTLS,
  NATIVE_CERT_FINGERPRINT_RE,
  NATIVE_SETTINGS_REF_RE,
  LEAD_REGISTRATION_TICKET_CODES,
  LEAD_TOKEN_REVOKED_CODE,
  MAX_PENDING_LEAD_REGISTRATIONS,
  registerLeadToken,
  validateLeadTokenRegistration,
  beginLeadTokenRegistration,
  pendingLeadRegistrationCount,
  authorizeLeadRequest,
  authorizeNativeLeadRequest,
  leadTokenBinding,
  leadTokenNativeTransport,
  leadTokenForNativeCertificate,
  mintWorkerToken,
  extendWorkerToken,
  revokeWorkerToken,
  // The child's DELETE handler's one call -- the same revoke, plus the tombstone line.
  revokeWorkerTokenWithTombstoneLog,
  authorize,
  tokenEntry,
  // The revoked-inclusive row summary the child's tombstone line is written from.
  leadTokenEntrySummary,
  // The warming window and the relayed-revocation tombstones.
  LEAD_REPLAY_WARMING_MS,
  REVOKE_TOMBSTONE_MAX,
  REVOKE_TOMBSTONE_TTL_MS,
  endTokenWarming,
  leadTokensWarming,
  isWellFormedToken,
  rememberRevokedTokens,
  _armTokenWarmingForTest,
  _resetRevokedTombstonesForTest,
  // What CTM owes the next child, delivered over an injected admin channel.
  rememberUndeliveredRevocation,
  pendingUndeliveredRevocations,
  relayUndeliveredRevocations,
  validateRequestBinding,
  admitRequest,
  completeRequest,
  budgetSnapshot,
  workerBinding,
  budgetSnapshotForWorker,
  // Rebuild the budgets of the worker rows a handoff imported (called right after importAll).
  isWorkerTokenLive,
  renewWorkerLease,
  stopWorkerBudget,
  resetTokens,
  tokenCount,
  // The memory-only rows, in IPC-safe form, and their verbatim re-registration.
  exportAll,
  importAll,
};
