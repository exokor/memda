'use strict';
const S = require('../state');
const PEER_CONTROL_SCOPE = 'peer-control';
// A peerOwner row passes only for a PROVEN
// caller whose proven id is an owner machine. `isOwnerMachine` is the ONE predicate (defined in the
// leaf lib/peer-sign.js, whose two inputs lib/peer-identity.js registers at load — importing the
// predicate from the LEAF keeps this rule module off the roster/db require closure) and
// `peerProvenIdentityEnabled` is the mixed-version flag (env-flags.js).
const { isOwnerMachine } = require('../../peer-sign');
// The refusal-code table is pure: it comes from the LEAF core (lib/peer-sign.js).
const { PEER_PRINCIPAL_CODES } = require('../../peer-sign');
const { peerProvenIdentityEnabled } = require('../../env-flags');



// `stepUp` is RETIRED by design decision. The positional argument and the `stepUp` field on
// `publicRule()` are kept so the
// route ledger / rule golden diff stays minimal and a reviewer can see no scope moved, but
// authorize() no longer consults the value: a signed-in paired device or browser answers every
// owner action with one tap and no passkey ceremony.
function rule(scope, mutation, stepUp, extra = {}) {
  return Object.freeze({ scope, mutation: !!mutation, stepUp, ...extra });
}

// The one way a rule row declares that the peer bearer may reach it. Kept as a
// distinct flag rather than a scope union so `scope` (and everything that reads it — the
// step-up matrix, the owner manifest, /api/auth/rules consumers) keeps its existing meaning;
// authorize() consults the flag directly.
// `extra` passes through so a peer-control row can carry the same additive flags
// (`rateKind`) an ordinary `rule(...)` row can, without a second constructor.
function peerControl(scope, mutation, stepUp, extra = {}) {
  return rule(scope, mutation, stepUp, { ...extra, peerControl: true });
}

function exact(method, path, scope, mutation, stepUp, extra = {}) {
  return Object.freeze({ kind: 'http', method, path, exact: true, ...rule(scope, mutation, stepUp, extra) });
}

function regex(method, pattern, scope, mutation, stepUp, extra = {}) {
  return Object.freeze({ kind: 'http', method, path: pattern, exact: false, ...rule(scope, mutation, stepUp, extra) });
}

// A registered plugin route under /api/plugins/<pluginId>/ gets its rule from
// its declared access, decided here by core: 'local-only' is a loopbackOnly admin row;
// 'authenticated' is an admin row. 'public-cors' is agent-host only (packages/shared/plugin-host refuses
// it for 'ctm'), so a CTM plugin route is never unauthenticated. Unregistered paths fall through.
function pluginRouteAuthRule(m, pathname) {
  if (!String(pathname || '').startsWith('/api/plugins/')) return null;
  const route = require('@memda/shared/plugin-host').matchHttpRoute('ctm', m, pathname);
  if (!route) return null;
  const mutation = m !== 'GET';
  if (route.access === 'local-only') return exact(m, route.mountPath, 'admin', mutation, 'never', { loopbackOnly: true, pluginRoute: route.pluginId });
  if (route.access === 'authenticated') {
    return exact(m, route.mountPath, 'admin', mutation, mutation ? 'remote' : 'never', { pluginRoute: route.pluginId });
  }
  return null;
}

function getHttpAuthRule(method, pathname) {
  const m = String(method || '').toUpperCase();
  const pluginRule = pluginRouteAuthRule(m, pathname);
  if (pluginRule) return pluginRule;
  for (const r of S.HTTP_AUTH_RULES) {
    if (r.method !== m) continue;
    if (r.exact && r.path === pathname) return r;
    if (!r.exact && r.path.test(pathname)) return r;
  }
  return null;
}

function getWsAuthRule(messageType) {
  return S.WS_AUTH_RULES[String(messageType || '')] || null;
}

function hasScope(auth, requiredScope) {
  if (!requiredScope) return true;
  const scopes = auth?.scopes instanceof Set ? auth.scopes : new Set(auth?.scopes || []);
  // Machine-to-machine capabilities are never implied by `admin`: both `sync` and `peer-control`
  // are tested for membership directly, never satisfied by the `admin` expansion below. Two
  // independent facts keep that true — `peer-control` is genuinely ABSENT from ALL_SCOPES
  // (lib/auth-rules/init/01.js), so the shared `parseScopes` admin expansion cannot mint it, and the
  // device-token normalizer strips the machine-only scopes (`sync`, `peer-control`) from a stored
  // scope list. (An earlier wording claimed the
  // exclusion was peer-bearer-only; the exclusion is the ALL_SCOPES set plus that normalizer.)
  if (requiredScope === 'sync' || requiredScope === PEER_CONTROL_SCOPE) return scopes.has(requiredScope);
  return scopes.has('admin') || scopes.has(requiredScope);
}

/**
 * Mixed-version: with CTM_PEER_PROVEN_IDENTITY off, an UNSIGNED pool-bearer call on an owner row
 * still passes (today's behaviour) but records one line naming the caller's CLAIMED id, so the owner
 * can see which box has not been upgraded. Never throws, never logs a secret.
 */
function _warnUnprovenOwnerRow(auth) {
  try {
    const claimed = String((auth && (auth.claimedInstanceId || auth.peerInstanceId)) || '').slice(0, 120);
    // eslint-disable-next-line no-console -- a one-line operator warning, the only channel open here
    console.warn(`[ctm] peerOwner row reached by an UNSIGNED pool bearer claiming instance ${claimed || '(none)'}; upgrade that machine to enable peer-identity enforcement (CTM_PEER_PROVEN_IDENTITY)`);
  } catch {
    /* expected: a logger fault must never change an authorization verdict */
  }
}

function hasPeerControlScope(auth) {
  const scopes = auth?.scopes instanceof Set ? auth.scopes : new Set(auth?.scopes || []);
  return scopes.has(PEER_CONTROL_SCOPE);
}

// The
// STANDBY read-only guard, resolved lazily so this file keeps its load-time footprint. It is the ONE
// place the guard is consulted: a rule flagged `standbyRefused` refuses a request that the relay edge
// is serving this box's phone alias for. The request reaches it through `options.req` — the caller
// (the HTTP auth wall) owns the raw request, exactly like `isLocalOrTailnet`; with the flag OFF or
// another host the check is a no-op and every rule behaves as today.
function _standbyRefusal(rule, options) {
  if (!rule || rule.standbyRefused !== true) return null;
  try {
    return require('../standby-guard').refusal(options && options.req, rule);
  } catch {
    return null; // expected: an unreadable guard never widens a refusal it cannot evaluate
  }
}

function authorize(auth, rule, options = {}) {
  // A pool-bearer caller whose signed identity CONTRADICTS the header it sent is
  // refused with its own 401 code (set by lib/auth-context.js's pool branch) — before the generic
  // `unauthorized`, so the owner can tell a spoofed identity from a missing credential.
  if (auth && auth.provenIdentityMismatch === true) {
    return { ok: false, status: 401, code: PEER_PRINCIPAL_CODES.MISMATCH };
  }
  if (!rule) return { ok: false, status: 403, code: 'auth_rule_missing' };
  if (!auth?.authenticated) return { ok: false, status: 401, code: 'unauthorized' };
  // A coordinator-owned write is refused on the standby BEFORE the loopback gate, so
  // the caller gets the honest 409 `standby_serving_read_only` (naming the coordinator) even for a
  // rule that is ALSO loopbackOnly. Flag OFF or another host -> null, and nothing below changes.
  const standbyRefusal = _standbyRefusal(rule, options);
  if (standbyRefusal) return standbyRefusal;
  // A loopbackOnly row
  // that ALSO carries `peerOwner` is satisfied by the peer-control principal from ANY socket, so the
  // owner machine channel keeps working once the `*.localhost` ssh forward is gone.
  // The flag is the whole gate: every other loopbackOnly row still refuses a non-loopback caller with
  // `loopback_only`, and a device token / browser session on a peerOwner row is still refused too
  // — only a principal that really holds the peer-control scope passes.
  if (rule.loopbackOnly && !auth.isLoopback && !(rule.peerOwner === true && hasPeerControlScope(auth))) {
    return { ok: false, status: 403, code: 'loopback_only' };
  }
  // The reach branch. A request that arrived on a reach link is authorized by the
  // `reach` tag and NOTHING else — not its `scope`, not `peerControl`, not `stepUp`, not
  // `loopbackOnly` (that one already fired above, and a reach request is never loopback). An
  // untagged row is refused outright (`reach_not_allowed`), so the reach surface can only ever be
  // "the rows tagged for reach", which the test checks. A tagged row then needs the exact class the row
  // demands: `drive` implies `read` at the GRANT level (lib/reach-grants.js SCOPE_SETS), so a
  // read-only grant on a `drive` row is `reach_scope`.
  if (auth?.source === 'reach-grant') {
    if (rule.reach !== 'read' && rule.reach !== 'drive') return { ok: false, status: 403, code: 'reach_not_allowed' };
    if (!auth.scopes.has(`reach:${rule.reach}`)) return { ok: false, status: 403, code: 'reach_scope' };
    return { ok: true };
  }
  // Step-up for plugin ingress was removed by design decision: a caller on
  // a plugin ingress socket is authorized by its rule like any other signed-in device (the
  // stepUp / ingressStepUp options are no longer consulted).
  // Go-Live wizard bootstrap gate (declarative — see rule.bootstrapLocal above).
  // Caller supplies zeroWebauthnCredentials/isLocalOrTailnet since only it can
  // cheaply know the auth-store credential count and inspect the raw request;
  // this function stays a pure rule evaluator. loopback already satisfies the
  // local-or-tailnet requirement, so it is never blocked here.
  if (rule.bootstrapLocal && options.zeroWebauthnCredentials && !auth.isLoopback && !options.isLocalOrTailnet) {
    return { ok: false, status: 403, code: 'bootstrap_local_required' };
  }
  // A row that declares peerControl is satisfied by the peer-control scope in
  // full — the peer is a machine credential that cannot perform a passkey step-up ceremony,
  // exactly like the sync scope on /api/sync/*. No other rule grants it anything.
  if (rule.peerControl && hasPeerControlScope(auth)) return { ok: true };
  // The `peerOwner` early-ok, now gated on a PROVEN identity.
  // Without this branch the row's own `admin` scope and `remote` step-up would still refuse the pool
  // bearer on the line below, so the loopbackOnly exemption above would be cosmetic. The branch sits
  // AFTER the reach-grant branch on purpose: a reach grant never holds peer-control, and it is already
  // stopped by the loopbackOnly gate above (a reach request is never loopback), so a reach grant can
  // never satisfy a peerOwner row. The row passes ONLY for a caller whose identity came from its
  // Ed25519 signature AND whose proven id is an owner machine (the coordinator or this box); every
  // other pool member is `owner_channel_required`, and an unsigned caller (an un-upgraded box) is
  // `peer_signature_required` so the owner can tell a version skew from an attack. With
  // CTM_PEER_PROVEN_IDENTITY off, today's behaviour is kept (any pool bearer passes) and an unsigned
  // owner-row call records a one-line warning naming the claimed id.
  if (rule.peerOwner && hasPeerControlScope(auth)) {
    if (!peerProvenIdentityEnabled()) {
      if (auth.proven !== true) _warnUnprovenOwnerRow(auth);
      return { ok: true };
    }
    if (auth.proven !== true) return { ok: false, status: 403, code: PEER_PRINCIPAL_CODES.SIGNATURE_REQUIRED };
    if (!isOwnerMachine(auth.provenInstanceId)) return { ok: false, status: 403, code: PEER_PRINCIPAL_CODES.OWNER_CHANNEL_REQUIRED };
    return { ok: true };
  }
  if (!hasScope(auth, rule.scope)) return { ok: false, status: 403, code: 'insufficient_scope' };
  // Step-up (rule.stepUp === 'remote', options.enforceStepUp) removed by design decision: a
  // non-loopback caller holding the row's scope is authorized without a passkey ceremony.
  return { ok: true };
}

function publicRule(rule) {
  if (!rule) return null;
  return {
    method: rule.method,
    path: rule.path instanceof RegExp ? rule.path.source : rule.path,
    exact: !!rule.exact,
    scope: rule.scope,
    mutation: rule.mutation,
    stepUp: rule.stepUp,
    loopbackOnly: !!rule.loopbackOnly,
    bootstrapLocal: !!rule.bootstrapLocal,
    peerControl: !!rule.peerControl,
    // The same additive exposure for the owner-channel flag, so /api/auth/rules
    // consumers (and the route golden) can see which loopbackOnly rows the peer bearer may reach.
    peerOwner: !!rule.peerOwner,
    // The reach class of the row, or null. Additive — the tuple above keeps its
    // existing meaning for every other caller class.
    reach: rule.reach || null,
  };
}

function listHttpAuthRules() {
  return S.HTTP_AUTH_RULES.map(publicRule);
}

function listWsAuthRules() {
  return Object.keys(S.WS_AUTH_RULES).sort().map((type) => ({ type, ...publicRule(S.WS_AUTH_RULES[type]) }));
}
exports.rule = rule;
exports.peerControl = peerControl;
exports.exact = exact;
exports.regex = regex;
exports.pluginRouteAuthRule = pluginRouteAuthRule;
exports.getHttpAuthRule = getHttpAuthRule;
exports.getWsAuthRule = getWsAuthRule;
exports.hasScope = hasScope;
exports.hasPeerControlScope = hasPeerControlScope;
exports.authorize = authorize;
exports.publicRule = publicRule;
exports.listHttpAuthRules = listHttpAuthRules;
exports.listWsAuthRules = listWsAuthRules;
