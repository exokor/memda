'use strict';

// The ONE source of the CURRENT pool members'
// own origins, installed into the external network guard's `allowlist` mode so a CTM box can dial its
// own pool members (the registry probe sweep and the member relay origin) without widening the guard
// for anything else.
//
// The BOUNDARY this file enforces: the only input is the persisted machine registry (read through the
// SAME cached list `lib/peer-row-fetch.js` already reads per dial) INTERSECTED with live pool membership
// (`lib/machine-pool.js` `getMachinePool().isMember(id)`). Nothing from a request body, session content,
// or an in-memory peer-supplied list (a manifest's advertised origins that were not persisted, a
// hub-bridge candidate list) ever reaches the source — see `poolMemberOrigins` below, whose whole input
// is `{ rows, isMember, aliasOrigin, coordinatorId }`.
//
// Dependency position: this module requires only leaf helpers (`./member-dial-candidates`,
// `../../shared/network/external-network-guard`) and, lazily inside the installed reader, the cached
// population view (`./population-configuration`) and this box's own relay origins (`./peer-identity`).
// The lazy requires keep the boot graph's load order unchanged.

const { coordinatorAliasOrigin } = require('./member-dial-candidates');
const guard = require('@memda/shared/network/external-network-guard');

/** Trim to a string, bounded — a hostile row cannot hand the source a megabyte to compare. */
function _text(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _array(value) {
  return Array.isArray(value) ? value : [];
}

/** A loopback / `<name>.localhost` host is already admitted by `isLocalHost` in every mode — skip it. */
function _isLocalHostname(host) {
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '127.0.0.1' || host.startsWith('127.')) return true;
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true;
  return false;
}

/**
 * Normalize ONE url/origin string into the `host:port` pair the guard matches on, or `''` when it is
 * not a usable http(s) dial target (a malformed url, a non-http scheme, or no host). Port is the
 * explicit url port, else the scheme default (80/443) — the SAME normalization the guard applies, so
 * `https://h` here and `https://h` at the dial both read `h:443`.
 */
function _pairOf(value) {
  const raw = _text(value);
  if (!raw) return '';
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return ''; // expected: a malformed row url is not a dial target
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || _isLocalHostname(host)) return '';
  const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return '';
  return `${host}:${port}`;
}

/**
 * The set of `host:port` the CURRENT pool members' rows name, read from persisted fields
 * ONLY (`url`, `urls[]`, `lanTls.urls[]`, `peer.relayOrigins[]` — every one of them written by the
 * registry write funnel db/parts/14-record-sync.js), for rows whose id `isMember(id)` admits. A row that
 * exists but is NOT a current member (a `CTM_SYNC_PEERS` seed, a demoted pre-join row) contributes
 * nothing. The coordinator alias origin (`coordinatorAliasOrigin(...)`, configuration-derived) is added
 * ONLY when the coordinator row is a current member.
 *
 * PURE: no I/O, no clock. A non-function `isMember` or a throwing one admits nothing (fail closed).
 *
 * @param {{rows?: Array<object>, isMember?: (id:string)=>boolean, aliasOrigin?: string, coordinatorId?: string}} [input]
 * @returns {Set<string>} `host:port` pairs, loopback/localhost entries omitted (already admitted)
 */
function poolMemberOrigins({ rows, isMember, aliasOrigin = '', coordinatorId = '' } = {}) {
  const out = new Set();
  const add = (value) => {
    const pair = _pairOf(value);
    if (pair) out.add(pair);
  };
  const memberFn = typeof isMember === 'function' ? isMember : null;
  const memberIds = new Set();
  for (const row of _array(rows)) {
    if (!row || typeof row !== 'object') continue;
    const id = _text(row.instanceId, 160);
    if (!id) continue;
    let member = false;
    if (memberFn) {
      try {
        member = memberFn(id) === true;
      } catch {
        member = false; // expected: a faulting membership read admits nothing (fail closed)
      }
    }
    if (!member) continue;
    memberIds.add(id);
    add(row.url);
    for (const url of _array(row.urls)) add(url);
    const lanTls = row.lanTls && typeof row.lanTls === 'object' ? row.lanTls : null;
    if (lanTls) for (const url of _array(lanTls.urls)) add(url);
    const peer = row.peer && typeof row.peer === 'object' ? row.peer : null;
    if (peer) for (const origin of _array(peer.relayOrigins)) add(origin);
  }
  // The coordinator alias is configuration-derived, not a row claim — include it only when the
  // coordinator row is a CURRENT member (membership is by id, the same `isMember` gate as above).
  const coordinator = _text(coordinatorId, 160);
  if (_text(aliasOrigin) && coordinator && memberIds.has(coordinator)) add(aliasOrigin);
  return out;
}

/** The current coordinator's instance id — `assignment.coordinatorIds[0]`, the one reading every other
 * consumer uses (lib/machine-registry/parts/01-probe-agent.js `_coordinatorId`). Cached, sync. */
function _readCoordinatorId() {
  try {
    const pop = require('./population-configuration');
    const view = pop.currentPopulationConfiguration();
    const assignment = view && view.configured === true ? view.assignment : null;
    return _text(assignment && _array(assignment.coordinatorIds)[0], 160);
  } catch {
    return ''; // expected: no population view ⇒ no coordinator ⇒ no alias anchor
  }
}

/** This box's own advertised relay origins, for the alias base domain (cache-only, sync, never throws). */
function _ownRelayOrigins() {
  try {
    const origins = require('./peer-identity').ownRelayOrigins();
    return Array.isArray(origins) ? origins : [];
  } catch {
    return []; // expected: a faulting accessor is one fewer candidate, never a failed dial
  }
}

/**
 * Install the live source into the guard, next to `setMachineRowsSource(...)` in the CTM server
 * composition root (server/init/01.js). ONLY the CTM server process calls this — Memda, agent CLI
 * children and other processes have no source and stay default-deny.
 *
 * Every READ is live: rows and membership are re-read on each consult (the registry's own cached list,
 * which is what lib/peer-row-fetch.js already reads per dial), so a membership change applies to the
 * next dial with no reinstall.
 *
 * @param {{listMachineRows?: () => Array<object>, isMember?: (id:string)=>boolean,
 *          coordinatorId?: () => string, ownRelayOrigins?: () => Array<string>}} [deps]
 * @returns {boolean} true — the source is installed
 */
function installPoolOriginSource(deps = {}) {
  const listRows = typeof deps.listMachineRows === 'function' ? deps.listMachineRows : () => [];
  const isMember = typeof deps.isMember === 'function' ? deps.isMember : () => false;
  const coordinatorIdOf = typeof deps.coordinatorId === 'function' ? deps.coordinatorId : _readCoordinatorId;
  const ownRelayOriginsOf = typeof deps.ownRelayOrigins === 'function' ? deps.ownRelayOrigins : _ownRelayOrigins;

  guard.setPoolOriginSource(() => {
    let rows = [];
    try {
      rows = listRows() || [];
    } catch {
      rows = []; // expected: an unreadable registry admits nothing (fail closed)
    }
    if (!Array.isArray(rows)) rows = [];
    const coordinatorId = coordinatorIdOf();
    const coordinatorRow = rows.find((row) => row && _text(row.instanceId, 160) === _text(coordinatorId, 160)) || null;
    const aliasOrigin = coordinatorId
      ? coordinatorAliasOrigin({
        relayOrigins: coordinatorRow && coordinatorRow.peer && coordinatorRow.peer.relayOrigins,
        ownRelayOrigins: ownRelayOriginsOf(),
      })
      : '';
    return poolMemberOrigins({ rows, isMember, aliasOrigin, coordinatorId });
  });
  return true;
}

module.exports = {
  poolMemberOrigins,
  installPoolOriginSource,
};
