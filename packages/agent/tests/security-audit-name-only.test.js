'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  NETWORK_ENDPOINT_CHECK,
  auditNetworkEndpoints,
  auditSecurityConfig,
} = require('../security/audit');

// auditNetworkEndpoints checks the hostname STRING only (validateSafeUrl never
// resolves a name). These tests pin that the result is labelled name-only, so no
// caller or report can read a clean endpoint as a full SSRF clearance.

test('auditNetworkEndpoints labels its finding name-only', () => {
  const findings = auditNetworkEndpoints(['http://127.0.0.1/admin']);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].code, 'unsafe-network-endpoint');
  assert.equal(findings[0].details.nameOnly, true);
  assert.match(findings[0].message, /name-only/i);
});

test('a hostname that passes the endpoint check is not presented as an SSRF clearance', () => {
  // A public NAME that may DNS-rebind to a private address passes this name-only check
  // and produces no finding -- the descriptor, not the finding, says so.
  const findings = auditNetworkEndpoints(['https://rebind.example/feed']);
  assert.deepEqual(findings, []);

  const result = auditSecurityConfig({ urls: ['https://rebind.example/feed'] });
  assert.equal(result.checks.networkEndpoints.nameOnly, true);
  assert.equal(result.checks.networkEndpoints.resolvesAddresses, false);
  assert.match(result.checks.networkEndpoints.note, /name/i);
});

test('the exported endpoint-check descriptor is frozen and name-only', () => {
  assert.equal(NETWORK_ENDPOINT_CHECK.nameOnly, true);
  assert.equal(NETWORK_ENDPOINT_CHECK.resolvesAddresses, false);
  assert.equal(Object.isFrozen(NETWORK_ENDPOINT_CHECK), true);
});
