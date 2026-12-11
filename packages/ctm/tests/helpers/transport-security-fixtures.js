'use strict';

// Fixtures extracted from tests/transport-security.test.js so the test file stays
// under the file-size cap. Moved verbatim.

function req(headers = {}, encrypted = false) {
  return { headers: { host: 'example-host.tail0000.ts.net:3456', ...headers }, socket: { encrypted } };
}

function loopbackReq(remoteAddress, host) {
  return { headers: host ? { host } : {}, socket: { remoteAddress } };
}

function headerSink() {
  const headers = new Map();
  return {
    setHeader(name, value) { headers.set(String(name).toLowerCase(), value); },
    getHeader(name) { return headers.get(String(name).toLowerCase()); },
    header(name) { return headers.get(String(name).toLowerCase()); },
  };
}

function isTunnelHost(host) {
  return String(host || '').split(':')[0].endsWith('.devtunnels.ms');
}

function tunnelClassReq(headers = {}, remoteAddress = '127.0.0.1') {
  return { headers, socket: { remoteAddress, encrypted: false } };
}

const PROVENANCE_EXPORTS = Object.freeze([
  'hasNonLoopbackBrowserOrigin',
  'hasProxyForwardingMarkers',
  'hostHeaderName',
  'inspectRequestDocumentReferences',
  'inspectRequestOrigin',
  'isLoopbackAddress',
  'isLoopbackHost',
  'isLoopbackHostName',
  'isLoopbackRequest',
  // The refusal-hint surface, exported so the peer sites can compose one
  // body shape. Pinned here so a rename/removal is a test failure.
  'originValueClass',
  'proxyRefusalHint',
  'proxyRefusalNotice',
  'stripIpv6Brackets',
]);

// The non-function exports of the same module: the frozen `x-ctm-*` header
// registries (packages/shared/request-provenance.js). They are data, not
// functions, so they get their own pinned list; the surface test asserts the
// module's keys are exactly PROVENANCE_EXPORTS ∪ PROVENANCE_VALUE_EXPORTS.
// `CTM_HEADER_CLASSES` is deliberately absent — the module does not export it
// (the relay reads only the derived name sets).
const PROVENANCE_VALUE_EXPORTS = Object.freeze([
  'AUTHORITY_CTM_HEADERS',
  'END_TO_END_CTM_HEADERS',
]);

function originReq(origin, extraHeaders = {}, remoteAddress = '127.0.0.1', host = 'localhost:3456') {
  const headers = { host, ...extraHeaders };
  if (origin !== undefined) headers.origin = origin;
  return { headers, socket: { remoteAddress } };
}

const INVALID_ORIGIN_STRINGS = Object.freeze([
  '',
  'null',
  ' ',
  '  http://localhost:3456',
  'http://localhost:3456 ',
  '\thttp://localhost:3456',
  'http://local host:3456',
  'http://localhost:3456\n',
  'http://localhost\u00a0',
  'http:localhost',
  'http:/localhost',
  'http://localhost\\3456',
  'http://localhost:3456\\',
  'http://user:pass@localhost:3456',
  'http://user@localhost:3456',
  'http://localhost:3456/path',
  'http://localhost:3456/./',
  'http://localhost:3456//',
  'http://localhost:3456/anything',
  'http://localhost:3456?',
  'http://localhost:3456/?q=1',
  'http://localhost:3456#',
  'http://localhost:3456/#frag',
  'http://localhost:3456, http://evil.example.test',
  'http://localhost:3456 http://evil.example.test',
  'http://localhost:3456,http://evil.example.test',
  'data:text/plain,hello',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'about:blank',
  '//localhost:3456',
  'localhost:3456',
  'http://',
]);

const MALFORMED_BROWSER_VALUES = Object.freeze([
  '',
  'null',
  ' ',
  '  http://localhost:3456',
  'http://localhost:3456 ',
  '\thttp://localhost:3456',
  'http://local host:3456',
  'http://localhost:3456\n',
  'http://localhost\u00a0',
  'http:localhost',
  'http:/localhost',
  'http://localhost\\3456',
  'http://localhost:3456\\',
  'http://user:pass@localhost:3456',
  'http://user@localhost:3456',
  'http://localhost:3456, http://evil.example.test',
  'http://localhost:3456 http://evil.example.test',
  'http://localhost:3456,http://evil.example.test',
  'data:text/plain,hello',
  'file:///etc/passwd',
  'javascript:alert(1)',
  'about:blank',
  '//localhost:3456',
  'localhost:3456',
  'http://',
  ['http://localhost:3456'],
  null,
  undefined,
  0,
  123,
  {},
]);

module.exports = {
  req,
  loopbackReq,
  headerSink,
  isTunnelHost,
  tunnelClassReq,
  PROVENANCE_EXPORTS,
  PROVENANCE_VALUE_EXPORTS,
  originReq,
  INVALID_ORIGIN_STRINGS,
  MALFORMED_BROWSER_VALUES,
};
