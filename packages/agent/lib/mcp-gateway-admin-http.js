'use strict';

// Extracted verbatim out of mcp-gateway-client.js —
// no behavior change — purely to create real file-size-ratchet headroom in
// that file for the boot-instrumentation log lines. Bare admin/health
// HTTP helpers used by the probe-and-adopt flow and by stop()'s
// adopted-shutdown path; re-required back into mcp-gateway-client.js, which
// still re-exports `defaultAdminTokenFile` from its own module.exports for
// back-compat.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

// Port-scoped. Must mirror the worker's own default
// exactly — one token file per gateway PORT, never one global file shared by
// every instance's gateway (see workers/mcp-gateway-process.js).
function defaultAdminTokenFile(env, port) {
  return env.MEMDA_MCP_GATEWAY_ADMIN_TOKEN_FILE
    || path.join(os.homedir(), '.memda', 'live-data', `mcp-gateway-admin-${port}.token`);
}

function readAdminToken(adminTokenFile) {
  try {
    return fs.readFileSync(adminTokenFile, 'utf8').trim();
  } catch {
    return null;
  }
}

// Bare GET/POST helpers used by the probe-and-adopt flow and by
// stop()'s adopted-shutdown path. Deliberately tiny and never throw — every
// failure mode (timeout, ECONNREFUSED, malformed body) resolves to a falsy/
// null value so callers can treat "couldn't reach it" and "reached it but it
// said no" uniformly.
function probeHealthz(port, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/_healthz', timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

// `extraHeaders`: the adopt call sites pass the adopting
// client's own pid (X-Memda-Adopter-Pid) so the worker can tell a genuinely new
// adopter from a same-daemon re-adopt heartbeat — see
// lib/mcp-gateway-admin-http-client.js's createOrphanWatch().markAdopted.
function postAdmin(port, adminPath, token, timeoutMs, extraHeaders = {}) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: '127.0.0.1', port, path: adminPath, method: 'POST', timeout: timeoutMs,
        headers: { Authorization: `Bearer ${token}`, 'Content-Length': 0, ...extraHeaders },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          let body = null;
          try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { /* expected: a non-JSON/empty admin response still resolves with status alone */ }
          resolve({ status: res.statusCode, body });
        });
      },
    );
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

module.exports = { defaultAdminTokenFile, readAdminToken, probeHealthz, postAdmin };
