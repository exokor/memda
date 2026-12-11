'use strict';

// The reach-specific
// half of the machine registry, split out of lib/machine-registry.js when later additions took that
// file past the 1500-line cap. Nothing here is size-only: every function reads lib/reach-links.js' live
// map, and a machine with no link store (every plain CTM install, every pre-reach process, every unit
// test) takes the empty-map path and behaves exactly as it did before the feature existed.
//
// The factory takes the registry helpers it needs from lib/machine-registry.js (`dialUrls`,
// `getJsonBox` — the ONE timer site, which must stay in the registry's stabilization surface) instead
// of requiring that module back: the registry requires THIS one, so a require back would be a
// dependency-lint cycle. lib/reach-links.js is required lazily inside the functions — it is a leaf, but
// a broken or absent store must never fail a registry read.
//
// The ONE link-row rule (`linkedRow`/`linkDialRow`) is imported from its home
// lib/member-dial-candidates.js — a LEAF (pure helpers + lib/phone-origin-follow.js), so this edge
// closes no lib/** cycle.
//
// A reach route change IS registry
// news. The overlay below is part of `listMachines()`'s OUTPUT (a link-only row appears withHealth
// from `live()`), but a reach-link attach/detach never called `noteRegistryChanged()`, so a catalog
// snapshot taken before the route went live was served for up to the 2 s TTL and the post-create
// refresh dialled nothing (`health:'unreachable'` -> `machine_unreachable`, before `openLink`). The
// subscription is wired ONCE (`_wireRouteChange`) and calls the registry's `noteRegistryChanged` on
// EVERY live and dead event — the cache is designed to invalidate on any change to what
// `listMachines()` returns. Route transitions are rare (attach and detach only), so the extra
// registry reads they trigger are bounded.

const path = require('node:path');
const { linkedRow, linkDialRow } = require('./member-dial-candidates');

/** The registry's `_string` (trim + cap), the only coercion this module needs. */
function _str(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

/**
 * The transport a live link overlay
 * reports.
 *
 *   'reach'  — the grant link: the session plane only. Its row must NOT be probed with
 *              `/api/sync/manifest`, must not push bundles and must not carry the hub bridge.
 *   'uplink' — the pool link: the away member dialed OUT to this coordinator with the pool
 *              credential, and "behaves on the coordinator like a LAN member". Same loopback
 *              egress address (this is still the reach transport — the h2c session is what carries the
 *              bytes), but the FULL machine plane is allowed.
 *
 * An absent `kind` on a link record is the grant link (lib/reach-links.js `_normalizeRecord`), so
 * every older store keeps reporting 'reach' exactly as it did.
 */
function overlayTransport(link) {
  return link && link.kind === 'pool' ? 'uplink' : 'reach';
}

// One REPORT per instance whose name refresh failed — a broken store must not turn
// every 15 s sweep tick into a log line. Module-level on purpose: the warning is about the PEER.
const _nameRefreshWarned = new Set();

/**
 * The placeholder-id predicate, REUSED from its one home (lib/reach-links.js
 * `FALLBACK_INSTANCE_ID_RE`) rather than re-spelled here. Resolved lazily — this is a registry READ and
 * must never load (or be broken by) the api-router/grant-store surface; `lib/reach-links.js` is
 * required the same way, for the same reason, and is a leaf (node built-ins plus `ws`). A module that
 * cannot be loaded answers "nothing is a placeholder", i.e. this read behaves exactly as it did before
 * this change.
 */
function _fallbackInstanceIdPredicate() {
  try {
    const re = require('./reach-links').FALLBACK_INSTANCE_ID_RE;
    return typeof re === 'object' && re && typeof re.test === 'function' ? (id) => re.test(String(id)) : () => false;
  } catch {
    return () => false; // expected: no reach link store in this process ⇒ nothing to prune
  }
}

// The ONE route-change subscription, module-scoped exactly like
// lib/remote-machine-link.js:344-347 wires its own re-aim listener (nothing in production calls a
// configure seam; the links live as long as the process, so nothing ever unsubscribes).
let _routeUnsubscribe = null;

/**
 * Subscribe ONCE to `lib/reach-links.js`'s route-change signal and report it as registry news.
 *
 * Required lazily, and the whole wire is guarded: the store is a leaf, but a registry READ must never
 * be broken (or fail to load) because the link store is absent or half-built. A missing
 * `noteRegistryChanged` dep (a bare unit harness) simply leaves the overlay unwired, exactly as it
 * behaved before.
 */
function _wireRouteChange(noteRegistryChanged) {
  if (_routeUnsubscribe) return;
  if (typeof noteRegistryChanged !== 'function') return;
  let links = null;
  try {
    links = require('./reach-links');
  } catch {
    return; // expected: no reach-link store in this process ⇒ no route to report
  }
  if (!links || typeof links.onRouteChange !== 'function') return;
  _routeUnsubscribe = links.onRouteChange(() => {
    try {
      noteRegistryChanged();
    } catch (error) {
      // REPORT, never rethrow: this runs inside reach-links' own microtask dispatch, where a throw
      // would be caught (and logged) by the emitter anyway — say it once here with our own name.
      try { console.warn(`[reach] registry note failed: ${error && error.message}`); } catch { /* expected: the log itself may be gone */ }
    }
  });
}

/**
 * Test seam (the same shape as lib/remote-machine-link.js's `_resetForTests`): drop the ONE
 * subscription so a test process can re-wire it. Production never calls this.
 */
function _resetReachRouteSubscriptionForTests() {
  const off = _routeUnsubscribe;
  _routeUnsubscribe = null;
  if (typeof off !== 'function') return;
  try { off(); } catch { /* expected: an unsubscribe fault must not fail a test reset */ }
}

function createReachAccess(deps) {
  // Loud on purpose: a registry that forgets these would report every reach row `unreachable`.
  if (!deps || typeof deps.dialUrls !== 'function' || typeof deps.getJsonBox !== 'function') {
    throw new Error('machine-registry-reach: needs { dialUrls, getJsonBox } from lib/machine-registry.js');
  }
  const { dialUrls, getJsonBox } = deps;
  // A reach route change is registry news. Wired ONCE here (the overlay is created once, at
  // lib/machine-registry/init/01.js load).
  _wireRouteChange(deps.noteRegistryChanged);

  /**
   * The live reach link for `instanceId`, or null. This is the same map
   * lib/remote-machine-create.js `buildPeerControlHeaders` reads to pick the grant credential, so the
   * registry's view of "is this machine reached over a link?" can never disagree with the dial's.
   */
  /**
   * `since` of a link-only member's `member_link_down` is when its link was last seen. A box this
   * hub never probes (reachable only over the link it opened) has no `lastSeenAt`, so the link store's own
   * `lastAttachedAt` stands in; with neither, the row is returned unchanged and `since` reads 0.
   */
  function withLinkSeen(row, instanceId) {
    if (Number(row && (row.lastSeenAt ?? row.last_seen_at)) > 0) return row;
    let attached = 0;
    try {
      const link = require('./reach-links').getLinkStore().list().find((entry) => entry && entry.grantorInstanceId === instanceId);
      attached = Number(link && link.lastAttachedAt) || 0;
    } catch {
      attached = 0; // expected: no link store (a unit harness) means no link was ever seen
    }
    return attached > 0 ? { ...row, lastSeenAt: attached } : row;
  }

  function reachLinkFor(instanceId) {
    const id = _str(instanceId, 160);
    if (!id) return null;
    try {
      return require('./reach-links').getLinkStore().live(id);
    } catch {
      return null; // expected: no link store ⇒ no reach link
    }
  }

  /**
   * Is THIS box's POOL UPLINK to
   * `instanceId` LINKED right now — and if so, when did the link come up? The uplink is
   * lib/pool-uplink.js' process singleton, reached through lib/pool-uplink-boot.js' own read-only
   * handle (`currentPoolUplink()` — the same module `/api/machine-self` reads for its "linked since").
   *
   * Read out of the module cache, NOT required: pool-uplink-boot reaches hub-bridge-box ->
   * machine-registry, so a `require` here would close a cycle (the same reasoning lib/live-member-reach.js
   * documents for its own cache read). An absent module — a pre-boot process, a bare unit harness — is
   * simply "no link", never a fault on a registry read.
   *
   * @returns {number} the live link's link-up hub stamp, or 0 when no uplink reaches this id
   */
  function _uplinkLinkSeenAt(instanceId) {
    let status = null;
    try {
      const entry = require.cache[path.join(__dirname, 'pool-uplink-boot.js')];
      const boot = entry && entry.exports;
      const uplink = boot && typeof boot.currentPoolUplink === 'function' ? boot.currentPoolUplink() : null;
      status = uplink && typeof uplink.status === 'function' ? uplink.status() : null;
    } catch {
      return 0; // expected: an unreadable uplink is "no link", never a throw on a registry read
    }
    if (!status || status.armed !== true) return 0;
    if (_str(status.coordinatorId, 160) !== instanceId) return 0;
    const live = (Array.isArray(status.dialer) ? status.dialer : []).find((row) => row && row.state === 'connected');
    if (!live) return 0;
    return Number(live.since) || Number(status.since) || 0;
  }

  /**
   * The hub-clock time this box last had evidence machine `instanceId` was alive — a reach
   * link's own `lastAttachedAt`, or its pool uplink's link-up stamp. 0 when neither link exists.
   */
  function _linkSeenAt(instanceId) {
    const id = _str(instanceId, 160);
    if (!id) return 0;
    if (reachLinkFor(id)) {
      let attached = 0;
      try {
        const link = require('./reach-links').getLinkStore().list().find((entry) => entry && entry.grantorInstanceId === id);
        attached = Number(link && link.lastAttachedAt) || 0;
      } catch {
        attached = 0; // expected: no link store ⇒ fall through to the live link's own "now"
      }
      return attached > 0 ? attached : Date.now(); // live now: with no stamp, the observation IS now
    }
    return _uplinkLinkSeenAt(id);
  }

  /**
   * The `health` / `lastSeenAt` a machine VIEW reads for `row`. While a live link reaches the
   * machine — this box's pool uplink LINKED to it, or a reach link from it — it IS reachable, now.
   * The mark must clear the MOMENT the link is linked: the probe sweep's own dial fails on an
   * off-LAN member (the coordinator is reachable only through the member's outbound uplink), so
   * waiting for the next sweep would leave the row `unreachable` while the link is up.
   *
   * Nothing is sticky: the link answer is recomputed on EVERY read, so the moment the link drops the
   * row's own probe values (`health` / `healthDetail` / `lastSeenAt`) are served again unchanged.
   *
   * the PERSISTED values are returned alongside (`storedHealth` / `storedLastSeenAt`),
   * un-overlaid, so the probe sweep — whose verdict, `silentMs` clock and transition compare must use
   * the row the DB holds, never this view — can read them off the view it already has. The overlay
   * stays on `health` / `lastSeenAt`, i.e. exactly what the API/view returns.
   *
   * @returns {{health:string, lastSeenAt:number, storedHealth:string, storedLastSeenAt:number}}
   */
  function linkedSeen(row = {}) {
    const rawHealth = _str(row.health, 40) || 'unknown';
    const rawLastSeen = Number(row.lastSeenAt ?? row.last_seen_at) || 0;
    const seen = _linkSeenAt(row.instanceId || row.instance_id);
    const stored = { storedHealth: rawHealth, storedLastSeenAt: rawLastSeen };
    if (seen <= 0) return { health: rawHealth, lastSeenAt: rawLastSeen, ...stored };
    return { health: 'reachable', lastSeenAt: Math.max(rawLastSeen, seen), ...stored };
  }

  /**
   * The row's dial fields as this hub must read them. A LIVE link OVERLAYS the address: the reach
   * transport (the loopback egress port) is how the machine is reached while the link is up, whatever
   * the row's own urls say. No link ⇒ the row's own url/urls, transport 'direct'. The key order is the
   * registry's view literal order (url, urls, transport).
   *
   * A `pool` link overlays transport `'uplink'` — the same loopback egress address (the bytes
   * still ride the link's h2c session, never the member's own unreachable `row.url`), but the FULL
   * machine plane, so this row is probed, synced and pushed to like a LAN member.
   */
  function viewFields(instanceId, row = {}) {
    const link = reachLinkFor(instanceId);
    if (link) return { url: link.egressUrl, urls: [link.egressUrl], transport: overlayTransport(link) };
    return {
      url: _str(row.url, 1000),
      urls: (Array.isArray(row.urls) ? row.urls : []).map((u) => _str(u, 1000)).filter(Boolean),
      transport: 'direct',
    };
  }

  /**
   * The ONE probe a reach row may run. A linked machine is reached over the link
   * (its view's `url` is the loopback egress URL, the headers are the grant — lib/remote-machine-create.js
   * `buildPeerControlHeaders`), and the link carries the session plane only: `/api/sync/manifest` is not
   * reach-tagged, so it would be a 403 on the peer's own audit. `/api/reach/hello` answers identity + liveness
   * and nothing else.
   *
   * The identity pin is the same rule as the manifest probe: the row's id must match the answer.
   *
   * A row a LIVE LINK serves (`linkedRow`) is dialled over the LINK's egress, never the
   * stale `lanTls`/`peer` pins the row still carries — `dialUrls(linkDialRow(machine))`. Otherwise the
   * ONE ordering puts the pinned LAN listener FIRST and its `403 lan_listener_machines_only` answer
   * short-circuits the walk, so the hello never reaches the link (see `linkedRow`/`linkDialRow`). A
   * direct row is dialled exactly as before.
   */
  async function probeReachHello(machine = {}, options = {}) {
    const urls = dialUrls(linkedRow(machine) ? linkDialRow(machine) : machine);
    let answered = null;
    let last = null;
    for (const url of urls) {
      const fetched = await getJsonBox(url, '/api/reach/hello', options);
      if (!fetched.ok) {
        last = { ok: false, code: 'machine_unreachable', error: fetched.error };
        continue;
      }
      const instanceId = _str(fetched.body && fetched.body.instanceId, 160);
      if (!instanceId) {
        answered = { ok: false, code: 'machine_manifest_invalid', error: 'reach_hello_instance_id_missing', body: fetched.body };
        last = answered;
        continue;
      }
      if (instanceId === machine.instanceId) {
        return {
          ok: true,
          instanceId,
          // The RAW hello name, may be '' — the one value the link store may persist.
          // `displayName` keeps its row fallback (the ROW still needs a label); only the peer's own
          // advertised name is ever remembered, never the fallback.
          advertisedName: _str(fetched.body && fetched.body.displayName, 200),
          displayName: _str(fetched.body && fetched.body.displayName, 200) || machine.displayName,
          host: null,
          build: null,
          url,
        };
      }
      answered = { ok: false, code: 'machine_identity_mismatch', observedInstanceId: instanceId, error: `reach hello ${instanceId} != pinned ${machine.instanceId}` }; /* machine-id-ok: an identity-mismatch diagnostic compares the two ids; a label would hide which identity answered */
      last = answered;
    }
    return answered || last || { ok: false, code: 'machine_unreachable', error: 'machine_has_no_url' };
  }

  /**
   * Persist the name a peer just advertised on its identity-pinned reach hello, so
   * `appendLinkOnlyMachines` stops serving a name frozen at link creation (this hub's link
   * store still says `Local CTM` for the peer).
   *
   * The store owns the truth (including the "nothing changed ⇒ no write" rule); this is a thin,
   * never-throwing seam. A store fault is REPORTed once per instance and answered `false` — a sweep
   * tick must never fail because a link store could not be written.
   *
   * @returns {boolean} true iff the store recorded a different name.
   */
  function rememberDisplayName(instanceId, name) {
    const id = _str(instanceId, 160);
    if (!id) return false;
    try {
      return require('./reach-links').getLinkStore().setGrantorName(id, name) === true;
    } catch (error) {
      if (!_nameRefreshWarned.has(id)) {
        _nameRefreshWarned.add(id);
        console.warn(`[reach] link name refresh failed for ${id}: ${(error && error.message) || String(error)}`);
      }
      return false;
    }
  }

  /**
   * A linked machine with NO roster row is still a machine this hub can reach — the peer appears
   * in this hub's list even though this hub never registered it. The link IS the evidence, so the row is built from it:
   * `transport:'reach'` (or `'uplink'` for a pool link — `overlayTransport`), liveness from
   * `live()`, and no db write (the pin never sees it). Appends in place, so the roster rows keep
   * their order.
   *
   * `health`/`pickerState` are the registry's OWN vocabulary — `'reachable'` while the link is
   * live, `'unreachable'` otherwise — never a private `'ok'`. Three readers key off that word and would
   * silently skip the row otherwise: lib/machine-registry.js `_machineView` (`pickerState = health`;
   * `visible` iff 'reachable'/'unhealthy'), lib/session-context-locator.js `isDialable` (the fleet
   * fan-out) and lib/remote-machine-catalog.js `refreshAll`/`fetchCatalog` (the standup catalog).
   */
  function appendLinkOnlyMachines(machines) {
    try {
      const links = require('./reach-links').getLinkStore().list();
      const known = new Set(machines.map((machine) => machine.instanceId));
      // A link filed under a PLACEHOLDER instance id (`ctm-unknown-host-<port>`
      // — lib/reach-links.js `FALLBACK_INSTANCE_ID_RE`) names no machine this hub can reach; the row it
      // used to produce was the duplicate "Placeholder Hub" on every read. The writer already refuses to CREATE one;
      // this is the read half, so a row that predates the refusal never comes back.
      const isPlaceholder = _fallbackInstanceIdPredicate();
      for (const link of links) {
        const grantor = _str(link && link.grantorInstanceId, 160);
        if (!grantor || known.has(grantor)) continue;
        if (isPlaceholder(grantor)) continue;
        const live = reachLinkFor(grantor);
        const health = live ? 'reachable' : 'unreachable';
        machines.push({
          instanceId: grantor,
          // A link created before the grantor advertised a name carries none. The grantor's ID is the
          // label then — never the egress URL, which is a loopback port on THIS host and reads as a
          // nonsense machine name. (`url` below stays the dial address: it is what the row is dialled
          // with, not what it is called.)
          displayName: _str(link.grantorName, 200) || _str(grantor, 200),
          url: live ? live.egressUrl : '',
          urls: live ? [live.egressUrl] : [],
          transport: overlayTransport(link),
          enabled: true,
          health,
          healthDetail: '',
          lastSeenAt: Number(link.lastAttachedAt) || 0,
          pickerState: health,
          visible: !!live,
        });
      }
    } catch {
      // expected: no reach-link store ⇒ nothing to append (the roster alone is the answer)
    }
    return machines;
  }

  /**
   * Predicate for the probe sweep's two guards: a reach row answers the one reach-tagged probe
   * (`/api/reach/hello`) and nothing else — settings, skills, availability, host stats and the roster
   * pull are all untagged, so asking would be a 403 `reach_not_allowed` on the peer's own audit. A reach row's
   * dial address is the EPHEMERAL egress URL and must never be persisted (link-owned, not db-owned).
   *
   * An `'uplink'` row is deliberately NOT a reach row here. The pool uplink carries the
   * full machine plane, so it takes the ordinary manifest probe and the ordinary bundle push — that is
   * what makes an away member behave on the coordinator like a LAN member.
   */
  function isReachRow(machine = {}) {
    return _str(machine && machine.transport, 40) === 'reach';
  }

  return {
    reachLinkFor, withLinkSeen, viewFields, probeReachHello, rememberDisplayName, appendLinkOnlyMachines, isReachRow, linkedSeen,
  };
}

module.exports = createReachAccess;
// Test seam (see `_resetReachRouteSubscriptionForTests`).
module.exports._resetReachRouteSubscriptionForTests = _resetReachRouteSubscriptionForTests;
