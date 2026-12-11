'use strict';

// @test-inputs: ../../../agent/http/auth.js ../../../shared/request-provenance.js

// Bounded auth-source fixture (developer-only; never part of the public
// payload). It is explicitly NOT a Memda daemon: no agent.js, no server.js, no
// brain, no native dependency, no scheduler — a single HTTP listener that
// authenticates with the ACTUAL Memda auth module and the VENDORED provenance
// copy, so the CTM producer → supervisor child env → proxy → consumer bearer
// contract is exercised causally rather than compared against a stub.
//
// Environment (assembled by the real supervisor's own spawnMemda() child env):
//   MEMDA_API_TOKEN          — the service bearer this listener checks
//   MEMDA_PORT               — the leased port it binds
//   TEST_AUTH_FIXTURE_MANIFEST — JSON expectation file created by the test
//
// The response carries hashes and booleans only — never a bearer, a cookie or a
// raw credential.

const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

const auth = require('@memda/agent/http/auth');
const provenance = require('@memda/shared/request-provenance');

function sha256(value) {
  return crypto.createHash('sha256').update(String(value === undefined || value === null ? '' : value)).digest('hex');
}

const manifest = JSON.parse(fs.readFileSync(process.env.TEST_AUTH_FIXTURE_MANIFEST, 'utf8'));
const serviceToken = String(process.env.MEMDA_API_TOKEN || '');
const port = Number(process.env.MEMDA_PORT);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  const send = (status, payload) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };

  // The SAME listener guard the real Memda server installs, from the SAME
  // vendored module (no re-implementation, no relaxation).
  if (auth.rejectInvalidOriginRequest(req, res)) return;

  // FIXTURE-ONLY settlement control: not a product endpoint and not
  // reachable from any product route. It requires the exact service bearer (never
  // the loopback shortcut), answers 200, and only after that response has been
  // flushed does this owned child close its listener and exit — which is the
  // actual ChildProcess close the parent composition waits for before it removes
  // its temporary operation root.
  if (url.pathname === manifest.settlePath) {
    if (req.method !== 'POST') return send(405, { error: 'method_not_allowed' });
    if (!auth.requireBearer(req, serviceToken)) return send(401, { error: 'Unauthorized' });
    send(200, { ok: true, settling: true });
    res.on('finish', () => {
      server.close(() => process.exit(0));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    });
    return;
  }

  const authorized = auth.isAuthorizedRequest(req, url.pathname, serviceToken);
  if (url.pathname !== manifest.probePath) {
    if (!authorized) return send(401, { error: 'Unauthorized' });
    return send(200, { ok: true, path: url.pathname });
  }

  const origin = provenance.inspectRequestOrigin(req);
  return send(authorized ? 200 : 401, {
    authorized,
    localTrust: auth.isLocalRequest(req),
    originState: origin.state,
    originPreserved: origin.state === 'valid' && origin.origin === manifest.remoteOrigin,
    hasForwardingMarker: provenance.hasProxyForwardingMarkers(req),
    hasUserCookie: Boolean(req.headers.cookie),
    hostIsLoopbackTarget: String(req.headers.host || '') === `127.0.0.1:${port}`,
    serviceTokenHash: sha256(serviceToken),
    observedBearerHash: sha256(String(req.headers.authorization || '').replace(/^Bearer\s+/iu, '')),
  });
});

server.listen(port, '127.0.0.1', () => {
  process.stdout.write(`TEST_AUTH_FIXTURE_READY port=${port} token=${sha256(serviceToken)}\n`);
});
