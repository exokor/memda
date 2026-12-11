'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');

const ctmContextClient = require('../memory/ctm-context-client');
const {
  classifyCtmOperationalQuery,
  lookupCtmOperationalContext,
  renderCtmOperationalContext,
} = require('../memory/ctm-operational-context');

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('classifies CTM primary phone URL questions as operational context', () => {
  const result = classifyCtmOperationalQuery('what is the url for my mobile to access the CTM primary');
  assert.equal(result.required, true);
  assert.ok(result.matched.includes('ctm'));
  assert.ok(result.matched.includes('remote_access'));
});

test('looks up CTM setup/network and session-memory evidence together', async (t) => {
  ctmContextClient.resetApiState();
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url === '/api/setup/network') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        port: 3456,
        current_origin: 'http://127.0.0.1:3456',
        allowed_origins: ['https://relay.example.test'],
        microsoft_dev_tunnel: {
          available: true,
          signed_in: true,
          mobile_url: 'https://relay.example.test/m/',
          managed_tunnel: {
            running: true,
            mobile_url: 'https://relay.example.test/m/',
            access_mode: 'private_microsoft',
          },
        },
        tailscale: {
          available: true,
          mobile_url: 'https://host.ts.net:3456/m/',
        },
      }));
      return;
    }
    if (req.url.startsWith('/api/ctm/session-memory/search?')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        source: 'ctm-api',
        backend_source: 'ctm-db',
        results: [{
          session_id: 'ctm-1',
          title: 'mobile access fix',
          timestamp: '2026-05-15T06:59:34.697Z',
          snippet: 'Current working phone URL: https://relay.example.test/m/',
        }],
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found' }));
  });
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const result = await lookupCtmOperationalContext({
    query: 'what is the url for my mobile to access the CTM primary',
  }, {
    env: { CTM_API_BASE_URL: baseUrl },
    cooldownMs: 0,
  });

  assert.equal(result.required, true);
  assert.equal(result.ok, true);
  assert.equal(result.remote_access.best_mobile_url, 'https://relay.example.test/m/');
  assert.equal(result.session_results.length, 1);
  assert.match(result.context_text, /Current best phone URL: https:\/\/relay\.example\.test\/m\//);
  assert.match(result.context_text, /Do not use unrelated DDEV/);
  assert.ok(seen.includes('/api/setup/network'));
  assert.ok(seen.some((url) => url.startsWith('/api/ctm/session-memory/search?')));
});

test('renders no-guess policy when CTM evidence is unavailable', () => {
  const text = renderCtmOperationalContext({
    required: true,
    ok: false,
    remote_access: null,
    session_results: [],
  });
  assert.match(text, /No verified CTM remote URL/);
  assert.match(text, /Do not guess/);
  assert.match(text, /DDEV/);
});
