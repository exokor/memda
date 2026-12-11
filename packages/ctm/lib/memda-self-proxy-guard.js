'use strict';

// Moved out of lib/memda-client.js (file-size ceiling); memda-client re-exports every name below.
const { strFlag } = require('./env-flags');

// --- Self-proxy loop guard (CTM <-> agent bridge) --------------------------------------------------
//
// Every /api/models*, /api/memda* and /mcp request CTM cannot answer locally is PROXIED to the agent
// (Memda) port by lib/api/memda-bridge.js -> proxyHttp below. When that port happens to be CTM's OWN
// listening port the request re-enters CTM's router, which proxies it again, one socket per hop, so a
// single request can fan out into an unbounded chain of sockets.
//
// Two independent tells, because neither alone is enough:
//   * the hop header — a request CTM already proxied once carries `x-ctm-proxy-hop`; seeing it on the
//     way back in is unmistakably our own loop, and it survives a hostname/alias spelling that a port
//     comparison alone would miss.
//   * the port — the upstream port equals the port this request arrived on (exact, even for an
//     ephemeral CTM_PORT=0 bind that no config-time comparison can see) or CTM's configured port.
//
// Memda never forwards this header back to CTM: it has no transparent request proxy (its CTM calls —
// packages/agent/lib/ctm-model-registry-notify.js, packages/agent/coding/ctm-transcript-restore-client.js,
// packages/agent/tools/permission-checker.js — each BUILD their own headers, and no memda file pipes an
// inbound request to the CTM port), so the header cannot make a legitimate memda -> CTM call look
// like a loop. Verified for this change by reading those call sites; nothing needs to strip it.
const PROXY_HOP_HEADER = 'x-ctm-proxy-hop';
const SELF_PROXY_CODE = 'CTM_MEMDA_SELF_PROXY';
const SELF_PROXY_STATUS = 508;

/** CTM's own configured port. Mirrors lib/server-config.js's PORT (CTM_PORT || 3456), read at CALL
 *  time through the sanctioned flag reader so a test's before() env is seen; lib/memda-client.js is
 *  loaded by tests that never boot server.js, so a module-init-time copy would be stale there. */
function _ownPort() {
  const parsed = parseInt(strFlag('CTM_PORT') || '3456', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/** The port an incoming request arrived on — exact for an ephemeral (CTM_PORT=0) bind. */
function _requestLocalPort(req) {
  const parsed = Number(req?.socket?.localPort);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Why forwarding a request to `port` would loop back into this very process, or null when it would
 * not. Pure — no socket is opened — so a caller can refuse before dialing.
 * @returns {'hop_header'|'port_self'|null}
 */
function proxyLoopReason(req, port) {
  if (req && req.headers && req.headers[PROXY_HOP_HEADER] !== undefined) return 'hop_header';
  const upstream = Number(port);
  if (!Number.isInteger(upstream) || upstream <= 0) return null;
  if (upstream === _ownPort()) return 'port_self';
  const local = _requestLocalPort(req);
  if (local && upstream === local) return 'port_self';
  return null;
}

function _selfProxyError(reason) {
  const error = new Error(
    `Refusing to dial CTM's own port (${reason}): the Memda agent bridge would loop back into this process`,
  );
  error.code = SELF_PROXY_CODE;
  error.reason = reason;
  return error;
}

/**
 * Answer a would-be self-proxied request at once: 508 Loop Detected, JSON `{ error: 'agent_self_proxy' }`,
 * never forwarded. In-process callers (the paged reader, requestJson/requestSse) get the same refusal
 * as a rejection via _selfProxyError().
 */
function respondSelfProxy(res, reason = 'port_self') {
  const body = JSON.stringify({ error: 'agent_self_proxy', code: SELF_PROXY_CODE, reason });
  try {
    if (res.headersSent || res.writableEnded || res.destroyed) return true;
    res.writeHead(SELF_PROXY_STATUS, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
    });
    res.end(body);
  } catch { /* expected: a client that already went away must not turn the refusal into a router throw */ }
  return true;
}

/** The port a request helper would dial: the caller's explicit one, else getPort(). */
function _dialPort(options, getPort) {
  const explicit = options && options.port;
  return explicit === undefined || explicit === null ? getPort() : explicit;
}

/** A rejected promise when `port` is CTM's own port (no socket is opened), else null. */
function selfPortRefusal(port) {
  const own = _ownPort();
  return own > 0 && Number(port) === own ? Promise.reject(_selfProxyError('port_self')) : null;
}

/**
 * requestJson/requestSse are CTM's token-holder calls INTO the agent (the paged reader, the lead-model
 * switch, the provider/usage reads). With the agent port equal to CTM's own, dialing it would land on
 * CTM's own router. Refuse up front instead: the caller gets a named rejection, no socket is opened.
 */
function guardJsonRequest(impl, getPort) {
  return (pathname, options = {}) => selfPortRefusal(_dialPort(options, getPort)) || impl(pathname, options);
}

/** proxyHttp's guard: answers 508 and returns true when forwarding to `port` would loop, else false. */
function refuseSelfProxy(req, res, port) {
  const reason = proxyLoopReason(req, port);
  return reason ? respondSelfProxy(res, reason) : false;
}

module.exports = {
  refuseSelfProxy,
  guardJsonRequest,
  selfPortRefusal,
  PROXY_HOP_HEADER,
  SELF_PROXY_CODE,
  SELF_PROXY_STATUS,
  _ownPort,
  _requestLocalPort,
  proxyLoopReason,
  _selfProxyError,
  respondSelfProxy,
};
