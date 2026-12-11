'use strict';

// web_fetch argument boundary: URL validation, resolve → validate →
// pin, manual redirect loop, and the curl argv/env builder.
//
// Everything between the model-supplied URL and the `curl` process lives here so
// `packages/agent/tools/local-tools.js` `webFetch()` stays a thin wrapper that only
// shapes the result. Three invariants:
//
//  1. The URL is parsed with `new URL()` BEFORE any policy check, in every
//     network mode. Only `http:`/`https:`, without userinfo, and never a raw
//     string starting with `-` (curl option injection) reach curl, and only
//     as the argument of `--url`.
//  2. Every address the host resolves to is checked with ssrf.js
//     `isPrivateAddress` on the first request AND on every redirect hop; a
//     private/loopback/link-local answer is refused before curl runs unless the
//     exact `host:port` is named in CTM_NETWORK_PRIVATE_GRANTS. The validated
//     address is passed to curl as `--resolve host:port:addr`, so TLS still
//     verifies the hostname and DNS rebinding between check and connect is closed.
//  3. No proxy transport, ever. `-q` is argv[0] (curl only honours `-q` there,
//     which stops `.curlrc` being read), `--noproxy *` is passed, and the child
//     env drops every proxy variable plus CURL_HOME. No proxy-setting variable
//     is read by anything here, so no proxy option is ever built into argv.

const crypto = require('node:crypto');
const dns = require('node:dns');
const net = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const { isPrivateAddress, isLocalHostname } = require('../security/ssrf');
const { isPrivateGrant } = require('@memda/shared/network/external-network-guard');

const execFileAsync = promisify(execFile);

const ALLOWED_METHODS = /^(GET|HEAD)$/i;
const SCHEMELESS_HOST = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d+)?(?:[/?#]|$)/i;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15_000;
const USER_AGENT = 'MEMDA/1.0';
const ERROR_BODY_CHARS = 500;

// curl exit codes that mean the connection never produced an HTTP response —
// 5 couldn't resolve proxy, 6 couldn't resolve host, 7 failed to connect,
// 28 operation timeout, 35 SSL connect error, 56 failure receiving data. When
// one of these happens while the parent env carries a proxy variable, the
// failure is reported as CTM_WEB_FETCH_NO_PROXY: web_fetch connects directly,
// so a proxy-only network cannot explain the failure any other way.
const CONNECT_CLASS_EXIT_CODES = new Set([5, 6, 7, 28, 35, 56]);

const PROXY_ENV_KEYS = Object.freeze([
  'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY',
  'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy',
]);
const DROPPED_ENV_KEYS = Object.freeze([...PROXY_ENV_KEYS, 'CURL_HOME']);

// Never built into argv. Kept as data so a test can assert absence in one place.
const FORBIDDEN_PROXY_ARGV = Object.freeze([
  '-x', '--proxy', '--preproxy', '--socks4', '--socks4a', '--socks5', '--socks5-hostname',
]);

function invalidUrlError(reason) {
  const error = new Error(`web_fetch refused the URL: ${reason}`);
  error.code = 'CTM_INVALID_URL';
  return error;
}

// Step 1 of the contract: parse and validate BEFORE any policy early return, so
// the same refusal holds in unrestricted, audit, allowlist and local-only modes.
function assertWebFetchUrl(rawUrl, method) {
  const raw = typeof rawUrl === 'string' ? rawUrl : String(rawUrl == null ? '' : rawUrl);
  if (!raw) throw invalidUrlError('no url was provided');
  // A leading "-" must never reach curl as an option (`-K/etc/x`, `--output=x`).
  if (raw.startsWith('-')) throw invalidUrlError('a URL must not start with "-"');
  // Compatibility: curl treated a scheme-less "host.tld/path" as http://. Keep that,
  // and only for a dotted host name, so every check below still applies to it.
  const candidate = !/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) && SCHEMELESS_HOST.test(raw) ? `http://${raw}` : raw;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw invalidUrlError(`"${raw}" is not an absolute URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw invalidUrlError(`the "${parsed.protocol}" scheme is not fetched (only http: and https:)`);
  }
  if (parsed.username || parsed.password) {
    throw invalidUrlError('credentials in the URL are not allowed');
  }
  if (!parsed.hostname) throw invalidUrlError('the URL has no host');
  if (!ALLOWED_METHODS.test(String(method == null ? 'GET' : method))) {
    throw invalidUrlError(`the "${method}" method is not fetched (only GET and HEAD)`);
  }
  return parsed;
}

function urlPort(parsed) {
  if (parsed.port) return Number(parsed.port);
  return parsed.protocol === 'https:' ? 443 : 80;
}

function urlHost(parsed) {
  return String(parsed.hostname || '').replace(/^\[/, '').replace(/\]$/, '');
}

function defaultResolveHost(host) {
  return dns.promises.lookup(host, { all: true, verbatim: true });
}

function privateTargetError(host, port, addresses) {
  const error = new Error(
    `web_fetch refused ${host}:${port}: it resolves to a private, loopback or link-local address `
      + `(${addresses.length ? addresses.join(', ') : 'local host'}) and is not granted in CTM_NETWORK_PRIVATE_GRANTS.`
  );
  error.code = 'CTM_WEB_FETCH_PRIVATE_TARGET';
  error.host = host;
  error.port = port;
  error.addresses = addresses;
  return error;
}

function dnsFailureError(host, cause) {
  const error = new Error(`web_fetch could not resolve ${host}: ${cause && cause.message ? cause.message : cause}`);
  error.code = 'CTM_WEB_FETCH_DNS';
  error.host = host;
  return error;
}

function noProxyError() {
  const error = new Error(
    'web_fetch does not use a proxy: it connects directly to the validated address of the target host, '
      + 'so this request failed at the direct connection. A network that reaches the internet only through '
      + 'a proxy cannot be used by web_fetch.'
  );
  error.code = 'CTM_WEB_FETCH_NO_PROXY';
  return error;
}

// Step 4: resolve (IP literals skip the resolver), validate EVERY answer, then
// pin to the first validated address.
async function resolveAndValidateTarget(parsed, { resolveHost, env }) {
  const host = urlHost(parsed);
  const port = urlPort(parsed);
  const literal = net.isIP(host) !== 0;
  let addresses;
  if (literal) {
    addresses = [host];
  } else {
    let answers;
    try {
      answers = await resolveHost(host);
    } catch (err) {
      throw dnsFailureError(host, err);
    }
    addresses = (Array.isArray(answers) ? answers : [answers])
      .map((answer) => (typeof answer === 'string' ? answer : answer && answer.address))
      .filter(Boolean);
    if (addresses.length === 0) throw dnsFailureError(host, 'no addresses returned');
  }
  const privateName = isLocalHostname(host);
  const privateAnswers = addresses.filter((address) => isPrivateAddress(address));
  if ((privateName || privateAnswers.length > 0) && !isPrivateGrant(host, port, env)) {
    throw privateTargetError(host, port, privateName && privateAnswers.length === 0 ? addresses : privateAnswers);
  }
  // Pin EVERY validated answer (curl tries them in order), so dual-stack fallback
  // keeps working while nothing outside the validated set can be reached.
  return { host, port, literal, addresses, pinnedAddresses: [...new Set(addresses)] };
}

function formatResolveAddress(address) {
  return net.isIP(address) === 6 ? `[${address}]` : address;
}

function buildCurlEnv(env = process.env) {
  const childEnv = { ...env };
  for (const key of DROPPED_ENV_KEYS) delete childEnv[key];
  return childEnv;
}

// curl argv. `-q` MUST be argv[0] (curl only honours it there — it stops
// `.curlrc` being read), and the URL is passed as the argument of `--url` so a
// value starting with "-" can never be parsed as an option. Redirects are NOT
// followed by curl: `--max-redirs 0` and no `-L`; the loop below follows them
// one hop at a time, re-validating each Location.
function buildCurlArgv({ parsed, method, target, timeoutMs, maxBytes, writeOutFormat }) {
  const argv = [
    '-q',
    '-sS',
    '--noproxy', '*',
    '--max-redirs', '0',
    '--proto', '=http,https',
    '--proto-redir', '=http,https',
    '--max-time', String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    '--max-filesize', String(Math.max(1, Math.floor(maxBytes))),
    '-A', USER_AGENT,
  ];
  // curl 8.5.0 cannot express an *IPv6 literal host* in --resolve (exit 49), and
  // an IP-literal host needs no pinning: curl connects to it directly, so there
  // is no resolution step to pin. Hostnames always get the pin.
  if (!target.literal) {
    argv.push('--resolve', `${target.host}:${target.port}:${target.pinnedAddresses.map(formatResolveAddress).join(',')}`);
  }
  if (String(method).toUpperCase() === 'HEAD') argv.push('-I');
  argv.push('--write-out', writeOutFormat, '--url', parsed.href);
  return argv;
}

// The status/Location trailer is delimited by an unguessable per-call sentinel,
// so response bytes cannot forge a status or a Location.
function parseCurlTrailer(stdout, sentinel) {
  const text = String(stdout == null ? '' : stdout);
  const index = text.lastIndexOf(sentinel);
  if (index === -1) return { body: text, status: null, location: '' };
  const tail = text.slice(index + sentinel.length);
  const newline = tail.indexOf('\n');
  const statusText = newline === -1 ? tail : tail.slice(0, newline);
  const location = newline === -1 ? '' : tail.slice(newline + 1);
  const status = Number.parseInt(statusText, 10);
  return { body: text.slice(0, index), status: Number.isFinite(status) ? status : null, location: location.trim() };
}

function hasProxyEnv(env) {
  return PROXY_ENV_KEYS.some((key) => String((env && env[key]) || '').trim() !== '');
}

async function runCurl(argv, { env, timeoutMs, maxBuffer }) {
  try {
    return await execFileAsync('curl', argv, {
      timeout: timeoutMs,
      maxBuffer,
      env: buildCurlEnv(env),
      windowsHide: true,
    });
  } catch (error) {
    // ChildProcess error: a numeric `code` is curl's exit status; `killed`/SIGTERM
    // is our own hard timeout. Both are direct-connect failures.
    const exitCode = typeof error?.code === 'number' ? error.code : null;
    const timedOut = Boolean(error?.killed) || error?.signal === 'SIGTERM';
    if ((timedOut || (exitCode !== null && CONNECT_CLASS_EXIT_CODES.has(exitCode))) && hasProxyEnv(env)) {
      throw noProxyError();
    }
    throw error;
  }
}

/**
 * Fetch `rawUrl`, validating the URL before any policy early return.
 *
 * @returns {Promise<{content: string, status: number|null, finalUrl: string, method: string}>}
 * @throws Error with code CTM_INVALID_URL | CTM_WEB_FETCH_PRIVATE_TARGET |
 *         CTM_WEB_FETCH_NO_PROXY | CTM_WEB_FETCH_DNS | CTM_WEB_FETCH_TOO_MANY_REDIRECTS
 */
async function fetchGuarded(rawUrl, options = {}) {
  const {
    method = 'GET',
    timeout_ms: timeoutMs = DEFAULT_TIMEOUT_MS,
    max_bytes: maxBytes = 50_000,
    env = process.env,
    resolveHost = defaultResolveHost,
    assertPolicy = null,
    maxRedirects = MAX_REDIRECTS,
  } = options;

  const totalTimeoutMs = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + totalTimeoutMs;
  const bufferBytes = Math.max(64 * 1024, Number(maxBytes) * 2 + 4096);

  const requestedMethod = String(method == null ? 'GET' : method);
  if (!ALLOWED_METHODS.test(requestedMethod)) {
    throw invalidUrlError(`the "${requestedMethod}" method is not fetched (only GET and HEAD)`);
  }

  let currentUrl = typeof rawUrl === 'string' ? rawUrl : String(rawUrl == null ? '' : rawUrl);
  let currentMethod = requestedMethod.toUpperCase();
  let hops = 0;

  while (true) {
    const parsed = assertWebFetchUrl(currentUrl, currentMethod);
    if (typeof assertPolicy === 'function') assertPolicy(parsed.href, { tool: 'web_fetch' });
    const target = await resolveAndValidateTarget(parsed, { resolveHost, env });

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      const error = new Error(`web_fetch timed out after ${totalTimeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      throw error;
    }

    const sentinel = crypto.randomBytes(16).toString('hex');
    const argv = buildCurlArgv({
      parsed,
      method: currentMethod,
      target,
      timeoutMs: remainingMs,
      maxBytes: Number(maxBytes),
      writeOutFormat: `${sentinel}%{http_code}\n%{redirect_url}`,
    });
    const { stdout, stderr } = await runCurl(argv, { env, timeoutMs: remainingMs, maxBuffer: bufferBytes });
    const { body, status, location } = parseCurlTrailer(stdout, sentinel);

    if (location && REDIRECT_STATUSES.has(status)) {
      hops += 1;
      if (hops > maxRedirects) {
        const error = new Error(`web_fetch refused to follow more than ${maxRedirects} redirects`);
        error.code = 'CTM_WEB_FETCH_TOO_MANY_REDIRECTS';
        throw error;
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, parsed.href).href;
      } catch {
        throw invalidUrlError(`the redirect target "${location}" is not a valid URL`);
      }
      if (status === 303) currentMethod = 'GET';
      currentUrl = nextUrl;
      continue;
    }

    if (stderr && !body) throw new Error(String(stderr).slice(0, ERROR_BODY_CHARS));
    return { content: body, status, finalUrl: parsed.href, method: currentMethod };
  }
}

module.exports = {
  assertWebFetchUrl,
  buildCurlArgv,
  buildCurlEnv,
  defaultResolveHost,
  fetchGuarded,
  parseCurlTrailer,
  resolveAndValidateTarget,
  CONNECT_CLASS_EXIT_CODES,
  DROPPED_ENV_KEYS,
  FORBIDDEN_PROXY_ARGV,
  MAX_REDIRECTS,
  PROXY_ENV_KEYS,
};
