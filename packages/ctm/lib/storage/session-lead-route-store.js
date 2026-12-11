'use strict';

// session_lead_route (migration v45): the gateway route a
// Claude/Codex lead runs on — one row per session, re-applied (with a fresh token) by CTM on every
// launch because neither CLI keeps a routed gateway target on a plain resume. The row is written or
// deleted only when a lead-model switch CONFIRMS; a failed switch leaves it untouched. The injected
// getters select the core-domain handle and the table-exists probe.
const MAX_FIELD_LENGTH = 200;
const LEAD_AGENTS = new Set(['claude', 'codex']);

function createSessionLeadRouteStore({ getCoreDb, tableExists, flushWal = () => {} }) {
  if (typeof getCoreDb !== 'function' || typeof tableExists !== 'function') throw new TypeError('getCoreDb and tableExists are required');
  function toRow(row) {
    if (!row) return null;
    return {
      ctm_session_id: row.ctm_session_id, agent: row.agent, route_id: row.route_id,
      model: row.model, display: row.display,
      context_window: row.context_window == null ? null : row.context_window,
      updated_at: row.updated_at,
      profile_fingerprint: row.profile_fingerprint || null,
      facts_revision: row.facts_revision || null,
      process_generation: row.process_generation == null ? null : row.process_generation,
      transition_id: row.transition_id || null,
    };
  }
  function get(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_route')) return null;
    return toRow(getCoreDb().prepare(
      'SELECT ctm_session_id, agent, route_id, model, display, context_window, updated_at, profile_fingerprint, facts_revision, process_generation, transition_id FROM session_lead_route WHERE ctm_session_id = ?'
    ).get(id));
  }
  function set({ ctmSessionId, agent, routeId, model, display = '', contextWindow = null, profileFingerprint = null, factsRevision = null, processGeneration = null, transitionId = null, preserveBinding = false } = {}) {
    const id = String(ctmSessionId || '').trim();
    const leadAgent = String(agent || '').trim();
    const route = String(routeId || '').trim();
    const modelId = String(model || '').trim();
    const shown = String(display || '');
    if (!id) throw new TypeError('ctmSessionId is required');
    if (!LEAD_AGENTS.has(leadAgent)) throw new TypeError("agent must be 'claude' or 'codex'");
    if (!route) throw new TypeError('routeId is required');
    if (!modelId) throw new TypeError('model is required');
    for (const [label, value] of [['routeId', route], ['model', modelId], ['display', shown]]) {
      if (value.length > MAX_FIELD_LENGTH) throw new TypeError(`${label} must be at most ${MAX_FIELD_LENGTH} characters`);
    }
    // Absent / null context window is stored as SQL NULL; anything else must be a positive integer.
    let window = null;
    if (contextWindow !== null && contextWindow !== undefined) {
      if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new TypeError('contextWindow must be a positive integer');
      window = contextWindow;
    }
    if (profileFingerprint != null && !/^[a-f0-9]{64}$/.test(profileFingerprint)) throw new TypeError('profileFingerprint must be a SHA-256 digest');
    if (processGeneration != null && (!Number.isSafeInteger(processGeneration) || processGeneration < 1)) throw new TypeError('processGeneration must be a positive integer');
    if (!tableExists('session_lead_route')) return null;
    // The CREATE transaction already wrote this row with the full
    // binding (profile_fingerprint / facts_revision / process_generation), and the lane-launch
    // post-create write knows only route+model. A caller for whom the create owns the binding passes
    // `preserveBinding: true`, so an existing row for the SAME route and model is returned UNTOUCHED
    // rather than upserted with nulls. No row yet, or a different route/model, behaves exactly as
    // before — so every other caller (lead-model switch, the native gates, the create transaction
    // itself) is unaffected.
    if (preserveBinding === true) {
      const existing = getCoreDb().prepare('SELECT route_id, model FROM session_lead_route WHERE ctm_session_id = ?').get(id);
      if (existing && existing.route_id === route && existing.model === modelId) return get(id);
    }
    getCoreDb().prepare(
      `INSERT INTO session_lead_route (ctm_session_id, agent, route_id, model, display, context_window, updated_at,profile_fingerprint,facts_revision,process_generation,transition_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ctm_session_id) DO UPDATE SET agent = excluded.agent, route_id = excluded.route_id, model = excluded.model, display = excluded.display, context_window = excluded.context_window, updated_at = excluded.updated_at,profile_fingerprint=excluded.profile_fingerprint,facts_revision=excluded.facts_revision,process_generation=excluded.process_generation,transition_id=excluded.transition_id`
    ).run(id, leadAgent, route, modelId, shown, window, new Date().toISOString(), profileFingerprint, factsRevision, processGeneration, transitionId);
    flushWal();
    return get(id);
  }
  function remove(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_route')) return 0;
    const changes = getCoreDb().prepare('DELETE FROM session_lead_route WHERE ctm_session_id = ?').run(id).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  return { get, set, remove };
}

// session_lead_token (migration v46): the live ctml_ lead token a
// session runs against CTM's model proxy. The supervisor keeps that registry in CTM memory only
// so this row is what lets a CTM restart that ADOPTS a surviving PTY host re-register the
// same token and rebuild session.lead_route. One row per session, written when the token is
// registered and deleted when it is revoked; the injected getters select the core-domain handle and
// the table-exists probe.
const LEAD_TOKEN_PATTERN = /^ctml_[0-9a-f]{32}$/;
// The durable carrier
// of a native owner's token row. Rows written before the native transport migration v51 (and every caller
// that does not name a carrier) are 'legacy-bearer', which is also the column default, so an old native row is never
// reinterpreted as an mTLS grant. 'mtls-v1' names the fixed `https://127.0.0.1:<port>/native-lead/v1`
// lane; the public SHA-256 fingerprint of the client certificate rides with it as public metadata (the
// private key stays in the worker, and TLS proves possession of it — a stored digest is an index into
// the live registry, not a credential). The public settings LOCATOR rides with it too: `native_settings_ref`
// is exactly 32 lowercase hex characters naming the per-attempt private settings directory the parent
// reserves before dispatch (a later package mints it with crypto.randomBytes(16).toString('hex')). It is a
// resource reference, never authentication: it is not a credential, it never appears in the endpoint path
// or an Authorization header, and one stored token can never change it in place.
const LEAD_NATIVE_TRANSPORTS = Object.freeze(['legacy-bearer', 'mtls-v1']);
const LEAD_NATIVE_TRANSPORT_DEFAULT = 'legacy-bearer';
const LEAD_NATIVE_TRANSPORT_MTLS = 'mtls-v1';
const LEAD_NATIVE_CERT_FINGERPRINT_RE = /^[a-f0-9]{64}$/;
const LEAD_NATIVE_SETTINGS_REF_RE = /^[0-9a-f]{32}$/;

function createSessionLeadTokenStore({ getCoreDb, tableExists, flushWal = () => {} }) {
  if (typeof getCoreDb !== 'function' || typeof tableExists !== 'function') throw new TypeError('getCoreDb and tableExists are required');
  function toRow(row) {
    if (!row) return null;
    return {
      ctm_session_id: row.ctm_session_id, agent: row.agent, route_id: row.route_id,
      alias: row.alias, model: row.model, token: row.token, created_at: row.created_at,
      profile_fingerprint: row.profile_fingerprint || null,
      facts_revision: row.facts_revision || null,
      process_generation: row.process_generation == null ? null : row.process_generation,
      transition_id: row.transition_id || null,
      bindings: row.bindings_json ? JSON.parse(row.bindings_json) : [],
      provider_thread_id: row.provider_thread_id || null,
      native_transport: row.native_transport || LEAD_NATIVE_TRANSPORT_DEFAULT,
      native_cert_fingerprint: row.native_cert_fingerprint || null,
      native_settings_ref: row.native_settings_ref || null,
    };
  }
  function get(ctmSessionId) {
    const id = String(ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_token')) return null;
    return toRow(getCoreDb().prepare(
      'SELECT ctm_session_id, agent, route_id, alias, model, token, created_at, profile_fingerprint, facts_revision, process_generation, transition_id, bindings_json, provider_thread_id, native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?'
    ).get(id));
  }
  function set({ ctmSessionId, agent, routeId, alias, model, token, profileFingerprint = null, factsRevision = null, processGeneration = null, transitionId = null, bindings = [], providerThreadId = null, nativeTransport = null, nativeCertFingerprint = null, nativeSettingsRef = null } = {}) {
    const id = String(ctmSessionId || '').trim();
    const leadAgent = String(agent || '').trim();
    const route = String(routeId || '').trim();
    const routeAlias = String(alias || '').trim();
    const modelId = String(model || '').trim();
    const value = String(token || '').trim();
    if (!id) throw new TypeError('ctmSessionId is required');
    if (!LEAD_AGENTS.has(leadAgent)) throw new TypeError("agent must be 'claude' or 'codex'");
    if (!route) throw new TypeError('routeId is required');
    if (!routeAlias) throw new TypeError('alias is required');
    if (!modelId) throw new TypeError('model is required');
    if (!LEAD_TOKEN_PATTERN.test(value)) throw new TypeError('token must match ctml_<32 hex>');
    if (!Array.isArray(bindings) || bindings.length > 16 || bindings.some((binding) => !binding || typeof binding.alias !== 'string' || typeof binding.wireModelId !== 'string' || !['codex-cli', 'claude-code'].includes(binding.harness) || typeof binding.metadataRevision !== 'string')) throw new TypeError('bindings must contain exact route/model/harness/revision tuples');
    if (profileFingerprint != null && !/^[a-f0-9]{64}$/.test(profileFingerprint)) throw new TypeError('profileFingerprint must be a SHA-256 digest');
    if (processGeneration != null && (!Number.isSafeInteger(processGeneration) || processGeneration < 1)) throw new TypeError('processGeneration must be a positive integer');
    if (providerThreadId != null && (typeof providerThreadId !== 'string' || !providerThreadId || providerThreadId.length > 512)) throw new TypeError('providerThreadId must be a bounded thread reference');
    if (nativeTransport != null && !LEAD_NATIVE_TRANSPORTS.includes(nativeTransport)) throw new TypeError('nativeTransport must be legacy-bearer or mtls-v1');
    // `typeof` FIRST, like the registry: a bare `.test()` coerces, so a single-element array holding a
    // well-formed digest would be accepted here and then persisted as an object the ingress can never
    // match against a real certificate. A digest is a primitive string or the write is refused.
    if (nativeCertFingerprint != null
        && (typeof nativeCertFingerprint !== 'string' || !LEAD_NATIVE_CERT_FINGERPRINT_RE.test(nativeCertFingerprint))) {
      throw new TypeError('nativeCertFingerprint must be a SHA-256 digest');
    }
    // Same `typeof`-first rule for the public settings locator: 32 lowercase hex characters, exact. An
    // array-wrapped or boxed value would coerce under a bare `.test()` and then persist as an object no
    // directory lookup could ever match, so a non-primitive is refused before the write.
    if (nativeSettingsRef != null
        && (typeof nativeSettingsRef !== 'string' || !LEAD_NATIVE_SETTINGS_REF_RE.test(nativeSettingsRef))) {
      throw new TypeError('nativeSettingsRef must be a 32-character lowercase hex resource reference');
    }
    for (const [label, field] of [['routeId', route], ['alias', routeAlias], ['model', modelId]]) {
      if (field.length > MAX_FIELD_LENGTH) throw new TypeError(`${label} must be at most ${MAX_FIELD_LENGTH} characters`);
    }
    if (!tableExists('session_lead_token')) return null;
    const carrier = nativeTransport || LEAD_NATIVE_TRANSPORT_DEFAULT;
    const fingerprint = carrier === LEAD_NATIVE_TRANSPORT_MTLS ? nativeCertFingerprint : null;
    const settingsRef = carrier === LEAD_NATIVE_TRANSPORT_MTLS ? nativeSettingsRef : null;
    // The fingerprint belongs to the mTLS carrier and to no other, and an mTLS owner must name
    // one. Both refusals precede the write, so the CHECK constraint is a backstop, never the first
    // line of defence.
    if (carrier === LEAD_NATIVE_TRANSPORT_MTLS && fingerprint == null) throw new TypeError('nativeTransport mtls-v1 requires nativeCertFingerprint');
    if (fingerprint == null && nativeCertFingerprint != null) throw new TypeError('nativeCertFingerprint is accepted only for nativeTransport mtls-v1');
    // ...and the same pairing for the public settings locator the parent reserved for this attempt.
    if (carrier === LEAD_NATIVE_TRANSPORT_MTLS && settingsRef == null) throw new TypeError('nativeTransport mtls-v1 requires nativeSettingsRef');
    if (settingsRef == null && nativeSettingsRef != null) throw new TypeError('nativeSettingsRef is accepted only for nativeTransport mtls-v1');
    // A persisted token's carrier is immutable. The SAME token may never move between lanes —
    // neither mtls-v1 -> legacy-bearer (which would hand an mTLS grant to the keychain lane) nor
    // legacy-bearer -> mtls-v1 — and its certificate and public settings locator are immutable with it,
    // so one live owner can never acquire a second identity. A FRESH token (a relaunch or a replacement
    // owner) may name any carrier, and an owner whose carrier was never named is on the legacy lane, so
    // "missing" and an explicit legacy-bearer are the same registration. The refusal is raised before the write, so the
    // original row is preserved byte-for-byte.
    const prior = getCoreDb().prepare('SELECT token, native_transport, native_cert_fingerprint, native_settings_ref FROM session_lead_token WHERE ctm_session_id = ?').get(id);
    if (prior && prior.token === value
        && ((prior.native_transport || LEAD_NATIVE_TRANSPORT_DEFAULT) !== carrier
          || (prior.native_cert_fingerprint || null) !== fingerprint
          || (prior.native_settings_ref || null) !== settingsRef)) {
      throw new TypeError('nativeTransport, nativeCertFingerprint and nativeSettingsRef cannot be rebound for the same stored token');
    }
    getCoreDb().prepare(
      `INSERT INTO session_lead_token (ctm_session_id, agent, route_id, alias, model, token, created_at,profile_fingerprint,facts_revision,process_generation,transition_id,bindings_json,provider_thread_id,native_transport,native_cert_fingerprint,native_settings_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ctm_session_id) DO UPDATE SET agent = excluded.agent, route_id = excluded.route_id, alias = excluded.alias, model = excluded.model, token = excluded.token, created_at = excluded.created_at,profile_fingerprint=excluded.profile_fingerprint,facts_revision=excluded.facts_revision,process_generation=excluded.process_generation,transition_id=excluded.transition_id,bindings_json=excluded.bindings_json,provider_thread_id=excluded.provider_thread_id,native_transport=excluded.native_transport,native_cert_fingerprint=excluded.native_cert_fingerprint,native_settings_ref=excluded.native_settings_ref`
    ).run(id, leadAgent, route, routeAlias, modelId, value, new Date().toISOString(), profileFingerprint, factsRevision, processGeneration, transitionId, JSON.stringify(bindings), providerThreadId, carrier, fingerprint, settingsRef);
    flushWal();
    return get(id);
  }
  function remove(ctmSessionId) {
    const owned = ctmSessionId && typeof ctmSessionId === 'object' ? ctmSessionId : null;
    const id = String(owned ? owned.ctmSessionId : ctmSessionId || '').trim();
    if (!id || !tableExists('session_lead_token')) return 0;
    const changes = owned
      ? getCoreDb().prepare('DELETE FROM session_lead_token WHERE ctm_session_id=? AND token=? AND process_generation=? AND transition_id IS ?').run(id, String(owned.token || ''), Number(owned.processGeneration), owned.transitionId || null).changes || 0
      : getCoreDb().prepare('DELETE FROM session_lead_token WHERE ctm_session_id = ?').run(id).changes || 0;
    if (changes) flushWal();
    return changes;
  }
  return { get, set, remove };
}

module.exports = { createSessionLeadRouteStore, createSessionLeadTokenStore };
