'use strict';

// The CTM request-surface census — the enumeration + classification helpers shared by
// bin/gen-auth-matrix.js (which writes lib/security/auth-matrix.json) and
// tests/auth-matrix-complete.test.js (which proves the checked-in matrix still covers the LIVE
// registries and that every authenticated entry really is refused for a revoked credential).
//
// The census is a TEST, not a document: the JSON is data, this module is the derivation, and the test
// re-derives from the live registries so a new route/type with no matrix entry fails by name.
//
// Every classification below is read from the REAL rule tables, never guessed:
//   * HTTP routes  — lib/auth-rules.js `getHttpAuthRule(method, path)` (scope / mutation / stepUp /
//                    loopbackOnly / bootstrapLocal / peerControl), whose rows live in
//                    lib/auth-rules/init/02.js and lib/auth-rules/parts/01-rule.js. `stepUp` is
//                    retained positionally in the tables but nothing enforces it any more
//                    (retired by design decision), so it never classifies a row here.
//   * WS types     — lib/auth-rules.js `getWsAuthRule(type)` (`listWsAuthRules()` for the table),
//                    whose rows live in lib/auth-rules/init/01.js.
//   * pre-auth     — the phases server/parts/11-authorize-ws.js dispatches BEFORE
//                    `_authorizeHttpRequest` (liveness/ingest/api-cloudflare/static), the
//                    hand-written pre-wall handlers, and the WS upgrade/message paths reached before
//                    `_authorizeWsMessage`. Mirrors tests/route-auth-coverage.test.js's
//                    PRE_AUTH_PUBLIC (that file is intentionally left alone; this is the minimal copy
//                    needed, kept in one place for the generator and the new test).
//   * http-manual  — the POST-AUTH hand-written dispatchers `_dispatchAuthorizedApiRequest` calls
//                    after the wall: api-prompts.js#handlePromptApi, api-reviews.js#handleReviewApi
//                    (with the lib/review-* dispatch entries it calls), lib/feedback-api.js#handleFeedbackApi
//                    and server/parts/15-runtime-dev.js#handleApi (with the lib/browser-host-api.js,
//                    lib/runtime-goal-api.js, lib/external-connector-host-api.js and
//                    lib/ctm-session-context-api.js handlers it dispatches). None of them registers a
//                    route, so lib/api-router.js can never list them: lib/security/manual-dispatch-surface.js
//                    walks their own `if` chains with acorn and this file classifies each branch through
//                    the SAME `getHttpAuthRule` call the registry routes use.
//   * proxy        — oauth-proxy.js `handleRequest` dispatch (`/_admin/…` → `_handleAdmin`'s
//                    `x-ctm-proxy-admin`; `/r/<alias>/…` → `tokens.authorize`; `/_health`,
//                    `/_status` → the legacy handler's health fields; the legacy relay →
//                    `legacyAuthorityRefusal` + the per-spawn client secret) and the certificate-bound
//                    native lead listener (mTLS).

const path = require('node:path');

const manualDispatch = require('./manual-dispatch-surface.js');

const CTM_ROOT = path.resolve(__dirname, '..', '..');
const REPO_ROOT = path.resolve(CTM_ROOT, '../..');

// --- Live registry seams (the repo's own loaders, never a source grep) ------------------------

let _httpRoutes = null;
function listLiveHttpRoutes() {
  if (_httpRoutes) return _httpRoutes;
  // The registry singleton, reached through the same loader tests/route-auth-coverage.test.js and
  // tools/generate-route-golden.js use: the golden requires every lib/api/*.js and runs its register().
  const apiRouter = require('../api-router.js');
  require('../../../../tools/generate-route-golden.js').buildTable();
  _httpRoutes = apiRouter.listRegisteredRoutes().map((route) => ({
    // listRegisteredRoutes() omits `phase` for routes in the default 'api' phase.
    phase: route.phase || 'api',
    method: route.method,
    kind: route.kind,
    spec: route.spec,
    group: route.group,
  }));
  return _httpRoutes;
}

let _wsTypes = null;
function listLiveWsTypes() {
  if (_wsTypes) return _wsTypes;
  _wsTypes = require('../../../../tools/generate-ws-golden.js').buildRegistryList();
  return _wsTypes;
}

function httpAuthRuleForEntry(entry) {
  return require('../auth-rules.js').getHttpAuthRule(entry.method, entry.path);
}

function wsAuthRuleForType(type) {
  return require('../auth-rules.js').getWsAuthRule(type);
}

// --- Pre-auth surface (the dispatcher's own phase classification) -----------------------------
//
// Read from server/parts/11-authorize-ws.js `_handleHttpRequest`: `{ phase: 'liveness' }`,
// `{ phase: 'ingest' }` and `{ phase: 'api-cloudflare' }` are dispatched BEFORE
// `await _authorizeHttpRequest(...)`; `{ phase: 'static' }` is dispatched by the non-/api tail, which
// never enters the API branch that holds the wall. `api` / `api-authorized-early` are dispatched by
// `_dispatchAuthorizedApiRequest`, strictly after it.
const PRE_AUTH_PHASES = Object.freeze(['liveness', 'ingest', 'api-cloudflare', 'static']);
const POST_AUTH_PHASES = Object.freeze(['api', 'api-authorized-early']);

function isPreAuthPhase(phase) {
  return PRE_AUTH_PHASES.includes(phase);
}

// The pinned pre-auth inventory. Keys are `${phase} ${METHOD} ${kind} ${spec}` for registry routes
// (exactly tests/route-auth-coverage.test.js's PRE_AUTH_PUBLIC.api spelling) and free-form for the
// hand-written handlers. `Auth` here is 'public' or 'pairing' and EVERY row carries a
// one-line `justification`; the test fails naming any live pre-auth route with no row and any row
// without a justification.
const API_CLOUDFLARE_JOIN_ROUTES = Object.freeze(new Set([
  'api-cloudflare POST exact /api/machine-pairing/join',
  'api-cloudflare GET exact /api/machine-pairing/identity',
  'api-cloudflare POST exact /api/machine-pairing/lan-key-proof',
  'api-cloudflare POST exact /api/reach/join',
  // The reverse-join request and its single-use poll. Both dispatch BEFORE the /api auth wall
  // (server/parts/11-authorize-ws.js:1095) exactly like the phone lane's POST /api/auth/pairing-requests
  // — an unpaired M holds no credential of C yet, so the request IS what starts pairing. Their defence
  // is the single-use poll secret (the credential M proves) plus the store's 5-per-10-minute source
  // bucket; neither carries a secret in the request body it did not just receive.
  'api-cloudflare POST exact /api/machine-pairing/requests',
  'api-cloudflare POST regex ^\\/api\\/machine-pairing\\/requests\\/([^/]+)\\/poll$',
]));

const PRE_AUTH_JUSTIFICATIONS = Object.freeze({
  liveness: 'process liveness/readiness probe: the supervisor runs it before any credential exists and it exposes no user data',
  ingest: 'agent/provider telemetry ingest: loopback-only route owner, called by a third-party CLI that holds no CTM credential',
  'api-cloudflare': 'bootstrap surface answered before pairing completes: the pairing/join code or the signed reach link is the credential',
  static: 'public boot bundle / mobile shell: a static asset reached on the non-/api tail, which never enters the API branch that holds the auth wall',
});

// Per-route justifications that say what THIS route is, not just what its phase means. Keyed exactly
// like the pinned pre-auth key (`${phase} ${METHOD} ${kind} ${spec}`); the text is
// tests/route-auth-coverage.test.js's own PRE_AUTH_PUBLIC `why` string, so the two inventories
// cannot drift apart in wording.
const PRE_AUTH_JUSTIFICATION_BY_ROUTE = Object.freeze({
  'liveness GET exact /livez': 'process liveness probe: launchd/container health check runs before any credential exists',
  'liveness GET exact /readyz': 'process readiness probe: same contract as /livez, no state exposed',
  'ingest POST exact /v1/logs': 'agent log ingest: loopback-only owner; caller is a provider/agent process with no CTM credential',
  'ingest POST exact /api/otlp/v1/logs': 'OTLP log ingest: same loopback-only owner as /v1/logs',
  'ingest POST prefix /hook/': 'provider-hook catch-all: loopback-only owner; unauthenticated by design (unknown provider)',
  'ingest POST prefix /hook/claude/': 'Claude Code hook ingest: loopback-only owner, called by the CLI on every tool event',
  'ingest POST exact /hook/codex/stop': 'Codex Stop hook: loopback-only owner, called by the CLI',
  'ingest POST exact /hook/codex/pre-tool-use': 'Codex PreToolUse hook: loopback-only owner, called by the CLI on every tool call',
  'ingest POST prefix /hook/gemini/': 'Gemini hook ingest: loopback-only owner, called by the CLI',
  'ingest POST prefix /hook/opencode/': 'opencode hook ingest: loopback-only owner, called by the CLI',
  'ingest POST prefix /hook/cursor/': 'Cursor hook ingest: loopback-only owner, called by the CLI',
  'api-cloudflare POST exact /api/machine-pairing/join': 'machine pairing join: the unpaired machine has no token yet; the join code is the credential',
  'api-cloudflare GET exact /api/machine-pairing/identity': 'machine pairing identity: answered before pairing completes, same bootstrap surface as join',
  'api-cloudflare POST exact /api/machine-pairing/lan-key-proof': 'machine pairing lan key proof: unauthenticated by design: answers only an Ed25519 signature over public values (instance id, caller nonce, own LAN SPKI); carries no secret',
  'api-cloudflare GET exact /api/auth/owner/status': 'owner-auth status: the login page must learn whether owner auth is configured before it can authenticate',
  'api-cloudflare GET exact /api/auth/microsoft/start': 'Microsoft owner OAuth entry: browser navigation, redirects to the IdP; credential is the IdP cookie',
  'api-cloudflare GET exact /api/auth/microsoft/callback': 'Microsoft owner OAuth callback: IdP redirect target, carries its own signed state',
  'api-cloudflare POST exact /api/reach/join': 'reach-link join: redeems a signed reach link; the link itself is the credential',
  'api-cloudflare POST exact /api/machine-pairing/requests': 'reverse-join request: an outbound-only machine that cannot be dialled asks to join the pool, holding no token yet; the request carries its member key and a 6-digit compare code but no credential',
  'api-cloudflare POST regex ^\\/api\\/machine-pairing\\/requests\\/([^/]+)\\/poll$': 'reverse-join poll: the requester proves possession of the single-use 32-byte poll secret minted by the request; the one approved poll yields the pool grant',
  'static * exact /': 'boot HTML bundle for the local UI: static asset, no data, must load before any login',
  'static * exact /index.html': 'boot HTML bundle (explicit name): same as /',
  'static * exact /m/': 'mobile boot HTML: static asset, no data',
  'static * exact /m': 'mobile boot HTML (no trailing slash): same as /m/',
  'static * exact /m/index.html': 'mobile boot HTML (explicit name): same as /m/',
  'static * exact /m/claim': 'mobile claim page: static asset; the claim itself is a public mobile-auth endpoint',
  'static * exact /m/claim.html': 'mobile claim page (explicit name): same as /m/claim',
  'static * exact /m/sw.js': 'mobile service worker: static asset, required for the offline shell',
});

const MANUAL_PRE_AUTH = Object.freeze([
  {
    key: 'inline redirect: page request with ?token= -> Set-Cookie + 302',
    method: '*',
    path: '<non-/api page request with ?token=>',
    auth: 'public',
    csrf: 'n/a',
    anchor: "url.searchParams.get('token')",
    justification: 'mints the loopback-only legacy ctm_token cookie then redirects to the clean URL; a non-/api path that serves no data',
  },
  {
    key: 'inline redirect: dev-tunnel mobile root -> 302 /m/',
    method: 'GET',
    path: '/',
    auth: 'public',
    csrf: 'n/a',
    anchor: 'shouldRedirectDevTunnelRootToMobile(req, url)',
    justification: 'sends a mobile browser on a dev tunnel to the mobile shell; a static redirect that serves no data',
  },
  {
    key: 'inline static fallback: non-/api path -> staticApi.handleStaticRequest',
    method: '*',
    path: '<non-/api static asset>',
    auth: 'public',
    csrf: 'n/a',
    anchor: 'staticApi.handleStaticRequest(req, res, url);',
    justification: 'public boot bundle + embedded assets for non-/api paths; the API branch above it requires a credential',
  },
  {
    key: 'mobile-auth public endpoint: POST /api/auth/claim/begin-passkey',
    method: 'POST',
    path: '/api/auth/claim/begin-passkey',
    auth: 'pairing',
    csrf: 'n/a',
    justification: 'device claim bootstrap: the caller holds no token yet — this endpoint is what starts minting one',
  },
  {
    key: 'mobile-auth public endpoint: POST /api/auth/claim/finish',
    method: 'POST',
    path: '/api/auth/claim/finish',
    auth: 'pairing',
    csrf: 'n/a',
    justification: 'device claim completion: the passkey ceremony itself is the credential the caller is proving',
  },
  {
    key: 'mobile-auth public endpoint: POST /api/auth/logout-local',
    method: 'POST',
    path: '/api/auth/logout-local',
    auth: 'public',
    csrf: 'n/a',
    justification: 'local logout: deliberately callable with an expired or absent credential so a device can clear itself',
  },
  {
    key: 'mobile-auth public endpoint: POST /api/auth/pairing-requests',
    method: 'POST',
    path: '/api/auth/pairing-requests',
    auth: 'pairing',
    csrf: 'n/a',
    justification: 'pairing request: the caller is unpaired by definition; the pairing code it creates is the credential',
  },
  {
    key: 'mobile-auth public endpoint: POST /api/auth/pairing-requests/<id>/poll',
    method: 'POST',
    path: '/api/auth/pairing-requests/<id>/poll',
    auth: 'pairing',
    csrf: 'n/a',
    justification: 'pairing poll: the unpaired caller long-polls its own request id, which is the capability being held',
  },
  {
    key: 'mobile-auth public endpoint: POST /api/machine-pairing/join',
    method: 'POST',
    path: '/api/machine-pairing/join',
    auth: 'pairing',
    csrf: 'n/a',
    justification: 'machine pairing join reached through the mobile-auth public predicate as well as api-cloudflare; the join code is the credential',
  },
]);

const WS_PRE_AUTH = Object.freeze([
  {
    key: 'upgrade /api/reach/attach (reach-link bearer token)',
    type: 'upgrade /api/reach/attach',
    auth: 'public',
    csrf: 'origin-check',
    anchor: 'maybeHandleAttach(req, socket, head)',
    justification: 'reach links authenticate with their own signed bearer, not a CTM credential; an unknown link is refused 401 before the handshake',
  },
  {
    key: 'upgrade * (state-sync socket; authorized per message)',
    type: 'upgrade *',
    auth: 'public',
    csrf: 'origin-check',
    anchor: 'wss.handleUpgrade(req, socket, head, (ws) => {',
    justification: 'the socket carries no credential at upgrade (the invalid-Origin guard runs first); every message type is authorized before dispatch',
  },
  {
    key: 'message client-info (build-compatibility marking)',
    type: 'message client-info',
    auth: 'public',
    csrf: 'n/a',
    anchor: "msg.type === 'client-info') _applyClientBuildCompatibility(ws, msg)",
    justification: 'records terminal-build compatibility on the socket before the auth gate; no session state is read or written',
  },
  {
    key: 'message * (terminal-protocol compatibility gate)',
    type: 'message * (compatibility gate)',
    auth: 'public',
    csrf: 'n/a',
    anchor: '_TERMINAL_PROTOCOL_MESSAGES.has(msg.type) && !_requireCompatibleTerminalProtocol(',
    justification: 'refuses a message from an incompatible terminal build before the auth rule runs; a refusal, never a handler',
  },
]);

// --- Proxy listener surfaces (oauth-proxy.js dispatch + lib/model-proxy/legacy-relay.js) -------
//
// Pinned here with the source anchor that owns each branch; the test re-checks every anchor against
// oauth-proxy.js / lib/model-proxy/legacy-relay.js so a dispatch change fails by name instead of
// silently leaving the matrix stale.
const PROXY_SURFACES = Object.freeze([
  {
    method: '*',
    path: '/_admin/…',
    auth: 'proxy-admin-secret',
    csrf: 'token',
    anchor: "pathName.startsWith('/_admin/')",
    source: 'oauth-proxy.js',
    justification: '',
  },
  {
    method: 'POST',
    path: '/r/<alias>/v1/messages',
    auth: 'ctmw-token',
    csrf: 'token',
    anchor: "pathName.startsWith('/r/')",
    source: 'oauth-proxy.js',
  },
  {
    method: 'POST',
    path: '/r/<alias>/v1/messages/count_tokens',
    auth: 'ctmw-token',
    csrf: 'token',
    anchor: '_selectFaceModule(pathSuffix)',
    source: 'oauth-proxy.js',
  },
  {
    method: 'POST',
    path: '/r/<alias>/v1/responses',
    auth: 'ctmw-token',
    csrf: 'token',
    anchor: 'responsesFace',
    source: 'oauth-proxy.js',
  },
  {
    method: 'GET',
    path: '/_health',
    auth: 'loopback-only',
    csrf: 'n/a',
    anchor: "pathName === '/_health' || pathName === '/_status'",
    source: 'oauth-proxy.js',
    justification: '',
  },
  {
    method: 'GET',
    path: '/_status',
    auth: 'loopback-only',
    csrf: 'n/a',
    anchor: "pathName === '/_health' || pathName === '/_status'",
    source: 'oauth-proxy.js',
    justification: '',
  },
  {
    method: '*',
    path: '<legacy relay: any path not /r/, /_admin/, /_health, /_status>',
    auth: 'proxy-client-secret',
    csrf: 'origin-check',
    anchor: 'legacyAuthorityRefusal',
    source: 'lib/model-proxy/legacy-relay.js',
  },
  {
    method: '*',
    path: '/native-lead/…',
    auth: 'mtls',
    csrf: 'n/a',
    anchor: '_handleNativeAuthorizedRequest',
    source: 'oauth-proxy.js',
  },
]);

// --- Classification (derived from the real rules) ---------------------------------------------

// The one mapping from a resolved auth rule to the census's `auth` vocabulary. Documented in
// lib/security/auth-matrix.json's `authClassRules` so a reviewer can re-derive every row.
//
//   rule === null          -> 'loopback-only'  (the wall refuses every non-loopback caller with 403
//                             auth_rule_missing and admits loopback: server/parts/11-authorize-ws.js
//                             `if (!rule && auth.isLoopback) return true;`)
//   loopbackOnly + peerOwner -> 'loopback-or-peer-owner' (loopback, or a pool peer presenting the
//                             peer-control credential from any socket: lib/auth-rules/parts/01-rule.js
//                             `rule.peerOwner && hasPeerControlScope(auth)`; the flag alone is the
//                             gate — a device token / browser session on the same row is refused)
//   rule.loopbackOnly      -> 'loopback-only'  (admin/local-only rows; refused before any scope check)
//   rule.scope === 'sync'  -> 'bearer'         (machine-to-machine sync/peer credential, never a user)
//   rule.scope === 'admin' -> 'admin'          (a CTM user credential that must carry the admin scope;
//                             the passkey step-up that used to gate it was retired by design
//                             decision, so an admin row is reached by scope alone — 'plain admin')
//   anything else          -> 'session'        (a CTM user credential: device token / env token /
//                             loopback, with the row's own scope required by hasScope())
function classifyRule(rule) {
  if (!rule) return 'loopback-only';
  if (rule.loopbackOnly) return rule.peerOwner === true ? 'loopback-or-peer-owner' : 'loopback-only';
  if (rule.scope === 'sync') return 'bearer';
  if (rule.scope === 'admin') return 'admin';
  return 'session';
}

// CSRF: the origin authorizer only runs for a rule that MUTATES
// (lib/transport-security.js `authorizeRequestOrigin` → `originAllowed`), so a mutating row is
// origin-checked and a read row has nothing to check. A WS message type rides a socket whose upgrade
// was origin-checked (server/parts/27-state-sync.js:585 `rejectInvalidOriginUpgrade`), so a mutating
// WS type is reported as origin-checked through that same connection-bound check. The proxy surfaces
// carry their own token (the admin / per-spawn client secret), so they are 'token'.
function csrfForRule(rule) {
  return rule && rule.mutation ? 'origin-check' : 'n/a';
}

// A pathname that the live registry can serve for this route descriptor, used to look the route up in
// the auth rule table. An exact route is its own path; a prefix route contributes the prefix itself
// and a child path a real client would use (a catch-all prefix is only as strong as its weakest
// child); a regex route is expanded to one concrete pathname (first alternative of every group,
// minimum repetitions raised to 1), which is the same shape its registration and rule row were
// written against.
function samplePathFor(route) {
  if (route.kind === 'exact') return route.spec;
  if (route.kind === 'prefix') return route.spec;
  return regexToSamplePath(route.spec);
}

function candidatePathnames(route) {
  if (route.kind === 'exact') return [route.spec];
  if (route.kind === 'regex') return [regexToSamplePath(route.spec)];
  const base = String(route.spec).replace(/\/+$/, '');
  return [...new Set([route.spec, `${base}/probe`, `${base}/probe/sub`])];
}

// `method: '*'` means the registry answers ANY method, so the surface's barrier is the WEAKEST rule
// among the methods a client can actually send — never the (non-existent) `'*'` row, which no rule
// table ever carries and which would otherwise read as "no rule".
const PROBE_METHODS = Object.freeze(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function candidateMethods(route) {
  return route.method === '*' ? PROBE_METHODS : [route.method];
}

function ruleRank(rule) {
  if (!rule) return 4; // no row: the wall refuses every non-loopback caller (403 auth_rule_missing)
  if (rule.loopbackOnly) return 4;
  if (rule.scope === 'sync') return 3; // machine-to-machine credential only
  return 1; // a CTM user credential with the row's scope (admin scope included; the passkey step-up
  // that used to rank an admin row more weakly was retired by design decision, so nothing enforces it)
}

// The rule that governs this route surface: the weakest (most easily reached) row among every
// concrete method/path the route can serve, plus whether any of them mutates (which is what puts the
// row behind the origin authorizer). `rule` is null only when no probe matched a row at all.
//
// `mutatingRule` is the row a state-changing caller is actually evaluated against — the one the
// missing-Origin / foreign-Origin check has to name, because `rule` may be the read row of a route
// that answers more than one method.
function resolveRouteAuth(route) {
  let weakest = null;
  let mutation = false;
  let mutatingRule = null;
  for (const method of candidateMethods(route)) {
    for (const pathname of candidatePathnames(route)) {
      const rule = httpAuthRuleForMethod(method, pathname);
      if (rule && rule.mutation) {
        mutation = true;
        if (!mutatingRule) mutatingRule = rule;
      }
      const rank = ruleRank(rule);
      // On a tie, prefer a row that actually exists over the `null` (no-row) probe: both read as
      // loopback-only, but naming the declared row keeps the census honest about where the rule is.
      if (!weakest || rank < weakest.rank || (rank === weakest.rank && !weakest.rule && rule)) {
        weakest = { rank, rule };
      }
    }
  }
  const rule = weakest ? weakest.rule : null;
  return { rule, mutatingRule, mutation, auth: classifyRule(rule) };
}

function httpAuthRuleForMethod(method, pathname) {
  return require('../auth-rules.js').getHttpAuthRule(method, pathname);
}

// Every quantifier's minimum is raised to 1 (never 0): a sample path deliberately spells out the
// MOST specific pathname a route accepts, so a route like
// `^\/api\/best-of\/([^/]+)(?:\/(refresh|pick))?$` is looked up as `.../refresh` — the pathname its
// own rule rows were written for — instead of collapsing to the shorter spelling, which matches no
// row and would be misreported as loopback-only.
function readQuantifier(source, index) {
  const ch = source[index];
  if (ch === '+') return { min: 1, next: index + 1 };
  if (ch === '*') return { min: 1, next: index + 1 };
  if (ch === '?') return { min: 1, next: index + 1 };
  if (ch === '{') {
    const close = source.indexOf('}', index);
    if (close === -1) return { min: 1, next: index + 1 };
    const min = parseInt(source.slice(index + 1, close).split(',')[0], 10);
    return { min: Number.isFinite(min) ? min : 1, next: close + 1 };
  }
  return { min: 1, next: index };
}

function splitAlternatives(body) {
  // Top-level `|` only: a `|` inside a nested group or a character class is not an alternative here.
  const parts = [];
  let depth = 0;
  let current = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === '\\') { current += ch + (body[i + 1] || ''); i += 1; continue; }
    if (ch === '[') {
      const close = body.indexOf(']', i);
      current += body.slice(i, close === -1 ? body.length : close + 1);
      i = close === -1 ? body.length : close;
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === '|' && depth === 0) { parts.push(current); current = ''; continue; }
    current += ch;
  }
  parts.push(current);
  return parts;
}

function regexToSamplePath(source) {
  let s = String(source || '');
  if (s.startsWith('^')) s = s.slice(1);
  if (s.endsWith('$')) s = s.slice(0, -1);
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '\\') {
      const next = s[i + 1];
      const q = readQuantifier(s, i + 2);
      const literal = next === 'd' ? '0' : next === 'w' ? 'a' : next === 's' ? ' ' : next;
      out += literal.repeat(Math.max(1, q.min));
      i = q.next;
      continue;
    }
    if (ch === '[') {
      const close = s.indexOf(']', i);
      const cls = s.slice(i + 1, close === -1 ? s.length : close);
      const q = readQuantifier(s, close === -1 ? s.length : close + 1);
      // A hex-ish class must produce a value its own rule row will also match.
      const sample = /^[0-9a-fA-F-]+$/.test(cls) ? 'a' : 'x';
      out += sample.repeat(Math.max(1, q.min));
      i = q.next;
      continue;
    }
    if (ch === '(') {
      let depth = 0;
      let close = -1;
      for (let j = i; j < s.length; j += 1) {
        if (s[j] === '\\') { j += 1; continue; }
        if (s[j] === '(') depth += 1;
        else if (s[j] === ')') { depth -= 1; if (depth === 0) { close = j; break; } }
      }
      if (close === -1) { i += 1; continue; }
      const inner = s.slice(i + 1, close).replace(/^\?:/, '').replace(/^\?<[^>]*>/, '');
      const q = readQuantifier(s, close + 1);
      const first = splitAlternatives(inner)[0];
      out += regexToSamplePath(first).repeat(q.min);
      i = q.next;
      continue;
    }
    if (ch === '{' || ch === '}' || ch === '*' || ch === '+' || ch === '?') { i += 1; continue; }
    out += ch;
    i += 1;
  }
  return out || '/';
}

function httpApiEntry(route) {
  const preAuth = isPreAuthPhase(route.phase);
  const resolved = preAuth ? null : resolveRouteAuth(route);
  const key = `${route.phase} ${route.method} ${route.kind} ${route.spec}`;
  const auth = preAuth
    ? (API_CLOUDFLARE_JOIN_ROUTES.has(key) ? 'pairing' : 'public')
    : resolved.auth;
  const entry = {
    surface: 'http-api',
    phase: route.phase,
    group: route.group,
    method: route.method,
    kind: route.kind,
    path: route.spec,
    auth,
    csrf: preAuth ? 'n/a' : (resolved.mutation ? 'origin-check' : 'n/a'),
    revokedCredential: auth === 'public' || auth === 'pairing' ? 'n/a' : 'refuse',
  };
  if (preAuth) {
    entry.justification = PRE_AUTH_JUSTIFICATION_BY_ROUTE[key] || PRE_AUTH_JUSTIFICATIONS[route.phase];
  }
  return entry;
}

// A concrete pathname for a hand-written branch: an exact branch is its own path, a prefix branch
// contributes a real child (a catch-all prefix is only as strong as its weakest child), and a regex
// branch is spelled with the same expander the registry regexes use.
function manualSamplePath(route) {
  if (route.kind === 'exact') return route.path;
  if (route.kind === 'prefix') return `${String(route.path).replace(/\/+$/, '')}/probe`;
  return regexToSamplePath(route.path);
}

// The POST-AUTH hand-written dispatch surface. Every row is derived from the dispatcher's own source
// (lib/security/manual-dispatch-surface.js) and classified through the REAL rule table exactly like a
// registry route — so a branch with no rule row reads as `loopback-only` and lands in the gap list a
// reviewer has to look at, rather than quietly passing as `session`.
function manualHttpEntry(route) {
  const resolved = resolveRouteAuth({ method: route.method, kind: route.kind, spec: route.path });
  const entry = {
    surface: 'http-manual',
    handler: route.handler,
    method: route.method,
    kind: route.kind,
    path: route.path,
    auth: resolved.auth,
    csrf: resolved.mutation ? 'origin-check' : 'n/a',
    revokedCredential: resolved.auth === 'public' || resolved.auth === 'pairing' ? 'n/a' : 'refuse',
    line: route.line,
    anchor: route.anchor,
  };
  if (route.kind !== 'exact') entry.samplePath = manualSamplePath(route);
  if (route.note) entry.note = route.note;
  // An A4 split entry (api-prompts.js) keeps none of its branch text: the walk read the branch from a
  // linked part (lib/security/manual-dispatch-surface.js#a4LinkedPartFiles). Name that part so a
  // reviewer re-reads `line`/`anchor` in the file that actually holds them — omitted when it is the
  // dispatcher's own file, so an unsplit row is byte-identical to before.
  if (route.sourceFile && route.sourceFile !== route.file) entry.sourceFile = route.sourceFile;
  return entry;
}

// The hand-written PRE-wall handlers (server/parts/11-authorize-ws.js) and the mobile-auth public
// endpoints they dispatch. Pinned in MANUAL_PRE_AUTH / MANUAL_PRE_AUTH_HANDLERS, not derived: there is
// no `if` chain to walk before the wall — the phase is what makes them public.
const MANUAL_PRE_AUTH_HANDLERS = Object.freeze({
  'inline redirect: page request with ?token= -> Set-Cookie + 302': 'server/parts/11-authorize-ws.js#_handleHttpRequest',
  'inline redirect: dev-tunnel mobile root -> 302 /m/': 'server/parts/11-authorize-ws.js#_handleHttpRequest',
  'inline static fallback: non-/api path -> staticApi.handleStaticRequest': 'server/parts/11-authorize-ws.js#_handleHttpRequest',
  'mobile-auth public endpoint: POST /api/auth/claim/begin-passkey': 'lib/mobile-auth-api.js#handleMobileAuthApi',
  'mobile-auth public endpoint: POST /api/auth/claim/finish': 'lib/mobile-auth-api.js#handleMobileAuthApi',
  'mobile-auth public endpoint: POST /api/auth/logout-local': 'lib/mobile-auth-api.js#handleMobileAuthApi',
  'mobile-auth public endpoint: POST /api/auth/pairing-requests': 'lib/mobile-auth-api.js#handleMobileAuthApi',
  'mobile-auth public endpoint: POST /api/auth/pairing-requests/<id>/poll': 'lib/mobile-auth-api.js#handleMobileAuthApi',
  'mobile-auth public endpoint: POST /api/machine-pairing/join': 'lib/mobile-auth-api.js#handleMobileAuthApi',
});

// The identity every hand-written (`http-manual`) row is compared against: the dispatcher that owns
// the branch, then the method, then the literal/prefix/regex it matches on. A row naming a handler no
// walk and no pin produces is a stale row, and the completeness test fails on it by name.
function manualEntryKey(entry) {
  return `${entry.handler} ${entry.method} ${entry.kind} ${entry.path}`;
}

// The dispatcher sources are an INPUT (see lib/security/manual-dispatch-surface.js: lib/** may not add
// a main-thread sync read), so the caller — bin/gen-auth-matrix.js or
// tests/auth-matrix-complete.test.js, neither of them linted for one — reads them and passes them on.
function listLiveManualRoutes(manualSources) {
  return manualDispatch.enumerateManualRoutes(manualSources);
}

function manualRouteKey(route) {
  return `${route.handler} ${route.method} ${route.kind} ${route.path}`;
}

function buildMatrixEntries({ manualSources } = {}) {
  const entries = [];

  for (const route of listLiveHttpRoutes()) entries.push(httpApiEntry(route));

  for (const manual of MANUAL_PRE_AUTH) {
    entries.push({
      surface: 'http-manual',
      handler: MANUAL_PRE_AUTH_HANDLERS[manual.key],
      method: manual.method,
      path: manual.path,
      auth: manual.auth,
      csrf: manual.csrf,
      revokedCredential: manual.auth === 'public' || manual.auth === 'pairing' ? 'n/a' : 'refuse',
      justification: manual.justification,
      anchor: manual.anchor,
    });
  }

  for (const route of listLiveManualRoutes(manualSources)) entries.push(manualHttpEntry(route));

  for (const pre of WS_PRE_AUTH) {
    entries.push({
      surface: 'ws',
      type: pre.type,
      auth: pre.auth,
      csrf: pre.csrf,
      revokedCredential: pre.auth === 'public' ? 'n/a' : 'refuse',
      justification: pre.justification,
      anchor: pre.anchor,
    });
  }

  for (const type of listLiveWsTypes()) {
    const rule = wsAuthRuleForType(type);
    const auth = classifyRule(rule);
    entries.push({
      surface: 'ws',
      type,
      auth,
      csrf: csrfForRule(rule),
      revokedCredential: 'refuse',
    });
  }

  for (const proxy of PROXY_SURFACES) {
    entries.push({
      surface: 'proxy',
      method: proxy.method,
      path: proxy.path,
      auth: proxy.auth,
      csrf: proxy.csrf,
      revokedCredential: proxy.auth === 'public' ? 'n/a' : 'refuse',
    });
  }

  return entries;
}

function matrixKey(entry) {
  if (entry.surface === 'ws') return `ws ${entry.type}`;
  if (entry.surface === 'http-manual') return manualEntryKey(entry);
  return `${entry.surface} ${entry.method} ${entry.path}`;
}

// The identity the completeness test compares against the live registry: a registry route is
// `${phase} ${METHOD} ${kind} ${spec}`, a WS type is its bare type.
function liveHttpRouteKey(route) {
  return `${route.phase} ${route.method} ${route.kind} ${route.spec}`;
}

module.exports = {
  CTM_ROOT,
  REPO_ROOT,
  PRE_AUTH_PHASES,
  POST_AUTH_PHASES,
  PRE_AUTH_JUSTIFICATIONS,
  MANUAL_PRE_AUTH,
  MANUAL_PRE_AUTH_HANDLERS,
  WS_PRE_AUTH,
  PROXY_SURFACES,
  MANUAL_DISPATCHERS: manualDispatch.MANUAL_DISPATCHERS,
  a4LinkedPartFiles: manualDispatch.a4LinkedPartFiles,
  isPreAuthPhase,
  listLiveHttpRoutes,
  listLiveWsTypes,
  listLiveManualRoutes,
  manualEntryKey,
  manualRouteKey,
  manualSamplePath,
  httpAuthRuleForEntry,
  wsAuthRuleForType,
  classifyRule,
  csrfForRule,
  samplePathFor,
  candidatePathnames,
  candidateMethods,
  resolveRouteAuth,
  regexToSamplePath,
  buildMatrixEntries,
  matrixKey,
  liveHttpRouteKey,
};
