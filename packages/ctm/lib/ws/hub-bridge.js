'use strict';

// The BOX-side WS handlers for
// the hub-bridge lane over the hub-dialed CONTROL socket.
//
//   'hub-bridge-hello'    -> noteHello(ctx.ws, msg)         the hub identified its CONTROL link
//   'hub-bridge-response' -> noteResponse(msg)              the hub's reply to a box `hub-bridge-request`
//   'server-restarting'   -> noteHubRestarting(ctx.ws, msg) the hub announced a PLANNED restart on it
//
// All three types are `peerControl('read', false, 'never')` in lib/auth-rules.js, so `_authorizeWsMessage`
// in server.js admits them ONLY from the peer-control socket the hub dials with — a device-scope
// socket that lacks peer-control gets the normal `auth-error` refusal before dispatch ever runs.
//
// The third handler is
// the inbound half of the restart announcement (`server/parts/52-restart-guard.js` sends it on every
// control link it dialed). The machine id comes from the socket's own hello entry, never the frame.
//
// Follows lib/ws/misc.js's configure()/register() shape (deps threaded explicitly, never closed over
// from server.js); the handler bodies live in lib/hub-bridge-box.js's singleton.

const { registerWsHandlers } = require('../ws-router');

let _deps = null;

function configure({ noteHello, noteResponse, noteHubRestarting } = {}) {
  _deps = { noteHello, noteResponse, noteHubRestarting };
}

function register() {
  registerWsHandlers('hub-bridge', {
    'hub-bridge-hello': async (ctx, msg) => {
      if (_deps && typeof _deps.noteHello === 'function') _deps.noteHello(ctx.ws, msg);
    },
    'hub-bridge-response': async (ctx, msg) => {
      if (_deps && typeof _deps.noteResponse === 'function') _deps.noteResponse(msg);
    },
    'server-restarting': async (ctx, msg) => {
      if (_deps && typeof _deps.noteHubRestarting === 'function') _deps.noteHubRestarting(ctx.ws, msg);
    },
  });
}

module.exports = { configure, register };
