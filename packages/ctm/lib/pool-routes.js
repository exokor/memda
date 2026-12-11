'use strict';

// The pool routes:
// HOW THIS MACHINE REACHES ONE OTHER MEMBER, and the ONE file that records a
// pool-managed forward.
//
// The route kinds, in order:
//   direct   a registry row whose URL answers this machine's identity probe — the URL is the row's
//            own URL, and the row is pinned (`health === 'reachable'` AND `lastSeenAt > 0`, which is
//            the identity pin lib/machine-registry.js `_isPinned` already keeps: a seeded row was
//            never observed and so is never a route);
//   forward  the same row, and the member is listed in pool-routes.json with the SAME url —
//            the row is a `bin/box-forward.js` SSH LocalForward this machine installed for the member,
//            recorded by `ctm-pool route add`. The entry's url is what decides, not the entry's
//            presence: a stale entry whose url no longer matches the row (the row was re-pointed at a
//            reach/relay origin) must not relabel a live direct row;
//   relay    no direct/forward row, but this machine holds at least one live hub-bridge CONTROL link
//            (lib/hub-bridge-box.js `listHubs()`). The op then travels as `relay.<op>` through that
//            hub — the route the fleet already uses today (the default box↔box route);
//   none     otherwise. `lib/pool-status.js` turns this into the `no_route` problem code.
//
// NOT BUILT, deliberately: the relay is "ask V for its routes" — read the PEER's
// `GET /api/pool/status?routesOnly=1` over an existing link, cache 60 s, and name the member V that
// reaches the target. That needs a PEER-READABLE route surface, and the status route is
// owner-only (lib/api/machine-pool.js answers `403 owner_only` to every non-owner principal,
// including a peer principal). A route here would therefore either widen that route's auth or
// invent a second one; both are out of scope here, so this module answers `relay` with the hub that this
// machine is actually connected to (`via`) and verifies nothing (`verified: false`). A caller that
// needs the hop COUNTED must wait for a peer-readable route surface.
//
// Everything is injectable (`deps`): the rows, the routes file and the hub list, so a unit test never
// reads the real data dir, the real registry or the real bridge.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getDataDir } = require('./data-dir');

// The forward routes file, beside the trust/audit files (same data-dir rule).
const ROUTES_FILE = 'pool-routes.json';
const ROUTES_VERSION = 1;
// A forward this machine installed is "no longer needed" once the row's
// own LAN https address has been the one that ANSWERS for a full day (lib/machine-access-status.js
// `lastProbePath.lanSince` is that clock). A fixed window: nothing configures it, and nothing that
// reads this ever removes anything.
const FORWARD_UNUSED_AFTER_MS = 24 * 60 * 60 * 1000;
// The fact the Machines card renders when a row ADVERTISED a pinned LAN listener that
// then did not answer. A code string, never a thrown error — this is a report about a peer, not a
// refusal this machine issues (there is no doctor command for it; the fact rides the machines row).
const LAN_LISTENER_UNREACHABLE_CODE = 'lan_listener_unreachable';
// The trust file's mode (lib/hub-bridge-access.js TRUST_FILE_MODE): owner-only, tmp + rename so a
// reader never sees a half-written file.
const ROUTES_FILE_MODE = 0o600;

function _str(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/** Compare URLs by identity, not by a trailing slash: a row url and a recorded url differ that way. */
function _normUrl(value) {
  return _str(value, 1000).replace(/\/+$/, '');
}

function _routesMap(value) {
  const source = value && typeof value === 'object' && value.routes && typeof value.routes === 'object'
    ? value.routes
    : value;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return {};
  const out = {};
  for (const [key, entry] of Object.entries(source)) {
    const id = _str(key, 160);
    if (!id || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    out[id] = { ...entry };
  }
  return out;
}

/** The data dir the routes file lives in — `deps.dataDir` (string or thunk) wins, for tests. */
function _dataDir(deps = {}) {
  const injected = typeof deps.dataDir === 'function' ? deps.dataDir() : deps.dataDir;
  return _str(injected, 2000) || getDataDir();
}

/**
 * WHERE THIS PROCESS READS AND WRITES THE ROUTES FILE, as one value — the same resolution
 * `readRoutes`/`writeRoutes` use, exposed so the side that has to WRITE a record can ask the instance
 * that will READ it instead of guessing. `bin/ctm-pool.js route add` runs in a DIFFERENT process from
 * the CTM it dials (`CTM_DATA_DIR` is not the same on both), and a record written in the wrong data
 * dir is a forward nobody ever reads (the writer's data dir and the reader's can differ). The dir
 * is machine-local state, not a
 * secret — and `GET /api/pool/status` is owner-only (lib/api/machine-pool.js refuses peer principals).
 */
function location(deps = {}) {
  return { dir: _dataDir(deps), file: ROUTES_FILE, mode: ROUTES_FILE_MODE, path: routesFilePath(deps) };
}

function routesFilePath(deps = {}) {
  return path.join(_dataDir(deps), ROUTES_FILE);
}

function emptyRoutes() {
  return { v: ROUTES_VERSION, routes: {} };
}

/**
 * Read the routes file. NEVER throws: a missing, unreadable, malformed or wrong-shaped file reads as
 * "no forward routes recorded" (the file is a cache of installs, not the truth about them — the row's
 * own health is). A `deps.routes` injection short-circuits the read.
 */
function readRoutes(deps = {}) {
  if (deps.routes !== undefined && deps.routes !== null) {
    return { v: ROUTES_VERSION, routes: _routesMap(deps.routes) };
  }
  const fsImpl = deps.fs || fs;
  let text;
  try {
    text = fsImpl.readFileSync(routesFilePath(deps), 'utf8');
  } catch {
    return emptyRoutes(); // expected: no file yet (or an unreadable data dir) — there are no forwards
  }
  try {
    const parsed = JSON.parse(text);
    return { v: ROUTES_VERSION, routes: _routesMap(parsed) };
  } catch {
    return emptyRoutes(); // expected: a corrupt file is "no forwards", never a thrown status read
  }
}

/** Write the whole routes object atomically (tmp + rename, mode 0600). */
async function writeRoutes(next, deps = {}) {
  const fsImpl = deps.fs || fs;
  const file = routesFilePath(deps);
  const payload = { v: ROUTES_VERSION, routes: _routesMap(next) };
  await fsImpl.promises.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  await fsImpl.promises.writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, { mode: ROUTES_FILE_MODE });
  await fsImpl.promises.rename(tmp, file);
  return payload;
}

/**
 * The route entry for one member, normalized — or null. `kind` is always 'forward': this file exists
 * only for pool-managed forwards (`ctm-pool route add`), never for a discovered direct row.
 */
function forwardEntryOf(memberId, value) {
  const id = _str(memberId, 160);
  if (!id) return null;
  const routes = _routesMap(value);
  const entry = routes[id];
  if (!entry) return null;
  return {
    kind: 'forward',
    url: _normUrl(entry.url),
    port: Number(entry.port) || 0,
    label: _str(entry.label, 200),
    sshTarget: _str(entry.sshTarget, 200),
    installedAt: _str(entry.installedAt, 60),
  };
}

/** Record (or replace) one member's forward entry. */
async function recordForward(memberId, entry, deps = {}) {
  const id = _str(memberId, 160);
  if (!id) throw new TypeError('recordForward: memberId is required');
  const current = readRoutes(deps);
  const next = { v: ROUTES_VERSION, routes: { ...current.routes, [id]: { kind: 'forward', ...entry } } };
  await writeRoutes(next, deps);
  return forwardEntryOf(id, next);
}

/** Drop one member's entry. Returns true when something was actually removed. */
async function removeForward(memberId, deps = {}) {
  const id = _str(memberId, 160);
  const current = readRoutes(deps);
  if (!id || !current.routes[id]) return false;
  const next = { v: ROUTES_VERSION, routes: { ...current.routes } };
  delete next.routes[id];
  await writeRoutes(next, deps);
  return true;
}

/** The registry row for one member: `deps.rowFor(id)` when injected, else a scan of `deps.rows`. */
function _rowFor(memberId, deps = {}) {
  if (typeof deps.rowFor === 'function') return deps.rowFor(memberId) || null;
  const rows = typeof deps.rows === 'function' ? deps.rows() : deps.rows;
  if (!Array.isArray(rows)) return null;
  return rows.find((row) => row && _str(row.instanceId, 160) === memberId) || null;
}

/**
 * The live hub-bridge CONTROL links. Flyweight: the default is a lazy require of
 * lib/hub-bridge-box.js (it requires only env-flags / data-dir / hub-bridge / ws-send-admission, so
 * this is not a lib cycle — see lint/dependency-rules.json `cycleScope`).
 */
function _hubs(deps = {}) {
  const source = typeof deps.hubs === 'function' ? deps.hubs() : deps.hubs;
  if (!Array.isArray(source)) return [];
  return source.filter((hub) => hub && _str(hub.hubInstanceId, 160));
}

/**
 * Pure: every source is injected, nothing here throws on a bad row.
 *
 * THE ROW IS THE ROUTE, and `health === 'reachable'` is the identity probe: lib/machine-registry.js
 * writes `reachable` only from a manifest probe that answered with this row's own instance id
 * (`registerMachine` / `_probeMachineManifest`), and `row.lastSeenAt > 0` — the pin `_isPinned` names —
 * is stamped by that same observation. So "the url answers its identity probe" is read as
 * `health === 'reachable'` and `verified` records the STRICTER fact, "that row also carries the pin".
 *
 * Why the pin is not a separate gate on `kind`: the enforced status contract pairs a reachable row with
 * `lastSeenAt: 0` (tests/pool-status-contract.test.js, "the 0-epoch row is never seen"), and the
 * agreed shape says such a row is a direct route. A never-probed seeded row is `health: 'unknown'`
 * anyway, so the pin adds no real-world route that `health` would miss.
 *
 * @returns {{kind:'direct'|'forward'|'relay'|'none', url:string|null, via:string|null, verified:boolean}}
 *   `verified: true` = a registry row this machine itself observed, with the identity pin, answers for
 *   the member. A relay is never verified — see the header: the peer-readable route surface the
 *   relay wants is not built.
 */
function resolveRoute(memberId, deps = {}) {
  const id = _str(memberId, 160);
  if (!id) return { kind: 'none', url: null, via: null, verified: false };

  const row = _rowFor(id, deps);
  // The row's OWN url, verbatim (trimmed): the `url` field is what the dialer would use, and the
  // contract reports it even on a `none` route (the url that did not answer).
  const url = _str(row && row.url, 1000) || null;
  const pinned = Number(row && row.lastSeenAt) > 0;
  if (url && _str(row && row.health, 40) === 'reachable') {
    const value = typeof deps.routes !== 'undefined' && deps.routes !== null ? deps.routes : readRoutes(deps);
    const entry = forwardEntryOf(id, value);
    const isForward = !!(entry && entry.url && _normUrl(entry.url) === _normUrl(url));
    return { kind: isForward ? 'forward' : 'direct', url, via: null, verified: pinned };
  }

  const hubs = _hubs(deps);
  if (hubs.length) return { kind: 'relay', url: null, via: _str(hubs[0].hubInstanceId, 160), verified: false };
  return { kind: 'none', url, via: null, verified: false };
}

/** `scheme://host[:port]`, lowercased — the form a dial url and an advertised url are compared in. */
function _originOf(value) {
  try {
    return new URL(_str(value, 1000)).origin.toLowerCase();
  } catch {
    return ''; // expected: an unparsable url names no origin, so it matches nothing (never a throw)
  }
}

/**
 * Is this member's recorded SSH forward NO LONGER NEEDED? TRUE only when all of:
 *   * the member still has a forward entry in the routes file, with a url (`forwardEntryOf`);
 *   * the row's LAST ANSWERING url is a `local_network` **https** address — the pinned LAN path itself
 *     (`lib/machine-access-status.js` `classifyProbePath` kind + the https scheme);
 *   * that address has been the answering one for at least FORWARD_UNUSED_AFTER_MS (`lanSince`, a
 *     module-state clock that a RESTART resets to 0 — deliberately conservative: this machine forgets,
 *     and the forward is simply reported as still in use).
 *
 * PURE and side-effect free: `now` is injected (never read from a clock here), the routes read is the
 * same `readRoutes` every other reader uses, and NOTHING is removed — no entry, no job, no file. The
 * owner removes the forward with `ctm-pool route rm`; this only decides whether the card may OFFER it.
 *
 * @param {string} memberId
 * @param {{lastProbePath?: object|null, routes?: object|null, now?: number}} [options]
 *   `routes` is the already-read routes object (the status build reads it once); omitted/null ⇒ the
 *   file is read here, exactly as `resolveRoute` does.
 * @returns {boolean}
 */
function forwardUnused(memberId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const id = _str(memberId, 160);
  if (!id) return false;
  const path = opts.lastProbePath && typeof opts.lastProbePath === 'object' ? opts.lastProbePath : null;
  if (!path || _str(path.kind, 40) !== 'local_network') return false;
  let parsed = null;
  try {
    parsed = new URL(_str(path.url, 1000));
  } catch {
    return false; // expected: no parseable dial url ⇒ no proof of a LAN path
  }
  if (parsed.protocol !== 'https:') return false;
  const lanSince = Number(path.lanSince);
  const now = Number(opts.now);
  if (!Number.isFinite(lanSince) || lanSince <= 0) return false;
  if (!Number.isFinite(now) || now - lanSince < FORWARD_UNUSED_AFTER_MS) return false;
  const routes = opts.routes === undefined || opts.routes === null ? readRoutes(opts) : opts.routes;
  const entry = forwardEntryOf(id, routes);
  return !!(entry && entry.url);
}

/**
 * The `LAN_LISTENER_UNREACHABLE_CODE` fact: "the direct network address of <name> did not answer".
 *
 * TRUE only when the row ADVERTISED a pinned LAN listener (a 64-hex fingerprint AND at least one url),
 * the row is currently `reachable`, and the url that actually answered is NOT one of the advertised LAN
 * urls. Why that proves it: the probe dials the row's url list IN ORDER and the LAN urls are FIRST
 * (`_dialUrls`), so a reachable row that answered on some OTHER address is a row whose
 * advertised, pinned LAN url did not answer.
 *
 * A row with no recorded probe path is FALSE: nothing was measured, and a card must never tell an owner
 * to open a firewall on a guess. The latency is irrelevant here — `lanSince` plays no part.
 *
 * @param {object|null} row the machine row carrying `lanTls` ({fingerprint, urls}) and `health`
 * @param {object|null} lastProbePath the same row's `{kind, url, checkedAt, lanSince}`
 * @returns {boolean}
 */
function lanListenerUnreachable(row, lastProbePath) {
  const block = row && typeof row === 'object' ? row.lanTls : null;
  if (!block || typeof block !== 'object') return false;
  if (!/^[0-9a-f]{64}$/.test(_str(block.fingerprint, 80).toLowerCase())) return false;
  const advertised = (Array.isArray(block.urls) ? block.urls : []).map((url) => _originOf(url)).filter(Boolean);
  if (!advertised.length) return false;
  if (_str(row.health, 40) !== 'reachable') return false;
  const path = lastProbePath && typeof lastProbePath === 'object' ? lastProbePath : null;
  // An away machine reached through the relay or a reach link was never on this network, so its LAN
  // url not answering says nothing about a firewall: only a same-network or forward winner counts.
  const kind = path ? _str(path.kind, 40) : '';
  if (kind !== 'local_network' && kind !== 'configured_forward') return false;
  const winner = path ? _originOf(path.url) : '';
  if (!winner) return false;
  return !advertised.includes(winner);
}

module.exports = {
  ROUTES_FILE,
  ROUTES_VERSION,
  ROUTES_FILE_MODE,
  FORWARD_UNUSED_AFTER_MS,
  LAN_LISTENER_UNREACHABLE_CODE,
  location,
  routesFilePath,
  emptyRoutes,
  readRoutes,
  writeRoutes,
  forwardEntryOf,
  recordForward,
  removeForward,
  resolveRoute,
  forwardUnused,
  lanListenerUnreachable,
};
