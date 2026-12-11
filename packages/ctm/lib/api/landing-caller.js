'use strict';

// The ONE
// loopback route the land CLI asks before it queues a mirror forward for a caller CTM did not start.
//
//   POST /api/landing/caller-verify   body { id, caller_lead: { harness, pid, cwd } }
//     200 { ok: true, caller: { id, harness } }
//     200 { ok: false, error: { code: 'caller_unverified', failed } }   (a verdict is DATA)
//     400 { ok: false, error: { code: 'invalid_json' } }                (a malformed body only)
//
// The CLI names the caller from its own environment and carries the process evidence
// (`caller_lead`); THIS box's CTM answers with a verdict (the process is only visible
// where it runs). The CLI decides nothing and holds no verifier or worker reader.
//
// Auth is loopback-only (lib/auth-rules/init/03.js), like its /api/hub-bridge/call sibling: a shell
// outside CTM holds no CTM_TOKEN, so a bearer would refuse every real caller. The verdict carries no
// authority (the box bridge re-verifies and vouches at send time).
//
// Same configure()/register() shape as lib/api/hub-bridge.js.

const { registerApiRoutes } = require('../api-router');

let _deps = null;

function configure({ verify } = {}) {
  // Sticky like lib/api/hub-bridge.js: a later partial configure() must not silently unwire the
  // injected verifier; an explicit `null` clears it back to the production default below.
  _deps = { verify: verify === undefined ? ((_deps && _deps.verify) || null) : verify };
}

/**
 * The production verifier. The sessions API dep bag (built at lib/api/sessions/parts/01-functions.js
 * `S._deps`) is resolved LAZILY at call time — never at wiring time, because the bag is assigned
 * while the server boots and the wiring line runs earlier. It carries the live-worker evidence the
 * verifier needs: `getSession` (the in-memory session map) ∩ `dbModule.listLiveWorkerSessions`.
 * With no bag set, the verifier fails closed (`failed:'unreadable'`).
 */
function _defaultVerify(input) {
  const deps = require('./sessions/state')._deps || {};
  return require('../landing/ext-caller').verifyExtCaller(deps, input);
}

function _verify() {
  return _deps && typeof _deps.verify === 'function' ? _deps.verify : _defaultVerify;
}

function _send(res, statusCode, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, statusCode, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(statusCode, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function _readJson(req) {
  if (_deps && typeof _deps.readJsonRequestBody === 'function') return _deps.readJsonRequestBody(req);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

/** Read a JSON body, or null when it is malformed (the caller answers 400). Mirrors hub-bridge.js. */
async function _body(req) {
  try {
    const parsed = await _readJson(req);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return null;
  }
}

/**
 * The verdict. A non-ok verdict is DATA with HTTP 200 (the CLI maps it to `session_required`);
 * only a malformed JSON body is a 400.
 */
async function handleCallerVerify(req, res) {
  const body = await _body(req);
  if (body === null) {
    return _send(res, 400, { ok: false, error: { code: 'invalid_json', message: 'request body is not valid JSON' } });
  }
  const verdict = await _verify()({
    id: body.id,
    callerLead: body.caller_lead && typeof body.caller_lead === 'object' ? body.caller_lead : null,
  });
  if (verdict && verdict.ok === true) {
    return _send(res, 200, { ok: true, caller: { id: verdict.id, harness: verdict.harness } });
  }
  return _send(res, 200, {
    ok: false,
    error: { code: 'caller_unverified', failed: (verdict && verdict.failed) || 'unreadable' },
  });
}

function register() {
  registerApiRoutes('landing-caller', [
    { method: 'POST', path: '/api/landing/caller-verify', handler: (req, res) => handleCallerVerify(req, res) },
  ]);
}

module.exports = { configure, register, handleCallerVerify };
