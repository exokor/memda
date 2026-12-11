'use strict';

// proxy-candidate DETECTION for the egress
// proxy setting — propose, never apply. Detection runs only on an explicit user action, and
// the UI then shows what was found; nothing here writes a setting, and nothing at boot calls it.
//
// Why this is not in `packages/shared/network/egress-proxy.js`. That file is a released authority: the
// installer mirrors it byte-for-byte (tools/release-baseline.js), and a mirror must not depend on a
// path the installer tree does not carry. Detection is CTM-side and on-demand — an installer never
// probes for a proxy — so keeping it out of the mirrored primitive also keeps `/proc` out of it
// (tools/platform-seam-lint.js counts `/proc` literals below the primitive). The two WSL reads
// themselves live in the seam, `packages/shared/platform/wsl.js`, which is where a POSIX-only path belongs.
//
// A probe is an HTTP `CONNECT api.anthropic.com:443`: only a `200` status line makes a port a
// candidate. TLS is never completed (the tunnel is destroyed at once), so a loopback probe touches
// nothing real, and "the port is open" is never mistaken for a proxy.

const http = require('node:http');
const nodeFs = require('node:fs');
const { directAgent } = require('./egress-proxy');
const { isWsl, wslDefaultGateway } = require('../platform/wsl');

/** Clash / Clash Verge Rev / v2rayN mixed-port defaults — the ports a client most often leaves open. */
const DETECT_PORTS = Object.freeze([7890, 7897, 10809]);
/** The authority the probe CONNECTs to. Only its status line is read; no byte of TLS is exchanged. */
const DETECT_PROBE_TARGET = 'api.anthropic.com:443';
const DETECT_TIMEOUT_MS = 800;
const LOOPBACK_HOST = '127.0.0.1';

function _probeConnectProxy(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.request({
      host, port, method: 'CONNECT', path: DETECT_PROBE_TARGET,
      headers: { host: DETECT_PROBE_TARGET },
      timeout: timeoutMs,
      agent: directAgent('http:'), // The probe itself must never be sent through a proxy
    });
    const done = (answer) => { try { req.destroy(); } catch { /* expected: already gone */ } resolve(answer); };
    req.on('connect', (res, socket) => {
      try { socket.destroy(); } catch { /* expected: already gone */ }
      resolve((res && res.statusCode) === 200);
    });
    req.on('timeout', () => done(false));
    req.on('error', () => resolve(false));
    req.end();
  });
}

/**
 * Detection PROPOSES, verification decides — and nothing here applies a proxy by itself.
 *
 * Candidates are `127.0.0.1:<port>` for `DETECT_PORTS` plus `opts.ports`, and — when this is WSL2
 * (`packages/shared/platform/wsl.js#isWsl`) — the default-route gateway from the same seam, so a
 * Windows-side proxy is reachable without a shell. A port is kept only when an HTTP
 * `CONNECT api.anthropic.com:443` answers `200`. Never throws; the probes run in parallel with an
 * 800 ms socket timeout.
 *
 * @param {{ ports?: number[], platform?: string, fsImpl?: object, timeoutMs?: number }} [opts]
 * @returns {Promise<Array<{url: string, host: string, port: number, source: 'loopback'|'wsl-gateway'}>>}
 */
async function detectProxyCandidates(opts = {}) {
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DETECT_TIMEOUT_MS;
  const fsImpl = opts.fsImpl || nodeFs;
  const platform = opts.platform || process.platform;
  const ports = [...DETECT_PORTS];
  if (Array.isArray(opts.ports)) {
    for (const port of opts.ports) if (Number.isInteger(port) && port > 0 && port < 65536 && !ports.includes(port)) ports.push(port);
  }
  const hosts = [{ host: LOOPBACK_HOST, source: 'loopback' }];
  if (platform === 'linux' && isWsl(fsImpl)) {
    const gateway = wslDefaultGateway(fsImpl);
    if (gateway && gateway !== '0.0.0.0') hosts.push({ host: gateway, source: 'wsl-gateway' });
  }
  const probes = [];
  for (const { host, source } of hosts) for (const port of ports) probes.push({ host, port, source });
  const answers = await Promise.all(probes.map((probe) => _probeConnectProxy(probe.host, probe.port, timeoutMs)));
  return probes
    .filter((_, index) => answers[index])
    .map(({ host, port, source }) => ({ url: `http://${host}:${port}`, host, port, source }));
}

module.exports = { detectProxyCandidates, DETECT_PORTS, DETECT_PROBE_TARGET };
