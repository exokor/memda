'use strict';

// Turns a persisted
// lead route (session_lead_route row, or a switch's msg._launchLeadRoute target) into the env +
// argv a Claude/Codex LEAD launch runs against CTM's model proxy. The token is freshly registered
// on every launch and the previous one for the same session is revoked first. A readiness
// failure is REFUSED, never downgraded to native.
//
// The route env/args are computed here and merged, at spawn time, into spawnEnv/launchArgs
// only — never into msg.env / _launchEnvOverrides / session.args / startup_tasks.

const { DelegateError } = require('./proxy-route-readiness');
const { stripModelFlags, insertBeforeCodexResume } = require('../launch-model-override');
const { codexProxyProviderArgs } = require('../codex-launch-health');
const { prepareHarnessModelProfile, ADAPTER_VERSION } = require('../harness-model-profile');
const { WORKER_MODEL_ALIAS } = require('../model-proxy/lead-worker-picks');
const { modelExecutionRecipeMetadata } = require('../model-execution-recipe-metadata');
const { leadWireAgent } = require('../lead-wire-agent');
const { opencodeLeadProvider, OPENCODE_LEAD_PROVIDER_ID, OPENCODE_LEAD_MODEL_REF } = require('./opencode-lead-provider');
const nativeLeadLifetime = require('./native-lead-lifetime'); const { notifyAdoptFailure } = require('./lead-route-adopt-failure'); const { adoptRoutedLeadRoute } = require('./lead-route-adopt-routed'); // share this line because the file is at its file-size ceiling; the bindings are the out-parameter bridge and the routed adopt branch below
const { routedOwnerRows, persistRoutedOwnerRows } = require('./lead-route-owner-rows'); // the DURABLE owner rows (session_lead_token + session_lead_route) and who writes them, split out to keep this file under its freeze

const READINESS_BUDGET_MS = 12000;

// The sleeve for the two native-only resources — the settings client
// and the fixed endpoint getter — installed ONCE by the server
// and resolved LAZILY here.
//
// It stays a getter (never a value captured at load) for two reasons: the server constructs both
// beside `_launchPlanPool`, which is after this module is first required, and an import of the server
// from here would be a cycle. Dependency INJECTION still wins: `_resolveDeps` consults an explicitly
// supplied value first (including an explicit `null`, which means "native preparation is unavailable"
// rather than "fall through to the configured client").
let _nativeLeadResources = null;

function configureNativeLeadResources(getDeps) {
  _nativeLeadResources = typeof getDeps === 'function' ? getDeps : null;
  return true;
}

function _configuredNativeLeadResources() {
  if (!_nativeLeadResources) return { settingsClient: null, getNativeBaseUrl: null };
  try {
    const deps = _nativeLeadResources() || {};
    return {
      settingsClient: deps.settingsClient || null,
      getNativeBaseUrl: typeof deps.getNativeBaseUrl === 'function' ? deps.getNativeBaseUrl : null,
    };
  } catch {
    /* REPORT: a throwing getter means the native carrier is unavailable, never a half-configured one. */
    return { settingsClient: null, getNativeBaseUrl: null };
  }
}

// sessionId -> the exact token owner for the currently active PTY. Exit callbacks carry a captured
// owner so an old PTY can never revoke a newer generation's token.
// The sentinel route id persisted on a lead's session_lead_token row when the token
// exists ONLY so its subagents can reach the proxy (a native Claude lead with a routed pick). The
// session itself has no lead route -- adoption returns null for this row (see adoptLeadRouteForSession).
const SUBAGENT_PICK_ROUTE_ID = '@subagent-pick';
// The one built-in alias a native Claude lead's subagents are routed through.
const SUBAGENT_PICK_ALIAS = 'anthropic-oauth';

// sessionId -> exact owner for the live lead proxy token (routed-primary or native auth-only).
const _leadTokensBySession = new Map();

// Resolved lazily so the readiness singleton delegate-worker.configure() created is picked up on
// the first launch, and so tests can inject fakes without touching the real proxy.
function _defaultDeps() {
  const supervisor = require('../oauth-proxy-supervisor');
  const readiness = require('./proxy-route-readiness').getLeadRouteReadiness();
  // The persisted session_lead_token row survives a CTM restart. Resolved lazily like the
  // others (db.js is a large module) and read at call time so the store helpers exist.
  const db = require('../../db-owner-client');
  const store = {
    setSessionLeadToken: (...args) => db.setSessionLeadToken(...args),
    deleteSessionLeadToken: (...args) => db.deleteSessionLeadToken(...args),
    getSessionLeadToken: (...args) => db.getSessionLeadToken(...args),
    getSessionLeadRoute: (...args) => db.getSessionLeadRoute(...args),
    setSessionLeadRoute: (...args) => db.setSessionLeadRoute(...args), // routed adopt repairs a clobbered route row (lead-route-adopt-routed.js)
    getCodingModelTransition: (...args) => db.getCodingModelTransition(...args),
    stageSessionLeadToken: (...args) => db.stageSessionLeadToken(...args),
    clearStagedSessionLeadToken: (...args) => db.clearStagedSessionLeadToken(...args),
  };
  return { supervisor, readiness, store };
}

function _resolveDeps(deps) {
  const defaults = _defaultDeps();
  const native = _configuredNativeLeadResources();
  // An EXPLICITLY supplied value wins, including `settingsClient: null` (native preparation
  // deliberately unavailable) — and an ABSENT one resolves through the lazy configured getter instead
  // of a truthy fall-through that would drop the caller's intent.
  const supplied = (key) => !!deps && Object.prototype.hasOwnProperty.call(deps, key) && deps[key] !== undefined;
  return {
    supervisor: (deps && deps.supervisor) || defaults.supervisor,
    // explicit readiness:null means DISABLED (proxy_unconfigured), never a fall-through to the
    // configured singleton; omitted/undefined readiness still resolves to the singleton.
    readiness: deps && deps.readiness !== undefined ? deps.readiness : defaults.readiness,
    store: (deps && deps.store) || defaults.store,
    profileLoader: (deps && deps.profileLoader) || (deps && deps.readiness && deps.readiness.profileLoader) || prepareHarnessModelProfile,
    settingsClient: supplied('settingsClient') ? deps.settingsClient : native.settingsClient,
    getNativeBaseUrl: supplied('getNativeBaseUrl') ? deps.getNativeBaseUrl : native.getNativeBaseUrl,
  };
}

// The native settings client returns its own bounded codes; the launcher reports a bounded REASON so a
// caller (and the picker) never has to interpret a client-internal code.
function _nativePrepareReason(prepared) {
  const code = String((prepared && prepared.code) || '').slice(0, 64);
  if (code === 'launch_aborted') return 'launch_aborted';
  if (code === 'native_settings_stale_owner') return 'lead_generation_superseded';
  if (code === 'launch_plan_pool_closed' || code === 'native_settings_pool_required') return 'native_settings_unavailable';
  return 'native_settings_prepare_failed';
}

// The FINITE failure vocabulary for a native adoption. At base both channels
// collapsed into one generic reason, so a refused PROXY replay read as a settings failure. Every field is
// a fixed literal or an EXACT member of a code table this build exports, so an exception message, token,
// PEM or settings path can only ever map to `unknown`.
const NATIVE_ADOPTION_STAGE_SETTINGS = 'settings';
const NATIVE_ADOPTION_STAGE_PROXY = 'proxy';
const NATIVE_ADOPTION_UNKNOWN = 'unknown';
// The one generic reason a failed mTLS verification still returns to its caller (unchanged from base, so
// the claim contract is compatible). It is a NAMED constant because the claim-failure branch below uses it
// to recognise "the finite diagnostic for this failure was already emitted" — one shared verification, one
// diagnostic — and a bare literal in two places would drift.
const NATIVE_ADOPTION_GENERIC_REASON = 'native_settings_adopt_failed';
// The reasons `oauth-proxy-supervisor.adoptLeadToken` can refuse with (`_normalizeLeadRegistration`,
// `_registerLeadTokenIntoChild`) — plus `unknown` for anything else.
const NATIVE_ADOPTION_PROXY_REASONS = new Set([
  'proxy_unavailable', 'admin_rejected', 'revoked', 'invalid_token',
  'invalid_binding', 'missing_exact_binding', 'conflicting_binding',
]);
// The two underlying codes worth naming as a CAUSE: a handoff that closed the listener this attempt was
// talking to, and a token the registry already tombstoned. Exact matching only.
const NATIVE_ADOPTION_CAUSES = new Set(['native_lead_listener_closed', 'lead_token_revoked']);

// The settings allowlist is built from the EXPORTED code tables of the settings/client modules, with one
// LITERAL specifier per table (never computed). Those modules are invariants of this build: a missing table
// throws here rather than silently shrinking the allowlist.
let _nativeAdoptionSettingsReasons = null;
function _nativeSettingsReasons() {
  if (!_nativeAdoptionSettingsReasons) {
    _nativeAdoptionSettingsReasons = new Set([
      ...Object.values(require('../native-lead-settings').NATIVE_LEAD_SETTINGS_CODES),
      ...Object.values(require('../native-lead-tls').NATIVE_LEAD_TLS_CODES),
      ...Object.values(require('../native-lead-settings-client').NATIVE_LEAD_SETTINGS_CLIENT_CODES),
    ]);
  }
  return _nativeAdoptionSettingsReasons;
}

// The CAUSE is the underlying condition, and it is read from every bounded carrier the two channels
// actually use: a thrown error's `code`/`cause`, and the supervisor's `error` field (the refusal object
// carries the listener/tombstone code there: `{ok:false, reason:'admin_rejected', error:'native_lead_listener_closed'}`).
// Each candidate is EXACT-matched against the two-member allowlist, so a free-form exception message or any
// other caller text can only ever map to `unknown` — nothing is echoed.
function _adoptionCause(...values) {
  for (const value of values) {
    if (typeof value === 'string' && NATIVE_ADOPTION_CAUSES.has(value)) return value;
  }
  return NATIVE_ADOPTION_UNKNOWN;
}

function _adoptionSettingsReason(...values) {
  const allowlist = _nativeSettingsReasons();
  for (const value of values) {
    if (typeof value === 'string' && allowlist.has(value)) return value;
  }
  return NATIVE_ADOPTION_UNKNOWN;
}

function _adoptionProxyReason(...values) {
  for (const value of values) {
    if (typeof value === 'string' && NATIVE_ADOPTION_PROXY_REASONS.has(value)) return value;
  }
  return NATIVE_ADOPTION_UNKNOWN;
}

/**
 * The ONE bounded diagnostic per failed native adoption. `stage` says which channel
 * refused, `reason` is an allowlisted code for that stage, and `cause` names the underlying condition when
 * it is exactly one of the two known ones. Nothing here is interpolated from an exception, a token, a PEM
 * or a settings reference; the session id is truncated like every other launcher line.
 */
function _emitNativeAdoptionFailure(sessionId, failure) {
  const line = `[lead-route] native adoption failed session=${String(sessionId ?? '').slice(0, 64)}`
    + ` stage=${failure.stage} reason=${failure.reason} cause=${failure.cause}\n`;
  process.stderr.write(line);
  return failure;
}

// The two channels, each with its own allowlist. A settings verification reports one bounded code and the
// two vocabularies are disjoint, so it is offered to both.
function _emitNativeSettingsFailure(sessionId, code) {
  return _emitNativeAdoptionFailure(sessionId, {
    stage: NATIVE_ADOPTION_STAGE_SETTINGS,
    reason: _adoptionSettingsReason(code),
    cause: _adoptionCause(code),
  });
}

// `{ reason: [...], cause: [...] }` — the refusal's own code(s) vs the underlying condition code(s). The
// lists are DELIBERATELY separate: only a refusal's own reason may name a reason, while `error` is eligible
// as a cause ONLY — so free-form text can never be promoted into a semantic reason, and a reason word
// arriving in `error` (e.g. `'revoked'`) stays `unknown`.
function _emitNativeProxyFailure(sessionId, { reason = [], cause = [] } = {}) {
  return _emitNativeAdoptionFailure(sessionId, {
    stage: NATIVE_ADOPTION_STAGE_PROXY,
    reason: _adoptionProxyReason(...reason),
    cause: _adoptionCause(...cause),
  });
}

// The fence every awaited boundary re-checks. It is the coordinator's PURE
// current-generation accessor when the caller supplies one (the server's provider deps do); without
// one this is a no-op fence, exactly as before, so existing callers keep their current semantics.
function _nativeOwnerFence(target, deps) {
  const provided = typeof target?.isCurrentGeneration === 'function' ? target.isCurrentGeneration
    : (typeof deps?.isCurrentGeneration === 'function' ? deps.isCurrentGeneration : null);
  if (!provided) return () => true;
  return () => {
    try { return provided() === true; }
    catch { return false; }
  };
}

/**
 * The PRODUCTION-USED cleanup factory. It lives in the launcher because the launcher
 * is the only module that knows how to revoke a NON-native (legacy/routed) owner; it passes that exact
 * revoker to the native leaf, which itself imports no launcher and no global service. response.js and
 * server.js call THIS factory, so the exit paths and the launcher share one implementation.
 */
function createLeadRouteLifetimeCleanup(request = {}) {
  const { sessionId, ownership, hosted, deps = {} } = request;
  return nativeLeadLifetime.createNativeLeadRouteCleanup({
    sessionId, ownership, hosted,
    revokeOwnerWithoutRecord: async (capturedOwner) => {
      try { return (await revokeLeadRouteForSessionAsync(sessionId, capturedOwner, deps)) !== false; }
      catch (error) {
        void error; // REPORT: a throwing legacy revoke is a failed revoke; the caller receives the typed false
        return false;
      }
    },
  });
}

// The native owner's ROW and GRANT phases as private leaf closures bound to the EXACT
// deps this launch was prepared with. The lifetime record calls these leaves — never a global service,
// and never back through the public revoker (no recursion). Two properties are load-bearing:
//   * each phase reports its own success, so a retry after a partial failure redoes only the phase that
//     is still outstanding and can therefore still reach the file phase (the bug was a repeated row
//     delete reporting "0 removed" and permanently masking the files);
//   * the authoritative in-memory owner is dropped only AFTER a confirmed grant revoke, and only when it
//     is still this exact owner — so a failed prior revoke stays visible to the next attempt while a
//     replacement owner can never be evicted by a stale callback.
// Clear a publication ONLY when this finalization attempt installed THAT EXACT map
// object. A tuple-only comparison was the reproduced race: a STALE attempt whose claim was abandoned could
// delete the WINNER's record (published for the same shared owner tuple by another attempt), taking the
// winner's grant and files with it. A stale attempt that never published must never clear the map, so the
// comparison is by object identity and nothing else. This is a local ownership fence, not an authority
// table: `_leadTokensBySession` remains the one authority.
function _clearOwnPublication(sessionId, publication) {
  if (!publication || typeof publication !== 'object' || typeof publication.token !== 'string') return false;
  if (_leadTokensBySession.get(String(sessionId)) !== publication) return false;
  _leadTokensBySession.delete(String(sessionId));
  return true;
}

function _publishNativeOwner(sessionId, ownership) {
  if (!ownership || typeof ownership.token !== 'string') return null;
  const publication = { ...ownership, staged: false };
  _leadTokensBySession.set(String(sessionId), publication);
  return publication;
}

function _dropNativeOwnerIfSame(sessionId, ownership) {
  const active = _leadTokensBySession.get(sessionId);
  if (active?.token === ownership.token && active.processGeneration === ownership.processGeneration) {
    _leadTokensBySession.delete(sessionId);
    return true;
  }
  return false;
}

function _nativeOwnerLeaves({ sessionId, ownership, supervisor, store }) {
  const transitionId = ownership.transitionId ?? null;
  const staged = ownership.staged === true;
  return {
    rowRevoke: async () => {
      if (staged) {
        if (!store || typeof store.clearStagedSessionLeadToken !== 'function') return false;
        const cleared = await store.clearStagedSessionLeadToken({ ctmSessionId: sessionId, token: ownership.token,
          generation: ownership.processGeneration, transitionId });
        return !(cleared === 0 || cleared === false || cleared?.cleared === 0);
      }
      if (!store || typeof store.deleteSessionLeadToken !== 'function') return false;
      const deleted = await store.deleteSessionLeadToken({ ctmSessionId: sessionId, token: ownership.token,
        processGeneration: ownership.processGeneration, transitionId });
      return !(deleted === 0 || deleted === false || deleted?.deleted === 0);
    },
    grantRevoke: async () => {
      if (!supervisor || typeof supervisor.revokeLeadToken !== 'function') return false;
      const result = await supervisor.revokeLeadToken(ownership.token);
      if (result === false || result?.ok === false) return false;
      _dropNativeOwnerIfSame(String(sessionId), ownership);
      return true;
    },
  };
}

// Classify the persisted native fields of one `session_lead_token` row. The three
// outcomes are deliberately distinct, because "the row predates the mTLS carrier" (legacy, keeps its
// legacy replay byte-for-byte) is NOT the same fact as "the row CLAIMS a carrier this build cannot
// honour" (malformed/unknown, which must fail CLOSED rather than silently degrade to a legacy bearer).
function _classifyNativeRowFields(row) {
  const carrier = String(row.native_transport ?? row.nativeTransport ?? '');
  const fingerprint = String(row.native_cert_fingerprint ?? row.nativeCertFingerprint ?? '');
  const settingsRef = String(row.native_settings_ref ?? row.nativeSettingsRef ?? '');
  const hasMetadata = !!(fingerprint || settingsRef);
  // A row left with NO native fields and a row migrated/projected to the EXPLICIT
  // `legacy-bearer` carrier with both native fields null are the SAME fact — legacy — and both replay
  // byte-for-byte with no settings adoption. An explicit legacy carrier carrying ANY native metadata, any
  // unknown carrier, or a malformed mTLS union is refused, never silently downgraded.
  if (!carrier && !hasMetadata) return { kind: 'legacy' };
  if (carrier === 'legacy-bearer' && !hasMetadata) return { kind: 'legacy' };
  if (carrier === 'mtls-v1' && /^[a-f0-9]{64}$/.test(fingerprint) && /^[a-f0-9]{32}$/.test(settingsRef)) {
    return { kind: 'mtls', carrier, fingerprint, settingsRef };
  }
  return { kind: 'invalid' };
}

// Claude env: every alias target and the subagent model pinned to the route model so an
// in-session `model: haiku` Agent call or a background side request stays on the route.
function _claudeEnv(base, token, model) {
  const env = {
    ANTHROPIC_BASE_URL: base,
    ANTHROPIC_AUTH_TOKEN: token,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    ANTHROPIC_DEFAULT_FABLE_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model,
    CLAUDE_CODE_ALWAYS_ENABLE_EFFORT: '1',
  };
  return env;
}

/**
 * `target.deferOwnerRowToSessionCreate === true` (a BRAND-NEW session, whose `ctm_sessions` row is
 * written by the create transaction AFTER the spawn) writes NO owner row here — both rows carry an FK to
 * that session — and returns the exact `{ tokenRow, routeRow }` pair as a non-enumerable
 * `routedOwnerRows` on the success result, for that transaction to write. A restore keeps writing here.
 *
 * @param {{ sessionId: string, agent: 'claude'|'codex', routeId: string, model: string,
 *           contextWindow?: number|null, deferOwnerRowToSessionCreate?: boolean }} target
 * @param {{ supervisor?: object, readiness?: object }} deps
 * @returns {Promise<{ ok:true, token, env, argsTransform, alias, model }
 *                 | { ok:false, reason, detail? }>}
 */
async function prepareLeadRoute(target = {}, deps = {}) {
  const { supervisor, readiness, store, profileLoader } = _resolveDeps(deps);
  if (!readiness) return { ok: false, reason: 'proxy_unconfigured' };

  const { sessionId, agent, routeId, model, plannedGeneration, transitionId } = target;
  if (!Number.isSafeInteger(plannedGeneration) || plannedGeneration < 1) return { ok: false, reason: 'lead_generation_unavailable' };

  // An OpenCode lead speaks the claude wire (anthropic face), so route servability
  // and the per-agent execution profile are asked of 'claude' -- never of 'opencode'. This is the
  // ONE mapping (lib/lead-wire-agent.js); Claude and Codex map to themselves unchanged.
  const wireAgent = leadWireAgent(agent);

  let r = target.resolvedRoute || null;
  if (!r) {
    try {
      r = await readiness.resolveRoute({ route: routeId, model, agent: wireAgent, signal: target.signal });
    } catch (err) {
      if (err instanceof DelegateError) {
        const map = {
          route_unknown: 'route_unknown',
          route_disabled: 'route_disabled',
          route_not_routable: 'route_not_routable',
          route_not_servable: 'route_not_servable',
        };
        return { ok: false, reason: map[err.code] || err.code || 'route_unavailable', detail: err.message };
      }
      return { ok: false, reason: 'route_unavailable', detail: String(err && err.message || err) };
    }
  }

  if (r.metadataUnavailable || !r.deployment) return { ok: false, reason: 'model_metadata_unavailable' };
  if ((target.deployment && target.deployment.factsRevision !== r.deployment.factsRevision)
      || (target.metadataRevision && target.metadataRevision !== r.routeMetadataRevision)) {
    return { ok: false, reason: 'model_metadata_revision_changed' };
  }
  let profile = target.preparedProfile || null;
  if (!profile) {
    try {
      profile = await profileLoader({
        deployment: r.deployment,
        routeId: r.deployment.routeId,
        providerId: r.deployment.providerId,
        wireModelId: r.deployment.wireModelId,
        harness: wireAgent === 'codex' ? 'codex-cli' : 'claude-code',
        cliVersion: target.cliVersion,
        binaryPath: target.binaryPath,
        adapterVersion: target.adapterVersion || ADAPTER_VERSION,
        artifactRoot: target.artifactRoot,
        signal: target.signal || new AbortController().signal,
      });
    } catch (err) {
      return { ok: false, reason: err && err.code === 'model_context_unknown' ? 'model_context_unknown' : 'model_profile_unavailable', detail: String(err && err.message || err).slice(0, 200) };
    }
  }
  if (profile.factsRevision !== r.deployment.factsRevision || model !== r.deployment.wireModelId) {
    return { ok: false, reason: 'model_metadata_revision_changed' };
  }
  if ((target.factsRevision && target.factsRevision !== profile.factsRevision)
      || (target.profileFingerprint && target.profileFingerprint !== profile.fingerprint)) {
    return { ok: false, reason: 'source_profile_changed' };
  }

  if (typeof supervisor.isRunning === 'function' && !supervisor.isRunning()) {
    const started = supervisor.start();
    if (started && started.ok === false) {
      return { ok: false, reason: 'proxy_unhealthy', detail: `could not start oauth-proxy: ${started && started.error}` };
    }
  }

  const startedAt = Date.now();
  const remainingBudget = () => READINESS_BUDGET_MS - (Date.now() - startedAt);
  try {
    await readiness.waitForProxyHealth(remainingBudget(), target.signal);
    await readiness.pushRoutesIfNeeded(r.alias, target.signal);
  } catch (err) {
    return { ok: false, reason: 'proxy_unhealthy', detail: String(err && err.message || err) };
  }
  try {
    await readiness.probeUpstream({ alias: r.alias, baseUrl: r.baseUrl, budgetMs: Math.max(0, remainingBudget()), signal: target.signal });
  } catch (err) {
    return { ok: false, reason: 'probe_failed', detail: String(err && err.message || err) };
  }

  // A fresh token every launch; revoke this session's previous one first.
  const prev = _leadTokensBySession.get(sessionId);
  if (!transitionId && prev && typeof supervisor.revokeLeadToken === 'function') {
    revokeLeadRouteForSession(sessionId, prev, { supervisor, store });
  }

  const harness = agent === 'codex' ? 'codex-cli' : 'claude-code';
  const reg = await supervisor.registerLeadToken({
    ctmSessionId: sessionId,
    purpose: 'routed-primary',
    delegateScope: true,
    aliases: [r.alias],
    bindings: [{ alias: r.alias, wireModelId: r.deployment.wireModelId, harness, metadataRevision: r.deployment.factsRevision }],
    processGeneration: plannedGeneration,
    providerThreadId: target.providerThreadId || null,
    harness,
    ...(transitionId !== undefined ? { transitionId } : {}),
  });
  if (!reg || !reg.ok) {
    return { ok: false, reason: 'token_failed', detail: (reg && reg.reason) || 'registerLeadToken failed' };
  }
  const token = reg.token;
  const ownership = {
    token, processGeneration: plannedGeneration, transitionId: transitionId || null, staged: !!transitionId,
    purpose: 'routed-primary', delegateScope: true, harness,
    profileFingerprint: profile.fingerprint, factsRevision: r.deployment.factsRevision,
    routeId, model, providerThreadId: target.providerThreadId || null,
  };
  if (!transitionId) _leadTokensBySession.set(sessionId, ownership);

  // Persist the token so a CTM restart that adopts this session can re-register it. A store
  // throw must never fail the launch -- the token is already live in the supervisor.
  //
  // The row's `agent` column is the CLI WIRE the token serves, and the store's own
  // contract admits exactly {'claude','codex'} (session-lead-route-store.js LEAD_AGENTS). An OpenCode
  // lead speaks the claude wire, so it persists `agent: wireAgent` ('claude') -- never 'opencode',
  // which the store refuses. Claude/Codex map to themselves, so their rows are byte-identical.
  //
  // The program-lane FK fix: a BRAND-NEW session has no `ctm_sessions` row until the create transaction
  // inserts one (AFTER the spawn), and BOTH durable rows (session_lead_token, session_lead_route) carry
  // an FK to it -- so a non-restore CREATE writes nothing here. Its caller set
  // `target.deferOwnerRowToSessionCreate` (the ONE shared condition in lead-route-owner-rows.js), the
  // exact rows travel back non-enumerably below, and the create TRANSACTION writes them.
  const bindings = [{ alias: r.alias, wireModelId: r.deployment.wireModelId, harness, metadataRevision: r.deployment.factsRevision }];
  const ownerRows = routedOwnerRows({ sessionId, agent: wireAgent, routeId, alias: r.alias, model,
    display: target.display || model, contextWindow: r.deployment.contextTokens || null, token, bindings,
    profileFingerprint: profile.fingerprint, factsRevision: r.deployment.factsRevision,
    processGeneration: plannedGeneration, providerThreadId: target.providerThreadId || null });
  const deferOwnerRowToSessionCreate = target.deferOwnerRowToSessionCreate === true;
  const persisted = await persistRoutedOwnerRows({
    sessionId, ownership, ownerRows, transitionId, store, deps, deferOwnerRowToSessionCreate,
    expectedRevision: target.expectedRevision, sourceGeneration: target.sourceGeneration,
    revoke: () => revokeLeadRouteForSession(sessionId, ownership, { supervisor, store }),
  });
  if (!persisted.ok) return { ok: false, reason: persisted.reason };
  // The DEFERRED owner rows ride the SAME private channel as the native carrier's `ownerRow`:
  // NON-ENUMERABLE, so a spread copy of this result, a JSON round-trip or a diagnostic dump can never
  // carry a live lead token. Absent on every path that wrote its own rows here (restore, transition).
  const withDeferredOwnerRows = (result) => {
    if (deferOwnerRowToSessionCreate) {
      Object.defineProperty(result, 'routedOwnerRows', { value: ownerRows, enumerable: false, writable: false, configurable: false });
    }
    return result;
  };

  const port = supervisor.DEFAULT_PORT;
  const base = `http://127.0.0.1:${port}/r/${r.alias}`;

  if (agent === 'codex') {
    const env = { CTM_LEAD_TOKEN: token };
    const argsTransform = (args) => insertBeforeCodexResume(args, [
      ...codexProxyProviderArgs({ providerId: 'ctm-lead', name: 'CTM lead route', proxyPort: port, alias: r.alias, envKey: 'CTM_LEAD_TOKEN' }),
      '-c', `model_catalog_json=${JSON.stringify(profile.catalogPath)}`,
      '-m', model,
    ]);
    return withDeferredOwnerRows({ ok: true, token, env, argsTransform, alias: r.alias, model, profile, ownership });
  }

  // The OpenCode last step. Codex gets a `-c model_providers.ctm-lead`
  // block and Claude gets ANTHROPIC_BASE_URL env; OpenCode gets a `ctm-lead` provider entry that the
  // spawn path merges into the SAME OPENCODE_CONFIG_CONTENT blob its subagent pick and Memda MCP
  // server ride (subagent-pick.opencodeLeadRouteProjection). The token rides env only; the model ref
  // is the FIXED `ctm-lead/lead` so a prompted 1.x tab's resumed conversation keeps its ref.
  if (agent === 'opencode') {
    const env = { CTM_LEAD_TOKEN: token };
    const configPatch = {
      provider: {
        [OPENCODE_LEAD_PROVIDER_ID]: opencodeLeadProvider({
          proxyPort: port,
          alias: r.alias,
          wireModelId: r.deployment.wireModelId,
          display: target.display || model,
          contextTokens: r.deployment.contextTokens || null,
          maxOutputTokens: r.deployment.maxOutputTokens || null,
        }),
      },
      model: OPENCODE_LEAD_MODEL_REF,
    };
    const argsTransform = (args) => {
      const stripped = stripModelFlags(args);
      // probe OpenCode 2.x's TUI rejects `--model`, so the ref is injected only on the
      // v1 line. An unknown line (peekOpencodeLine -> null) records nothing else and appends no flag.
      const peekLine = typeof deps.peekOpencodeLine === 'function' ? deps.peekOpencodeLine : require('../opencode-cli').peekOpencodeLine; // test seam
      let line = null; try { line = peekLine(); } catch { line = null; }
      return line === 'v1' ? [...stripped, '--model', OPENCODE_LEAD_MODEL_REF] : stripped;
    };
    return withDeferredOwnerRows({ ok: true, token, env, configPatch, argsTransform, alias: r.alias, model, profile, ownership });
  }

  // The auto-mode pair for a chat-translate route, `{}` on every other transport. Inline require: at ceiling.
  const env = { ..._claudeEnv(base, token, model), ...require('./auto-mode-launch-env').autoModeLaunchEnv({ route: r, model }), ...(profile.contextEnv || {}) };
  const argsTransform = (args) => [...stripModelFlags(args), '--model', model];
  return withDeferredOwnerRows({ ok: true, token, env, argsTransform, alias: r.alias, model, profile, ownership });
}

/**
 * A NATIVE Claude lead with a ROUTED subagent pick. Its own model must stay
 * byte-identical (no ANTHROPIC_DEFAULT_*_MODEL, no --model change), so this is NOT _claudeEnv: it
 * only points the process at the proxy (`ANTHROPIC_BASE_URL` + `ANTHROPIC_AUTH_TOKEN`) so that the
 * subagent's WORKER_MODEL_ALIAS request can be swapped per the pick table. The token rides the
 * built-in `anthropic-oauth` alias, whose upstream is the keychain login -- the lead's own requests
 * pass through unchanged.
 *
 * `target.deferOwnerRowToSessionCreate === true` (a BRAND-NEW session, whose `ctm_sessions` row is
 * written by the create transaction AFTER the spawn) skips the owner-row write here and returns the
 * exact payload as a non-enumerable `ownerRow` on the success result, so the caller can persist it
 * inside that same transaction instead of racing the FK.
 *
 * `target.pickRouteAlias` (the routed subagent pick's alias, when this lead has one) makes the caller push
 * that alias's route table into the proxy BEFORE anything is prepared, registered or persisted: a freshly
 * spawned proxy child starts with an EMPTY route table, so without this the Agent child of a
 * brand-new native session is refused with `deployment_revision_mismatch`. An absent/empty alias leaves
 * the launch byte-for-byte as it was.
 *
 * @param {{ sessionId: string, deferOwnerRowToSessionCreate?: boolean, pickRouteAlias?: string }} target
 * @param {{ supervisor?: object, readiness?: object, store?: object }} deps
 * @returns {Promise<{ ok:true, token, env:{ANTHROPIC_BASE_URL:string, ANTHROPIC_AUTH_TOKEN:string} }
 *                 | { ok:false, reason:'proxy_unconfigured'|'proxy_unhealthy'|'token_failed', detail? }>}
 */
async function prepareLeadWorkerProxy(target = {}, deps = {}) {
  const { supervisor, readiness, store, settingsClient, getNativeBaseUrl } = _resolveDeps(deps); const clock = require('./lead-chain-clock').orNoop(target.clock); // The create's lead-chain clock (no-op when it carried none)
  if (!readiness) return { ok: false, reason: 'proxy_unconfigured' };

  const sessionId = target.sessionId;
  const processGeneration = Number(target.plannedGeneration ?? target.processGeneration);
  const providerThreadId = String(target.providerThreadId || '');
  const signal = target.signal || null;
  const isCurrent = _nativeOwnerFence(target, deps);
  if (!Number.isSafeInteger(processGeneration) || processGeneration < 1) {
    return { ok: false, reason: 'lead_generation_unavailable' };
  }
  if (!sessionId || !providerThreadId || providerThreadId.length > 256 || /[\u0000-\u001f\u007f]/.test(providerThreadId)) {
    return { ok: false, reason: 'native_thread_unavailable' };
  }
  if (signal?.aborted) return { ok: false, reason: 'launch_aborted' };

  // An UNCONFIGURED native preparation is a TYPED refusal with ZERO I/O — no private
  // reservation, no inspector child, no CLI, no token mint, no listener. (The legacy routed-primary
  // path never reaches here; this function IS the native carrier.)
  if (!settingsClient || typeof settingsClient.prepare !== 'function' || typeof getNativeBaseUrl !== 'function') {
    return { ok: false, reason: 'native_settings_unavailable' };
  }
  let endpoint = null;
  try { endpoint = getNativeBaseUrl(); } catch { endpoint = null; }
  if (typeof endpoint !== 'string' || !endpoint) return { ok: false, reason: 'native_settings_unavailable' };
  if (!isCurrent()) return { ok: false, reason: 'lead_generation_superseded' };

  if (typeof supervisor.isRunning === 'function' && !supervisor.isRunning()) {
    const started = supervisor.start();
    if (started && started.ok === false) {
      return { ok: false, reason: 'proxy_unhealthy', detail: `could not start oauth-proxy: ${started && started.error}` };
    }
  }
  try {
    await clock.span('proxyHealthMs', readiness.waitForProxyHealth(READINESS_BUDGET_MS, signal));
  } catch (err) {
    return { ok: false, reason: 'proxy_unhealthy', detail: String((err && err.message) || err) };
  }
  if (signal?.aborted) return { ok: false, reason: 'launch_aborted' };
  if (!isCurrent()) return { ok: false, reason: 'lead_generation_superseded' };

  // Applied to the NATIVE carrier (the fix for the live `deployment_revision_mismatch` refusal):
  // the route table lives only in the PROXY child, and `oauth-proxy-supervisor` pushes it on spawn
  // exclusively inside `_replayLeadTokens`, which returns early while no lead tokens exist yet. A
  // BRAND-NEW native session with a routed subagent pick is exactly that first user, so its Agent
  // child request reached the proxy with an EMPTY table and `validateLeadWorkerTarget` refused it
  // (`deployment_revision_mismatch`, "not authorized for this lead token"). `pickRouteAlias` names
  // the routed pick's alias (`resolveSubagentPick` -> `alias`), so push its routes HERE -- after
  // health is proven, before any settings preparation, token registration or persistence -- exactly
  // as the routed-primary lead does after its own health wait.
  const pickRouteAlias = typeof target.pickRouteAlias === 'string' ? target.pickRouteAlias : '';
  if (pickRouteAlias) {
    try {
      await clock.span('routePushMs', readiness.pushRoutesIfNeeded(pickRouteAlias, signal));
    } catch (err) {
      return { ok: false, reason: 'proxy_unhealthy', detail: String((err && err.message) || err).slice(0, 200) };
    }
    if (signal?.aborted) return { ok: false, reason: 'launch_aborted' };
    if (!isCurrent()) return { ok: false, reason: 'lead_generation_superseded' };
  }

  // A fresh token every launch; revoke this session's previous one first.
  const prev = _leadTokensBySession.get(sessionId);
  if (prev) {
    const revoked = await clock.span('revokeMs', revokeLeadRouteForSessionAsync(sessionId, prev, { supervisor, store }));
    // B: the revoke RESULT is the guard, not the map. `revokeLeadRouteForSessionAsync`
    // deletes this session's in-memory entry early (before its awaited row delete/proxy revoke), so
    // re-checking map presence here made a false result invisible whenever the delete had already
    // happened — a failed prior revoke then silently proceeded to register a replacement owner.
    // A captured prior owner whose revoke reports false blocks this launch unconditionally.
    if (!revoked) return { ok: false, reason: 'prior_owner_revoke_failed' };
  }
  if (signal?.aborted) return { ok: false, reason: 'launch_aborted' };
  if (!isCurrent()) return { ok: false, reason: 'lead_generation_superseded' };

  // Prepare the PRIVATE settings carrier against the launch's ORIGINAL prepared argv/cwd/env.
  // The pure `applyToArgs` re-location happens later, at the actual spawn seam, so a late model/effort
  // or subagent rewrite is never discarded here.
  let prepared;
  try {
    prepared = await clock.span('settingsMs', settingsClient.prepare({
      launchArgs: Array.isArray(target.launchArgs) ? target.launchArgs.slice()
        : (Array.isArray(target.args) ? target.args.slice() : []),
      cwd: typeof target.cwd === 'string' ? target.cwd : '',
      env: target.env && typeof target.env === 'object' ? { ...target.env } : {},
      endpoint,
      owner: { ctmSessionId: sessionId, processGeneration, providerThreadId },
      signal,
      isCurrent,
    }));
  } catch (error) {
    /* REPORT: a throwing client is a failed preparation, never a blocked launch and never a leaked one. */
    return { ok: false, reason: 'native_settings_prepare_failed', detail: String((error && error.message) || error).slice(0, 200) };
  }
  if (!prepared || prepared.ok !== true || !prepared.lease) {
    return { ok: false, reason: _nativePrepareReason(prepared), detail: String((prepared && prepared.code) || '').slice(0, 64) };
  }
  const lease = prepared.lease;
  // Re-checked IMMEDIATELY after the preparation await and BEFORE the token is
  // registered — a client that resolves a lease after the attempt went stale (its own fence may be a
  // coarser one, or the mismatch may land between its last check and this continuation) must not mint an
  // owner. The unconsumed lease is released: no process exists yet.
  if (signal?.aborted) {
    await _releaseUnconsumedNativeLease(lease);
    return { ok: false, reason: 'launch_aborted' };
  }
  if (!isCurrent()) {
    await _releaseUnconsumedNativeLease(lease);
    return { ok: false, reason: 'lead_generation_superseded' };
  }

  let reg;
  try {
    reg = await clock.span('tokenRegisterMs', supervisor.registerLeadToken({
      ctmSessionId: sessionId,
      purpose: 'native-claude-passthrough',
      delegateScope: true,
      aliases: [SUBAGENT_PICK_ALIAS],
      bindings: [],
      processGeneration,
      harness: 'claude-code',
      providerThreadId,
      // The exact native union is registered BEFORE it is persisted or published, and the
      // listener binds strictly before it acknowledges — the proxy owner of that half reports failure
      // here rather than a token nobody can reach.
      nativeTransport: 'mtls-v1',
      nativeCertFingerprint: lease.fingerprint,
      nativeSettingsRef: lease.settingsRef,
    }));
  } catch (error) {
    // A registration that THROWS (e.g. a rejected union) is a failed preparation: the unconsumed lease
    // is released, nothing is persisted and nothing is published.
    await _releaseUnconsumedNativeLease(lease);
    return { ok: false, reason: 'token_failed', detail: String((error && error.message) || error).slice(0, 200) };
  }
  if (!reg || !reg.ok) {
    await _releaseUnconsumedNativeLease(lease);
    return { ok: false, reason: 'token_failed', detail: (reg && reg.reason) || 'registerLeadToken failed' };
  }
  const token = reg.token;
  const ownership = {
    token, ctmSessionId: sessionId, processGeneration, providerThreadId, transitionId: null, staged: false,
    purpose: 'native-claude-passthrough', delegateScope: true, harness: 'claude-code',
    authRouteId: SUBAGENT_PICK_ROUTE_ID, alias: SUBAGENT_PICK_ALIAS,
    routeId: null, model: null, profileFingerprint: null, factsRevision: null,
    nativeTransport: 'mtls-v1', nativeCertFingerprint: lease.fingerprint, nativeSettingsRef: lease.settingsRef,
  };
  if (signal?.aborted || !isCurrent()) {
    return await _abandonNativePreparation({
      sessionId, ownership, lease, supervisor, store, isCurrent, signal, rowWritten: false,
    });
  }

  // The EXACT SAME union, persisted before token injection so restart adoption is authorized by it.
  // A BRAND-NEW session has no `ctm_sessions` row yet -- it is written by the create transaction AFTER
  // the PTY spawn -- so `session_lead_token`'s FK cannot be satisfied here and the write would throw.
  // A caller that says `deferOwnerRowToSessionCreate === true` therefore takes this same payload back
  // as a private, non-enumerable `ownerRow` and persists it inside that create transaction instead.
  // Restore/resume/relaunch (the parent row already exists) keep persisting here, byte-for-byte as before.
  const ownerRow = {
    ctmSessionId: sessionId, agent: 'claude', routeId: SUBAGENT_PICK_ROUTE_ID,
    alias: SUBAGENT_PICK_ALIAS, model: WORKER_MODEL_ALIAS, token,
    bindings: [], processGeneration, transitionId: null, providerThreadId,
    profileFingerprint: null, factsRevision: null,
    nativeTransport: 'mtls-v1', nativeCertFingerprint: lease.fingerprint, nativeSettingsRef: lease.settingsRef,
  };
  const deferOwnerRowToSessionCreate = target.deferOwnerRowToSessionCreate === true;
  let rowWritten = false;
  if (!deferOwnerRowToSessionCreate) {
    try {
      const persisted = await clock.span('tokenPersistMs', store.setSessionLeadToken(ownerRow));
      if (persisted === false || persisted?.ok === false) throw new Error('owner_write_refused');
      rowWritten = true;
    } catch (err) {
      process.stderr.write(`[subagent-pick] token persist failed session=${sessionId}: ${String((err && err.message) || err).slice(0, 200)}\n`);
      const abandoned = await _abandonNativePreparation({
        sessionId, ownership, lease, supervisor, store, isCurrent, signal, rowWritten,
      });
      return { ok: false, reason: 'token_persist_failed', detail: abandoned.detail };
    }
  }
  if (signal?.aborted || !isCurrent()) {
    // `rowWritten` is false on the deferred path -- no row was written, so the abandon skips the row
    // phase exactly as the pre-persist path does rather than reporting a revoke it never earned.
    return await _abandonNativePreparation({
      sessionId, ownership, lease, supervisor, store, isCurrent, signal, rowWritten,
    });
  }

  // The private lifetime association (cleanup only — never authority). The capture is NON-ENUMERABLE
  // so an ownership spread copy, a session DTO or a recipe can never carry a handle. The record's row
  // and grant phases are bound to the EXACT deps of THIS preparation.
  const leaves = _nativeOwnerLeaves({ sessionId, ownership, supervisor, store });
  const lifetime = nativeLeadLifetime.rememberPreparedLeadRouteLifetime({
    sessionId, ownership, lease, rowRevoke: leaves.rowRevoke, grantRevoke: leaves.grantRevoke,
  });
  // A failed private association is a FAILED preparation. The exact grant is revoked, the
  // unconsumed lease is released, and NOTHING is published — no applied pick, no success result.
  if (!lifetime.ok) {
    const abandoned = await _abandonNativePreparation({
      sessionId, ownership, lease, supervisor, store, isCurrent, signal, rowWritten,
    });
    return { ok: false, reason: 'native_lifetime_unavailable', detail: String(lifetime.reason || abandoned.detail || '').slice(0, 64) };
  }
  _leadTokensBySession.set(sessionId, ownership);
  const result = {
    ok: true, token, ownership,
    // NO base URL, NO bearer token, NO TLS value is injected into the spawn env. The four
    // transport values live in the private generated `--settings` payload and are applied by the CLI
    // itself, so the caller's own auth choice stays untouched.
    env: {},
    routeId: null, model: null, profile: null, factsRevision: null,
    nativeTransport: 'mtls-v1', nativeCertFingerprint: lease.fingerprint, nativeSettingsRef: lease.settingsRef,
  };
  Object.defineProperty(result, 'lifetimeCapture', { value: lifetime.capture, enumerable: false, writable: false, configurable: false });
  // The deferred owner-row payload travels the SAME way as the capture: NON-ENUMERABLE, so a spread
  // copy of this result, a JSON round-trip or a diagnostic dump can never carry a live lead token.
  if (deferOwnerRowToSessionCreate) {
    Object.defineProperty(result, 'ownerRow', { value: ownerRow, enumerable: false, writable: false, configurable: false });
  }
  return result;
}

// A lease that was never consumed (no PTY existed) releases its own guarded cleanup; a failure to do
// so is REPORTED and retained by the client, never silently swallowed as success.
async function _releaseUnconsumedNativeLease(lease) {
  try { await lease.release(); }
  catch (error) { void error; /* REPORT: the client keeps the cleanup obligation; nothing is deleted unproven */ }
}

// The single failure path for every boundary after the token exists: revoke the EXACT union we minted
// (bounded typed reason preserved) and release the UNCONSUMED lease.
//
// `rowWritten` says whether a durable row was actually written. Before that point a row delete
// returning "0 removed" is NOT a failed committed-owner revoke — there is simply no row obligation — so
// the pre-persist path skips the row phase instead of reporting a revoke failure it cannot have earned.
// A late completion is covered because the checks happen after every await.
async function _abandonNativePreparation({ sessionId, ownership, lease, supervisor, store, isCurrent, signal, rowWritten = false }) {
  const leaves = _nativeOwnerLeaves({ sessionId, ownership, supervisor, store });
  let rowRevoked = true;
  if (rowWritten) {
    try { rowRevoked = (await leaves.rowRevoke()) === true; }
    catch (error) { rowRevoked = false; void error; /* REPORT: surfaces through the typed reason below */ }
  }
  let grantRevoked = false;
  try { grantRevoked = (await leaves.grantRevoke()) === true; }
  catch (error) { grantRevoked = false; void error; /* REPORT: surfaces through the typed reason below */ }
  // There is NO live process on this path (the spawn never happened), so the private files are never
  // anybody's to keep: they are released even when a grant revoke could not be confirmed, and the parent
  // keeps its existing lost-ACK / proxy-revoke obligation for the token itself.
  await _releaseUnconsumedNativeLease(lease);
  const aborted = signal?.aborted === true;
  const stale = !aborted && !isCurrent();
  return {
    ok: false,
    reason: aborted ? 'launch_aborted' : stale ? 'lead_generation_superseded' : 'native_settings_cleanup_deferred',
    detail: (rowRevoked && grantRevoked) ? '' : (grantRevoked ? 'row_revoke_failed' : 'grant_revoke_unconfirmed'),
  };
}

// Revoke the live lead token for a session on its PTY exit. Fire-and-forget.
function revokeLeadRouteForSession(sessionId, capturedOwnershipOrDeps, maybeDeps = {}) {
  if (arguments.length >= 2 && capturedOwnershipOrDeps === null) return;
  const captured = capturedOwnershipOrDeps && typeof capturedOwnershipOrDeps === 'object' && typeof capturedOwnershipOrDeps.token === 'string'
    ? capturedOwnershipOrDeps : null;
  const deps = captured ? maybeDeps : (capturedOwnershipOrDeps || maybeDeps);
  const owner = captured || _leadTokensBySession.get(sessionId);
  if (!owner || !owner.token) return;
  // A NATIVE owner with an exact private capture goes through the SAME owner-only
  // lifetime operation as the async revoker, so both callers share one latched phase machine and neither
  // can double-delete a durable row. The fire-and-forget caller OBSERVES the outcome and reports a
  // bounded failure — it never silently claims success.
  if (owner.nativeTransport === 'mtls-v1') {
    const capturedNative = nativeLeadLifetime.captureLeadRouteLifetime(sessionId, owner, { purpose: 'exit' });
    if (capturedNative.ok) {
      void nativeLeadLifetime.revokeLeadRouteLifetimeOwner(capturedNative.capture).then(
        (outcome) => {
          if (outcome && outcome.ok !== true) {
            process.stderr.write(`[lead-route] native owner revoke failed session=${String(sessionId).slice(0, 32)} code=${String((outcome && outcome.code) || 'owner_revoke_failed').slice(0, 64)}
`);
          }
        },
        (error) => process.stderr.write(`[lead-route] native owner revoke threw session=${String(sessionId).slice(0, 32)}: ${String((error && error.message) || error).slice(0, 160)}\n`),
      );
      return;
    }
  }
  const active = _leadTokensBySession.get(sessionId);
  if (active?.token === owner.token && active.processGeneration === owner.processGeneration) _leadTokensBySession.delete(sessionId);
  const { supervisor, store } = _resolveDeps(deps);
  if (owner.staged && store && typeof store.clearStagedSessionLeadToken === 'function') {
    try { Promise.resolve(store.clearStagedSessionLeadToken({ ctmSessionId: sessionId, token: owner.token, generation: owner.processGeneration, transitionId: owner.transitionId })).catch((err) => process.stderr.write(`[lead-route] staged token row delete failed session=${sessionId}: ${String(err && err.message || err).slice(0, 200)}\n`)); }
    catch (err) { process.stderr.write(`[lead-route] staged token row delete failed session=${sessionId}: ${String(err && err.message || err).slice(0, 200)}\n`); }
  } else if (!owner.staged && store && typeof store.deleteSessionLeadToken === 'function') {
    try {
      Promise.resolve(store.deleteSessionLeadToken({ ctmSessionId: sessionId, token: owner.token, processGeneration: owner.processGeneration, transitionId: owner.transitionId })).catch((err) => process.stderr.write(`[lead-route] token row delete failed session=${sessionId}: ${String(err && err.message || err).slice(0, 200)}\n`));
    } catch (err) {
      /* REPORT: the in-memory token is already gone and the revoke below still lands; a stale row is overwritten by the next launch. */
      process.stderr.write(`[lead-route] token row delete failed session=${sessionId}: ${String(err && err.message || err).slice(0, 200)}\n`);
    }
  }
  if (supervisor && typeof supervisor.revokeLeadToken === 'function') {
    supervisor.revokeLeadToken(owner.token).catch((error) => {
      process.stderr.write(`[lead-route] proxy token revoke failed session=${String(sessionId).slice(0, 32)} code=${String(error?.code || 'revoke_failed').slice(0, 64)}\n`);
    });
  }
}

async function revokeLeadRouteForSessionAsync(sessionId, ownership, deps = {}) {
  if (!ownership || typeof ownership.token !== 'string' || !ownership.token
      || !Number.isSafeInteger(ownership.processGeneration)) return false;
  const { supervisor, store } = _resolveDeps(deps);
  let persistedOwnerRemoved = true;
  // A NATIVE owner stays in the authoritative map until its revoke is CONFIRMED. The
  // hazard was deleting the entry before the awaits: a second prepare then saw "no prior owner" and
  // registered a replacement over an owner that was still live (and the failed-revoke guard could never
  // fire twice). Routed/legacy owners keep the previous early-delete behavior byte-for-byte.
  const isNative = ownership.nativeTransport === 'mtls-v1';
  if (isNative) {
    // A native owner with an EXACT private capture is revoked through the ONE
    // owner-only lifetime operation, so the row/grant phases are latched in the record (a repeated call
    // never re-deletes the row) and a failed row phase leaves the authoritative map entry in place — which
    // is exactly what makes the next prepare refuse (`prior_owner_revoke_failed`) instead of registering a
    // replacement over a live owner. Files are never touched here.
    const captured = nativeLeadLifetime.captureLeadRouteLifetime(sessionId, ownership, { purpose: 'exit' });
    if (captured.ok) {
      const owner = await nativeLeadLifetime.revokeLeadRouteLifetimeOwner(captured.capture);
      return owner.ok === true;
    }
    // No private capture (an UNCONSUMED attempt that never reached the record stage): fall through to the
    // raw native flow below, whose caller tracks whether a row was actually written.
  } else {
    const active = _leadTokensBySession.get(sessionId);
    if (active?.token === ownership.token && active.processGeneration === ownership.processGeneration) _leadTokensBySession.delete(sessionId);
  }
  try {
    if (ownership.staged && store && typeof store.clearStagedSessionLeadToken === 'function') {
      const cleared = await store.clearStagedSessionLeadToken({ ctmSessionId: sessionId, token: ownership.token,
        generation: ownership.processGeneration, transitionId: ownership.transitionId });
      if (cleared === 0) persistedOwnerRemoved = false;
    } else if (!ownership.staged && store && typeof store.deleteSessionLeadToken === 'function') {
      const deleted = await store.deleteSessionLeadToken({ ctmSessionId: sessionId, token: ownership.token,
        processGeneration: ownership.processGeneration, transitionId: ownership.transitionId });
      if (deleted === 0 || deleted?.deleted === 0) persistedOwnerRemoved = false;
    }
  } catch (error) {
    persistedOwnerRemoved = false;
    process.stderr.write(`[lead-route] token row delete failed session=${String(sessionId).slice(0, 32)}: ${String(error?.message || error).slice(0, 160)}\n`);
  }
  if (typeof supervisor?.revokeLeadToken === 'function') {
    try { await supervisor.revokeLeadToken(ownership.token); }
    catch (error) {
      process.stderr.write(`[lead-route] proxy token revoke failed session=${String(sessionId).slice(0, 32)} code=${String(error?.code || 'revoke_failed').slice(0, 64)}\n`);
      return false;
    }
  }
  // The authoritative entry is dropped only when BOTH the durable row and the proxy grant were
  // confirmed — a successful grant with an unconfirmed row keeps the failed prior owner visible.
  if (isNative && persistedOwnerRemoved) _dropNativeOwnerIfSame(String(sessionId), ownership);
  return persistedOwnerRemoved;
}

function activateLeadRouteOwnership(sessionId, ownership, deps = {}) {
  if (!ownership || typeof ownership.token !== 'string' || !Number.isSafeInteger(ownership.processGeneration)) return false;
  _leadTokensBySession.set(String(sessionId), { ...ownership, staged: false });
  return true;
}

// A CTM restart that ADOPTS a surviving PTY host has an empty in-memory registry, so the
// adopted lead's next prompt would never be answered. Read this session's persisted token, put it
// back in the supervisor's registry (starting the proxy if it died with CTM), restore the
// session-to-token map, and hand the route projection back to the caller. Never rejects: adoption
// must not fail a boot. Returns null when there is no row (no side effects) or the adopt failed.
async function adoptLeadRouteForSession(sessionId, deps = {}, actual = {}) {
  let supervisor;
  let store;
  let row;
  let settingsClient;
  let getNativeBaseUrl;
  try {
    ({ supervisor, store, settingsClient, getNativeBaseUrl } = _resolveDeps(deps));
    if (!store || typeof store.getSessionLeadToken !== 'function') return null;
    row = store.getSessionLeadToken(sessionId);
  } catch (err) {
    /* REPORT: a read failure means no adoption for this session; the next launch still replaces the row. */
    process.stderr.write(`[lead-route] token row read failed session=${sessionId}: ${String(err && err.message || err).slice(0, 200)}\n`);
    return null;
  }
  if (!row) return null;
  if (!_actualOwnerIsCurrent(actual)) {
    process.stderr.write(`[lead-route] adopt refused session=${sessionId}: host_owner_not_current\n`);
    return null;
  }
  const persistedRouteId = row.route_id ?? row.routeId ?? null;
  if (persistedRouteId === SUBAGENT_PICK_ROUTE_ID) {
    const generation = Number(row.process_generation ?? row.processGeneration);
    const providerThreadId = String(row.provider_thread_id || row.providerThreadId || '');
    const bindings = Array.isArray(row.bindings) ? row.bindings : safeJson(row.bindings_json, []);
    const nativeOwnerMatches = String(row.ctm_session_id || row.ctmSessionId || '') === String(sessionId)
      && row.agent === 'claude'
      && row.alias === SUBAGENT_PICK_ALIAS && row.model === WORKER_MODEL_ALIAS
      && Array.isArray(bindings) && bindings.length === 0
      && Number.isSafeInteger(generation) && generation > 0
      && providerThreadId.length > 0 && providerThreadId.length <= 256
      && !/[\u0000-\u001f\u007f]/.test(providerThreadId)
      && (row.profile_fingerprint ?? row.profileFingerprint ?? null) === null
      && (row.facts_revision ?? row.factsRevision ?? null) === null
      && (row.transition_id ?? row.transitionId ?? null) === null
      && String(actual.sessionId || actual.ctmSessionId || '') === String(sessionId)
      && actual.harness === 'claude-code'
      && Number(actual.processGeneration) === generation
      && String(actual.providerThreadId || '') === providerThreadId
      && (actual.routeId ?? null) === null && (actual.model ?? null) === null
      && (actual.profileFingerprint ?? null) === null && (actual.factsRevision ?? null) === null
      && (actual.transitionId ?? null) === null;
    if (!nativeOwnerMatches) {
      process.stderr.write(`[lead-route] native auth adopt refused session=${sessionId}: native_owner_mismatch\n`);
      return null;
    }
    const nativeRow = _classifyNativeRowFields(row);
    if (nativeRow.kind === 'invalid') {
      // The row CLAIMS a carrier this build cannot honour. It must fail closed — never be
      // re-registered as a legacy bearer, which would silently downgrade a native transport.
      process.stderr.write(`[lead-route] native auth adopt refused session=${sessionId}: native_row_invalid\n`);
      return null;
    }
    const nativeFields = nativeRow.kind === 'mtls' ? nativeRow : null;
    const ownership = {
      token: row.token, ctmSessionId: sessionId, processGeneration: generation, providerThreadId,
      transitionId: null, staged: false, purpose: 'native-claude-passthrough', delegateScope: true,
      harness: 'claude-code', authRouteId: SUBAGENT_PICK_ROUTE_ID, alias: SUBAGENT_PICK_ALIAS,
      routeId: null, model: null, profileFingerprint: null, factsRevision: null,
      ...(nativeFields
        ? { nativeTransport: nativeFields.carrier, nativeCertFingerprint: nativeFields.fingerprint, nativeSettingsRef: nativeFields.settingsRef }
        : {}),
    };
    // A persisted mTLS row is adopted through the SAME private transport it was launched with
    // the durable union is validated, the worker re-verifies the surviving attempt READ-ONLY, and the
    // verified endpoint must be exactly the configured fixed HTTP+1 endpoint. A changed port is a typed
    // relaunch requirement: no durable file is rewritten, nothing is upgraded implicitly, and the legacy
    // row (no union) keeps its legacy replay byte-for-byte.
    if (nativeFields) {
      if (!settingsClient || typeof settingsClient.adopt !== 'function' || typeof getNativeBaseUrl !== 'function') {
        process.stderr.write(`[lead-route] native auth adopt refused session=${sessionId}: native_settings_unavailable\n`);
        return null;
      }
      let configuredEndpoint = null;
      try { configuredEndpoint = getNativeBaseUrl(); } catch { configuredEndpoint = null; }
      if (typeof configuredEndpoint !== 'string' || !configuredEndpoint) {
        process.stderr.write(`[lead-route] native auth adopt refused session=${sessionId}: native_settings_unavailable\n`);
        return null;
      }
      const leaves = _nativeOwnerLeaves({ sessionId, ownership, supervisor, store });
      const claim = await nativeLeadLifetime.claimLeadRouteAdoption({
        sessionId, ownership,
        // ONE read-only verification + proxy replay per full tuple: the ACTUAL adopted lease
        // is what the claim set binds, never a lease captured before this operation resolved.
        // The SHARED read-only verification carries NO caller-specific abort signal and
        // no caller-specific current-owner fence — the first caller's intent must not condemn another
        // attempt. The operation stays fenced by the client's own close()/canonical resource ownership, and
        // each claim checks ITS OWN fence and abort state after the shared await (below, before the final
        // attach). Passing the first caller's context here was exactly the "first-call poison".
        verify: async () => {
          let lease;
          try {
            const adoptedSettings = await settingsClient.adopt({
              owner: { ctmSessionId: String(sessionId), processGeneration: generation, providerThreadId },
              fingerprint: nativeFields.fingerprint,
              settingsRef: nativeFields.settingsRef,
            });
            if (!adoptedSettings || adoptedSettings.ok !== true || !adoptedSettings.lease) {
              // The client's OWN exported code is the reason; anything else is `unknown`.
              notifyAdoptFailure(actual, _emitNativeSettingsFailure(sessionId, adoptedSettings && adoptedSettings.code));
              return { ok: false, reason: NATIVE_ADOPTION_GENERIC_REASON };
            }
            lease = adoptedSettings.lease;
          } catch (error) {
            // A throwing verification reports its bounded CODE — never `error.message`
            // which is exactly how a settings path or a caller string used to reach the log.
            notifyAdoptFailure(actual, _emitNativeSettingsFailure(sessionId, error && error.code));
            return { ok: false, reason: NATIVE_ADOPTION_GENERIC_REASON };
          }
          let adoptedNative;
          try {
            adoptedNative = await supervisor.adoptLeadToken({
              token: row.token, ctmSessionId: sessionId,
              purpose: 'native-claude-passthrough', delegateScope: true,
              aliases: [SUBAGENT_PICK_ALIAS], bindings: [], processGeneration: generation,
              harness: 'claude-code', providerThreadId,
              nativeTransport: nativeFields.carrier,
              nativeCertFingerprint: nativeFields.fingerprint,
              nativeSettingsRef: nativeFields.settingsRef,
            });
          } catch (error) {
            // DEFENSIVE: production `adoptLeadToken` RETURNS a bounded refusal for an admin failure
            // so a thrown replay is an unexpected transport/registration throw, not the live handoff path
            // (that one is the `!ok` refusal below). A thrown error's `code` is a bounded control code, so
            // it may name the reason or the cause; its `cause`/`message` are only ever cause CANDIDATES, and
            // the EXACT allowlist match means no free-form text can reach the line.
            notifyAdoptFailure(actual, _emitNativeProxyFailure(sessionId, {
              reason: [error && error.code],
              cause: [error && error.code, error && error.cause, error && error.message],
            }));
            // The mTLS settings client already granted this attempt a committed
            // adopted lease. A refused/THROWN proxy replay must carry that partial resource through the
            // SHARED verification failure result so the lifetime's last-claim path can release its client
            // tracking exactly once — dropping it here was the reproduced leak.
            return { ok: false, reason: NATIVE_ADOPTION_GENERIC_REASON, lease, partialLease: lease };
          }
          if (!adoptedNative?.ok) {
            // The supervisor's own refusal reason (`admin_rejected`, `revoked`, …) is kept VERBATIM
            // when it is in vocabulary, and its `error` field is read for the CAUSE ONLY: the real
            // supervisor reports `{ok:false, reason:'admin_rejected', error:'native_lead_listener_closed'}`,
            // which is exactly the handoff condition an operator needs. Exact match or `unknown`; the raw
            // `error` text is never printed and never promoted to a reason.
            notifyAdoptFailure(actual, _emitNativeProxyFailure(sessionId, {
              reason: [adoptedNative && adoptedNative.reason, adoptedNative && adoptedNative.code],
              cause: [adoptedNative && adoptedNative.error],
            }));
            return { ok: false, reason: NATIVE_ADOPTION_GENERIC_REASON, lease, partialLease: lease };
          }
          // The ACTUAL adopted lease is handed to the claim set (the record binds it), never kept here.
          return { ok: true, lease };
        },
        rowRevoke: leaves.rowRevoke,
        grantRevoke: leaves.grantRevoke,
        // The configured fixed HTTP+1 endpoint is validated PER CLAIM against the VERIFIED
        // metadata inside the module (exact string equality), so a coalesced verification can never hand a
        // second attempt a lease for a different endpoint.
        expectedEndpoint: configuredEndpoint,
      });
      if (!claim.ok) {
        // The finite stage/reason/cause line was already emitted by the verification
        // that failed, so this generic refusal line is reserved for claim-state refusals that never reached
        // it. One diagnostic per failure — never the same failure twice under two different names.
        if (claim.reason !== NATIVE_ADOPTION_GENERIC_REASON) {
          process.stderr.write(`[lead-route] native auth adopt refused session=${sessionId}: ${String(claim.reason || 'lifetime_claim_failed').slice(0, 64)}\n`);
        }
        return null;
      }
      // THIS attempt's own current/abort state is what decides whether its claim survives — checked
      // after the shared verification and before any publication.
      if (deps?.signal?.aborted === true || !_actualOwnerIsCurrent(actual)) {
        // A stale/aborted attempt drops ONLY its own claim — the original durable row, the files of
        // the surviving host and any other pending/attached claim are preserved.
        await nativeLeadLifetime.abandonLeadRouteAdoption(claim.capture);
        return null;
      }
      // The authoritative owner is NOT published here. Publication happens inside
      // `finalizeHostedAdoption`'s validated current-owner boundary, together with the claim attach and the
      // independent observer — so a stale or failed adoption can never leave a live owner behind.
      const adoptedResult = { route_id: null, model: null, ownership, nativeAuthOnly: true };
      Object.defineProperty(adoptedResult, 'lifetimeClaim', { value: claim.capture, enumerable: false, writable: false, configurable: false });
      return adoptedResult;
    }
    let adoptedNative;
    try {
      adoptedNative = await supervisor.adoptLeadToken({
        token: row.token, ctmSessionId: sessionId,
        purpose: 'native-claude-passthrough', delegateScope: true,
        aliases: [SUBAGENT_PICK_ALIAS], bindings: [], processGeneration: generation,
        harness: 'claude-code', providerThreadId,
      });
    } catch (error) {
      // The legacy (non-mTLS) replay reports the same finite vocabulary — its exception
      // text is never printed here either, so no branch of this function can widen a diagnostic.
      notifyAdoptFailure(actual, _emitNativeProxyFailure(sessionId, {
        reason: [error && error.code],
        cause: [error && error.code, error && error.cause, error && error.message],
      }));
      return null;
    }
    if (!adoptedNative?.ok) return null;
    if (!_actualOwnerIsCurrent(actual)) {
      await revokeLeadRouteForSessionAsync(sessionId, ownership, { supervisor, store });
      return null;
    }
    _leadTokensBySession.set(String(sessionId), ownership);
    return { route_id: null, model: null, ownership, nativeAuthOnly: true };
  }
  // The routed half now lives in its own module (this file is
  // at its file-size ceiling). It reports every refusal through `actual.onAdoptFailure` (stage 'route')
  // tolerates and REPAIRS a route row the pre-fix post-create write clobbered, and returns the
  // ownership this launcher publishes in its in-memory registry.
  const routed = await adoptRoutedLeadRoute({ sessionId, row, actual, supervisor, store,
    revoke: (ownership) => revokeLeadRouteForSessionAsync(sessionId, ownership, { supervisor, store }) });
  if (!routed) return null;
  _leadTokensBySession.set(sessionId, routed.ownership);
  return routed.result;
}

// A host receipt can match an awaiting transition before its first target turn is committed. In
// that state the token is still staged in Core, so restore that exact token without promoting its
// route pointer or inventing a replacement credential.
async function adoptStagedLeadRouteForSession(sessionId, deps = {}, { actual = {}, transition, staged } = {}) {
  try {
    const { supervisor, store } = _resolveDeps(deps);
    const target = transition?.target_recipe || transition?.targetRecipe || null;
    const transitionId = String(transition?.transition_id || transition?.transitionId || '');
    const generation = Number(transition?.target_generation ?? transition?.targetGeneration);
    const fingerprint = target?.profileFingerprint || target?.profile_fingerprint || null;
    const factsRevision = target?.factsRevision || target?.facts_revision || null;
    const targetThreadId = String(target?.providerThreadId || target?.provider_thread_id || '');
    const routeId = String(target?.routeId || target?.route_id || '');
    const model = String(target?.wireModelId || target?.wire_model_id || '');
    const bindings = staged?.bindings || safeJson(staged?.bindings_json, []);
    const stageMatches = transition?.state === 'awaiting_turn'
      && transitionId && Number.isSafeInteger(generation) && generation > 0
      && target?.sessionId === sessionId
      && routeId && model && targetThreadId
      && Number(actual.processGeneration) === generation
      && _actualOwnerIsCurrent(actual)
      && String(actual.sessionId || actual.ctmSessionId || '') === String(sessionId)
      && String(actual.providerThreadId || '') === targetThreadId
      && String(actual.routeId || '') === routeId
      && String(actual.wireModelId || '') === model
      && String(actual.profileFingerprint || '') === String(fingerprint || '')
      && String(actual.factsRevision || '') === String(factsRevision || '')
      && String(actual.transitionId || '') === transitionId
      && String(staged?.ctm_session_id || staged?.ctmSessionId || '') === String(sessionId)
      && String(staged?.transition_id || staged?.transitionId || '') === transitionId
      && Number(staged?.process_generation ?? staged?.processGeneration) === generation
      && String(staged?.provider_thread_id || staged?.providerThreadId || '') === targetThreadId
      && String(staged?.route_id || staged?.routeId || '') === routeId
      && String(staged?.model || '') === model
      && String(staged?.profile_fingerprint || staged?.profileFingerprint || '') === String(fingerprint || '')
      && String(staged?.facts_revision || staged?.factsRevision || '') === String(factsRevision || '')
      && Array.isArray(bindings) && bindings.length > 0
      && typeof supervisor?.adoptLeadToken === 'function';
    if (!stageMatches) return null;
    const token = String(staged.token || '');
    const harness = target?.harness || actual.harness || bindings[0]?.harness;
    const adopted = await supervisor.adoptLeadToken({ token, ctmSessionId: sessionId,
      purpose: 'routed-primary', delegateScope: true,
      aliases: [String(staged.alias || routeId)], bindings, processGeneration: generation,
      harness, providerThreadId: targetThreadId, transitionId });
    if (!adopted?.ok) return null;
    const ownership = { token, processGeneration: generation, transitionId, staged: true,
      purpose: 'routed-primary', delegateScope: true, harness,
      profileFingerprint: fingerprint, factsRevision, routeId, model, providerThreadId: targetThreadId };
    if (!_actualOwnerIsCurrent(actual)) {
      await revokeLeadRouteForSessionAsync(sessionId, ownership, { supervisor, store });
      return null;
    }
    _leadTokensBySession.set(String(sessionId), ownership);
    return { route_id: routeId, model, ownership, processGeneration: generation, transitionId };
  } catch (error) {
    void error;
    return null;
  }
}

function safeJson(value, fallback) {
  try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : fallback; }
  catch { return fallback; }
}

function getLeadTokenOwnership(sessionId) {
  const owner = _leadTokensBySession.get(String(sessionId || ''));
  return owner && typeof owner === 'object' ? { ...owner } : null;
}

function actualLeadRouteOwner(sessionId, recipe, isCurrentOwner) {
  if (typeof isCurrentOwner !== 'function') return null;
  const generation = Number(recipe?.processGeneration);
  const validated = modelExecutionRecipeMetadata(recipe, { sessionId, processGeneration: generation }).modelExecutionRecipe;
  if (!validated) return null;
  const projected = {
    sessionId: validated.ctmSessionId, processGeneration: validated.processGeneration,
    harness: validated.harness, providerThreadId: validated.providerThreadId,
    routeId: validated.routeId, model: validated.wireModelId, wireModelId: validated.wireModelId,
    profileFingerprint: validated.profileFingerprint, factsRevision: validated.factsRevision,
    transitionId: validated.transitionId,
  };
  Object.defineProperty(projected, 'isCurrentOwner', { value: isCurrentOwner, enumerable: false });
  return projected;
}

function currentHostedLeadOwnerValidator({ sessionId, expectedRecipe, session, adapter, getCurrentSession,
  sessionHostManager, startupReservation } = {}) {
  const expected = expectedRecipe ? modelExecutionRecipeMetadata(expectedRecipe, {
    sessionId, processGeneration: Number(expectedRecipe?.processGeneration),
  }).modelExecutionRecipe : null;
  if ((expectedRecipe && !expected) || typeof getCurrentSession !== 'function'
      || typeof sessionHostManager?.lifecycleStatus !== 'function') return () => false;
  return () => {
    try {
      if (getCurrentSession(sessionId) !== session || session?.ptyProcess !== adapter
          || sessionHostManager.get(sessionId) !== adapter
          || (expected && Number(session?._modelProcessGeneration) !== expected.processGeneration)
          || startupReservation?.status?.().earlyExit === true) return false;
      const lifecycle = sessionHostManager.lifecycleStatus(sessionId, adapter);
      if (!lifecycle || lifecycle.routeOwned !== true || lifecycle.adapterMatches !== true || lifecycle.started !== true
          || lifecycle.closed !== false || lifecycle.ptyClosed !== false || lifecycle.exitSeen !== false
          || lifecycle.exitRetained !== false) return false;
      if (!expected) return true; // legacy owner: liveness only, never inferred route/profile authority
      const current = modelExecutionRecipeMetadata(adapter.modelExecutionRecipe, {
        sessionId, processGeneration: expected.processGeneration,
      }).modelExecutionRecipe;
      return !!current && current.harness === expected.harness
        && current.providerThreadId === expected.providerThreadId
        && current.routeId === expected.routeId && current.wireModelId === expected.wireModelId
        && current.profileFingerprint === expected.profileFingerprint
        && current.factsRevision === expected.factsRevision && current.transitionId === expected.transitionId;
    } catch {
      return false;
    }
  };
}

async function finalizeHostedAdoption({ sessionId, session, getCurrentSession, removeCapturedSession,
  startupReservation, isCurrentOwner, ownership, onCurrent, deps = {}, lifetimeClaim = null } = {}) {
  // The reservation's buffered exit evidence is captured FIRST — before this function
  // can abort or attach it, both of which legitimately discard it — so a genuine exit observed while the
  // adoption was pending is never lost.
  // The EXACT map object THIS finalization installs, if any. It is the only thing a rollback may
  // clear (a shared owner tuple is not an ownership proof).
  let publication = null;
  let bufferedExitEvent = null;
  try {
    if (typeof startupReservation?.getBufferedExitEvent === 'function') bufferedExitEvent = startupReservation.getBufferedExitEvent() || null;
  } catch (error) {
    void error; // REPORT: unreadable buffered evidence is UNKNOWN; the caller retains the obligation instead
    bufferedExitEvent = null;
  }
  const isCapturedSessionCurrent = () => {
    try { return typeof getCurrentSession === 'function' && getCurrentSession(sessionId) === session; }
    catch { return false; }
  };
  const removeCaptured = () => {
    if (!isCapturedSessionCurrent() || typeof removeCapturedSession !== 'function') return false;
    try { return removeCapturedSession(sessionId, session) === true; }
    catch { return false; }
  };
  let current = false;
  try { current = typeof isCurrentOwner === 'function' && isCurrentOwner() === true; }
  catch { current = false; }
  if (current) {
    try {
      // The native claim is attached INSIDE the final current-owner boundary, immediately before
      // the caller attaches the startup reservation (which it does in `onCurrent`). A claim that cannot
      // attach — because a confirmed exit already retired the record — means this attempt is stale after
      // all, so it takes the SAME cleanup path as any other stale adoption rather than publishing.
      if (lifetimeClaim && nativeLeadLifetime.attachLeadRouteAdoptionClaim(lifetimeClaim) !== true) {
        try { startupReservation?.abort?.(); } catch { /* expected: abort only detaches this captured startup reservation */ }
        removeCaptured();
        // This attempt never published (the attach failed BEFORE publication), so it clears NOTHING
        // in particular it cannot evict a winner that published the same shared owner tuple earlier.
        await nativeLeadLifetime.abandonLeadRouteAdoption(lifetimeClaim);
        return false;
      }
      if (lifetimeClaim) {
        // the claim is attached FIRST and the publication is recorded as the
        // EXACT map object THIS attempt installs, so every later rollback can clear only its own fence —
        // never a winner's record for the same shared tuple.
        publication = _publishNativeOwner(String(sessionId), ownership || null);
        // The surviving host's OWN exit obligation is bound HERE, inside the final
        // current-owner boundary and against the exact adapter identity this adoption validated. The
        // trusted branch value is explicit: this function IS the hosted-adoption boundary, and its
        // callers gate on a validated live host adapter before reaching it.
        const bound = nativeLeadLifetime.bindLeadRouteLifetimeToProcess(lifetimeClaim, session?.ptyProcess || null, { hosted: true });
        if (!bound.ok) {
          // The observer failure is reported through the CALLER's own diagnostic
          // channel when it injected one — never through a module-level identifier this file does not have
          // — and otherwise as one bounded stderr line. The retained obligation in the record is the
          // durable evidence either way.
          const report = typeof deps.recordSessionDiagnostic === 'function' ? deps.recordSessionDiagnostic : null;
          const detail = { reason: String(bound.reason || '').slice(0, 64) };
          if (report) {
            try { report(sessionId, 'native-lead-adopt-observer-unavailable', detail); }
            catch (error) { void error; /* REPORT: a throwing diagnostic observer must never abort the adoption boundary */ }
          } else {
            process.stderr.write(`[lead-route] adoption observer unavailable session=${String(sessionId).slice(0, 32)} reason=${detail.reason}\n`);
          }
        }
        // A host whose exit ALREADY happened before this boundary is not covered by a
        // fresh `onExit` listener, so the reservation's own buffered evidence — the AGREED
        // `getBufferedExitEvent()` snapshot — is read through the SAME production factory. The snapshot is a
        // full event (or null); a synthetic/unknown one retains the files, and status flags are never used
        // as a proof. Nothing here can start a session just to obtain an event.
        if (bufferedExitEvent) {
          const verdict = nativeLeadLifetime.classifyLeadRoutePtyExit(bufferedExitEvent, { hosted: true });
          const buffered = await nativeLeadLifetime.runLeadRouteLifetimeCleanup(
            createLeadRouteLifetimeCleanup({ sessionId, ownership, hosted: true, deps }),
            bufferedExitEvent, { reason: 'adopted-buffered-exit' },
          );
          if (verdict.proven && buffered && buffered.filesRemoved === true) {
            // The host was already gone: retiring it is exact, so this attempt withdraws ITS OWN publication.
            _clearOwnPublication(String(sessionId), publication);
            return false;
          }
        }
      }
      if (typeof onCurrent === 'function') onCurrent();
      return true;
    } catch (error) {
      try { startupReservation?.abort?.(); } catch { /* expected: abort detaches this captured startup reservation */ }
      removeCaptured();
      if (lifetimeClaim) {
        _clearOwnPublication(String(sessionId), publication);
        try { await nativeLeadLifetime.abandonLeadRouteAdoption(lifetimeClaim); }
        catch (abandonError) { process.stderr.write(`[lead-route] adoption claim abandon failed session=${String(sessionId).slice(0, 32)}: ${String(abandonError?.message || abandonError).slice(0, 160)}\n`); }
      } else if (ownership) {
        // A claim-bearing attempt NEVER falls through to the generic row-deleting revoke — that would
        // delete the surviving host's durable row out from under another pending/attached claim.
        try { await revokeLeadRouteForSessionAsync(sessionId, ownership, deps); }
        catch (cleanupError) {
          process.stderr.write(`[lead-route] adoption effect cleanup failed session=${String(sessionId).slice(0, 32)}: ${String(cleanupError?.message || cleanupError).slice(0, 160)}\n`);
        }
      }
      throw error;
    }
  }
  if (bufferedExitEvent) {
    // The stale attempt's reservation already carries a real exit: it is fed through the SAME production
    // factory (trusted hosted branch) BEFORE the reservation is discarded, so the dead host's cleanup is
    // exact rather than inferred from a status flag.
    try {
      await nativeLeadLifetime.runLeadRouteLifetimeCleanup(
        createLeadRouteLifetimeCleanup({ sessionId, ownership, hosted: true, deps }),
        bufferedExitEvent, { reason: 'stale-adoption-buffered-exit' },
      );
    } catch (error) {
      void error; // REPORT: a throwing cleanup is reported through the claim/route diagnostics, never swallowed as success
    }
  }
  try { startupReservation?.abort?.(); } catch { /* expected: abort only detaches this captured startup reservation */ }
  removeCaptured();
  // A stale/failed native adoption drops ONLY its own claim — the original durable token row and
  // the surviving host's files are preserved, and a shared grant another pending/attached claim needs is
  // never revoked. Never the generic row-deleting revoke.
  if (lifetimeClaim) {
    // The STALE branch clears only the publication this attempt installed. A stale
    // attempt that never published (or whose claim lost the race) leaves the WINNER's record, grant and
    // files exactly where they are.
    _clearOwnPublication(sessionId, publication);
    try { await nativeLeadLifetime.abandonLeadRouteAdoption(lifetimeClaim); }
    catch (error) { process.stderr.write(`[lead-route] stale adoption claim abandon failed session=${String(sessionId).slice(0, 32)}: ${String(error?.message || error).slice(0, 160)}\n`); }
  } else if (ownership) {
    try { await revokeLeadRouteForSessionAsync(sessionId, ownership, deps); }
    catch (error) {
      process.stderr.write(`[lead-route] stale adoption cleanup failed session=${String(sessionId).slice(0, 32)}: ${String(error?.message || error).slice(0, 160)}\n`);
    }
  }
  return false;
}

async function runCleanupForCapturedHostedSession({ sessionId, session, adapter, getCurrentSession,
  sessionHostManager, cleanup } = {}) {
  if (!session || !adapter || typeof cleanup !== 'function'
      || typeof getCurrentSession !== 'function' || getCurrentSession(sessionId) !== session || session.ptyProcess !== adapter
      || sessionHostManager?.get(sessionId) !== adapter) return false;
  await cleanup();
  return true;
}

function _actualOwnerIsCurrent(actual) {
  try { return typeof actual?.isCurrentOwner === 'function' && actual.isCurrentOwner() === true; }
  catch { return false; }
}

module.exports = {
  configureNativeLeadResources,
  prepareLeadRoute,
  prepareLeadWorkerProxy,
  revokeLeadRouteForSession,
  revokeLeadRouteForSessionAsync,
  activateLeadRouteOwnership,
  adoptLeadRouteForSession,
  adoptStagedLeadRouteForSession,
  getLeadTokenOwnership,
  actualLeadRouteOwner,
  currentHostedLeadOwnerValidator,
  finalizeHostedAdoption,
  runCleanupForCapturedHostedSession,
  createLeadRouteLifetimeCleanup,
  commitAndBindLeadRouteLifetimeToProcess: (capture, ptyProcess, options) =>
    nativeLeadLifetime.commitAndBindLeadRouteLifetimeToProcess(capture, ptyProcess, options),
  READINESS_BUDGET_MS,
  SUBAGENT_PICK_ROUTE_ID,
  SUBAGENT_PICK_ALIAS,
  _internals: { _leadTokensBySession },
};
