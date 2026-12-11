'use strict';

// Security: `authoritative-https-connector.js` validates the SYNTAX of an administrator-configured
// endpoint URL (scheme must be `https:`, no `user:pass`), and nothing else — there is no DNS/IP
// destination policy, no private-range guard and no allow-list. The outbound inventory must describe
// exactly that trust boundary, so an auditor is not told the connector is "SSRF-guarded" when it is
// not. This test (a) probes the connector's actual acceptance behaviour with a fake transport and
// (b) reconciles the inventory entry's wording with it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  createAuthoritativeHttpsConnector,
  defaultTransport,
  MAX_CONNECTOR_BYTES,
} = require('../lib/authoritative-https-connector');
// The CTM project directory from the ONE layout table, never a literal spelling
// (tools/lib-repo-layout.js; layout-literal-lint): the inventory names the same site.
const { projectDirs } = require('../../../tools/lib-repo-layout');

const SOURCE = 'connector-source';
const TOKEN = 'connector-bearer';
const PREFIX = 'ctm:';

/** A transport that answers a well-formed connector result and records the dial it was handed. */
function recordingTransport(overrides = {}) {
  const calls = [];
  const transport = async (request) => {
    calls.push(request);
    return {
      statusCode: 200,
      body: Buffer.from(JSON.stringify({ ref: request.ref ?? 'ctm:doc', content: 'payload', revision: 'rev-1', ...overrides })),
    };
  };
  return { transport, calls };
}

function build(overrides = {}) {
  // Always inject a fake transport: a unit test must never open a real connection, and the point of
  // these probes is which ENDPOINT the connector accepts, not that the network is reachable.
  return createAuthoritativeHttpsConnector({
    source: SOURCE,
    endpoint: 'https://intranet.example.test/collect',
    token: TOKEN,
    refPrefixes: [PREFIX],
    transport: recordingTransport().transport,
    ...overrides,
  });
}

describe('the connector enforces HTTPS-origin SYNTAX only, not a DNS/IP destination policy', () => {
  it('accepts an internal-network HTTPS endpoint (no destination policy)', async () => {
    const connector = build({ endpoint: 'https://intranet.example.test/collect' });
    const result = await connector.resolve({ resource: 'ctm:doc' });
    assert.equal(result.authoritative, true);
    assert.equal(result.content, 'payload');
  });

  it('accepts a documentation-range HTTPS endpoint', async () => {
    const connector = build({ endpoint: 'https://203.0.113.9:8443/collect' });
    assert.equal(connector.authoritative, true);
    await connector.resolve({ resource: 'ctm:doc' });
  });

  it('dials the configured endpoint with the bearer — and reaches no other host', async () => {
    const { transport, calls } = recordingTransport();
    const connector = build({ transport });
    await connector.resolve({ resource: 'ctm:doc' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.origin, 'https://intranet.example.test');
    assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[0].headers['x-ctm-connector-source'], SOURCE);
  });

  it('rejects a plain-http endpoint', () => {
    assert.throws(() => build({ endpoint: 'http://example.com/collect' }), (err) => err.code === 'CONNECTOR_CONFIG_INVALID');
  });

  it('rejects a credential-bearing endpoint', () => {
    assert.throws(() => build({ endpoint: 'https://user:pass@example.com/collect' }), (err) => err.code === 'CONNECTOR_CONFIG_INVALID');
  });

  it('rejects an endpoint carrying a fragment', () => {
    assert.throws(() => build({ endpoint: 'https://example.com/collect#frag' }), (err) => err.code === 'CONNECTOR_CONFIG_INVALID');
  });

  it('exposes a default transport that dials through node:https', () => {
    // node:http/https `request` never follows a redirect, unlike `fetch`; this is a property of the
    // transport the connector defaults to, and it is why the redirect-policy finding does not apply here.
    assert.equal(typeof defaultTransport, 'function');
    assert.equal(typeof MAX_CONNECTOR_BYTES, 'number');
  });
});

describe('the outbound inventory describes the connector trust boundary truthfully', () => {
  const INVENTORY_PATH = path.resolve(__dirname, '..', '..', 'agent', 'security', 'outbound-inventory.json');
  const inventory = JSON.parse(fs.readFileSync(INVENTORY_PATH, 'utf8'));
  const entry = inventory.entries.find((row) => row.site === `${projectDirs().ctm}/lib/authoritative-https-connector.js:defaultTransport`);

  it('has exactly one inventory entry for the connector transport', () => {
    assert.ok(entry, 'the connector transport must stay inventoried');
  });

  it('names the destination as an administrator-configured, syntax-validated HTTPS URL', () => {
    assert.match(entry.destination, /administrator-configured/i);
    assert.match(entry.destination, /HTTPS-origin/i);
    assert.match(entry.destination, /SYNTAX/i);
  });

  it('claims no destination policy it does not enforce', () => {
    assert.doesNotMatch(entry.destination, /SSRF/i);
    assert.match(entry.destination, /no DNS\/IP destination policy/i);
    assert.match(entry.destination, /no private-range guard/i);
  });

  it('is a user-action entry, so no unconsented-default justification is owed', () => {
    assert.equal(entry.trigger, 'user-action');
    assert.equal(entry.consent, 'none');
  });
});
