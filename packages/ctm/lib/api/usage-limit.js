'use strict';

// The usage-limit ROUTE SURFACE — three thin routes over lib/usage-limit/service.js's own verbs:
//
//   GET  /api/usage-limit/episodes                     -> { episodes: [...] }              (service.list)
//   POST /api/usage-limit/episodes/:key/resume         -> { ok:true, episodeKey, results } (service.resume)
//        refusals 404 episode_not_found · 409 episode_cleared · 409 resume_in_progress
//   PUT  /api/usage-limit/accounts/:identityRef/label  body { label }                     (service.setLabel)
//
// THE ROUTE ADDS NO DECISION. It never reads a provider file, never types a key and never computes an
// episode: it validates the request SHAPE and answers with the service's OWN result. The one thing
// this module owns is the HTTP spelling of the service's refusals (`status`/`code` -> status + JSON),
// exactly as lib/api/brand-window-routes.js spells its control plane's.
//
// No raw identity ref leaves this module: `list()` serves `accountKey` (the first-seen ordinal the
// reader already sees as "Account 1/2/…") and a display label, never the hash. The `:identityRef`
// capture in the PUT path keeps its name but carries that `accountKey`; a bare 64-hex
// hash still resolves for compatibility, and an address that resolves to nothing is 404
// `account_not_found`. Either way no raw account identity is disclosed.
//
// The hub forwards all three to the box that OWNS the episodes over the `?machine=` peer leg,
// so each row is wrapped in `_machineRouted` and the three keys are listed in
// lib/remote-machine-proxy.js#PROXIED_ROUTES. A request naming no machine is the unchanged local
// handler, byte for byte.
//
// Auth is NOT evaluated here: lib/auth-rules/init/03.js carries the three rows (the GET mirrors
// GET /api/providers/login-state — `read`, no mutation, `reach:'read'`; the two writes mirror the
// automated-input-into-a-session class, `POST /api/sessions/:id/queue-send` — `respond`, mutation
// true, step-up `remote`, `reach:'drive'`), because a route with no rule is `403 auth_rule_missing`
// by design. Those rows and this registration land together.
//
// WIRING: server/init/03.js requires this module, calls `configure({ usageLimitService, ... })` with
// the boot service and then `register()`. `register()` alone (the path tools/generate-route-golden.js
// exercises: require every lib/api/*.js and call `register()`) is still COMPLETE — the handlers
// resolve the service lazily and answer 503 `usage_limit_unavailable` when none is configured, rather
// than throwing at load.

const { registerApiRoutes } = require('../api-router');
const remoteMachineProxy = require('../remote-machine-proxy');
// The LEAF the configured service lives in, so a caller that wants only the
// service (lib/program/lane-create.js) does not drag this module's closure (api-router + the
// remote-machine proxy) into its blast radius — see lib/usage-limit/current-service.js.
const { setCurrentUsageLimitService, currentUsageLimitService } = require('../usage-limit/current-service');

// A resume body is `{signal?}` and a label body is `{label}` — two short fields. 16 KiB is generous
// for that and is this route's own bound, independent of the service's.
const MAX_BODY_BYTES = 16 * 1024;
const INVALID_JSON_BODY = 'invalid_json_body';
const REQUEST_BODY_TOO_LARGE = 'request_body_too_large';

let _deps = null;

/**
 * The OPTIONAL seam: pass the server's own wire helpers and the boot service, and they win over the
 * local fallbacks. Nothing on the boot path is required for `register()` to work — an unconfigured
 * module parses bodies with its own reader and answers 503 for the service verbs.
 */
function configure({ usageLimitService, sendJsonResponse, readJsonRequestBody } = {}) {
  _deps = {
    sendJsonResponse: typeof sendJsonResponse === 'function' ? sendJsonResponse : null,
    readJsonRequestBody: typeof readJsonRequestBody === 'function' ? readJsonRequestBody : null,
  };
  // The service is held by the LEAF (lib/usage-limit/current-service.js), so the
  // read seam costs a caller no part of this module's closure. `register()`-only callers configure
  // nothing and the leaf answers null; the boot wiring (server/init/03.js) lands here with the service.
  setCurrentUsageLimitService(usageLimitService);
}

/** The service, resolved PER CALL: a caller that configures it late (or replaces it) is observed
 *  truthfully, and this module never holds a second copy of any decision. */
function _service() {
  return currentUsageLimitService();
}

/** The injected sender when one was configured, else this module's own — which writes the same three
 *  headers the server's `sendJsonResponse` writes (Content-Type, Content-Length, Cache-Control:
 *  no-store), so a response is identical whichever path served it. */
function _send(res, status, payload) {
  const body = payload === undefined ? {} : payload;
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, body);
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

/**
 * The request body as JSON, with the server's own reader when one was injected and this module's own
 * bounded stream reader otherwise (the lib/api/brand-window-routes.js:83 idiom). The local reader is
 * what a bare `register()` uses, so it rejects `request_body_too_large` past the cap (keeping the
 * stream drained, so the 413 is not lost to an EPIPE) and `invalid_json_body` on a JSON syntax error.
 */
function _readJsonBody(req, limitBytes) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req, { limitBytes });
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return; // keep draining: a 413 sent with the body unread closes with RST (client sees EPIPE)
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (tooLarge) return reject(new Error(REQUEST_BODY_TOO_LARGE));
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(new Error(INVALID_JSON_BODY));
        return;
      }
      resolve(parsed);
    });
    req.on('error', (error) => reject(error));
  });
}

/**
 * Decode one path capture, mapping an unparseable escape to a NAMED 400 instead of
 * letting the URIError escape the handler as a 500. `%zz` (or a bare `%`) is a malformed request, not
 * a server fault, so it answers `invalid_key` / `invalid_identity_ref` — the same "the route validates
 * the request SHAPE" contract as `invalid_json_body`.
 * @param {string|undefined} raw the route's capture
 * @param {string} code the 400 code to answer with
 * @returns {{ok: true, value: string}|{ok: false, status: number, code: string}}
 */
function _decodePathValue(raw, code) {
  try {
    return { ok: true, value: decodeURIComponent(raw || '') };
  } catch (error) {
    // HANDLE: a malformed percent-escape is the caller's error, answered as a named 400 (never a 500).
    return { ok: false, status: 400, code };
  }
}

/** The parsed body as a plain object, or the NAMED failure the caller answers with. */
async function _readObjectBody(req) {
  let raw;
  try {
    raw = await _readJsonBody(req, MAX_BODY_BYTES);
  } catch (error) {
    const tooLarge = !!(error && error.message === REQUEST_BODY_TOO_LARGE);
    return { ok: false, code: tooLarge ? REQUEST_BODY_TOO_LARGE : INVALID_JSON_BODY };
  }
  if (raw === undefined || raw === null) return { ok: true, body: {} };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, code: INVALID_JSON_BODY };
  return { ok: true, body: raw };
}

async function _handleList(_req, res) {
  const service = _service();
  if (!service) return _send(res, 503, { ok: false, error: 'usage_limit_unavailable' });
  return _send(res, 200, { episodes: service.list() });
}

async function _handleResume(req, res, keyRaw) {
  const service = _service();
  if (!service) return _send(res, 503, { ok: false, error: 'usage_limit_unavailable' });
  const read = await _readObjectBody(req);
  if (!read.ok) {
    return _send(res, read.code === REQUEST_BODY_TOO_LARGE ? 413 : 400, { ok: false, error: read.code });
  }
  // Only `signal` is read (the UI posts `signal:'owner'`); the service owns its default and every
  // validation. An unrecognised signal rides through and the service treats a non-'owner' value as an
  // automatic caller — the same way it does for its own tick().
  const decoded = _decodePathValue(keyRaw, 'invalid_key');
  if (!decoded.ok) return _send(res, decoded.status, { ok: false, error: decoded.code });
  const key = decoded.value;
  const signal = typeof read.body.signal === 'string' && read.body.signal ? read.body.signal : 'owner';
  const result = await service.resume(key, { signal, requestedBy: read.body.requestedBy });
  if (result && result.ok) {
    return _send(res, 200, { ok: true, episodeKey: result.episodeKey, results: result.results });
  }
  return _send(res, (result && result.status) || 500, { ok: false, error: (result && result.code) || 'resume_failed' });
}

/** `:identityRef` is either a served `accountKey` (`'1'`, `'2'`, …) or a bare identity hash; the
 *  service resolves it and answers 404 `account_not_found` when it names no account it has served. */
async function _handleSetLabel(req, res, identityRefRaw) {
  const service = _service();
  if (!service) return _send(res, 503, { ok: false, error: 'usage_limit_unavailable' });
  const read = await _readObjectBody(req);
  if (!read.ok) {
    return _send(res, read.code === REQUEST_BODY_TOO_LARGE ? 413 : 400, { ok: false, error: read.code });
  }
  const decoded = _decodePathValue(identityRefRaw, 'invalid_identity_ref');
  if (!decoded.ok) return _send(res, decoded.status, { ok: false, error: decoded.code });
  const accountAddress = decoded.value;
  const label = read.body && typeof read.body.label === 'string' ? read.body.label : '';
  const result = service.setLabel(accountAddress, label);
  if (result && result.ok) return _send(res, 200, { ok: true, label: result.label });
  return _send(res, (result && result.status) || 500, { ok: false, error: (result && result.code) || 'label_write_failed' });
}

// A request naming ANOTHER machine is answered from that box over the peer-bearer leg. The
// shared wrapper (lib/remote-machine-proxy.js `machineRouted`, exported for exactly this reuse — the
// same one lib/api/sessions.js draws on) forwards the router's `params` to the local handler, so the
// two REGEX routes read their `:key`/`:identityRef` capture off `params['1']` unchanged.
const { machineRouted } = remoteMachineProxy;

function register() {
  registerApiRoutes('usage-limit', [
    { method: 'GET', path: '/api/usage-limit/episodes', handler: machineRouted('GET /api/usage-limit/episodes', (req, res) => _handleList(req, res)) },
    {
      method: 'POST',
      regex: /^\/api\/usage-limit\/episodes\/([^/]+)\/resume$/,
      handler: machineRouted('POST /api/usage-limit/episodes/:key/resume', (req, res, url, params) => _handleResume(req, res, params['1'])),
    },
    {
      method: 'PUT',
      regex: /^\/api\/usage-limit\/accounts\/([^/]+)\/label$/,
      handler: machineRouted('PUT /api/usage-limit/accounts/:identityRef/label', (req, res, url, params) => _handleSetLabel(req, res, params['1'])),
    },
  ]);
}

module.exports = { configure, register };
