'use strict';

// The hub-side OWNER ROUTING seam for the document-review family.
//
// Today every `/api/reviews*` request is answered by THIS machine's `handleReviewApi` (api-reviews.js),
// even when the target lives on a box: the hub then answers from its own fs/DB, and for a path that
// exists on both machines it answers with the WRONG bytes, silently. This module is the
// one ownership decision, taken BEFORE the request body is read, that names the machine which owns the
// target and streams the box's own answer back.
//
//     the owner answers: this module never calls the local review handlers for a remote target.
//     `resolveReviewOwner` decides from the QUERY and HEADERS only (never the body — a POST body
//        streams unbuffered, so the decision must precede it). Local Map first, exactly as
//        lib/remote-machine-catalog.js's `getMirrorSessionMachine` implements it (the
//        relay-hijack fix: a LOCAL session id always wins).
//     no local fallback for a remote target — the hub may hold a DIFFERENT file at the same path,
//        so every remote outcome is the box's answer or a refusal.
//     a CLOSED route table (`REVIEW_ROUTE_TABLE`, 32 rows = 34 route×method keys): a key not in
//        the table classifies null and the local handler runs; a LOCAL-ONLY key with a machine is
//        400 `review_route_not_forwardable`; no prefix forwarding.
//     refusals use the session forwarder's exact 503 shape (lib/remote-session-forward.js
//        `_refuse`): `{ok:false, code:'machine_unreachable', error:'Machine <name> is unreachable',
//        machine, machineName, detail}` + `Retry-After: 2`.
//
// Dependency note: `lib/peer-stream-forward.js` is the byte-faithful streaming primitive (builtin-only
// leaf); the catalog is a dependency sink and `lib/remote-machine-create.js` is required LAZILY inside
// `_forwardedBy` (the same call-time require lib/remote-machine-proxy.js:406 uses) so this module adds
// no load-order edge of its own.

const {
  streamForward,
  buildTargetUrl,
  SESSION_REQUEST_HEADERS,
  SESSION_RESPONSE_HEADERS,
} = require('./peer-stream-forward');

const catalogDefault = require('./remote-machine-catalog');
const { buildPeerControlHeaders: buildPeerControlHeadersDefault } = require('./remote-machine-create');
// The hub renders the shell itself with its OWN origin, and writes the resource CSP for a
// proxied preview — the same two functions the local route uses, so the policies cannot drift.
const { resourceCsp, previewNamespace } = require('./file-preview');
const remoteScopesDefault = require('./review-remote-scopes');

// class ∈ 'forward' | 'hub-shell' | 'scope-routed' | 'refuse-remote' | 'local-only'.
// verbatim: [method, RegExp on pathname, class]. 33 rows cover the 35 route×method keys of
// (the `(?:file-raw|text)` and `(?:file-preview|serve-html)` rows cover 2 keys each).
const REVIEW_ROUTE_TABLE = Object.freeze([
  // [method, RegExp on pathname, class]
  ['GET', /^\/api\/reviews\/documents$/, 'forward'],
  ['GET', /^\/api\/reviews\/document$/, 'forward'],
  ['POST', /^\/api\/reviews\/document-review$/, 'forward'],
  ['GET', /^\/api\/reviews\/diff$/, 'forward'],
  ['POST', /^\/api\/reviews\/verify-commits$/, 'forward'],
  ['GET', /^\/api\/reviews\/diff-stat$/, 'forward'],
  ['GET', /^\/api\/reviews\/base-info$/, 'forward'],
  ['GET', /^\/api\/reviews\/file-lines$/, 'forward'],
  ['GET', /^\/api\/reviews\/file-resolve$/, 'forward'],
  ['GET', /^\/api\/reviews\/(?:file-raw|text)$/, 'forward'], // 2 keys
  ['GET', /^\/api\/reviews\/source$/, 'forward'],
  ['GET', /^\/api\/reviews\/commits$/, 'forward'],
  ['GET', /^\/api\/reviews\/commit-log$/, 'forward'],
  ['GET', /^\/api\/reviews\/branch$/, 'forward'],
  ['GET', /^\/api\/reviews\/tracked-projects$/, 'forward'],
  ['GET', /^\/api\/reviews\/file$/, 'forward'],
  ['PUT', /^\/api\/reviews\/file$/, 'forward'],
  ['GET', /^\/api\/reviews\/tree$/, 'forward'],
  ['POST', /^\/api\/reviews$/, 'forward'],
  ['GET', /^\/api\/reviews$/, 'forward'],
  ['GET', /^\/api\/reviews\/\d+$/, 'forward'],
  ['PUT', /^\/api\/reviews\/\d+$/, 'forward'],
  ['DELETE', /^\/api\/reviews\/\d+$/, 'forward'],
  ['POST', /^\/api\/reviews\/\d+\/comments$/, 'forward'],
  ['PUT', /^\/api\/review-comments\/\d+$/, 'forward'],
  ['DELETE', /^\/api\/review-comments\/\d+$/, 'forward'],
  ['GET', /^\/api\/reviews\/\d+\/compose$/, 'forward'],
  ['POST', /^\/api\/reviews\/refresh$/, 'forward'],
  // The BOX-side plan route — the one small JSON call the hub makes before it renders.
  ['GET', /^\/api\/reviews\/file-preview-scope$/, 'forward'],
  ['GET', /^\/api\/reviews\/(?:file-preview|serve-html)$/, 'hub-shell'], // 2 keys
  ['GET', /^\/api\/reviews\/file-preview-resource\/[a-f0-9]{32}\/.+$/, 'scope-routed'],
  ['POST', /^\/api\/reviews\/reveal$/, 'refuse-remote'],
  ['POST', /^\/api\/reviews\/sources$/, 'local-only'],
]); // 33 rows = 35 route×method keys (two rows cover 2 keys each)

const REVIEW_REQUEST_HEADERS = SESSION_REQUEST_HEADERS;
// the session response allowlist plus the two headers a review answer owns (`file-raw`
// sandbox CSP and the preview's referrer policy).
const REVIEW_RESPONSE_HEADERS = Object.freeze([...SESSION_RESPONSE_HEADERS, 'content-security-policy', 'referrer-policy']);

function _string(value, max = 200) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** as a pure function: the class of (method, pathname), or null when no row matches. */
function classifyReviewRoute(method, pathname) {
  const verb = _string(method, 12).toUpperCase();
  const target = String(pathname == null ? '' : pathname);
  if (!verb || !target) return null;
  for (const [rowMethod, pattern, cls] of REVIEW_ROUTE_TABLE) {
    if (rowMethod === verb && pattern.test(target)) return cls;
  }
  return null;
}

/**
 * "What instance id is THIS hub?"  — the SAME source lib/remote-machine-proxy.js's
 * `_localInstanceId` and lib/remote-machine-catalog.js's `_localInstanceIdFn` read. `deps.localInstanceId`
 * (string or thunk) is the test seam; an unminted identity returns '' so an unknown local id never
 * matches a box row.
 */
function _localInstanceId(deps) {
  const d = deps || {};
  if (typeof d.localInstanceId === 'string') return _string(d.localInstanceId, 160);
  if (typeof d.localInstanceId === 'function') {
    try { return _string(d.localInstanceId(), 160); } catch { return ''; /* expected: a faulty identity peer */ }
  }
  try {
    const identity = require('./instance-identity-access').getInstanceIdentity({ required: false });
    return _string(identity && identity.instanceId, 160);
  } catch {
    return ''; // expected: identity not minted yet; an unknown local id never matches a box row
  }
}

/** the forwarded-by hop header on an inbound request, or '' (lib/remote-machine-create.js:412). */
function _forwardedBy(req, deps) {
  const d = deps || {};
  if (typeof d.forwardedByOf === 'function') {
    try { return _string(d.forwardedByOf(req), 200); } catch { return ''; /* expected: a faulty peer */ }
  }
  try { return _string(require('./remote-machine-create').forwardedByOf(req), 200); }
  catch { return ''; /* expected: an unmounted create module is never evidence of a forward */ }
}

/** step 2: the machine naming this request — the query first, then the `x-ctm-machine` header. */
function _machineFromRequest(req, url) {
  const query = url && typeof url.searchParams !== 'undefined' ? url.searchParams.get('machine') : null;
  if (query !== null && query !== undefined) return _string(query, 160);
  const headers = (req && req.headers) || {};
  return _string(headers['x-ctm-machine'], 160);
}

/** step 3: the session id the request names, from `sessionId` then `session`. */
function _sessionIdFromQuery(url) {
  if (!url || typeof url.searchParams === 'undefined') return '';
  return _string(url.searchParams.get('sessionId') || url.searchParams.get('session'), 200);
}

/**
 * Pure apart from the injected catalog/identity/registry. Reads query + headers only.
 *
 * Branches, in this exact order:
 *   1. `X-CTM-Forwarded-By` present AND the query/header machine names a machine that is not this
 *      instance -> 400 `machine_forward_loop` (the A→B→A / A→B→C loop forbids).
 *   2. `?machine=` equal to this instance's id, or empty, and no mirror sessionId -> local.
 *   3. `?machine=<registered box>` -> remote(box); unregistered -> 404 `machine_unknown`.
 *   4. no machine, and `?sessionId=`/`?session=` is a mirror id -> remote(owner) (the mirror Map wins
 *      inside `getMirrorSessionMachine` — a LOCAL session id there resolves null and stays local).
 *   5. both given and they disagree -> 400 `review_owner_conflict`.
 *   6. otherwise local.
 *
 * @returns {{kind:'local'}
 *         | {kind:'remote', machine: object|null, mirror?: object, via:'machine'|'session'}
 *         | {kind:'refuse', status:400|404, code:'machine_forward_loop'|'machine_unknown'|'review_owner_conflict', machine:string}}
 */
function resolveReviewOwner(req, url, deps = {}) {
  const d = deps || {};
  const catalog = d.catalog || catalogDefault;
  const localId = _localInstanceId(d);

  // (1) one-hop guard: a request that was already forwarded to us and names a THIRD machine.
  const machine = _machineFromRequest(req, url);
  const forwardedBy = _forwardedBy(req, d);
  if (forwardedBy && machine && machine !== localId) {
    return { kind: 'refuse', status: 400, code: 'machine_forward_loop', machine };
  }

  // (3) the ONE ownership decision (local Map first, inside the catalog).
  const sessionId = _sessionIdFromQuery(url);
  const mirror = (catalog && typeof catalog.getMirrorSessionMachine === 'function')
    ? catalog.getMirrorSessionMachine(sessionId, d)
    : null;

  // (4) a named machine that is not this instance.
  if (machine && machine !== localId) {
    const row = typeof catalog.findMachine === 'function' ? catalog.findMachine(machine, d) : null;
    if (!row) return { kind: 'refuse', status: 404, code: 'machine_unknown', machine };
    // (5) both given and they disagree: the request names machine A but its session lives on B.
    if (mirror && mirror.machineInstanceId
      && _string(mirror.machineInstanceId, 160) !== _string(row.instanceId, 160)) {
      return { kind: 'refuse', status: 400, code: 'review_owner_conflict', machine };
    }
    return { kind: 'remote', machine: row, via: 'machine' };
  }

  // (2)/(6) this instance, or no machine named: a mirror sessionId still routes to its owner. The row
  // may be null (the box is registered but its row is unusable) — the refusal is the forwarder's
  // `machine_row_unavailable`, never a local read.
  if (mirror && mirror.machineInstanceId) {
    const row = typeof catalog.machineRowForMirror === 'function' ? catalog.machineRowForMirror(mirror, d) : null;
    return { kind: 'remote', machine: row, mirror, via: 'session' };
  }
  return { kind: 'local' };
}

function _sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  if (res.headersSent || res.writableEnded || res.destroyed) return true;
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
  return true;
}

function _refuseMessage(refusal) {
  switch (refusal.code) {
    case 'machine_forward_loop':
      return `This request was already forwarded to ${refusal.machine}; a forwarded request is never forwarded again`;
    case 'machine_unknown':
      return `Unknown machine: ${refusal.machine}`;
    case 'review_owner_conflict':
      return `The named machine ${refusal.machine} does not own the session this request names`;
    default:
      return refusal.code;
  }
}

/**
 * the session forwarder's exact refusal shape (lib/remote-session-forward.js `_refuse`), so the
 * client renders one message for both forwarders.
 * @returns {true} always — the request was answered here.
 */
function _refuseUnreachable(res, { machine, machineName, detail } = {}) {
  const label = _string(machineName, 200) || _string(machine, 160) || 'machine';
  const payload = {
    ok: false,
    code: 'machine_unreachable',
    error: `Machine ${label} is unreachable`,
    machine: _string(machine, 160),
    machineName: _string(machineName, 200),
    ...(detail ? { detail } : {}),
  };
  const body = JSON.stringify(payload);
  // A client that already hung up (the abort path) has a destroyed res: writing to it would only raise
  // a second, uninteresting error on the way out.
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    res.writeHead(503, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Retry-After': '2',
    });
    res.end(body);
  }
  return true;
}

// --- The preview split -----------------------------------------------------------

/** `/^\/api\/reviews\/file-preview-resource\/([a-f0-9]{32})\//` — the scope id, or ''. */
function scopedResourceId(pathname) {
  const match = /^\/api\/reviews\/file-preview-resource\/([a-f0-9]{32})\//.exec(String(pathname == null ? '' : pathname));
  return match ? match[1] : '';
}

/** the same query, minus what belongs to the first hop (token/machine). */
function _scopeSearch(url) {
  const params = new URLSearchParams((url && url.search) || '');
  params.delete('token');
  params.delete('machine');
  const text = params.toString();
  return text ? `?${text}` : '';
}

/**
 * The ONE fetch
 * every dial in this module uses. An injected `deps.fetchImpl` (the test seam) wins; otherwise the
 * process row-pinned fetch (lib/peer-row-fetch.js), resolved LAZILY at call time. A box row can
 * advertise a self-signed LAN-TLS url, which a bare `globalThis.fetch` can never dial
 * (`DEPTH_ZERO_SELF_SIGNED_CERT` — the defect); `peerRowFetch` pins the row's TLS options. Never
 * `globalThis.fetch`: this is the same default lib/api/sessions/init/01.js installs for the session
 * forwarder. The require is call-time so this module stays a leaf that adds no load-order edge.
 */
function _resolveFetchImpl(d) {
  if (typeof d.fetchImpl === 'function') return d.fetchImpl;
  return (url, init) => require('./peer-row-fetch').peerRowFetch(url, init);
}

/** the peer credential is the ONLY authorization on the wire (null when it cannot be built). */
function _peerHeaders(d, machineId) {
  const buildHeaders = typeof d.buildPeerControlHeaders === 'function'
    ? d.buildPeerControlHeaders
    : buildPeerControlHeadersDefault;
  try { return buildHeaders(d.env || process.env, { instanceId: machineId }); }
  catch { return null; /* expected: a faulty credential builder is a missing credential */ }
}

/** Write a body this hub OWNS (never a buffered box answer) with its own Content-Length. */
function _sendBody(res, status, body, contentType) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body == null ? '' : body));
  if (!res.headersSent && !res.writableEnded && !res.destroyed) {
    res.writeHead(status, { 'Content-Type': contentType, 'Content-Length': data.length });
    res.end(data);
  }
  return true;
}

/**
 * the hub asks the owning box for the preview PLAN (one small buffered JSON call), records the
 * scope it minted, and renders the shell itself — with the HUB's origin, because that is the origin
 * the browser reached. The box's own CSP never crosses (the resource hop's CSP is the hub's).
 */
async function _forwardHubShell(req, res, url, row, machineId, machineName, d, fetchImpl) {
  if (!row) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_row_unavailable' });
  if (_string(row.health, 40) === 'unreachable') {
    return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_unreachable' });
  }
  // Loaded at call time: lib/remote-machine-proxy.js is a dependency sink and this module adds no
  // load-order edge of its own (the same call-time-require rule `_forwardedBy` follows).
  const forward = typeof d.forwardMachineHttp === 'function'
    ? d.forwardMachineHttp
    : require('./remote-machine-proxy').forwardMachineHttp;
  let result;
  try {
    result = await forward({
      machine: row,
      pathname: '/api/reviews/file-preview-scope',
      search: _scopeSearch(url),
      method: 'GET',
      deps: {
        fetchImpl,
        env: d.env,
        // The credential builder is forwarded so ONE seam configures both hops (production passes
        // undefined and lib/remote-machine-proxy.js falls back to its own require).
        buildPeerControlHeaders: d.buildPeerControlHeaders,
        timeoutMs: d.planTimeoutMs,
        setTimeoutFn: d.setTimeoutFn,
        clearTimeoutFn: d.clearTimeoutFn,
      },
    });
  } catch (error) {
    return _refuseUnreachable(res, { machine: machineId, machineName, detail: _string(error && (error.code || error.name), 80) || 'machine_unreachable' });
  }
  if (!result || result.ok !== true) {
    // the refusal keeps this module's shape; the box/transport reason travels as `detail`.
    return _refuseUnreachable(res, {
      machine: machineId,
      machineName,
      detail: _string((result && (result.code || result.error)) || '', 120) || 'machine_unreachable',
    });
  }
  // A non-200 JSON answer is the box's own refusal (auth, denied, incomplete) and goes through verbatim.
  // Anything else is never relayed: box bytes with an arbitrary content type must not reach the hub's
  // origin without the hub's CSP, so it is the unreachable refusal instead.
  if (Number(result.status) !== 200) {
    if (!/^application\/json\b/i.test(_string(result.contentType, 200))) {
      return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'invalid_plan' });
    }
    return _sendBody(res, Number(result.status) || 502, result.text, 'application/json');
  }
  let plan = null;
  try { plan = JSON.parse(result.text); }
  catch { plan = null; /* expected: a non-JSON box answer is refused below, never rendered */ }
  if (!plan || typeof plan !== 'object') {
    return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'invalid_plan' });
  }
  // The scope lives in the BOX's Map; the hub remembers only where it came from, so the iframe's
  // follow-up resource requests (no project, no machine) can be routed back here.
  const remoteScopes = d.remoteScopes || remoteScopesDefault;
  if (plan.kind === 'shell' && plan.scope && plan.scope.id) {
    remoteScopes.record(plan.scope.id, _string((row && row.instanceId) || machineId, 160));
  }
  const renderPreview = typeof d.renderPreview === 'function'
    ? d.renderPreview
    : require('./file-preview-plan').renderPreview;
  return renderPreview(req, res, plan, { embed: url.searchParams.get('embed') === '1', machine: machineId });
}

/**
 * a resource request carries NO project and NO machine — the iframe only ever asks for the
 * path-only scope prefix — so `resolveReviewOwner` would answer 'local'. The hub's scope→machine map
 * is what routes it: a known id streams the box's bytes back under the HUB's security headers, an
 * unknown id falls through to the local handler untouched.
 */
async function _forwardScopedResource(req, res, url, d, fetchImpl) {
  const id = scopedResourceId(url && url.pathname);
  if (!id) return false;
  const remoteScopes = d.remoteScopes || remoteScopesDefault;
  const recorded = remoteScopes.lookup(id);
  if (!recorded) return false;
  const machineId = _string(recorded.machineInstanceId, 160);
  const catalog = d.catalog || catalogDefault;
  const row = typeof catalog.findMachine === 'function' ? catalog.findMachine(machineId, d) : null;
  const machineName = _string(row && row.displayName, 200);
  if (!row) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_row_unavailable' });
  if (_string(row.health, 40) === 'unreachable') {
    return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_unreachable' });
  }
  const peerHeaders = _peerHeaders(d, machineId);
  if (!peerHeaders) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'peer_credential_missing' });
  const target = buildTargetUrl(row.url, url);
  if (!target) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_url_invalid' });
  return streamForward(req, res, {
    targetUrl: target,
    peerHeaders,
    requestHeaders: REVIEW_REQUEST_HEADERS,
    // only the two body-describing headers cross; the hub writes no-store/nosniff/referrer/CSP
    // itself, keyed to the HUB's own namespace (so a box CSP can never be the policy in force).
    responseHeaders: ['content-type', 'content-length'],
    overrideResponseHeaders: (status) => (Number(status) === 200 ? {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': resourceCsp(previewNamespace(req, id)),
    } : {}),
    deadlineMs: d.deadlineMs,
    refuse: (detail) => _refuseUnreachable(res, { machine: machineId, machineName, detail }),
    fetchImpl,
    setTimeoutFn: d.setTimeoutFn,
    clearTimeoutFn: d.clearTimeoutFn,
  });
}

/**
 * Entry point, called FIRST in `handleReviewApi`. `true` = answered here (do NOT run the local
 * handler); `false` = run it.
 *
 * Never throws, and never reads `req` before it has decided.
 *
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {URL} url
 * @param {{catalog?, localInstanceId?, forwardedByOf?, buildPeerControlHeaders?, fetchImpl?, env?,
 *          deadlineMs?, setTimeoutFn?, clearTimeoutFn?, remoteScopes?, forwardMachineHttp?,
 *          renderPreview?}} [deps]
 * @returns {Promise<boolean>}
 */
async function maybeForwardReviewRequest(req, res, url, deps = {}) {
  const d = deps || {};
  // 1. A path this table does not classify is never routed — the request stream stays virgin.
  const cls = classifyReviewRoute(req && req.method, url && url.pathname);
  if (!cls) return false;

  // Resolve the ONE dial transport up front — the injected `deps.fetchImpl` when it is a
  // function, else the lazy row-pinned `peerRowFetch` — and hand it to every dial below (the scope
  // resource stream, the hub-shell plan, and the forward stream). Never a bare `globalThis.fetch`.
  const fetchImpl = _resolveFetchImpl(d);

  // 2. A scope-routed resource names no machine and no session — the iframe requests the
  //    path-only prefix — so the scope map decides, BEFORE the local path is considered.
  if (cls === 'scope-routed') return _forwardScopedResource(req, res, url, d, fetchImpl);

  // 3.: the ONE ownership decision.
  const owner = resolveReviewOwner(req, url, d);
  if (owner.kind === 'refuse') {
    return _sendJson(res, owner.status, {
      ok: false,
      code: owner.code,
      error: _refuseMessage(owner),
      ...(owner.machine ? { machine: owner.machine } : {}),
    });
  }
  if (owner.kind === 'local') return false;

  // 4.: remote from here on — every outcome is the box's answer or a refusal.
  const machine = owner.machine || null;
  const machineId = _string((machine && machine.instanceId) || (owner.mirror && owner.mirror.machineInstanceId), 160);
  const machineName = _string((machine && machine.displayName) || (owner.mirror && owner.mirror.machineName), 200);

  // the box plans (scope + identity), the hub renders the shell with its OWN CSP.
  if (cls === 'hub-shell') return _forwardHubShell(req, res, url, machine, machineId, machineName, d, fetchImpl);
  // `reveal` would run `open -R` on the box's screen, which the user cannot see.
  if (cls === 'refuse-remote') {
    return _sendJson(res, 409, { ok: false, code: 'review_remote_unsupported', machine: machineId });
  }
  // a LOCAL-ONLY key (review-source settings) edits THIS machine — a machine param is refused.
  if (cls === 'local-only') {
    return _sendJson(res, 400, { ok: false, code: 'review_route_not_forwardable', machine: machineId });
  }

  // 5. class 'forward' — refusals first, then the byte-faithful stream.
  if (!machine) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_row_unavailable' });
  if (_string(machine.health, 40) === 'unreachable') {
    return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_unreachable' });
  }

  const peerHeaders = _peerHeaders(d, machineId);
  if (!peerHeaders) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'peer_credential_missing' });

  // the same path and query, minus what belongs to the first hop (token/machine).
  const target = buildTargetUrl(machine.url, url);
  if (!target) return _refuseUnreachable(res, { machine: machineId, machineName, detail: 'machine_url_invalid' });

  return streamForward(req, res, {
    targetUrl: target,
    peerHeaders,
    requestHeaders: REVIEW_REQUEST_HEADERS,
    responseHeaders: REVIEW_RESPONSE_HEADERS,
    deadlineMs: d.deadlineMs,
    // the refusal body belongs to this forwarder — the same 503 machine_unreachable shape.
    refuse: (detail) => _refuseUnreachable(res, { machine: machineId, machineName, detail }),
    fetchImpl,
    setTimeoutFn: d.setTimeoutFn,
    clearTimeoutFn: d.clearTimeoutFn,
  });
}

module.exports = {
  REVIEW_ROUTE_TABLE,
  REVIEW_RESPONSE_HEADERS,
  resolveReviewOwner,
  maybeForwardReviewRequest,
  classifyReviewRoute,
  scopedResourceId,
};
