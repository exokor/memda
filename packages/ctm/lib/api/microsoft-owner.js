'use strict';

const { registerApiRoutes } = require('../api-router');

let _deps = null;

function configure(deps = {}) {
  _deps = deps;
}

function publicHandler(req, res, url) {
  return _deps.runtime.handlePublic(req, res, url);
}

function ownerHandler(req, res, url) {
  return _deps.runtime.handleApi(req, res, url);
}

function register() {
  registerApiRoutes('microsoft-owner-public', [
    { phase: 'api-cloudflare', method: 'GET', path: '/api/auth/owner/status', handler: publicHandler },
    { phase: 'api-cloudflare', method: 'GET', path: '/api/auth/microsoft/start', handler: publicHandler },
    { phase: 'api-cloudflare', method: 'GET', path: '/api/auth/microsoft/callback', handler: publicHandler },
  ]);
  registerApiRoutes('microsoft-owner', [
    { phase: 'api-authorized-early', method: 'GET', path: '/api/auth/owner/session', handler: ownerHandler },
    { phase: 'api-authorized-early', method: 'POST', path: '/api/auth/owner/activity', handler: ownerHandler },
    { phase: 'api-authorized-early', method: 'POST', path: '/api/auth/microsoft/logout', handler: ownerHandler },
    { phase: 'api-authorized-early', method: 'POST', path: '/api/setup/microsoft-owner/enrollment', handler: ownerHandler },
    { phase: 'api-authorized-early', method: 'GET', path: '/api/setup/microsoft-owner/candidates', handler: ownerHandler },
    { phase: 'api-authorized-early', method: 'POST', path: '/api/setup/microsoft-owner/bind', handler: ownerHandler },
    { phase: 'api-authorized-early', method: 'DELETE', path: '/api/setup/microsoft-owner/binding', handler: ownerHandler },
  ]);
}

module.exports = { configure, register };
