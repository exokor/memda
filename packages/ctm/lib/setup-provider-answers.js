'use strict';

// Answers CTM relays to the browser for the provider setup routes
// (server.js apiSetupSaveProvider / apiSetupTestProvider).
// Memda's structured fields are forwarded by WHITELIST: a certificate
// inspection (subject, issuer, expiry, fingerprint, warnings), a TLS failure
// (code, tls, hint). Nothing else
// from the upstream body is copied, so a PEM can never ride along.

const CA_CERT_FIELDS = ['subject', 'issuer', 'valid_to', 'fingerprint256', 'is_ca', 'self_signed', 'warnings'];

function pickCaCert(caCert) {
  if (!caCert || typeof caCert !== 'object') return undefined;
  const out = {};
  for (const key of CA_CERT_FIELDS) if (caCert[key] !== undefined) out[key] = caCert[key];
  return out;
}

function providerSaveBody(ownerWrite) {
  return { ok: true, owner_write: ownerWrite.owner_write, ca_cert: pickCaCert(ownerWrite.ca_cert) };
}

// `err.upstream` is the parsed Memda body attached by server.js's requestMemdaData / memdaOwnerWrite.
function providerTestFailureBody(err) {
  const up = (err && err.upstream) || {};
  return {
    ok: false,
    error: err.message,
    code: typeof up.code === 'string' ? up.code : undefined,
    tls: typeof up.tls === 'boolean' ? up.tls : undefined,
    hint: typeof up.hint === 'string' ? up.hint : undefined,
  };
}

module.exports = { providerSaveBody, providerTestFailureBody };
