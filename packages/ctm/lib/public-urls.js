'use strict';

// The ONE place that answers
// "what https URL may a phone — or another machine — use to reach THIS machine from anywhere?".
//
// It is deliberately CORE and requires nothing from the relay: the relay is just the first
// PROVIDER to register (lib/relay-setup.js registers it at load, next to its own
// registerRelayIngressAdopter call), so a Microsoft-tunnel or Tailscale deployment can add its own
// canonical origin later without this module growing a vendor branch.
//
// What is deliberately never returned: loopback (`localhost`, `*.localhost`, `127.*`,
// `::1`) and RFC1918 addresses. Those are reachable only from where the caller already is, and
// publishing one as "the public URL" is exactly the failure this guards against — the phone then
// holds an address that resolves to nothing.
//
// ORDER is registration order, deduped, first occurrence wins: the best address is the one the
// operator's own deployment registered first.

const { strFlag } = require('./env-flags');

/** name -> provider fn, in registration order. A Map keeps last-registration-wins per name. */
const _providers = new Map();

/** One warning line per provider name — a throwing provider is skipped, never fatal, never spammy. */
const _warned = new Set();

function _warn(message) {
  console.warn(`[public-urls] ${message}`);
}

/** RFC1918 (10/8, 172.16/12, 192.168/16) plus the two loopback spellings. */
function _isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::1' || host === '0.0.0.0') return true;
  if (host.startsWith('127.')) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
  if (a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

/**
 * Canonicalize one candidate. Returns '' for anything that is not an https URL with a public host
 * and no embedded credentials (a URL carrying `user:pass@` is a credential in a URL, never a
 * public origin we publish).
 */
function normalizePublicUrl(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return '';
  let parsed = null;
  try {
    parsed = new URL(text);
  } catch {
    return ''; // expected: a malformed candidate is not a public URL
  }
  if (parsed.protocol !== 'https:') return '';
  if (parsed.username || parsed.password) return '';
  if (!parsed.hostname) return '';
  if (_isPrivateHost(parsed.hostname)) return '';
  parsed.hash = '';
  parsed.search = '';
  const out = parsed.toString();
  return out.endsWith('/') ? out.slice(0, -1) : out;
}

/**
 * The test/operator-only escape hatch: when
 * `CTM_PUBLIC_URL_OVERRIDE` is non-empty it IS the answer, returned first and NOT filtered — the
 * operator has declared this address to be the machine's public one, and a hermetic test has no
 * relay terminator to point at. Empty (the shipped default) leaves the providers to answer.
 */
function _overrideUrl() {
  const raw = strFlag('CTM_PUBLIC_URL_OVERRIDE', '');
  if (!raw) return '';
  let parsed = null;
  try {
    parsed = new URL(raw);
  } catch {
    _warn(`ignoring CTM_PUBLIC_URL_OVERRIDE=${JSON.stringify(raw)}: not a URL`);
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    _warn(`ignoring CTM_PUBLIC_URL_OVERRIDE=${JSON.stringify(raw)}: not http(s)`);
    return '';
  }
  const out = parsed.toString();
  return out.endsWith('/') ? out.slice(0, -1) : out;
}

/**
 * Register (or replace) one public-URL provider. A provider returns a string, an array of strings,
 * or '' — anything else is ignored.
 *
 * @param {string} name stable provider name (the warning line names it)
 * @param {() => (string|string[]|'')} fn called on every publicUrls() read
 */
function registerPublicUrlProvider(name, fn) {
  const key = String(name || '').trim();
  if (!key) throw new TypeError('registerPublicUrlProvider: name must be a non-empty string');
  if (typeof fn !== 'function') throw new TypeError(`registerPublicUrlProvider(${key}): fn must be a function`);
  _providers.set(key, fn);
}

/**
 * Withdraw ONE
 * provider by name, so a plugin that turns itself off (or fails to activate) takes its own address
 * away without disturbing any other provider — the operator override and every other plugin's
 * entry are untouched.
 *
 * @param {string} name the name it registered under
 * @returns {boolean} true when a provider was removed
 */
function unregisterPublicUrlProvider(name) {
  const key = String(name || '').trim();
  if (!key) return false;
  _warned.delete(key); // a re-registration may warn again
  return _providers.delete(key);
}

/** The registered provider names, in registration order (diagnostics and tests). */
function listPublicUrlProviderNames() {
  return [..._providers.keys()];
}

/**
 * The https URLs a phone or another member may use to reach THIS machine, best first.
 *
 * @returns {string[]}
 */
function publicUrls() {
  const out = [];
  const seen = new Set();
  const push = (value) => {
    const url = normalizePublicUrl(value);
    if (!url || seen.has(url)) return;
    seen.add(url);
    out.push(url);
  };
  const override = _overrideUrl();
  if (override && !seen.has(override)) {
    seen.add(override);
    out.push(override);
  }
  for (const [name, fn] of _providers) {
    let value = '';
    try {
      value = fn();
    } catch (error) {
      // One provider failing is one machine with fewer addresses, never a failed read.
      if (!_warned.has(name)) {
        _warned.add(name);
        _warn(`provider ${name} threw: ${(error && error.message) || error}`);
      }
      continue;
    }
    const list = Array.isArray(value) ? value : [value];
    for (const entry of list) push(entry);
  }
  return out;
}

/** Tests only: forget every provider (and the warn-once memory) so a file can start clean. */
function _resetForTests() {
  _providers.clear();
  _warned.clear();
}

module.exports = {
  registerPublicUrlProvider,
  unregisterPublicUrlProvider,
  listPublicUrlProviderNames,
  publicUrls,
  normalizePublicUrl,
  _resetForTests,
};
