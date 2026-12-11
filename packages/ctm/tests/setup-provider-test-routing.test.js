'use strict';

// The Edit dialog's legacy Test button (`/api/setup/test-provider`) must
// thread `caCert` the same way `/api/models/test-connection` does, otherwise
// the Edit dialog advertises a CA field whose own Test ignores it. Covers the
// two pure decision points server.js's `apiSetupTestProvider` delegates to.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  shouldRouteOllamaTestViaOwner,
  buildOwnerTestConnectionBody,
} = require('../lib/setup-provider-test-routing');

test('shouldRouteOllamaTestViaOwner: default local Ollama with no CA keeps the raw localhost probe', () => {
  assert.equal(shouldRouteOllamaTestViaOwner({ baseUrl: '', caCert: '' }), false);
  assert.equal(shouldRouteOllamaTestViaOwner({ baseUrl: 'http://127.0.0.1:11434', caCert: '' }), false);
  assert.equal(shouldRouteOllamaTestViaOwner({ baseUrl: 'http://localhost:11434/', caCert: '' }), false);
});

test('shouldRouteOllamaTestViaOwner: a custom base URL routes via the owner-test path even with no CA', () => {
  assert.equal(shouldRouteOllamaTestViaOwner({ baseUrl: 'https://box-a.example.internal:11434', caCert: '' }), true);
});

test('shouldRouteOllamaTestViaOwner: a CA on the DEFAULT local URL still routes via the owner-test path (the self-review rule lives in the client, not here — the row itself may be legitimately CA-bearing even at the default URL)', () => {
  assert.equal(shouldRouteOllamaTestViaOwner({ baseUrl: '', caCert: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----' }), true);
});

test('buildOwnerTestConnectionBody: threads caCert alongside the existing fields', () => {
  const body = buildOwnerTestConnectionBody({
    type: 'ollama',
    baseUrl: 'https://box-a.example.internal:11434',
    caCert: '  -----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----  ',
  });
  assert.deepEqual(body, {
    type: 'ollama',
    baseUrl: 'https://box-a.example.internal:11434',
    caCert: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----',
  });
});

test('buildOwnerTestConnectionBody: a blank/whitespace-only caCert is omitted, not sent as an empty string (blank means keep/use-stored on the Memda side)', () => {
  const body = buildOwnerTestConnectionBody({ type: 'ollama', caCert: '   ' });
  assert.equal('caCert' in body, false);
});

test('buildOwnerTestConnectionBody: apiKey/customHeaders/authMethod are only included when truthy, matching the pre-existing wire shape', () => {
  const body = buildOwnerTestConnectionBody({ type: 'openai' });
  assert.deepEqual(body, { type: 'openai' });
});

// ---- What CTM relays from Memda's provider answers ----
const fsAnswers = require('node:fs');
const pathAnswers = require('node:path');
const { providerSaveBody, providerTestFailureBody } = require('../lib/setup-provider-answers');

const PEM_MARK = 'BEGIN CERTIFICATE';
function assertNoPem(body) {
  for (const [key, value] of Object.entries(JSON.stringify(body) ? JSON.parse(JSON.stringify(body)) : {})) {
    assert.ok(!JSON.stringify(value).includes(PEM_MARK), `field ${key} must not carry a PEM`);
  }
}

test('providerSaveBody forwards the certificate inspection and drops every non-whitelisted field, PEM included', () => {
  const inspection = { subject: 'CN=leaf', issuer: 'CN=root', valid_to: '2026-10-01T00:00:00.000Z', fingerprint256: 'AB:CD', is_ca: false, self_signed: false, warnings: ['This is a server certificate, not an authority. It expires on 2026-10-01T00:00:00.000Z.'] };
  const body = providerSaveBody({ owner_write: 'memda-api', ca_cert: { ...inspection, pem: `-----${PEM_MARK}-----\nabc`, ca_cert_pem: `-----${PEM_MARK}-----` } });
  assert.deepEqual(body.ca_cert, inspection);
  assert.equal(body.ok, true);
  assert.equal(body.owner_write, 'memda-api');
  assertNoPem(body);
  assert.equal(providerSaveBody({ owner_write: 'x' }).ca_cert, undefined, 'no certificate in the request -> no ca_cert key in the answer');
});

test('providerTestFailureBody forwards code, tls and hint next to the error', () => {
  const err = Object.assign(new Error('fetch failed: SELF_SIGNED_CERT_IN_CHAIN'), { status: 400, upstream: { error: 'x', code: 'SELF_SIGNED_CERT_IN_CHAIN', tls: true, hint: 'Paste that authority\'s root certificate', leak: `-----${PEM_MARK}-----` } });
  const body = providerTestFailureBody(err);
  assert.deepEqual(JSON.parse(JSON.stringify(body)), { ok: false, error: 'fetch failed: SELF_SIGNED_CERT_IN_CHAIN', code: 'SELF_SIGNED_CERT_IN_CHAIN', tls: true, hint: 'Paste that authority\'s root certificate' });
  assertNoPem(body);
  assert.deepEqual(JSON.parse(JSON.stringify(providerTestFailureBody(new Error('boom')))), { ok: false, error: 'boom' });
});

test('server.js wires the two provider handlers through the relay helpers', () => {
  const src = require('./helpers/source-slice').readLogicalSource('packages/ctm/server.js');
  // apiSetupSaveProvider / apiSetupTestProvider live in
  // lib/api/setup-wizard-handlers.js (behind the `_deps` seam), so the two relay-helper call
  // sites now live in that module; read both, deps prefix stripped (the same precedent as the other moved handlers).
  const moved = fsAnswers.readFileSync(pathAnswers.join(__dirname, '..', 'lib', 'api', 'setup-wizard-handlers.js'), 'utf8')
    .replace(/\b_deps\./g, '').replace(/\nmodule\.exports = [\s\S]*$/, '')
    .replace(/require\('\.\.\/\.\.\//g, "require('./").replace(/require\('\.\.\//g, "require('./lib/");
  const wiring = `${src}\n${moved}`;
  assert.match(wiring, /setupProviderAnswers\.providerSaveBody\(ownerWrite\)/);
  assert.match(wiring, /setupProviderAnswers\.providerTestFailureBody\(e\)/);
  assert.match(src, /upstream: upstream\.json/);
});
