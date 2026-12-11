'use strict';

// The CTM WIRE SURFACE of the narrow memory read-through.
//
//   POST /api/population/read   (read + peerControl — NOT loopbackOnly)
//
// WHO CALLS IT. The LOCAL Memda of this machine, on behalf of a memory read it cannot answer
// itself, and — when this machine is the population primary — the paired machine's CTM over the
// pool peer leg. The auth rule row (lib/auth-rules.js) is `read` + peerControl; this handler
// INDEPENDENTLY proves the caller class before anything is read or dispatched, because a rule row is
// reach, not identity: a local caller must be authenticated AND provably on-box AND not a peer
// principal, and a peer caller must carry the CURRENT pool secret and resolve to a known, enabled,
// registered pool member. See lib/population-readthrough.js for the guards themselves.
//
// COMPOSITION ONLY. This module owns the HTTP mechanics (one bounded body read, one response) and
// nothing else: every decision — the closed operation vocabulary, the pinned digest/target, the
// primary's serving authority, the 15 s bounded forward or the co-located Memda call — lives in the
// helper. It never reads the DB, never starts work and never writes anything.

const { registerApiRoutes } = require('../api-router');
const readthroughModule = require('../population-readthrough');

const READ_PATH = readthroughModule.READ_PATH;
// The wire cap: generous next to the largest legal envelope, far below anything bulk.
const BODY_LIMIT_BYTES = readthroughModule.REQUEST_MAX_BYTES;

let _deps = {
  readthrough: null,
  readJsonRequestBody: null,
  sendJsonResponse: null,
};
let _registered = false;

function _defaultDeps() {
  return { readthrough: null, readJsonRequestBody: null, sendJsonResponse: null };
}

/**
 * SPARSE: only the keys a caller actually passes are applied, and the reader/writer are forwarded to
 * the helper so a single `configure` in lib/api/population.js wires both.
 */
function configure(deps = {}) {
  if (deps && typeof deps === 'object') {
    for (const key of ['readthrough', 'readJsonRequestBody', 'sendJsonResponse']) {
      if (deps[key] !== undefined && deps[key] !== null) _deps[key] = deps[key];
    }
  }
  return _deps;
}

function _resetForTests() {
  _deps = _defaultDeps();
  readthroughModule._resetForTests();
}

/** TEST ONLY: forget that the group was registered (the router throws on a duplicate registration). */
function _resetRegistrationForTests() {
  _registered = false;
}

/** Idempotent: the router throws on a duplicate exact registration, so the group lands exactly once. */
function register() {
  if (_registered) return;
  _registered = true;
  registerApiRoutes('population-read', [
    { method: 'POST', path: READ_PATH, handler: (req, res, url, params) => handlePopulationRead(req, res, url, params) },
  ]);
}

function sendJson(res, status, payload) {
  if (typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' });
  res.end(body);
}

/**
 * A bounded JSON body read: over the cap is a NAMED 413 and never an empty success, and malformed
 * JSON is a 400. The production reader enforces the limit itself; the local stream reader below is
 * the same contract, so an oversize body answers the same way in both configurations.
 */
function readJsonSafe(req) {
  if (typeof _deps.readJsonRequestBody === 'function') {
    return Promise.resolve()
      .then(() => _deps.readJsonRequestBody(req, { limitBytes: BODY_LIMIT_BYTES }))
      .then((body) => ({ ok: true, body: body && typeof body === 'object' ? body : {} }))
      .catch((error) => {
        const code = String((error && error.code) || '');
        const message = String((error && error.message) || '');
        if (code === 'request_body_too_large' || message === 'request_body_too_large' || Number(error && error.status) === 413) {
          return { ok: false, status: 413, code: 'population_read_request_too_large' };
        }
        return { ok: false, status: 400, code: 'population_read_request_invalid' };
      });
  }
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        chunks.length = 0; // stop buffering at the limit; the extra bytes are dropped
        finish({ ok: false, status: 413, code: 'population_read_request_too_large' });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) {
        finish({ ok: true, body: {} });
        return;
      }
      const parsed = (() => {
        try {
          return JSON.parse(text);
        } catch {
          return null;
        }
      })();
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        finish({ ok: false, status: 400, code: 'population_read_request_invalid' });
        return;
      }
      finish({ ok: true, body: parsed });
    });
    req.on('error', () => finish({ ok: false, status: 400, code: 'population_read_request_invalid' }));
    req.on('aborted', () => finish({ ok: false, status: 400, code: 'population_read_request_invalid' }));
    req.on('close', () => {
      if (!req.complete) finish({ ok: false, status: 400, code: 'population_read_request_invalid' });
    });
  });
}

/**
 * A ≤64-char label for a thrown dependency fault, taken from the error's own `code` (else
 * `name`). Deliberately never the message text and never the stack — a refusal body is not a place
 * to leak internals.
 */
function _errorName(err) {
  const code = err && typeof err.code === 'string' ? err.code : '';
  const name = err && typeof err.name === 'string' ? err.name : '';
  return String(code || name || 'error').slice(0, 64);
}

/**
 * The handler. It always settles the response itself (a thrown dependency answers a named 503, never
 * an unhandled rejection inside the route dispatcher), and the caller's own abort is propagated into
 * the helper so a disconnected Memda does not leave the forward running.
 */
async function handlePopulationRead(req, res) {
  const controller = new AbortController();
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    try {
      controller.abort(new Error('population_read_caller_aborted'));
    } catch {
      /* expected: an already-aborted controller ignores a second abort */
    }
  };
  if (req && typeof req.on === 'function') {
    req.on('aborted', onAbort);
    req.on('close', () => {
      if (!req.complete) onAbort();
    });
  }
  const settled = () => aborted === true || (res && res.writableEnded === true);
  try {
    const read = await readJsonSafe(req);
    if (settled()) return true;
    if (!read.ok) {
      sendJson(res, read.status, { ok: false, code: read.code, partial: true });
      return true;
    }
    const helper = _deps.readthrough && typeof _deps.readthrough.handleRead === 'function'
      ? _deps.readthrough
      : readthroughModule;
    const outcome = await helper.handleRead(req, read.body, { signal: controller.signal });
    if (settled()) return true;
    const status = Number(outcome && outcome.status) || 503;
    const body = outcome && outcome.body
      ? outcome.body
      // The read-through answered without a body at all — name that site so a box can tell it
      // apart from the eight other `population_read_failed` emitters.
      : { ok: false, code: 'population_read_failed', partial: true, cause: 'handler_no_body' };
    sendJson(res, status, body);
    return true;
  } catch (err) {
    // The read-through THREW (an unhandled dependency fault). `cause` names the site and
    // `error` carries only the error's own `code`/`name` — never its message text or stack.
    if (!settled()) {
      sendJson(res, 503, {
        ok: false,
        code: 'population_read_failed',
        partial: true,
        cause: 'handler_threw',
        error: _errorName(err),
      });
    }
    return true;
  }
}

module.exports = {
  READ_PATH,
  BODY_LIMIT_BYTES,
  configure,
  register,
  _resetForTests,
  _resetRegistrationForTests,
  handlePopulationRead,
  readJsonSafe,
};
