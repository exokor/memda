'use strict';

// small NEW module for the coding-CLI provider OAuth login broker cluster --
// GET /api/providers/login-state, POST /api/providers/:id/login and
// POST /api/providers/:id/login/code. This is
// a distinct "providers" concept from lib/api/setup.js's LLM-provider
// API-key setup (setup/providers, setup/save-provider, etc.): providerLoginBroker
// tracks OAuth login flows for coding-agent CLIs (claude/codex/gemini), not
// API-key-based model providers, so it gets its own module rather than
// extending setup.js. DISPATCH-ONLY: every route calls a providerLoginBroker
// method directly, no server.js function bodies to move.
//
// The POST routes carry a regex (`/^\/api\/providers\/([^/]+)\/login$/` and
// `/^\/api\/providers\/([^/]+)\/login\/code$/`)
// the legacy chain's own scanner never counted (the `[^/]` character class
// breaks tools/generate-route-golden.js's REGEX_RE, so this spec never showed
// up in lint/route-golden.json's chain -- see lib/api/sessions.js's group-5
// header for the same gap on /api/sessions/:id/interrupt etc.).

const { registerApiRoutes } = require('../api-router');
const remoteMachineProxy = require('../remote-machine-proxy');

let _deps = null;

function configure({ providerLoginBroker, readJsonRequestBody } = {}) {
  _deps = { providerLoginBroker, readJsonRequestBody };
}

// A sign-in request
// that names ANOTHER machine (`?machine=` / `X-CTM-Machine`) is answered from that box over the
// peer-bearer leg — the wrapper shape lib/api/misc-ops.js:41 uses. A request naming no machine
// (or THIS instance) is the unchanged local handler, byte for byte.
//
// Unlike misc-ops' routes (all exact paths), two of these are regex routes, so the wrapper
// forwards the router's `params` (api-router.js:136) as well: dropping it would read `params['1']`
// off undefined. `...args` keeps the local call identical to a directly-registered handler.
function _machineRouted(route, local) {
  return (...args) => {
    const [req, res, url] = args;
    return remoteMachineProxy.isMachineRouted(req, url)
      ? remoteMachineProxy.maybeProxyMachineRequest(req, res, url, { route })
        .then((handled) => (handled ? undefined : local(...args)))
      : local(...args);
  };
}

// getState() now awaits the CLI account probe (lib/coding-agent-auth), so both
// handlers are async — the api-router awaits handler promises before falling through.
async function handleProvidersLoginState(req, res) {
  const state = await _deps.providerLoginBroker.getState();
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(state));
}

// The POST opens a real login TAB (broker.start -> a CTM terminal session), so
// its body carries the optional `cwd` the tab opens in (default: the home directory).
async function handleProviderLogin(req, res, providerIdRaw) {
  const providerId = decodeURIComponent(providerIdRaw || '');
  let body = {};
  if (_deps.readJsonRequestBody) {
    try {
      body = (await _deps.readJsonRequestBody(req, { limitBytes: 16 * 1024 })) || {};
    } catch (error) {
      // HANDLE: an unreadable/oversized body is not a reason to refuse a sign-in —
      // the tab then opens in the default directory.
      body = {};
    }
  }
  const cwd = body && typeof body === 'object' && typeof body.cwd === 'string' ? body.cwd : '';
  const result = await _deps.providerLoginBroker.start(providerId, { cwd });
  res.writeHead(result.ok ? 200 : (result.status || 500), { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result));
}

// The code-return route. Body shaping only — the broker owns every
// validation (open flow, live tab, `codeEntry === 'paste'`, normalisation, state match) and
// the single PTY write, so this handler never decides anything about a code. An unreadable or
// oversized body simply arrives as `code: ''`, which the broker refuses as `code_format_invalid`.
async function handleProviderLoginCode(req, res, providerIdRaw) {
  const providerId = decodeURIComponent(providerIdRaw || '');
  let body = {};
  if (_deps.readJsonRequestBody) {
    try {
      body = (await _deps.readJsonRequestBody(req, { limitBytes: 16 * 1024 })) || {};
    } catch (error) {
      // HANDLE: an unreadable/oversized body is not a 500 — the missing code is the refusal.
      body = {};
    }
  }
  const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : '';
  const result = await _deps.providerLoginBroker.submitCode(providerId, { code });
  res.writeHead(result.status || 500, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(result));
}

function register() {
  registerApiRoutes('providers', [
    { method: 'GET', path: '/api/providers/login-state', handler: _machineRouted('GET /api/providers/login-state', (req, res) => handleProvidersLoginState(req, res)) },
    {
      method: 'POST',
      regex: /^\/api\/providers\/([^/]+)\/login$/,
      handler: _machineRouted('POST /api/providers/:id/login', (req, res, url, params) => handleProviderLogin(req, res, params['1'])),
    },
    {
      method: 'POST',
      regex: /^\/api\/providers\/([^/]+)\/login\/code$/,
      handler: _machineRouted('POST /api/providers/:id/login/code', (req, res, url, params) => handleProviderLoginCode(req, res, params['1'])),
    },
  ]);
}

module.exports = { configure, register };
