'use strict';

// External port-scan assist (CTM Go-Live Wizard).
//
// This is a SELF-CHECK, not a scanner: it only ever probes the box's OWN
// discovered WAN IP, on exactly the three ports the outside-LAN spec cares
// about (22 ssh, 3456 CTM http, 3457 Memda http) — never an arbitrary host,
// never a caller-supplied target. Every collaborator (WAN IP discovery, port
// probing, an optional true-external vantage) is dependency-injected so this
// module never makes a real network call unless the caller wires one in.
//
// CRITICAL HONESTY REQUIREMENT: the default port probe is a direct TCP
// connect from THIS host to its own WAN IP — a hairpin-NAT-limited vantage.
// Many home routers do not hairpin, so "no open findings" from the default
// method is NOT proof of no exposure; it always ships with a caveat saying
// so. Passing `externalProbe` (a hook for a future true-external checker,
// e.g. via the tunnel edge or a public port-check API) switches `method` to
// 'external' and drops that specific caveat in favor of one naming the
// injected vantage instead.

const net = require('net');

const DEFAULT_PORTS = Object.freeze([22, 3456, 3457]);
const DEFAULT_IP_ENDPOINTS = Object.freeze([
  'https://api.ipify.org',
  'https://ifconfig.me/ip',
]);
const DEFAULT_IP_TIMEOUT_MS = 5000;
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;

function errMessage(err) {
  return (err && err.message) ? err.message : String(err || 'unknown error');
}

function isValidIpv4(value) {
  const s = String(value == null ? '' : value).trim();
  if (!/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(s)) return false;
  return s.split('.').every((part) => Number(part) <= 255);
}

// ---------------------------------------------------------------------------
// WAN IP discovery (injectable; default tries a bounded list of plain-text
// "what is my ip" HTTPS endpoints, in order, first valid IPv4 wins)
// ---------------------------------------------------------------------------

async function fetchIpText(fetchImpl, url, timeoutMs) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is unavailable in this runtime');
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller
    ? setTimeout(() => controller.abort(), Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_IP_TIMEOUT_MS)
    : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    const res = await fetchImpl(url, { method: 'GET', signal: controller ? controller.signal : undefined });
    const ok = res && (res.ok === undefined ? true : res.ok);
    if (!ok) throw new Error(`HTTP ${(res && res.status) || 0}`);
    const text = typeof res.text === 'function' ? await res.text() : String(res.body || res);
    return String(text == null ? '' : text).trim();
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// Tries each endpoint in order; the first one that returns a parseable IPv4
// wins. Never throws for an individual endpoint failure — only throws (with
// every attempt's error attached) when ALL endpoints fail, so callers can
// surface "WAN IP discovery failed" as a clean, evidenced result rather than
// an unhandled rejection.
async function defaultDiscoverWanIp(opts = {}) {
  const endpoints = Array.isArray(opts.ipEndpoints) && opts.ipEndpoints.length
    ? opts.ipEndpoints
    : DEFAULT_IP_ENDPOINTS;
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  const timeoutMs = Number(opts.ipTimeoutMs || opts.timeoutMs) > 0
    ? Number(opts.ipTimeoutMs || opts.timeoutMs)
    : DEFAULT_IP_TIMEOUT_MS;
  const attempts = [];
  for (const url of endpoints) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const raw = await fetchIpText(fetchImpl, url, timeoutMs);
      const ip = raw.split(/\s+/)[0] || '';
      if (isValidIpv4(ip)) return { ip, source: url };
      attempts.push(`${url}: response was not a parseable IPv4 (${JSON.stringify(raw.slice(0, 40))})`);
    } catch (err) {
      attempts.push(`${url}: ${errMessage(err)}`);
    }
  }
  throw Object.assign(new Error(`WAN IP discovery failed on all endpoints: ${attempts.join('; ')}`), {
    code: 'wan_ip_discovery_failed',
    attempts,
  });
}

// ---------------------------------------------------------------------------
// Port probing (injectable; default is a direct TCP connect from this host —
// see the hairpin-NAT caveat above)
// ---------------------------------------------------------------------------

function defaultProbePort(ip, port, opts = {}) {
  const timeoutMs = Number(opts.connectTimeoutMs || opts.timeoutMs) > 0
    ? Number(opts.connectTimeoutMs || opts.timeoutMs)
    : DEFAULT_CONNECT_TIMEOUT_MS;
  const socketFactory = typeof opts.createSocket === 'function' ? opts.createSocket : () => new net.Socket();

  return new Promise((resolve) => {
    let settled = false;
    let socket;
    try {
      socket = socketFactory();
    } catch (err) {
      resolve({ state: 'unknown', evidence: `could not create a probe socket: ${errMessage(err)}` });
      return;
    }

    const finish = (state, evidence) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.destroy(); } catch { /* best-effort */ }
      resolve({ state, evidence });
    };

    const timer = setTimeout(
      () => finish('filtered', `no response from ${ip}:${port} within ${timeoutMs}ms (connect timed out)`),
      timeoutMs,
    );
    if (timer && typeof timer.unref === 'function') timer.unref();

    socket.once('connect', () => finish('open', `TCP connect to ${ip}:${port} succeeded`));
    socket.once('error', (err) => {
      if (err && err.code === 'ECONNREFUSED') {
        finish('closed', `TCP connect to ${ip}:${port} was refused (ECONNREFUSED)`);
        return;
      }
      if (err && (err.code === 'ETIMEDOUT' || err.code === 'EHOSTUNREACH' || err.code === 'ENETUNREACH')) {
        finish('filtered', `TCP connect to ${ip}:${port} did not complete (${err.code})`);
        return;
      }
      finish('unknown', `TCP connect to ${ip}:${port} errored: ${errMessage(err)}`);
    });

    try {
      socket.connect(port, ip);
    } catch (err) {
      finish('unknown', `TCP connect to ${ip}:${port} threw synchronously: ${errMessage(err)}`);
    }
  });
}

const HAIRPIN_CAVEAT = 'This scan connects from this host to its own discovered WAN IP (a hairpin-NAT-limited '
  + 'vantage). Many home routers do not hairpin loopback traffic, which can make a genuinely open port read as '
  + 'closed/filtered from here. Treat "no open findings" as advisory, not as proof of no exposure, unless an '
  + 'external vantage (externalProbe) produced this result.';

// ---------------------------------------------------------------------------
// Public factory
// ---------------------------------------------------------------------------

function createWanScan(opts = {}) {
  const ports = Array.isArray(opts.ports) && opts.ports.length ? opts.ports.slice() : DEFAULT_PORTS.slice();
  const discoverWanIp = typeof opts.discoverWanIp === 'function' ? opts.discoverWanIp : () => defaultDiscoverWanIp(opts);
  const externalProbe = typeof opts.externalProbe === 'function' ? opts.externalProbe : null;
  const probePort = typeof opts.probePort === 'function' ? opts.probePort : (ip, port) => defaultProbePort(ip, port, opts);
  const now = typeof opts.now === 'function' ? opts.now : () => Date.now();

  async function scan() {
    const method = externalProbe ? 'external' : 'direct_connect';
    const ranAt = new Date(now()).toISOString();

    let wanIp = null;
    try {
      const discovered = await discoverWanIp();
      wanIp = typeof discovered === 'string' ? discovered : (discovered && discovered.ip) || null;
    } catch (err) {
      return {
        ran_at: ranAt,
        wan_ip: null,
        method,
        findings: [],
        caveats: [`WAN IP discovery failed: ${errMessage(err)}`, 'No findings — could not identify a target to probe.'],
      };
    }

    if (!isValidIpv4(wanIp)) {
      return {
        ran_at: ranAt,
        wan_ip: wanIp || null,
        method,
        findings: [],
        caveats: ['WAN IP discovery returned an invalid or missing address.', 'No findings — could not identify a target to probe.'],
      };
    }

    const caveats = [externalProbe
      ? 'Findings were produced by an injected external vantage point (externalProbe), not a direct connect from this host.'
      : HAIRPIN_CAVEAT];

    const findings = [];
    for (const port of ports) {
      let result;
      try {
        // eslint-disable-next-line no-await-in-loop
        result = externalProbe
          ? await Promise.resolve(externalProbe(port, wanIp))
          : await probePort(wanIp, port);
      } catch (err) {
        result = { state: 'unknown', evidence: `probe threw: ${errMessage(err)}` };
      }
      findings.push({
        port,
        state: (result && result.state) || 'unknown',
        evidence: (result && result.evidence) || '',
      });
    }

    return { ran_at: ranAt, wan_ip: wanIp, method, findings, caveats };
  }

  return { scan };
}

module.exports = {
  createWanScan,
  defaultDiscoverWanIp,
  defaultProbePort,
  isValidIpv4,
  DEFAULT_PORTS,
  DEFAULT_IP_ENDPOINTS,
};
