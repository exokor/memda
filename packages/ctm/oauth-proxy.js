'use strict';

/**
 * Local OAuth → Anthropic API proxy for Memda.
 *
 * Listens on 127.0.0.1:OAUTH_PROXY_PORT (default 3459) and accepts standard
 * Anthropic API requests. On each request:
 *   1. Reads the user's Claude.ai OAuth access token by trying, in order:
 *      a. ANTHROPIC_API_KEY env if it starts with "sk-ant-oat"
 *      b. ANTHROPIC_AUTH_TOKEN env if it starts with "sk-ant-oat"
 *      c. macOS Keychain entry "Claude Code-credentials" (where
 *         `claude auth login` stores it). The OS prompts the user for
 *         keychain access on first read; "Always Allow" suppresses
 *         future prompts. That OS dialog IS the user consenting to
 *         this proxy reading the credential.
 *   2. Forwards the request to api.anthropic.com with:
 *        Authorization: Bearer <oauth_access_token>
 *        anthropic-beta: <oauth-beta-header>
 *      The beta header tells the API to accept the user-scoped OAuth
 *      Bearer (instead of an x-api-key). Token usage bills against the
 *      user's claude.ai subscription. NO key minting — works for users
 *      regardless of org admin privileges.
 *
 * What this is NOT:
 *   - Not a public service. Bound to 127.0.0.1 only.
 *   - Not authenticated beyond loopback (anything on this host can use it —
 *     same threat model as a local dev API key file).
 *   - Not officially supported by Anthropic. Same gray-area space as
 *     Claude Code's own OAuth flow; may break on TOS changes.
 *
 * Run: `node oauth-proxy.js`  (env: OAUTH_PROXY_PORT, OAUTH_PROXY_HOST)
 *
 * This file also serves as a route-table proxy: everything above (legacy OAuth passthrough
 * for any request NOT under /r/<alias>/... and NOT under /_admin/...) is unchanged
 * byte-for-byte. New surface, dispatched per-route by `upstream_apis`:
 *   - POST /r/<alias>/v1/messages[/count_tokens]  -> lib/model-proxy/anthropic-face.js
 *   - POST /r/<alias>/v1/responses                -> lib/model-proxy/responses-face.js
 *   - POST /_admin/routes|tokens[/extend]|DELETE /_admin/tokens -> route table + tokens
 *     (lib/model-proxy/{routes,tokens}.js), authenticated by header
 *     X-CTM-Proxy-Admin: <secret read from this process's stdin at start, one line>.
 *   - GET  /_admin/routes/<alias>/probe?timeoutMs=N -> reachability probe using the
 *     route's own caPem/headers -- the proxy is the only process holding
 *     a route's private-CA material, so a caller's own readiness probe against the
 *     redacted provider feed can never TLS-verify a private-CA upstream itself.
 *   - GET  /_health now also reports { routes, aborted_streams }.
 * Binds 127.0.0.1 only; refuses to start (exit 78) on any other host.
 */

const crypto = require('node:crypto');
const http = require('node:http');
const path = require('node:path');

const { effectiveOutputCap } = require('./lib/model-proxy/output-cap');
const { budgetRefusalResponse } = require('./lib/model-proxy/budget-response');
const { applyWorkerFinalization, minimumOutputForRequest } = require('./lib/model-proxy/worker-finalization');
const routes = require('./lib/model-proxy/routes');
const tokens = require('./lib/model-proxy/tokens');
const { handleLeadTokenRegistration: _handleLeadTokenRegistration } = require('./lib/model-proxy/lead-token-admin');
const leadWorkerPicks = require('./lib/model-proxy/lead-worker-picks');
const anthropicFace = require('./lib/model-proxy/anthropic-face');
const responsesFace = require('./lib/model-proxy/responses-face');
const upstreamHttp = require('./lib/model-proxy/upstream-http');
const generationProbe = require('./lib/model-proxy/generation-probe');
const nativeEndpoint = require('./lib/native-lead-endpoint');
const nativeForwarder = require('./lib/model-proxy/native-claude-forwarder');
const { createNativeLeadListener, wrapHttpServerClose } = require('./lib/model-proxy/native-lead-listener');
const { getDataDir } = require('./lib/data-dir');
// The per-request usage writer for
// a dsh lead token. ACP carries no token counts, so the proxy appends one contract row per completed
// request to <dataDir>/dsh-usage/<ctmSessionId>.jsonl.
const { appendDshUsageRow } = require('./lib/acp/dsh-usage-log');
const { validateLeadWorkerTarget, safeRefusalReason } = require('./lib/model-proxy/lead-request-validation');
// The decision AND the body
// rewrite that keep a review-refusal 400 away from a native lead (declined, served on its native model).
const { applyReviewSwapDecline } = require('./lib/model-proxy/review-swap-decline');
const { buildCodexModelsResponse } = require('./lib/harness-model-profile');
const { normalizeHistoricalAdditionalTools } = require('./lib/model-proxy/historical-tool-declarations');
const legacyRelay = require('./lib/model-proxy/legacy-relay');
const streamAccountingMod = require('./lib/model-proxy/stream-accounting');
const instanceRecord = require('./lib/model-proxy/proxy-instance-record');
const handoff = require('./lib/model-proxy/handoff');
const {
  unsupportedSafeguards, logReviewDiagnostic, requestClassFromHeaders, serverReviewAsked,
} = require('./lib/model-proxy/auto-mode-review');
const {
  refusalEntry, clientVersion, scopeVerification, warnIfUnverified,
} = require('./lib/model-proxy/refusal-scope');
// The shared loopback authority check (packages/shared/request-provenance.js). The admin channel is
// loopback-only by bind, but a DNS-rebinding page or a proxied request can still reach 127.0.0.1, so
// the same provenance test the rest of CTM uses for its local-only surfaces is applied here too.
const { isLoopbackRequest } = require('@memda/shared/request-provenance');

const PORT = parseInt(process.env.OAUTH_PROXY_PORT || '3459', 10);
const HOST = '127.0.0.1';

// The named error: a caller of start({host}) or the CLI entry point asking for
// anything but loopback gets this, never a silent listen() failure later.
const EBIND_NOT_LOOPBACK = 'EBIND_NOT_LOOPBACK';

// Process-wide diagnostic counter only (never identity, authority or transport): every request's
// `_health` answer reports it, and it is intentionally NOT per-instance.
let _abortedStreams = 0;

// The context of the server this process started. Read only by the CLI's SIGTERM handler (bottom of
// this file) — an embedded caller installs no such handler, so nothing else can observe it.
let _cliExitTarget = null;

// ── per-instance context ───────────────────────────────────────────
//
// Every start() captures its OWN immutable context: the admin secret, the OAuth resolver, the native
// dialer, the canonical data directory and the native listener controller it owns. Nothing that decides
// identity, authority or transport may be read from a module global, because two proxy servers can be
// alive in one process (the test suite, and any future embedded use) — and with module globals, server
// A's admin registration is silently served by server B's listener, data directory and credential
// resolver. That is a real authority bug, not a test-ordering nuisance, so it is fixed by construction:
// the context is captured once, closed over, and threaded through every handler.
//
// What deliberately stays process-wide: the lead/worker token REGISTRY and the route table
// (lib/model-proxy/tokens.js, routes.js). They are the existing single authority for this process, not a
// second registry per instance.
function createProxyContext({ adminSecret = null, clientSecret = null, resolveOauthToken, dataDir, nativeUpstreamRequest, nativeLoadAuthority } = {}) {
  return {
    adminSecret: adminSecret || null,
    // The LEGACY caller secret, captured per start exactly like the admin secret, so
    // two live proxy servers in one process each authenticate their own legacy callers. Null (an
    // embedded test start(), or a CLI process whose stdin produced no second line) refuses every
    // legacy request -- legacy-relay.js has no missing-token fallback.
    clientSecret: clientSecret || null,
    // The one credential-resolution seam. Captured per start, so A's requests can never resolve B's.
    resolveOauthToken: typeof resolveOauthToken === 'function' ? resolveOauthToken : _readOauthToken,
    // The native dialer: default is the shared upstream-http module; a HOST TEST FIXTURE may inject a
    // wrapper that asserts the input URL is the fixed Anthropic origin before redirecting the transport
    // to a local stub. There is no production route, env var or header that can move the native origin.
    nativeUpstreamRequest: typeof nativeUpstreamRequest === 'function' ? nativeUpstreamRequest : upstreamHttp.upstreamRequest,
    // The native authority loader: default is the unowned library loader (`loadNativeLeadAuthority`);
    // a HOST TEST FIXTURE may inject a deferred/gated loader to force the admin readiness race at the
    // real HTTP boundary. No env var or HTTP option can reach this.
    nativeLoadAuthority: typeof nativeLoadAuthority === 'function' ? nativeLoadAuthority : null,
    // Resolved exactly once, here — never re-derived from a changing environment later.
    dataDir: typeof dataDir === 'string' && dataDir.trim() ? path.resolve(dataDir) : getDataDir(),
    // The mTLS ingress controller this instance owns. Lazily initialised on the first mtls-v1
    // registration and closed by (and only by) this instance's wrapped HTTP server close. It holds the
    // loaded authority's private material and never exposes it.
    nativeListener: null,
    // THIS server's in-flight stream counter, created here so both the plaintext and the native
    // server feed one number, and so a test can reach it through the context.
    streamAccounting: streamAccountingMod.createStreamAccounting(),
    // What a handoff hands over -- the listening server, its ports, its generation.
    httpServer: null,
    boundPort: null,
    nativePort: null,
    generation: 1,
  };
}

// The context used by a caller that reaches the dispatcher without a running start() (the exported
// `handleRequest`, and tests that drive dispatch directly). It owns NO listener, so it can never borrow a
// real server's transport, and it resolves the same defaults start() would.
let _dispatcherContext = null;
function _defaultDispatcherContext() {
  if (!_dispatcherContext) _dispatcherContext = createProxyContext({});
  return _dispatcherContext;
}

const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;

// Hand-split (1500-line cap, tools/file-size-lint.js): the OAuth credential source moved VERBATIM to
// lib/model-proxy/oauth-token-source.js -- same identifiers, so every call site below is unchanged.
const {
  _readOauthFromEnv,
  _readOauthFromKeychain,
  _readOauthToken,
  getOauthToken,
} = require('./lib/model-proxy/oauth-token-source');

async function _readRequestBody(req) {
  const chunks = [];
  let total = 0;
  const MAX = MAX_REQUEST_BODY_BYTES;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX) throw new Error('request body exceeds 16MB');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

// ONE bounded diagnostic line per refusal. `ua` is the ONLY header value ever echoed (clipped
// to 60 printable-ASCII characters, control bytes stripped); `auth` says only whether a Bearer credential
// was present, never its value; `gen` names the child process that refused, so a 401 can be attributed to
// the GENERATION that produced it — the missing piece when a fresh child answered 401 next to
// `listening on`. No token, no token suffix, and no other header value is ever logged.
function _refusalLine(req, status, reason) {
  const rawUa = req && req.headers ? req.headers['user-agent'] : null;
  const printableUa = typeof rawUa === 'string' ? rawUa.replace(/[^\x20-\x7e]/g, '') : '';
  const authHeader = req && req.headers ? req.headers.authorization : null;
  const auth = typeof authHeader === 'string' && authHeader.startsWith('Bearer ') ? 'present' : 'absent';
  return `[model-proxy] refused status=${status} reason=${reason} ua=${printableUa.slice(0, 60) || '-'} auth=${auth} gen=${process.pid}`;
}

// The one reply a /r/ request that did NOT authorize gets. While this generation is
// WARMING, a well-formed token it has simply not been told about yet (CTM's replay may still be in flight)
// is not a refused identity: it gets the RETRYABLE 503 the Anthropic/OpenAI SDKs actually retry, never the
// fatal 401 — and only for reason 'missing', so an absent or malformed token and a known-revoked one
// answer exactly as before. Writes the whole response; _handleRouted calls it in one line because that
// function is at its frozen budget.
function _replyTokenRefusal(req, res, token, authz, faceModule) {
  if (authz.reason === 'missing' && tokens.isWellFormedToken(token) && tokens.leadTokensWarming()) {
    console.log(_refusalLine(req, 503, 'token warming'));
    res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1', 'x-should-retry': 'true', 'retry-after-ms': '1000' });
    res.end(JSON.stringify({ error: 'proxy_tokens_warming' }));
    return;
  }
  console.log(_refusalLine(req, 401, `token ${authz.reason}`));
  faceModule.writeJson(res, 401, faceModule.errorEnvelope('authentication_error', `token ${authz.reason}`));
}

// The two admin operations that carry CTM's token state into a warming child. NOTHING
// else on this surface ends the window — in particular the per-token `POST /_admin/tokens` a multi-token
// replay issues one at a time must not, or a live CLI holding a LATER token would be answered the fatal 401
// in the middle of the very replay that is about to deliver it. Returns true when this line wrote the
// response. Kept out of _handleAdmin (one call site there) because that function is at its frozen budget.
function _handleTokenRelayAdmin(req, res, pathName, body) {
  if (!pathName.startsWith('/_admin/tokens')) return false;
  if (pathName === '/_admin/tokens/replay-complete' && req.method === 'POST') {
    // The supervisor says its lead-token replay has LANDED in this generation, so an unknown
    // well-formed token is genuinely unknown again and goes back to 401 'missing'. This is the ONE signal
    // the supervisor sends (it ends the pass on every path, even an empty registry); the window also ends
    // on its own after LEAD_REPLAY_WARMING_MS, so a lost signal can never wedge a child into 503.
    tokens.endTokenWarming();
    res.writeHead(204);
    res.end();
    return true;
  }
  if (pathName === '/_admin/tokens/revoked' && req.method === 'POST') {
    // Revocations CTM could not deliver while no child was running. The child remembers them as
    // bounded tombstones (256 ids / 10 min, oldest dropped) so a late request from a dying CLI reads
    // 'revoked' instead of 'missing'. A tombstone can only ever produce a 401, never a grant.
    const count = tokens.rememberRevokedTokens(body && body.tokens);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, count }));
    return true;
  }
  return false;
}

// The legacy OAuth passthrough cluster now lives in
// lib/model-proxy/legacy-relay.js, with oauth-proxy passing its shared seams IN so the relay
// never requires this file back (no cycle). Behaviour is unchanged.
const _legacyHandleRequest = legacyRelay.createLegacyRelay({
  readOauthToken: _readOauthToken,
  getOauthToken,
  readRequestBody: _readRequestBody,
  routeCount: () => routes.routeCount(),
  abortedStreams: () => _abortedStreams,
});

// ── The admin channel ───────────────────────────────────────────────────
// Authenticated by header X-CTM-Proxy-Admin: <secret>. The secret is set only
// via start({adminSecret}) (CLI mode reads it from stdin, one line, at
// process start — never from env or argv). Admin request/response bodies
// (route rows carry keys; token values) must NEVER be logged — this handler
// does not call console.* on any admin body, by design.
// The caller of createWorkerSession (delegate-worker.js) only ever
// has the REDACTED provider feed (no key, no caPem) -- so its own readiness probe against
// a private-CA upstream always failed TLS verification. The
// proxy is the one process that holds route.caPem + route.headers per route, so the probe
// has to run HERE, over the admin channel, using the exact same dial path
// (lib/model-proxy/upstream-http.js) the real routed traffic uses -- never a second,
// divergent probe implementation.
const ADMIN_PROBE_RE = /^\/_admin\/routes\/([^/]+)\/probe$/;
const ADMIN_GENERATION_PROBE_RE = /^\/_admin\/routes\/([^/]+)\/generation-probe$/;
const ADMIN_WORKER_BUDGET_RE = /^\/_admin\/workers\/([0-9a-f-]{36})\/budget$/i;
const ADMIN_WORKER_LEASE_RE = /^\/_admin\/workers\/([0-9a-f-]{36})\/budget\/lease$/i;
const ADMIN_WORKER_STOP_RE = /^\/_admin\/workers\/([0-9a-f-]{36})\/budget\/stop$/i;

// Hand-split (1500-line cap, tools/file-size-lint.js): the admin probe's failure-shape helpers moved
// VERBATIM to lib/model-proxy/admin-probe.js -- same identifiers, so the call sites below are unchanged.
const { _describeProbeError, _handleAdminProbe } = require('./lib/model-proxy/admin-probe');

// Constant-time comparison of the admin secret, over fixed-width SHA-256 digests so a caller-chosen
// LENGTH can never throw or be distinguished (crypto.timingSafeEqual throws on a length mismatch). It
// is the exact helper the repo's other secret readers define (lib/chrome-door/tokens.js:38,
// lib/runtime-goal-api.js:41, lib/browser-host-api.js:72): no exported, purpose-fit constant-time
// string compare exists -- the importable `equalToken`s live in unrelated token-store/goal modules --
// so this follows the leaf-module idiom of keeping the fixed-width digest compare local. A missing,
// empty or non-string side is simply "no match".
function _adminSecretMatches(supplied, expected) {
  if (typeof expected !== 'string' || expected.length === 0) return false;
  if (typeof supplied !== 'string' || supplied.length === 0) return false;
  const a = crypto.createHash('sha256').update(supplied, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

// The admin channel's ONE gate, kept out of _handleAdmin (which is at its frozen function budget):
// the shared loopback authority check FIRST -- the same provenance test the rest of CTM applies to its
// local-only surfaces (packages/shared/request-provenance.js#isLoopbackRequest). The admin channel is
// loopback-only by bind, but a DNS-rebinding page or a proxied request can still reach 127.0.0.1, so a
// caller that is not provably on-box is refused BEFORE the secret is compared (and before any
// noteAdminContact()). A caller that reaches the exported dispatcher in-process (a documented test
// seam) presents no socket and is not a network caller, so it is unaffected; every request over the
// real listener carries a socket. Then the secret: it is THIS server's, captured at its own
// start(), so two live proxy servers each authenticate against their own secret and A's admin surface
// can never be opened with B's. Returns the refusal to answer with, or null when the caller may proceed.
function _adminGateRefusal(req, ctx) {
  if (req.socket !== undefined && !isLoopbackRequest(req)) {
    return { status: 403, reason: 'admin_not_loopback', error: 'admin_not_loopback' };
  }
  if (!_adminSecretMatches(req.headers['x-ctm-proxy-admin'], ctx.adminSecret)) {
    return { status: 401, reason: 'admin_unauthorized', error: 'admin_unauthorized' };
  }
  return null;
}

async function _handleAdmin(req, res, pathName, ctx) {
  // Loopback authority, then the constant-time secret compare — see _adminGateRefusal.
  const refusal = _adminGateRefusal(req, ctx);
  if (refusal) {
    // One line, the finite reason only — never the supplied header value.
    console.log(_refusalLine(req, refusal.status, refusal.reason));
    res.writeHead(refusal.status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: refusal.error }));
    return;
  }
  // This authenticated request -- and only this -- is "admin contact". `/_health`,
  // `/_status` and a refused secret never reach it, so none of them can hold this proxy open.
  handoff.noteAdminContact();

  const probeMatch = pathName.match(ADMIN_PROBE_RE);
  if (probeMatch && req.method === 'GET') {
    const alias = decodeURIComponent(probeMatch[1]);
    let timeoutMs = 2000;
    try {
      const urlObj = new URL(req.url, 'http://internal');
      const rawTimeout = parseInt(urlObj.searchParams.get('timeoutMs') || '', 10);
      if (Number.isFinite(rawTimeout) && rawTimeout > 0) timeoutMs = Math.min(rawTimeout, 10000);
    } catch { /* expected: malformed query string -- fall back to the 2000ms default */ }
    return _handleAdminProbe(res, alias, timeoutMs);
  }

  const workerBudgetMatch = pathName.match(ADMIN_WORKER_BUDGET_RE);
  if (workerBudgetMatch && req.method === 'GET') {
    const generation = Number(new URL(req.url, 'http://internal').searchParams.get('generation'));
    const budget = await tokens.budgetSnapshotForWorker(workerBudgetMatch[1], Number.isSafeInteger(generation) && generation > 0 ? generation : undefined);
    res.writeHead(budget ? 200 : 404, { 'Content-Type': 'application/json' }); const live = tokens.isWorkerTokenLive(workerBudgetMatch[1], Number.isSafeInteger(generation) && generation > 0 ? generation : undefined);
    res.end(JSON.stringify(budget ? { budget, live } : { error: 'worker_budget_not_found', live }));
    return;
  }

  let rawBody;
  try {
    rawBody = await _readRequestBody(req);
  } catch (err) {
    res.writeHead(413, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: err.message }));
    return;
  }
  let body = null;
  if (rawBody.length > 0) {
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_json' }));
      return;
    }
  }

  // Upgrade by handoff. The successor is always spawned from THIS file's path on disk and
  // the body may carry the two bounded deadlines (test overrides), never a script or a port; a 409
  // leaves this proxy serving exactly as it was.
  if (pathName === '/_admin/handoff' && req.method === 'POST') {
    const result = await handoff.initiateHandoff({
      ctx, httpServer: ctx.httpServer, nativeListener: ctx.nativeListener, dataDir: ctx.dataDir,
      port: ctx.boundPort, nativePort: ctx.nativePort, adminSecret: ctx.adminSecret,
      generation: ctx.generation,
      readyDeadlineMs: body ? body.readyDeadlineMs : undefined,
      drainDeadlineMs: body ? body.drainDeadlineMs : undefined,
    });
    res.writeHead(result.ok ? 202 : 409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result.ok
      ? { ok: true, generation: result.generation, successorPid: result.successorPid, handoffMs: result.handoffMs }
      : { ok: false, reason: result.reason }));
    // The 202 is on the wire BEFORE step 7 is armed, so its exit can never preempt the caller's response.
    if (result.ok) result.armDrain();
    return;
  }

  const workerLeaseMatch = pathName.match(ADMIN_WORKER_LEASE_RE);
  if (workerLeaseMatch && req.method === 'POST') {
    if (!body || !Number.isSafeInteger(body.generation) || !Number.isSafeInteger(body.lease)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_lease_request' }));
      return;
    }
    const renewal = await tokens.renewWorkerLease(workerLeaseMatch[1], { generation: body.generation, lease: body.lease });
    const missing = !renewal.accepted && renewal.code === 'worker_budget_not_found';
    res.writeHead(renewal.accepted ? 200 : missing ? 404 : 409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(missing ? { error: 'worker_budget_not_found' } : renewal));
    return;
  }

  const workerStopMatch = pathName.match(ADMIN_WORKER_STOP_RE);
  if (workerStopMatch && req.method === 'POST') {
    if (!body || !Number.isSafeInteger(body.generation) || (body.mode !== undefined && !['after_turn', 'now'].includes(body.mode))) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_stop_request' }));
      return;
    }
    const stopped = await tokens.stopWorkerBudget(workerStopMatch[1], { generation: body.generation, kind: body.kind || 'worker_lead_stop',
      mode: body.mode, reason: body.reason, requestedBy: body.requestedBy });
    const missing = !stopped.accepted && stopped.code === 'worker_budget_not_found';
    res.writeHead(stopped.accepted ? 200 : missing ? 404 : 409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(missing ? { error: 'worker_budget_not_found' } : stopped));
    return;
  }

  const generationProbeMatch = pathName.match(ADMIN_GENERATION_PROBE_RE);
  if (generationProbeMatch && req.method === 'POST') {
    const alias = decodeURIComponent(generationProbeMatch[1]);
    if (alias === routes.ANTHROPIC_OAUTH_ALIAS) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'generation_probe_unsupported' }));
      return;
    }
    const route = routes.getRoute(alias);
    if (!route) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'route_unknown' }));
      return;
    }
    if (!body || typeof body.model !== 'string' || !body.model.trim()) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'model_required' }));
      return;
    }
    // An optional `face` names the harness whose wire the probe must dial. The
    // set is closed (`anthropic`, `responses`, or absent = the legacy preference order); anything
    // else is a caller bug, not a probe, so it is answered 400 rather than silently probed on a
    // wire the caller did not ask for.
    const face = body.face;
    if (face !== undefined && face !== null && face !== 'anthropic' && face !== 'responses') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid_face' }));
      return;
    }
    const requestedTimeout = Number(body.timeoutMs);
    const timeoutMs = Number.isFinite(requestedTimeout) && requestedTimeout > 0
      ? Math.min(requestedTimeout, generationProbe.MAX_TIMEOUT_MS)
      : generationProbe.DEFAULT_TIMEOUT_MS;
    const result = await generationProbe.probeGeneration(route, { model: body.model, timeoutMs, face: face == null ? undefined : face });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

  if (pathName === '/_admin/routes' && req.method === 'POST') {
    routes.setRoutes((body && body.routes) || []);
    res.writeHead(204);
    res.end();
    return;
  }
  if (pathName === '/_admin/tokens' && req.method === 'POST') {
    // A lead-token registration replaces the worker mint when the
    // body carries kind:'lead'. No binding, no policy, no expiry.
    if (body && body.kind === 'lead') {
      // The immutable transport carrier and its public certificate fingerprint travel with the
      // owner. Absent means the legacy /r/ + CTM-Bearer lane; a native mTLS owner must say so
      // explicitly. The public settings-resource locator (32 lowercase hex) travels with them: it names
      // the private settings directory the parent reserved for this attempt and is never authentication.
      const registration = {
        token: body.token,
        ctmSessionId: body.ctmSessionId,
        aliases: body.aliases,
        bindings: body.bindings,
        processGeneration: body.processGeneration,
        transitionId: body.transitionId,
        purpose: body.purpose,
        delegateScope: body.delegateScope,
        harness: body.harness,
        providerThreadId: body.providerThreadId,
        nativeTransport: body.nativeTransport,
        nativeCertFingerprint: body.nativeCertFingerprint,
        nativeSettingsRef: body.nativeSettingsRef,
        // The OPTIONAL per-request usage mark. It is not secret and not an identity
        // credential of its own — it only tells this proxy to append usage rows for the token's session.
        usageLog: body.usageLog,
      };
      return _handleLeadTokenRegistration(res, registration, ctx);
    }
    let token;
    try {
      token = await tokens.mintWorkerToken({
        ctmSessionId: body && body.ctmSessionId,
        aliases: body && body.aliases,
        ttlMs: body && body.ttlMs,
        generation: body && body.generation,
        modelId: body && body.modelId,
        routeId: body && body.routeId,
        harness: body && body.harness,
        policyRevision: body && body.policyRevision,
        capabilityRevision: body && body.capabilityRevision,
        capabilityBasis: body && body.capabilityBasis,
        policy: body && body.policy,
        carry: body && body.carry,
        delegationInvocationId: body && body.delegationInvocationId,
        dataDir: body && body.dataDir,
      });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ token }));
    return;
  }
  if (pathName === '/_admin/lead-worker-picks' && req.method === 'POST') {
    // CTM pushes the full pick table on every mutation/launch/exit. A
    // malformed entry is a 400 and leaves the previous table in place (setPicks
    // validates before it mutates).
    try {
      leadWorkerPicks.setPicks(body && body.picks, { cleared: body && body.cleared });
    } catch (err) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, count: leadWorkerPicks.pickCount() }));
    return;
  }
  if (pathName === '/_admin/lead-worker-picks' && req.method === 'GET') {
    // Ids only, never models -- this is the replay test's readback.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(leadWorkerPicks.adminReadback()));
    return;
  } else if (_handleTokenRelayAdmin(req, res, pathName, body)) return; // the replay-complete + revoked token routes answer here.
  if (pathName === '/_admin/tokens/extend' && req.method === 'POST') {
    tokens.extendWorkerToken(body && body.token, { ttlMs: body && body.ttlMs });
    res.writeHead(204);
    res.end();
    return;
  }
  if (pathName === '/_admin/tokens' && req.method === 'DELETE') {
    tokens.revokeWorkerTokenWithTombstoneLog(body && body.token);
    // A revoked token's last-lead-model memory is dropped with it.
    leadWorkerPicks.forgetToken(body && body.token);
    res.writeHead(204);
    res.end();
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'not_found' }));
}

// ── Client faces: /r/<alias>/v1/... ────────────────────────────────
function _selectFaceModule(pathSuffix) {
  // /v1/models is answered by the Responses face only (Codex's pre-turn probe);
  // everything else keys off /v1/responses*.
  if (pathSuffix.startsWith('/v1/responses') || pathSuffix === '/v1/models') return responsesFace;
  return anthropicFace;
}

// One telemetry-only log line per /r/ request, never headers/tokens/
// keys/prompt bodies. `usage`, when set, is Anthropic-shaped
// ({input_tokens, cache_read_input_tokens, output_tokens}) regardless of face.
function _logProxyRequest(alias, model, telemetry) {
  const ttft = telemetry.firstByteAt ? telemetry.firstByteAt - telemetry.startedAt : -1;
  const totalMs = Date.now() - telemetry.startedAt;
  const usage = telemetry.usage || {};
  const inTok = usage.input_tokens ?? 0;
  const cached = usage.cache_read_input_tokens ?? 0;
  const outTok = usage.output_tokens ?? 0;
  const providerEffort = telemetry.providerEffort ? ` provider_effort=${telemetry.providerEffort}` : '';
  // Streaming chat-translate deltas only -- the sorted top-level delta keys
  // the upstream actually sent, so a dropped reasoning field is diagnosable from
  // the telemetry line alone. '-' when the set was empty, absent when not a stream.
  const deltaKeysSuffix = Array.isArray(telemetry.deltaKeys)
    ? ` delta_keys=${telemetry.deltaKeys.join(',') || '-'}`
    : '';
  // The raw upstream finish_reason on both chat-translate faces ('-' when the
  // stream carried none); absent on passthrough/native lanes (never set there).
  const finishSuffix = telemetry.finish !== undefined ? ` finish=${telemetry.finish || '-'}` : '';
  const outcome = telemetry.upstreamOutcome;
  const outcomeSuffix = outcome
    ? ` upstream_outcome=${String(outcome.kind || 'server_error')} upstream_status=${Number.isInteger(outcome.upstreamStatus) ? outcome.upstreamStatus : '-'} upstream_code=${String(outcome.upstreamCode || '-')} retryable=${outcome.retryable === true ? 1 : 0}`
    : '';
  // A refused authorized lead says which predicate failed, by name only --
  // one member of lead-request-validation's finite vocabulary, never body/ciphertext/token.
  const refusalSuffix = telemetry.refusalReason ? ` refusal_reason=${telemetry.refusalReason}` : '';
  console.log(
    `[model-proxy] req alias=${alias} model=${model} face=${telemetry.face} stream=${telemetry.stream} ` +
      `status=${telemetry.status} tools=${telemetry.tools} effort=${telemetry.effort} in=${inTok} cached=${cached} ` +
      `out=${outTok} ttft_ms=${ttft} total_ms=${totalMs} stop=${telemetry.stop}` +
      ` worker_alias=${telemetry.workerAlias ? 1 : 0} worker_source=${telemetry.workerSource || '-'} subagent=${telemetry.subagent ? 1 : 0}` +
      `${providerEffort}${finishSuffix}${deltaKeysSuffix}${outcomeSuffix}${refusalSuffix}${nativeForwarder.formatUpstreamTimingSuffix(telemetry)}`,
  );
}

function _applyBudgetOutputCap(body, faceModule, maxOutputTokens) {
  if (!body || !Number.isSafeInteger(maxOutputTokens)) return body;
  const field = faceModule === responsesFace ? 'max_output_tokens' : 'max_tokens';
  const requested = body[field];
  body[field] = Math.min(Number.isSafeInteger(requested) && requested > 0 ? requested : maxOutputTokens, maxOutputTokens);
  return body;
}

/**
 * Forward one ordinary native request to the FIXED Anthropic origin with the
 * caller's own OAuth and headers.
 *
 * The abort wiring is the same contract as the routed path — one AbortController, `res.close` while the
 * response is unfinished plus `req.aborted` for incomplete input, one `onAbort` count, listeners removed
 * in `finally` — because a native stream abandoned mid-response has to cancel the upstream request just
 * as reliably as a routed one.
 */
async function _forwardNativeRequest(req, res, { suffix, query, rawBody, telemetry }, ctx) {
  const abortController = new AbortController();
  let abortCounted = false;
  const onAbort = () => {
    if (abortCounted) return;
    abortCounted = true;
    _abortedStreams += 1;
  };
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
      onAbort();
    }
  };
  const onRequestAborted = () => {
    if (!res.writableEnded) {
      abortController.abort();
      onAbort();
    }
  };
  res.on('close', onResponseClose);
  req.on('aborted', onRequestAborted);
  // The same seeding rule as the shared pipeline — a client that is ALREADY gone must not dial.
  if (req.aborted === true || res.destroyed === true || res.writableEnded === true) {
    abortController.abort();
    onAbort();
  }
  try {
    await nativeForwarder.forwardNativeClaudeRequest(req, res, {
      suffix,
      query,
      rawBody,
      signal: abortController.signal,
      onAbort,
      telemetry,
      // The fixed-origin dialer. `start({nativeUpstreamRequest})` swaps it in a host test fixture only;
      // the URL this module passes is always the literal Anthropic origin. Taken from THIS server's
      // captured context, so a second live server's dialer can never serve this one's requests.
      upstreamRequest: ctx.nativeUpstreamRequest,
    });
  } finally {
    res.removeListener('close', onResponseClose);
    req.removeListener('aborted', onRequestAborted);
  }
}

/**
 * The one shared routing pipeline for `/r/<alias>/...` and for the certificate-bound native
 * lane.
 *
 * `trusted` is the native context: `{native:true, token, binding, suffix, query}` handed over by
 * the listener controller AFTER it authenticated the peer certificate and resolved the live owner. It
 * is the reason this handler never has to trust a header: on the native lane the identity comes from a
 * private-key proof, and the caller's own `Authorization` header is left exactly as it arrived so it
 * can be forwarded verbatim (native auth stays CLI-owned — the proxy is a transport here, and it
 * neither mints nor repairs that credential). Nothing in this handler is allowed to mutate
 * `req.headers`.
 */
async function _handleRouted(req, res, pathName, trusted = null, ctx = null) {
  const context = ctx || _defaultDispatcherContext();
  const nativeTrusted = trusted && trusted.native === true ? trusted : null;
  const rest = pathName.slice('/r/'.length); // "<alias>/v1/messages..."
  const slashIdx = rest.indexOf('/');
  const alias = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
  const pathSuffix = slashIdx === -1 ? '' : rest.slice(slashIdx);
  const faceModule = _selectFaceModule(pathSuffix);
  const telemetry = {
    startedAt: Date.now(),
    firstByteAt: 0,
    status: 0,
    tools: 0,
    effort: '-',
    usage: null,
    stop: '-',
    face: faceModule === responsesFace ? 'responses' : 'anthropic',
    stream: 0,
    requestId: `req_ctm_${crypto.randomUUID().replace(/-/g, '')}`,
  };

  // Method validity is face-specific (the Responses face also answers GET .../v1/models
  // locally) — each face's handle() rejects what it
  // doesn't support via its own 404 envelope.

  // Every /r/ request needs a bearer token, including anthropic-oauth
  // reached via /r/ (only the no-prefix legacy path is exempt).
  const authHeader = req.headers['authorization'];
  const token = nativeTrusted
    ? nativeTrusted.token
    : (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
      ? authHeader.slice('Bearer '.length).trim()
      : null);
  const authz = tokens.authorize(token, alias); // the refusal reply is one call -- 503 while warming, else the 401 envelope.
  if (!authz.ok) {
    _replyTokenRefusal(req, res, token, authz, faceModule);
    return;
  }
  // Carrier and ingress are bound together. An `mtls-v1` owner is valid ONLY on the
  // certificate-bound TLS lane, so presenting its token as a plaintext Bearer is refused here — before
  // the body is read, before any route lookup and before anything could fall back to the shared
  // keychain. (The reverse direction — a legacy-bearer owner on the TLS lane —
  // is refused by the listener's carrier check.)
  if (!nativeTrusted && tokens.leadTokenNativeTransport(token) === tokens.NATIVE_TRANSPORT_MTLS) {
    console.log(_refusalLine(req, 401, 'token native_transport_mismatch')); // ua/auth/gen diagnostics
    faceModule.writeJson(res, 401, faceModule.errorEnvelope('authentication_error', 'token native_transport_mismatch'));
    return;
  }

  let route = routes.getRoute(alias);
  if (!route) {
    routes.writeUnknownAliasReply(res, faceModule, alias); // retryable 503 until a table has loaded, 404 after
    return;
  }
  // The alias the request is logged/admitted under. Stays `alias` for every
  // request; only a worker-alias swap re-points it at the pick route.
  let routeAlias = alias;

  let rawBody;
  try {
    rawBody = await _readRequestBody(req);
  } catch (err) {
    faceModule.writeJson(res, 413, faceModule.errorEnvelope('request_too_large', err.message));
    return;
  }
  let parsedBody = null;
  // ONLY `POST /v1/messages` and `POST /v1/messages/count_tokens` are intercepted
  // locally on the native lane. Everything else an authenticated native client sends — `/v1/responses*`,
  // `/v1/models`, any other method, and an opaque body that is not JSON at all — is forwarded UNCHANGED
  // to the fixed origin with the caller's own credentials. Requiring JSON, resolving a model or refusing
  // with a routed-pipeline code on those endpoints would turn a perfectly forwardable native request into
  // a local error the caller never asked for. The legacy `/r/` lane keeps its exact previous behaviour.
  const nativeInterceptable = !nativeTrusted
    || (req.method === 'POST' && (pathSuffix === '/v1/messages' || pathSuffix === '/v1/messages/count_tokens'));
  const parseableBody = nativeInterceptable;
  if (rawBody.length > 0 && parseableBody) {
    try {
      parsedBody = JSON.parse(rawBody.toString('utf8'));
    } catch {
      faceModule.writeJson(res, 400, faceModule.errorEnvelope('invalid_request_error', 'request body is not valid JSON'));
      return;
    }
  }

  // Worker tokens are bound to one route/model/generation. Count-token requests are
  // classified separately and never reserve inference spend.
  const endpoint = /\/count_tokens(?:\?|$)/.test(pathSuffix) ? 'count_tokens' : 'generation';
  const requestHarness = faceModule === responsesFace ? 'codex-cli' : 'claude-code';
  const tokenView = tokens.tokenEntry(token);
  const leadBinding = tokens.leadTokenBinding(token);
  const originalAlias = alias;
  const originalModel = parsedBody && parsedBody.model;
  // The alias swap (and therefore the stale-pick 409 below) belongs to the intercepted endpoints only:
  // a native request the caller addressed to some other endpoint must not be refused because this
  // session's pick table happens to be stale.
  const workerSwap = nativeInterceptable
    ? leadWorkerPicks.resolveWorkerAlias({
      token, tokenEntry: tokenView, tokenAlias: originalAlias, model: originalModel,
    })
    : { swapped: false };
  // An authenticated lead's refusal keeps its exact HTTP 400 + code
  // ('invalid_model') and generic message, and adds the safe finite reason of the FIRST
  // failing predicate so a user (and the telemetry line) can tell the checks apart.
  // The reason is always one member of lead-request-validation's fixed vocabulary -- no
  // body value, ciphertext, token or identity credential is ever echoed or logged.
  const invalidLeadRequest = (reason) => {
    const refusalReason = safeRefusalReason(reason);
    telemetry.status = 400;
    telemetry.refusalReason = refusalReason;
    faceModule.writeJson(res, 400, {
      type: 'error',
      error: {
        type: 'invalid_request_error',
        code: 'invalid_model',
        reason: refusalReason,
        message: 'The requested model is not authorized for this lead token.',
      },
    });
    // Exactly one line per early-refused authorized lead: this path returns immediately, so
    // it never also reaches the success path's _logProxyRequest below.
    _logProxyRequest(alias, '-', telemetry);
  };
  const forgedIdentityFields = ['alias', 'routeId', 'wireModelId', 'harness', 'metadataRevision',
    'ctmSessionId', 'processGeneration', 'generation', 'sessionId', 'modelId', 'transitionId',
    'purpose', 'delegateScope'];
  const hasForgedIdentity = (body) => body && typeof body === 'object' && !Array.isArray(body)
    && forgedIdentityFields.some((field) => Object.hasOwn(body, field));
  const authorizeRoutedPrimaryTuple = (primaryRoute, primaryAlias, modelId) => {
    const deployment = typeof modelId === 'string'
      ? (primaryRoute.modelDeployments || []).find((row) => row.wireModelId === modelId)
      : null;
    if (!deployment) return false;
    const tuple = { alias: primaryAlias, wireModelId: deployment.wireModelId, harness: requestHarness,
      metadataRevision: deployment.factsRevision, processGeneration: leadBinding.processGeneration,
      ...(leadBinding.transitionId !== undefined ? { transitionId: leadBinding.transitionId } : {}),
      ctmSessionId: leadBinding.ctmSessionId };
    const conflicts = [
      ['alias', primaryAlias], ['wireModelId', modelId], ['harness', requestHarness],
      ['metadataRevision', deployment.factsRevision], ['ctmSessionId', leadBinding.ctmSessionId],
      ['processGeneration', leadBinding.processGeneration], ['transitionId', leadBinding.transitionId],
      ['sessionId', leadBinding.ctmSessionId], ['generation', leadBinding.processGeneration],
      ['routeId', primaryAlias], ['modelId', modelId],
    ];
    return !conflicts.some(([field, expected]) => parsedBody && Object.hasOwn(parsedBody, field) && parsedBody[field] !== expected)
      && tokens.authorizeLeadRequest(token, tuple).ok;
  };

  if (workerSwap.error) {
    const { status, code } = leadWorkerPicks.workerSwapErrorStatus(workerSwap.error);
    faceModule.writeJson(res, status, faceModule.errorEnvelope(code, code));
    return;
  }
  if (leadBinding && leadBinding.purpose === 'native-claude-passthrough') {
    // On the CERTIFICATE lane the transport is a proven fact — the peer presented the
    // native carrier's private key — so the face-derived path guess must not be allowed to re-label the
    // request. Without this, a native `/v1/models` (or any `/v1/responses*`) suffix would be classified
    // as a Codex harness by _selectFaceModule and refused before the caller's own suffix could be
    // forwarded at all. The legacy /r/ lane keeps its face-derived harness exactly as before.
    const nativeHarness = nativeTrusted ? 'claude-code' : requestHarness;
    const nativeAuth = tokens.authorizeNativeLeadRequest(token, {
      alias: originalAlias, harness: nativeHarness, processGeneration: leadBinding.processGeneration,
      ctmSessionId: leadBinding.ctmSessionId, providerThreadId: leadBinding.providerThreadId,
    });
    // Same refusal set as before -- nativeAuth still folds alias/harness into its binding
    // check, so a transport mismatch surfaces as !nativeAuth.ok. Classify from the request's own
    // transport facts instead of the auth verdict: a transport difference is named as such, any
    // other failed native authorization stays primary_binding_mismatch. A failed authorization is
    // never allowed through and no token check is relaxed.
    const nativeTransportMismatch = originalAlias !== routes.ANTHROPIC_OAUTH_ALIAS || nativeHarness !== 'claude-code';
    if (!nativeAuth.ok || nativeTransportMismatch) {
      invalidLeadRequest(nativeTransportMismatch ? 'native_transport_mismatch' : 'primary_binding_mismatch');
      return;
    }
    if (hasForgedIdentity(parsedBody)) { invalidLeadRequest('forged_identity_fields'); return; }
    if (originalModel === leadWorkerPicks.WORKER_MODEL_ALIAS && !leadBinding.delegateScope) {
      invalidLeadRequest('delegate_scope_missing');
      return;
    }
  }

  // ── A native lead's review-asking swap is DECLINED, served on its own model ──
  const declined = applyReviewSwapDecline({ nativeInterceptable, isAnthropicFace: faceModule === anthropicFace, leadBinding, workerSwap, token, parsedBody, headers: req.headers, telemetry, routes, leadWorkerPicks });
  rawBody = declined.rawBody || rawBody;
  const swapped = workerSwap.swapped === true && !declined.swapDeclined;

  // ── The native DIRECT lane ─────────────────────────────────────────────────
  //
  // Two shapes land here, and neither may borrow a routed decision: ANY endpoint outside the intercepted
  // `POST /v1/messages[-/count_tokens]` pair (forwarded verbatim, no JSON parse), and an ordinary native
  // message (no `memda-worker` alias swap) or a native `last_lead_model` fallback — the child alias is
  // resolved to a MODEL, not a route, so the request stays on the fixed Anthropic origin and bypasses the
  // routed capability/budget branch. The credential is the CALLER's own (no resolveOauthToken/getOauthToken
  // /keychain read; a caller that sent none gets the upstream's 401). A `pick`-sourced swap is the one case
  // that keeps going — the SHARED routed pipeline below, not a second implementation of it.
  if (nativeTrusted) {
    // Defense in depth: the listener already proved the purpose, but the direct lane must never be
    // reachable by a token whose purpose this pipeline has not classified.
    if (!leadBinding || leadBinding.purpose !== 'native-claude-passthrough') {
      invalidLeadRequest('unsupported_token_purpose');
      return;
    }
    // Only an intercepted endpoint (POST /v1/messages or its count_tokens) may be re-pointed at the
    // pick's route; another endpoint or another method always keeps the caller's own address.
    const pickRouted = nativeInterceptable
      && swapped && workerSwap.source === 'pick';
    if (!pickRouted) {
      if (nativeInterceptable && swapped && workerSwap.source === 'last_lead_model'
          && parsedBody && typeof parsedBody.model === 'string') {
        parsedBody.model = workerSwap.model;
        rawBody = Buffer.from(JSON.stringify(parsedBody));
      }
      // Remembered only from a GENERATION on an intercepted endpoint, only after
      // the purpose authorization above passed the request, and never the alias itself. A declined
      // request is still a SUBAGENT request, so it must not rewrite the remembered model either.
      if (nativeInterceptable && endpoint === 'generation' && !declined.swapDeclined
          && parsedBody && typeof parsedBody.model === 'string'
          && parsedBody.model !== leadWorkerPicks.WORKER_MODEL_ALIAS) {
        leadWorkerPicks.noteLeadModel(token, parsedBody.model);
      }
      await _forwardNativeRequest(req, res, {
        suffix: nativeTrusted.suffix || pathSuffix,
        query: nativeTrusted.query || '',
        rawBody,
        telemetry,
      }, context);
      // The native-lead lane had no
      // observation line at all, so a lead could keep asking for the server-side review with nothing to
      // see. ONE request-side line per generation POST, built only from the client's own headers and the
      // body it already parsed -- never a second parse, a prompt, a token or a model. Results/completion
      // stay 'unobserved': this line is the request, not a claim about the response. It must never throw,
      // so a null body and a 0 status (an aborted dial) are both fine -- the builder bounds them.
      if (endpoint === 'generation' && req.method === 'POST') {
        logReviewDiagnostic({
          pathKind: 'native-lead',
          transport: 'native',
          status: telemetry.status,
          results: 'unobserved',
          completion: 'unobserved',
          requestClass: requestClassFromHeaders(req.headers),
          review: serverReviewAsked(parsedBody, req.headers) ? 'requested' : 'not_requested',
        });
      }
      _logProxyRequest(alias, (parsedBody && parsedBody.model) || '-', telemetry);
      return;
    }
  }

  if (leadBinding && leadBinding.purpose === 'routed-primary'
      && req.method === 'GET' && pathSuffix === '/v1/models') {
    const authorizedDeployments = [];
    for (const binding of leadBinding.bindings) {
      if (binding.alias !== alias || binding.harness !== requestHarness) continue;
      const deployment = (route.modelDeployments || []).find((row) => row.wireModelId === binding.wireModelId);
      if (!deployment || deployment.factsRevision !== binding.metadataRevision
          || !['openai-chat', 'openai-responses'].includes(deployment.protocol)) continue;
      authorizedDeployments.push(deployment);
    }
    const { models: authorizedLeadModels } = await buildCodexModelsResponse(authorizedDeployments);
    telemetry.status = 200;
    await faceModule.handle(req, res, { route, pathSuffix, body: parsedBody, rawBody, telemetry, authorizedLeadModels });
    _logProxyRequest(alias, '-', telemetry);
    return;
  }

  if (leadBinding && swapped && workerSwap.source === 'last_lead_model'
      && leadBinding.purpose === 'native-claude-passthrough') {
    parsedBody.model = workerSwap.model;
    rawBody = Buffer.from(JSON.stringify(parsedBody));
  } else if (leadBinding && swapped && workerSwap.source === 'last_lead_model'
      && leadBinding.purpose === 'routed-primary') {
    if (!authorizeRoutedPrimaryTuple(route, originalAlias, workerSwap.model)) { invalidLeadRequest('primary_binding_mismatch'); return; }
    parsedBody.model = workerSwap.model;
    rawBody = Buffer.from(JSON.stringify(parsedBody));
  } else if (leadBinding && swapped) {
    const target = routes.getRoute(workerSwap.alias);
    const targetDeployment = target && (target.modelDeployments || []).find((row) => row.wireModelId === workerSwap.model);
    // The ordered predicate list lives in the pure leaf (same predicates, same
    // order); this call site only resolves the facts it needs. Both helpers below are pure
    // and null-safe, so evaluating them for a missing target cannot dial or throw.
    const targetValidation = validateLeadWorkerTarget({
      leadBinding,
      requestHarness,
      originalAlias,
      workerSwap,
      targetDeployment,
      capabilityInvalid: routes.workerCapabilityForModel(target, workerSwap.model, requestHarness).invalid,
      upstreamAvailable: routes.selectUpstream(target, faceModule === responsesFace ? 'responses' : 'anthropic', workerSwap.model),
      forgedIdentity: hasForgedIdentity(parsedBody),
      nativeAlias: routes.ANTHROPIC_OAUTH_ALIAS,
    });
    if (!targetValidation.ok) { invalidLeadRequest(targetValidation.reason); return; }
    route = target;
    routeAlias = workerSwap.alias;
    parsedBody.model = workerSwap.model;
    rawBody = Buffer.from(JSON.stringify(parsedBody));
  } else if (leadBinding && leadBinding.purpose === 'routed-primary') {
    const modelId = parsedBody && parsedBody.model;
    if (!authorizeRoutedPrimaryTuple(route, originalAlias, modelId)) { invalidLeadRequest('primary_binding_mismatch'); return; }
  } else if (leadBinding && leadBinding.purpose !== 'native-claude-passthrough') {
    invalidLeadRequest('unsupported_token_purpose');
    return;
  }

  // Remember only a primary request that passed its purpose-specific authorization; alias requests, failed
  // tuples and a declined swap never update fallback state.
  if (endpoint === 'generation' && !swapped && !declined.swapDeclined && leadBinding
      && parsedBody && typeof parsedBody.model === 'string'
      && parsedBody.model !== leadWorkerPicks.WORKER_MODEL_ALIAS) {
    leadWorkerPicks.noteLeadModel(token, parsedBody.model);
  }
  telemetry.workerAlias = swapped;
  telemetry.workerSource = swapped ? workerSwap.source : '';
  telemetry.subagent = Boolean(req.headers['x-claude-code-agent-id'] || req.headers['x-openai-subagent']);
  const workerBinding = tokens.workerBinding(token);
  const capabilityMatch = routes.workerCapabilityForModel(route, parsedBody && parsedBody.model, requestHarness);
  if (workerBinding && workerBinding.capabilityBasis === 'route-default-v1' && capabilityMatch.capability) {
    faceModule.writeJson(res, 403, faceModule.errorEnvelope('worker_capability_changed', 'worker_capability_changed'));
    return;
  }
  if (workerBinding && workerBinding.capabilityRevision
      && (!capabilityMatch.capability || String(capabilityMatch.capability.revision) !== String(workerBinding.capabilityRevision))) {
    faceModule.writeJson(res, 403, faceModule.errorEnvelope('worker_capability_changed', 'worker_capability_changed'));
    return;
  }
  if (workerBinding && (workerBinding.harness !== requestHarness || capabilityMatch.invalid)) {
    faceModule.writeJson(res, 403, faceModule.errorEnvelope('worker_token_binding_mismatch', 'worker_token_binding_mismatch'));
    return;
  }
  // ── cancellation from BEFORE the first async preparation ──────────────────
  //
  // Wired BEFORE `admitRequest`: a disconnect during that await used to lose its event entirely, so the
  // admission resolved and the request started inference nobody was waiting for. It is SEEDED from state
  // that already says the client is gone, because an event that fired before this line never fires again.
  const abortController = new AbortController();
  let abortCounted = false;
  // Counted where the CANCELLATION IS DECIDED (not only where a face notices), so the health endpoint's
  // `aborted_streams` is a real server-side observation; `abortCounted` keeps it to one per request.
  const onAbort = () => {
    if (abortCounted) return;
    abortCounted = true;
    _abortedStreams += 1;
  };
  // `res.close` fires when the response is finished OR when the connection is torn down; only the
  // latter is a cancellation, which is what `!res.writableEnded` distinguishes.
  const onResponseClose = () => {
    if (!res.writableEnded) {
      abortController.abort();
      onAbort();
    }
  };
  // Incomplete input: the client sent a request and vanished before its body was fully delivered.
  const onRequestAborted = () => {
    if (!res.writableEnded) {
      abortController.abort();
      onAbort();
    }
  };
  res.on('close', onResponseClose);
  req.on('aborted', onRequestAborted);
  // ONE detach for the pair this request owns, used by every exit path — including a REJECTED admission,
  // whose await sits outside the face's try/finally and would otherwise keep the listeners attached.
  const detachOwnListeners = () => {
    res.removeListener('close', onResponseClose);
    req.removeListener('aborted', onRequestAborted);
  };
  const clientAlreadyGone = req.aborted === true || res.destroyed === true || res.writableEnded === true;
  if (clientAlreadyGone) {
    abortController.abort();
    onAbort();
  }

  const { cap: exactCapabilityOutputLimit, source: outputCapSource } = effectiveOutputCap({
    capabilityMaxOutput: capabilityMatch.capability?.max_output_tokens,
    factMaxOutput: route.maxOutputTokensFacts?.[parsedBody?.model],
    routeConfiguredMaxOutput: route.maxOutputTokensConfigured,
  });
  // The token's exact identity binding is checked HERE, side-effect free and before any
  // budget reservation, so the negotiation below can never be reached by a request that
  // admission would refuse -- same 403, same code. Tokens with no budget stay exempt.
  const bindingCheck = tokens.validateRequestBinding(token, {
    routeId: routeAlias,
    modelId: parsedBody && parsedBody.model,
    harness: requestHarness,
  });
  if (!bindingCheck.accepted) {
    detachOwnListeners();
    faceModule.writeJson(res, 403, faceModule.errorEnvelope(bindingCheck.code, bindingCheck.code));
    return;
  }
  const trustedRoutedCodexLead = endpoint === 'generation' && !swapped
    && requestHarness === 'codex-cli'
    && leadBinding?.purpose === 'routed-primary' && leadBinding.harness === 'codex-cli'
    && faceModule === responsesFace;
  if (trustedRoutedCodexLead) {
    const normalized = normalizeHistoricalAdditionalTools(parsedBody, { trustedRoutedCodexLead: true });
    if (!normalized.ok) {
      detachOwnListeners();
      invalidLeadRequest(normalized.reason);
      return;
    }
    if (normalized.removedCount > 0) {
      parsedBody = normalized.body;
      rawBody = Buffer.from(JSON.stringify(parsedBody));
    }
  }
  // The client's own top-level `safeguards` (or dangerous-tool-use beta) request can
  // only be answered by a server-side review. When CTM itself is translating this
  // POST /v1/messages to a chat wire, say so with the documented 400 instead of dropping
  // the field and paying for a generation the client did not ask for. The wording is the
  // registry's conversation-scoped refusal (refusal-scope.js): a 400 NAMING the review
  // tokens would make the client latch server review off for its whole session, so
  // this message names none of them. Native (passthrough), count_tokens, Responses and
  // unknown paths keep their previous behaviour; no provider call or budget reservation
  // happens on this path.
  if (faceModule === anthropicFace && req.method === 'POST' && pathSuffix === '/v1/messages') {
    const selection = routes.selectUpstream(route, 'anthropic', parsedBody && parsedBody.model);
    const negotiation = unsupportedSafeguards(parsedBody, selection && selection.mode, req.headers);
    if (negotiation) {
      const entry = refusalEntry('claude-code', 'server-review');
      const version = clientVersion(entry, req.headers);
      const scope = scopeVerification(entry, version);
      warnIfUnverified(entry, version);
      detachOwnListeners();
      telemetry.status = negotiation.status;
      faceModule.writeJson(res, negotiation.status, negotiation.body, telemetry);
      _logProxyRequest(routeAlias, (parsedBody && parsedBody.model) || '-', telemetry);
      // The translated cycle answers the review request with CTM's own fixed
      // 400 -- a complete response that carries no review result because this transport
      // cannot. One diagnostic, no provider call, no fabricated verdict. `refusal=conversation`
      // is the measured scope of this wording, and `scope=` records whether the installed
      // client version is the one the entry was measured on.
      // The same line also names which kind of client request this was, from the
      // caller's own headers only (never a body value).
      logReviewDiagnostic({
        pathKind: 'routed',
        transport: 'translated',
        status: negotiation.status,
        results: 'unsupported',
        completion: 'complete',
        requestClass: requestClassFromHeaders(req.headers),
        refusal: 'conversation',
        scope,
      });
      return;
    }
  }
  let budgetAdmission;
  try {
    budgetAdmission = await tokens.admitRequest(token, {
      routeId: routeAlias,
      modelId: parsedBody && parsedBody.model,
      harness: requestHarness,
      endpoint,
      requestedMaxOutput: parsedBody && parsedBody[faceModule === responsesFace ? 'max_output_tokens' : 'max_tokens'],
      routeMaxOutput: exactCapabilityOutputLimit,
      // The protocol minimum THIS body needs on the wire it will actually be
      // sent to, computed here (a trusted, in-process reading of the parsed body) rather than by
      // mutating the caller's thinking. A cap that cannot fit it is refused durably, before any
      // reservation or provider call. Encrypted/opaque history, thinking mode and budget are
      // untouched either way.
      minimumOutputTokens: minimumOutputForRequest(parsedBody, faceModule === responsesFace ? 'responses' : 'anthropic',
        (routes.selectUpstream(route, faceModule === responsesFace ? 'responses' : 'anthropic', parsedBody && parsedBody.model) || {}).api),
    });
  } catch (err) {
    // Reject path ONLY: a `finally` would also detach on success and silently disable the mid-stream
    // cancellation this wiring exists for.
    detachOwnListeners();
    throw err;
  }
  if (!budgetAdmission.accepted) {
    detachOwnListeners();
    // A locally enforced stop is a protocol refusal, not an authentication
    // failure. A 403 here made the installed CLI report "Failed to authenticate" for a budget CTM
    // itself had just spent, so a known local terminal stop answers 400 invalid_request_error with
    // its own stable code and `x-should-retry: false`; binding/endpoint-authorization refusals (and
    // any code this build does not know) keep their 403 status and original reason.
    const refusal = budgetRefusalResponse(budgetAdmission.code);
    telemetry.status = refusal.status;
    // A spent budget is terminal: no client may retry it (409/429/5xx are rejected because the SDKs do).
    if (refusal.status === 400) res.setHeader('x-should-retry', 'false');
    const envelope = faceModule.errorEnvelope(refusal.type, refusal.message);
    // Both faces carry the same machine reason: the Anthropic envelope has no `code` field today and
    // the Responses envelope's `code` is its `type`, so the refusal states it explicitly on either.
    if (refusal.status === 400) envelope.error.code = refusal.code;
    faceModule.writeJson(res, refusal.status, envelope);
    return;
  }
  if (abortController.signal.aborted) {
    detachOwnListeners();
    telemetry.stop = 'stream_interrupted';
    telemetry.streamIntegrity = 'aborted';
    // The client left while the admission was being prepared. Settle the grant we just took through the
    // EXISTING completion semantics: it releases the reservation and records `aborted`, never a silent leak
    // and never a double count (a second completion of the same requestId is refused). Nothing upstream is
    // started, and no status is written because there is nobody left to read it.
    if (budgetAdmission.requestId) {
      await tokens.completeRequest(token, budgetAdmission.requestId, {
        status: 0,
        stop: 'stream_interrupted',
        streamIntegrity: 'aborted',
        durationMs: Date.now() - telemetry.startedAt,
      });
    }
    _logProxyRequest(alias, (parsedBody && parsedBody.model) || '-', telemetry);
    return;
  }
  // The ONE bounded finalization. It applies at exactly one point -- after
  // authentication/binding and after an ACCEPTED BUDGETED generation admission reported phase
  // `finalizing`, and before the face translates or serializes anything -- so both the
  // chat-translated and the native passthrough wire carry it, while a native lead token, an exempt
  // (unbudgeted) token, count_tokens and every ordinary working request stay byte-equivalent.
  if (endpoint === 'generation' && parsedBody && budgetAdmission.phase === 'finalizing') {
    parsedBody = applyWorkerFinalization(parsedBody, faceModule === responsesFace ? 'responses' : 'anthropic');
    try { rawBody = Buffer.from(JSON.stringify(parsedBody)); } catch { /* parsed JSON is serializable */ }
  }
  if (endpoint === 'generation' && parsedBody && Number.isSafeInteger(budgetAdmission.maxOutputTokens)) {
    // The cap stays the output ceiling, and it still only rewrites max_tokens/max_output_tokens:
    // a configured thinking mode/budget is preserved (its protocol compatibility is what
    // minimumOutputTokens above enforces, by refusing rather than by editing the caller's request).
    _applyBudgetOutputCap(parsedBody, faceModule, budgetAdmission.maxOutputTokens);
    try { rawBody = Buffer.from(JSON.stringify(parsedBody)); } catch { /* parsed JSON is serializable */ }
  }

  try {
    await faceModule.handle(req, res, {
      route,
      pathSuffix,
      body: parsedBody,
      rawBody,
      signal: abortController.signal,
      onAbort,
      // anthropic-face's _passthrough uses this (only for
      // route.authMode === 'oauth') instead of duplicating the keychain/env lookup.
      // Defaults to the real _readOauthToken; start({resolveOauthToken}) can override
      // it (deterministic test injection point — no real-keychain flakiness).
      // A NATIVE request never resolves a shared credential. The routed faces only reach
      // this when a `memda-worker` pick re-pointed the request at a configured provider route (whose
      // credentials ride in route.headers), so the keychain-backed resolver is not even offered there.
      // Taken from THIS server's captured context, never a module global.
      resolveOauthToken: nativeTrusted ? undefined : context.resolveOauthToken,
      // The faces fill this in as they go; the one log line below is
      // emitted unconditionally, including on throw (status stays 0 -> logged
      // as-is; start()'s top-level catch writes the actual 500 response).
      telemetry,
    });
  } catch (err) {
    if (!telemetry.status) telemetry.status = 500;
    // RETHROW: preserved so start()'s createServer catch can write the 500
    // response body -- this handler only observes the outcome for the log line.
    throw err;
  } finally {
    // The same single detach the refusal and cancellation paths use.
    detachOwnListeners();
    if (budgetAdmission.requestId) {
      await tokens.completeRequest(token, budgetAdmission.requestId, {
        status: telemetry.status,
        stop: telemetry.stop,
        usage: telemetry.usage,
        completedToolCalls: telemetry.completedToolCalls,
        visibleTextBytes: telemetry.visibleTextBytes,
        streamIntegrity: telemetry.streamIntegrity,
        durationMs: Date.now() - telemetry.startedAt,
        outputCapSource,
        downstreamRequestId: telemetry.downstreamRequestId,
        downstreamResponseId: telemetry.downstreamResponseId,
      });
    }
    // A dsh session's spend. Its
    // ACP wire carries no per-request token counts, so this is the only place CTM can see them — one
    // contract row per completed request, counts only (never a token, key, header, prompt or response
    // byte). Deliberately INDEPENDENT of the budget block above: a lead token never has a
    // budgetAdmission.requestId, and this writer must not depend on one. Never awaited on the response
    // path — the reply has already been written by the time this runs.
    if (leadBinding && leadBinding.usageLog === 'dsh' && leadBinding.ctmSessionId
        && telemetry.usage && telemetry.status >= 200 && telemetry.status < 300) {
      void appendDshUsageRow({
        // This server's OWN captured data directory, never a module global (see the context note above).
        dataDir: context.dataDir,
        ctmSessionId: leadBinding.ctmSessionId,
        row: {
          ts: new Date().toISOString(),
          requestId: telemetry.downstreamRequestId || telemetry.requestId,
          model: (parsedBody && parsedBody.model) || '',
          input_tokens: telemetry.usage.input_tokens,
          output_tokens: telemetry.usage.output_tokens,
          cache_read_input_tokens: telemetry.usage.cache_read_input_tokens,
          cache_creation_input_tokens: telemetry.usage.cache_creation_input_tokens,
        },
      }).then((result) => {
        // REPORT: the writer never throws and never writes a partial line; a refusal is surfaced on the
        // proxy's existing diagnostic channel, with a bounded reason and no caller value.
        if (result && result.ok === false) {
          console.log(`[model-proxy] dsh_usage_write_failed reason=${result.reason}`);
        }
      }).catch((err) => {
        // The writer returns a result object rather than throwing, so this is belt-and-braces for a
        // future edit; it must never become an unhandled rejection on the response path.
        console.log(`[model-proxy] dsh_usage_write_failed reason=exception detail=${String(err && err.message || err).slice(0, 200)}`);
      });
    }
    _logProxyRequest(routeAlias, (parsedBody && parsedBody.model) || '-', telemetry);
  }
}

// ── top-level dispatch ───────────────────────────────────────
//
// The reserved native namespace is CLAIMED before legacy dispatch on the plaintext lane.
// A request that spells `/native-lead/...` — including an encoded or differently-cased spelling, and
// including a malformed one — is refused here and NEVER reaches the legacy keychain-bearing
// passthrough. There is no fallback in either direction: this namespace is served exclusively by the
// certificate-bound listener, and that listener is the only thing that can authorize it.
async function handleRequest(req, res, trusted = null, ctx = null) {
  // The per-start context travels with the request. A caller that reaches this function
  // directly (the exported dispatcher, and tests that drive it) gets a context that owns no listener,
  // so it can never borrow a real server's transport, admin secret or credential resolver.
  const context = ctx || _defaultDispatcherContext();
  if (!trusted) {
    const claim = nativeEndpoint.parseNativeLeadRequestUrl(req.url);
    if (claim.kind !== 'not-native') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        type: 'error',
        error: { type: 'not_found_error', code: nativeEndpoint.NATIVE_LEAD_INVALID_CODE, message: 'native lead endpoint is not available on this transport' },
      }));
      return;
    }
  }
  let pathName;
  try {
    pathName = new URL(req.url, 'http://internal').pathname;
  } catch {
    pathName = req.url;
  }

  if (pathName.startsWith('/_admin/')) {
    return _handleAdmin(req, res, pathName, context);
  }
  if (pathName.startsWith('/r/')) {
    return _handleRouted(req, res, pathName, trusted, context);
  }
  if (pathName === '/_health' || pathName === '/_status') {
    // The relay still builds its own fields; the wrapper merges this process's identity
    // and live stream count into that same JSON body.
    return _legacyHandleRequest(req, streamAccountingMod.withHealthFields(res, context.streamAccounting), context);
  }
  // Legacy: today's OAuth passthrough, now gated by the authority check. The context
  // travels with the request so the gate reads THIS server's client secret, never a module global.
  return _legacyHandleRequest(req, res, context);
}

// The listener controller's post-authorization callback: the peer certificate proved possession of the
// private key, the fingerprint resolved to a LIVE native owner, and the request target parsed as this
// proxy's own fixed prefix. From here the request joins the SHARED pipeline under the trusted context —
// the alias is the fixed OAuth alias and the caller's raw suffix/query travel with it, so the
// forwarder can preserve them byte-for-byte instead of rebuilding them.
async function _handleNativeAuthorizedRequest(req, res, { token, binding, suffix, query }, ctx) {
  const pathName = `/r/${routes.ANTHROPIC_OAUTH_ALIAS}${suffix}`;
  return _handleRouted(req, res, pathName, { native: true, token, binding, suffix, query }, ctx);
}

// Bind 127.0.0.1 only. Throws a named error (never a bare listen()
// failure) so both start() callers and the CLI entry can refuse cleanly.
function _assertLoopbackHost(host) {
  if (host !== '127.0.0.1') {
    const err = new Error(`oauth-proxy refuses to bind to "${host}" — must be 127.0.0.1`);
    err.code = EBIND_NOT_LOOPBACK;
    throw err;
  }
}

function start({ port = PORT, host = HOST, adminSecret = null, clientSecret = null, resolveOauthToken, dataDir, nativeUpstreamRequest, nativeLoadAuthority, inherited = null, lingerMs = null } = {}) {
  try {
    _assertLoopbackHost(host);
  } catch (err) {
    return Promise.reject(err);
  }
  // The native listener's loader root is the CANONICAL data directory, resolved
  // exactly once, in createProxyContext(), together with this server's own admin secret, credential
  // resolver and native dialer. A fixture passes its own mkdtemp'd directory; production passes nothing
  // and gets lib/data-dir's resolver (CTM_DATA_DIR, then MEMDA_DATA_DIR, then the default). None of it
  // is ever read from a request, and none of it is shared with another live server.
  const ctx = createProxyContext({ adminSecret, clientSecret, resolveOauthToken, dataDir, nativeUpstreamRequest, nativeLoadAuthority });
  _cliExitTarget = ctx;
  const server = http.createServer((req, res) => {
    handleRequest(req, res, null, ctx).catch((err) => {
      try {
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: { type: 'oauth_proxy_error', message: err.message } }));
        }
      } catch {}
    });
  });
  // This server's plaintext requests feed the same counter the exit record reads.
  ctx.streamAccounting.track(server);
  server.on('error', (err) => {
    console.error('[oauth-proxy] server error:', err.message);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const onListening = () => {
      // The native port is derived from the ACTUAL bound port (never the requested one), so a lease of
      // 0 or a config mismatch cannot desynchronize the pair the fixture reserved.
      const boundPort = server.address().port;
      try {
        // This instance's OWN controller, closed by this instance's wrapped server close. A second live
        // server has its own, so neither can serve the other's registrations. A successor binds
        // the TLS listening socket it was handed instead of the port, so the native lane has no
        // re-bind window either.
        ctx.nativeListener = createNativeLeadListener({
          httpPort: boundPort,
          dataDir: ctx.dataDir,
          // The native lane is the same process carrying the same requests — one counter.
          streamAccounting: ctx.streamAccounting,
          // The default is the unowned library loader; a host test fixture may inject a gated loader to
          // force the admin readiness race at the real HTTP boundary.
          loadAuthority: ctx.nativeLoadAuthority || undefined,
          inheritedHandle: inherited ? inherited.nativeHandle : null,
          onAuthorizedRequest: (req, res, payload) => _handleNativeAuthorizedRequest(req, res, payload, ctx),
        });
        // Closing the HTTP server starts the native close immediately (see the wrapper for why the
        // listener's own 'close' event is not the trigger), and the caller's callback still waits for both.
        wrapHttpServerClose(server, ctx.nativeListener);
      } catch (err) {
        // A port whose successor is not a TCP port, or an unusable data directory, is a STATIC refusal:
        // this transport is simply unavailable and an mtls-v1 registration is told so. The HTTP proxy
        // itself is unaffected, and no alternate native port is invented.
        ctx.nativeListener = null;
        console.error(`[oauth-proxy] native lead listener unavailable: ${(err && err.code) || 'native_lead_listener_input_invalid'}`);
      }
      // The state that has no other authority arrives with the sockets and is registered
      // BEFORE this process answers anything -- the token table and the per-token last lead model.
      if (inherited && inherited.state) {
        tokens.importAll(inherited.state.tokens);
        leadWorkerPicks.importLastLeadModel(inherited.state.lastLeadModel);
      }
      // The identity prefix, from handoff (already loaded here) -- see handoff._lp.
      console.log(`[oauth-proxy] ${handoff._lp()} listening on http://${host}:${port}`);
      // Publish this process's durable identity and hand the same closure to /_health. A
      // successor publishes generation n+1 and the pid it took over from, so the record names the owner.
      const record = instanceRecord.publishInstanceRecord({
        dataDir: ctx.dataDir,
        port: boundPort,
        nativePort: ctx.nativeListener ? boundPort + 1 : null,
        accounting: ctx.streamAccounting,
        generation: inherited ? inherited.generation : 1,
        predecessorPid: inherited ? inherited.predecessorPid : null,
      });
      ctx.httpServer = server;
      ctx.boundPort = boundPort;
      ctx.nativePort = ctx.nativeListener ? boundPort + 1 : null;
      ctx.generation = record.generation;
      // The CLI arms the proxy's own linger once the record is published; an embedded start()
      // passes no lingerMs, so it can never exit the process that called it.
      if (lingerMs) handoff.armLinger({ lingerMs, ctx });
      if (!inherited) {
        resolve(server);
        return;
      }
      // `ready` is the predecessor's permission to stop accepting, so handoff.js sends it
      // only once this process is genuinely serving (state imported, identity published, TLS re-bound).
      handoff.announceInheritedStart({ ctx, inherited, record }).then(() => resolve(server));
    };
    // A successor binds the listening socket it was handed, never (port, host) again --
    // there is no moment in which the port has no owner.
    if (inherited && inherited.httpHandle) server.listen(inherited.httpHandle, onListening);
    else server.listen(port, host, onListening);
  });
}

module.exports = {
  start,
  getOauthToken,
  _readOauthToken,
  _readOauthFromEnv,
  _readOauthFromKeychain,
  _describeProbeError,
  _applyBudgetOutputCap,
  _logProxyRequest,
  legacyCallerEgressHeaders: legacyRelay.legacyCallerEgressHeaders,
  handleRequest,
  // Test seam (same convention as the other `_`-prefixed internals above): the legacy
  // post-body lifecycle, exercised directly with an injected fetch and an injected response
  // failure so exactly-once finalization and listener cleanup are provable without a live relay.
  _relayLegacyObserved: legacyRelay._relayLegacyObserved,
  EBIND_NOT_LOOPBACK,
  // Test seam: the context of the server THIS process started (null for an embedded caller that
  // never ran the CLI block). proxy-cli's SIGTERM handler reads it; nothing else may.
  _startedContext: () => _cliExitTarget,
};

// CLI mode: `node oauth-proxy.js` (or a handoff successor, spawned with an IPC channel).
if (require.main === module) require('./lib/model-proxy/proxy-cli').runCli();
