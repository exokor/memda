'use strict';
const S = require('../state');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
// The `<name>.localhost` row-forward rewrite — rationale in lib/loopback-dial.js.
const { loopbackDialUrl } = require('../../loopback-dial');
// The ONE managed-tunnel check every
// machine-URL write site calls, so this registry can never persist a phone-ingress host as a peer base
// URL (a row like that makes every hub->box peer call 401 peer_via_phone_ingress on the box). It comes
// from the predicate's own leaf — NOT from lib/canonical-origin.js, whose transport-security/
// plugin-ingress dependencies this probe has no use for (that edge alone was 3 files of db.js's
// forward closure); lib/canonical-origin.js re-exports both names for every other caller.
const { machineUrlIsPhoneIngress, MACHINE_URL_PHONE_INGRESS } = require('../../machine-url-ingress');
// The peer transport — a LAN https url is dialled only against the row's published pin.
// The transport's finite refusal vocabulary rides
// along, so a PIN MISMATCH is recognised by NAME — the probe passes the transport's own code through
// instead of re-typing the string.
const { peerFetch, PEER_TRANSPORT_CODES, pinFor } = require('../../peer-transport'); // `pinFor` is the ONE "a pin is evidence about ONE origin" reader, so the write below can ask whether the winning url is inside the row's pin
// The member-key LAN
// re-pin proof and the in-memory "LAN key not proven" state moved to their own module
// (this file sat exactly on the 1500-line cap). The probe keeps only the call site and the served read.
const lanRepin = require('../../machine-lan-repin');
// the ONE dial-list ordering every member row uses, plus the placeholder-id predicate the row drop
// reads (`lib/reach-links.js` `isPlaceholderInstanceId` — the single spelling).
const { coordinatorAliasOrigin, memberDialCandidates, applicationDialUrlsOf, linkedRow } = require('../../member-dial-candidates');
const { isPlaceholderInstanceId } = require('../../reach-links');// The dial-URL field READ in every build family's spelling (a pool may carry both); every
// emitter below still writes THIS build's own key — the directory projection drives the peer's ETag.
const { readFamilyField } = require('@memda/shared/session-id'); // The reader's home module; packages/shared/brand-family.js re-exports the same name
const { uniqueMachineLabels } = require('../../machine-labels'); // Runs in listMachines() below
// The SIGNED peer lane's probe proof + the
// row's pinned-key reader — a LEAF module (requires nothing, so no `lib/**` cycle; see its header).
const { peerKeyOf, proveOverPeerLane } = require('../../member-peer-probe');
const DEFAULT_TIMEOUT_MS = 3000;
const UNREACHABLE_AFTER_MS = 60_000;
const UNKNOWN_AFTER_MISSES = 2;
const AGENT_AUTH_REFRESH_MS = 60_000;
const HOST_STATS_REFRESH_MS = 60_000;
const lqWiring = require('../../link-quality-wiring'); // link-quality: a link delivering frames keeps the box reachable, the sweep's HTTP timeout follows the box's RTO, and every health change logs one line — logic in that module (this file is at its line cap); flag CTM_LINK_QUALITY_ADAPT OFF = today's behaviour


// The per-box
// agent-capability read model moved to ./02-agent-capability.js (this file sat one line under the
// 1500-line cap). Every name is destructured here and re-exported below unchanged, so this file's own
// call sites and init/01.js's export table are exactly as they were.
const {
  registryRevision, noteRegistryChanged, _now, _selfInstanceId, _agentLoginState, _dshPresenceFromBody,
  _setAgentPresence, recordAgentAuthObservation, _modelsBlockFrom, _setMachineModels, modelsFor,
  _hubItemsForPlatform, _classifyInventory, _setSkillInventory, agentAuthFor, agentAvailabilityFor,
  _excludePluginsFor, _pluginNamesFromItems, _pluginsFromResult, _pushTimingsOf, _skillsView,
  _skillsViewFrom, _skillsChanged, agentBundlePushFor, recordAgentBundlePush, hostStatsFor, _hostStatsEntry,
  invalidateHubItemCache, markSkillInventoryStale, forgetMachineModelRoutes, markMachineModelsStale,
} = require('./02-agent-capability');

// The PURE observed-identity
// helpers — the manifest pin/peer normalizers, the write-back predicate and the transport-refusal
// readers — moved to lib/machine-observed-identity.js when the LAN-TLS merge union put this file at
// 1593 lines (cap 1500). Every name is destructured under the SAME local name below, so this file's
// call sites and its export table (init/01.js's) are exactly as they were. That module is state-free
// and requires nothing but node built-ins, so the cycle its WHY-SPELLED-OUT note describes cannot come
// back through it (tools/dependency-lint.js: no new cycle).
const {
  _normalizeObservedLanTls, _manifestLanTls, _manifestPeer, _normalizeObservedPeer,
  _observedDiffers, _lanPinDiffers, _underlyingErrorCode, _presentedField,
} = require('../../machine-observed-identity');
const { peerKeyFill } = require('../../machine-peer-key-fill'); // The ONE fill-only-key rule

// The health-transition listeners —
// the registry's push side. A verdict a probe sweep (or a box's own `hello`) writes is broadcast to
// every listener AT THE MOMENT the ledger row is written, so a reader that keeps a session list
// (lib/remote-machine-catalog.js) re-reads the registry instead of waiting for the next sweep tick.
// Module state, like `_missStreak`: a subscriber lives as long as the process (the catalog subscribes
// once at boot), and nothing here persists — a restart re-subscribes.
const _healthTransitionListeners = new Set();

// The pin block rule (and the
// WHY-SPELLED-OUT cycle note that explains why it is not imported from lib/population-directory.js)
// lives with the normalizer in lib/machine-observed-identity.js — see the note there before changing
// the wire shape. Only this machine's own pin-write bookkeeping stays here.
//
// At most one pin write per machine per 10 min. The pin rides a 15 s sweep, and a stored
// pin is not news on every tick — the RFC 6555 section 4 cache granularity.
const LAN_PIN_WRITE_MIN_INTERVAL_MS = 600_000;
// instance_id -> the hub-clock ms of the last pin write this process made (module state, like
// `_missStreak`: probe bookkeeping, it dies with the process and must never look like fact).
const _lanPinWrittenAt = new Map();

/** Is this machine's pin write due, given the sweep's hub clock? Never throws. */
function _lanPinWriteDue(instanceId, now) {
  const last = Number(_lanPinWrittenAt.get(instanceId)) || 0;
  return !last || now - last >= LAN_PIN_WRITE_MIN_INTERVAL_MS;
}

/** The pin this machine now advertises is the pin we last wrote for it. */
function _noteLanPinWrite(instanceId, now) {
  _lanPinWrittenAt.set(instanceId, now);
}

// A pinned dial met a DIFFERENT LAN leaf — the proof itself, its
// 60 s throttle and the in-memory "not proven" state now live in lib/machine-lan-repin.js
// (extraction). `_repin` below resolves this file's own late-bound verifier and dispatcher into that
// module's `deps`.
async function _repin(machine, probe, deps, now, persistedUrl, force) {
  return lanRepin.repinLanKeyByProof(machine, {
    url: probe.url,
    presentedSpki: probe.presentedSpki,
    persistedUrl,
    now,
    force,
  }, {
    db: deps && deps.db,
    dispatchOwnerMutation: S.dispatchOwnerMutation,
    noteRegistryChanged,
    verifyLanKeyProof: (deps && typeof deps.verifyLanKeyProof === 'function') ? deps.verifyLanKeyProof : S.verifyLanKeyProof,
    fetchLanKeyProof: deps && deps.fetchLanKeyProof,
    lanKeyProofTimeoutMs: deps && deps.lanKeyProofTimeoutMs,
    isLanHost: deps && deps.isLanHost,
  });
}

/**
 * Subscribe to health transitions. Returns the unsubscribe function; a non-function is a no-op
 * that unsubscribes nothing, so an absent optional sink is never a caller error.
 */
function onHealthTransition(listener) {
  if (typeof listener !== 'function') return () => {};
  _healthTransitionListeners.add(listener);
  return () => { _healthTransitionListeners.delete(listener); };
}

/**
 * Emit ONE transition `{instanceId, from, to, cause, at}` to every listener. A listener that
 * throws is REPORTed through the module's error sink and never rethrown, and the remaining listeners
 * still run — a broadcast fault must never lose the verdict, and must never fail the sweep that
 * produced it. The set is SNAPSHOTTED first: a listener may unsubscribe inside its own callback.
 */
function noteHealthTransition(event) {
  lqWiring.logHealthChange(event); if (_healthTransitionListeners.size === 0) return event; // link-quality: EVERY transition reaches this one emitter (the walk, noteLinkHello, register and the planned-restart sites), so the one `[machine-registry] health …` line per change is written here
  for (const listener of [..._healthTransitionListeners]) {
    try { listener(event); } catch (error) { S.errorSink.report('health-transition-listener', error); }
  }
  return event;
}

/**
 * Write ONE ledger row for a real health change AND tell every listener. Both halves live
 * in this one call site so a new transition site cannot write the row and forget the broadcast (the
 * failure mode that left a browser holding a box's sessions after the sweep had already flipped it).
 */
function _recordHealthTransition(deps, id, from, to, detail, at, cause) {
  S.recordHealthTransition(deps, id, from, to, detail, at, cause);
  return noteHealthTransition({
    instanceId: S._string(id, 160),
    from: from || 'unknown',
    to: to || '',
    cause: cause || 'probe',
    at: Number(at) || 0,
  });
}

/**
 * The CAUSE a health transition is recorded with.
 *
 * `lan-key-changed` — the row moved because a pinned dial met a different LAN leaf — is a fact about an
 * EPISODE, not about a tick: the box's key changed once, and the walk may cross several health states
 * (`reachable -> unknown -> unreachable`) under that one change. The ledger row is only written when
 * the health really MOVED (`_recordHealthTransition`'s call site), so the dedupe is on the PREVIOUS
 * probe code: `machine.lastProbeCode` is the row's own last attempt (written from the v74
 * `last_probe_code` column, read back by `_machineView`), and once it already reads the mismatch the
 * episode has been reported — every later transition under the same changed key keeps the ordinary
 * `probe` cause and no second `lan-key-changed` row is written.
 *
 * Every other transition is unchanged: `grace-expired` for an expired planned-restart hold (checked
 * first, so a hold row keeps exactly the cause it had), `probe` otherwise.
 */
function _transitionCause(machine, probe, hold) {
  if (hold === 'expired') return 'grace-expired';
  if (!probe.ok && probe.code === PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH
    && machine.lastProbeCode !== PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH) {
    if (probe.lanKeyProof === 'repinned') return 'lan-key-repinned'; // The key is PROVEN anew
    if (probe.lanKeyProof && probe.lanKeyProof !== 'no_member_key') return 'lan-key-unproven';
    return 'lan-key-changed'; // no member key (so no proof was asked) or nothing wired: the cause
  }
  return 'probe';
}

/**
 * The deps every planned-restart entry point passes on: the hub clock, the registry-changed hook, the
 * the transition emitter, and `incarnationLookup` (the DIALER-side process-identity
 * proof) — all INJECTED because lib/machine-planned-restart.js is a LEAF that must not require this
 * module, or the watch that requires it back, without closing a lib cycle the dependency lint refuses.
 */
function _plannedRestartDeps(deps, id) {
  return { ...deps, incarnationLookup: () => require('../../machine-incarnation-watch').lastIncarnation(id), now: () => _now(deps), changed: noteRegistryChanged, emitHealthTransition: (event) => noteHealthTransition(event) };
}

/**
 * The cached manifest host block for an instance (the box's `os` is what the bundle
 * build targets), or null when this hub has never read that box's manifest. A COPY: the cache is
 * module state and a reader must not be able to mutate it.
 */
function manifestHostFor(instanceId) {
  return S.manifestCache.hostFor(instanceId);
}

// The hub's own peer credential on the probe, the same headers lib/hosted-sync-worker.js sends to
// /api/sync/manifest: a box behind a relay or tunnel sees forwarding markers, stops trusting the
// caller as loopback and answers a credential-less probe 401. INJECTED by the caller (requiring the
// header builder from here would be a dependency cycle, as with parseSyncPeers below); none
// configured probes without one (a same-host box still answers over loopback).
//
// The credential is a PER-TARGET decision on a pool member — the shared pool secret goes
// to a member, the legacy env bearer to a box that never joined — so the caller may inject
// `peerHeadersFor(instanceId)` instead of one fixed object. The fixed `peerHeaders` object is kept
// for callers (and tests) that dial with a single credential; when neither is given the probe goes
// out credential-less, exactly as before.
function _peerHeadersFor(deps = {}) {
  const builder = deps.peerHeadersFor;
  const fixed = deps.peerHeaders && typeof deps.peerHeaders === 'object' ? deps.peerHeaders : {};
  if (typeof builder !== 'function') return () => fixed;
  return (instanceId) => {
    try {
      const built = builder(instanceId);
      return built && typeof built === 'object' ? built : {};
    } catch {
      return {}; // expected: a credential-builder fault degrades to an anonymous probe, never a failed sweep
    }
  };
}

/**
 * The current coordinator's instance id — `assignment.coordinatorIds[0]`, the one
 * reading every other consumer uses. Read through an injected `deps.coordinatorId` when a caller has
 * one, else the process's cached population view (never a store read).
 */
function _coordinatorId(deps = {}) {
  try {
    if (typeof deps.coordinatorId === 'function') return S._string(deps.coordinatorId(), 160);
    const pop = require('../../population-configuration');
    const view = pop.currentPopulationConfiguration();
    const assignment = view && view.configured === true ? view.assignment : null;
    return S._string(assignment && assignment.coordinatorIds && assignment.coordinatorIds[0], 160);
  } catch {
    return ''; // expected: no population view ⇒ no coordinator ⇒ no alias anchor
  }
}

/**
 * The URLs to dial for a machine, in order — the ONE
 * member-traffic ordering in lib/member-dial-candidates.js (`applicationDialUrlsOf`); its relay/alias
 * candidates are the BOOTSTRAP exception (a row with NO pinned LAN url, on a self-authenticating route
 * only), and the alias anchor is added ONLY for the coordinator's own row.
 *
 * @param {object} machine a machine row (db shape or `_machineView` shape)
 * @param {object} [deps]  `coordinatorId` accessor, else the cached population view is read; `bootstrap:false` = bearer-only
 */
function _dialUrls(machine = {}, deps = {}) {
  const instanceId = S._string(machine.instanceId, 160);
  const coordinatorId = _coordinatorId(deps);
  const aliasOrigin = instanceId && instanceId === coordinatorId ? _aliasAnchor(machine, deps) : '';
  return applicationDialUrlsOf(machine, { aliasOrigin, bootstrap: deps.bootstrap !== false });
}

/**
 * The SIGNED peer lane's probe dialer, read LATE-BOUND — injected per call
 * (`options.peerProbe`), else the binding lib/hub-bridge-peer.js publishes on this split's state
 * object at load. `null` means "no peer lane in this process", which is the earlier behaviour on
 * every row that has a url of its own to dial.
 *
 * WHY LATE-BOUND AND NOT REQUIRED. This file must never require lib/hub-bridge-peer.js: that module
 * reaches 01-probe-agent transitively (hub-bridge-peer → lib/instance-identity-access.js → db.js → …
 * → lib/machine-registry.js → parts/01-probe-agent.js), so the require closes a `lib/**` cycle the
 * dependency lint refuses (cycle budget 0) — the same reason `_ownRelayOrigins` above is injected and
 * this file never requires lib/peer-identity.js. The dialer itself lives in the ONE module that owns
 * the lane and can sign (lib/hub-bridge-peer.js `probeMemberOverPeerLane`).
 */
function _peerProbe(options = {}) {
  const injected = options ? options.peerProbe : null;
  const bound = typeof injected === 'function' ? injected : S.peerProbe;
  return typeof bound === 'function' ? bound : null;
}

/**
 * Does this row hold an address of its OWN — a pinned LAN url, or one of its own non-loopback
 * `url`/`urls`? A relay origin is not one, and neither is the coordinator alias or a loopback
 * forward: those are exactly the candidates the pool-header leg cannot use, so a row whose whole dial
 * list is relay/alias/loopback is the row the signed lane exists for. Read through the ONE ordering
 * (lib/member-dial-candidates.js), never a second classifier.
 */
function _hasDirectAddress(machine = {}, deps = {}) {
  return memberDialCandidates(machine, { aliasOrigin: _aliasAnchor(machine, deps) })
    .some((candidate) => candidate.kind === 'lan' || candidate.kind === 'row');
}

/**
 * This box's own advertised relay origins, for the alias base domain. INJECTED by the
 * caller (`deps.ownRelayOrigins`, an array or an accessor) — this module deliberately never requires
 * `lib/peer-identity.js`: peer-identity reaches 01-probe-agent transitively
 * (`peer-identity → lib/instance-identity-access.js → db.js → … → machine-registry → 01-probe-agent`),
 * so that require closes a `lib/**` cycle the dependency lint refuses (budget 0). The coordinator row's
 * own `peer.relayOrigins` — which a member learns through the manifest proof — is the production
 * fallback and is what `_aliasAnchor` passes as `relayOrigins`.
 */
function _ownRelayOrigins(deps = {}) {
  const injected = deps.ownRelayOrigins;
  try {
    if (typeof injected === 'function') {
      const origins = injected();
      return Array.isArray(origins) ? origins : [];
    }
    return Array.isArray(injected) ? injected : [];
  } catch {
    return []; // expected: a faulting accessor is one fewer candidate, never a failed probe
  }
}

/** The coordinator alias origin, '' when the wiring is unavailable — never a throw on the sweep path. */
function _aliasAnchor(machine = {}, deps = {}) {
  try {
    // The base domain is derived from a relay origin this box already knows — its OWN
    // advertised origin first, the row's own `peer.relayOrigins` as the fallback the roster handed over.
    const peer = machine && typeof machine.peer === 'object' && machine.peer ? machine.peer : {};
    return coordinatorAliasOrigin({ relayOrigins: peer.relayOrigins, ownRelayOrigins: _ownRelayOrigins(deps) });
  } catch {
    return ''; // expected: no alias anchor is one fewer candidate, never a failed probe
  }
}

/**
 * The row's OWN dial list, verbatim (the earlier `_dialUrls`): `urls` (or the pinned `url`),
 * trimmed but never validated. `machineAwayReason`'s honesty rule reads THIS — an unparsable stored
 * address is an address the hub cannot reason about, so it must not be silently dropped and then
 * judged "local-only". The probe sweep dials `_dialUrls` (the ordered list) instead.
 */
function _rawDialUrls(machine = {}) {
  const list = (Array.isArray(machine.urls) ? machine.urls : []).map((u) => S._trimUrl(u)).filter(Boolean);
  if (list.length) return list;
  const pinned = S._trimUrl(machine.url);
  return pinned ? [pinned] : [];
}

// Is this host one only the home LAN (or this machine) can name? A URL
// that does not parse is NOT local-only — "would this work from another network?" would be unknown.
function _isLocalOnlyHost(hostname) {
  const host = String(hostname || '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local')) return true;
  // `new URL('http://[::1]:3456').hostname` keeps the brackets; strip them before parsing.
  const ip = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (ip.includes(':')) {
    if (ip === '::1') return true;
    const first = parseInt(ip.split(':')[0] || '', 16);
    if (!Number.isInteger(first)) return false;
    // fc00::/7 (unique-local) and fe80::/10 (link-local).
    return (first >= 0xfc00 && first <= 0xfdff) || (first >= 0xfe80 && first <= 0xfebf);
  }
  const octets = ip.split('.');
  if (octets.length !== 4) return false;
  const nums = octets.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  if (nums.some((n) => !Number.isInteger(n) || n > 255)) return false;
  if (nums[0] === 127 || nums[0] === 10) return true; // 127/8 loopback, 10/8 private
  if (nums[0] === 172 && nums[1] >= 16 && nums[1] <= 31) return true; // 172.16/12
  return nums[0] === 192 && nums[1] === 168; // 192.168/16
}

/**
 * WHY an `unreachable` box
 * whose every dial URL is local-only cannot be dialled from here, or null when the hub cannot know.
 * The one readable fact is whether this hub has an away path at all — the hub-side
 * `~/.config/ctm-away-path/proxy.sh`: no proxy ⇒ nothing could route off-LAN; proxy present ⇒ this
 * box's tunnel is the down half. Read ONCE PER SWEEP (`probeMachinesOnce`), never on the request
 * path (/api/machines renders on the main thread). `null` = not swept yet.
 */
function machineAwayReason(machine = {}, deps = {}) {
  const row = machine || {};
  if (row.health !== 'unreachable') return null;
  // The honesty rule reads the row's RAW dial list (see `_rawDialUrls`): an unparsable stored address
  // is unknown, not local-only, so this must not be the ordered/validated `_dialUrls` list.
  const urls = _rawDialUrls(row);
  if (!urls.length) return null;
  const localOnly = urls.every((raw) => {
    try {
      return _isLocalOnlyHost(new URL(raw).hostname);
    } catch {
      return false; // expected: an unparsable URL is not local-only (see _isLocalOnlyHost)
    }
  });
  if (!localOnly) return null;
  const proxyExists = typeof deps.awayPathProxyExists === 'boolean' ? deps.awayPathProxyExists : S._awayPathProxyExists;
  if (proxyExists === null) return null; // this hub has not swept yet, so it does not know
  return proxyExists ? 'away_path_down' : 'no_away_path';
}

// The transport-refusal readers (`_underlyingErrorCode`, `_codeString`,
// `_presentedField` — the error's own code/property or its `.cause`'s) live in
// lib/machine-observed-identity.js beside the write-back that consumes them.

// One JSON GET against a box, with the AbortController + unref'd timer shape server.js's golive
// probe uses, so a hung box can never hold the tick open past timeoutMs. Shared by the manifest and
// the agent-sign-in probes: this is the ONE timer site in the file (a second copy would be a new
// stabilization-lint ownership surface for no gain).
async function _getJsonBox(url, pathname, { fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS, peerHeaders = {}, row = null, isLanHost = null } = {}) {
  const fetchFn = fetchImpl || global.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, error: 'fetch_unavailable', status: null, body: null };
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  if (timer && typeof timer.unref === 'function') timer.unref();
  try {
    // Dial the row's loopback form — the ROW keeps its name (lib/loopback-dial.js).
    // Through the peer transport, so a LAN https url is dialled only with the
    // row's pin — an unpinned LAN url is refused before it connects and the dial list fails over.
    const res = await peerFetch(loopbackDialUrl(`${url}${pathname}`), {
      method: 'GET', ...lqWiring.probeRequestInit(pathname), // low-connectivity: the read's `purpose` for [peer-request]; the sync manifest revalidates with If-None-Match
      headers: { ...peerHeaders, Accept: 'application/json', ...(require('../../env-flags').boolFlag('CTM_PEER_GZIP', true) ? { 'Accept-Encoding': 'gzip' } : {}) }, // the probe read asks for gzip too; every transport under peerFetch decodes it
      signal: controller ? controller.signal : undefined,
    }, { row, fetchImpl: fetchFn, isLanHost }); // `isLanHost` is lib/peer-transport.js's own private-LAN test seam
    if (!res || res.ok === false) {
      return { ok: false, error: `http_${res ? res.status : 'unknown'}`, status: res ? res.status : null, body: null };
    }
    let body = null;
    try {
      body = await res.json();
    } catch {
      // expected: a non-JSON 200 body is reachable-but-degraded, not unreachable — each caller
      // reports it with its own verdict (manifest_invalid / an 'unknown' agent state).
      body = null;
    }
    return { ok: true, error: '', status: res.status, body };
  } catch (err) {
    // A transport refusal is NAMED — a pinned dial that met a different
    // leaf rejects with `machine_tls_pin_mismatch` plus the public identity it saw (lib/peer-transport.js),
    // and that code has to survive this catch or every failure reads the same "unreachable" above. Code
    // and identity ride through this box untouched (read off the error OR its `.cause`, where a WHATWG
    // fetch failure hides the transport error); the message stays the code, so nothing here leaks a host.
    return {
      ok: false,
      error: err?.message || String(err),
      status: null,
      body: null,
      code: _underlyingErrorCode(err),
      presentedSpki: _presentedField(err, 'presentedSpki'),
      presentedFingerprint: _presentedField(err, 'presentedFingerprint'),
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// One manifest read, in the shape server.js's golive probe expects.
async function _probeManifest(url, options = {}) {
  const fetched = await _getJsonBox(url, '/api/sync/manifest', options);
  if (!fetched.ok) {
    // A PIN MISMATCH is NAMED, never collapsed into "unreachable" — the
    // row's pin no longer matches the leaf the box presents (a rotated LAN key), which is a fact about
    // identity, not about silence. The presented identity rides out so the probe ledger, `lastProbeCode`
    // and the Machines card can all say what happened. Every other failure keeps the earlier verdict.
    if (fetched.code === PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH) {
      return {
        ok: false,
        code: PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH,
        presentedSpki: fetched.presentedSpki || '',
        presentedFingerprint: fetched.presentedFingerprint || '',
        error: fetched.error,
      };
    }
    return { ok: false, code: 'machine_unreachable', error: fetched.error };
  }
  const instanceId = S.manifestInstanceId(fetched.body);
  // Reachable but degraded: the box answered and told us nothing we can pin or trust.
  if (!instanceId) return { ok: false, code: 'machine_manifest_invalid', error: 'manifest_instance_id_missing', body: fetched.body };
  const host = S.manifestHostBlock(fetched.body);
  // The box's own hub role + the runtime observation it published beside it, read off
  // the SAME manifest response — no extra fetch, and the sweep caches it under the identity-verified
  // id below. `null` = this box published no hub block (an older peer, legacy).
  //
  // The pin the box publishes for its OWN LAN leaf (`lanTls`) rides the same read.
  // It is carried out RAW — the identity proof happens in `_probeMachineManifest` (this body's id must
  // be the row's), and the wire-shape gate is applied at the one place that writes it.
  return {
    ok: true, instanceId, displayName: host.displayName, host,
    build: S.manifestBuildBlock(fetched.body), hub: S.manifestHubBlock(fetched.body), incarnation: S._string((fetched.body && ((fetched.body.ctm && fetched.body.ctm.incarnation) || (fetched.body.manifest && fetched.body.manifest.ctm && fetched.body.manifest.ctm.incarnation))) || '', 40), // The answering process's own id (`ctm.incarnation`, additive); '' on an old peer that publishes none
    lanTls: _manifestLanTls(fetched.body),
    // The member identity block (`{ memberKey, relayOrigins }`) the box publishes for
    // ITSELF rides the same identity-proved read — the write site normalizes and persists it.
    peer: _manifestPeer(fetched.body), identity: require('../../machine-successor')._manifestIdentity(fetched.body), // The manifest's own `identity` block (prior id + lineage), the successor claim — read off the SAME response, no new request
  };
}

/**
 * Dial order: try the machine's URLs in order and use the first whose manifest instance id is
 * the row's. A URL that answers with ANOTHER box's id is refused for that URL and the next one
 * is dialled — an SSH forward that was re-pointed must not silently re-key the row.
 *
 * `machine_unreachable` is reported only when no URL answered at all: the sweep's "every box silent ⇒
 * hubNetworkSuspect" verdict must not fire for a box that answered on one of its URLs.
 *
 * A PIN MISMATCH is sticky for the row — once one url proves the box's leaf is
 * not the pinned one, a later url that is merely silent leaves the named verdict standing. A later
 * SUCCESS still wins (it is the first `return`), and every other combination is unchanged.
 */
async function _probeMachineManifest(machine = {}, options = {}) {
  if (S.reach.isReachRow(machine)) return S.reach.probeReachHello(machine, options); // The link's reach probe only
  // The SIGNED peer lane is a PATH,
  // not a relay-only last resort. Step 1: a keyed row with NO direct address is proved
  // over the lane FIRST (its only candidates are relay origins, and a pool-header leg there is refused
  // by the phone-ingress rule). Step 3 (below): every OTHER keyed row, when the direct walk got NO HTTP answer, tries the
  // lane ONCE. The lane is read LATE-BOUND (`S.peerProbe`, bound by lib/hub-bridge-peer.js at load)
  // because this file must never require that module (a `lib/**` cycle the dependency lint refuses).
  const peerProbe = _peerProbe(options);
  const peerLane = peerProbe && peerKeyOf(machine) ? peerProbe : null;
  let peerTried = false;
  if (peerLane && !_hasDirectAddress(machine, options)) {
    peerTried = true;
    const proof = await proveOverPeerLane(peerLane, machine, options);
    if (proof && proof.ok) return proof;
  }
  const urls = _dialUrls(machine, { ...options, bootstrap: false }); // `GET /api/sync/manifest` is bearer-only (a relay origin is refused `peer-via-phone-ingress`)
  let answered = null; // the last attempt that got an HTTP answer (mismatch / no instance id)
  // A pin-mismatch verdict is STICKY for the row — the FIRST url
  // whose pinned handshake met a different leaf is the most specific failure this row can produce (the
  // box answered the TCP/TLS layer with a key that is not the pinned one), so no later
  // `machine_unreachable` from another url may erase it ("last failure wins" hides a changed LAN key
  // behind a dead address, and the card reads "not reachable" for a box that is up). A later SUCCESS
  // still wins (the early return below), and the fall-through order is otherwise unchanged.
  let pinMismatch = null;
  let last = null;
  for (const url of urls) {
    // The row rides the options, so a LAN https url is dialled with (or refused for) its pin.
    const probe = await _probeManifest(url, { ...options, row: machine });
    if (probe.ok && probe.instanceId === machine.instanceId) return require('../../machine-successor').acceptMatchingProbe(machine, probe, url, options); // Also records the proven prior-id alias
    if (probe.ok) {
      answered = await require('../../machine-successor').rekeyOrMismatch(machine, probe, url, options); // Prove the successor and re-key the row, else TODAY'S mismatch verdict — with `detail: reason` on a refusal
      if (answered.ok) return answered;
      last = answered; continue;
    }
    if (probe.code === 'machine_manifest_invalid') {
      answered = probe;
      last = probe;
      continue;
    }
    // The url that produced the mismatch rides the verdict (the proof dial asks this address).
    if (probe.code === PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH && !pinMismatch) pinMismatch = { ...probe, url };
    last = probe;
  }
  // A NAMED direct verdict (an identity mismatch or an invalid manifest) ends the walk as it
  // always did — an answer that named the box is a verdict, never a reason to fall back.
  if (answered || pinMismatch) return answered || pinMismatch || last;
  // Step 3: no success, NO HTTP answer at all (`answered` null) and no pin mismatch — the row is
  // unreachable by its own addresses, so try the signed lane ONCE (unless step 1 already ran it). The
  // lane's `ping` is READ-ONLY and identity-only, so a post-failure attempt can never run anything twice.
  if (peerLane && !peerTried) {
    const proof = await proveOverPeerLane(peerLane, machine, options);
    if (proof) return proof;
  }
  return last || { ok: false, code: 'machine_unreachable', error: 'machine_has_no_url' };
}

/**
 * Read a box's own host history + latest on the same stats leg; retain history on the hub. Never
 * throws and never reports anything but the sample or null: a non-2xx, an unparseable body, a
 * missing `latest` and a transport throw alike read "no sample this time" and leave the previous
 * entry (and its `checkedAt`) exactly where they were.
 */
async function _probeHostStats(url, options = {}) {
  return require('../../machine-host-history').probeHostStats(url, { ...options, readJson: _getJsonBox });
}

/** The pool store: injected in tests, the machine-pool leaf singleton in production. Never throws. */
function _machinePool(deps = {}) {
  if (deps.machinePool && typeof deps.machinePool.hasPool === 'function') return deps.machinePool;
  try {
    return require('../../machine-pool').getMachinePool();
  } catch {
    return null; // expected: machine-pool is a pure leaf; an unreadable store means "no pool"
  }
}


/**
 * Read a box's own coding-CLI sign-in truth from ITS `/api/providers/login-state` (the route
 * a signed-out box answers with `providers.<agent>.account.signedIn: false`). It NEVER throws and
 * never reports anything but a three-state verdict: a non-2xx, an unparseable body, an unexpected
 * shape and a transport throw all read `unknown` — only an explicit false is a refusal.
 */
async function _probeAgentAuth(url, options = {}) {
  const fetched = await _getJsonBox(url, '/api/providers/login-state', options);
  const unknown = { claude: 'unknown', codex: 'unknown' };
  if (!fetched.ok) return unknown;
  const providers = (fetched.body && typeof fetched.body === 'object' && fetched.body.providers) || {};
  const signedInFor = (agent) => {
    const entry = providers[agent];
    if (!entry || typeof entry !== 'object') return undefined;
    const account = entry.account;
    return account && typeof account === 'object' ? account.signedIn : undefined;
  };
  return { claude: _agentLoginState(signedInFor('claude')), codex: _agentLoginState(signedInFor('codex')) };
}

/**
 * The box's OWN available-agents answer, reduced to the one compact presence the hub
 * surfaces — `{ dsh: boolean }`.
 *
 * The route (`GET /api/models/available-agents`) answers `agentCliCache.getAvailableAgents()`'s
 * body: `{ ok, agents: { <agent>: { available, … } }, <agent>: boolean }`. This read keeps ONLY
 * whether `dsh` is present; paths and every other agent are dropped at the door, so nothing the box
 * printed about its filesystem is ever cached hub-side.
 *
 * Three outcomes, matching the sign-in/skills reads:
 *   'block' — a 200 that carries an explicit dsh verdict: store the compact presence.
 *   'keep'  — a failed read, a 404 (a box older than this route), a non-object/unparseable body, or
 *             a body that names no dsh at all: KEEP the previous value ("Unknown != Dead"). Only
 *             an explicit answer is news; a silent box is never read as "the box lost dsh".
 */
async function _probeAgentAvailability(url, options = {}) {
  const fetched = await _getJsonBox(url, '/api/models/available-agents', options);
  if (!fetched.ok) return { state: 'keep' };
  const presence = _dshPresenceFromBody(fetched.body);
  if (!presence) return { state: 'keep' };
  return { state: 'block', presence };
}


/**
 * Read a box's OWN skill inventory from ITS `GET /api/agent-skills/inventory`.
 *
 * Never throws and never reports anything but the parsed body or null. A box running an older CTM
 * answers 404, a silent box never answers, and an unparseable body is not an inventory — all three
 * read "no inventory this time", which the caller answers with KEEP THE LAST VALUE. It is
 * deliberately not "an empty inventory": that would claim the box lost every skill it had.
 */
async function _probeSkillInventory(url, options = {}) {
  const fetched = await _getJsonBox(url, '/api/agent-skills/inventory', options);
  if (!fetched.ok) return null;
  const body = fetched.body;
  return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
}

/**
 * Read a box's OWN model availability from ITS `GET /api/models/availability`.
 *
 * Three outcomes, and the difference between them is the whole contract:
 *   'block' — the box answered with a models body: store the derived block.
 *   'null'  — the box answered 404: it predates the feature, so `models` is null and the row renders
 *             exactly as it did before. Stamped, so an older box is asked once per TTL.
 *   'keep'  — anything else (silent box, non-JSON answer, transport throw): KEEP the previous block
 *             and move only the stamp (the remote-skills rule). Never blank a block we hold.
 */
async function _probeModelsAvailability(url, options = {}) {
  const fetched = await _getJsonBox(url, '/api/models/availability', options);
  if (fetched.ok) {
    const body = fetched.body;
    // A 200 that is not a models body (no `routes` array) is not an answer to this question: KEEP.
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.routes)) {
      return { state: 'keep' };
    }
    return { state: 'block', block: _modelsBlockFrom(body) };
  }
  if (fetched.status === 404) return { state: 'null', block: null };
  return { state: 'keep' };
}


function _rows(deps = {}) {
  const db = deps.db;
  if (!db || typeof db.listMachineRows !== 'function') return [];
  return db.listMachineRows() || [];
}

function _machineView(row = {}, deps = {}) {
  const enabled = Number(row.enabled ?? 1) !== 0;
  const { health, lastSeenAt, storedHealth, storedLastSeenAt } = S.reach.linkedSeen(row); // a LIVE link counts as seen NOW, never sticky. `storedHealth`/`storedLastSeenAt` are the PERSISTED verdict beside the overlay — the sweep's transition compare and park read THOSE, so the overlay can never fabricate a `reachable -> unreachable` move
  const instanceId = S._string(row.instanceId || row.instance_id, 160);
  // The machine owns its display name / favorite / hidden and serves them in its own
  // manifest, which the sweep caches per instance. The registry row's own label is the fallback for
  // a box this hub has not read a manifest from yet.
  const manifest = S.manifestCache.hostFor(instanceId);
  // The build stamp the box published in the manifest this hub last read, or null
  // when it has never answered (never a fabricated {sha:''} row pretending to be a version).
  const build = S.manifestCache.buildFor(instanceId);
  // The target-owned hub role the box published in that same identity-verified
  // manifest, plus the runtime observation/data and the hub-clock `checkedAt` of that read — canonical
  // `{...role, observed, data, checkedAt, ageMs}`, or null when no hub block was ever published
  // (legacy). `ageMs` is derived on THIS read from `checkedAt` and the caller's clock (`deps.now`,
  // else Date.now) — never from the box's own `observedAt`, which another host minted.
  // `lib/population-data-native.js` and server/init/13.js read `row.hub.configured/historyMode` off
  // this view, and the Machines API/UI read the whole block without any per-card fetch.
  const hub = S.manifestCache.hubFor(instanceId, _now(deps));
  // The box's own host sample (load, memory, disk, GPU, tasks) and its newest session
  // create. `checkedAt` is the HUB clock stamp of the read, so a reader can label a stale number
  // instead of showing it as current. A MISS is seeded from the persisted peer history.
  const stats = _hostStatsEntry(instanceId, deps);
  const dialFields = S.reach.viewFields(instanceId, row); // A live link overlays url/urls/transport
  const view = {
    instanceId,
    // The label ladder is manifest.displayName → the box's own hostname/hostLabel
    // from that manifest → the stored row name → the stored row hostname. NEVER a URL: a name that is a
    // dial address is the bug — a card reading `http://127.0.0.1:3456` names no machine.
    displayName: S._string(
      (manifest && (manifest.displayName || manifest.hostname || manifest.hostLabel))
        || row.displayName || row.display_name || row.hostname,
      200,
    ),
    ...dialFields, // A live link overlays url/urls/transport with the reach transport
    memdaUrl: S._string(readFamilyField(row, 'memdaUrl', 'memda_url'), 1000),
    lanTls: linkedRow(dialFields) ? null : (row.lanTls || null), // No stale pin under a link
    // The member's advertised peer block (its `memberKey` + `relayOrigins`). Carried on
    // the view so `_dialUrls` can add the member's relay origins to the probe dial list — the same
    // channel lib/hub-bridge-peer.js reads. Never secret (the roster already publishes it).
    peer: linkedRow(dialFields) ? null : (row.peer || null), // Nor a stale peer block under a link
    enabled,
    health, storedHealth, // `health` may be the live-link overlay; `storedHealth` is the DB row's
    healthDetail: S._string(row.healthDetail || row.health_detail, 500),
    lastSeenAt, storedLastSeenAt, // same pair for the stamp the sweep's `silentMs` must read
    // The LAST PROBE ATTEMPT — the hub-clock stamp it ran on and the probe's own
    // outcome code (`''` for a success) — written by db/parts/14-record-sync.js#recordMachineProbe from
    // the v74 ensure-only columns. 0 / '' = this hub has never probed the row. Distinct from
    // `lastSeenAt`, which only ever moves when the box ANSWERS: that difference is the point.
    lastAttemptAt: Number(row.lastAttemptAt ?? row.last_attempt_at ?? 0) || 0,
    lastProbeCode: S._string(row.lastProbeCode ?? row.last_probe_code, 120),
    // The LAN key's not-proven state this process holds — `lanKeyState` is
    // 'changed' | 'unproven' | 'repinned' | '' (no doubt), `presentedSpki` the 64-hex leaf the pinned
    // dial met, `lanKeyProof` the last proof verdict. In-memory module state (never a DB column): the
    // sweep writes it, the Machines card reads it, the owner Re-verify action acts on it.
    ...lanRepin.lanKeyProbeRowFields(instanceId),
    createdAt: S._string(row.createdAt || row.created_at, 60),
    updatedAt: S._string(row.updatedAt || row.updated_at, 60),
    // Machine-owned settings, read from the last manifest this hub probed.
    favorite: !!(manifest && manifest.favorite),
    hidden: !!(manifest && manifest.hidden),
    os: S._string(manifest && manifest.os, 40),
    arch: S._string(manifest && manifest.arch, 40),
    hostname: S._string(manifest && manifest.hostname, 160),
    // The box's own version truth (the manifest's build block), null until it answers.
    build,
    // The box's own hub role + observed readiness, null until it publishes one (legacy peer).
    hub,
    // null = this hub has never read a sample for this box (never a zeroed-out sample).
    // `seeded` is the honesty bit the card reads — true while this entry came from
    // the persisted peer history (`_hostStatsEntry`'s own seed) and no live read has replaced it, so a
    // reader can say "not read yet" instead of calling a never-probed box an older version. It is
    // dropped by every real read (the sweep writes `{sample, checkedAt, attemptedAt}` with no `seeded`).
    stats: stats ? { sample: stats.sample, checkedAt: stats.checkedAt, seeded: !!stats.seeded } : null,
    // The skills push state for this box — the last
    // successful tree and the last failure if there is one — together with the classification of the
    // box's OWN skills (`onBox`, `checkedAt`) and this machine's per-machine plugin exclusions.
    // null = this process neither pushed to, read this box, nor excluded anything for it.
    skills: _skillsView(instanceId, deps),
    // The box's own model availability, read on the existing tick. null = this hub has
    // never read it, or the box predates the feature — the row then renders exactly as it did before.
    models: modelsFor(instanceId),
    ...S.accessStatus.viewFields(instanceId, { now: _now(deps), row: S.reach.withLinkSeen(row, instanceId), live: !!S.reach.reachLinkFor(instanceId) }), // Peer `access` + last-probe path; adds link-only `member_link_down`
    lastUsedAt: Number((stats && stats.sample && stats.sample.lastUsedAt) || 0) || 0,
    // "unknown" until the box has ever answered; a disabled row is never a picker
    // candidate, and only reachable/unhealthy ever render as cards.
    pickerState: !enabled ? 'unknown' : health,
    visible: enabled && (health === 'reachable' || health === 'unhealthy' || require('../../live-member-reach').isReachableMember({ instanceId, health })), // A connected hub link is reachable whatever the row's stored health — lib/live-member-reach.js, required lazily (this file sits on the 1500-line cap)
  };
  // Computed LAST, on the view itself, so the reason is derived from the
  // exact `health` / `url` / `urls` the card renders (never a second, possibly-different reading).
  // null for every row the hub cannot speak for; the Machines card then renders no note at all.
  view.awayReason = machineAwayReason(view, deps);
  return view;
}

function listMachines(deps = {}) {
  const rows = _rows(deps);
  _dropPlaceholderRows(rows, deps);
  // A placeholder row never renders — it names no machine (the same id lib/reach-links.js drops
  // from the link store), so it is filtered out of THIS read as well as deleted from disk below.
  const machines = rows
    .filter((row) => !isPlaceholderInstanceId(row && row.instanceId))
    .map((row) => _machineView(row, deps));
  S.reach.appendLinkOnlyMachines(machines); // A linked machine with no roster row is still reachable
  uniqueMachineLabels(machines, require('../../machine-owner-label').registryLabelOptions()); // The alias/malformed-id predicates now live in lib/machine-owner-label.js `registryLabelOptions()`, injected here so lib/machine-labels.js reads no alias store; the inline require stays lazy to keep this file on its 1500-line cap
  return { machines, hubNetworkSuspect: !!S._lastSweep.hubNetworkSuspect };
}

// The placeholder rows already dropped this process, so the delete + log line fire
// once per id and not on every `/api/machines` read. Module state, like every other cache here.
const _droppedPlaceholderIds = new Set();

/**
 * Delete every machine row whose instance id is the env-derived fallback
 * (`ctm-unknown-host-<port>`, lib/reach-links.js `isPlaceholderInstanceId` — the ONE spelling). The
 * drop is best-effort and never fails the read: the row is already filtered out of the returned list,
 * and the persist runs through the owner proxy (fire-and-forget, reported on failure).
 */
function _dropPlaceholderRows(rows, deps = {}) {
  for (const row of Array.isArray(rows) ? rows : []) {
    const id = S._string(row && row.instanceId, 160);
    if (!id || !isPlaceholderInstanceId(id) || _droppedPlaceholderIds.has(id)) continue;
    _droppedPlaceholderIds.add(id);
    try { console.warn(`[machine-registry] dropping placeholder machine row ${id} (names no real machine)`); } catch { /* expected: a logging fault never fails the read */ }
    try {
      Promise.resolve(S.dispatchOwnerMutation(deps.db, 'deleteMachineRow', [id], 'machine registry placeholder drop'))
        .catch((error) => S.errorSink.report('machine-registry-placeholder-drop', error));
    } catch (error) {
      S.errorSink.report('machine-registry-placeholder-drop', error); // REPORT: the row is already gone from this read
    }
  }
}

/**
 * Note that a box announced a planned restart — the hub-side entry the machine
 * link calls on a `server-restarting` frame or a 1012 'CTM restart' close. Idempotent while a hold is
 * open (the FIRST `at` wins); a no-op for a machine this hub does not know or one the user disabled.
 * The hold, its grace and the write all live in lib/machine-planned-restart.js.
 */
function notePlannedRestart(instanceId, opts = {}, deps = {}) {
  const id = S._string(instanceId, 160);
  const machine = _rows(deps).map((row) => _machineView(row, deps)).find((row) => row.instanceId === id) || null;
  // `now` stays a FUNCTION here — the module calls it once (the registry's own `_now` convention).
  // Passing a resolved number silently fell back to the real clock, which is how a test-injected
  // clock failed to reach the hold.
  return S.plannedRestart.notePlannedRestart(machine, opts.source, _plannedRestartDeps({ ...deps, incarnation: opts.incarnation }, id));
}

/**
 * The box's `hello` on the link to
 * it ENDS the planned-restart hold — it is the box's own proof of life on the very path the forward
 * uses, and the hub reaches it even when no sweep is probing anybody. The hub-side entry the machine
 * link calls on every (re)connect; a no-op for a machine this hub does not know, one the user
 * disabled, or one whose health is neither `restarting` nor held. The hold, the write and the ledger
 * row all live in lib/machine-planned-restart.js.
 *
 * `opts.incarnation` is the hello's ANSWERING identity: when it equals the open hold's,
 * the hold survives its own announcing process's draining hello; when it is missing, `deps` falls
 * through to the injected watch lookup. The ledger cause stays fixed at 'link-hello'.
 */
function notePlannedRestartEnded(instanceId, opts = {}, deps = {}) {
  const id = S._string(instanceId, 160);
  const machine = _rows(deps).map((row) => _machineView(row, deps)).find((row) => row.instanceId === id) || null;
  // `now` stays a FUNCTION, exactly as above: the module calls it once.
  return S.plannedRestart.notePlannedRestartEnded(machine, _plannedRestartDeps({ ...deps, incarnation: opts.incarnation }, id));
}

/**
 * A CONTROL link to a box received the
 * box's `hello` — a POSITIVE REACHABILITY OBSERVATION. The box answered on the very path the forward
 * uses, so the hub records `reachable` HERE instead of waiting for the next probe sweep. On the hub
 * that reproduced this the sweep probed nobody, so the registry kept saying `unknown` (the observed
 * gap was 1.6 s), lib/remote-machine-catalog.js's `onLinkReady` seed refused with
 * `machine_unreachable` (its own health gate), and the browser kept the box's sessions parked as
 * "remote-mirror" rows while their live list was already on the wire.
 *
 *   unknown / disabled machine  no write at all: the hub has no verdict to change and no row to write.
 *   health 'restarting'         the pre-existing planned-restart END path (or an open hold), verbatim:
 *                               lib/machine-planned-restart.js owns that write and its ledger row.
 *   anything else               `reachable` + a cleared miss streak. A ledger row (cause 'link-hello')
 *                               is written ONLY when the verdict actually moved: a repeat hello that
 *                               finds the machine already reachable moves `lastSeenAt` and nothing
 *                               else, so a flapping link cannot flood the ledger.
 *
 * `opts` mirrors `notePlannedRestartEnded`'s: `opts.incarnation` is the hello's answering identity for
 * the hold test; nothing else reads it, and the cause stays fixed at 'link-hello'.
 *
 * @returns {Promise<{changed: boolean, from: string|null, to: string|null}>} `changed` = the VERDICT
 *   moved (a ledger row and a transition emit); `from`/`to` are both null for an unknown machine.
 */
async function noteLinkHello(instanceId, opts = {}, deps = {}) {
  const id = S._string(instanceId, 160);
  const machine = _rows(deps).map((row) => _machineView(row, deps)).find((row) => row.instanceId === id) || null;
  if (!machine || machine.enabled === false) return { changed: false, from: null, to: null };
  // The `restarting` hold is the ONE case this note does not invent a verdict
  // for — ending it is lib/machine-planned-restart.js's own path, reached exactly as
  // `notePlannedRestartEnded` reaches it. An OPEN hold with a row already back to `reachable` (a hub
  // that re-read the row mid-hold) is the same case: the hold, not this note, owns that transition.
  if (machine.storedHealth === 'restarting' || S.plannedRestart.holdFor(id)) {
    const ended = await S.plannedRestart.notePlannedRestartEnded(machine, _plannedRestartDeps({ ...deps, incarnation: opts.incarnation }, id));
    const to = ended && ended.ended ? 'reachable' : machine.storedHealth;
    return { changed: to !== machine.storedHealth, from: machine.storedHealth, to };
  }
  const from = machine.storedHealth; // the PERSISTED health, never the overlaid `machine.health`
  const now = _now(deps);
  await S.dispatchOwnerMutation(deps.db, 'recordMachineProbe', [id, {
    health: 'reachable', healthDetail: '', lastSeenAt: now,
  }], 'machine registry link hello');
  S._missStreak.delete(id);
  noteRegistryChanged();
  // The ledger is a history of VERDICTS, not of samples — and the emit rides the same
  // condition, so a second hello in the same second produces no row and no broadcast.
  if (from !== 'reachable') _recordHealthTransition(deps, id, from, 'reachable', '', now, 'link-hello');
  return { changed: from !== 'reachable', from, to: 'reachable' };
}

/**
 * Register (or re-point) a machine by URL. One successful manifest probe IS the pin:
 * an unreachable box cannot be registered, because there would be nothing to key it on.
 *
 * @returns {{ok: true, machine: object}|{ok: false, code: string, error: string}}
 */
async function registerMachine({ url, displayName, ...rest } = {}, deps = {}) {
  const baseUrl = S._trimUrl(url);
  if (!baseUrl) return { ok: false, code: 'machine_url_required', error: 'url is required' };
  // The hop's refusal, BEFORE the identity probe (no dial, no row) — a managed tunnel host is a
  // phone ingress, never a peer carrier. The HTTP route maps this code to 400.
  if (machineUrlIsPhoneIngress(baseUrl)) {
    return { ok: false, code: MACHINE_URL_PHONE_INGRESS, error: 'a managed tunnel host is a phone ingress, not a peer carrier' };
  }
  const probe = await _probeManifest(baseUrl, {
    fetchImpl: deps.fetchImpl || deps.fetch,
    timeoutMs: Number(deps.timeoutMs || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS,
    // Registration probes the URL BEFORE the box's identity is known, so the caller's
    // no-target builder is used (the pool-vs-env split needs an instanceId the hub does not have yet).
    peerHeaders: _peerHeadersFor(deps)(''),
  });
  if (!probe.ok) return { ok: false, code: probe.code, error: probe.error };

  const rows = _rows(deps).map((row) => _machineView(row));
  const byUrl = rows.find((row) => row.url === baseUrl);
  if (byUrl && byUrl.instanceId !== probe.instanceId && S._isPinned(byUrl)) {
    // The URL already points at a DIFFERENT box (or the forward was re-pointed). Refuse
    // instead of silently re-keying: sessions already routed to the pinned id would move.
    return {
      ok: false,
      code: 'machine_identity_mismatch', observedInstanceId: probe.instanceId,
      error: `manifest ${probe.instanceId} != pinned ${byUrl.instanceId}`,
    };
  }
  const byId = rows.find((row) => row.instanceId === probe.instanceId);
  if (byId && byId.url !== baseUrl) {
    return {
      ok: false,
      code: 'machine_identity_mismatch',
      error: `instance ${probe.instanceId} already registered at ${byId.url}`,
    };
  }

  // A seeded placeholder for this URL (enabled=0, never probed — the env-seeded row) holds
  // the URL but not the identity: replace it with the pinned row rather than keying on a guess.
  if (byUrl && byUrl.instanceId !== probe.instanceId) {
    await S.dispatchOwnerMutation(deps.db, 'deleteMachineRow', [byUrl.instanceId], 'machine registry reseed');
    S.manifestCache.forget(byUrl.instanceId); // The placeholder's cached blocks go with its row
  }
  const now = _now(deps);
  await S.dispatchOwnerMutation(deps.db, 'upsertMachineRow', [{
    instanceId: probe.instanceId,
    displayName: S._string(displayName, 200) || probe.displayName || S._hostLabel(baseUrl),
    url: baseUrl,
    memdaUrl: S._trimUrl(readFamilyField(rest, 'memdaUrl', 'memda_url')),
    enabled: 1,
  }], 'machine registry register');
  S._missStreak.delete(probe.instanceId);
  if ((byId ? byId.health : 'unknown') !== 'reachable') _recordHealthTransition(deps, probe.instanceId, byId ? byId.health : 'unknown', 'reachable', '', now);
  await S.dispatchOwnerMutation(deps.db, 'recordMachineProbe', [probe.instanceId, {
    health: 'reachable', healthDetail: '', lastSeenAt: now,
  }], 'machine registry register probe');
  noteRegistryChanged();
  const machine = _rows(deps).map((row) => _machineView(row)).find((row) => row.instanceId === probe.instanceId);
  return { ok: true, machine: machine || null };
}

/**
 * The ONE sweep-verdict builder
 * every `probeMachinesOnce` return carries. A sweep that writes nothing is invisible today — on
 * four hub rows stayed frozen through three restarts and not one log line named the fault,
 * because the walk's three non-probing branches left no evidence at all. `verdict` names the branch
 * (`probed` | `empty_scope` | `discarded` | `error`), `elapsedMs` is measured on the SAME clock the
 * sweep stamped its start with (`deps.now`), the counts are what the scope admitted, and `error` is
 * `''` unless the verdict is `error` (bounded to 200 chars). Behaviour is otherwise unchanged.
 */
function _sweepVerdict(verdict, deps, startAt, counts = {}) {
  const at = Number(startAt) || 0;
  return {
    verdict,
    at,
    elapsedMs: Math.max(0, _now(deps) - at),
    enabled: Number(counts.enabled) || 0,
    scoped: Number(counts.scoped) || 0,
    probed: Number(counts.probed) || 0,
    // How many probes the per-probe resume rule dropped. The `probed` verdict carries
    // it; the `discarded` verdict never does (there, every probe was dropped and the sweep writes
    // nothing — a count of them would be an observation the sweep is not allowed to keep).
    discardedProbes: Number(counts.discardedProbes) || 0,
    error: S._string(counts.error, 200),
  };
}

/**
 * One probe sweep over the SCOPED machines (`deps.ambientTargetIds`; zero ⇒ zero fetches).
 *
 * Grace walk, per machine: probe ok -> 'reachable' + last_seen_at = hub now; manifest ok
 * with no instance id -> 'unhealthy' (the box answered, so last_seen_at still moves); 1st miss keeps
 * the previous health; >= 2 misses -> 'unknown'; no success for >= 60 s (hub clock) -> 'unreachable'.
 * A hub-side blip is absorbed by those thresholds, while a genuine all-boxes-down converges to the
 * truth instead of freezing a stale `reachable`. If every machine in the sweep failed, the sweep ALSO
 * reports hubNetworkSuspect: true (the UI's cue to say "network?" rather than "all machines down").
 *
 * The returned {reachable, unknown, unreachable, unhealthy} are the RESULTING-HEALTH histogram (what
 * lib/instance-sync-status.js reports through summarizeMachines): a machine inside its grace window
 * counts under the health it kept, not under "missed".
 */
async function probeMachinesOnce(options = {}, deps = {}) {
  const fetchImpl = options.fetchImpl || deps.fetchImpl || deps.fetch;
  const timeoutMs = Number(options.timeoutMs || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
  const now = _now(deps); // captured BEFORE the fan-out: this is also the sweep's start stamp
  // This sweep is AMBIENT work, so its rows are the ADMITTED targets only. An
  // OMITTED selector keeps the direct-diagnostic contract (all enabled rows); a PRESENT selector —
  // including `[]` — IS the scope, and `[]` is ZERO fetches: presence decides, not truthiness. The
  // scope is applied BEFORE the fan-out, so an unadmitted row is never dialled at all.
  const scopedIds = S.resolveAmbientTargetIds(deps.ambientTargetIds, deps.isAdmittedTarget);
  // Two steps, so the verdict can NAME the fault — `allEnabled` is every enabled row, `enabled` is
  // what the selector admitted. Non-empty `allEnabled` with an empty `enabled` is an empty scope.
  // The RAW registry rows, kept aside — `_machineView` overlays `url`/`urls`
  // with a live link's loopback egress (`S.reach.viewFields`), so the view is NOT a safe source
  // for the url a pin-only write must re-state. Build the id -> persisted-url map HERE, pre-overlay.
  const registryRows = _rows(deps);
  const persistedUrlById = new Map();
  // The RAW row name beside its
  // url — the name write below restates these persisted facts and fires only when it differs.
  const persistedNameById = new Map();
  for (const row of registryRows) {
    const id = S._string(row.instanceId || row.instance_id, 160);
    if (id) { persistedUrlById.set(id, S._string(row.url, 1000)); persistedNameById.set(id, S._string(row.displayName || row.display_name, 200)); }
  }
  const allEnabled = registryRows.map((row) => _machineView(row)).filter((row) => row.enabled);
  const enabled = allEnabled.filter((row) => scopedIds === null || scopedIds.includes(row.instanceId));
  S.grace.noteSweepScope(deps, now, allEnabled.length, enabled.length); // rate-limited; never changes probing
  if (!enabled.length) {
    S._lastSweep = { hubNetworkSuspect: false, at: now, enabled: allEnabled.length, scoped: 0 };
    return {
      ok: true,
      probed: 0,
      ...S.plannedRestart.healthCounts(S.HEALTH_STATES),
      hubNetworkSuspect: false,
      results: [],
      // The empty scope is its own verdict — `enabled > 0, scoped: 0` is the empty-scope branch.
      sweep: _sweepVerdict('empty_scope', deps, now, { enabled: allEnabled.length, scoped: 0 }),
    };
  }

  // ONE away-path read per sweep, OFF the request path (see
  // machineAwayReason). A missing proxy.sh IS the false answer; `deps` may inject the verdict.
  S._awayPathProxyExists = typeof deps.awayPathProxyExists === 'boolean'
    ? deps.awayPathProxyExists
    : await fs.promises.access(path.join(os.homedir(), '.config', 'ctm-away-path', 'proxy.sh'))
      .then(() => true, () => false /* expected: an absent proxy.sh is the "no away path" answer */);

  // One credential PER TARGET (pool secret for a member, the legacy env bearer for a box that
  // never joined), so the header builder is resolved per machine, not once per sweep.
  const headersFor = _peerHeadersFor(deps);
  const probed = await Promise.all(enabled.map(async (machine) => {
    // Re-check the CURRENT admission immediately before dispatch: a revocation that landed since the
    // scope was resolved must stop this probe rather than be discovered after it.
    if (!S.isAmbientTargetAllowed(machine.instanceId, deps.isAdmittedTarget) || (options.sweepTickMs && !lqWiring.manifestProbeDue(machine.instanceId, now, options.sweepTickMs, undefined, { row: { health: machine.storedHealth, lastSeenAt: machine.storedLastSeenAt }, now }))) return null; // low-connectivity: on the 15 s tick sweep a box whose tier stretches its cadence is left out until due (no probe, no write, no miss). The ROW parks a long-silent `unreachable` box — its interval stretches with its silence, capped at 5 min — so health stays `unreachable` between parked probes. The park is fed the PERSISTED health/lastSeenAt (`_machineView`'s `storedHealth`/`storedLastSeenAt`), never the view's live-link overlay — a dead box can never be un-parked by an overlay
    // This probe's OWN start stamp, on the same hub clock the sweep stamped its start
    // with — the evidence the per-probe discard below compares against the resume stamp.
    const startedAt = _now(deps);
    let probe = (options.sweepTickMs && lqWiring.skippedManifestProbe(machine, now)) || lqWiring.rememberManifestProbe(machine.instanceId, await _probeMachineManifest(machine, { fetchImpl, timeoutMs: lqWiring.probeTimeoutMs(machine.instanceId, timeoutMs), peerHeaders: headersFor(machine.instanceId), deps, env: options.env }), now); // link-quality: clamp(2·rto, 3000, 15000) for a box with RTT samples; the constant stays the floor. Low-connectivity: on the tick sweep a 'link-inbound' box replays its last good manifest (refreshed at least every 60 s · tier) instead of an HTTP probe. The failed direct walk below re-learns this row's LAN urls over its OWN verified relay origin — same pinned SPKI only — and re-probes THAT row once, so the `urlMoved` write beneath moves `url` after a pinned dial proves the key; the logic is in lib/machine-relay-relearn.js (this file is at its line cap). `deps`/`env` ride options so the mismatch branch can re-key a proven successor through the owner writer
    if (!probe.ok) probe = await require('../../machine-relay-relearn').relearnFailedRow(machine, probe, { deps, fetchImpl, timeoutMs: lqWiring.probeTimeoutMs(machine.instanceId, timeoutMs), headersFor, now, view: _machineView, rows: _rows, probeRow: _probeMachineManifest, remember: lqWiring.rememberManifestProbe });
    // The URL that answered is the row's dial address from here on — EXCEPT a PINNED row,
    // which never moves outside its own pin (a pin is evidence about ONE origin; only `_repin`'s proof
    // may). The pin is read FRESH: a relay re-learn re-adopts it under the SAME key, writing above. Never a phone-ingress winner.
    const pinRow = _rows(deps).find((row) => (row.instanceId || row.instance_id) === machine.instanceId) || machine;
    const rowPin = (pinRow.lanTls && pinRow.lanTls.fingerprint) || '';
    const urlMoved = probe.ok && !S.reach.isReachRow(machine) && S._trimUrl(machine.url) !== probe.url
      && !machineUrlIsPhoneIngress(probe.url) && !(rowPin && !pinFor(probe.url, pinRow));
    // The SAME identity-proved manifest also carries the machine's own LAN
    // pin AND its peer block (`{memberKey, relayOrigins}`). Both are persisted
    // through this same owner write when valid and different from the stored value, at most once per
    // machine per 10 min — including the case the url did NOT move, where today nothing at all was
    // written (gaps found later: neither the pin nor the peer block the manifest publishes was ever
    // persisted). An absent/invalid block (`null`) is simply not offered, so the store's CASE guard
    // keeps the stored value; a manifest whose id is not this machine's never reaches here (`probe.ok`).
    const observedLanTls = probe.ok ? _normalizeObservedLanTls(probe.lanTls) : null;
    const observedPeer = probe.ok ? _normalizeObservedPeer(probe.peer) : null;
    // SET a member key on a row that has none, or refresh the origins of the key it
    // holds — never replace a DIFFERENT stored key. The ONE shared rule is lib/machine-peer-key-fill.js.
    const peerOffered = peerKeyFill(machine.peer && machine.peer.memberKey, observedPeer);
    const pinMoved = _observedDiffers(observedLanTls, machine.lanTls, _normalizeObservedLanTls);
    const peerMoved = _observedDiffers(observedPeer, machine.peer, _normalizeObservedPeer);
    const pinDue = (pinMoved || peerMoved) && _lanPinWriteDue(machine.instanceId, now);
    // A PIN-ONLY write (the url did not move) must re-state the PERSISTED url
    // from the RAW row — NEVER `machine.url`, which a live link overlays with its loopback egress
    // (`http://127.0.0.1:<port>`): that ephemeral port is meaningless once the link drops, and
    // writing it would silently re-point the row. `upsertMachineRow` refuses a url-less write, so with
    // no raw url there is nothing safe to write — the pin-only write is skipped (never the pin lost:
    // the store's CASE guard keeps the stored pin, and a later sweep with a raw url offers it again).
    const persistedUrl = persistedUrlById.get(machine.instanceId) || '';
    // The peer OWNS its name — keep the LAST one an identity-proved manifest published
    // (the view's own ladder; `probe.host` is null on the peer-lane hello and reach legs, so no name).
    const observedName = probe.ok && probe.host
      ? S._string(probe.host.displayName || probe.host.hostname, 200)
      : '';
    const persistedName = persistedNameById.get(machine.instanceId) || '';
    const nameMoved = !!observedName && observedName !== persistedName;
    if (!probe.renamedFrom && (urlMoved || (pinDue && !urlMoved && !!persistedUrl) || (nameMoved && !!persistedUrl))) { // A row just RE-KEYED to its successor is written by the re-key itself — this dial-order/pin/name write would only re-create the OLD id, so it is skipped for this sweep (the successor row's own writes land on the next tick)
      const write = {
        instanceId: machine.instanceId,
        // The manifest name this probe read, else the persisted one — never `machine.displayName`
        // (the VIEW). The hub invents nothing: an empty observed name just restates the raw name.
        displayName: observedName || persistedName,
        url: urlMoved ? probe.url : persistedUrl,
        memdaUrl: machine.memdaUrl,
        enabled: machine.enabled ? 1 : 0,
      };
      if (observedLanTls) write.lanTls = observedLanTls;
      // Stage A: the peer block rides the same ONE write, marked `peerSource: 'manifest'`.
      if (peerOffered && peerMoved) write.peer = peerOffered;
      await S.dispatchOwnerMutation(deps.db, 'upsertMachineRow', [write, { peerSource: 'manifest' }], 'machine registry dial order');
      if (observedLanTls || peerMoved) _noteLanPinWrite(machine.instanceId, now);
      noteRegistryChanged();
    }
    // re-pin only on a verified member-key proof; the verdict rides the
    // probe result and, via `_transitionCause`, the ledger row the health walk writes.
    let probeOut = probe;
    if (!probe.ok && probe.code === PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH) {
      const lanKeyProof = await _repin(machine, probe, deps, now, persistedUrl, false);
      if (lanKeyProof) probeOut = { ...probe, lanKeyProof };
    }
    // A re-keyed row is the SUCCESSOR from here on — the health walk below writes its verdict under the NEW id, never the old one the row no longer names.
    return { machine: probeOut.renamedFrom ? { ...machine, instanceId: probeOut.instanceId } : machine, probe: probeOut, startedAt };
  }));
  const observed = probed.filter(Boolean);

  // The discard is PER PROBE
  // and by DETECTOR EVIDENCE — a probe that STARTED before the most recent resume ran across the
  // suspension, so its observation measured a hub that was not running. That probe alone is dropped
  // (no probe row, no ledger row, no miss count); every probe that began after the resume keeps its
  // verdict, however long it took. The stamp is asked for synchronously (`resumeStampNow` runs the
  // detector's own tick), which closes the wake race the old duration branch approximated — and no
  // probe bound is assumed anywhere, so one dark box can no longer void a whole sweep.
  const results = observed.filter((row) => !S.grace.probeSpannedResume(deps, row.startedAt));
  const discardedProbes = observed.length - results.length;

  // Only a sweep whose EVERY probe was dropped writes nothing at all: no probe row, no ledger
  // row, no miss count, and no `_lastSweep` verdict (that would be a fabricated observation). The next
  // sweep re-measures from the resume — including any success this sweep saw, which the immediate
  // tick re-reads within 3 s. A sweep that observed nothing (empty `observed`) is not this case.
  if (observed.length > 0 && results.length === 0) {
    return {
      ...S.grace.discardedSweepResult(S.plannedRestart, S.HEALTH_STATES),
      // The discard names itself — this branch left no trace until now.
      sweep: _sweepVerdict('discarded', deps, now, { enabled: allEnabled.length, scoped: enabled.length }),
    };
  }

  // Self-suspicion is ADVISORY: all boxes silent at once is most likely THIS host's network,
  // so the sweep says so — but the grace walk below still runs (see the function comment).
  const hubNetworkSuspect = results.length > 0 && results.every((row) => !row.probe.ok && row.probe.code === 'machine_unreachable');
  S._lastSweep = { hubNetworkSuspect, at: now, enabled: allEnabled.length, scoped: enabled.length }; // rate-limited

  const counts = S.plannedRestart.healthCounts(S.HEALTH_STATES);
  for (const { machine, probe } of results) {
    // Keep the served "LAN key not proven" state in step with THIS probe's verdict —
    // a mismatch names itself (and, via the walk, the owner Re-verify action), a success forgets it.
    // `noteLanKeyChanged` is STICKY for the SAME presented leaf (a throttled sweep attempts no proof and
    // must not wipe a verdict the card is showing); only a NEW presented key resets it. The verdict is
    // re-stated here only when THIS sweep actually attempted a proof and got one.
    if (probe.ok) {
      lanRepin.clearLanKeyProbe(machine.instanceId);
    } else if (probe.code === PEER_TRANSPORT_CODES.TLS_PIN_MISMATCH) {
      lanRepin.noteLanKeyChanged(machine.instanceId, { presentedSpki: probe.presentedSpki, url: probe.url });
      if (probe.lanKeyProof) lanRepin.noteLanKeyProof(machine.instanceId, probe.lanKeyProof);
    }
    let health;
    let detail = '';
    // "this attempt was silent, write nothing" — the TWO cases whose no-write
    // contract is load-bearing (set below). Everything else records the attempt even when the verdict
    // did not move, which is the fact the phone was missing.
    let quiet = false;
    // An open hold is the walk's FIRST branch — a planned restart is not a failure.
    const hold = S.plannedRestart.stepPlannedRestart(machine.instanceId, probe.ok, now, probe.incarnation); // The probe's own incarnation rides along, so a success from the ANNOUNCING process keeps the hold
    if (hold !== 'restarting' && (probe.ok || (detail = lqWiring.linkReachDetail(machine.instanceId, now)))) { // link-quality: an open link that delivered a frame within 45 s is reach — recorded as healthDetail 'link-inbound', never a miss. A `restarting` hold answer DROPS probe.ok's first branch (else the draining process would read the box back as reachable)
      health = 'reachable';
      S._missStreak.delete(machine.instanceId);
    } else if (hold === 'restarting') {
      // Inside the hold's grace: keep the verdict AND write nothing at all (not even a sample).
      health = 'restarting';
      detail = machine.healthDetail;
      quiet = true;
    } else if (probe.code === 'machine_manifest_invalid') {
      // Reachable-but-degraded: the box is up, so this is not a liveness miss either.
      health = 'unhealthy';
      detail = probe.error || 'manifest_invalid';
      S._missStreak.delete(machine.instanceId);
    } else {
      const misses = (S._missStreak.get(machine.instanceId) || 0) + 1;
      S._missStreak.set(machine.instanceId, misses);
      // The 60 s rule is measured FROM A RECORDED SUCCESS, and from the LAST RESUME when
      // there was one — the hours the hub spent asleep are not silence it observed.
      const silentMs = S.grace.effectiveSilentMs({ lastSeenAt: machine.storedLastSeenAt }, now, deps); // the silence clock is the PERSISTED `lastSeenAt`, never the view's live-link overlay — else a linked-but-dead box would look "seen now" for ever
      if (machine.storedLastSeenAt > 0 && silentMs >= UNREACHABLE_AFTER_MS) health = 'unreachable';
      // A machine the hub has NEVER seen answer has no measurable silence
      // (`effectiveSilentMs` is 0 by definition — "nothing was measured"), so the MISS COUNT is
      // the only evidence there is. Two consecutive failed attempts ARE an observed failure, and the
      // row says `unreachable` with the probe's own code as its detail instead of sitting at
      // `unknown` for ever, invisible on the phone. A row that HAS answered keeps the old rule:
      // 2 misses is `unknown` (Unknown != Dead), and only 60 s of silence is `unreachable`.
      // UNREACHABLE_AFTER_MS itself is unchanged.
      else if (misses >= UNKNOWN_AFTER_MISSES) health = machine.storedLastSeenAt > 0 ? 'unknown' : 'unreachable';
      // A persisted `restarting` row with NO hold (the hub itself restarted) is walked as if it
      // were `unknown` — this process heard no announcement, so the hold is not renewed by the row.
      else health = machine.storedHealth === 'restarting' ? 'unknown' : machine.storedHealth;
      // The detail describes the STANDING verdict: a first miss inside the grace window keeps
      // the previous health AND its detail (so a blip sweep writes nothing at all). A verdict that
      // DID move carries the probe's own outcome CODE, never a transport message.
      detail = health !== 'reachable' && S.identityChangeOf(probe) ? 'identity_changed' : (health === machine.storedHealth ? machine.healthDetail : (probe.code || probe.error || ''));
      // A blip: the FIRST miss on a row that has answered before, still inside every grace threshold.
      // Nothing was observed beyond "the network hiccupped", so this attempt is not recorded either
      // (tests/machine-registry-resume-grace.test.js, tests-integration/machine-registry.test.js
      // "a hub-side blip is absorbed by the grace thresholds").
      quiet = misses < UNKNOWN_AFTER_MISSES && silentMs < UNREACHABLE_AFTER_MS;
    }
    counts[S._string(health, 40)] = (counts[S._string(health, 40)] || 0) + 1;
    const next = {
      health,
      healthDetail: detail,
      lastSeenAt: probe.ok || probe.code === 'machine_manifest_invalid' || detail === 'link-inbound' ? now : machine.storedLastSeenAt,
      // The attempt stamp rides EVERY write — the hub clock it ran on and the
      // probe's own outcome code ('' for a success). A verdict that did not move is still an attempt
      // that happened, which is what /api/machines now reports.
      attemptAt: now,
      probeCode: probe.ok ? '' : S._string(probe.code, 120), ...(S.identityChangeOf(probe) ? { peer: { observedInstanceId: S.identityChangeOf(probe).observedInstanceId, observedAt: now } } : {}), // An identity change records WHICH id answered and WHEN (recordMachineProbe json_patches these keys under the row's memberKey)
    };
    const verdictMoved = next.health !== machine.storedHealth || next.healthDetail !== machine.healthDetail || next.lastSeenAt !== machine.storedLastSeenAt;
    // A probe that learned NOTHING writes nothing — the row already carries this exact attempt
    // stamp (the same hub clock, the same code), which is the normal case for a second read inside one
    // tick. Otherwise the attempt is a new fact and it is recorded even when the verdict stood still
    // ("we tried at T and it failed" is what the phone was missing).
    const attemptMoved = Number(machine.lastAttemptAt || 0) !== now
      || S._string(machine.lastProbeCode, 120) !== next.probeCode;
    if (!quiet && (verdictMoved || attemptMoved)) {
      await S.dispatchOwnerMutation(deps.db, 'recordMachineProbe', [machine.instanceId, next], 'machine registry probe');
      noteRegistryChanged();
    }
    // A REAL health change (never lastSeenAt/detail alone) appends one ledger row, fire-and-forget.
    // A row written after a hold expired is tagged — "the box announced, then stayed silent".
    // A transition this probe moved BECAUSE of a LAN pin mismatch
    // is tagged `lan-key-changed` ONCE per episode — the episode gate is the row's PREVIOUS probe code
    // (`_transitionCause`), so a mismatch spanning several verdict moves writes one such row, never one
    // per sweep.
    if (next.health !== machine.storedHealth) _recordHealthTransition(deps, machine.instanceId, machine.storedHealth, next.health, next.healthDetail, now, _transitionCause(machine, probe, hold));
  }

  // The box's CLI sign-in truth, refreshed on the SAME tick as its health — never on its own
  // timer. Only a box whose manifest probe just answered is asked: a box that did not answer tells
  // us nothing about its CLIs, so its stored entry is left exactly as it was (never blanked to
  // 'unknown', which would weaken a verdict we already hold). A refresh older than
  // AGENT_AUTH_REFRESH_MS (or a box never fetched) is re-read; anything fresher is reused.
  // The boxes' chains run concurrently (wall time = the slowest box, not the sum); the order WITHIN a box is unchanged, and one box's fault is REPORTed and abandoned for that box alone.
  const sweepBox = async ({ machine, probe }) => {
    if (!probe.ok) return;
    // A reach row answers the reach probe and nothing else — it records only WHICH url answered (kind 'reach', no fetch); it remembers the peer's identity-pinned advertised name.
    if (S.reach.isReachRow(machine)) { S.accessStatus.noteReachProbe(machine.instanceId, probe.url || machine.url, { now }); if (probe.advertisedName) S.reach.rememberDisplayName(machine.instanceId, probe.advertisedName); return; }
    const machineHeaders = headersFor(machine.instanceId), boxTimeoutMs = lqWiring.linkBudgetMs(machine.instanceId, timeoutMs, { rtts: 3, ceilingMs: 15_000 }); // low-connectivity: every sub-read's budget follows the box's RTO (floor = the sweep timeout)
    const url = probe.url || machine.url;
    const admitted = () => S.isAmbientTargetAllowed(machine.instanceId, deps.isAdmittedTarget); // re-read before EVERY dispatch below
    // The manifest we just read IS the machine's settings, host
    // identity and target-owned hub role. Cached here — the ONE place the hub learns them, on a read
    // whose identity the dial loop already verified — so /api/machines serves displayName/favorite/
    // hidden, os/arch/hostname, build.sha and the hub role/observation without a second fetch. A
    // probe that FAILED never reaches this line, so it keeps the previous blocks and their stamps.
    S.manifestCache.cacheHost(machine.instanceId, probe.host);
    S.manifestCache.cacheBuild(machine.instanceId, probe.build);
    S.manifestCache.cacheHub(machine.instanceId, probe.hub, now);
    // The LOCAL observation is still recorded; the TTL-gated peer status READ is skipped once admission is gone (`readJson: null` is machine-access-status's own "no peer read" input).
    await S.accessStatus.noteProbe(machine.instanceId, url, { readJson: admitted() ? _getJsonBox : null, fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders, row: machine, now }); // Record the URL that answered + one TTL-gated peer status read, same credential/hang guard; `row` rides it so a pinned LAN origin is read under its pin

    const previous = S._agentAuth.get(machine.instanceId);
    if (admitted() && (!previous || lqWiring.refreshDue(machine.instanceId, previous.checkedAt, now, AGENT_AUTH_REFRESH_MS))) {
      const probed = await _probeAgentAuth(url, { fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders, row: machine });
      S._agentAuth.set(machine.instanceId, { ...probed, checkedAt: now });
      // A sign-in CHANGE is registry news (a reader keeping a snapshot must re-read); a first read
      // or an identical re-read is not.
      if (previous && (previous.claude !== probed.claude || previous.codex !== probed.codex)) noteRegistryChanged();
    }

    // The box's OWN available-agents answer, on the SAME tick and under the SAME
    // per-instance 60 s stamp as the sign-in read — the New Session card and the machine row need to
    // know whether the box has the DeepSeek Harness BEFORE a create is dialled. A failed / 404 /
    // unparseable read keeps the last value: only an explicit answer moves it.
    const presenceEntry = S._agentPresence.get(machine.instanceId) || null;
    if (admitted() && (!presenceEntry || lqWiring.refreshDue(machine.instanceId, presenceEntry.checkedAt, now, AGENT_AUTH_REFRESH_MS))) {
      const read = await _probeAgentAvailability(url, { fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders, row: machine });
      if (read.state === 'block') _setAgentPresence(machine.instanceId, read.presence, now);
      // A failed / 404 / unparseable read KEEPS the last value and moves only the stamp, so a box
      // without this route is asked once a minute rather than on every tick. A FIRST failure stores
      // nothing at all — there is no previous value to keep, and "never read" is the honest answer.
      else if (presenceEntry) _setAgentPresence(machine.instanceId, presenceEntry.presence, now);
    }

    // The box's own skill inventory, on the SAME tick and under the SAME
    // per-instance 60 s stamp as the sign-in read — one pass over `results`, no timer of this
    // module's own, so a box-created skill shows up on the row within 60 s + one 15 s tick.
    const skillsEntry = S._skillInventory.get(machine.instanceId) || null;
    if (admitted() && (!skillsEntry || lqWiring.refreshDue(machine.instanceId, skillsEntry.checkedAt, now, AGENT_AUTH_REFRESH_MS))) {
      const inventory = await _probeSkillInventory(url, { fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders, row: machine });
      if (inventory) {
        const onBox = await _classifyInventory(inventory, { deps, now });
        // null = the hub could not read its OWN skills: keep what we hold (a build fault is not news
        // about the box), and move only the stamp so the next read waits its full 60 s.
        _setSkillInventory(machine.instanceId, onBox === null ? (skillsEntry ? skillsEntry.onBox : null) : onBox, now);
      } else if (skillsEntry) {
        // An older box (404) or a failed read: KEEP the last value, no error noise — and move the
        // stamp, so a box without this route is asked once a minute rather than on every tick.
        _setSkillInventory(machine.instanceId, skillsEntry.onBox, now);
      }
    }

    // The box's OWN model availability, on the SAME tick and under its own per-
    // instance ORIGIN_TTL_MS (10 min) stamp — the hub must not ask more often than the box would
    // re-probe. A failure keeps the last block (never blanked), and a 404 records that the box
    // predates the feature (models: null, the row renders exactly as today).
    const modelsEntry = S._machineModels.get(machine.instanceId) || null;
    if (admitted() && (!modelsEntry || now - modelsEntry.checkedAt >= S.MODELS_REFRESH_MS)) {
      const read = await _probeModelsAvailability(url, { fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders, row: machine });
      if (read.state === 'block') _setMachineModels(machine.instanceId, read.block, now);
      else if (read.state === 'null') _setMachineModels(machine.instanceId, null, now);
      else if (modelsEntry) _setMachineModels(machine.instanceId, modelsEntry.block, now);
    }

    // The box's own host sample, on the SAME tick and under the SAME per-instance 60 s
    // stamp as the sign-in read — one pass over `results`, no timer of this module's own. Asked ONLY
    // of a box that just answered (its stored entry keeps its FROZEN checkedAt otherwise).
    const statsEntry = S._hostStats.get(machine.instanceId);
    // A SEEDED entry is not a read, so it never delays the sweep's own read — the stamp
    // gate applies to entries this process really read (`seeded` is dropped on every write below).
    if (!admitted() || (statsEntry && !statsEntry.seeded && !lqWiring.refreshDue(machine.instanceId, statsEntry.attemptedAt || statsEntry.checkedAt, now, HOST_STATS_REFRESH_MS))) return;
    const sample = await _probeHostStats(url, { fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders, db: deps.db, instanceId: machine.instanceId, now, row: machine });
    // Two stamps: `attemptedAt` gates the 60 s refresh on every attempt; `checkedAt` moves ONLY when
    // a sample arrived. A failed stats read keeps the sample we hold AND its old checkedAt, so the
    // picker's "stats stale" (checkedAt older than 180 s) is driven by the stats read itself.
    S._hostStats.set(machine.instanceId, sample
      ? { sample, checkedAt: now, attemptedAt: now }
      : { sample: (statsEntry && statsEntry.sample) || null, checkedAt: (statsEntry && statsEntry.checkedAt) || 0, attemptedAt: now });
    // Reached only by an ADMITTED row that just answered, under the 60 s stats stamp — so its
    // ROTATION leg (unconditional for a pool member) runs on the PRODUCTION sweep too, which is what
    // closes the hub's window early; the ROSTER ADOPTION leg stays explicit-demand only. The
    // rule and both scopes are lib/machine-registry-rotation.js `rosterLeg`.
    await S.rotation.rosterLeg(machine, url, {
      deps, adoptRoster: scopedIds === null, fetchImpl, timeoutMs: boxTimeoutMs, peerHeaders: machineHeaders,
    });
  };
  await Promise.all(results.map(
    (row) => S.errorSink.bestEffortAsync('machine-registry-sweep-post-probe', () => sweepBox(row), null),
  ));

  return {
    ok: true,
    probed: results.length,
    // Every state in HEALTH_STATES, counted (the literal keys these replace dropped
    // 'restarting' the moment it was added).
    ...counts,
    hubNetworkSuspect,
    // The walk really ran — the verdict is the normal case and is never logged.
    // `discardedProbes` names how many probes the per-probe resume rule dropped (0 on a clean sweep).
    sweep: _sweepVerdict('probed', deps, now, { enabled: allEnabled.length, scoped: enabled.length, probed: results.length, discardedProbes }),
    results: results.map((row) => ({
      instanceId: row.machine.instanceId,
      url: row.machine.url,
      ok: !!row.probe.ok,
      ...(row.probe.ok ? {} : { error: row.probe.error }),
      ...(row.probe.lanKeyProof ? { lanKeyProof: row.probe.lanKeyProof } : {}),
    })),
  };
}

/**
 * Boot seeding ("seed-from-CTM_SYNC_PEERS"): every configured sync peer that is not
 * already registered becomes a DISABLED machines row — visible, never probed, so the user can
 * enable it in Settings → Machines. Env is a seed, never an authority: it never
 * auto-enables a machine.
 */
function seedMachinesFromSyncPeers(deps = {}) {
  // The peer list (or the parser) is INJECTED by the caller — lib/hosted-sync-worker.js passes
  // its own parsed peers. Requiring hosted-sync-worker from here would be a dependency cycle
  // (it requires this module for the probe ride), so this module never imports it.
  let peers = Array.isArray(deps.peers) ? deps.peers : [];
  if (!peers.length && typeof deps.parseSyncPeers === 'function') {
    try { peers = deps.parseSyncPeers(deps.env || process.env) || []; } catch { peers = []; } // expected: malformed CTM_SYNC_PEERS seeds nothing
  }
  if (!peers.length) return { seeded: 0, skipped: 0 };
  // No owner handle (unit tests, receiver-only boots) ⇒ nothing to seed; report the peers as
  // skipped rather than counting writes that never happened.
  if (!deps.db || typeof deps.db.upsertMachineRow !== 'function') return { seeded: 0, skipped: peers.length };
  const known = new Set();
  for (const row of _rows(deps).map((r) => _machineView(r))) {
    if (row.instanceId) known.add(row.instanceId);
    if (row.url) known.add(row.url);
  }
  let seeded = 0;
  let skipped = 0;
  for (const peer of peers) {
    const url = S._trimUrl(peer.url);
    if (!url) { skipped += 1; continue; }
    // Boot seeding is fire-and-forget by contract (a throw here would fail a boot), so a
    // phone-ingress peer is REFUSED rather than stored — counted in `skipped`, the existing
    // "configured but not written" bucket, which keeps the documented {seeded, skipped} shape.
    if (machineUrlIsPhoneIngress(url)) { skipped += 1; continue; }
    const instanceId = S._string(peer.instanceId, 160);
    if ((instanceId && known.has(instanceId)) || known.has(url)) { skipped += 1; continue; }
    const key = instanceId || `unpinned:${url}`;
    if (known.has(key)) { skipped += 1; continue; }
    // void: boot seeding is fire-and-forget by contract (a failed seed is a missing card the
    // next boot retries, surfaced via status().machineSeed) — never a boot failure.
    void S.dispatchOwnerMutation(deps.db, 'upsertMachineRow', [{
      instanceId: key,
      displayName: instanceId || S._hostLabel(url),
      url,
      memdaUrl: S._trimUrl(readFamilyField(peer, 'memdaUrl', 'memda_url')),
      enabled: 0,
    }], 'machine registry seed');
    known.add(key);
    known.add(url);
    seeded += 1;
  }
  if (seeded) noteRegistryChanged();
  return { seeded, skipped };
}

/** The machines section of /api/instance/sync-status (lib/instance-sync-status.js). */
function summarizeMachines(deps = {}) {
  // Built from HEALTH_STATES (lib/machine-planned-restart.js), so every state is a key.
  return S.plannedRestart.summarizeHealth(_rows(deps).map((row) => _machineView(row)), S.HEALTH_STATES, S._lastSweep.hubNetworkSuspect);
}


/** Test seam: the miss counters, the agent-auth/host-stats/manifest caches, the skills push state
 * and the skill inventory + hub-item cache, the sweep verdict, and the hub's cached
 * away-path read. */
function _resetMachineRegistryStateForTests() {
  S._missStreak.clear();
  S._agentAuth.clear();
  S._agentPresence.clear();
  S._hostStats.clear();
  S.manifestCache.reset();
  S._agentBundlePush.clear();
  S._skillInventory.clear();
  S._machineModels.clear();
  S._hubItemCache.clear();
  S._lastSweep = { hubNetworkSuspect: false, at: 0 };
  S._awayPathProxyExists = null;
  _lanPinWrittenAt.clear(); // The per-machine pin-write rate-limit stamp is module state too
  lanRepin._resetLanRepinForTests(); // The proof-attempt stamps and the not-proven state
  S.grace._resetSweepScopeStateForTests(); // The empty-scope alarm's rate-limit stamp is module state
  S.plannedRestart._resetPlannedRestartsForTests(); S.accessStatus._resetAccessStatusStateForTests();
}
exports.registryRevision = registryRevision;
exports.noteRegistryChanged = noteRegistryChanged;
exports._now = _now;
exports.manifestHostFor = manifestHostFor;
exports._peerHeadersFor = _peerHeadersFor;
exports._dialUrls = _dialUrls;
exports._isLocalOnlyHost = _isLocalOnlyHost;
exports.machineAwayReason = machineAwayReason;
exports._getJsonBox = _getJsonBox;
exports._probeManifest = _probeManifest;
exports._probeMachineManifest = _probeMachineManifest;
exports._probeHostStats = _probeHostStats;
exports._machinePool = _machinePool;
exports._selfInstanceId = _selfInstanceId;
exports._agentLoginState = _agentLoginState;
exports._probeAgentAuth = _probeAgentAuth;
exports._probeAgentAvailability = _probeAgentAvailability;
exports._dshPresenceFromBody = _dshPresenceFromBody;
exports._setAgentPresence = _setAgentPresence;
exports.recordAgentAuthObservation = recordAgentAuthObservation;
exports._probeSkillInventory = _probeSkillInventory;
exports._probeModelsAvailability = _probeModelsAvailability;
exports._modelsBlockFrom = _modelsBlockFrom;
exports._setMachineModels = _setMachineModels;
exports.modelsFor = modelsFor;
exports._hubItemsForPlatform = _hubItemsForPlatform;
exports._classifyInventory = _classifyInventory;
exports._setSkillInventory = _setSkillInventory;
exports._rows = _rows;
exports._machineView = _machineView;
exports.listMachines = listMachines;
exports.notePlannedRestart = notePlannedRestart;
exports.notePlannedRestartEnded = notePlannedRestartEnded;
exports.noteLinkHello = noteLinkHello;
exports.onHealthTransition = onHealthTransition;
exports.registerMachine = registerMachine;
exports.probeMachinesOnce = probeMachinesOnce;
exports.seedMachinesFromSyncPeers = seedMachinesFromSyncPeers;
exports.summarizeMachines = summarizeMachines;
exports.agentAuthFor = agentAuthFor;
exports.agentAvailabilityFor = agentAvailabilityFor;
exports._excludePluginsFor = _excludePluginsFor;
exports._pluginNamesFromItems = _pluginNamesFromItems;
exports._pluginsFromResult = _pluginsFromResult;
exports._pushTimingsOf = _pushTimingsOf;
exports._skillsView = _skillsView;
exports._skillsViewFrom = _skillsViewFrom;
exports._skillsChanged = _skillsChanged;
exports.agentBundlePushFor = agentBundlePushFor;
exports.recordAgentBundlePush = recordAgentBundlePush;
exports.hostStatsFor = hostStatsFor;
exports.invalidateHubItemCache = invalidateHubItemCache;
exports.markSkillInventoryStale = markSkillInventoryStale;
exports.forgetMachineModelRoutes = forgetMachineModelRoutes;
exports.markMachineModelsStale = markMachineModelsStale;
exports._resetMachineRegistryStateForTests = _resetMachineRegistryStateForTests;
// The pin-block normalizer and write-back predicate, exported as the same kind of
// test seam this module already exposes for its other internal readers.
exports._normalizeObservedLanTls = _normalizeObservedLanTls;
exports._lanPinDiffers = _lanPinDiffers;
