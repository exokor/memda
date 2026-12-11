'use strict';

// The access-methods ROUTE surface.
//
//   GET /api/access-methods[?machine=<id>] -> 200 descriptor (lib/access-methods.js)
//   POST /api/access-methods/preview[?machine=<id>]   -> 200 {ok, after, opens, closes, restartNeeded, …}
//   POST /api/access-methods/apply[?machine=<id>]     -> 200 {ok, changeIds, revertDeadline, descriptor}
//   POST /api/access-methods/confirm[?machine=<id>]   -> 200 {ok, changeId}
//   POST /api/access-methods/rollback[?machine=<id>]  -> 200 {ok, changeIds, descriptor}
//
// The GET is the READ route. The four POSTs are the WRITE routes: the thin HTTP shell
// over lib/access-methods-apply.js's `createAccessMethodsApply`, which owns preview/apply/confirm/
// rollback and every typed refusal. This module only resolves deps, parses the JSON body, maps the
// library's `{status, error}` verdict onto a JSON status + `code`, and writes JSON.
//
// Every route is machine-routed — a `?machine=<id>` or `X-CTM-Machine` request is forwarded
// to that box over the existing peer leg with the SAME `_machineRouted` wrapper lib/api/machine-pool.js
// uses (each route string is added to lib/remote-machine-proxy.js PROXIED_ROUTES), so a hub reads or
// DRIVES a peer's access methods exactly as it does its own.
//
// The body is passed straight to the library, which accepts a single change object, an
// array, or `{changes:[…]}` (lib/access-methods-apply.js `changeList`), and treats `{mode:'lan'|'away'}`
// as sugar for the `outbound_only` switch. The route never re-implements that normalization.
//
// The payload is per-machine state, so it is never cacheable — the header is set on BOTH writers.

const { registerApiRoutes } = require('../api-router');
const accessMethods = require('../access-methods');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

/** The descriptor deps: an injected builder (a test), else the real readers over the boot state. */
function _depsFor() {
  if (_deps && typeof _deps.buildDeps === 'function') return _deps.buildDeps();
  return accessMethods.createDefaultAccessMethodDeps((_deps && _deps.S) || {});
}

/** The write-side object: `createAccessMethodsApply(...)`'s result, or null when unwired. */
function _applyOps() {
  return (_deps && _deps.accessMethodsApply) || null;
}

// Resolve the proxy at CALL time — the configured dependency (production wires it through
// `configure({ remoteMachineProxy })`, server/init/14.js), else the real module lazily. Never a
// module-level require, so importing this thin route never loads lib/remote-machine-proxy.js's stack
// (mirrors lib/api/machine-pool.js's `_machineRouted`, which reads `S.remoteMachineProxy`).
function _remoteMachineProxy() {
  return (_deps && _deps.remoteMachineProxy) || require('../remote-machine-proxy');
}

function _send(res, status, payload) {
  if (res && typeof res.setHeader === 'function' && res.headersSent !== true) {
    try {
      res.setHeader('Cache-Control', 'no-store');
    } catch {
      /* expected: a non-Node response double has no header bag — the payload is unaffected */
    }
  }
  if (_deps && typeof _deps.sendJsonResponse === 'function') {
    _deps.sendJsonResponse(res, status, payload);
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

/**
 * The JSON body reader: the server's injected reader (server/parts/04-handle-memda.js
 * `readJsonRequestBody`, which resolves `{}` for an empty body, rejects a SyntaxError on bad JSON and
 * `Error('request_body_too_large')` over the limit), else the same shape read off the stream — so a
 * route test drives a real request object and both paths behave identically.
 */
function _readJson(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const limit = 1024 * 1024;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      size += buf.length;
      if (size > limit) {
        chunks.length = 0;
        reject(new Error('request_body_too_large'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (err) { reject(err); }
    });
    req.on('error', reject);
  });
}

/** A body-read failure as the typed status + `code` the client renders; never a stack trace. */
function _bodyFailure(error) {
  const message = String((error && error.message) || '');
  if (message === 'request_body_too_large') return { status: 413, code: 'request_body_too_large' };
  return { status: 400, code: 'invalid_body' };
}

/** Read + parse the JSON body, answering the caller itself on failure. `{ok, body}` on success. */
async function _bodyOrAnswer(req, res) {
  try {
    const body = await _readJson(req);
    // The library owns the body normalization (`changeList` accepts a single change, a bare array or
    // `{changes:[…]}`), so only a missing body is spelled as `{}` here — nothing is re-derived.
    return { ok: true, body: body === undefined || body === null ? {} : body };
  } catch (error) {
    const failure = _bodyFailure(error);
    _send(res, failure.status, { ok: false, code: failure.code, error: failure.code });
    return { ok: false };
  }
}

function _unavailable(res) {
  _send(res, 503, { ok: false, code: 'adapter_unavailable', error: 'adapter_unavailable' });
}

/**
 * The audiences still exposed after a change — the distinct `exposes.audience` of the rows
 * that are ON in the projected after-set, or `['nobody']` when the box opens nothing (the view's
 * `audienceWords('nobody')` reads "nothing"). The names are the client's; the ROWS come from the
 * library's `preview`, so this never re-derives a verdict.
 */
function _remainingAudiences(after) {
  const seen = [];
  for (const row of Array.isArray(after) ? after : []) {
    if (!row || row.state !== 'on') continue;
    const audience = row.exposes && row.exposes.audience;
    if (audience && !seen.includes(audience)) seen.push(audience);
  }
  return seen.length ? seen : ['nobody'];
}

/**
 * The `stale_preview` refusal: the body carries the `previewRevision` it previewed against
 * (descriptor `checkedAt`); apply refuses when a method changed since. The change ledger's newest
 * `at` is the observable "a method changed" fact, so a revision older than the newest change row is
 * stale. No revision (an older client, or curl) never refuses — the same tolerance
 * lib/access-methods-controller.js shows when it omits the field.
 */
async function _isStalePreview(previewRevision) {
  const rev = Number(previewRevision);
  if (!Number.isFinite(rev)) return false;
  let descriptor;
  try {
    descriptor = await accessMethods.buildAccessMethods(_depsFor());
  } catch {
    return false; // expected: an unreadable descriptor must never be the reason a write is refused
  }
  const changes = Array.isArray(descriptor && descriptor.changes) ? descriptor.changes : [];
  return changes.some((row) => row && Number(row.at) > rev);
}

async function handleAccessMethodsGet(req, res, url) {
  void req;
  void url;
  let descriptor;
  try {
    descriptor = await accessMethods.buildAccessMethods(_depsFor());
  } catch (error) {
    // REPORT: a descriptor that cannot be built is a 500 the card renders as "can't read this box",
    // never an unhandled rejection on the request path.
    _send(res, 500, { ok: false, error: 'access_methods_read_failed', message: (error && error.message) || 'unknown error' });
    return;
  }
  _send(res, 200, descriptor);
}

/**
 * POST /preview: the after-set and what it opens/closes. A pure projection — the
 * library performs NO write — and the response carries the client's own field names (`callerPath`,
 * `remainingAudiences`) alongside the library's.
 */
async function handleAccessMethodsPreview(req, res) {
  const ops = _applyOps();
  if (!ops) return _unavailable(res);
  const read = await _bodyOrAnswer(req, res);
  if (!read.ok) return;
  let result;
  try {
    result = await ops.preview(req, read.body);
  } catch (error) {
    // REPORT: a preview that cannot be projected is a 500, never an unhandled rejection.
    _send(res, 500, { ok: false, code: 'preview_failed', error: 'preview_failed' });
    return;
  }
  _send(res, 200, {
    ok: true,
    after: result.after,
    opens: result.opens,
    closes: result.closes,
    restartNeeded: result.restartNeeded === true,
    cutsOffCaller: result.cutsOffCaller === true,
    restartAppliesAt: result.restartAppliesAt || null,
    refused: Array.isArray(result.refused) ? result.refused : [],
    path: result.path,
    callerPath: result.path,
    remainingAudiences: _remainingAudiences(result.after),
  });
}

/** POST /apply: write through each method's home, then answer with the fresh descriptor. */
async function handleAccessMethodsApply(req, res) {
  const ops = _applyOps();
  if (!ops) return _unavailable(res);
  const read = await _bodyOrAnswer(req, res);
  if (!read.ok) return;
  if (await _isStalePreview(read.body.previewRevision)) {
    _send(res, 409, { ok: false, code: 'stale_preview', error: 'stale_preview' });
    return;
  }
  let result;
  try {
    result = await ops.apply(req, read.body);
  } catch (error) {
    // REPORT: an apply that throws is a 500 with a typed code, never a stack trace in the body.
    _send(res, 500, { ok: false, code: 'apply_failed', error: 'apply_failed' });
    return;
  }
  if (result && result.ok === true) {
    _send(res, 200, {
      ok: true,
      changeIds: Array.isArray(result.changeIds) ? result.changeIds : [],
      revertDeadline: result.revertDeadline === undefined ? null : result.revertDeadline,
      cutsOffCaller: result.cutsOffCaller === true,
      descriptor: result.descriptor,
    });
    return;
  }
  const code = (result && result.error) || 'not_changeable';
  _send(res, (result && result.status) || 409, {
    ok: false,
    code,
    error: code,
    ...(result && Array.isArray(result.refused) ? { refused: result.refused } : {}),
  });
}

/** POST /confirm: the owner keeps the change — the deadline is cleared. */
async function handleAccessMethodsConfirm(req, res) {
  const ops = _applyOps();
  if (!ops) return _unavailable(res);
  const read = await _bodyOrAnswer(req, res);
  if (!read.ok) return;
  const changeId = String(read.body.changeId || '');
  if (!changeId) {
    _send(res, 400, { ok: false, code: 'invalid_body', error: 'invalid_body' });
    return;
  }
  let result;
  try {
    result = ops.confirm(changeId);
  } catch (error) {
    _send(res, 500, { ok: false, code: 'confirm_failed', error: 'confirm_failed' });
    return;
  }
  // `markConfirmed` is true only for a pending (unconfirmed, unreverted) row; anything else is an
  // unknown/unconfirmable changeId, which the caller must be told plainly (the 404 class).
  if (!result || result.ok !== true) {
    _send(res, 404, { ok: false, code: 'unknown_change', error: 'unknown_change' });
    return;
  }
  _send(res, 200, { ok: true, changeId });
}

/** POST /rollback: replay the change's `from` and answer with the fresh descriptor. */
async function handleAccessMethodsRollback(req, res) {
  const ops = _applyOps();
  if (!ops) return _unavailable(res);
  const read = await _bodyOrAnswer(req, res);
  if (!read.ok) return;
  const changeId = String(read.body.changeId || '');
  if (!changeId) {
    _send(res, 400, { ok: false, code: 'invalid_body', error: 'invalid_body' });
    return;
  }
  let result;
  try {
    result = await ops.rollback(changeId);
  } catch (error) {
    _send(res, 500, { ok: false, code: 'rollback_failed', error: 'rollback_failed' });
    return;
  }
  if (result && result.ok === true) {
    _send(res, 200, {
      ok: true,
      changeIds: Array.isArray(result.changeIds) ? result.changeIds : [],
      descriptor: result.descriptor,
    });
    return;
  }
  const code = (result && result.error) || 'unknown_change';
  _send(res, (result && result.status) || 404, { ok: false, code, error: code });
}

// A machine-routed request is proxied to the named box; otherwise the local handler answers. The
// wrapper is the module-local copy of lib/api/machine-pool.js's `_machineRouted`, reading the proxy
// through the configured dependency (see `_remoteMachineProxy`) so this module needs no machine-pool
// state and stays off lib/remote-machine-proxy.js's import closure.
function machineRouted(route, local) {
  return (req, res, url) => (_remoteMachineProxy().isMachineRouted(req, url)
    ? _remoteMachineProxy().maybeProxyMachineRequest(req, res, url, { route })
      .then((handled) => (handled ? undefined : local(req, res, url)))
    : local(req, res, url));
}

function register() {
  registerApiRoutes('access-methods', [
    { method: 'GET', path: '/api/access-methods', handler: machineRouted('GET /api/access-methods', handleAccessMethodsGet) },
    { method: 'POST', path: '/api/access-methods/preview', handler: machineRouted('POST /api/access-methods/preview', handleAccessMethodsPreview) },
    { method: 'POST', path: '/api/access-methods/apply', handler: machineRouted('POST /api/access-methods/apply', handleAccessMethodsApply) },
    { method: 'POST', path: '/api/access-methods/confirm', handler: machineRouted('POST /api/access-methods/confirm', handleAccessMethodsConfirm) },
    { method: 'POST', path: '/api/access-methods/rollback', handler: machineRouted('POST /api/access-methods/rollback', handleAccessMethodsRollback) },
  ]);
}

module.exports = {
  configure,
  handleAccessMethodsGet,
  handleAccessMethodsPreview,
  handleAccessMethodsApply,
  handleAccessMethodsConfirm,
  handleAccessMethodsRollback,
  machineRouted,
  register,
};
