'use strict';

// Connections API. Shaped exactly like
// http/approvals-api.js — `handleConnectionsApi(req, res, url, deps)` returns
// `false` when the path is not its own, so api-memda.js dispatches to it with one
// line.
//
// The record is the authority, and these routes only read it or ask the probe to
// refresh it:
//   - reads go through readBrain (the read pool), the probe's writes through
//     writeBrain (the owner worker, gated by BRAIN_CALL_WHITELIST);
//   - `Promise.resolve(...)` around both, because readBrain/writeBrain return a
//     promise over the wire and a plain value under the in-process test seam;
//   - the probe and the Slack reconnect starter are injectable (`deps.probe`,
//     `deps.startSlackReconnect`) so a test can exercise the routes without
//     touching a provider, an account file, or a browser.
//
// Routes:
//   GET  /api/memda/connections                    → {connections: [...5 rows], mcp_gateway: {...}|null}
//   POST /api/memda/connections/:kind/probe        → the refreshed row (the card's "Check now")
//   POST /api/memda/connections/slack/reconnect    → {started: true}
//   POST /api/memda/connections/gmail|calendar|github/reconnect
//                                                   → 400 {error:'reconnect_unsupported', setup:'/setup'}
//   unknown kind (probe or reconnect)               → 404
//
// Status codes: 400 invalid_connection_kind / invalid_connection_state /
// connection_detail_secret / reconnect_unsupported — the caller's request cannot
// be honored; 404 not_found — no such kind; 500 otherwise.
const { jsonResponse, readBody } = require('./api-utils');
const { probeConnections, KIND_LIST } = require('../connections/probe');
const { startSlackAuthFlow } = require('./slack-api');

// One kind is probed by the card's own button; the record write is the same op the
// scheduled probe uses, so both paths keep the row true the same way.
const CONNECTION_ROUTE = /^\/api\/memda\/connections\/([\w-]+)\/(probe|reconnect)$/;
const GATEWAY_STATUS_TIMEOUT_MS = 3_000;

function errorStatus(error) {
  if (!error) return 500;
  if (
    error.code === 'invalid_connection'
    || error.code === 'invalid_connection_kind'
    || error.code === 'invalid_connection_state'
    || error.code === 'connection_detail_secret'
  ) return 400;
  return 500;
}

function errorBody(error) {
  const code = (error && error.code) || 'internal_error';
  return { error: code, message: String((error && error.message) || error || 'unknown error') };
}

// The gateway's live `/_status` payload, alongside the record. It is NOT part of the
// record: the record says whether the gateway is connected, this says what the
// process is doing right now, and a failed lookup is null rather than an error —
// the page still renders the four rows.
function defaultFetchGatewayStatus() {
  const { getMcpGatewayClient, isGatewayDisabled } = require('../lib/mcp-gateway-client');
  if (isGatewayDisabled(process.env)) return null;
  return getMcpGatewayClient().fetchStatus({ timeoutMs: GATEWAY_STATUS_TIMEOUT_MS });
}

function handleConnectionsApi(req, res, url, deps) {
  const {
    readBrain,
    writeBrain,
    probe = probeConnections,
    startSlackReconnect = (options) => startSlackAuthFlow(options),
    fetchGatewayStatus = defaultFetchGatewayStatus,
  } = deps || {};
  const p = url.pathname;
  const m = req.method;
  if (p !== '/api/memda/connections' && !p.startsWith('/api/memda/connections/')) return false;

  // GET /api/memda/connections — always the five kinds, in surface order.
  if (p === '/api/memda/connections' && m === 'GET') {
    Promise.resolve()
      .then(() => readBrain('listConnections', []))
      .then((connections) => Promise.resolve()
        .then(() => fetchGatewayStatus())
        .catch(() => {
          /* expected: the gateway's live /_status is advisory, not part of the record — the five rows must render without it */
          return null;
        })
        .then((mcpGateway) => ({ connections: connections || [], mcp_gateway: mcpGateway || null })))
      .then((payload) => jsonResponse(res, payload))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  const match = p.match(CONNECTION_ROUTE);
  if (match && m === 'POST') {
    const kind = match[1];
    if (!KIND_LIST.includes(kind)) {
      return jsonResponse(res, { error: 'not_found', message: `unknown connection kind: ${kind}` }, 404), true;
    }
    if (match[2] === 'probe') {
      // A body is optional here, but draining it keeps the socket reusable.
      Promise.resolve()
        .then(() => readBody(req).catch(() => ({})))
        .then(() => probe({ read: readBrain, write: writeBrain, kinds: [kind] }))
        .then((rows) => jsonResponse(res, (rows && rows[0]) || null))
        .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
      return true;
    }
    // Reconnect. Slack has an in-app OAuth flow; everything else — Gmail, Calendar, GitHub
    // and the MCP gateway — is configured on the setup page, so the record links there rather
    // than inventing a second connect path. This reconnect handler deliberately leaves github on this same
    // unsupported flow: the real GitHub account flow (Connect/adopt) arrives later.
    if (kind !== 'slack') {
      return jsonResponse(res, {
        error: 'reconnect_unsupported',
        setup: '/setup',
        message: `${kind} is reconnected from the setup page`,
      }, 400), true;
    }
    Promise.resolve(startSlackReconnect({ force: true }))
      .then(() => jsonResponse(res, { started: true }))
      .catch((error) => jsonResponse(res, errorBody(error), errorStatus(error)));
    return true;
  }

  return false;
}

module.exports = { handleConnectionsApi };
