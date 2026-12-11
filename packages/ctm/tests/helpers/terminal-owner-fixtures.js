'use strict';

const { createDesktopOwnerAccess } = require('../../public/js/desktop-auth-bootstrap');

function ownerFixture(options = {}) {
  const calls = [];
  const sockets = [];
  // The identity answer is mutable state, not a mid-flight `configure({fetch})`. Re-configuring
  // during a held mint legitimately changes the access context (its epoch), which is the object of a
  // different test — this fixture instead lets a case flip the RAW `/api/auth/me` answer in place.
  const state = options.state || {};
  const location = { origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test', pathname: '/' };
  const fakeWindow = {
    location,
    document: options.document,
    URL,
    Headers,
    Request,
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
      calls.push({ url, method, init, input });
      if (url.pathname === '/api/auth/microsoft/logout' && options.logoutResponse) return options.logoutResponse;
      if (options.responses && options.responses[url.pathname]) return options.responses[url.pathname];
      if (url.pathname === '/api/auth/me' && state.refuseNext) {
        const refusal = state.refuseNext;
        state.refuseNext = null;
        if (refusal.gate) await refusal.gate;
        if (refusal.unreadable) return { ok: false, status: 401, json: async () => { throw new Error('not json'); } };
        return { ok: false, status: 401, json: async () => ({ error: 'unauthorized', auth_error: refusal.code || 'device_token_revoked' }) };
      }
      const payload = url.pathname === '/api/auth/owner/status'
        ? (options.status || { configured: true })
        : url.pathname === '/api/auth/me'
          ? (options.identity || { auth: { authenticated: true, source: 'microsoft-owner-session' } })
          : url.pathname === '/api/auth/owner/session'
            ? { csrfToken: 'csrf-fixture', sessionId: 'session-fixture', expiresAt: '2030-01-01T00:00:00Z', displayLabel: 'Owner' }
            : url.pathname === '/api/auth/ws-ticket'
              ? { ticket: `ticket-${calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length}` }
              : { ok: true };
      return { ok: true, status: 200, json: async () => payload };
    },
    WebSocket: class FakeWebSocket {
      constructor(url, protocols) { this.url = url; this.protocols = protocols; this.closed = false; this.listeners = []; sockets.push(this); }
      addEventListener(type, handler) { if (type === 'close') this.listeners.push(handler); }
      close(event = { code: 1000, reason: '' }) {
        this.closed = true;
        for (const handler of this.listeners.slice()) handler(event);
        if (typeof this.onclose === 'function') this.onclose(event);
      }
    },
  };
  const access = createDesktopOwnerAccess({ window: fakeWindow, legacyToken: 'old-device-token', ...(options.deps || {}) });
  return { access, calls, location, sockets, state, window: fakeWindow };
}

function deviceBootstrapFixture() {
  const calls = [];
  const sockets = [];
  const state = {};
  const deviceAuthFailures = [];
  const ownerAuthFailures = [];
  const location = { origin: 'https://ctm.example.test', protocol: 'https:', host: 'ctm.example.test', pathname: '/' };
  const fakeWindow = {
    location,
    URL,
    Headers,
    Request,
    fetch: async (input, init = {}) => {
      const url = new URL(typeof input === 'string' ? input : input.url, location.origin);
      calls.push({ url, init });
      if (url.pathname === '/api/auth/me' && state.refuseNext) {
        const refusal = state.refuseNext;
        state.refuseNext = null;
        if (refusal.gate) await refusal.gate;
        return { ok: false, status: 401, json: async () => ({ error: 'unauthorized', auth_error: refusal.code || 'device_token_revoked' }) };
      }
      const ticketCount = calls.filter((call) => call.url.pathname === '/api/auth/ws-ticket').length;
      const payload = url.pathname === '/api/auth/owner/status'
        ? { configured: true }
        : url.pathname === '/api/auth/me'
          ? { auth: { authenticated: true, source: 'device-token', deviceId: 'fixture-device-01' } }
          : url.pathname === '/api/auth/ws-ticket'
            ? { ticket: `fixture-device-ticket-${ticketCount}` }
            : {};
      return { ok: true, status: 200, json: async () => payload };
    },
    WebSocket: class FakeWebSocket {
      constructor(url, protocols) { this.url = url; this.protocols = protocols; this.closed = false; this.listeners = []; sockets.push(this); }
      addEventListener(type, handler) { if (type === 'close') this.listeners.push(handler); }
      close(event = { code: 1000, reason: '' }) {
        this.closed = true;
        for (const handler of this.listeners.slice()) handler(event);
        if (typeof this.onclose === 'function') this.onclose(event);
      }
    },
  };
  const access = createDesktopOwnerAccess({
    window: fakeWindow,
    legacyToken: 'fixture-legacy-token',
    onDeviceAuthRequired: (failure) => deviceAuthFailures.push(failure),
    onAuthRequired: (failure) => ownerAuthFailures.push(failure),
  });
  return { access, calls, deviceAuthFailures, location, ownerAuthFailures, sockets, state, window: fakeWindow };
}

module.exports = { ownerFixture, deviceBootstrapFixture };
