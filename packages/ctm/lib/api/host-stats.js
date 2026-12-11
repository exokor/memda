'use strict';

// The host-stats
// read surface. Every CTM samples its own host on the existing 60 s resource tick (no new timer —
// the record call rides the tick server.js already runs) and keeps 24 h of one-per-minute rows;
// this route serves them to its own picker and, through the ?machine= proxy, to a hub.
//
//   GET /api/host/stats?latest=1     -> { ok:true, instanceId, latest: HostSample|null }
//   GET /api/host/stats?since=<ms>   -> { ok:true, instanceId, latest, samples: HostSample[] }
//                                       `since` is clamped to now-24h (the retention window), so
//                                       `?since=0` means "everything retained", never "everything
//                                       ever" — a caller cannot ask for a row the purge dropped.
//
// Like lib/api/machines.js (and unlike the lib/api/*.js extraction slices) this is NEW surface
// — the handler body lives here, so there is no legacy handleApi branch to delete and
// tests-integration/api-router-parity.test.js's no-dual-dispatch rule is satisfied by construction.
// Auth is NOT evaluated here: lib/auth-rules.js carries the row — read, NOT loopbackOnly (a phone
// picker reads another machine through the hub), peerControl:true — and a route with no rule
// is 403 auth_rule_missing by design, so the rule row and this registration must land together.
const { registerApiRoutes } = require('../api-router');
const remoteMachineProxy = require('../remote-machine-proxy');

// Mirrors lib/host-stats.js's DEFAULT_RETENTION_MS. It is the clamp floor here, so a caller asking
// for a wider window than the sampler keeps is answered with the rows that actually exist.
const RETENTION_MS = 24 * 60 * 60 * 1000;
const ROUTE = 'GET /api/host/stats';
// The fseventsd
// health read. Same host-stats cluster, same `_machineRouted` wrapper — a hub reads a member's
// health over the ?machine= + peer-bearer leg exactly like the counters above.
const FSEVENTS_ROUTE = 'GET /api/host/fsevents-health';

let _deps = null;

function configure({
  hostStats, db = null, registry = null,
  sendJsonResponse,
  fseventsMonitor = null,
} = {}) {
  _deps = { hostStats, db, registry, sendJsonResponse, fseventsMonitor };
}

function _send(res, status, payload) {
  if (_deps && typeof _deps.sendJsonResponse === 'function') return _deps.sendJsonResponse(res, status, payload);
  const body = JSON.stringify(payload || {});
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

// This machine's own minted id — the instanceId a hub keys the response by. Read through the
// accessor (never re-derived here), and '' rather than a throw before boot has primed identity: a
// 200 with an empty id is a truthful "sampler is up, identity is not yet" answer.
function _instanceId() {
  try {
    const access = require('../instance-identity-access');
    const identity = access.getInstanceIdentity({ required: false });
    return (identity && identity.instanceId) || '';
  } catch {
    return ''; // expected: instance identity is not ready yet (early boot / pre-initDb)
  }
}

// Self-contained on purpose: no countTasks/lastCreateAt here. Those two are injected into
// lib/host-stats.js by server.js (it owns the live session map and the status bindings), so this
// handler only reads what the sampler already wrote.
async function handleHostStats(req, res, url) {
  const stats = _deps && _deps.hostStats;
  // ORDER MATTERS: the history read is the slow leg (a DB-owner round trip, ~1 ms alone but seconds
  // under load), and `latest` is the in-memory sample. Reading `latest` FIRST lets a tick land
  // mid-read, so the answer carries a row NEWER than the `latest` object beside it — which is exactly
  // how this file's own assertion `latest === samples[last]` can fail under load.
  // Reading history first makes `latest.at >= samples[last].at` hold for the whole answer.
  const payload = { ok: true, instanceId: _instanceId(), latest: null };

  const sinceRaw = url && url.searchParams ? url.searchParams.get('since') : null;
  if (sinceRaw != null && sinceRaw !== '') {
    const now = Date.now();
    const floor = now - RETENTION_MS;
    const requested = Number(sinceRaw);
    const since = Math.min(Math.max(Number.isFinite(requested) ? Math.trunc(requested) : floor, floor), now);
    payload.samples = stats && typeof stats.history === 'function' ? await stats.history({ sinceMs: since }) : [];
  }
  payload.latest = stats && typeof stats.latest === 'function' ? (stats.latest() || null) : null;
  return _send(res, 200, payload);
}

// Remote history comes from the hub’s durable telemetry copy; a cold reachable cache seeds once.
// Latest-only and fsevents reads retain the existing one-hop peer proxy. The API layer supplies
// collaborators so the shared collection policy does not import the registry back into itself.
// Local requests retain the sampler’s existing wire shape.
function _machineRouted(route, local) {
  return async (req, res, url) => {
    if (route === ROUTE && await require('../machine-host-history').handleRemoteHistory(req, res, url,
      { ..._deps, localInstanceId: _instanceId(),
        db: (_deps && _deps.db) || require('../../db-owner-client'),
        registry: (_deps && _deps.registry) || require('../machine-registry'),
        forwardMachineHttp: remoteMachineProxy.forwardMachineHttp,
        buildPeerControlHeaders: require('../remote-machine-create').buildPeerControlHeaders,
        forwardedByOf: require('../remote-machine-create').forwardedByOf })) return;
    if (remoteMachineProxy.isMachineRouted(req, url)
      && await remoteMachineProxy.maybeProxyMachineRequest(req, res, url, { route })) return;
    return local(req, res, url);
  };
}

// The monitor's own last row, verbatim — the hub/reader decides what the state means.
// `{state:'unknown'}` (not 200-with-null) before the first tick, and 404 `fsevents_monitor_off` when
// no monitor was injected at all (a dev instance, or a non-darwin primary, where server.js's gated
// block never runs). Serve `/api/host/stats`'s own self-description rule: the answer says what the
// host knows, never a guess.
function handleFsEventsHealth(req, res) {
  const monitor = _deps && _deps.fseventsMonitor;
  if (!monitor || typeof monitor.snapshot !== 'function') {
    return _send(res, 404, { error: 'fsevents_monitor_off' });
  }
  return _send(res, 200, monitor.snapshot() || { state: 'unknown' });
}

function register() {
  registerApiRoutes('host-stats', [
    { method: 'GET', path: '/api/host/stats', handler: _machineRouted(ROUTE, (req, res, url) => handleHostStats(req, res, url)) },
    { method: 'GET', path: '/api/host/fsevents-health', handler: _machineRouted(FSEVENTS_ROUTE, (req, res) => handleFsEventsHealth(req, res)) },
  ]);
}

module.exports = { configure, register, handleHostStats, handleFsEventsHealth };
