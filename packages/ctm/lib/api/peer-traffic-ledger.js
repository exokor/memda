'use strict';

// The READ surface over the persisted per-peer × stream × direction byte ledger
// (lib/peer-traffic-accounting.js). One route:
//
//   GET /api/traffic/peer-ledger?hours=24&by=peerId,stream
//     -> { ok, window: { sinceMs, untilMs }, rows: [{ hourUtc?, peerId?, stream?, direction, via, bytes,
//        count }], relay }
//
// `rows` is `rollup()`'s output — grouped by the requested dimensions (default `peerId,stream`) with
// `direction` and `via` always keys — over the trailing `hours` (default 24, never wider than the
// ledger's own 35-day retention). `via` is HOW the bytes travelled (`lan`|`relay`|`direct`|`unknown`);
// a row persisted before `via` existed reads `unknown`, and nothing is removed from the
// shape, so a reader that ignores `via` keeps working. `relay` is the relay client's last QUOTA frame
// `{ used_30d, bytes_30d, reset_at,
// state }` when CTM already exposes one, and `null` otherwise: no core reader of the relay plugin's
// own quota state exists, and the brief forbids inventing one here, so the field is an honest null
// rather than a fabricated second source of truth.
//
// WIRING: `register()` alone is the whole wiring (the lib/api/egress.js idiom): the boot site is
// server/init/03.js (`S.peerTrafficLedgerApi = require(...); S.peerTrafficLedgerApi.register();`),
// and the module needs nothing injected. READ ONLY — no mutation, so its auth row
// (lib/auth-rules/init/03.js) is a plain `read`, and lib/security/auth-matrix.json is regenerated
// from it.

const { registerApiRoutes } = require('../api-router');
const { rollup, ledgerReady } = require('../peer-traffic-accounting');

const DEFAULT_HOURS = 24;
// The ledger retains 35 days of hourly buckets; never serve a window wider than it can hold.
const MAX_HOURS = 35 * 24;
const DEFAULT_BY = 'peerId,stream';

function _send(res, status, payload) {
  const text = JSON.stringify(payload === undefined ? {} : payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(text),
    'Cache-Control': 'no-store',
  });
  res.end(text);
}

async function _handlePeerLedger(req, res) {
  const url = new URL(String((req && req.url) || '/'), 'http://localhost');
  const rawHours = Number(url.searchParams.get('hours'));
  const hours = Number.isFinite(rawHours) && rawHours > 0 ? Math.min(Math.floor(rawHours), MAX_HOURS) : DEFAULT_HOURS;
  const by = String(url.searchParams.get('by') || DEFAULT_BY)
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  const untilMs = Date.now();
  const sinceMs = untilMs - hours * 3600_000;
  try {
    await ledgerReady(); // a cold first read waits for the persisted file to load
  } catch {
    /* expected: an unreadable ledger reports what this boot holds rather than failing the read */
  }
  return _send(res, 200, {
    ok: true,
    window: { sinceMs, untilMs },
    rows: rollup({ sinceMs, untilMs, by }),
    relay: null,
  });
}

const ROUTES = [
  { method: 'GET', path: '/api/traffic/peer-ledger', handler: (req, res) => _handlePeerLedger(req, res) },
];

function register() {
  registerApiRoutes('peer-traffic-ledger', ROUTES);
}

module.exports = { register, _handlePeerLedger, DEFAULT_HOURS, MAX_HOURS };
