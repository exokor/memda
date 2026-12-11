'use strict';

// @test-inputs: ../lib/api/*.js ../lib/api-router.js ../lib/ws/*.js ../lib/ws-router.js ../lib/auth-rules.js ../lib/auth-rules/init/*.js ../lib/auth-rules/parts/*.js ../lib/mobile-auth-api.js ../lib/reach-links.js ../server/parts/11-authorize-ws.js ../server/init/08.js ../server/init/11.js ../server/parts/27-state-sync.js ../../../tools/generate-route-golden.js ../../../tools/generate-ws-golden.js
//
// The declaration above is load-bearing: this test reads the route registry through
// tools/generate-route-golden.js#buildTable() and tools/generate-ws-golden.js#buildRegistryList()
// (both load lib/api/*.js and lib/ws/*.js through dynamic, computed specifiers), so the static
// require graph cannot see those files. Without the declaration a phase change in any route owner
// would neither select this test in the gate nor change its result-cache digest.

// Pre-auth route coverage.
//
// The server answers a set of requests BEFORE it asks for a CTM credential
// (`_authorizeHttpRequest`, server/parts/11-authorize-ws.js:848) or a per-message WS credential
// (`_authorizeWsMessage`, server/parts/11-authorize-ws.js:612). That surface is where the hole lived:
// `GET /api/storage/shadow-stats` was registered in the pre-auth `api-cloudflare` phase
// (lib/api/access.js:130) and its handler carries no credential check of its own, so it answered
// without any CTM credential (only the Cloudflare-Access gate, a no-op when not behind Cloudflare).
//
// This test enumerates the whole pre-auth surface as THREE lists — the API registry routes whose
// phase is dispatched before the wall, the hand-written HTTP handlers before the wall, and the WS
// upgrade paths / message types touched before WS authorization — and fails if any live entry is
// not named in PRE_AUTH_PUBLIC (with a reason), or if a pinned entry is no longer live. Adding a
// pre-auth route therefore means editing this list on purpose.
//
// The API list is enumerated from the LIVE registry (lib/api-router.js + every lib/api/*.js
// module's register()), never by grepping source text. The HTTP dispatcher facts (which phases run
// before the wall) are derived from the composed logical server source (tools/logical-source.js via
// tests/helpers/source-slice.js), which is what the vista survives a re-split; identifiers there
// appear in the pre-split form (no `S.` prefix).

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const CTM_ROOT = path.resolve(__dirname, '..');

// ---------------------------------------------------------------------------------------------
// PRE_AUTH_PUBLIC: every request the server answers without a CTM credential, with the reason.
// ---------------------------------------------------------------------------------------------
const PRE_AUTH_PUBLIC = {
  // (1) API registry: lib/api/*.js routes whose registered `phase` is dispatched before
  //     `_authorizeHttpRequest` in server/parts/11-authorize-ws.js. Key = `${phase} ${method}
  //     ${kind} ${spec}`.
  api: [
    // /livez, /readyz — process liveness/readiness probes (server/parts/11-authorize-ws.js:792).
    // A probe runs before any credential exists and must never be able to answer for user data.
    { key: 'liveness GET exact /livez', why: 'process liveness probe: launchd/container health check runs before any credential exists' },
    { key: 'liveness GET exact /readyz', why: 'process readiness probe: same contract as /livez, no state exposed' },

    // /v1/logs, /api/otlp/v1/logs, /hook/** — agent telemetry + provider hook ingestion
    // (server/parts/11-authorize-ws.js:822). These are localhost-only route owners (see the
    // handler in lib/api/ingress.js) that must work for third-party agents that hold no CTM token.
    { key: 'ingest POST exact /v1/logs', why: 'agent log ingest: loopback-only owner; caller is a provider/agent process with no CTM credential' },
    { key: 'ingest POST exact /api/otlp/v1/logs', why: 'OTLP log ingest: same loopback-only owner as /v1/logs' },
    { key: 'ingest POST prefix /hook/', why: 'provider-hook catch-all: loopback-only owner; unauthenticated by design (unknown provider)' },
    { key: 'ingest POST prefix /hook/claude/', why: 'Claude Code hook ingest: loopback-only owner, called by the CLI on every tool event' },
    { key: 'ingest POST exact /hook/codex/stop', why: 'Codex Stop hook: loopback-only owner, called by the CLI' },
    { key: 'ingest POST exact /hook/codex/pre-tool-use', why: 'Codex PreToolUse hook: loopback-only owner, called by the CLI on every tool call' },
    { key: 'ingest POST prefix /hook/gemini/', why: 'Gemini hook ingest: loopback-only owner, called by the CLI' },
    { key: 'ingest POST prefix /hook/opencode/', why: 'opencode hook ingest: loopback-only owner, called by the CLI' },
    { key: 'ingest POST prefix /hook/cursor/', why: 'Cursor hook ingest: loopback-only owner, called by the CLI' },

    // api-cloudflare — dispatched right after the Cloudflare-Access gate
    // (server/parts/11-authorize-ws.js:826-827), i.e. with NO CTM credential. Each of these is a
    // public pairing/bootstrap surface: the caller cannot hold a CTM token yet.
    { key: 'api-cloudflare POST exact /api/machine-pairing/join', why: 'machine pairing join: the unpaired machine has no token yet; the join code is the credential' },
    { key: 'api-cloudflare GET exact /api/machine-pairing/identity', why: 'machine pairing identity: answered before pairing completes, same bootstrap surface as join' },
    { key: 'api-cloudflare POST exact /api/machine-pairing/lan-key-proof', why: 'machine pairing lan key proof: unauthenticated by design: answers only an Ed25519 signature over public values (instance id, caller nonce, own LAN SPKI); carries no secret' },
    { key: 'api-cloudflare GET exact /api/auth/owner/status', why: 'owner-auth status: the login page must learn whether owner auth is configured before it can authenticate' },
    { key: 'api-cloudflare GET exact /api/auth/microsoft/start', why: 'Microsoft owner OAuth entry: browser navigation, redirects to the IdP; credential is the IdP cookie' },
    { key: 'api-cloudflare GET exact /api/auth/microsoft/callback', why: 'Microsoft owner OAuth callback: IdP redirect target, carries its own signed state' },
    { key: 'api-cloudflare POST exact /api/reach/join', why: 'reach-link join: redeems a signed reach link; the link itself is the credential' },
    // The
    // reverse-join request and its single-use poll, dispatched pre-wall by lib/api/machine-pairing-requests.js
    // exactly like the phone lane's POST /api/auth/pairing-requests. An outbound-only M holds no CTM token
    // of C yet; the single-use 32-byte poll secret (never carried in the create request) is its credential,
    // and the store adds a 5-per-10-minute source bucket.
    { key: 'api-cloudflare POST exact /api/machine-pairing/requests', why: 'reverse-join request: an outbound-only machine that cannot be dialled asks to join the pool, holding no token yet; carries its member key and compare code but no credential' },
    { key: 'api-cloudflare POST regex ^\\/api\\/machine-pairing\\/requests\\/([^/]+)\\/poll$', why: 'reverse-join poll: the requester proves the single-use poll secret minted by the request; the one approved poll yields the pool grant' },

    // static — dispatched on the NON-/api path tail (server/parts/11-authorize-ws.js:861), i.e.
    // paths that never enter the API branch and so never reach `_authorizeHttpRequest` (825-851).
    // These are the boot snapshot of the public bundle; they carry no data.
    { key: 'static * exact /', why: 'boot HTML bundle for the local UI: static asset, no data, must load before any login' },
    { key: 'static * exact /index.html', why: 'boot HTML bundle (explicit name): same as /' },
    { key: 'static * exact /m/', why: 'mobile boot HTML: static asset, no data' },
    { key: 'static * exact /m', why: 'mobile boot HTML (no trailing slash): same as /m/' },
    { key: 'static * exact /m/index.html', why: 'mobile boot HTML (explicit name): same as /m/' },
    { key: 'static * exact /m/claim', why: 'mobile claim page: static asset; the claim itself is a public mobile-auth endpoint (see manualHttp)' },
    { key: 'static * exact /m/claim.html', why: 'mobile claim page (explicit name): same as /m/claim' },
    { key: 'static * exact /m/sw.js', why: 'mobile service worker: static asset, required for offline shell' },
  ],

  // (2) Hand-written HTTP handlers that answer before `_authorizeHttpRequest` without going
  //     through the registry. Keys for the mobile-auth rows are
  //     `mobile-auth public endpoint: <METHOD> <path>` (derived from the live predicate
  //     lib/mobile-auth-api.js#isMobileAuthPublicEndpoint); the rest are inline handlers, pinned
  //     here with the file:line of the code that answers them.
  manualHttp: [
    // Inline: server/parts/11-authorize-ws.js:795-818. A page request (never an /api/ path) whose
    // URL carries ?token= mints the legacy loopback-only `ctm_token` cookie and 302s to the clean
    // URL. Only reachable with the shared legacy token (compared at :797) and the cookie is only
    // minted for loopback callers (:813) — no data is served here, it redirects.
    { key: 'inline redirect: page request with ?token= -> Set-Cookie + 302', why: 'mints the loopback-only legacy cookie (loopback, constant-time compare) or strips a remote token, then redirects to the clean URL; non-/api path, serves no data', anchor: '_redirectLegacyToken(req, res, url)' },
    // Inline: server/parts/11-authorize-ws.js:853-860. A dev-tunnel request for `/` from a mobile
    // browser UA is 302'd to /m/ before the static tail runs; it serves no data.
    { key: 'inline redirect: dev-tunnel mobile root -> 302 /m/', why: 'sends a mobile browser on a tunnel to the mobile shell; static redirect, serves no data', anchor: 'shouldRedirectDevTunnelRootToMobile(req, url)' },
    // Inline: server/parts/11-authorize-ws.js:862. The static-asset fallback for every non-/api
    // path that the `static` phase (861) did not match — the public bundle + embedded assets.
    { key: 'inline static fallback: non-/api path -> staticApi.handleStaticRequest', why: 'public boot bundle + embedded assets for non-/api paths; the API branch above it requires auth', anchor: 'staticApi.handleStaticRequest(req, res, url);' },
    // Derived: lib/mobile-auth-api.js:20-27 isMobileAuthPublicEndpoint — the pairing/claim
    // endpoints a device must reach BEFORE it has a token (they are what mints the token). The
    // test derives the CLAIM_PUBLIC_ENDPOINTS rows from that module's source and re-checks every
    // row against the live predicate, so a new row here fails this test.
    { key: 'mobile-auth public endpoint: POST /api/auth/claim/begin-passkey', why: 'device claim bootstrap: caller has no token yet' },
    { key: 'mobile-auth public endpoint: POST /api/auth/claim/finish', why: 'device claim completion: caller has no token yet' },
    { key: 'mobile-auth public endpoint: POST /api/auth/logout-local', why: 'local logout: callable with an expired/absent credential so a device can clear itself' },
    { key: 'mobile-auth public endpoint: POST /api/auth/pairing-requests', why: 'pairing request: caller is unpaired, the pairing code is the credential' },
    { key: 'mobile-auth public endpoint: POST /api/auth/pairing-requests/<id>/poll', why: 'pairing poll: unpaired caller long-polls its own request id (the id is the capability)' },
  ],

  // (3) WS: upgrade paths and message handling reached before `_authorizeWsMessage`
  //     (server/parts/11-authorize-ws.js:612).
  ws: [
    // lib/reach-links.js:42 ATTACH_PATH (+ its own bearer check, :487). A reach link is authorized
    // by the signed link, never by a CTM credential, so this upgrade is deliberately outside the
    // CTM auth wall.
    { key: 'upgrade /api/reach/attach (reach-link bearer token)', why: 'reach links authenticate with their own signed bearer, not a CTM credential; refused 401 before the handshake when the link is unknown', anchor: 'maybeHandleAttach(req, socket, head)' },
    // server/parts/27-state-sync.js:583-605 — every other upgrade becomes a state-sync socket
    // with NO credential at upgrade time; each message is authorized per type by
    // `_authorizeWsMessage` before `wsRouter.dispatchWs` (verified by the ordering assertion).
    { key: 'upgrade * (state-sync socket; authorized per message)', why: 'the socket carries no credential at upgrade; every message type is authorized before dispatch', anchor: 'wss.handleUpgrade(req, socket, head, (ws) => {' },
    // server/init/08.js:533 — build-compatibility marking runs before the per-type auth rule (it
    // must, so a same-tick client-info/attach race cannot drop a compatible attach). It records
    // client metadata on the socket and answers nothing.
    { key: 'message client-info (build-compatibility marking)', why: 'records terminal-build compatibility on the socket before the auth gate; no session state is read or written', anchor: 'msg.type === \'client-info\') _applyClientBuildCompatibility(ws, msg)' },
    // server/init/08.js:536 — the terminal-protocol compatibility gate can refuse a message before
    // its auth rule runs. It is a compatibility refusal, not an authorized action.
    { key: 'message * (terminal-protocol compatibility gate)', why: 'refuses a message from an incompatible terminal build before the auth rule runs; a refusal, never a handler', anchor: '_TERMINAL_PROTOCOL_MESSAGES.has(msg.type) && !_requireCompatibleTerminalProtocol(' },
  ],
};

// ---------------------------------------------------------------------------------------------
// Dispatcher facts, read from the code (never assumed).
// ---------------------------------------------------------------------------------------------
let _logicalServer = null;
function logicalServerSource() {
  if (_logicalServer === null) {
    // Lazy: the composed source is large, and the anti-brittleness reader is the one the split
    // plan mandates for a server.js-derived assertion. The entry is named with path.join(__dirname,
    // ...) rather than a project-literal spelling (tools/layout-literal-lint.js).
    _logicalServer = require('./helpers/source-slice').readLogicalSource(path.join(__dirname, '..', 'server.js'));
  }
  return _logicalServer;
}

function functionBody(source, startPattern) {
  const match = startPattern.exec(source);
  assert.ok(match, `dispatcher source not found: ${startPattern}`);
  const open = source.indexOf('{', match.index);
  assert.ok(open >= 0, `no opening brace after ${startPattern}`);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(open, i + 1);
    }
  }
  throw new Error(`unbalanced braces extracting ${startPattern}`);
}

function phaseDispatchSites(body) {
  const re = /\{\s*phase:\s*'([^']+)'\s*\}/g;
  const sites = [];
  let m;
  while ((m = re.exec(body))) sites.push({ phase: m[1], index: m.index });
  return sites;
}

let _dispatchFacts = null;
function dispatchFacts() {
  if (_dispatchFacts) return _dispatchFacts;
  const httpHandler = functionBody(logicalServerSource(), /^async function _handleHttpRequest\(/m);
  const authorized = functionBody(logicalServerSource(), /^async function _dispatchAuthorizedApiRequest\(/m);
  const authIndex = httpHandler.indexOf('await _authorizeHttpRequest(');
  assert.ok(authIndex > 0, '_handleHttpRequest no longer calls _authorizeHttpRequest');
  const sites = phaseDispatchSites(httpHandler);
  _dispatchFacts = {
    httpHandler,
    authorized,
    authIndex,
    beforeAuth: sites.filter((s) => s.index < authIndex).map((s) => s.phase),
    afterAuth: sites.filter((s) => s.index > authIndex).map((s) => s.phase),
    authorizedPhases: phaseDispatchSites(authorized).map((s) => s.phase),
  };
  return _dispatchFacts;
}

// Every phase the router can be dispatched in, classified by whether the credential check runs
// first. A phase this test has never seen fails the classification test below.
const PRE_AUTH_PHASES = ['liveness', 'ingest', 'api-cloudflare', 'static'];
const POST_AUTH_PHASES = ['api', 'api-authorized-early'];

let _liveRoutes = null;
function liveApiRoutes() {
  if (_liveRoutes) return _liveRoutes;
  // The registry singleton, reached by the path.join(__dirname, ...) form that
  // tools/dynamic-require-lint.js counts as a KNOWN specifier and tools/classify-test-tier.js does not
  // read as an integration signal (a `tests/` file must not spell `require('../lib/api-router')` —
  // see tests/landing-owner-merge-route.test.js:92-99).
  const apiRouter = require(path.join(__dirname, '..', 'lib', 'api-router.js'));
  // tools/generate-route-golden.js is the repo's own loader for this: buildTable() requires every
  // lib/api/*.js and runs its `register()` (its dynamic sites are declared in
  // tests/dynamic-requires.json), registering into the singleton required above.
  require('../../../tools/generate-route-golden.js').buildTable();
  _liveRoutes = apiRouter.listRegisteredRoutes().map((route) => ({
    // listRegisteredRoutes() omits `phase` for routes in the default 'api' phase.
    phase: route.phase || 'api',
    method: route.method,
    kind: route.kind,
    spec: route.spec,
    group: route.group,
  }));
  return _liveRoutes;
}

let _liveWsTypes = null;
function liveWsTypes() {
  if (_liveWsTypes) return _liveWsTypes;
  // Same seam on the WS side: tools/generate-ws-golden.js#buildRegistryList() requires lib/ws-router.js
  // plus every lib/ws/*.js and runs its `register()`.
  _liveWsTypes = require('../../../tools/generate-ws-golden.js').buildRegistryList();
  return _liveWsTypes;
}

function routeKey(route) {
  return `${route.phase} ${route.method} ${route.kind} ${route.spec}`;
}

function pinnedKeys(entries) {
  return entries.map((entry) => entry.key);
}

// ---------------------------------------------------------------------------------------------

test('the pre-auth surface is not empty (the inventory is actually reading the registry)', () => {
  const routes = liveApiRoutes();
  assert.ok(routes.length > 100, `expected the live registry to be fully enumerated, got ${routes.length}`);
  const pre = routes.filter((r) => PRE_AUTH_PHASES.includes(r.phase));
  assert.ok(pre.length > 0, 'no route registered in a pre-auth phase — the phase names changed');
  assert.ok(pre.some((r) => r.spec === '/livez'), 'the liveness phase is missing from the enumeration');
});

test('dispatcher: the phases dispatched before the HTTP auth wall are exactly the pinned ones', () => {
  const facts = dispatchFacts();
  // Derived from _handleHttpRequest itself, so a new `{ phase: 'x' }` dispatch added before the
  // wall fails here instead of silently widening the pre-auth surface.
  assert.deepEqual(facts.beforeAuth, ['liveness', 'ingest', 'api-cloudflare'],
    'a router phase is dispatched before _authorizeHttpRequest that this inventory does not classify');
  // `static` is dispatched after the auth call LEXICALLY, but on the non-/api tail: the auth call
  // and the whole API branch live inside `if (staticApi.isApiPath(url.pathname)) {`, so a
  // static-phase path skips auth entirely. Proven below against the live isApiPath predicate.
  assert.deepEqual(facts.afterAuth, ['static'],
    'a router phase is dispatched after the auth call that this inventory does not classify');
  const apiBranch = facts.httpHandler.indexOf('if (staticApi.isApiPath(url.pathname)) {');
  assert.ok(apiBranch >= 0 && apiBranch < facts.authIndex,
    'the API branch guard must precede the auth call, so non-/api paths never reach it');
  const staticApi = require('../lib/api/static');
  assert.equal(staticApi.isApiPath('/api/storage/shadow-stats'), true,
    'the /api branch guard must claim API paths (they go through auth)');
  for (const route of liveApiRoutes().filter((r) => r.phase === 'static')) {
    assert.equal(staticApi.isApiPath(route.spec), false,
      `static-phase route ${route.spec} is claimed by the /api branch and would hit the auth wall`);
  }
  // The default `api` phase and `api-authorized-early` are both dispatched by
  // _dispatchAuthorizedApiRequest, which is only called after the wall (server/parts/
  // 11-authorize-ws.js:848-849). Nothing else may reach the registry post-auth.
  assert.ok(facts.authorizedPhases.includes('api-authorized-early'),
    'api-authorized-early is dispatched by _dispatchAuthorizedApiRequest');
  assert.ok(facts.httpHandler.includes('_dispatchAuthorizedApiRequest(req, res, url)'),
    'the authorized dispatcher is called after the wall');
});

test('API registry: every route dispatched before the HTTP auth wall is in PRE_AUTH_PUBLIC.api', () => {
  const routes = liveApiRoutes();
  const unknownPhases = [...new Set(routes.map((r) => r.phase))]
    .filter((phase) => !PRE_AUTH_PHASES.includes(phase) && !POST_AUTH_PHASES.includes(phase));
  assert.deepEqual(unknownPhases, [],
    `route phase(s) this inventory does not classify: ${unknownPhases.join(', ')} — add to PRE_AUTH_PUBLIC or POST_AUTH_PHASES on purpose`);

  const livePreAuth = routes.filter((r) => PRE_AUTH_PHASES.includes(r.phase));
  const pinned = new Set(pinnedKeys(PRE_AUTH_PUBLIC.api));
  const missing = livePreAuth.map(routeKey).filter((key) => !pinned.has(key));
  assert.deepEqual(missing, [],
    `pre-auth API routes missing from PRE_AUTH_PUBLIC.api: ${missing.join(' | ')}`);

  const liveKeys = new Set(livePreAuth.map(routeKey));
  const stale = pinnedKeys(PRE_AUTH_PUBLIC.api).filter((key) => !liveKeys.has(key));
  assert.deepEqual(stale, [],
    `PRE_AUTH_PUBLIC.api entries that are no longer registered pre-auth: ${stale.join(' | ')}`);

  for (const entry of PRE_AUTH_PUBLIC.api) {
    assert.ok(entry.why && entry.why.length > 24, `PRE_AUTH_PUBLIC.api entry ${entry.key} needs a reason`);
  }
  // Named pin for the route itself: it must be answered after the wall, in a phase
  // `_authorizeHttpRequest` has already run for.
  const shadow = routes.find((r) => r.spec === '/api/storage/shadow-stats');
  assert.ok(shadow, 'GET /api/storage/shadow-stats is no longer registered at all');
  assert.equal(PRE_AUTH_PHASES.includes(shadow.phase), false,
    `GET /api/storage/shadow-stats must not be dispatched before the HTTP auth wall (phase: ${shadow.phase})`);
  assert.ok(POST_AUTH_PHASES.includes(shadow.phase),
    `GET /api/storage/shadow-stats must be in a post-auth phase, got ${shadow.phase}`);
});

test('manual HTTP handlers before the wall are enumerated and still live', () => {
  const { httpHandler, authIndex } = dispatchFacts();
  for (const entry of PRE_AUTH_PUBLIC.manualHttp) {
    assert.ok(entry.why && entry.why.length > 24, `PRE_AUTH_PUBLIC.manualHttp entry ${entry.key} needs a reason`);
    if (entry.anchor) {
      assert.ok(httpHandler.includes(entry.anchor),
        `manual HTTP handler ${entry.key} is no longer present in _handleHttpRequest (anchor: ${entry.anchor})`);
    }
  }

  // The mobile-auth public rows are re-checked against the LIVE predicate, and the pinned set must
  // cover the CLAIM_PUBLIC_ENDPOINTS table read from lib/mobile-auth-api.js — a new row there
  // fails this test until it is added to PRE_AUTH_PUBLIC.manualHttp.
  const { isMobileAuthPublicEndpoint } = require('../lib/mobile-auth-api');
  const claimTable = claimPublicEndpointsFromSource();
  assert.ok(claimTable.length >= 3, 'CLAIM_PUBLIC_ENDPOINTS table not found in lib/mobile-auth-api.js');
  const pinnedMobile = PRE_AUTH_PUBLIC.manualHttp
    .filter((entry) => entry.key.startsWith('mobile-auth public endpoint: '))
    .map((entry) => entry.key.slice('mobile-auth public endpoint: '.length));
  for (const row of claimTable) {
    assert.ok(pinnedMobile.includes(row), `mobile-auth public endpoint ${row} (CLAIM_PUBLIC_ENDPOINTS) is missing from PRE_AUTH_PUBLIC.manualHttp`);
  }
  for (const row of pinnedMobile) {
    const [method, ...rest] = row.split(' ');
    const pathname = row.includes('<id>') ? rest.join(' ').replace('<id>', 'abc123') : rest.join(' ');
    assert.equal(isMobileAuthPublicEndpoint(method, pathname), true,
      `${row} is pinned as public but isMobileAuthPublicEndpoint says otherwise`);
  }
  // Negative controls: the predicate must not answer true for everything.
  for (const [method, pathname] of [
    ['GET', '/api/auth/me'],
    ['GET', '/api/auth/pairing-requests'],
    ['POST', '/api/auth/pairing-requests/abc123'],
    ['POST', '/api/auth/pairing-requests/abc123/poll/extra'],
    ['GET', '/api/storage/shadow-stats'],
  ]) {
    assert.equal(isMobileAuthPublicEndpoint(method, pathname), false,
      `positive control leaked: ${method} ${pathname} must not be a public mobile-auth endpoint`);
  }
  // The mobile public branch itself runs before the wall.
  const mobileBranch = httpHandler.indexOf('isMobileAuthPublicEndpoint(req.method, url.pathname)');
  assert.ok(mobileBranch > 0 && mobileBranch < authIndex,
    'the mobile-auth public branch must run before _authorizeHttpRequest');
});

test('WS: upgrade paths and pre-auth message handling are enumerated', () => {
  const src = logicalServerSource();
  const reachLinks = require('../lib/reach-links');
  for (const entry of PRE_AUTH_PUBLIC.ws) {
    assert.ok(entry.why && entry.why.length > 24, `PRE_AUTH_PUBLIC.ws entry ${entry.key} needs a reason`);
    assert.ok(src.includes(entry.anchor), `WS pre-auth path ${entry.key} anchor not found: ${entry.anchor}`);
  }
  // The reach upgrade path is the module's own constant, so renaming it fails here.
  assert.ok(PRE_AUTH_PUBLIC.ws.some((entry) => entry.key.includes(reachLinks.ATTACH_PATH)),
    `the reach attach upgrade (${reachLinks.ATTACH_PATH}) is missing from PRE_AUTH_PUBLIC.ws`);

  // Ordering: the two pre-auth effects precede the per-message authorization call, which precedes
  // every registry dispatch. If this order flips, a WS type would be dispatched authoritatively
  // without its rule ever running.
  const clientInfo = src.indexOf("msg.type === 'client-info') _applyClientBuildCompatibility(ws, msg)");
  const protocolGate = src.indexOf('_TERMINAL_PROTOCOL_MESSAGES.has(msg.type) && !_requireCompatibleTerminalProtocol(');
  const wsAuth = src.indexOf('_authorizeWsMessage(ws, msg.type');
  const wsDispatch = src.indexOf('wsRouter.dispatchWs(_wsCtx, msg)');
  assert.ok(clientInfo > 0 && protocolGate > 0 && wsAuth > 0 && wsDispatch > 0, 'WS dispatch anchors not found');
  assert.ok(clientInfo < wsAuth, 'client-info marking must run before the per-type auth rule');
  assert.ok(protocolGate < wsAuth, 'the terminal-protocol gate must run before the per-type auth rule');
  assert.ok(wsAuth < wsDispatch, 'every registry WS dispatch must follow _authorizeWsMessage');

  // The terminal-protocol set is the one that gates before auth — pin two of its members so the
  // anchor cannot drift onto a different set.
  const protocolSet = /_TERMINAL_PROTOCOL_MESSAGES = new Set\(\[([\s\S]*?)\]\)/.exec(src);
  assert.ok(protocolSet, 'S._TERMINAL_PROTOCOL_MESSAGES literal not found');
  const members = [...protocolSet[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.ok(members.includes('create') && members.includes('input'),
    `unexpected terminal-protocol gate members: ${members.join(', ')}`);

  // lib/ws-router.js: the pre-dispatch hooks run inside dispatchWs, i.e. AFTER authorization —
  // a hook is never an authorization bypass.
  const wsRouterSrc = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'ws-router.js'), 'utf8');
  const dispatchWsBody = functionBody(wsRouterSrc, /^async function dispatchWs\(ctx, msg\) \{/m);
  assert.ok(dispatchWsBody.indexOf('runWsPreDispatchHooks(ctx, msg)') >= 0,
    'dispatchWs must run its pre-dispatch hooks inside the post-auth dispatch');
});

test('WS registry: every dispatched message type has an auth rule (none relies on the loopback fallback)', () => {
  const types = liveWsTypes();
  assert.ok(types.length > 30, `expected the WS registry to be enumerated, got ${types.length}`);
  const rules = new Set(require('../lib/auth-rules').listWsAuthRules().map((rule) => rule.type));
  const unruled = types.filter((type) => !rules.has(type));
  // A type with no rule is allowed outright on a loopback socket
  // (server/parts/11-authorize-ws.js:558 `if (!rule && auth.isLoopback) return true;`), so an
  // unregistered type would be an unauthenticated action on the local UI.
  assert.deepEqual(unruled, [],
    `WS types dispatched without an auth rule (loopback fallback would authorize them): ${unruled.join(', ')}`);
});

// CLAIM_PUBLIC_ENDPOINTS is not exported; each row is a `'METHOD /path'` string in the table
// literal (lib/mobile-auth-api.js:7-11). Reading the table keeps a new row from slipping past the
// pinned list above.
function claimPublicEndpointsFromSource() {
  const src = fs.readFileSync(path.join(CTM_ROOT, 'lib', 'mobile-auth-api.js'), 'utf8');
  const block = /const CLAIM_PUBLIC_ENDPOINTS = new Set\(\[([\s\S]*?)\]\)/.exec(src);
  if (!block) return [];
  return [...block[1].matchAll(/'([A-Z]+ \/api\/[^']*)'/g)].map((m) => m[1]);
}
