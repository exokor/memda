'use strict';

// The admin channel's reachability probe and its connect-failure shape, hand-split VERBATIM out of
// oauth-proxy.js when that file reached the 1500-line cap (tools/file-size-lint.js).
//
// The proxy is the only process holding a route's private-CA material, so the readiness probe runs
// here, over the admin channel, using the exact same dial path the real routed traffic uses
// (lib/model-proxy/upstream-http.js) -- never a second, divergent probe implementation. The probe
// sends NO route headers and NEVER returns the upstream's body or headers to the caller.
//
// Every identifier keeps its name, so oauth-proxy.js's own call sites are byte-identical.

const routes = require('./routes');
const upstreamHttp = require('./upstream-http');
// An upstream that resolves to MULTIPLE
// addresses (one IPv4 + several IPv6 ULAs); Node's happy-eyeballs dial wraps every
// per-address failure into an AggregateError whose OWN err.code/err.message report only
// the FIRST attempt -- the exact reason a 503 could only ever say "EHOSTUNREACH"
// with no address, even though curl/ping/a plain https.request from a shell reached the
// same host every time. err.errors (when present) carries one entry per attempted
// address; this pulls {code, address, port} out of each one so the admin caller (and,
// through it, the 503 delegate-worker.js returns) can see exactly which address(es)
// failed and how, never falling back to a single opaque code.
function _describeProbeError(err) {
  const fallbackCode = (err && (err.code || err.name || err.message)) || 'probe_failed';
  const rawErrors = err && Array.isArray(err.errors) && err.errors.length ? err.errors : [err];
  const errors = rawErrors.map((e) => ({
    code: (e && (e.code || e.name || e.message)) || 'unknown',
    address: (e && e.address) || null,
    port: e && e.port != null ? e.port : null,
  }));
  return { code: fallbackCode, errors };
}

// Never the key, never the CA, never headers -- only the connect-failure shape.
function _logProbeFailure(alias, ms, errors) {
  const detail = (errors || []).map((e) => `${e.code}${e.address ? '@' + e.address : ''}${e.port != null ? ':' + e.port : ''}`).join(', ');
  console.log(`[oauth-proxy] probe ${alias} unreachable in ${ms} ms: ${detail}`);
}

async function _handleAdminProbe(res, alias, timeoutMs) {
  if (alias === routes.ANTHROPIC_OAUTH_ALIAS) {
    // The built-in alias has no upstream of its own to probe (it's the legacy OAuth
    // passthrough to api.anthropic.com) -- always reachable, nothing to check.
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reachable: true, skipped: true }));
    return;
  }
  const route = routes.getRoute(alias);
  if (!route) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'route_unknown' }));
    return;
  }
  const base = route.baseUrl.replace(/\/$/, '');
  // An anthropic-messages-only route has no /models endpoint of its own -- GET
  // .../messages still proves reachability (a 404/405/401 from the real upstream is
  // still a completed round trip; only a connect/TLS/timeout failure below means
  // "unreachable"). The probe is reachability only, so it sends NO route headers:
  // authenticated endpoints (e.g. a gateway's /models) can take longer than the probe
  // budget, and credentials add no signal since any HTTP status counts.
  const apis = route.upstreamApis || [];
  const suffix = (apis.includes('openai-chat') || apis.includes('openai-responses')) ? '/models' : '/messages';
  const probeUrl = `${base}${suffix}`;
  const startedAt = Date.now();
  try {
    const resp = await upstreamHttp.upstreamRequest({
      url: probeUrl,
      method: 'GET',
      headers: {},
      caPem: route.caPem,
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Drain and discard -- the probe response NEVER carries the upstream's body or headers
    // back to the caller (could contain upstream-specific diagnostics/secrets).
    try { await upstreamHttp.readBodyBuffer(resp.body); } catch { /* expected: draining is best-effort */ }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reachable: true, status: resp.status, ms: Date.now() - startedAt }));
  } catch (err) {
    const ms = Date.now() - startedAt;
    const { code, errors } = _describeProbeError(err);
    _logProbeFailure(alias, ms, errors);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reachable: false, error: code, errors, ms }));
  }
}
module.exports = {
  _describeProbeError,
  _handleAdminProbe,
};