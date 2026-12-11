'use strict';

const { timingSafeEqual } = require('node:crypto');
// The proxy-refusal hint for a local 403. Pure leaf, no cycle.
const { proxyRefusalNotice } = require('@memda/shared/request-provenance');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_FETCH_SITES = new Set(['same-origin', 'same-site', 'none']);
const MAX_CSRF_BYTES = 512;

function hasHeader(headers, name) {
  return Object.prototype.hasOwnProperty.call(headers, name);
}

function parseHttpsOrigin(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
    || /[\s\\]/u.test(value) || value.includes('?') || value.includes('#')
    || !/^https:\/\//i.test(value)) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    // Expected configuration/client parse failure; the caller maps null to a denial code.
    return null;
  }

  const authority = value.slice(value.indexOf('://') + 3).split('/')[0];
  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password
    || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin === 'null'
    || !authority || authority.includes('@') || authority.endsWith(':')) {
    return null;
  }
  return parsed.origin;
}

function parseRequestHost(value) {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()
    || /[\s,\\/?#@]/u.test(value) || value.endsWith(':')) {
    return null;
  }

  let parsed;
  try {
    parsed = new URL(`https://${value}`);
  } catch {
    // Expected malformed client Host: callers receive owner_host_not_allowed.
    return null;
  }

  if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password
    || parsed.pathname !== '/' || parsed.search || parsed.hash || parsed.origin === 'null') {
    return null;
  }
  return parsed.origin;
}

function hasValidCsrf(headers, expectedToken) {
  if (typeof expectedToken !== 'string' || expectedToken.length === 0) return false;
  if (!hasHeader(headers, 'x-ctm-csrf')) return false;

  const suppliedToken = headers['x-ctm-csrf'];
  if (typeof suppliedToken !== 'string' || suppliedToken.length === 0) return false;

  const expectedLength = Buffer.byteLength(expectedToken, 'utf8');
  const suppliedLength = Buffer.byteLength(suppliedToken, 'utf8');
  if (expectedLength === 0 || suppliedLength === 0
    || expectedLength > MAX_CSRF_BYTES || suppliedLength > MAX_CSRF_BYTES
    || expectedLength !== suppliedLength) {
    return false;
  }

  const expectedBytes = Buffer.from(expectedToken, 'utf8');
  const suppliedBytes = Buffer.from(suppliedToken, 'utf8');
  if (expectedBytes.toString('utf8') !== expectedToken || suppliedBytes.toString('utf8') !== suppliedToken) {
    return false;
  }
  return timingSafeEqual(expectedBytes, suppliedBytes);
}

function authorizeOwnerBrowserRequest(req, options = {}) {
  const canonicalOrigin = parseHttpsOrigin(options?.canonicalOrigin);
  if (!canonicalOrigin) return { ok: false, status: 503, code: 'owner_auth_unavailable' };

  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : Object.create(null);
  // Egress a 403 that a local proxy or an invalid browser Origin explains carries
  // `hint` + a one-line `message` (and, for origin_invalid, the value class). The refusal decision
  // is otherwise unmoved — status, code and every other key are exactly as before; the notice is
  // an empty spread when no hint applies, so an unhinted decision is deep-equal to the old one.
  const notice = proxyRefusalNotice(req);
  if (!hasHeader(headers, 'host') || parseRequestHost(headers.host) !== canonicalOrigin) {
    return { ok: false, status: 403, code: 'owner_host_not_allowed', ...(notice || {}) };
  }

  if (hasHeader(headers, 'sec-fetch-site')) {
    const fetchSite = headers['sec-fetch-site'];
    if (typeof fetchSite !== 'string' || !ALLOWED_FETCH_SITES.has(fetchSite)) {
      return { ok: false, status: 403, code: 'owner_fetch_site_not_allowed', ...(notice || {}) };
    }
  }

  const method = typeof req?.method === 'string' ? req.method.toUpperCase() : '';
  const safeMethod = SAFE_METHODS.has(method);
  const originPresent = hasHeader(headers, 'origin');
  const originRequired = options?.websocket || !safeMethod;
  const suppliedOrigin = headers.origin;
  if ((originRequired && !originPresent)
    || (originPresent && (typeof suppliedOrigin !== 'string' || suppliedOrigin !== canonicalOrigin))) {
    return { ok: false, status: 403, code: 'owner_origin_not_allowed', ...(notice || {}) };
  }

  if (!safeMethod && !hasValidCsrf(headers, options?.csrfToken)) {
    return { ok: false, status: 403, code: 'owner_csrf_invalid' };
  }

  return { ok: true };
}

module.exports = { authorizeOwnerBrowserRequest };
