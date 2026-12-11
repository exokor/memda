'use strict';

// SEC lane — `/api/instance/manifest` CORS must be a credential-less,
// exact-origin echo. The cross-origin reader is the desktop profile probe
// (`public/index.html` `_probeClientProfileEndpoint`, driven by `public/js/root-profile-actions.js`):
// a page on one local origin GETs a sibling instance's manifest to identify it before switching. The
// manifest body is caller-independent (`apiInstanceManifest` ignores `req`) and the read is authorized
// by loopback trust, not a cookie, so the probe needs NO credentials. The route therefore echoes the
// EXACT configured Origin (normalized to scheme://host[:port]) so the probe can READ the response, but
// must never send `Access-Control-Allow-Credentials: true`, and never reflect an arbitrary Origin.
//
// The unit under test (`_manifestCorsHeaders`) is pure except for `S.parseAllowedOrigins`,
// `S.serverConfig` and `process.env`, so it is exercised directly in a VM against the REAL
// `parseAllowedOrigins` (the exact-match normalizer). No server is booted and no DB is opened.

// @test-inputs: ../server/parts/48-api-instance.js ../lib/transport-security.js

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const { extractFunctionSource } = require('./helpers/source-slice');
const { parseAllowedOrigins } = require('../lib/transport-security');

// Exercise the RUNTIME body (server/parts/48-api-instance.js — the file server.js requires), not the
// pre-split logical source: the split retargeted the free identifiers to `S.`, so the part file is the
// source that actually answers a request.
const partSource = fs.readFileSync(path.join(__dirname, '..', 'server', 'parts', '48-api-instance.js'), 'utf8');
const { text: fnSource } = extractFunctionSource(partSource, '_manifestCorsHeaders', { kind: 'function' });

// Build one isolated `_manifestCorsHeaders` from the runtime part source. `env` seeds
// `process.env` (CTM_PROFILE_PROBE_ORIGINS) and `allowedOrigins` seeds the `S.serverConfig` fallback,
// so a test can pin either arm of the `||` the real function reads.
function headersFor({ env = {}, allowedOrigins = '' } = {}) {
  const sandbox = {
    S: { parseAllowedOrigins, serverConfig: { CTM_ALLOWED_ORIGINS: allowedOrigins } },
    process: { env: { ...env } },
    Set,
    String,
  };
  vm.createContext(sandbox);
  vm.runInContext(`${fnSource}\nthis.__headers = _manifestCorsHeaders;`, sandbox);
  // Spread into THIS realm's Object.prototype so `deepEqual` compares by value, not realm identity.
  return (origin) => ({ ...sandbox.__headers(origin === undefined ? { headers: {} } : { headers: { origin } }) });
}

test('no Origin (a local CLI/hook/curl/Node client) yields no CORS headers at all', () => {
  const headers = headersFor({ allowedOrigins: 'https://app.example.com' });
  assert.deepEqual(headers(undefined), {});
  assert.deepEqual(headers(''), {});
});

test('an allowed origin is echoed exactly, WITHOUT Allow-Credentials, and varies by Origin', () => {
  const headers = headersFor({ allowedOrigins: 'https://app.example.com' });
  const out = headers('https://app.example.com');
  assert.deepEqual(out, {
    'Access-Control-Allow-Origin': 'https://app.example.com',
    Vary: 'Origin',
  });
  // The finding: a credentialed cross-origin read must not be permitted.
  assert.equal('Access-Control-Allow-Credentials' in out, false, 'no credentialed read');
  // And the response depends on the request Origin, so it must say so.
  assert.equal(out.Vary, 'Origin');
});

test('a look-alike origin (suffix) is refused, never reflected', () => {
  const headers = headersFor({ allowedOrigins: 'https://app.example.com' });
  assert.deepEqual(headers('https://app.example.com.evil.test'), {});
  assert.deepEqual(headers('https://evil.test/app.example.com'), {});
});

test('scheme, host and port must all match exactly', () => {
  const headers = headersFor({ allowedOrigins: 'https://app.example.com' });
  assert.deepEqual(headers('http://app.example.com'), {}, 'scheme differs');
  assert.deepEqual(headers('https://app.example.com:8443'), {}, 'port differs');
  assert.deepEqual(headers('https://APP.example.com'), {}, 'a non-browser uppercase spelling is not a member');
  assert.deepEqual(headers('https://app.example.com/'), {}, 'a trailing slash is not the Origin grammar');
});

test('an opaque or non-http(s) Origin is refused', () => {
  const headers = headersFor({ allowedOrigins: 'https://app.example.com' });
  assert.deepEqual(headers('null'), {});
  assert.deepEqual(headers('file://app.example.com'), {});
});

test('each entry of a comma-separated allowlist matches exactly; nothing else does', () => {
  const headers = headersFor({ allowedOrigins: 'https://a.example.com, https://b.example.com:9443' });
  assert.deepEqual(headers('https://a.example.com'), {
    'Access-Control-Allow-Origin': 'https://a.example.com',
    Vary: 'Origin',
  });
  assert.deepEqual(headers('https://b.example.com:9443'), {
    'Access-Control-Allow-Origin': 'https://b.example.com:9443',
    Vary: 'Origin',
  });
  assert.deepEqual(headers('https://c.example.com'), {});
  assert.deepEqual(headers('https://b.example.com'), {}, 'the port is part of the origin');
});

test('CTM_PROFILE_PROBE_ORIGINS takes precedence over the CTM_ALLOWED_ORIGINS fallback', () => {
  // The real function reads `process.env.CTM_PROFILE_PROBE_ORIGINS || S.serverConfig.CTM_ALLOWED_ORIGINS`:
  // a set probe list REPLACES the shared list, so an origin only in the fallback is not a member.
  const headers = headersFor({
    env: { CTM_PROFILE_PROBE_ORIGINS: 'https://probe.example.com' },
    allowedOrigins: 'https://shared.example.com',
  });
  assert.deepEqual(headers('https://probe.example.com'), {
    'Access-Control-Allow-Origin': 'https://probe.example.com',
    Vary: 'Origin',
  });
  assert.deepEqual(headers('https://shared.example.com'), {}, 'the fallback is replaced, not merged');
});

test('no configured origin at all yields no CORS headers (fail closed)', () => {
  const headers = headersFor({});
  assert.deepEqual(headers('https://app.example.com'), {});
});

test('the route wiring passes the headers into the conditional JSON sender', () => {
  // Guards the seam: if `apiInstanceManifest` ever stops threading `_manifestCorsHeaders(req)` into
  // `sendConditionalJson`, the header-level tests above would keep passing against a dead helper.
  const api = extractFunctionSource(partSource, 'apiInstanceManifest', { kind: 'function' }).text;
  assert.match(api, /sendConditionalJson\(req, res, 200, manifest, _manifestCorsHeaders\(req\)/);
});
