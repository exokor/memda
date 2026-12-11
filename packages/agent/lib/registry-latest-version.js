'use strict';

// (anonymous update check): resolve a package's published `latest`
// version from the npm registry with a plain HTTPS GET.
//
// Why this module exists: Memda's update check used to run
// `npm view create-memda version`. The npm CLI attaches whatever registry
// credentials the logged-in user has -- the `//registry.npmjs.org/:_authToken=`
// line in ~/.npmrc, NPM_CONFIG_USERCONFIG, or npm_config_* environment -- to that
// request, so a purely informational "is a newer version out?" probe shipped the
// user's token to the registry.
//
// This module is anonymous by construction: it sets only Accept and User-Agent,
// never an Authorization / npm-auth-type / Cookie header, never reads an .npmrc,
// and never spawns npm. CTM's own update check does the same
// (packages/ctm/lib/agent-version-service.js, DEFAULT_REGISTRY_BASE_URL).
//
// Contract: fetchLatestVersion(packageName, opts) resolves the version string or
// rejects. Callers keep today's silent failure behaviour. opts.baseUrl is the
// injectable registry base (tests point it at a loopback stub).

const http = require('node:http');
const https = require('node:https');

const DEFAULT_REGISTRY_BASE_URL = 'https://registry.npmjs.org';
// Matches the timeout the `npm view` call it replaced used.
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 512 * 1024;

function latestVersionUrl(packageName, baseUrl = DEFAULT_REGISTRY_BASE_URL) {
  const base = String(baseUrl || DEFAULT_REGISTRY_BASE_URL).replace(/\/+$/, '');
  return `${base}/${encodeURIComponent(packageName)}/latest`;
}

// One GET. The header map below is the WHOLE request: no credential source is
// consulted, so there is nothing for a caller to leak.
function _requestOnce(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const client = parsed.protocol === 'http:' ? http : https;
    const req = client.get(parsed, {
      headers: {
        Accept: 'application/vnd.npm.install-v1+json, application/json',
        'User-Agent': 'memda-update-check',
      },
    }, (res) => {
      let body = '';
      let settled = false;
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > MAX_BODY_BYTES && !settled) {
          settled = true;
          req.destroy(new Error('registry_body_too_large'));
        }
      });
      res.on('end', () => {
        if (settled) return;
        settled = true;
        resolve({ status: res.statusCode, headers: res.headers, body });
      });
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
    req.on('error', reject);
    // Idle-socket timeout: an unresponsive registry must not hang the daemon
    // boot path for longer than the caller's deadline.
    req.setTimeout(timeoutMs, () => req.destroy(new Error('registry_timeout')));
  });
}

async function fetchLatestVersion(packageName, opts = {}) {
  if (typeof packageName !== 'string' || !packageName) throw new Error('registry_package_required');
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : DEFAULT_TIMEOUT_MS;
  const baseUrl = opts.baseUrl || DEFAULT_REGISTRY_BASE_URL;

  // No redirect is followed: the registry serves `/latest` directly, and a 3xx
  // (another host, or an https -> http downgrade) fails the probe silently
  // instead of widening where this request may go.
  const res = await _requestOnce(latestVersionUrl(packageName, baseUrl), timeoutMs);
  if (!(res.status >= 200 && res.status < 300)) throw new Error(`registry_http_${res.status}`);

  let doc;
  try {
    doc = JSON.parse(res.body);
  } catch {
    throw new Error('registry_body_unparseable');
  }
  // The abbreviated `/latest` document carries a top-level `version`; the full
  // packument carries the same value under `dist-tags.latest`. Accept either.
  const tagged = doc && doc['dist-tags'] && doc['dist-tags'].latest;
  const latest = typeof tagged === 'string' && tagged ? tagged : (doc && doc.version);
  if (typeof latest !== 'string' || !latest.trim()) throw new Error('registry_latest_unavailable');
  return latest.trim();
}

// Moved VERBATIM out of agent.js's checkForUpdates so the comparison
// contract is testable; the bodies are unchanged.
function isNewer(a, b) {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false; }
  return false;
}

function lag(a, b) {
  const latestParts = String(a || '').split('.').map(n => Number(n) || 0);
  const currentParts = String(b || '').split('.').map(n => Number(n) || 0);
  return {
    major: Math.max(0, (latestParts[0] || 0) - (currentParts[0] || 0)),
    minor: Math.max(0, (latestParts[1] || 0) - (currentParts[1] || 0)),
    patch: Math.max(0, (latestParts[2] || 0) - (currentParts[2] || 0)),
  };
}

module.exports = {
  DEFAULT_REGISTRY_BASE_URL,
  DEFAULT_TIMEOUT_MS,
  latestVersionUrl,
  fetchLatestVersion,
  isNewer,
  lag,
};
