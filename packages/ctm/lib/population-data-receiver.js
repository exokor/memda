'use strict';

// The ONE shared receiver FRONT for the two actual native receivers —
// the brain/member front (lib/api/memory-sync-routes.js) and the CTM conversation feed
// (lib/api/conversation-sync-routes.js). It is the single place a request is CLASSIFIED against the
// pure policy (lib/population-data-policy.js) and, when the request is configured traffic, inspected
// as a WHOLE page and bound to its durable origin (lib/population-origin-binding.js) BEFORE either
// receiver reads a body, writes owner data, forwards to Memda or ACKs a sequence.
//
// WHAT THIS MODULE IS. One small facade with an isolated constructor (`createDataReceiver(deps)`) for
// tests and a process-wide singleton (`configure`/`classify`/`inspectAndBind`/`checkCurrent`) for
// production. It owns NO policy of its own: every decision is lib/population-data-policy.js's, and
// this file only resolves the cached CONTEXT that policy is handed.
//
// THE CACHED CONTEXT ONLY. Every source is a lazy getter, resolved per call, and the ONLY
// sources are the process's own caches:
//   * lib/population-configuration.js — currentPopulationConfiguration() / activePoolId()
//   * lib/instance-identity-access.js — getCachedInstanceId()
//   * lib/hub-role.js                 — currentHubRole() / currentMachineResponsibilities()
//   * lib/population-runtime.js       — snapshot() / isAdmittedPeer()
// No serving-thread SQL, no roster enumeration, no network, no timer, no ledger, no new db.js
// action, no new route and no auth row. The DB owner proxy (`db`) is injected (init13 passes
// S.dbModule) and is used ONLY for the durable origin binding.
//
// ABSENT vs PRESENT. A receiver that was never wired in this process has no population
// feature at all, so `classify` answers LEGACY — the old peer keeps working. A WIRED receiver whose
// configuration cannot be read (a missing/throwing getter, or a non-object snapshot) is INVALID
// SETUP (409 `population_setup_required`), never legacy: an unreadable configuration must not become
// the road a divergent fleet is served on. A wired receiver whose configuration is simply
// UNCONFIGURED (`{configured:false}`) is the legitimate legacy case.

const policy = require('./population-data-policy');
const replicaAuthority = require('./replica-authority');

// The closed receiver-domain vocabulary. `legacy` is CTM outbox data (a different, untyped
// contract); the two configured domains are the brain and the conversation/history feed.
const DOMAIN_BRAIN = 'brain';
const DOMAIN_CONVERSATION = 'conversation';

// The CTM machine-identity rule — the `conversation` (and legacy CTM) namespace: non-empty, at most
// 160 chars, NO whitespace anywhere, on the ORIGINAL value. `brain` is the ONLY namespace that carries
// the OPAQUE native Memda home id (internal spaces legal, surrounding whitespace refused), and the
// two namespaces never cross: a native home id is never a CTM identity and vice versa.
const CTM_ID_RE = /^\S{1,160}$/;

// The receiver's own business codes, beside the policy's closed table. They are NAMED at the route
// boundary exactly like the policy's, so a refusal never leaves as a bare 500.
const RECEIVER_STATUS = Object.freeze({
  population_setup_required: 409,
  population_origin_owner_unavailable: 503,
  population_origin_binding_conflict: 409,
  population_classification_changed: 409,
  population_home_claim_forbidden: 409,
  population_home_claim_mismatch: 409,
  population_read_selector_required: 400,
});

function statusFor(code) {
  const known = policy.statusForCode(code);
  if (known) return known;
  return RECEIVER_STATUS[String(code || '')] || 500;
}

function _refusal(code, fields = {}) {
  return {
    ok: false,
    status: statusFor(code),
    code,
    mode: fields.mode === undefined ? null : fields.mode,
    domain: fields.domain === undefined ? null : fields.domain,
    sourceInstanceId: typeof fields.sourceInstanceId === 'string' ? fields.sourceInstanceId : '',
    primaryInstanceId: typeof fields.primaryInstanceId === 'string' ? fields.primaryInstanceId : '',
    standbyInstanceId: typeof fields.standbyInstanceId === 'string' ? fields.standbyInstanceId : '',
  };
}

function _legacy(domain) {
  return { ok: true, status: 200, code: null, mode: 'legacy', domain: null, sourceInstanceId: '', primaryInstanceId: '', standbyInstanceId: '' };
}

// The per-DECISION pin: the pool and the sender's claimed assignment digest are
// captured ONCE, at classification time, so a bind/read that AWAITS an owner call still uses the
// pool the decision was made under — never a different pool resolved after the await. Keyed by the
// decision OBJECT this facade returned, so a caller cannot fabricate a pin.
const _pins = new WeakMap();

function _isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * The wired configuration snapshot, on its ORIGINAL shape. ONLY an explicit, WELL
 * FORMED `{configured:false, assignment:null}` is the legacy compatibility state; a wired receiver
 * whose snapshot is missing, `{}`, `configured:'yes'`, or `configured:true` with no assignment is
 * INVALID SETUP (409) — never a permissive fallback. (The unwired singleton is handled before this.)
 */
function _configState(value) {
  if (!_isPlainObject(value)) return { ok: false };
  if (typeof value.configured !== 'boolean') return { ok: false };
  const assignment = value.assignment === undefined ? null : value.assignment;
  if (assignment !== null && !_isPlainObject(assignment)) return { ok: false };
  if (value.configured === false) return assignment === null ? { ok: true, legacy: true } : { ok: false };
  if (assignment === null) return { ok: false };
  // The view's AUTHORITY digest travels with the state so the policy compares the
  // sender's claim against the ids a local re-key never touched; a view without one carries `null`.
  const digest = typeof value.digest === 'string' && value.digest ? value.digest : null;
  return { ok: true, legacy: false, assignment, digest };
}

/**
 * A source is either a value or a lazy accessor. Resolution is per call, never cached, and a
 * throwing accessor is UNAVAILABLE — never a silently-defaulted value.
 */
function _resolve(raw) {
  if (typeof raw !== 'function') return { ok: true, value: raw };
  try {
    return { ok: true, value: raw() };
  } catch {
    return { ok: false, value: undefined }; // expected: an unreadable cached facade is UNAVAILABLE
  }
}

/** The request header, on its ORIGINAL value: no trim, no case fold, no coercion. */
function _header(req, name) {
  if (!req || !req.headers || typeof req.headers !== 'object') return undefined;
  const lower = String(name).toLowerCase();
  const headers = req.headers;
  if (Object.prototype.hasOwnProperty.call(headers, lower)) return headers[lower];
  return undefined;
}

/** One id as a string, or '' — used only for the values the policy validates anyway. */
function _string(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * The production sources: this process's own cached facades, required LAZILY so a module that is
 * absent in a build is an UNAVAILABLE source (never a load-time crash) and so no import cycle is
 * opened with lib/hub-role.js.
 */
function _productionSources() {
  return {
    configuration: () => require('./population-configuration').currentPopulationConfiguration(),
    poolId: () => require('./population-configuration').activePoolId(),
    selfInstanceId: () => require('./instance-identity-access').getCachedInstanceId(),
    role: () => require('./hub-role').currentHubRole(),
    responsibilities: () => require('./hub-role').currentMachineResponsibilities(),
    runtime: () => require('./population-runtime'),
    // The ACTIVE switch fence this machine holds (null when there is none). Read through the
    // runtime's synchronous cache, so a classification never does I/O.
    fence: () => require('./population-runtime').currentFence(),
  };
}

/**
 * The one facade. `deps` may name every source explicitly (isolated tests) or nothing at all (the
 * production defaults above, plus the injected `db` owner proxy).
 */
function createDataReceiver(deps) {
  // `wired: false` is the deliberate "this process has no population feature" state: `configure()`
  // is the only thing that turns it on, so requiring this module can never classify anything.
  const state = { wired: false, deps: null };

  function configure(next = {}) {
    state.deps = _isPlainObject(next) ? next : {};
    state.wired = true;
    return api;
  }

  function _sources() {
    const injected = state.deps || {};
    const production = _productionSources();
    const pick = (key) => (injected[key] !== undefined ? injected[key] : production[key]);
    return {
      configuration: pick('configuration'),
      poolId: pick('poolId'),
      selfInstanceId: pick('selfInstanceId'),
      role: pick('role'),
      responsibilities: pick('responsibilities'),
      runtime: pick('runtime'),
      fence: pick('fence'),
      db: injected.db === undefined ? null : injected.db,
    };
  }

  /** The runtime facts a configured decision needs, read fresh and fail-closed. */
  function _runtimeFacts(sources, peerId, primaryInstanceId) {
    const runtime = _resolve(sources.runtime);
    if (!runtime.ok || !runtime.value) return { sourceAdmitted: false, primaryAcknowledged: false };
    const admitted = typeof runtime.value.isAdmittedPeer === 'function' ? runtime.value.isAdmittedPeer : null;
    let sourceAdmitted = false;
    if (peerId && admitted) {
      try { sourceAdmitted = admitted.call(runtime.value, peerId) === true; } catch { sourceAdmitted = false; }
    }
    let acknowledgedTargets = [];
    if (typeof runtime.value.snapshot === 'function') {
      try {
        const snap = runtime.value.snapshot();
        if (snap && Array.isArray(snap.acknowledgedTargets)) acknowledgedTargets = snap.acknowledgedTargets;
      } catch { acknowledgedTargets = []; }
    }
    const primaryAcknowledged = !!primaryInstanceId && acknowledgedTargets.includes(primaryInstanceId);
    return { sourceAdmitted, primaryAcknowledged };
  }

  /**
   * THE classification. Returns the policy's decision (or this facade's named refusal) and NOTHING
   * else: no body is read here, no binding is written, no ACK is sent.
   */
  function classify(req, domain) {
    if (!state.wired) return _legacy(domain);
    const sources = _sources();

    const cfg = _resolve(sources.configuration);
    if (!cfg.ok) return _refusal('population_setup_required', { domain });
    // A WIRED receiver answers legacy ONLY on an explicit, well-formed
    // `{configured:false, assignment:null}`. A missing/`{}`/typed-wrong snapshot is invalid setup.
    // NOT `state`: the closure wiring state of this receiver lives under that name in this same
    // scope, and shadowing it here would put `state.wired` above into the temporal dead zone.
    const configState = _configState(cfg.value);
    if (!configState.ok) return _refusal('population_setup_required', { domain });
    if (configState.legacy) return _legacy(domain);

    const assignment = configState.assignment;
    const primaryInstanceId = _isPlainObject(assignment) && Array.isArray(assignment.coordinatorIds) ? _string(assignment.coordinatorIds[0]) : '';

    const poolId = _resolve(sources.poolId);
    const selfId = _resolve(sources.selfInstanceId);
    const role = _resolve(sources.role);
    const responsibilities = _resolve(sources.responsibilities);
    // `responsibilities` legitimately reads as no row; the policy then refuses the memory domains
    // with `memory_home_required`. A THROWING accessor is different: the target's own authority is
    // unreadable, so the configured answer is invalid setup rather than a guessed assignee.
    if (!poolId.ok || !selfId.ok || !role.ok || !responsibilities.ok) {
      return _refusal('population_setup_required', { domain, primaryInstanceId });
    }

    const peerId = replicaAuthority.authenticatedSource(req && req.ctmAuth);
    const facts = _runtimeFacts(sources, peerId, primaryInstanceId);
    // The active switch fence, if any. A THROWING accessor counts as NO fence — fail OPEN on
    // purpose: a boot window without a readable fence can only accept uploads that the coverage check
    // later drains, whereas failing closed there would refuse this box's own legitimate traffic.
    const fence = _resolve(sources.fence);

    const decision = policy.classifyIncoming({
      assignment,
      poolId: _string(poolId.value),
      selfInstanceId: _string(selfId.value),
      role: role.value === undefined ? null : role.value,
      responsibilities: responsibilities.value,
      ctmAuth: req && req.ctmAuth,
      // The ORIGINAL header values: the sender's claimed assignment identity and protocol scope.
      assignmentDigest: _header(req, policy.HEADER_ASSIGNMENT),
      // THIS machine's AUTHORITY digest, so the policy compares the claim against
      // the ids a local re-key never touched (an older caller without one falls back to hashing).
      assignmentDigestNow: configState.digest,
      // The ORIGINAL revision header, unparsed: the policy owns the canonical-decimal rule.
      assignmentRevision: _header(req, policy.HEADER_REVISION),
      fence: fence.ok && _isPlainObject(fence.value) ? fence.value : null,
      scope: _header(req, policy.HEADER_SCOPE),
      sourceAdmitted: facts.sourceAdmitted,
      primaryAcknowledged: facts.primaryAcknowledged,
      domain,
    });
    if (decision && decision.ok === true) {
      // The pin the bind/read steps use: the ORIGINAL pool + the sender's claimed
      // assignment digest, captured with the decision and never re-resolved after an await.
      _pins.set(decision, {
        poolId: _string(poolId.value),
        assignmentDigest: _header(req, policy.HEADER_ASSIGNMENT),
        domain,
        // The receiver that produced this decision, so `contextFor` can refuse a decision another
        // receiver made (the WeakMap is module-wide; the pin is per-decision).
        receiver: api,
      });
    }
    return decision;
  }

  /** The pin for a decision this facade produced, or null (a caller-made object is never trusted). */
  function _pin(decision) {
    if (!decision || typeof decision !== 'object') return null;
    return _pins.get(decision) || null;
  }

  /**
   * THE DECISION'S OWN CONTEXT: a COPY of the pinned
   * `{poolId, assignmentDigest}` — the pool the classification was made under and the assignment
   * identity the sender claimed — for a caller (the history route) that must carry that exact pin.
   *
   * WHAT IT IS NOT. Not a permission, not an authority, not a freshness claim and not a bypass: the
   * caller still runs `checkCurrent` before and after EVERY awaited owner step, exactly as it would
   * without this method. It also carries no body, no actor, no URL and no secret — two identifiers the
   * sender already put on the wire.
   *
   * The ONLY source is the private `_pins` WeakMap, reached through `_pin`, so a forged/copied
   * decision object, a decision ANOTHER receiver produced, an unwired receiver's legacy answer, and a
   * missing/malformed pin all read `null`. The returned object is a FRESH copy, so mutating it cannot
   * move the pin (and the pin is never handed out). Pure: no DB, no network, no I/O, no state change.
   */
  function contextFor(decision) {
    const pin = _pin(decision);
    if (!pin || pin.receiver !== api) return null;
    if (typeof pin.poolId !== 'string' || !pin.poolId) return null;
    if (typeof pin.assignmentDigest !== 'string' || !pin.assignmentDigest) return null;
    return { poolId: pin.poolId, assignmentDigest: pin.assignmentDigest };
  }

  /** How two decisions differ — the ONLY comparison the post-bind re-evaluation makes. */
  function _changed(before, after) {
    return !after
      || after.ok !== true
      || after.mode !== before.mode
      || after.domain !== before.domain
      || after.sourceInstanceId !== before.sourceInstanceId
      || after.primaryInstanceId !== before.primaryInstanceId
      || after.standbyInstanceId !== before.standbyInstanceId;
  }

  /**
   * Re-evaluate the CURRENT classification against the original decision. Used after the awaited
   * binding: a configuration, admission or ACK that moved mid-flight refuses BEFORE the caller
   * issues its owner apply — and never rolls back a binding that was already recorded.
   */
  function checkCurrent(req, domain, original) {
    const after = classify(req, domain);
    if (_changed(original, after)) {
      return _refusal('population_classification_changed', { domain, mode: original ? original.mode : null });
    }
    return { ok: true, status: 200, code: null, mode: after.mode, domain: after.domain, decision: after };
  }

  /**
   * The durable-binding seam. A test (or a future wiring) may INJECT the owner module; otherwise the
   * companion's module is required LAZILY, and one that has not landed yet (or is half-written) is a
   * NAMED 503 rather than a permissive fallback.
   */
  function _bindingModule() {
    const injected = state.deps ? state.deps.originBinding : undefined;
    if (injected && typeof injected.bindOrigin === 'function') return injected;
    try {
      const mod = require('./population-origin-binding');
      if (!mod || typeof mod.bindOrigin !== 'function') return null;
      return mod;
    } catch {
      return null; // expected: the companion's module has not landed yet
    }
  }

  function _readBindingModule() {
    const injected = state.deps ? state.deps.originBinding : undefined;
    if (injected && typeof injected.readOrigin === 'function') return injected;
    try {
      const mod = require('./population-origin-binding');
      if (!mod || typeof mod.readOrigin !== 'function') return null;
      return mod;
    } catch {
      return null;
    }
  }

  function _ownerUnavailable(domain, mode) {
    return _refusal('population_origin_owner_unavailable', { domain, mode });
  }

  async function _bind(sources, pin, domain, sourceInstanceId, originInstanceId, mode) {
    const db = sources.db;
    if (!db || typeof db.hubRoleStoreMutate !== 'function') return _ownerUnavailable(domain, mode);
    const mod = _bindingModule();
    if (!mod) return _ownerUnavailable(domain, mode);
    // The ORIGINAL pool the decision was made under — never a pool re-read after the
    // await (a configuration edit mid-flight must not silently re-target the owner write).
    const poolId = pin && pin.poolId ? pin.poolId : _string(_resolve(sources.poolId).value);
    try {
      await mod.bindOrigin({
        db,
        poolId,
        domain,
        sourceInstanceId,
        originInstanceId,
      });
    } catch (error) {
      const status = Number(error && error.status) || 0;
      const code = String((error && error.code) || '');
      // The owner surface being missing/unusable is the NAMED 503; a coded conflict is the NAMED
      // 409; any other 4xx the owner itself named is passed through with ITS code and status, and
      // anything else fails closed as 503 rather than being read as a permissive success.
      if (status === 503 || /OWNER_UNAVAILABLE/i.test(code)) return _ownerUnavailable(domain, mode);
      if (status === 409 || /conflict/i.test(code)) return _refusal('population_origin_binding_conflict', { domain, mode });
      if (status >= 400 && status < 500) {
        return { ok: false, status, code: code || 'population_origin_binding_invalid', mode, domain, sourceInstanceId: '', primaryInstanceId: '', standbyInstanceId: '' };
      }
      return _ownerUnavailable(domain, mode);
    }
    return { ok: true, status: 200, code: null, sourceInstanceId, originInstanceId };
  }

  /**
   * Read the durable binding for a configured READ (own-origin vector/changes). It NEVER binds: a
   * read is not an upload, so the owner constant is only compared, never created.
   */
  async function readBinding(req, decision) {
    if (!decision || decision.ok !== true || decision.mode === 'legacy') return { ok: true, binding: null };
    const sources = _sources();
    const db = sources.db;
    if (!db || typeof db.hubRoleStoreMutate !== 'function') return _ownerUnavailable(decision.domain, decision.mode);
    const mod = _readBindingModule();
    if (!mod) return _ownerUnavailable(decision.domain, decision.mode);
    const pin = _pin(decision);
    try {
      const result = await mod.readOrigin({
        db,
        poolId: pin && pin.poolId ? pin.poolId : _string(_resolve(sources.poolId).value),
        domain: decision.domain,
        sourceInstanceId: decision.sourceInstanceId,
      });
      // EVERY read re-check happens AFTER the awaited owner read and BEFORE the caller
      // forwards/runs its owner action — a digest/admission/ACK that moved mid-read must not be
      // served the page the caller is about to be handed.
      const current = checkCurrent(req, decision.domain, decision);
      if (!current.ok) return current;
      // A CONVERSATION row's origin root IS a CTM machine identity,
      // and the one this read may serve is the caller's OWN authenticated CTM id — never the
      // native/opaque brain home id and never another machine's id. A row that holds anything else is
      // an earlier bad binding, and it is refused with the NAMED 409 rather than handed to the caller
      // on the strength of a body-declared selector (the store owns "never rewritten, never deleted";
      // this read only refuses to pass it on). `decision.sourceInstanceId` is already a strict CTM id
      // on every configured path, so this one comparison covers the namespace too.
      const binding = (result && result.binding) || null;
      if (binding && decision.domain === DOMAIN_CONVERSATION
        && binding.originInstanceId !== decision.sourceInstanceId) {
        return _refusal('population_origin_mismatch', { domain: decision.domain, mode: decision.mode });
      }
      return { ok: true, binding };
    } catch (error) {
      // The owner surface being missing/unusable stays the NAMED 503; the owner's own coded 409 (a
      // bad stored conversation binding, or a conflict the store itself named) is the NAMED conflict
      // — never a misleading "owner unavailable".
      const status = Number(error && error.status) || 0;
      const code = String((error && error.code) || '');
      if (status === 409 || /conflict/i.test(code)) {
        return _refusal('population_origin_binding_conflict', { domain: decision.domain, mode: decision.mode });
      }
      return _ownerUnavailable(decision.domain, decision.mode);
    }
  }

  /**
   * The WHOLE-PAGE guard plus the awaited durable binding, in that order and nothing else. A refusal
   * here means the caller performs ZERO owner work: no body was applied, no ACK was recorded and no
   * vector/seed/file mutation happened.
   */
  async function inspectAndBind(req, decision, body) {
    if (!decision || decision.ok !== true) return decision || _refusal('population_setup_required', {});
    const domain = decision.domain;
    // (1) The pure whole-page inspection — a mixed-origin page, a missing ACK selector or a
    // malformed body is refused as a WHOLE, before any binding, apply or ACK.
    const guard = policy.inspectIncomingBatch(decision, { domain, body });
    if (!guard.ok || guard.mode === 'legacy') return guard;

    const sources = _sources();
    const page = _isPlainObject(body) ? body : {};
    const declaredOrigin = page.sourceInstanceId;

    // (1b) A context that ALREADY moved while classification was in hand refuses
    // BEFORE the binding is written — the owner is never asked to record a stale decision.
    const preBind = checkCurrent(req, domain, decision);
    if (!preBind.ok) return preBind;

    // (2) The durable origin binding. Own-origin: the AUTHENTICATED CTM peer is the source and the
    // page's declared origin is the origin. Replica: the assignment's exact primary CTM id is bound
    // to the page's native brain id — one constant binding, never an overwrite.
    const pin = _pin(decision);
    let bound;
    if (guard.mode === 'own-origin') {
      if (!_isPlainObject(body)) return _refusal('population_body_invalid', { domain, mode: guard.mode });
      bound = await _bind(sources, pin, domain, decision.sourceInstanceId, declaredOrigin, guard.mode);
    } else {
      // (2a) The NAMESPACE fence on the value this receiver is about to record as the origin root,
      // taken BEFORE the binding write so a refused page costs ZERO owner work. `brain` keeps the
      // existing OPAQUE native home rule (internal spaces legal, surrounding whitespace refused);
      // `conversation` is CTM-namespace data, so its declared source must be a strict CTM machine id
      // AND the assignment's exact primary — the native home id is never accepted as a CTM identity.
      // This is the receiver's own fence over its OWN bind arguments (the pure policy already refuses
      // the same page as a whole), not a second copy of the policy's own-origin/entry rules.
      const replicaOriginOk = domain === DOMAIN_CONVERSATION
        ? (typeof declaredOrigin === 'string' && CTM_ID_RE.test(declaredOrigin) && declaredOrigin === decision.primaryInstanceId)
        : replicaAuthority.isValidHomeClaim(declaredOrigin);
      if (!replicaOriginOk) {
        return _refusal('population_origin_mismatch', { domain, mode: guard.mode });
      }
      bound = await _bind(sources, pin, domain, decision.primaryInstanceId, declaredOrigin, guard.mode);
    }
    if (!bound.ok) return bound;

    // (3) Re-evaluate: a configuration/admission/ACK that moved while the binding was awaited
    // refuses BEFORE the caller issues its owner apply. The binding just recorded is NOT rolled back.
    const current = checkCurrent(req, domain, decision);
    if (!current.ok) return current;

    return {
      ok: true,
      status: 200,
      code: null,
      mode: guard.mode,
      domain: guard.domain,
      sourceOriginId: guard.sourceOriginId,
      entryCount: guard.entryCount,
      sourceInstanceId: bound.sourceInstanceId,
      originInstanceId: bound.originInstanceId,
    };
  }

  const api = {
    configure,
    classify,
    inspectAndBind,
    checkCurrent,
    contextFor,
    readBinding,
    _sources,
    _resetForTests() {
      state.wired = false;
      state.deps = null;
    },
  };
  // `createDataReceiver(deps)` wires immediately; the constructor called with NO argument is the
  // deliberate unwired state the module singleton starts in (a process with no population feature
  // classifies every request legacy until init13 configures it).
  if (deps !== undefined) configure(deps);
  return api;
}

// The process-wide singleton every route module and init13 share.
const _singleton = createDataReceiver();

module.exports = {
  createDataReceiver,
  configure: (deps) => _singleton.configure(deps),
  classify: (req, domain) => _singleton.classify(req, domain),
  inspectAndBind: (req, decision, body) => _singleton.inspectAndBind(req, decision, body),
  checkCurrent: (req, domain, original) => _singleton.checkCurrent(req, domain, original),
  contextFor: (decision) => _singleton.contextFor(decision),
  readBinding: (req, decision) => _singleton.readBinding(req, decision),
  _resetForTests: () => _singleton._resetForTests(),
  DOMAIN_BRAIN,
  DOMAIN_CONVERSATION,
  RECEIVER_STATUS,
};
