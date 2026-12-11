'use strict';

// The
// brand-window ROUTE SURFACE -- and nothing else. Three thin routes over the control plane's own
// exports, lib/brand-window-control.js's openBrandWindow / closeBrandWindow / resolveBrandWindow:
//
//   POST /api/brand-window/open    body { peers?, opener?, ttlMs? }  -> openBrandWindow({ peers, opener, ttlMs })
//   POST /api/brand-window/close   body { reason? }                  -> closeBrandWindow({ reason })
//   GET  /api/brand-window                                           -> resolveBrandWindow()
//
// THE ROUTE ADDS NO CALL OF ITS OWN. It never dials: it requires no HTTP client, no probe, no timer
// and no store, calls the module's exported function with the caller's values, and answers with the
// module's OWN result object, verbatim. Nothing about a precondition is re-derived here -- the control
// plane stays the one place that decides, and a refusal reaches the caller with its own `code` and
// `detail` (including `detail.unmet`, whose every entry is a code from the module's closed set).
//
// STATUS MAPPING (the module's result decides; the route only spells it):
//   * `ok === true`  -> 200 (the open actually happened).
//   * `ok === false` -> 409. A refusal is a STATE refusal, never a bad request, and the module's
//                       `code`/`detail` go out untouched -- `detail.code`, `detail.reason`,
//                       `detail.unmet`, `detail.unverifiable` and `detail.retryable` are all the
//                       module's own.
//   * a body that is not a JSON object -> 400 `invalid_json_body`; a body over this route's own cap
//                       -> 413 `request_body_too_large` (the same two codes its neighbour
//                       lib/api/owner-asks.js answers for the same two failures).
//   * GET answers 200 in EVERY state, on purpose: a closed window is a normal reading, not a refusal,
//                       and `resolveBrandWindow` is documented never to throw.
//
// In this build `openBrandWindow` still refuses by construction -- its four preconditions have no
// source yet (lib/brand-window-control.js's UNVERIFIABLE_PRECONDITIONS), and the capability flag
// `CTM_BRAND_WINDOW` defaults off -- so a 409 carrying the module's own `code`/`detail` is the
// CORRECT and EXPECTED answer from /open. The window stays OFF on a real machine either way; a later
// package that gives those preconditions a source changes this module's answers by changing the
// control plane, not by adding a second decision here.
//
// Same shape as lib/api/memory-sync-routes.js: a ROUTES table plus a `register()` that calls
// registerApiRoutes('<group>', ROUTES...), and `module.exports = { configure, register }`. Like
// lib/api/machines.js this is NEW surface -- there is no legacy handleApi branch to delete -- so
// api-router-parity's no-dual-dispatch rule is satisfied by construction. Auth is NOT evaluated here:
// lib/auth-rules/init/02.js carries the three rows (admin for the two writes, read for the GET, all
// three `loopbackOnly`, the writes `mutation: true`), because a window opens on the owner's own
// machine and only the owner's own loopback channel may reach it. A route with no rule is
// `403 auth_rule_missing` by design, so those rows and this registration land together.
//
// WIRING: `register()` ALONE IS A COMPLETE WIRING -- the boot site is
// server/init/03.js (`S.brandWindowApi = require(...); S.brandWindowApi.register();`) and it calls
// nothing else, so the module must not depend on an injected helper to work. It does not: it carries
// its own bounded body reader (`_readJsonBody`, the lib/api/owner-asks.js:83 idiom) and its own JSON
// writer, and those are the paths a bare `register()` uses -- which is also what
// tools/generate-route-golden.js exercises when it requires every lib/api/*.js and calls `register()`.
// `configure()` remains as the OPTIONAL seam the sibling modules carry (lib/api/owner-asks.js,
// lib/api/chrome-door.js): when a caller passes the server's own `readJsonRequestBody` /
// `sendJsonResponse`, those win. Nothing on the boot path calls it, so an injected-only reader would
// have left every write body dropped; the fallbacks exist so that cannot happen.

const { registerApiRoutes } = require('../api-router');

// A brand-window body is three short fields (`{peers, opener, ttlMs}`, or `{reason}`); 16 KiB is
// generous for that and is this route's own bound, independent of the module's.
const MAX_BODY_BYTES = 16 * 1024;
const INVALID_JSON_BODY = 'invalid_json_body';
const REQUEST_BODY_TOO_LARGE = 'request_body_too_large';

let _deps = null;

/**
 * The OPTIONAL seam: pass the server's own wire helpers and they win over this module's fallbacks.
 * Nothing on the boot path calls this (server/init/03.js requires the module and calls `register()`
 * only), so both arguments unwind to the local fallbacks below -- an unconfigured module parses and
 * answers by itself, exactly like lib/api/owner-asks.js.
 */
function configure({ sendJsonResponse, readJsonRequestBody } = {}) {
  _deps = {
    sendJsonResponse: typeof sendJsonResponse === 'function' ? sendJsonResponse : null,
    readJsonRequestBody: typeof readJsonRequestBody === 'function' ? readJsonRequestBody : null,
  };
}

/**
 * The control plane, resolved PER CALL rather than captured at load: a caller that replaces the
 * module's exports is then observed truthfully, and this module never holds a second copy of any
 * decision.
 */
function _control() {
  return require('../brand-window-control');
}

/** The injected sender when one was configured, else this module's own -- which writes the same three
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
 * bounded stream reader otherwise (the lib/api/owner-asks.js:83 idiom). The local reader is what the
 * BOOT path uses, so it is not a stand-in: it rejects `request_body_too_large` past the cap (keeping
 * the stream drained, so the 413 is not lost to an EPIPE) and `invalid_json_body` on a JSON syntax
 * error, which is exactly the pair lib/api/owner-asks.js:123-124 answers with.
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
 * The parsed body as a plain object, or the NAMED failure the caller answers with.
 *
 * `{}` for an empty body (both readers resolve `{}` for one), `invalid_json_body` for anything that
 * parses but is not a JSON object, and `request_body_too_large` past the route's cap. A JSON syntax
 * error and every other read fault are the caller's own 400, never a 5xx.
 *
 * @returns {Promise<{ok: true, body: object} | {ok: false, code: string}>}
 */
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

/** The module's own result, verbatim, with the status it implies: a genuine open is 200 and every
 *  refusal is the state refusal 409 (never a 400 -- the module names states, not syntax). */
function _answer(res, result) {
  return _send(res, result && result.ok === true ? 200 : 409, result);
}

async function _handleOpen(req, res) {
  const read = await _readObjectBody(req);
  if (!read.ok) {
    return _send(res, read.code === REQUEST_BODY_TOO_LARGE ? 413 : 400, { ok: false, error: read.code });
  }
  const { peers, opener, ttlMs } = read.body;
  // The three fields travel UNCHANGED: the module validates them, defaults nothing and refuses by
  // name, so the route neither coerces nor fills them in.
  return _answer(res, _control().openBrandWindow({ peers, opener, ttlMs }));
}

async function _handleClose(req, res) {
  const read = await _readObjectBody(req);
  if (!read.ok) {
    return _send(res, read.code === REQUEST_BODY_TOO_LARGE ? 413 : 400, { ok: false, error: read.code });
  }
  // Closing is idempotent and one-sided (the module's own contract), so its result is always
  // `ok: true` and always a 200 -- including the second close, which writes nothing.
  return _answer(res, _control().closeBrandWindow({ reason: read.body.reason }));
}

function _handleRead(_req, res) {
  // A closed window is the normal reading, not a refusal: the read answers 200 with the module's own
  // object, in every state.
  return _send(res, 200, _control().resolveBrandWindow());
}

// The route table, unwrapped. Exact paths only, so no row can shadow another (the router's prefix/
// regex scan order is irrelevant here).
const ROUTES = [
  { method: 'POST', path: '/api/brand-window/open', handler: (req, res) => _handleOpen(req, res) },
  { method: 'POST', path: '/api/brand-window/close', handler: (req, res) => _handleClose(req, res) },
  { method: 'GET', path: '/api/brand-window', handler: (req, res) => _handleRead(req, res) },
];

function register() {
  registerApiRoutes('brand-window', ROUTES);
}

module.exports = { configure, register };
