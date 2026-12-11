'use strict';

// The CLIENT side of
// the off-LAN peer path — the path layer that lives UNDER the one pinned dial.
//
// The problem it solves: every peer dial in the tree funnels through `lib/peer-transport.js`
// `pinnedDialOptions` → `_pinnedCreateConnection` → `tls.connect`.
// Off the home LAN the LAN TCP connect is a black hole (10 s `machine_tls_handshake_timeout` per dial),
// while the public relay answers in 0.3 s. So this module, once installed, gives that one factory a
// second path: a signed WebSocket BYTE TUNNEL through a relay-reachable member (the
// `GET /api/hub-bridge/tunnel?target=<instanceId>`), raced against the direct LAN connect — Happy
// Eyeballs under the pin (RFC 8305), never a URL swap and never a relaxation of the pin.
//
//   Via order   (b) the target's own proven relay origin (via=target), (c) the coordinator's proven
//                   relay origin / alias (via=coordinator, target=this target), (d) any other enabled
//                   member's proven relay origin. An unproven origin is SKIPPED, never dialled, and at
//                   most `MAX_VIAS` (2) are raced. Relay origins come from `lib/member-dial-candidates.js`
//                   — the ONE ordering — never a second list.
//   Happy-eyeballs  the direct attempt starts at t=0; the first via at `HEAD_START_MS` (300 ms), the
//                   second another 300 ms later (or the moment the previous attempt fails). The first
//                   attempt whose PINNED `secureConnect` passes wins; the rest are destroyed. A tunnel
//                   win remembered for this origin younger than `PATH_TTL_MS` starts the first tunnel at
//                   t=0 BESIDE direct (the direct path is still raced, never abandoned).
//   Network change  ONE `packages/shared/network/link-watch.js` per process (started by `install`);
//                   `onSuspect` clears the path table and emits `path-reset`. No backoff timer decides
//                   re-pathing — the next dial measures.
//   Observability  one line per path CHANGE: `[peer-path] origin=<origin> path=<direct|via:id>
//                   reason=<…>`. An origin only — never a url with credentials, never a header.
//   Default ON      no flag. The only seam is `lib/peer-transport.js` `setTunnelDialer(null)`, which
//                   restores today's direct-only behaviour byte-for-byte.
//
// LEAF on purpose (dependency-lint, cycle budget 0): node built-ins, the shared pure helpers, the ONE
// relay-origin ordering (`lib/member-dial-candidates.js`, itself a leaf) and `ws`. NO db, NO registry,
// NO hub-bridge, NO peer-identity: the rows, the coordinator id, the origin proofs and the signer are
// injected by `install()`, so this module can be unit-tested with no boot graph at all.

const { memberDialCandidates } = require('./member-dial-candidates');
// A relay origin is PUBLIC, so its dial carries the repo's proxy-safe ws
// options (never a pin — it is not a LAN address). Same helper lib/reach-dialer.js uses.
const { wsDirectAgentOption } = require('@memda/shared/network/egress-proxy');
// The shared wake / network-change monitor. One per process, owned by `install()`.
// `DETAIL_CAP` is the ONE cap the fingerprint deltas share with the monitor, so the
// `added=`/`removed=` lists on the reset line can never drift from the `changed=` cap.
const { createLinkWatch, DETAIL_CAP } = require('@memda/shared/network/link-watch');

// The head start the direct LAN connect gets before the first tunnel is raced.
const HEAD_START_MS = 300;
// How long a remembered tunnel win keeps starting the tunnel at t=0 alongside direct.
const PATH_TTL_MS = 60_000;
// At most two vias are raced per dial.
const MAX_VIAS = 2;
// The tunnel route literal — shared with the server side, never imported from
// it (the server module is not a dependency of this client leaf).
const TUNNEL_PATH = '/api/hub-bridge/tunnel';
// The opening-handshake deadline for one tunnel dial (the relay is remote; the pinned connect
// budget below still bounds the TLS phase).
const TUNNEL_DEADLINE_MS = 10_000;
// Low-connectivity: a tunnel open to
// a box this process measures follows its RTO (5 RTO, ceiling 30 s); the configured deadline (default
// the constant above) stays the floor.
const TUNNEL_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });
// While an origin rides a tunnel, re-test the DIRECT LAN path this often.
const PROMOTE_INTERVAL_MS = 60_000;
// The re-promotion probe's own connect budget — a bounded LAN re-test, never a dial budget.
const PROMOTE_PROBE_BUDGET_MS = 3_000;
// How long
// a DIRECT failure for an origin (a failed promote-probe, or a direct attempt that lost its race by
// failing) keeps the direct attempt OUT of that origin's race while a proven via exists — one
// promote-probe period plus its probe budget, so the next probe settles (re-records it, or on success
// re-admits direct) before the memory lapses — no window where a dial waits on the dead LAN again.
const DIRECT_FAIL_MEMORY_MS = PROMOTE_INTERVAL_MS + PROMOTE_PROBE_BUDGET_MS;
// Bounded like the path table: one entry per dialled LAN origin; the oldest is evicted past this.
const DIRECT_FAIL_MAX = 256;
// The three refusal codes this module can produce. Fixed strings; no host, url or credential in one.
const PEER_PATH_CODES = Object.freeze({
  UNAVAILABLE: 'peer_tunnel_unavailable',
  REFUSED: 'peer_tunnel_refused',
  DEADLINE: 'peer_tunnel_deadline',
});

function pathError(code, fields) {
  return Object.assign(new Error(code), { code }, fields);
}

// ------------------------------------------------------------------------------------------------
// the path table — one entry per dialled LAN ORIGIN, process-wide
// ------------------------------------------------------------------------------------------------

/** @type {Map<string, {origin: string, targetId: string, path: string, at: number, reason: string}>} */
const _paths = new Map();
// The LAST KNOWN path per origin — and, unlike `_paths`, `reset()`
// does NOT clear it. A network suspect must let the next dial MEASURE the path afresh, but
// re-measuring the SAME path is not a change: without this map a suspect cleared the table, the next
// dial re-recorded `direct`, `previous` was null, and `path-changed` fired — force-reconnecting every
// healthy link a second time for a path that never moved.
/** @type {Map<string, string>} */
const _lastKnownPath = new Map();
const _listeners = new Set();
// The installed `rowForOrigin` (lib/peer-transport.js) — the ONLY reader that turns an origin into the
// row whose instanceId `status()` reports. Never a second lookup.
let _rowForOrigin = null;
let _linkWatch = null;
// `install()`'s re-promotion probe and its slow interval. Both are process-wide, set
// once by `install()` and cleared by `stop()` / `_resetForTests()`.
let _probeDirect = null;
let _promoteTimer = null;
let _clearPromoteInterval = null;
// The ONE `path-changed` subscription `install()` adds — it flushes the changed
// origin's keep-alive pool so no later request rides a socket from the path we just left. Held here so
// `stop()` (and `_resetForTests`) can release it exactly once.
let _offPathChanged = null;
// Origins whose re-promotion probe is IN FLIGHT, marked by `_promoteSweep`. While an
// origin is in here the tunnel dialer yields no plan, so the probe's dial is DIRECT-only — a probe must
// never "succeed" through the tunnel it is testing. Bounded by the number of origins on a tunnel (a
// handful at most).
const _probingOrigins = new Set();
// Origin -> epoch ms of its last DIRECT failure. Cleared by any direct win (a promote-probe
// success included) and by `reset()` (a network change re-measures every path, direct first).
/** @type {Map<string, number>} */
const _directFailedAt = new Map();

/** Remember that the DIRECT path to `origin` just failed. */
function noteDirectFailure(origin, now = Date.now()) {
  const key = String(origin === undefined || origin === null ? '' : origin);
  if (!key) return;
  _directFailedAt.delete(key);
  _directFailedAt.set(key, Number(now) || Date.now());
  if (_directFailedAt.size > DIRECT_FAIL_MAX) _directFailedAt.delete(_directFailedAt.keys().next().value);
}

/**
 * Did the DIRECT path to `origin` fail within DIRECT_FAIL_MEMORY_MS of `now`? An expired entry is
 * forgotten here (the map never holds a verdict past its window for longer than one read).
 */
function directRecentlyFailed(origin, now = Date.now()) {
  const key = String(origin === undefined || origin === null ? '' : origin);
  if (!_directFailedAt.has(key)) return false;
  const age = (Number(now) || Date.now()) - _directFailedAt.get(key);
  if (age >= 0 && age < DIRECT_FAIL_MEMORY_MS) return true;
  _directFailedAt.delete(key);
  return false;
}

/** One line per path CHANGE. An origin is a LAN address (never a credential). */
function _logPathChange(origin, path, reason) {
  try {
    console.log(`[peer-path] origin=${origin} path=${path} reason=${reason}`);
  } catch {
    /* expected: a logging fault never breaks a dial */
  }
}

function _emit(event, payload) {
  for (const listener of [..._listeners]) {
    try {
      listener(event, payload);
    } catch {
      /* expected: one subscriber's fault never stops the others (or the dial) */
    }
  }
}

/** The row that owns an origin, from the installed reader — '' when there is none / it throws. */
function _targetIdFor(origin) {
  if (typeof _rowForOrigin !== 'function') return '';
  try {
    const row = _rowForOrigin(origin);
    return String((row && row.instanceId) || '');
  } catch {
    return ''; // expected: an unreadable row list names no target; the path entry still stands
  }
}

/**
 * Remember that `origin` won on `path` for `reason`. One log line when the path differs from the
 * LAST KNOWN path for this origin, and one `path-changed` event ONLY on a real transition: a path that
 * differs from a last known path that actually existed. The first-ever win for an origin is logged (as
 * before) but is not a transition — nothing was left behind to move away from — and a win that merely
 * re-confirms the last known path after `reset()` cleared the table is not one either.
 *
 * @param {string} origin `scheme://host[:port]`
 * @param {'direct'|string} path `'direct'` or `'via:<instanceId>'`
 * @param {string} reason a short literal (`direct`, `tunnel`, `remembered`, …)
 */
function recordWin(origin, path, reason) {
  const key = String(origin === undefined || origin === null ? '' : origin);
  if (!key) return null;
  const value = String(path === undefined || path === null ? 'direct' : path);
  const why = String(reason === undefined || reason === null ? '' : reason);
  const known = _lastKnownPath.has(key) ? _lastKnownPath.get(key) : null;
  const entry = { origin: key, targetId: _targetIdFor(key), path: value, at: Date.now(), reason: why };
  _paths.set(key, entry);
  _lastKnownPath.set(key, value);
  if (value === 'direct') _directFailedAt.delete(key); // The LAN answered — direct is raced again
  if (known === null || known !== value) _logPathChange(key, value, why);
  // The `path-changed` lane is what force-reconnects links (`lib/peer-path-links.js`); a re-confirmed
  // path (a dry suspect: reset cleared the table, the dial re-measured the same path) must not fire it.
  if (known !== null && known !== value) _emit('path-changed', entry);
  return entry;
}

/** The remembered path for `origin`, or null. */
function lastPath(origin) {
  return _paths.get(String(origin === undefined || origin === null ? '' : origin)) || null;
}

/**
 * Does the table remember a TUNNEL win for `origin` that is still young enough to start the
 * tunnel at t=0? A network change clears the table, so a table entry already implies "no
 * interface change since it was written".
 */
function remembersTunnel(origin) {
  const entry = lastPath(origin);
  if (!entry) return false;
  if (entry.path === 'direct') return false;
  return Date.now() - entry.at < PATH_TTL_MS;
}

/**
 * The short form of the suspect detail (`packages/shared/network/link-watch.js`
 * `onSuspect`'s second argument) appended to the reset line — `changed=<iface names, deduped, max 8>`
 * for a fingerprint change, `gapMs=<n>` for a wake. Anything else (no detail, a one-argument caller)
 * adds nothing.
 *
 * `changed=` names only
 * the interface, so a reset storm from an IPv6 temporary-address rotation and a real DHCP/roam change
 * read identically. Beside it, `added=` and `removed=` carry the fingerprint ENTRIES themselves
 * (`<iface>|<address>|<family>`, the shape `packages/shared/network/link-watch.js` builds) — each list capped by
 * DETAIL_CAP and each entry truncated to DETAIL_ENTRY_MAX, so the local log line stays bounded. The two
 * lists are appended AFTER `changed=`, so the legacy prefix is unchanged.
 */
const DETAIL_ENTRY_MAX = 64; // one fingerprint entry is `iface|address|family`; 64 chars bounds a full IPv6 address

/** The bounded, de-duplicated, comma-joined render of one `added`/`removed` list ('' when empty). */
function _entryList(entries) {
  const out = [];
  for (const entry of entries) {
    if (out.length >= DETAIL_CAP) break;
    const text = String(entry === undefined || entry === null ? '' : entry).slice(0, DETAIL_ENTRY_MAX);
    if (text && !out.includes(text)) out.push(text);
  }
  return out.join(',');
}

function _suspectDetailSuffix(detail) {
  const d = detail && typeof detail === 'object' ? detail : null;
  if (!d) return '';
  if (Number.isFinite(Number(d.gapMs))) return ` gapMs=${Math.max(0, Math.round(Number(d.gapMs)))}`;
  const added = Array.isArray(d.added) ? d.added : null;
  const removed = Array.isArray(d.removed) ? d.removed : null;
  if (!added && !removed) return '';
  const names = [];
  for (const entry of [...(added || []), ...(removed || [])]) {
    const name = String(entry === undefined || entry === null ? '' : entry).split('|')[0];
    if (name && !names.includes(name)) names.push(name);
    if (names.length >= DETAIL_CAP) break;
  }
  let suffix = ` changed=${names.join(',')}`;
  const addedText = _entryList(added || []);
  const removedText = _entryList(removed || []);
  if (addedText) suffix += ` added=${addedText}`;
  if (removedText) suffix += ` removed=${removedText}`;
  return suffix;
}

/**
 * Clear the table and emit `path-reset`. A network suspect is the only caller in production.
 * Logs ONE line naming why the table was cleared and what the suspect saw, so a hub log can tell
 * `wake` from `network_change` instead of showing an anonymous storm of resets.
 */
function reset(reason, detail) {
  const why = String(reason === undefined || reason === null ? 'reset' : reason);
  const cleared = _paths.size;
  _paths.clear();
  _directFailedAt.clear(); // A network change (e.g. back on the LAN) re-admits direct at once
  try {
    console.log(`[peer-path] reset reason=${why} cleared=${cleared}${_suspectDetailSuffix(detail)}`);
  } catch {
    /* expected: a logging fault never breaks a dial */
  }
  _emit('path-reset', { reason: why, cleared });
  return cleared;
}

/** Subscribe to `path-reset` / `path-changed`. Returns the unsubscribe function. */
function onChange(listener) {
  if (typeof listener !== 'function') return () => {};
  _listeners.add(listener);
  return () => {
    _listeners.delete(listener);
  };
}

/** The whole table, origin-sorted, as plain data (never the internal objects). */
function status() {
  return [..._paths.values()]
    .map((entry) => ({ origin: entry.origin, targetId: entry.targetId, path: entry.path, at: entry.at, reason: entry.reason }))
    .sort((a, b) => (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0));
}

// ------------------------------------------------------------------------------------------------
// via selection — PURE: rows and proofs are injected
// ------------------------------------------------------------------------------------------------

/**
 * Only a public `https:` ORIGIN can carry a tunnel dial — a relay origin is public by
 * construction (`lib/member-dial-candidates.js` normalizes it), so the production rule is this test.
 * Kept as a named function so the `acceptsOrigin` seam above can default to it (never a second copy).
 */
function _isHttpsOrigin(value) {
  return /^https:\/\//i.test(value);
}

/**
 * "Via order": for target T the path layer tries, in order, (a) T's own LAN url directly — ordinal 0
 * of `_plan`, so never a via — and then the vias below, each used only while the origin's proof holds
 * and at most two of them per dial:
 *
 *   (b) the TARGET's own `peer.relayOrigins`      → via = the target row
 *   (c) the COORDINATOR's relay origins / alias   → via = the coordinator, target = the target row
 *   (d) any OTHER enabled member's relay origins  → via = that member
 *
 * The relay origins come from `lib/member-dial-candidates.js` — the ONE ordering — so this function
 * never keeps a second list. `isOriginProven(origin, instanceId)` is the sync proof read (a cache, per
 * the boot wiring); an unproven origin is SKIPPED.
 *
 * RFC 8305 section 6: the dial OUTCOME never waits on
 * a proof — the direct attempt and every PROVEN via are raced exactly as before. The one exception is in
 * shape only: when this call (with the filter) is empty but the same call WITHOUT the filter is not,
 * `dialer()` races ONE gated extra attempt that MAY wait — at most `HEAD_START_MS` plus however long the
 * proof cache takes to pass — while the direct attempt runs; it is skipped entirely when the proof never
 * passes. Nothing here changes: an unproven origin is still never dialled.
 *
 * @param {object|null} targetRow the row that owns the dialled LAN origin (`rowForOrigin`)
 * @param {{rows?: Array<object>, coordinatorId?: string, isOriginProven?: (origin: string, instanceId: string) => boolean,
 *          aliasOrigin?: string, acceptsOrigin?: (origin: string) => boolean}} [deps]
 *        `acceptsOrigin` is a TEST SEAM ONLY (default: the production `https:`-origin rule below). It
 *        exists so the e2e rig can point a via at a local `http:` tunnel server without weakening
 *        the rule in production — nothing in the tree passes it but a test.
 * @returns {Array<{origin: string, viaId: string, targetId: string, path: string}>}
 */
function viasFor(targetRow, { rows = [], coordinatorId = '', isOriginProven = null, aliasOrigin = '', acceptsOrigin = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const targetId = String((targetRow && targetRow.instanceId) || '');
  const coordinator = String(coordinatorId || '');
  const proven = typeof isOriginProven === 'function' ? isOriginProven : () => true;
  const accept = typeof acceptsOrigin === 'function' ? acceptsOrigin : _isHttpsOrigin;
  const seen = new Set();
  const out = [];
  const add = (origin, viaId) => {
    if (out.length >= MAX_VIAS) return;
    const value = String(origin === undefined || origin === null ? '' : origin).trim();
    // A via origin is a public https ORIGIN by construction (lib/member-dial-candidates.js normalizes
    // it), and only such an origin can carry a tunnel dial.
    if (!value || !accept(value)) return;
    if (seen.has(value)) return;
    let ok = false;
    try {
      ok = proven(value, viaId) === true;
    } catch {
      ok = false; // expected: a proof reader that throws proves nothing — the origin is skipped
    }
    if (!ok) return;
    seen.add(value);
    out.push({ origin: value, viaId: String(viaId || ''), targetId, path: `via:${String(viaId || '')}` });
  };
  const relayOriginsOf = (row, opts) => {
    let candidates = [];
    try {
      candidates = memberDialCandidates(row, opts) || [];
    } catch {
      candidates = []; // expected: an unreadable row advertises no relay origin
    }
    return candidates;
  };

  // (b) the target's OWN relay origin — the most direct relayed route (preference 0 is "relay via
  // the target itself").
  if (targetId) {
    for (const candidate of relayOriginsOf(targetRow)) {
      if (candidate.kind === 'relay') add(candidate.url, targetId);
    }
  }
  // (c) the coordinator's relay origins / alias, carrying the target as the tunnel's target.
  if (coordinator && coordinator !== targetId) {
    const coordinatorRow = list.find((row) => String((row && row.instanceId) || '') === coordinator) || null;
    for (const candidate of relayOriginsOf(coordinatorRow, { aliasOrigin })) {
      if (candidate.kind === 'relay' || candidate.kind === 'alias') add(candidate.url, coordinator);
    }
  }
  // (d) any other ENABLED member's relay origin — the via-peer route (d, Tailscale peer relays).
  for (const row of list) {
    if (!row || typeof row !== 'object') continue;
    const id = String(row.instanceId || '');
    if (!id || id === targetId || id === coordinator) continue;
    if (row.enabled === false) continue;
    for (const candidate of relayOriginsOf(row)) {
      if (candidate.kind === 'relay') add(candidate.url, id);
    }
  }
  return out;
}

// ------------------------------------------------------------------------------------------------
// the tunnel dial — signed WS upgrade, resolves a Duplex
// ------------------------------------------------------------------------------------------------

function _defaultWs() {
  // Loaded lazily so a caller that injects its own WebSocket/stream adapter (every unit test) never
  // pays for the dependency, and so this module stays require-inert.
  return require('ws');
}

/**
 * Open ONE tunnel through `via` and resolve the raw Duplex once the upgrade completes.
 *
 * The upgrade is signed EXACTLY as the server verifies it (`signRequest({method:'GET', path, body:'',
 * keyid})` with the requested path+query — `lib/peer-identity.js` folds both sides to the path alone).
 * A refusal (401/404/429/502, or a target that never connects) arrives as an HTTP response BEFORE the
 * upgrade, so it is a pre-wire failure of this attempt: the promise rejects and the caller simply races
 * the next path. `signal` and `deadlineMs` bound the opening handshake.
 *
 * @param {{origin: string, viaId: string, targetId: string}} via
 * @param {{signRequest: Function, selfInstanceId?: Function, WebSocketImpl?: Function,
 *          createWebSocketStream?: Function, signal?: AbortSignal, deadlineMs?: number}} deps
 * @returns {Promise<object>} a Duplex (the `ws` stream wrapper)
 */
function openTunnel(via, { signRequest, selfInstanceId, WebSocketImpl, createWebSocketStream, signal, deadlineMs } = {}) {
  return new Promise((resolve, reject) => {
    const origin = String((via && via.origin) || '').replace(/\/+$/, '');
    const targetId = String((via && via.targetId) || '');
    if (!origin || !targetId || typeof signRequest !== 'function') {
      reject(pathError(PEER_PATH_CODES.UNAVAILABLE));
      return;
    }
    const wsModule = typeof WebSocketImpl === 'function' || typeof createWebSocketStream === 'function' ? null : _defaultWs();
    const Impl = typeof WebSocketImpl === 'function' ? WebSocketImpl : wsModule.WebSocket;
    const wrap = typeof createWebSocketStream === 'function' ? createWebSocketStream : wsModule.createWebSocketStream;
    // The signature covers the exact path AND query we request (signRequest folds to the path).
    // The key id is our OWN
    // instance id, and it is REQUIRED — an empty one is refused here rather than passed on (the
    // signer now throws on an empty key id) or defaulted to the member key.
    const selfId = typeof selfInstanceId === 'function' ? String(selfInstanceId() || '').trim() : '';
    if (!selfId) {
      reject(pathError(PEER_PATH_CODES.UNAVAILABLE));
      return;
    }
    const path = `${TUNNEL_PATH}?target=${encodeURIComponent(targetId)}`;
    const url = `${origin}${path}`;
    let headers;
    try {
      headers = signRequest({ method: 'GET', path, body: '', keyid: selfId });
    } catch (error) {
      reject(error); // REPORT: the caller asked to sign; an unsigned upgrade is never sent instead
      return;
    }
    const requested = Number(deadlineMs);
    const deadline = Number.isFinite(requested) && requested > 0 ? requested : TUNNEL_DEADLINE_MS;
    let settled = false;
    let timer = null;
    let detach = () => {};
    let ws = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      detach();
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        if (ws) ws.terminate();
      } catch {
        /* expected: a socket that never opened (or already closed) has nothing to terminate */
      }
      reject(error);
    };
    try {
      ws = new Impl(url, {
        headers,
        perMessageDeflate: false,
        // A relay origin is public: never pinned, and pinned direct while a proxy is active.
        ...wsDirectAgentOption(url),
      });
    } catch (error) {
      fail(error);
      return;
    }
    // The ws client's ready event; a template literal so the platform-seam lint's quoted
    // desktop-program pattern (`open` the macOS launcher) does not count an event name.
    ws.on(`open`, () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(wrap(ws));
    });
    // A refusal is written as a plain HTTP response before the upgrade — a pre-wire failure.
    ws.on('unexpected-response', (req, res) => {
      const status = Number(res && res.statusCode) || 0;
      fail(pathError(PEER_PATH_CODES.REFUSED, { status }));
    });
    ws.on('error', (error) => fail(error));
    if (signal) {
      const abort = () => fail(signal.reason instanceof Error ? signal.reason : pathError(PEER_PATH_CODES.DEADLINE));
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener('abort', abort, { once: true });
      detach = () => signal.removeEventListener('abort', abort);
    }
    /* deadline-exempt: tunnel open deadline is the caller's remaining dial budget, passed in as `deadline` */
    timer = setTimeout(() => fail(pathError(PEER_PATH_CODES.DEADLINE)), deadline);
  });
}

// ------------------------------------------------------------------------------------------------
// A proof that passes MID-DIAL joins that dial: the gated late racer
// ------------------------------------------------------------------------------------------------

// origin -> Set<wake>; the gated attempts (below) waiting for their candidate origin's proof to pass.
// Module state: `_resetForTests` drops it, and a waiter removes itself the moment it opens or is
// released. Keyed by ORIGIN alone (the shape `notifyProofPassed` publishes).
/** @type {Map<string, Set<Function>>} */
const _proofWaiters = new Map();

/** Release `wake` when `origin`'s proof passes. Returns the unregister function. */
function _addProofWaiter(origin, wake) {
  const key = String(origin === undefined || origin === null ? '' : origin);
  if (!key || typeof wake !== 'function') return () => {};
  let waiters = _proofWaiters.get(key);
  if (!waiters) {
    waiters = new Set();
    _proofWaiters.set(key, waiters);
  }
  waiters.add(wake);
  return () => {
    const current = _proofWaiters.get(key);
    if (!current) return;
    current.delete(wake);
    if (current.size === 0) _proofWaiters.delete(key);
  };
}

/**
 * An origin's proof just PASSED — wake every gated attempt waiting on it. A no-op when none is
 * waiting (the common case: nothing is gated), so the proof cache may call it on every pass for free and
 * it must never throw into that caller. `lib/peer-path-boot.js` is the ONE production caller: a passing
 * verdict, and each key seeded from the proof store at boot.
 *
 * @param {string} origin the relay/alias origin whose proof passed (an origin only — never a path/query)
 */
function notifyProofPassed(origin) {
  const key = String(origin === undefined || origin === null ? '' : origin);
  if (!key) return;
  const waiters = _proofWaiters.get(key);
  if (!waiters || waiters.size === 0) return;
  for (const wake of [...waiters]) {
    try {
      wake();
    } catch {
      /* expected: one waiter's fault never stops the others (or the proof cache that called us) */
    }
  }
}

// ------------------------------------------------------------------------------------------------
// the plan — the attempts peer-transport races, and the record/dispose the dial owns
// ------------------------------------------------------------------------------------------------

/**
 * The staggered attempts for one origin, as `Array<Promise<Duplex>>` (peer-transport attaches its
 * OWN pinned `tls.connect` to each, so the pin check is the one implementation, on every path).
 *
 * Each attempt waits its own delay before opening (`HEAD_START_MS` apart; t=0 for the first when the
 * table remembers a tunnel win), so a direct connect that wins inside the head start cancels the
 * staggered starts in `dispose()` and NO tunnel is ever opened. `noteDirectFailed()` starts the
 * next pending attempt at once — the "or failed" half of the stagger.
 */
function _plan(vias, origin, { openTunnelFn, signal, deadlineMs, timers, remember, omitDirect = false }) {
  const pending = [];
  let disposed = false;
  const attempts = vias.map((via, index) => new Promise((resolve, reject) => {
    // With the direct attempt omitted there is nothing to give a head start to — the first via opens at t=0.
    const delayMs = (remember || omitDirect ? index : index + 1) * HEAD_START_MS;
    const handle = { start: null, timer: null, fired: false };
    handle.start = () => {
      if (disposed) return;
      let opening;
      try {
        opening = openTunnelFn(via, { signal, deadlineMs });
      } catch (error) {
        reject(error); // REPORT: a tunnel factory that throws is this attempt's failure, never the dial's
        return;
      }
      Promise.resolve(opening).then(resolve, reject);
    };
    if (delayMs <= 0) {
      handle.start();
      return;
    }
    /* deadline-exempt: Happy-Eyeballs head start (RFC 8305 stagger), bounded by the dial's own budget */
    handle.timer = timers.setTimeout(() => {
      handle.fired = true;
      handle.start();
    }, delayMs);
    pending.push(handle);
  }));
  return {
    attempts,
    /** peer-transport does not start ordinal 0 (the direct attempt) when this is true. */
    omitDirect: omitDirect === true,
    /** The path of attempt `ordinal` — 'direct' for 0, `vias[i - 1].path` ('via:<id>') for i >= 1, '' otherwise. */
    pathOf(ordinal) {
      const index = Number(ordinal);
      if (index === 0) return 'direct';
      const via = Number.isInteger(index) && index >= 1 ? vias[index - 1] : null;
      return via ? via.path : '';
    },
    /** The winning attempt ordinal — 0 is the DIRECT attempt, i >= 1 is `vias[i - 1]`. */
    record(winnerIndex) {
      const index = Number(winnerIndex);
      const via = Number.isInteger(index) && index >= 1 ? vias[index - 1] : null;
      return recordWin(origin, via ? via.path : 'direct', via ? 'tunnel' : 'direct');
    },
    noteDirectFailed() {
      // A direct attempt that FAILED while its race was still live is evidence the LAN path is
      // dead. Not after `dispose()` (a loser destroyed by the winner did not fail) and not on the
      // caller's own abort (the caller gave up; the path was not proven dead).
      if (!disposed && !(signal && signal.aborted)) noteDirectFailure(origin);
      const next = pending.find((handle) => handle.fired !== true);
      if (!next) return;
      next.fired = true;
      timers.clearTimeout(next.timer);
      next.start();
    },
    dispose() {
      disposed = true;
      for (const handle of pending) {
        if (handle.fired !== true) timers.clearTimeout(handle.timer);
      }
    },
  };
}

/**
 * Per RFC 8305 section 6: the plan for a target whose FILTERED vias are empty but whose candidates (the
 * same call WITHOUT the proof filter) are not. ONE gated attempt — `candidate`, the first in
 * order — is raced BESIDE the direct attempt (never instead of it: `omitDirect` is false, so the dial's
 * own budget still bounds the outcome even if no proof ever passes).
 *
 * The gate opens the attempt the moment its origin is PROVEN: a re-check at `HEAD_START_MS` (a proof that
 * landed during the head start needs no notification), or `notifyProofPassed(candidate.origin)` from the
 * proof cache. Until then nothing is opened — an unproven origin is never dialled, and the
 * gate never opens an origin the proof filter rejects (`viasForProven` is the same filtered call).
 *
 * The attempt REJECTS — it never hangs, and leaves no timer or waiter behind — on a direct failure
 * (`noteDirectFailed`), on the caller's `signal`, and on `dispose`.
 *
 * `pathOf`/`record` name the via the gate ACTUALLY opened (its own `path`, `'via:<id>'`), so the path
 * table stays correct even when the head-start re-check opens a higher-priority proven via than the
 * candidate.
 */
function _gatedPlan(candidate, origin, { viasForProven, openTunnelFn, signal, deadlineMs, timers }) {
  let state = 'waiting'; // 'waiting' -> 'opened' | 'rejected'
  let disposed = false;
  let via = candidate;
  let timer = null;
  let unregister = null;
  let detachSignal = null;
  let resolveAttempt = null;
  let rejectAttempt = null;
  const attempt = new Promise((resolve, reject) => { resolveAttempt = resolve; rejectAttempt = reject; });
  const clearGate = () => {
    if (timer !== null) {
      timers.clearTimeout(timer);
      timer = null;
    }
    if (typeof unregister === 'function') {
      const off = unregister;
      unregister = null;
      try {
        off();
      } catch {
        /* expected: an already-released waiter has nothing to release */
      }
    }
    if (typeof detachSignal === 'function') {
      const off = detachSignal;
      detachSignal = null;
      try {
        off();
      } catch {
        /* expected: an already-detached signal listener has nothing to detach */
      }
    }
  };
  const open = (nextVia) => {
    if (state !== 'waiting') return false;
    state = 'opened';
    clearGate();
    if (nextVia) via = nextVia;
    let opening;
    try {
      opening = openTunnelFn(via, { signal, deadlineMs });
    } catch (error) {
      rejectAttempt(error); // REPORT: a tunnel factory that throws is this attempt's failure, never the dial's
      return true;
    }
    Promise.resolve(opening).then(resolveAttempt, rejectAttempt);
    return true;
  };
  const rejectGate = (error) => {
    if (state !== 'waiting') return false;
    state = 'rejected';
    clearGate();
    rejectAttempt(error);
    return true;
  };
  // The gate's one question, asked at the head start and on every proof notification: is a via PROVEN
  // now? The answer comes from the same filtered call `dialer` made at t=0 — never a second list.
  const tryProven = () => {
    let proven = [];
    try {
      proven = viasForProven() || [];
    } catch {
      proven = []; // expected: an unbuildable via list is no via list — the gate keeps waiting
    }
    if (!proven.length) return false;
    open(proven[0]);
    return true;
  };
  function wake() {
    if (state !== 'waiting') return;
    tryProven();
  }
  // The direct attempt gets its head start; this re-check is where a proof that landed in the
  // meantime joins the race with no notification at all.
  /* deadline-exempt: Happy-Eyeballs head start (RFC 8305 stagger); the gate settles by open/reject/dispose */
  timer = timers.setTimeout(() => {
    if (state !== 'waiting') return;
    if (!tryProven()) unregister = _addProofWaiter(candidate.origin, wake);
  }, HEAD_START_MS);
  if (signal) {
    const abort = () => rejectGate(signal.reason instanceof Error ? signal.reason : pathError(PEER_PATH_CODES.DEADLINE));
    if (signal.aborted) abort();
    else {
      signal.addEventListener('abort', abort, { once: true });
      detachSignal = () => signal.removeEventListener('abort', abort);
    }
  }
  return {
    attempts: [attempt],
    /** The direct attempt is ALWAYS raced — the gated attempt is an extra racer, never the dial's only hope. */
    omitDirect: false,
    /** The path of the via the gate opened (or the candidate, before it opens). */
    pathOf(ordinal) {
      return Number(ordinal) === 1 ? via.path : Number(ordinal) === 0 ? 'direct' : '';
    },
    /** Ordinal 0 is the DIRECT attempt; 1 is the ONE gated via. */
    record(winnerIndex) {
      return Number(winnerIndex) === 1 ? recordWin(origin, via.path, 'tunnel') : recordWin(origin, 'direct', 'direct');
    },
    noteDirectFailed() {
      // A direct attempt that failed while its race was still live is evidence the LAN path is dead
      // (mirrors `_plan`); not after `dispose()`, and not on the caller's own abort (the path was not
      // proven dead).
      if (!disposed && !(signal && signal.aborted)) noteDirectFailure(origin);
      // With no proven via there is nothing left to race — reject so the dial settles at once.
      rejectGate(pathError(PEER_PATH_CODES.UNAVAILABLE));
    },
    dispose() {
      disposed = true;
      rejectGate(pathError(PEER_PATH_CODES.UNAVAILABLE));
    },
  };
}

// ------------------------------------------------------------------------------------------------
// re-promotion to the LAN
// ------------------------------------------------------------------------------------------------

/**
 * The production re-promotion probe — ONE pinned DIRECT dial to `origin`. It is
 * only ever called by `_promoteSweep`, which owns the direct-only window (`_probingOrigins`) for
 * whatever probe it was handed, so the probe can never "win" through the very tunnel it is testing. It
 * rides `lib/peer-transport.js`'s own pinned fetch — the ONE builder, so the pin check is the single
 * implementation (the meta-test) — and resolves `true` when the request completes (TLS handshake +
 * pin proved: the LAN address is really answering again). A missing row/pin, a refusal, the 3 s budget
 * or any fault is `false`; nothing here throws into the sweep.
 */
function _defaultProbeDirect(origin, row, { budgetMs = PROMOTE_PROBE_BUDGET_MS } = {}) {
  const key = String(origin === undefined || origin === null ? '' : origin);
  let transport = null;
  try {
    transport = require('./peer-transport');
  } catch {
    transport = null; // expected: no peer transport in this tree — nothing to probe with, so no promotion
  }
  if (!key || !transport || typeof transport.peerFetch !== 'function') return Promise.resolve(false);
  const budget = Number.isFinite(Number(budgetMs)) && Number(budgetMs) > 0 ? Number(budgetMs) : PROMOTE_PROBE_BUDGET_MS;
  let probing = null;
  try {
    // The probe must travel the path
    // it validates. `reuse: false` keeps it OUT of the (origin, pin) keep-alive pool, whose free socket
    // may be a TUNNEL socket — a probe answered by that socket would "prove" a LAN that never answered
    // The direct-only `_probingOrigins` window already blocks the tunnel
    // PLAN; this makes the request itself open its own socket (RFC 9000 section 8.2 path validation).
    probing = transport.peerFetch(`${key.replace(/\/+$/, '')}/`, { method: 'GET', reuse: false, purpose: 'peer-path:promote-probe' }, { row, remainingMs: budget });
  } catch {
    return Promise.resolve(false); // expected: a synchronous fetch throw is simply "the LAN path did not answer"
  }
  return Promise.resolve(probing).then(
    (response) => !!(response && Number(response.status) >= 0),
    () => false, // expected: a failed probe (refused, timed out, pin mismatch) is no promotion
  );
}

/**
 * One sweep. For every origin the table currently remembers as a TUNNEL (`via:*`), run the direct
 * probe and, on a win, `recordWin(origin, 'direct', 'promoted')` — which emits `path-changed` and lets
 * `lib/peer-path-links.js` recycle the links onto the LAN. No timer decides a path here: the
 * sweep only TESTS, and a promotion is recorded only when the LAN address really answered the pin.
 *
 * The sweep — not the probe — owns the DIRECT-ONLY window: from the moment a probe starts until it
 * settles, this origin is in `_probingOrigins`, so `dialer()` yields NO tunnel plan for it. A probe can
 * therefore never "win" through the very tunnel it is testing, whatever probe was injected.
 */
function _promoteSweep() {
  if (typeof _probeDirect !== 'function') return;
  const wanted = [];
  for (const entry of _paths.values()) {
    if (entry.path !== 'direct') wanted.push(entry.origin);
  }
  for (const origin of wanted) {
    let row = null;
    try {
      row = typeof _rowForOrigin === 'function' ? _rowForOrigin(origin) : null;
    } catch {
      row = null; // expected: an unreadable row list names no target — the origin stays on its tunnel
    }
    const key = String(origin);
    _probingOrigins.add(key);
    const release = () => _probingOrigins.delete(key);
    let probing = null;
    try {
      probing = _probeDirect(origin, row, { budgetMs: PROMOTE_PROBE_BUDGET_MS });
    } catch {
      release();
      continue; // expected: a probe factory that throws never disturbs the remembered path
    }
    Promise.resolve(probing).then(
      (ok) => {
        release();
        // A success re-admits direct (recordWin clears the failure); a failure keeps it out of the race.
        if (ok === true) recordWin(origin, 'direct', 'promoted');
        else noteDirectFailure(origin);
      },
      () => {
        release(); /* expected: a probe that rejected leaves the tunnel in place — the next sweep retries */
        noteDirectFailure(origin); // A rejected probe is a direct failure too
      },
    );
  }
}

// ------------------------------------------------------------------------------------------------
// install — the ONE composition point, called once at boot
// ------------------------------------------------------------------------------------------------

/**
 * Install the path layer for this process. Idempotent by replacement: a second call
 * re-points the tunnel dialer and leaves exactly one link watch running.
 *
 * @param {{rowForOrigin?: Function, rows?: () => Array<object>, coordinatorId?: string|(() => string),
 *          isOriginProven?: (origin: string, instanceId: string) => boolean, signRequest?: Function,
 *          selfInstanceId?: () => string, linkWatch?: object, createLinkWatch?: Function, aliasOrigin?: string,
 *          WebSocketImpl?: Function, createWebSocketStream?: Function, deadlineMs?: number,
 *          setTimeout?: Function, clearTimeout?: Function, setTunnelDialer?: Function}} [config]
 *        Every dependency is injected: `signRequest`/`selfInstanceId` from lib/peer-identity.js, the
 *        rows/coordinator id from the boot registry + population config, and `isOriginProven` a SYNC
 *        cache read (the proof itself runs off the dial path).
 * @returns {{dialer: Function, reset: Function, status: Function, stop: Function}}
 */
function install(config = {}) {
  const settings = config && typeof config === 'object' ? config : {};
  const rows = typeof settings.rows === 'function' ? settings.rows : () => [];
  const coordinatorId = typeof settings.coordinatorId === 'function' ? settings.coordinatorId : () => settings.coordinatorId;
  const isOriginProven = typeof settings.isOriginProven === 'function' ? settings.isOriginProven : () => true;
  const signRequest = typeof settings.signRequest === 'function' ? settings.signRequest : null;
  const selfInstanceId = typeof settings.selfInstanceId === 'function' ? settings.selfInstanceId : () => '';
  const aliasOrigin = typeof settings.aliasOrigin === 'string' ? settings.aliasOrigin : '';
  const timers = {
    setTimeout: typeof settings.setTimeout === 'function' ? settings.setTimeout : setTimeout,
    clearTimeout: typeof settings.clearTimeout === 'function' ? settings.clearTimeout : clearTimeout,
    // The re-promotion sweep's interval — injected so a test drives it with no real clock.
    setInterval: typeof settings.setInterval === 'function' ? settings.setInterval : setInterval,
    clearInterval: typeof settings.clearInterval === 'function' ? settings.clearInterval : clearInterval,
  };
  const wsModule = typeof settings.WebSocketImpl === 'function' && typeof settings.createWebSocketStream === 'function' ? null : _defaultWs();
  const dialDeps = {
    signRequest,
    selfInstanceId,
    WebSocketImpl: typeof settings.WebSocketImpl === 'function' ? settings.WebSocketImpl : wsModule.WebSocket,
    createWebSocketStream: typeof settings.createWebSocketStream === 'function' ? settings.createWebSocketStream : wsModule.createWebSocketStream,
    deadlineMs: Number.isFinite(settings.deadlineMs) ? settings.deadlineMs : TUNNEL_DEADLINE_MS,
  };
  // The path table names an origin's TARGET through the SAME reader the dial resolves its row with
  // (`lib/peer-transport.js` `rowForOrigin(rowList, url)`) — one lookup, never a second ordering. It is
  // wrapped to the one-argument form here because `recordWin` can run OUTSIDE a dial (a remembered win
  // read back by), where no row was resolved.
  if (typeof settings.rowForOrigin === 'function') {
    const readRow = settings.rowForOrigin;
    const readRows = rows;
    _rowForOrigin = (origin) => readRow(readRows(), origin);
  }

  /**
   * The seam `lib/peer-transport.js` consults. Synchronous (a dial never waits on a proof): the
   * direct attempt and every PROVEN via are raced at once. When the proof filter is empty but candidates
   * exist, the plan is the GATED one — the direct attempt still starts synchronously, and ONE extra
   * attempt may wait for the proof while it runs (so the dial's own budget still bounds the outcome).
   * `null` when this origin has no row, or no candidate via at all (today's single pinned dial).
   */
  /**
   * The row that owns `origin`, and the row list the via order needs — the ONE lookup `dialer` and
   * the no-dial `hasProvenVia` query both make. `null` when this origin has no row at all, or while the
   * path layer is inside its DIRECT-ONLY re-promotion window (a probe dials direct-only, so no tunnel
   * plan may be built or raced for the origin it is testing).
   */
  function targetFor(origin) {
    // The re-promotion probe dials DIRECT-only — no tunnel is raced for an origin the
    // sweep is testing (a probe that won through the tunnel would promote the very path it tests).
    if (_probingOrigins.has(String(origin))) return null;
    let allRows = [];
    try {
      const list = rows();
      allRows = Array.isArray(list) ? list : [];
    } catch {
      return null; // expected: an unreadable registry offers no via — the direct dial still runs
    }
    let targetRow = null;
    try {
      targetRow = typeof settings.rowForOrigin === 'function' ? settings.rowForOrigin(allRows, origin) : null;
    } catch {
      targetRow = null; // expected: an origin no row owns has no via
    }
    if (!targetRow) return null;
    return { allRows, targetRow };
  }

  /** The via options every `viasFor` call here shares — one ordering, one proof filter, never a second list. */
  function viaOptionsFor(allRows) {
    return { rows: allRows, coordinatorId: coordinatorId(), aliasOrigin, acceptsOrigin: settings.acceptsOrigin };
  }

  function dialer(origin, ctx = {}) {
    const target = targetFor(origin);
    if (!target) return null;
    const { allRows, targetRow } = target;
    // The call this dial makes at t=0: the SAME call, with and without the proof filter. One
    // ordering, so the gated candidate can never drift from what a normal plan would race.
    const viaOptions = () => viaOptionsFor(allRows);
    // A proof reader that THROWS is a FAULT, not an unproven origin — `viasFor` swallows the throw and
    // yields no via, so a fault would look exactly like "no proof yet". The gate exists for the
    // latter only: a reader that cannot answer must leave the dial exactly as it was (today's single
    // pinned dial), so remember the fault and skip the gate.
    let proofFaulted = false;
    const readProof = (viaOrigin, viaId) => {
      try {
        return isOriginProven(viaOrigin, viaId);
      } catch (error) {
        proofFaulted = true;
        throw error; // expected: `viasFor` treats a throwing reader as "proves nothing" — the origin is skipped
      }
    };
    let vias = [];
    try {
      vias = viasFor(targetRow, { ...viaOptions(), isOriginProven: readProof });
    } catch {
      return null; // expected: an unbuildable via list is no via list — the direct dial still runs
    }
    const targetId = targetRow.instanceId || targetRow.instance_id;
    const lqWiring = require('./link-quality-wiring');
    // Each tunnel opens under ITS path's estimate ('via:<id>'); an unmeasured via gets the floor.
    const openTunnelFn = (via, opts) => openTunnel(via, { ...dialDeps, ...opts, deadlineMs: lqWiring.linkBudgetMs(targetId, dialDeps.deadlineMs, TUNNEL_BUDGET, { path: via.path }) });
    if (!vias.length) {
      // RFC 8305 section 6: no via is PROVEN yet, but a
      // proof may pass MID-DIAL. The same call WITHOUT the filter names the candidates; if one exists,
      // race ONE gated extra attempt (the direct attempt still runs). With no candidate at all — or with a
      // proof reader that faulted — this is still today's single pinned dial.
      if (proofFaulted) return null;
      let candidates = [];
      try {
        candidates = viasFor(targetRow, viaOptions());
      } catch {
        candidates = []; // expected: an unbuildable candidate list is no candidate — the direct dial still runs
      }
      if (!candidates.length) return null;
      return _gatedPlan(candidates[0], String(origin), {
        viasForProven: () => viasFor(targetRow, { ...viaOptions(), isOriginProven }),
        openTunnelFn,
        signal: ctx.signal,
        deadlineMs: dialDeps.deadlineMs,
        timers,
      });
    }
    return _plan(vias, String(origin), {
      openTunnelFn,
      signal: ctx.signal,
      deadlineMs: dialDeps.deadlineMs,
      timers,
      remember: remembersTunnel(origin),
      // The direct LAN path failed within one promote-probe period — OR the demotion gate asked for a
      // tunnel-only race (`ctx.omitDirect`, set by lib/peer-transport.js when this origin is demoted: a
      // demoted origin never dials direct) — and a proven via exists (this plan is only built when one
      // does), so the race is tunnel-only. A probe re-admits direct.
      omitDirect: ctx.omitDirect === true || directRecentlyFailed(origin),
    });
  }

  /**
   * The demotion gate's NO-DIAL question: does this origin have a tunnel plan with at least one PROVEN
   * via? Asked by `lib/peer-transport.js` BEFORE any socket is opened, so it must build no plan and
   * start no attempt — calling `dialer` would arm its stagger timers, and with the direct attempt
   * omitted open the first tunnel at t=0. It makes the SAME `viasFor` call the dialer makes at t=0
   * (one ordering, one proof filter). Wired the same way `dialer` is: the transport reads it off
   * `S._tunnelDialer`. `false` whenever this origin has no row, the layer is in its probe window, or
   * the via list cannot be built.
   */
  function hasProvenVia(origin) {
    const target = targetFor(origin);
    if (!target) return false;
    let vias = [];
    try {
      vias = viasFor(target.targetRow, { ...viaOptionsFor(target.allRows), isOriginProven });
    } catch {
      return false; // expected: an unbuildable via list is no via list — the gate refuses pre-wire
    }
    return vias.length > 0;
  }

  dialer.hasProvenVia = hasProvenVia;

  const setTunnelDialer = typeof settings.setTunnelDialer === 'function'
    ? settings.setTunnelDialer
    : require('./peer-transport').setTunnelDialer;
  setTunnelDialer(dialer);
  // Exactly ONE link watch per process. An injected one wins (a test drives its own clock); the
  // production path creates the shared, `unref`'d 5 s monitor whose only job is `onSuspect → reset`.
  const makeLinkWatch = typeof settings.createLinkWatch === 'function' ? settings.createLinkWatch : createLinkWatch;
  if (settings.linkWatch && typeof settings.linkWatch.stop === 'function') {
    _linkWatch = settings.linkWatch;
  } else if (_linkWatch === null) {
    // The watch's second argument (the fingerprint diff, or `{ gapMs }` for a wake) rides through
    // to the reset line; a one-argument `onSuspect` caller keeps working unchanged.
    _linkWatch = makeLinkWatch({ onSuspect: (reason, detail) => reset(reason, detail) });
  }
  // The re-promotion probe — an injected one wins (a test drives the sweep itself); the
  // production default is the bare pinned `tls.connect` above. Exactly ONE sweep interval per process,
  // `unref`'d so a detector that never fires can never hold the process open.
  _probeDirect = typeof settings.probeDirect === 'function' ? settings.probeDirect : _defaultProbeDirect;
  _clearPromoteInterval = timers.clearInterval;
  if (_promoteTimer === null) {
    /* deadline-exempt: re-promotion sweep — a slow 60 s LAN re-test while a tunnel is in use, never a recovery wait */
    _promoteTimer = timers.setInterval(_promoteSweep, PROMOTE_INTERVAL_MS);
    if (_promoteTimer && typeof _promoteTimer.unref === 'function') _promoteTimer.unref();
  }
  // A path change for an origin flushes THAT origin's keep-alive pool — a real
  // promotion or demotion must not let a later request ride a socket from the path we just left (the
  // pooled agent is keyed by origin|pin, never by path: lib/peer-transport.js). Subscribed ONCE per
  // process (`_offPathChanged`); `stop()` releases it. A tree with no transport has nothing pooled.
  if (_offPathChanged === null) {
    _offPathChanged = onChange((event, payload) => {
      if (event !== 'path-changed') return;
      const origin = payload && payload.origin;
      if (!origin) return;
      try {
        require('./peer-transport').dropKeepAliveAgentsForOrigin(origin);
      } catch {
        /* expected: no peer transport in this tree — nothing pooled to drop */
      }
    });
  }
  return {
    dialer,
    // The no-dial query the demotion gate reads (also attached as `dialer.hasProvenVia`, the seam the
    // transport actually consults).
    hasProvenVia,
    reset,
    status,
    stop() {
      if (_linkWatch) _linkWatch.stop();
      _linkWatch = null;
      // Release the ONE `path-changed` pool flush this `install()` added.
      if (typeof _offPathChanged === 'function') {
        try {
          _offPathChanged();
        } catch {
          /* expected: an already-released subscription has nothing to release */
        }
      }
      _offPathChanged = null;
      if (_promoteTimer !== null) {
        try {
          _clearPromoteInterval(_promoteTimer);
        } catch {
          /* expected: an already-cleared sweep interval has nothing to clear */
        }
        _promoteTimer = null;
      }
      _probeDirect = null;
      setTunnelDialer(null);
    },
  };
}

/** Tests only: drop the table, the subscribers and the tunnel dialer this module installed. */
function _resetForTests() {
  _paths.clear();
  // The last-known map is module state too, so a test starts from the same blank slate production
  // starts from at boot (production never clears it — that is the whole point of the map).
  _lastKnownPath.clear();
  _listeners.clear();
  _offPathChanged = null; // `_listeners.clear()` above already dropped the subscriber
  _rowForOrigin = null;
  if (_linkWatch) {
    try {
      _linkWatch.stop();
    } catch {
      /* expected: an already-stopped watch has nothing to stop */
    }
    _linkWatch = null;
  }
  // Drop the re-promotion sweep interval and its probe.
  if (_promoteTimer !== null) {
    try {
      (typeof _clearPromoteInterval === 'function' ? _clearPromoteInterval : clearInterval)(_promoteTimer);
    } catch {
      /* expected: an already-cleared sweep interval has nothing to clear */
    }
  }
  _promoteTimer = null;
  _clearPromoteInterval = null;
  _probeDirect = null;
  _probingOrigins.clear();
  _directFailedAt.clear();
  // Drop every gated attempt's waiter — a test starts from the blank slate a boot starts from.
  _proofWaiters.clear();
  try {
    require('./peer-transport').setTunnelDialer(null);
  } catch {
    /* expected: no transport in this tree — nothing to reset */
  }
}

module.exports = {
  HEAD_START_MS,
  PATH_TTL_MS,
  MAX_VIAS,
  TUNNEL_PATH,
  TUNNEL_DEADLINE_MS,
  PROMOTE_INTERVAL_MS,
  PROMOTE_PROBE_BUDGET_MS,
  DIRECT_FAIL_MEMORY_MS,
  PEER_PATH_CODES,
  viasFor,
  openTunnel,
  recordWin,
  lastPath,
  remembersTunnel,
  noteDirectFailure,
  directRecentlyFailed,
  // Wake every gated dial waiting on an origin whose proof just passed.
  notifyProofPassed,
  reset,
  onChange,
  status,
  install,
  _resetForTests,
  // Test seam: the production probe, driven directly so a unit test can pin the
  // no-origin / no-transport `false` without a real dial.
  _defaultProbeDirect,
};
