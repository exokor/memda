'use strict';

// The ONE primitive that
// turns a single proxy setting into the ONE environment block Node's built-in env proxy reads.
//
// Why this shape. Node routes `fetch` (undici) and default-agent `http(s).request` through
// `HTTPS_PROXY`/`HTTP_PROXY` ONLY when `NODE_USE_ENV_PROXY=1` was in the environment at process
// START (setting it at runtime leaves both calls direct, observed on 24.22.0 and 25.2.1).
// So the primitive's output is not an agent, it is an env block a service renderer can serialize
// into a launchd plist / systemd unit / watchdog child env, and a spawned CLI inherits it.
//
// Two escapes from that global switch exist and both live here:
//   * `directAgent()` — the per-agent form (`new https.Agent({proxyEnv: {}})` stays direct even under the global switch). Mesh dials use it, which must never be hairpinned through
//     a user's overseas proxy.
//   * `directFetch()`/`meshFetch()` — the fetch form. Observed on this runtime:
//     there is no bundled undici this process can build a `Dispatcher` from, so a `dispatcher:` option
//     is impossible. `directFetch` is a fetch-compatible dial built on `http(s).request` with
//     `agent: directAgent(protocol)`; `meshFetch` picks it only while the env proxy is active.
//
// `egressProxyActive()` is the ONE predicate every caller gates on (a hard design rule: a
// process with no active env proxy runs the OLD code path unchanged), and `activeEgressEnv()` is the
// 7-key block a fixed-env spawn merges only while it is true.
//
// Nothing in this module dials on its own except `verifyEgress()`, which the caller invokes
// explicitly. No OS proxy is ever auto-applied, and candidate detection is not here at all:
// it is CTM-side and on-demand, in `packages/shared/network/egress-detect.js` (see that file's header for
// why the mirrored primitive stays free of `/proc`).

const http = require('node:http');
const https = require('node:https');
const { Readable } = require('node:stream');
const { isGzipCoded, decodeGzipReadable, stripContentCodingHeaders } = require('./gzip-response');

/** @typedef {{ url: string, host: string, port: number, protocol: 'http:'|'https:', hasAuth: boolean }} ProxySpec */
/** @typedef {{ proxy: ProxySpec|null, source: 'setting'|'env'|'none'|'setting-direct', raw: string }} EgressResolution */

const LOOPBACK_NO_PROXY = Object.freeze(['localhost', '127.0.0.1', '::1', '.localhost', '.local']);
const TRACE_URL = 'https://api.anthropic.com/cdn-cgi/trace';

// The order the CLIs themselves honour, and the order `NODE_USE_ENV_PROXY` reads.
const ENV_PROXY_KEY_ORDER = Object.freeze(['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY']);
// The exact 7 keys `egressEnv()` emits. `activeEgressEnv()` copies whichever of these are already in
// the environment (never inventing an empty `NO_PROXY`, which would un-bypass loopback).
const PROXY_ENV_KEYS = Object.freeze([
  'HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'NO_PROXY', 'no_proxy', 'NODE_USE_ENV_PROXY',
]);

// A CIDR (`/`), a wildcard (`*`) or a range (`-` between digits) is exactly what Node's
// http(s) does NOT honour, so a caller that asks for one is refused instead of silently mis-routing.
const NO_PROXY_REJECT = /[/\s,*]/;
// `1.2.3.4-5.6.7.8` — the other range spelling a proxy Client's "Bypass" field accepts, and another
// form Node's http(s) ignores. A hyphen INSIDE a name (`peer-1.internal`) is a normal hostname.
const NO_PROXY_RANGE = /^\d{1,3}(?:\.\d{1,3}){3}\s*-\s*\d{1,3}(?:\.\d{1,3}){3}$/;
const HOSTNAME_PATTERN = /^[[\]._:A-Za-z0-9-]+$/;

class EgressProxyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'EgressProxyError';
    this.code = code;
  }
}

function invalid(message) {
  return new EgressProxyError('egress_proxy_invalid', message);
}

/**
 * HTTP(S) proxy URLs only, `http://host:port` / `https://host:port`, with optional
 * `user:pass@`. `socks*://` throws `egress_proxy_socks_unsupported` (Claude Code cannot use SOCKS
 * and neither can Node's built-in switch); anything else throws `egress_proxy_invalid`.
 *
 * @param {string} value
 * @returns {ProxySpec}
 */
function parseProxyUrl(value) {
  const raw = String(value === null || value === undefined ? '' : value).trim();
  if (!raw) throw invalid('proxy URL is empty');
  const scheme = raw.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\//);
  if (!scheme) throw invalid(`proxy URL is not absolute: ${raw}`);
  const protocol = `${scheme[1].toLowerCase()}:`;
  if (protocol.startsWith('socks')) {
    throw new EgressProxyError('egress_proxy_socks_unsupported',
      'SOCKS proxies are not supported; use the mixed HTTP port the client exposes');
  }
  if (protocol !== 'http:' && protocol !== 'https:') {
    throw invalid(`proxy URL scheme is not supported: ${scheme[1]}`);
  }
  let rest = raw.slice(scheme[0].length);
  const hash = rest.search(/[?#]/);
  if (hash !== -1) rest = rest.slice(0, hash);
  let credentials = '';
  const at = rest.lastIndexOf('@');
  if (at !== -1) {
    const userinfo = rest.slice(0, at);
    rest = rest.slice(at + 1);
    if (!userinfo) throw invalid('proxy URL carries an empty credential');
    credentials = `${userinfo}@`;
  }
  const authority = rest.match(/^(\[[^\]]+\]|[^:/\s]+):(\d{1,5})$/);
  if (!authority) throw invalid(`proxy URL needs an explicit host and port: ${raw}`);
  const host = authority[1];
  const port = Number(authority[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw invalid(`proxy port is out of range: ${authority[2]}`);
  }
  return Object.freeze({
    url: `${protocol}//${credentials}${host}:${port}`,
    host,
    port,
    protocol,
    hasAuth: credentials !== '',
  });
}

/**
 * ONE setting, ONE precedence. `settingValue` beats the environment (VS Code's "detect from
 * the OS, but let one explicit setting win"); auto-detection never applies a proxy by itself.
 *
 * @param {{ settingValue?: string, env?: Record<string, string|undefined> }} [options]
 * @returns {EgressResolution}
 */
function resolveEgressProxy({ settingValue = '', env = process.env } = {}) {
  const setting = String(settingValue === null || settingValue === undefined ? '' : settingValue).trim();
  if (setting === 'direct') return Object.freeze({ proxy: null, source: 'setting-direct', raw: setting });
  if (setting) return Object.freeze({ proxy: parseProxyUrl(setting), source: 'setting', raw: setting });
  const source = env || {};
  for (const key of ENV_PROXY_KEY_ORDER) {
    const value = source[key];
    if (typeof value === 'string' && value.trim()) {
      return Object.freeze({ proxy: parseProxyUrl(value), source: 'env', raw: value.trim() });
    }
  }
  return Object.freeze({ proxy: null, source: 'none', raw: '' });
}

function assertNoProxyHost(host) {
  const name = String(host === null || host === undefined ? '' : host).trim();
  if (!name || NO_PROXY_REJECT.test(name) || NO_PROXY_RANGE.test(name) || !HOSTNAME_PATTERN.test(name)) {
    throw invalid(`NO_PROXY entries must be exact hostnames or addresses: ${JSON.stringify(host)}`);
  }
  return name;
}

/**
 * The env block a service renderer or a spawn site merges. `{}` when there is no
 * proxy, so a user with no proxy configured gets a byte-identical render (a hard design rule).
 *
 * NO_PROXY carries EXACT names only — never a CIDR, wildcard or range (Node's
 * http(s) ignores them, so a mesh dial relying on one would be proxied anyway). `noProxyHosts`
 * REPLACES the loopback list (the egress fence's own smaller list); `extraNoProxyHosts` APPENDS to it.
 *
 * @param {EgressResolution} resolution
 * @param {{ extraNoProxyHosts?: string[], noProxyHosts?: string[]|null }} [options]
 * @returns {Record<string, string>}
 */
function egressEnv(resolution, { extraNoProxyHosts = [], noProxyHosts = null } = {}) {
  if (!resolution || !resolution.proxy) return {};
  const base = noProxyHosts === null || noProxyHosts === undefined
    ? LOOPBACK_NO_PROXY
    : (Array.isArray(noProxyHosts) ? noProxyHosts.map(assertNoProxyHost) : (() => { throw invalid('noProxyHosts must be an array'); })());
  const extra = Array.isArray(extraNoProxyHosts)
    ? extraNoProxyHosts.map(assertNoProxyHost)
    : (() => { throw invalid('extraNoProxyHosts must be an array'); })();
  const noProxy = [...new Set([...base, ...extra])].join(',');
  const url = resolution.proxy.url;
  return {
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    https_proxy: url,
    http_proxy: url,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    NODE_USE_ENV_PROXY: '1',
  };
}

/**
 * The OWNER'S HARD RULE, in ONE place: an env proxy is in effect for this process only when Node's
 * start-time switch is `1` AND a proxy URL is set in one of the four spellings Node reads (
 * `HTTPS_PROXY` alone does nothing without the switch). Every caller gates on this, so a
 * process with no active proxy runs the pre-change code path byte-for-byte.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {boolean}
 */
function egressProxyActive(env = process.env) {
  const source = env || {};
  if (String(source.NODE_USE_ENV_PROXY || '') !== '1') return false;
  return ENV_PROXY_KEY_ORDER.some((key) => typeof source[key] === 'string' && source[key].trim() !== '');
}

/**
 * The 7-key block a fixed-env spawn merges while (and only while) the env proxy is
 * active. `{}` otherwise, so a spawn env that spreads this in is byte-identical to before. Only keys
 * ALREADY present in `env` are copied — an invented empty `NO_PROXY` would send loopback to the proxy.
 *
 * @param {Record<string, string|undefined>} [env]
 * @returns {Record<string, string>}
 */
function activeEgressEnv(env = process.env) {
  if (!egressProxyActive(env)) return {};
  const source = env || {};
  const out = {};
  for (const key of PROXY_ENV_KEYS) {
    const value = source[key];
    if (typeof value === 'string' && value !== '') out[key] = value;
  }
  return out;
}

/**
 * A direct (never proxied) agent for one dial. `proxyEnv: {}` is the per-agent opt-out
 * observed: it keeps the agent direct even when the process started with `NODE_USE_ENV_PROXY=1`
 * and a proxy in the environment. Mesh dials (loopback, peers, LAN, tailnet, relay socket) use
 * this instead of relying on a NO_PROXY entry, which CIDR/wildcard forms cannot provide.
 *
 * @param {'http:'|'https:'|'http'|'https'} protocol
 * @param {object} [agentOptions]
 */
function directAgent(protocol, agentOptions = {}) {
  const name = String(protocol || '').endsWith(':') ? String(protocol) : `${String(protocol || '')}:`;
  const Agent = name === 'http:' ? http.Agent : (name === 'https:' ? https.Agent : null);
  if (!Agent) throw invalid(`directAgent needs 'http:' or 'https:', got ${JSON.stringify(protocol)}`);
  return new Agent({ ...agentOptions, proxyEnv: {} });
}

/**
 * The dial options a `ws:`/`wss:` socket adds while (and only while) the env proxy is
 * active — `{ agent: directAgent(<scheme>) }`, the same per-agent opt-out `directAgent` gives an
 * `http(s).request`, in the shape the `ws` package takes (`new WebSocket(url, options)`).
 *
 * `{}` in every other case, so a caller spreads it unconditionally and a process with no active
 * proxy passes exactly the options it passed before. `{}` also for a URL that is not `ws:`/`wss:`
 * — this helper adds an option to a websocket dial, never an agent to some other transport.
 *
 * Observed on Node v25.2.1 with ws 8.22.0: a `ws://` dial is NOT routed through the env
 * proxy even while the switch is on and `NO_PROXY` is empty (an object-form `http.request` with the
 * same options IS). The agent is therefore defence, not the fix for a live leak: it pins the dial
 * the way mesh dials require on a runtime whose ws build does honour `agent`.
 *
 * @param {string|URL} url
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ agent?: object }}
 */
function wsDirectAgentOption(url, env = process.env) {
  if (!egressProxyActive(env)) return {};
  let scheme = '';
  try {
    scheme = new URL(String(url)).protocol;
  } catch {
    // expected: a malformed url is the dial's own failure to report, never this helper's throw.
    return {};
  }
  if (scheme === 'wss:') return { agent: directAgent('https:') };
  if (scheme === 'ws:') return { agent: directAgent('http:') };
  return {};
}

// The fetch half. Observed on this runtime (Node v25.2.1) and re-confirmed by
// packages/shared/tests/egress-direct-fetch.test.js: there is NO bundled undici this process can construct a
// Dispatcher from without a new dependency or `--expose-internals` (`require('node:undici')`,
// `require('node:internal/deps/undici/undici')` and `require('undici')` all fail; the repo has no
// `undici` dependency). A `dispatcher:` option is therefore impossible, so the fetch-shaped mesh
// dials get this: a fetch-compatible function over `http(s).request` with `agent: directAgent()`.
//
// Redirects: like `redirect: 'manual'` (the 3xx response is returned as-is) UNLESS the caller passes
// `redirect: 'follow'` explicitly, in which case up to MAX_DIRECT_REDIRECTS same-origin hops are
// followed (a cross-origin Location is handed back un-followed, never silently dialed).
const MAX_DIRECT_REDIRECTS = 5;
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

function _headersToObject(headers) {
  const out = {};
  if (!headers) return out;
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
    }
    return out;
  }
  if (typeof headers.forEach === 'function') { // Headers (or any Map-like)
    headers.forEach((value, key) => { out[String(key)] = String(value); });
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined && value !== null) out[key] = Array.isArray(value) ? value.map(String) : String(value);
  }
  return out;
}

function _hasHeader(headers, name) {
  const wanted = String(name).toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === wanted);
}

/** Normalize a fetch `body` into either a Buffer, a Node Readable, or null. */
function _normalizeBody(body) {
  if (body === undefined || body === null) return { buffer: null, stream: null };
  if (typeof body === 'string') return { buffer: Buffer.from(body), stream: null };
  if (Buffer.isBuffer(body)) return { buffer: body, stream: null };
  if (body instanceof Uint8Array) return { buffer: Buffer.from(body), stream: null };
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
    return { buffer: Buffer.from(body.toString()), stream: null };
  }
  if (typeof body.pipe === 'function') return { buffer: null, stream: body };
  if (typeof body.getReader === 'function') return { buffer: null, stream: Readable.fromWeb(body) };
  return { buffer: Buffer.from(String(body)), stream: null };
}

/** One dial, no redirect handling: `http(s).request` pinned direct, resolved as a global `Response`. */
function _directFetchOnce(url, init) {
  const target = new URL(String(url));
  const protocol = target.protocol;
  if (protocol !== 'http:' && protocol !== 'https:') {
    return Promise.reject(new TypeError(`directFetch supports http(s) only, got ${JSON.stringify(protocol)}`));
  }
  const transport = protocol === 'http:' ? http : https;
  const method = String(init.method || 'GET').toUpperCase();
  const headers = _headersToObject(init.headers);
  const { buffer, stream } = _normalizeBody(init.body);
  if (buffer && !_hasHeader(headers, 'content-length') && !_hasHeader(headers, 'transfer-encoding')) {
    headers['content-length'] = String(buffer.length);
  }
  if (typeof URLSearchParams !== 'undefined' && init.body instanceof URLSearchParams && !_hasHeader(headers, 'content-type')) {
    headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
  }
  return new Promise((resolve, reject) => {
    const req = transport.request({
      protocol,
      hostname: target.hostname,
      port: target.port || (protocol === 'https:' ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      method,
      headers,
      agent: directAgent(protocol),
      signal: init.signal,
    }, (res) => {
      const status = res.statusCode || 0;
      const nullBody = method === 'HEAD' || status === 204 || status === 304;
      // This dial is raw `http(s).request`, so — unlike global fetch — it does NOT decode a
      // `content-encoding: gzip` body. Decode it here (cap on the DECODED length; zlib-bomb guard)
      // and drop the coded `content-encoding`/`content-length` from what the caller sees.
      const coded = !nullBody && isGzipCoded(res.headers);
      const responseHeaders = new Headers();
      for (const [key, value] of Object.entries(coded ? stripContentCodingHeaders(res.headers) : res.headers)) {
        if (Array.isArray(value)) for (const item of value) responseHeaders.append(key, item);
        else if (value !== undefined) responseHeaders.append(key, value);
      }
      try {
        resolve(new Response(nullBody ? null : Readable.toWeb(coded ? decodeGzipReadable(res) : res), {
          status, statusText: res.statusMessage || '', headers: responseHeaders,
        }));
      } catch (error) {
        // REPORT: a Response the runtime refuses (status out of range / bad statusText) rejects the
        // call exactly as a fetch that answered nothing would; the rejection is the caller's signal.
        res.resume();
        reject(error);
      }
    });
    req.on('error', reject);
    if (stream) stream.pipe(req);
    else if (buffer) req.end(buffer);
    else req.end();
  });
}

/**
 * The fetch half. A fetch-compatible dial that NEVER uses the env proxy, whatever the global switch
 * says, built on `http(s).request` + `directAgent(protocol)`.
 *
 * @param {string|URL} url
 * @param {{ method?: string, headers?: any, body?: any, signal?: AbortSignal, redirect?: string }} [init]
 * @returns {Promise<Response>}
 */
async function directFetch(url, init = {}) {
  let current = String(url);
  let currentInit = init;
  for (let hop = 0; ; hop += 1) {
    const response = await _directFetchOnce(current, currentInit);
    if (currentInit.redirect !== 'follow' || !REDIRECT_STATUS.has(response.status)) return response;
    const location = response.headers.get('location');
    if (!location) return response;
    const next = new URL(location, current);
    if (next.origin !== new URL(current).origin) return response; // same-origin only: hand the 3xx back
    if (hop >= MAX_DIRECT_REDIRECTS) {
      throw new EgressProxyError('egress_redirect_exhausted',
        `directFetch followed more than ${MAX_DIRECT_REDIRECTS} redirects starting at ${String(url)}`);
    }
    await response.body?.cancel?.();
    const method = String(currentInit.method || 'GET').toUpperCase();
    const dropBody = response.status === 303 || ((response.status === 301 || response.status === 302) && method === 'POST');
    currentInit = { ...currentInit, method: dropBody ? 'GET' : method, body: dropBody ? undefined : currentInit.body };
    current = next.toString();
  }
}

/**
 * The ONE fetch-shaped entry for mesh dials: `directFetch` while (and only while) an env proxy is
 * in effect, the global `fetch` otherwise. So a process with no active proxy is unchanged.
 *
 * @param {string|URL} url
 * @param {object} [init]
 * @returns {Promise<Response>}
 */
function meshFetch(url, init = {}) {
  return egressProxyActive() ? directFetch(url, init) : fetch(url, init);
}

function traceLineValue(text, key) {
  const match = String(text || '').match(new RegExp(`^${key}=(.+)$`, 'm'));
  return match ? match[1].trim() : null;
}

// A transport-level failure means "the proxy could not be reached", which is what the UI must name
// (`egress_proxy_unreachable`). Anything else — a non-2xx answer, a body without the fields, an
// abort — is a failed check, never a proxy verdict.
const CONNECT_FAILURE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
  'ETIMEDOUT', 'EPIPE', 'ECONNABORTED', 'EPROTO', 'ENETDOWN', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT',
]);

function isConnectFailure(error) {
  let node = error;
  for (let depth = 0; node && depth < 4; depth += 1) {
    if (typeof node.code === 'string' && CONNECT_FAILURE_CODES.has(node.code)) return true;
    node = node.cause;
  }
  return false;
}

/**
 * What the PROVIDER's own edge says about this egress. Never throws, never persists (IP and
 * country are personal data), and reads only `loc=` / `ip=` from the Cloudflare trace body.
 *
 * @param {{ resolution?: EgressResolution, fetchImpl?: Function, timeoutMs?: number }} [options]
 * @returns {Promise<{ok: boolean, loc: string|null, ip: string|null, via: 'proxy'|'direct', error: null|'egress_proxy_unreachable'|'egress_trace_failed', checkedAt: number}>}
 */
async function verifyEgress({ resolution = null, fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const via = resolution && resolution.proxy ? 'proxy' : 'direct';
  const checkedAt = Date.now();
  const fail = (error) => ({ ok: false, loc: null, ip: null, via, error, checkedAt });
  // The deadline is owned by `AbortSignal.timeout`: its timer is unref'd and needs no clearTimeout,
  // so this function registers no recovery-timer surface (stabilization-lint) the way a manual
  // AbortController + setTimeout did. The delay is clamped to a finite value so the "never throws"
  // contract still holds for a caller that passes nonsense.
  const delay = Math.max(1, Number(timeoutMs) || 5000);
  const signal = AbortSignal.timeout(Number.isFinite(delay) ? delay : 5000);
  try {
    const response = await fetchImpl(TRACE_URL, {
      method: 'GET',
      redirect: 'error',
      signal,
      headers: { 'cache-control': 'no-cache' },
    });
    if (!response || response.ok !== true) return fail('egress_trace_failed');
    const text = await response.text();
    const loc = traceLineValue(text, 'loc');
    if (!loc) return fail('egress_trace_failed');
    return { ok: true, loc, ip: traceLineValue(text, 'ip'), via, error: null, checkedAt };
  } catch (error) {
    // REPORT: the caller renders `error`; the thrown value itself never propagates (contract: never throws).
    return fail(via === 'proxy' && isConnectFailure(error) ? 'egress_proxy_unreachable' : 'egress_trace_failed');
  }
}

// Detection (`detectProxyCandidates`, its CONNECT probe, `DETECT_PORTS`) deliberately lives in
// `packages/shared/network/egress-detect.js`, not here: this file is mirrored byte-for-byte into the
// installer, and the `/proc` reads detection needs belong to the platform seam
// (`packages/shared/platform/wsl.js`). See that file's header.

module.exports = {
  parseProxyUrl,
  resolveEgressProxy,
  egressEnv,
  egressProxyActive,
  activeEgressEnv,
  directAgent,
  wsDirectAgentOption,
  directFetch,
  meshFetch,
  verifyEgress,
  LOOPBACK_NO_PROXY,
  PROXY_ENV_KEYS,
  TRACE_URL,
};
