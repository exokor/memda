'use strict';
const S = require('../state');
const crypto = require('crypto');
const DEFAULT_BATCH_LIMIT = 100;



/**
 * The sweep-completion witness (`options.onSweep`): one call per tick that RETURNED, success or
 * failure, carrying the sweep's own `machineProbe`. It exists so a caller can await the loop's real
 * progress instead of counting event-loop turns — a turn budget is a race against whichever real
 * I/O the sweep is waiting on (a test that pumps `setImmediate` exhausts its rounds long before a
 * slow probe returns, and a mocked clock cannot advance either). Production omits the seam.
 *
 * A throwing hook is the CALLER's bookkeeping fault: it is swallowed so the sweep loop survives it.
 *
 * This is also the ONE log point for the sweep's own verdict, and it sits here precisely
 * because BOTH loop variants publish through it (the machines-only loop and the peers loop) — so a
 * non-`probed` verdict (`empty_scope`, `discarded`, `error`) leaves its rate-limited
 * `[machine-sweep] verdict=…` line whichever loop ran, with no second timer and no second code path.
 * It runs whether or not a witness was injected.
 */
function _noteSweep(onSweep, machineProbe) {
  try {
    S.machineHealthGrace.noteSweepVerdict(machineProbe && machineProbe.sweep);
  } catch { /* expected: a logging fault never takes the sweep loop down */ }
  if (typeof onSweep !== 'function') return;
  try {
    onSweep(machineProbe);
  } catch {
    // expected: a completion witness must never take the sweep loop down with it
  }
}

/**
 * Resolve the population dependency. Production passes nothing and gets the FAIL-CLOSED
 * singleton (unconfigured => no admitted peers => zero ambient work). Tests inject an explicit
 * runtime — or a factory returning one — with simulated admissions. A missing, malformed or
 * throwing source reads as `null`, and every caller then sees an empty admitted set.
 */
function _resolvePopulation(source) {
  let value = source === undefined ? S.populationRuntime : source;
  if (typeof value === 'function') {
    try { value = value(); } catch { value = null; }
  }
  if (!value || typeof value.admittedPeerIds !== 'function'
    || typeof value.isAdmittedPeer !== 'function'
    || typeof value.bulkReplicaPeerIds !== 'function'
    || typeof value.isBulkReplicaPeer !== 'function') return null;
  return value;
}

/**
 * Resolve the NATIVE population data producer. Production passes nothing and
 * gets the lazy process singleton (lib/population-data.js — no timer of its own; this worker is its
 * only cadence). Tests inject an explicit producer or a factory returning one. A missing, malformed
 * or throwing source reads as `null`, and the worker then keeps the legacy diagnostic round below.
 *
 * `explicit` records whether the caller wired it: stop()/start() fence only the producer THIS worker
 * resolved from an EXPLICIT injection, so stopping a worker can never stop an unrelated
 * process-wide singleton another suite is still using.
 */
function _resolvePopulationData(source) {
  const explicit = source !== undefined && source !== null;
  let value = explicit ? source : null;
  if (explicit && typeof value === 'function') {
    try { value = value(); } catch { value = null; }
  }
  if (!explicit) {
    try { value = require('../../population-data'); } catch { value = null; }
  }
  if (!value || typeof value.tick !== 'function' || typeof value.snapshot !== 'function') {
    return { producer: null, explicit: false };
  }
  return { producer: value, explicit };
}

/**
 * Resolve the linear-HISTORY driver, the second half of "this
 * box holds the fleet's data". It rides the SAME existing cadence as the native producer — no timer of
 * its own — and its `start()`/`stop()` are called ONLY for a producer the caller INJECTED explicitly,
 * so stopping this worker can never fence an unrelated process-wide singleton.
 *
 * DELIBERATELY NO FALLBACK (unlike `_resolvePopulationData`). A diagnostic caller that omits the
 * option does ZERO extra work and gets NO extra field: only production's explicit injection
 * (server/parts/47-refresh-session.js) makes this a live owned path. A missing, malformed or throwing
 * source reads as `null`, never as a permissive default.
 */
function _resolvePopulationHistory(source) {
  const explicit = source !== undefined && source !== null;
  if (!explicit) return { producer: null, explicit: false };
  let value = source;
  if (typeof value === 'function') {
    try { value = value(); } catch { value = null; }
  }
  if (!value || typeof value.tick !== 'function' || typeof value.snapshot !== 'function') {
    return { producer: null, explicit: false };
  }
  return { producer: value, explicit: true };
}

/** The ACTUAL configured-population predicate: a legacy fake without snapshot() is never configured. */
function _populationConfigured(population) {
  if (!population || typeof population.snapshot !== 'function') return false;
  try {
    const snap = population.snapshot();
    return !!(snap && snap.configured === true);
  } catch {
    return false; // expected: an unreadable snapshot is not a configured population
  }
}

/**
 * Resolve the OPTIONAL legacy-env-loop admission exception. A caller (production:
 * server/parts/47-refresh-session.js) may inject a zero-arg CALLABLE that says "this node is a GENUINELY
 * known legacy node — the owner really answered, and the answer is `configured: false, assignment: null`".
 * Only then may the old bidirectional env loop run for an EXPLICIT `CTM_SYNC_PEERS` entry.
 *
 * Default (absent/non-callable) is `false`, which preserves today's semantics exactly: the loop dials
 * only a current bulk-replica recipient, so an unconfigured node admits nobody. A callback that throws,
 * or answers anything but `true`, admits nobody — an unknown cache is never a licence. The callable is
 * evaluated LIVE per peer (and again after the pull, before the push), so a configuration arriving
 * mid-tick supersedes the old feed immediately.
 */
function _resolveLegacySyncAllowance(source) {
  if (typeof source !== 'function') return () => false;
  return () => {
    try { return source() === true; } catch { return false; }
  };
}

/** Is this peer dialled by the legacy env loop? A current bulk recipient, or the known-legacy exception. */
function _legacyPeerAdmitted(population, peerKey, allowLegacySync) {
  if (population && population.isBulkReplicaPeer(peerKey) === true) return true;
  return allowLegacySync() === true;
}

/**
 * Resolve the reconciler from `options.reconcileHubRole`: the lifecycle singleton itself, or a
 * zero-arg FACTORY of it (the production shape, matching `options.population`). The factory is
 * called EXACTLY ONCE here, so resolving can never add a reconcile pass of its own; anything
 * malformed reads as the NOOP — never as an unrestricted controller.
 */
function _resolveHubRoleReconciler(source) {
  if (source === undefined || source === null) return S.NOOP_HUB_ROLE_RECONCILER;
  let value = source;
  if (typeof value === 'function') {
    try { value = value(); } catch { value = null; }
  }
  if (value && typeof value === 'object' && typeof value.reconcileOnce === 'function') return value;
  return S.NOOP_HUB_ROLE_RECONCILER;
}

/** One lifecycle pass, reported as `hubRole` — never folded into the probe verdict, never thrown. */
async function _reconcileHubRoleOnce(reconciler) {
  try {
    const result = await reconciler.reconcileOnce();
    return result && typeof result === 'object' ? result : { ok: true, action: 'none', reason: 'no_result' };
  } catch (error) {
    // REPORT: surfaced as status().machines.hubRole; the next tick retries. A controller fault must
    // never look like a successful sweep, and must never fail the probe verdict either.
    return { ok: false, code: 'hub_role_reconcile_failed', error: error && error.message ? error.message : String(error) };
  }
}

/**
 * Resolve the switch reconciler from `options.reconcileCoordinatorSwitch`: the reconciler itself or a
 * zero-arg FACTORY of it (the production shape, matching `options.population`). Absent means the real
 * module singleton. The factory is called EXACTLY ONCE here, so resolving can never add a pass of its
 * own; anything malformed reads as the NOOP — never as an unrestricted reconciler.
 */
function _resolveSwitchReconciler(source) {
  if (source === undefined || source === null) return require('../../coordinator-switch-reconciler');
  let value = source;
  if (typeof value === 'function') {
    try { value = value(); } catch { value = null; }
  }
  if (value && typeof value === 'object' && typeof value.tickOnce === 'function') return value;
  return S.NOOP_SWITCH_RECONCILER;
}

/** One switch pass, reported as `coordinatorSwitch` — never folded into the probe verdict, never thrown. */
async function _reconcileCoordinatorSwitchOnce(reconciler) {
  try {
    const result = await reconciler.tickOnce();
    return result && typeof result === 'object' ? result : { ran: false, reason: 'no_result' };
  } catch (error) {
    // REPORT: surfaced as status().machines.coordinatorSwitch; the next tick re-derives its step from
    // the durable row alone. A reconciler fault must never look like a successful sweep, and must
    // never fail the probe verdict either.
    return { ran: false, reason: 'error', code: 'coordinator_switch_tick_failed', error: error && error.message ? error.message : String(error) };
  }
}

function _string(value, max = 1000) {
  return String(value || '').trim().slice(0, max);
}

// Sync is on when peers are configured; the retired hybrid-sync
// enable flag is no longer read. A receiver with no peers is started:false (nothing to poll)
// yet still accepts pushes, because the apply side is gated by the bearer, not the peers list.
function syncEnabledByConfig(env = process.env) {
  return parseSyncPeers(env).length > 0;
}

function _authHeaders(env) {
  const peerId = _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME || '', 160);
  let token = _string(env.CTM_SYNC_PEER_TOKEN, 1000);
  if (!token && env.CTM_SYNC_PEER_TOKENS && peerId) {
    token = _string(_parsePeerTokenMap(env.CTM_SYNC_PEER_TOKENS).get(peerId), 1000);
  }
  if (!token) throw new Error('sync_peer_token_required');
  return {
    Authorization: `Bearer ${token}`,
    ...(peerId ? { 'X-CTM-Sync-Peer': peerId } : {}),
  };
}

// The machine probe's credential (lib/machine-registry.js): the same headers as a sync leg, or
// none when this host has no peer token configured (a same-host box answers over loopback).
//
// This is only the FALLBACK now. A pool member must dial a pool member with the shared
// pool secret and a legacy env-token box with the env bearer, and that split needs the target's
// instance id — which is why the caller injects `peerHeadersFor(instanceId)`. It is injected and not
// required here because lib/remote-machine-create.js (which owns buildPeerControlHeaders) requires
// THIS module for parseSyncPeers: requiring it back would close a lib/** cycle (dependency-lint
// ceiling 0).
function _probeHeaders(env = process.env) {
  try {
    return _authHeaders(env);
  } catch {
    // expected: no peer token configured — the probe goes out without a credential.
    return {};
  }
}

function _parsePeerTokenMap(raw = '') {
  const value = _string(raw, 10000);
  const map = new Map();
  if (!value) return map;
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [peerId, token] of Object.entries(parsed)) {
          const id = _string(peerId, 160);
          const cleanToken = _string(token, 1000);
          if (id && cleanToken) map.set(id, cleanToken);
        }
        return map;
      }
    } catch {}
  }
  for (const part of value.split(',')) {
    const [peerId, ...rest] = part.split('=');
    const id = _string(peerId, 160);
    const cleanToken = _string(rest.join('='), 1000);
    if (id && cleanToken) map.set(id, cleanToken);
  }
  return map;
}

/**
 * Is one sync peer reached over a reach link on THIS process? True iff the peer
 * names an instance id that lib/reach-links.js holds a live link for. Guarded + lazy: a process with
 * no link store answers false, and a peer object with no instance id is never a reach peer.
 */
function _isReachLinkedPeer(peer) {
  const id = _string(peer && (peer.instanceId || peer.instance_id), 160);
  if (!id) return false;
  try {
    return !!require('../../reach-links').getLinkStore().live(id);
  } catch {
    return false; // expected: no reach-link store ⇒ nothing is reached over a link
  }
}

/**
 * The reach (session-plane) grantors this process currently holds a LIVE link for: the reach-links
 * singleton's `list()` entries with `live: true`. A stored-but-disconnected link, a roster row or a
 * hub role adds nothing — the session plane is only ever an owner-approved, CURRENTLY live link.
 * O(R) over the LINK count (never a claim that total network cost is O(N) for user-created dense R);
 * a missing, malformed or throwing store reads as no links at all.
 */
function _liveReachSessionIds() {
  try {
    const links = require('../../reach-links').getLinkStore().list();
    if (!Array.isArray(links)) return [];
    const ids = new Set();
    for (const link of links) {
      if (!link || link.live !== true) continue; // a stored-but-disconnected grant is never a target
      const id = _string(link.grantorInstanceId, 160);
      if (id) ids.add(id);
    }
    return [...ids];
  } catch {
    return []; // expected: no reach-link store ⇒ nothing is reached over a link
  }
}

/**
 * The SESSION scope the registry probe and the catalog refresh are handed: the union of FOUR live,
 * fail-closed sources, deduped — (1) the population's admitted ids (the data role), (2) the live
 * reach-link grantors, (3) the machines this hub holds a LIVE, READY control link to, and (4) the
 * roster (`coordinatorRosterIds`, enabled registry rows minus self) when this machine is the
 * coordinator OR an owner-set access hub. Every source is read live and fails closed
 * independently — a missing/non-function provider, a throw, or a non-array adds nothing. Every other
 * engine keeps the population scope, so reach sharing, a hub-dialled control link, or the roster can
 * never widen a data role. Source (4) closes the restart gap: on a one-way fleet a box that cannot
 * dial the hub has no admitted interest and no open link after a restart, so without its roster a
 * coordinator — or a non-coordinator access hub — would never probe it again. Exposed to tests as
 * `resolveSessionScope`.
 */
function _sessionScope(population, liveControlLinkIds, coordinatorRosterIds) {
  const p = population || S.EMPTY_POPULATION;
  const populationIds = () => {
    try {
      const ids = p.admittedPeerIds();
      return Array.isArray(ids) ? ids : [];
    } catch {
      return []; // expected: an unreadable population admits nobody
    }
  };
  const isPopulationTarget = (id) => {
    try {
      return p.isAdmittedPeer(id) === true;
    } catch {
      return false; // expected: a throwing population admits nobody
    }
  };
  // The hub's own OUTBOUND control links
  // are a third live source for the SESSION plane. On a one-way fleet the boxes cannot dial the hub, so
  // their population interest never arrives and `admittedPeerIds` stays `[]` — yet the hub is talking
  // to them RIGHT NOW over a link it dialled, and the probe sweep is the only thing that refreshes
  // their health (and consumes a planned-restart hold). The provider is INJECTED from
  // server/parts/47-refresh-session.js: requiring lib/remote-machine-link.js here would close a cycle
  // (remote-machine-link → remote-machine-create → hosted-sync-worker; dependency-lint ceiling 0).
  // Absent provider, a throw, or a non-array ⇒ no links at all; only non-empty strings ever count.
  const safe = (fn) => {
    if (typeof fn !== 'function') return [];
    try {
      const ids = fn();
      if (!Array.isArray(ids)) return [];
      return ids.filter((id) => typeof id === 'string' && id);
    } catch {
      return []; // expected: no link provider ⇒ no links
    }
  };
  return {
    targetIds: () => {
      const ids = new Set();
      for (const id of [...populationIds(), ..._liveReachSessionIds(), ...safe(liveControlLinkIds), ...safe(coordinatorRosterIds)]) {
        if (typeof id === 'string' && id) ids.add(id);
      }
      return [...ids];
    },
    // The reach half is the EXISTING peer check, re-read at dispatch: a revocation that landed after
    // the scope was resolved (the engines call this again right before every remote request) stops
    // the dial. Missing/throwing store ⇒ false. The link half and the coordinator-roster half are
    // re-read the same way, so a link that closed — or a row disabled, or a role that stopped being a
    // coordinator — since the scope resolved stops the dial too.
    isTarget: (id) => isPopulationTarget(id) || _isReachLinkedPeer({ instanceId: id }) || safe(liveControlLinkIds).includes(id) || safe(coordinatorRosterIds).includes(id),
  };
}

/**
 * The SESSION scope's
 * fourth source. A machine the CURRENT pool assignment names as a coordinator owns the health of every
 * enabled roster row, whether or not that row can dial it. `snapshot().coordinator` combines the
 * assignment and the role allowlist (never a locally invented "I am a hub"); when it is true the roster
 * is `rosterIds()` — the caller's live registry read (enabled rows minus self). It is the one source that
 * does not depend on a link already being up, so after a hub restart a box with no hub tab (no admitted
 * interest, no open link) is probed again instead of reading "Not checked for …" forever. Read live on
 * every call; an unreadable population is not a coordinator.
 *
 * The roster source ALSO applies when this machine is an owner-set ACCESS HUB
 * (`isAccessHub()`, production: `lib/hub-role.js` `currentHubRole().enabled`). The access-hub bit is
 * durable, owner-committed state — never a locally invented "I am a hub" — so the roster×roster bound
 * becomes (coordinator + owner-chosen access hubs) × roster, still bound by responsibility. The
 * predicate is injected live and fails CLOSED: absent, not a function, a throw, or anything but `true`
 * reads as `false`.
 */
function _coordinatorRoster(population, rosterIds, isAccessHub) {
  const isCoordinator = () => {
    try { return !!population && typeof population.snapshot === 'function' && population.snapshot().coordinator === true; }
    catch { return false; } // expected: an unreadable population is not a coordinator
  };
  const isHub = () => {
    if (typeof isAccessHub !== 'function') return false;
    try { return isAccessHub() === true; }
    catch { return false; } // expected: an unreadable access-hub bit is never a hub
  };
  return () => ((isCoordinator() || isHub()) ? rosterIds() : []);
}

function parseSyncPeers(env = process.env) {
  const raw = _string(env.CTM_SYNC_PEERS || env.CTM_SYNC_PEER_URLS, 10000);
  const allowlist = new Set(_string(env.CTM_SYNC_PEER_ALLOWLIST, 10000).split(',').map((s) => s.trim()).filter(Boolean));
  if (!raw) return [];
  let entries = [];
  if (raw.startsWith('[')) {
    try { entries = JSON.parse(raw); } catch { entries = []; }
  } else {
    entries = raw.split(',').map((part) => {
      const [id, ...rest] = part.split('=');
      const url = rest.length ? rest.join('=') : id;
      return { instanceId: rest.length ? id : '', url };
    });
  }
  return entries
    .map((entry, index) => ({
      instanceId: _string(entry.instanceId || entry.instance_id || entry.id || entry.name || '', 160),
      url: _string(entry.url || entry.baseUrl || entry.base_url, 1000).replace(/\/+$/, ''),
      // The peer's Memda, when it is not CTM port + 1 (a tunnel or a non-default
      // MEMDA_PORT). Only the JSON form can carry it; '' means "derive it".
      memdaUrl: _string(entry.memdaUrl || entry.memda_url, 1000).replace(/\/+$/, ''),
      index,
    }))
    .filter((entry) => entry.url)
    .filter((entry) => !allowlist.size || allowlist.has(entry.instanceId) || allowlist.has(entry.url));
}

async function _jsonFetch(fetchImpl, url, options = {}) {
  // Dial the loopback form of a `<name>.localhost` peer row; every other URL is
  // returned exactly as given, so a LAN/tailnet peer keeps its own address.
  const dialUrl = S.loopbackDialUrl(url);
  // The legacy sync-peer legs carry `X-CTM-Sync-Peer` and dial the injected
  // fetch directly (not lib/peer-transport.js's seam) — sign each over its own method/path/bytes.
  const signedHeaders = require('../../peer-sign')
    .signOutboundPeerHeaders({ url: dialUrl, method: options.method || 'GET', headers: options.headers, body: options.body }).headers;
  const res = await fetchImpl(dialUrl, { ...options, headers: signedHeaders });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) {
    const err = new Error(body.error || `http_${res.status}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function _peerIdentity(peer = {}) {
  return _string(peer.instanceId || peer.instance_id || peer.resolvedInstanceId || peer.resolved_instance_id || '', 160);
}

function _peerPinKey(baseUrl) {
  return `sync.peer_pin.${crypto.createHash('sha256').update(String(baseUrl || '')).digest('hex').slice(0, 16)}`;
}

async function _persistPeerPin(db, key, value) {
  if (!db || typeof db.setSetting !== 'function') return false;
  try {
    await S.dispatchOwnerMutation(db, 'setSetting', [key, value], 'hosted sync peer pin');
    return true;
  } catch {
    return false;
  }
}

async function _resolvePeerInstanceId(peer, baseUrl, fetchImpl, headers, db) {
  const expected = _string(peer.instanceId || peer.instance_id || '', 160);
  const cached = _string(peer.resolvedInstanceId || peer.resolved_instance_id || '', 160);
  if (expected && cached && cached !== expected) throw new Error(`peer_identity_mismatch:${cached}!=${expected}`);
  if (cached || (expected && peer.manifestResolved)) return cached || expected;
  const pinKey = _peerPinKey(baseUrl);
  const pinned = !expected && db && typeof db.getSetting === 'function' ? _string(db.getSetting(pinKey, ''), 160) : '';
  const manifestBody = await _jsonFetch(fetchImpl, `${baseUrl}/api/sync/manifest`, { headers });
  const manifest = manifestBody.manifest || manifestBody.instance || manifestBody;
  const resolved = _string(manifest.instanceId || manifest.instance_id || manifest.id || manifestBody.instanceId || manifestBody.instance_id || '', 160);
  if (!resolved) {
    if (expected) {
      peer.manifestResolved = true;
      return expected;
    }
    throw new Error('peer_manifest_missing_instance_id');
  }
  if (expected && resolved !== expected) throw new Error(`peer_identity_mismatch:${resolved}!=${expected}`);
  if (pinned && pinned !== resolved) throw new Error(`peer_identity_mismatch:${resolved}!=${pinned}`);
  if (!expected && !pinned && resolved) {
    await _persistPeerPin(db, pinKey, resolved);
  }
  peer.resolvedInstanceId = resolved;
  peer.manifestResolved = true;
  return resolved;
}

function _entrySourceInstanceId(entry = {}) {
  return _string(entry.sourceInstanceId || entry.source_instance_id || '', 160);
}

// The per-request byte budget, overridable for tests.
function _maxBatchBytes(env = {}, options = {}) {
  return Math.max(1024, Number(env.CTM_SYNC_MAX_BATCH_BYTES || options.maxBatchBytes || S.MAX_BATCH_BYTES) || S.MAX_BATCH_BYTES);
}

function _localInstanceId(db, env) {
  const fromDb = typeof db?.getCurrentHostedInstanceId === 'function' ? _string(db.getCurrentHostedInstanceId(), 160) : '';
  return fromDb || _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || '', 160);
}

async function pollSyncPeerOnce(options = {}) {
  const peer = options.peer || {};
  const db = options.db;
  const env = options.env || process.env;
  const fetchImpl = options.fetch || S.meshFetch;
  if (!db) throw new Error('db required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch required');
  const baseUrl = _string(peer.url || '').replace(/\/+$/, '');
  if (!baseUrl) throw new Error('peer url required');
  const headers = { ..._authHeaders(env), Accept: 'application/json' };
  const fallbackSourceId = await _resolvePeerInstanceId(peer, baseUrl, fetchImpl, headers, db);
  const localInstanceId = _localInstanceId(db, env);
  if (fallbackSourceId && localInstanceId && fallbackSourceId === localInstanceId) throw new Error('sync_self_peer_rejected');
  // `let` — a 413 or an over-budget page halves it for the rest of this call.
  let batchLimit = Math.max(1, Math.min(1000, Number(env.CTM_SYNC_BATCH_LIMIT || options.limit || options.batchLimit || DEFAULT_BATCH_LIMIT) || DEFAULT_BATCH_LIMIT));
  const maxBatches = Math.max(1, Math.min(100, Number(env.CTM_SYNC_MAX_BATCHES || options.maxBatches || 20) || 20));
  const gapBackoffMs = Math.max(S.DEFAULT_GAP_BACKOFF_MS, Number(env.CTM_SYNC_GAP_BACKOFF_MS || options.gapBackoffMs || S.DEFAULT_GAP_BACKOFF_MS) || S.DEFAULT_GAP_BACKOFF_MS);
  const openGap = fallbackSourceId && typeof db.getOpenSyncGapConflict === 'function'
    ? db.getOpenSyncGapConflict(fallbackSourceId)
    : null;
  if (openGap) {
    const resyncAfter = Math.max(1, Number(env.CTM_SYNC_RESYNC_GAP_OCCURRENCES || options.resyncGapOccurrences || 2) || 2);
    if ((Number(openGap.occurrences || 0) || 0) >= resyncAfter && typeof db.applySyncSnapshot === 'function') {
      const resync = await _jsonFetch(fetchImpl, `${baseUrl}/api/sync/resync`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceInstanceId: fallbackSourceId }),
      });
      const snapshot = await S.dispatchOwnerMutation(db, 'applySyncSnapshot', [{
        sourceInstanceId: fallbackSourceId,
        entries: Array.isArray(resync.entries) ? resync.entries : [],
        resetHwmTo: resync.resetHwmTo ?? resync.reset_hwm_to ?? resync.snapshotSeq ?? resync.snapshot_seq,
      }], 'hosted sync snapshot');
      return {
        ok: true,
        peer: fallbackSourceId,
        fetched: 0,
        applied: Number(snapshot?.applied || 0) || 0,
        acked: 0,
        resynced: true,
        resetHwmTo: snapshot?.resetHwmTo || snapshot?.reset_hwm_to || 0,
        reset_hwm_to: snapshot?.reset_hwm_to || snapshot?.resetHwmTo || 0,
      };
    }
    const lastSeenMs = Date.parse(openGap.lastSeenAt || openGap.last_seen_at || openGap.createdAt || openGap.created_at || '');
    const backoffUntilMs = Number.isFinite(lastSeenMs) ? lastSeenMs + gapBackoffMs : Date.now() + gapBackoffMs;
    if (backoffUntilMs > Date.now()) {
      return {
        ok: false,
        peer: fallbackSourceId || baseUrl,
        fetched: 0,
        applied: 0,
        acked: 0,
        backoff: true,
        backoffUntil: new Date(backoffUntilMs).toISOString(),
        backoff_until: new Date(backoffUntilMs).toISOString(),
        conflict: openGap,
      };
    }
  }
  let afterSeq = db.getSyncHighWaterMark?.(fallbackSourceId) || 0;
  let fetched = 0;
  let applied = 0;
  let acked = 0;
  let batches = 0;
  let refetches = 0;
  const maxBatchBytes = _maxBatchBytes(env, options);
  while (batches < maxBatches) {
    let outbox;
    try {
      outbox = await _jsonFetch(fetchImpl, `${baseUrl}/api/sync/outbox?after_seq=${afterSeq}&include_delivered=1&limit=${batchLimit}`, { headers });
    } catch (err) {
      // A 413 means this request's body was refused for size — halve and try again.
      if (err.status === 413 && batchLimit > 1 && refetches < 10) {
        refetches += 1;
        batchLimit = Math.max(1, Math.floor(batchLimit / 2));
        continue;
      }
      throw err;
    }
    const entries = Array.isArray(outbox.entries) ? outbox.entries : [];
    if (!entries.length) break;
    // A count-bounded page can still be larger than the byte budget (a page of big prompt
    // bodies). Re-fetch smaller rather than hand an oversized batch to the receiver.
    if (S.jsonByteLength(entries) > maxBatchBytes && batchLimit > 1 && refetches < 10) {
      refetches += 1;
      batchLimit = Math.max(1, Math.floor(batchLimit / 2));
      continue;
    }
    batches += 1;
    for (const entry of entries) {
      const entrySource = _entrySourceInstanceId(entry);
      if (entrySource && entrySource !== fallbackSourceId) {
        throw new Error(`peer_source_instance_mismatch:${entrySource}!=${fallbackSourceId}`);
      }
    }
    const apply = await S.dispatchOwnerMutation(db, 'applySyncEntries', [{
      sourceInstanceId: fallbackSourceId,
      entries,
      enforceContinuity: true,
    }], 'hosted sync entries');
    fetched += entries.length;
    if (!apply || apply.ok === false) {
      const backoffUntil = new Date(Date.now() + gapBackoffMs).toISOString();
      return {
        ok: false,
        peer: fallbackSourceId,
        fetched,
        applied,
        acked,
        backoff: apply?.conflict?.reason === 'sync_gap',
        backoffUntil,
        backoff_until: backoffUntil,
        conflict: apply?.conflict || null,
      };
    }
    applied += Number(apply.applied || 0) || 0;
    const maxSeq = entries.reduce((max, entry) => Math.max(max, Number(entry.seq || entry.sync_seq || 0) || 0), 0);
    if (maxSeq) {
      const ack = await _jsonFetch(fetchImpl, `${baseUrl}/api/sync/outbox/ack`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ throughSeq: maxSeq }),
      });
      acked += Number(ack.delivered || 0) || 0;
      afterSeq = maxSeq;
    }
    if (entries.length < batchLimit) break;
  }
  return { ok: true, peer: fallbackSourceId || baseUrl, fetched, applied, acked, batches };
}

// The receiver answers a seq hole with `{ok:false, conflict:{reason:
// 'sync_gap'}}`. Re-sending incrementally would hit the same hole forever, so the sender sends
// the same live-row snapshot the pull side's `/api/sync/resync` produces (`createSyncLocalSnapshot`
// — the sender-side entry point, no HWM/conflict side effects on our own inbound cursor) and only
// then resumes incremental pushes from the snapshot's cutover seq.
async function _pushSnapshotOnce({ db, fetchImpl, baseUrl, headers, localInstanceId, peerId }) {
  const snapshot = await S.dispatchOwnerMutation(db, 'createSyncLocalSnapshot', [], 'hosted sync local snapshot');
  if (!snapshot || snapshot.ok === false) throw new Error('sync_local_snapshot_unavailable');
  const entries = Array.isArray(snapshot.entries) ? snapshot.entries : [];
  const resetHwmTo = Math.max(0, Number(snapshot.resetHwmTo ?? snapshot.reset_hwm_to ?? snapshot.snapshotSeq ?? 0) || 0);
  await _jsonFetch(fetchImpl, `${baseUrl}/api/sync/apply`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      sourceInstanceId: localInstanceId,
      snapshot: true,
      resetHwmTo,
      entries,
    }),
  });
  // The receiver has reset its inbound cursor to the cutover seq, so nothing at or below it may
  // ever be re-sent: move THIS peer's delivered cursor with it (the next call reads
  // last_delivered_seq, so a memory-only advance would re-push the whole snapshot window).
  if (resetHwmTo > 0) {
    // The snapshot served everything through the cutover: record that first, or the delivered
    // mark below is clamped to whatever page this peer was last served (the ceiling).
    await S.dispatchOwnerMutation(db, 'recordSyncOutboxServed', [peerId, resetHwmTo], 'hosted sync push snapshot served');
    await S.dispatchOwnerMutation(db, 'markSyncOutboxDeliveredThrough', [resetHwmTo, { peerInstanceId: peerId }], 'hosted sync push snapshot delivered');
  }
  return { ok: true, entries: entries.length, resetHwmTo, snapshot: true };
}

// The push half of peer sync. A host whose peer cannot dial it (the laptop behind NAT
// pushing to that peer box over an SSH forward) still delivers: read this peer's own outbox cursor,
// POST the rows to `${peer.url}/api/sync/apply`, and only advance the cursor on an accepted
// batch. `deps` = { db, env, fetch, limit, maxBatches, maxBatchBytes, afterApply }.
async function pushSyncPeerOnce(options = {}) {
  const peer = options.peer || {};
  const db = options.db;
  const env = options.env || process.env;
  const fetchImpl = options.fetch || S.meshFetch;
  if (!db) throw new Error('db required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch required');
  const baseUrl = _string(peer.url || '').replace(/\/+$/, '');
  if (!baseUrl) throw new Error('peer url required');
  const headers = { ..._authHeaders(env), Accept: 'application/json', 'Content-Type': 'application/json' };
  const localInstanceId = _localInstanceId(db, env);
  if (!localInstanceId) throw new Error('sync_local_instance_required');
  // The receiver authorises the batch by `sourceInstanceId` (apiSyncApply 403s a mismatch with
  // the bound peer), so the peer identity must be resolved before we send anything.
  const peerId = _peerIdentity(peer)
    || await _resolvePeerInstanceId(peer, baseUrl, fetchImpl, headers, db);
  if (peerId && peerId === localInstanceId) throw new Error('sync_self_peer_rejected');
  const maxBatchBytes = _maxBatchBytes(env, options);
  const maxBatches = Math.max(1, Math.min(100, Number(env.CTM_SYNC_MAX_BATCHES || options.maxBatches || 20) || 20));
  let batchLimit = Math.max(1, Math.min(1000, Number(env.CTM_SYNC_BATCH_LIMIT || options.limit || options.batchLimit || DEFAULT_BATCH_LIMIT) || DEFAULT_BATCH_LIMIT));
  let afterSeq = Math.max(0, Number(typeof db.getSyncOutboxDeliveredSeq === 'function' ? db.getSyncOutboxDeliveredSeq(peerId) : 0) || 0);
  let pushed = 0;
  let batches = 0;
  let resynced = false;
  let lastSeq = afterSeq;
  while (batches < maxBatches) {
    // Visibility for a push is this peer's own cursor, never the global `delivered_at` column:
    // a row acked by another consumer must still reach this peer.
    // `peerInstanceId` also records what was SERVED to this peer, which is the ceiling its ack is
    // clamped to below — the HTTP route does the same for a peer-identified GET /api/sync/outbox.
    const rows = db.listSyncOutbox?.({ afterSeq, limit: batchLimit, includeDelivered: true, peerInstanceId: peerId }) || [];
    if (!rows.length) break;
    batches += 1;
    // What this peer is about to be SERVED, recorded before the POST — the ceiling the
    // delivered mark below is clamped to (same as the HTTP route does for a peer-identified GET).
    const servedThrough = rows.reduce((max, row) => Math.max(max, Number(row.seq || row.sync_seq || 0) || 0), 0);
    await S.dispatchOwnerMutation(db, 'recordSyncOutboxServed', [peerId, servedThrough], 'hosted sync push served');
    let batch = S.batchEntriesByBytes(rows, maxBatchBytes);
    let response = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await _jsonFetch(fetchImpl, `${baseUrl}/api/sync/apply`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ sourceInstanceId: localInstanceId, entries: batch }),
        });
        break;
      } catch (err) {
        const reason = _string(err.body?.conflict?.reason || '', 120);
        if (reason === 'sync_gap' && !resynced) {
          // One snapshot re-send per call, then resume incrementally below.
          const snapshot = await _pushSnapshotOnce({ db, fetchImpl, baseUrl, headers, localInstanceId, peerId });
          resynced = true;
          afterSeq = snapshot.resetHwmTo;
          lastSeq = snapshot.resetHwmTo;
          break;
        }
        // Halve the batch once on a 413, then let a second 413 fail the push (the caller
        // leaves the HWM and backs off).
        if (err.status === 413 && attempt === 0 && batch.length > 1) {
          batchLimit = Math.max(1, Math.floor(batch.length / 2));
          batch = batch.slice(0, batchLimit);
          continue;
        }
        // Surface the receiver's conflict reason instead of a bare `http_409` — it lands in
        // transport.push[].lastError, which is the only place an operator sees it.
        if (reason) {
          const rejected = new Error(reason);
          rejected.status = err.status;
          rejected.body = err.body;
          throw rejected;
        }
        throw err;
      }
    }
    if (!response) {
      // A snapshot was sent instead of this batch; re-read the outbox from the new cursor.
      continue;
    }
    const acked = rows.slice(0, batch.length).reduce((max, row) => Math.max(max, Number(row.seq || row.sync_seq || 0) || 0), 0);
    // The fault window: after the receiver accepted the batch, before we record it.
    if (typeof options.afterApply === 'function') await options.afterApply({ entries: batch, seq: acked });
    await S.dispatchOwnerMutation(db, 'markSyncOutboxDeliveredThrough', [acked, { peerInstanceId: peerId }], 'hosted sync push delivered');
    pushed += batch.length;
    lastSeq = acked;
    afterSeq = acked;
    if (rows.length < batchLimit) break;
  }
  return {
    ok: true,
    peer: peerId || baseUrl,
    pushed,
    batches,
    resynced,
    lastDeliveredSeq: await Promise.resolve(
      typeof db.getSyncOutboxDeliveredSeq === 'function' ? db.getSyncOutboxDeliveredSeq(peerId) : lastSeq,
    ) || lastSeq,
  };
}

function _failureDelayMs(env, options, intervalMs, attempt) {
  const base = Math.max(1000, Number(env.CTM_SYNC_FAILURE_BACKOFF_MS || options.failureBackoffMs || intervalMs) || intervalMs);
  const max = Math.max(base, Number(env.CTM_SYNC_FAILURE_BACKOFF_MAX_MS || options.failureBackoffMaxMs || 60 * 1000) || 60 * 1000);
  const exp = Math.min(max, base * Math.max(1, 2 ** Math.max(0, attempt - 1)));
  const jitter = Math.floor(exp * 0.2 * Math.random());
  return Math.min(max, exp + jitter);
}

/**
 * The injected `selfInstanceId` is a string OR a `() => string` getter — the same contract
 * lib/machine-registry.js#_selfInstanceId resolves, because identity is only ready after boot while a
 * sweep repeats for the life of the process. Resolve it ONCE per sweep, for the ONE comparison that
 * reads it directly; every other call site keeps the RAW value (its callee resolves the getter itself).
 */
function _resolveSelfInstanceId(selfInstanceId) {
  try {
    return typeof selfInstanceId === 'function' ? String(selfInstanceId() || '') : String(selfInstanceId || '');
  } catch {
    return ''; // expected: identity is not ready yet (pre-boot / pre-DB) — never a sweep failure
  }
}

// The deps object the registry probe receives: the sweep's own context reduced to the scope
// selectors, the per-target credential and the empty-scope alarm sink the registry understands.
// Extracted from `_sweepMachines` (function-size budget); the call shape and field order are the
// engine's contract, so this builds exactly the object the inline literal did.
function _probeDeps({ db, env, peerHeadersFor, selfInstanceId, recordDiagnostic, legacyScope, sessionTargetIds, isSessionTarget }) {
  return {
    db,
    // The per-target credential the server injects (pool secret vs env bearer). The fixed
    // env-token object stays as the fallback for a caller that has not been wired yet.
    ...(typeof peerHeadersFor === 'function' ? { peerHeadersFor } : { peerHeaders: _probeHeaders(env) }),
    // This machine's own id, so the roster pull never writes its own row. Injected by
    // server.js (which owns the identity accessor) — requiring it here would close a lib/** cycle.
    ...(selfInstanceId ? { selfInstanceId } : {}),
    // The probe sweep is AMBIENT, so it is scoped to the admitted set — the
    // rows it may probe are exactly the peers that renewed their interest to this coordinator.
    //
    // The SESSION scope (population ∪ live reach links), so a reach-linked machine is probed
    // over the link's own `/api/reach/hello` while the population keeps its data-role value. The
    // engine's parameter name is unchanged: presence IS the scope, `[]` is never "all".
    //
    // A KNOWN-legacy node OMITS both keys entirely (the pre-population contract, all enabled
    // rows). Spread — never an own `undefined` — so the engine reads the selector as ABSENT, not as a
    // present empty scope.
    ...(legacyScope ? {} : { ambientTargetIds: sessionTargetIds, isAdmittedTarget: isSessionTarget }),
    // Injected empty-scope alarm sink.
    ...(typeof recordDiagnostic === 'function' ? { recordDiagnostic } : {}),
  };
}

/**
 * The verdict a sweep that
 * THREW still leaves. The walk threw before it could build one, so the catch supplies it — `error` with
 * the failing message (bounded to 200 chars), the elapsed time from the sweep's own start stamp, and
 * zero counts (a sweep that died before its scope read observed nothing to count). Extracted from
 * `_sweepMachines` (function-size budget): the call shape and field order are what the served status
 * and the `[machine-sweep]` log line read.
 */
function _errorSweepVerdict(startedAt, failure) {
  const message = failure && failure.message ? failure.message : String(failure);
  const at = Number(startedAt) || 0;
  return {
    verdict: 'error',
    at,
    elapsedMs: Math.max(0, Date.now() - at),
    enabled: 0,
    scoped: 0,
    probed: 0,
    discardedProbes: 0,
    error: String(message).slice(0, 200),
  };
}

/**
 * The DEMAND
 * probe context a fleet session list runs before it fans out — the pair
 * `lib/fleet-demand-probe.js` holds and `lib/fleet-session-lists.js#resolveFleetDeps` reads.
 *
 * WHY IT LIVES HERE. A demand probe is the ambient sweep's OWN `probeMachinesOnce` call with a
 * different scope, so it must be built from exactly the same deps object (`_probeDeps`) and write
 * health / `last_attempt_at` / the LAN pin through the same contract. The scope pair is the ambient
 * sweep's own `_sessionScope` union (population ∪ live reach links ∪ live control links ∪ coordinator
 * roster), so a row the sweep already refreshes is never demand-probed. The caller
 * (server/parts/47-refresh-session.js — the one place that holds the db, the per-target credential and
 * the population runtime) registers the result once at boot; this module never requires the fleet
 * modules, so the lib/** cycle count is unchanged (dependency-lint ceiling 0).
 *
 * `config` mirrors the fields `startHostedSyncWorker` is handed: `{db, env, fetch, peerHeadersFor,
 * selfInstanceId, population, liveControlLinkIds, isAccessHub, recordDiagnostic}`.
 */
function createFleetDemandProbeContext(config = {}) {
  const env = config.env || process.env;
  const db = config.db;
  const fetchImpl = config.fetchImpl || config.fetch;
  const population = _resolvePopulation(config.population);
  const selfId = () => _resolveSelfInstanceId(config.selfInstanceId);
  // The coordinator-roster source's live read: the enabled registry rows minus this node's own row —
  // the same `legacyIds()` shape `_sweepMachines` builds for the fourth session-scope source.
  const rosterIds = () => S.machineRegistry.listMachines({ db }).machines
    .filter((m) => m && m.enabled && m.instanceId && m.instanceId !== selfId())
    .map((m) => m.instanceId);
  return {
    // The sweep's SESSION scope (`[]` on a machine that is neither coordinator nor access hub by
    // design — that is what makes the demand probe the only refresh a member of such a leaf gets).
    // An owner-set access hub (`config.isAccessHub`) keeps this scope non-empty, so its
    // Active Sessions catalog holds a standing control-link watch per box instead of relying on demand.
    sessionScopeIds: () => _sessionScope(population, config.liveControlLinkIds, _coordinatorRoster(population, rosterIds, config.isAccessHub)).targetIds(),
    // ONE scoped sweep. A PRESENT `ambientTargetIds` selector IS the scope (`[]` = zero fetches),
    // and the candidate ids are re-checked by the selector itself, never by a population predicate —
    // this is explicit demand, which is exactly what the omitted-predicate contract means.
    probe: (ids, timeoutMs) => S.machineRegistry.probeMachinesOnce(
      { fetchImpl, timeoutMs },
      _probeDeps({
        db, env, peerHeadersFor: config.peerHeadersFor, selfInstanceId: config.selfInstanceId,
        recordDiagnostic: config.recordDiagnostic, legacyScope: false, sessionTargetIds: () => ids,
      }),
    ),
  };
}

// The SESSION scope,
// resolved by ONE function so the sweep tick and the readiness kick cannot drift apart. Extracted
// VERBATIM from `_sweepMachines`, which now calls it (behaviour identical — same reads, same order,
// same fail-closed halves).
//
// Returns the legacy decision, the three scope readers `_sweepMachines` needs, and the enabled-registry
// reader the legacy fseventsd branch uses. Every part is LIVE (a getter/predicate), so a revocation that
// lands after the scope was resolved still stops the dial at the engine's own re-read.
function _resolveSessionScope({ db, population, selfInstanceId, liveControlLinkIds, isAccessHub, allowLegacySync }) {
  // Resolved ONCE here for the legacy registry scope below (see `_resolveSelfInstanceId`).
  const selfId = _resolveSelfInstanceId(selfInstanceId);
  // The
  // legacy decision is taken EXACTLY ONCE per call, here, so every engine that receives it shares one
  // answer. known legacy (owner read done, configured:false, assignment:null —
  // server/parts/47-refresh-session.js allowLegacySync) ⇒ omitted selectors, the pre-population
  // contract; configured or unknown ⇒ population scope, where
  // [] is zero.
  const legacyScope = (typeof allowLegacySync === 'function' ? allowLegacySync() : false) === true;
  const p = population || S.EMPTY_POPULATION;
  // The fseventsd watch reads an OMITTED selector — and an ABSENT predicate — as NOBODY
  // (lib/fleet-fsevents-watch.js:161-179), so a legacy sweep must hand it an EXPLICIT scope instead:
  // the enabled registry rows (minus this node's own row), read live on every dispatch. The other four
  // engines keep the omitted-selector contract because they read omission as "all enabled rows".
  const legacyIds = () => S.machineRegistry.listMachines({ db }).machines
    .filter((m) => m && m.enabled && m.instanceId && m.instanceId !== selfId)
    .map((m) => m.instanceId);
  // The one session source that needs no link: gated on coordinator OR access hub.
  const coordinatorRosterIds = _coordinatorRoster(p, legacyIds, isAccessHub);
  // The SESSION scope, used by the registry probe and the catalog refresh ALONE — both are the
  // session plane, so a CURRENTLY live, owner-approved reach link belongs in their scope even while
  // the population (a data role) admits nobody. Every other engine keeps the population scope.
  // A CURRENTLY live, ready CONTROL link the hub dialled belongs there for the same
  // reason — on a one-way fleet that link is the only liveness channel the hub has.
  const sessionScope = _sessionScope(p, liveControlLinkIds, coordinatorRosterIds);
  return {
    legacyScope,
    legacyIds,
    sessionTargetIds: () => sessionScope.targetIds(),
    isSessionTarget: (id) => sessionScope.isTarget(id),
  };
}
exports._noteSweep = _noteSweep;
exports._resolvePopulation = _resolvePopulation;
exports._resolvePopulationData = _resolvePopulationData;
exports._resolvePopulationHistory = _resolvePopulationHistory;
exports._populationConfigured = _populationConfigured;
exports._resolveLegacySyncAllowance = _resolveLegacySyncAllowance;
exports._legacyPeerAdmitted = _legacyPeerAdmitted;
exports._resolveHubRoleReconciler = _resolveHubRoleReconciler;
exports._reconcileHubRoleOnce = _reconcileHubRoleOnce;
exports._resolveSwitchReconciler = _resolveSwitchReconciler;
exports._reconcileCoordinatorSwitchOnce = _reconcileCoordinatorSwitchOnce;
exports._string = _string;
exports.syncEnabledByConfig = syncEnabledByConfig;
exports._authHeaders = _authHeaders;
exports._probeHeaders = _probeHeaders;
exports._parsePeerTokenMap = _parsePeerTokenMap;
exports._isReachLinkedPeer = _isReachLinkedPeer;
exports._liveReachSessionIds = _liveReachSessionIds;
exports._sessionScope = _sessionScope;
exports._coordinatorRoster = _coordinatorRoster;
exports.parseSyncPeers = parseSyncPeers;
exports._jsonFetch = _jsonFetch;
exports._peerIdentity = _peerIdentity;
exports._peerPinKey = _peerPinKey;
exports._persistPeerPin = _persistPeerPin;
exports._resolvePeerInstanceId = _resolvePeerInstanceId;
exports._entrySourceInstanceId = _entrySourceInstanceId;
exports._maxBatchBytes = _maxBatchBytes;
exports._localInstanceId = _localInstanceId;
exports.pollSyncPeerOnce = pollSyncPeerOnce;
exports._pushSnapshotOnce = _pushSnapshotOnce;
exports.pushSyncPeerOnce = pushSyncPeerOnce;
exports._failureDelayMs = _failureDelayMs;
exports._resolveSelfInstanceId = _resolveSelfInstanceId;
exports._probeDeps = _probeDeps;
exports._errorSweepVerdict = _errorSweepVerdict;
exports.createFleetDemandProbeContext = createFleetDemandProbeContext;
exports._resolveSessionScope = _resolveSessionScope;
