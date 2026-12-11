'use strict';

// @test-inputs: ../../lib/peer-identity.js

// The helpers SHARED by the two halves of the path-parity suite. Section 2 (the peer-lane
// matrix) stays in tests-e2e/path-parity-matrix.test.js and ships with the public export;
// section 1 (the three-leg matrix) needs the self-hosted relay and moved to
// the relay's own suite, plugins/relay/tests-e2e/path-parity-matrix-relay.test.js, which the OSS
// export never carries. The two files measure different things, but they boot a target the same way
// (a real LAN TLS listener, a real signed tunnel) and sign the same way, so these five
// boot/crypto helpers and the four fixture ids they thread through are ONE copy, required by both.

const crypto = require('node:crypto');

const { signatureBase } = require('../../lib/peer-identity');

// The fixture ids (one per matrix row's role) and the ingress mark the tree's listeners put on a
// socket they accepted (`lib/plugin-ingress.js`); CTM reads it in `ingressPolicy` to classify the
// request as plugin ingress.
const CALLER_ID = 'ctm-caller-matrix';
const TARGET_ID = 'ctm-target-matrix';
const COORD_ID = 'ctm-coord-matrix';
const INGRESS_PLUGIN = Symbol.for('ctm.ingress.plugin');

/** No plugin ingress mark: sign a GET upgrade over the path EXACTLY as sent, empty body (the rig pattern). */
const { publicKey: CALLER_PUBLIC, privateKey: CALLER_PRIVATE } = crypto.generateKeyPairSync('ed25519');
const CALLER_PUBLIC_B64 = CALLER_PUBLIC.export({ format: 'der', type: 'spki' }).toString('base64');

function signUpgrade(requestPath, { keyid = CALLER_ID, created, nonce } = {}) {
  const at = created === undefined ? Math.floor(Date.now() / 1000) : created;
  const n = nonce || crypto.randomBytes(12).toString('base64url');
  const digest = `sha-256=:${crypto.createHash('sha256').update(Buffer.alloc(0)).digest('base64')}:`;
  const base = signatureBase({ method: 'GET', path: requestPath, contentDigest: digest, created: at, nonce: n, keyid });
  const signature = crypto.sign(null, Buffer.from(base, 'utf8'), CALLER_PRIVATE).toString('base64');
  return {
    'content-digest': digest,
    'signature-input': `peer=("@method" "@path" "content-digest");created=${at};nonce="${n}";keyid="${keyid}";alg="ed25519"`,
    signature: `peer=:${signature}:`,
  };
}

function listen(server, portOrPath, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    if (host === undefined) server.listen(portOrPath, () => resolve());
    else server.listen(portOrPath, host, () => resolve());
  });
}

/** A fixture server keeps no registry a test can sweep, and an UPGRADED socket leaves its http
 *  server's own connection list, so track every accepted socket so teardown can always end it. */
function trackSockets(server) {
  const live = new Set();
  server.on('connection', (socket) => {
    live.add(socket);
    socket.on('close', () => live.delete(socket));
    socket.on('error', () => {}); // expected: a peer that destroys its half makes the fixture socket error
  });
  server.destroySockets = () => {
    for (const socket of live) socket.destroy();
  };
  return server;
}

function closeServer(server) {
  return new Promise((resolve) => {
    try {
      if (typeof server.destroySockets === 'function') server.destroySockets();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      server.close(() => resolve());
    } catch {
      resolve(); // expected: an already-closed fixture server is done
    }
  });
}

function fingerprintOf(certPem) {
  return new crypto.X509Certificate(certPem).fingerprint256.replace(/[:]/g, '').toLowerCase();
}

module.exports = {
  CALLER_ID,
  TARGET_ID,
  COORD_ID,
  INGRESS_PLUGIN,
  CALLER_PUBLIC_B64,
  signUpgrade,
  listen,
  trackSockets,
  closeServer,
  fingerprintOf,
};
