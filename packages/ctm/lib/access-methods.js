'use strict';

// The READ-ONLY descriptor behind GET /api/access-methods.
//
// buildAccessMethods(deps) reports every access method that applies to THIS box, in a fixed order, as
// rows of the shape. It is PURE given its deps: every reader is injected, so a unit test drives
// the whole descriptor with fakes. Nothing here writes a file, runs a write verb, or reads a raw
// address onto the payload — `source.where` is always a CLASS string and hosts are reported as
// `loopback|tailnet|other` classes, never literals.
//
// Rules the shape encodes:
//   A method that cannot be read is `state:'unknown'` with a reason — it never disappears;
//   `exposes.audience` is a property of the method and `exposes.sentence` a fixed string
//        (prefixed "When on, " whenever the row is not `on`);
//   outbound-only BLOCKS (never erases), non-loopback — they read
//        `state:'blocked', blockedBy:'outbound_only'` and cannot be switched while it is in force;
//   `apply` is static per method (only `tailnet_bind` is `restart`) and `pendingRestart` is computed;
//   `conflicts[]` names disagreeing sources without fixing them;
//   CTM touches only what it owns or what the owner pointed it at (the launchctl/plutil/Tailscale
//        read adapters live in lib/access-methods/).
//
// The write side (preview/apply/confirm/rollback) is lib/access-methods-apply.js, not this file.

const path = require('node:path');
const { isLoopbackHost, isTailscaleIPv4, isTailscaleIPv6 } = require('./transport-security');
const launchAgents = require('./access-methods/launch-agents');
const { createTailscaleProbe, TAILSCALE_PROBE_TIMEOUT_MS } = require('./access-methods/tailscale-probe');

// The fixed row order (`ssh_forward:*` rows insert where `ssh_forward` sits, before `tailscale_serve`).
const ACCESS_METHOD_ORDER = Object.freeze([
  'outbound_only', 'pool_links', 'tailnet_bind', 'lan_listener', 'mdns', 'relay', 'dev_tunnel',
  'ssh_forward', 'tailscale_serve',
]);
// The self-revert deadline (the write side arms it; exported here so the client and the write side share one constant).
const ACCESS_REVERT_MS = 120_000;
const TAILSCALE_CACHE_MS = 30_000;
const MAX_CHANGES = 20;

// The fixed copy. `sentence` is the ON form; the OFF form prefixes "When on, " + lowercase-first.
const COPY = Object.freeze({
  outbound_only: { label: 'Outbound-only', audience: 'pool_links', apply: 'live', sentence: 'This box opens no listener. Pool members reach it only through connections it dials out.' },
  pool_links: { label: 'Pool links', audience: 'pool_links', apply: 'live', sentence: 'Connections this box opened to N pool members. Only pool members can use them.' },
  tailnet_bind: { label: 'Tailnet address', audience: 'tailnet', apply: 'restart', sentence: "Any device on your tailnet can open this box's dashboard (it still asks for sign-in)." },
  lan_listener: { label: 'Local network', audience: 'lan', apply: 'live', sentence: 'Pool members on the same Wi-Fi or LAN can connect directly. Others are refused.' },
  mdns: { label: 'Announce on local network', audience: 'lan', apply: 'live', sentence: "Devices on the same network can see this box's name and port." },
  relay: { label: 'Relay', audience: 'internet', apply: 'live', sentence: 'Anyone with the relay address can reach the sign-in page; only you can sign in.' },
  dev_tunnel: { label: 'Dev tunnel', audience: 'internet', apply: 'live', sentence: "The dashboard is reachable through the tunnel provider, limited by the tunnel's access policy." },
  ssh_forward: { label: 'Forward to <peer>', audience: 'this_machine', apply: 'live', sentence: 'Opens local ports on this box that lead to <peer>. Nothing on the network can use them.' },
  tailscale_serve: { label: 'Tailscale serve / funnel', audience: 'tailnet', apply: 'live', sentence: 'Set in Tailscale, not CTM. Serve shares with your tailnet; funnel shares with the internet.' },
});

// The fixed two-mode copy. `lan` is the normal mode; `away` is outbound-only. Both restart
// lines are identical ("Switching to this mode needs a restart of CTM on this box.").
const MODE_COPY = Object.freeze({
  lan: {
    label: 'On my home network (LAN): connect both ways',
    exposes: 'Other pool boxes on the same network can open this box, and this box can open them. If you turned them on, the tailnet address, relay and tunnels also work (see Advanced).',
    restart: 'Switching to this mode needs a restart of CTM on this box.',
  },
  away: {
    label: 'Away from home: outbound only (no tunnel)',
    exposes: 'This box opens no door to anyone. It only dials out to the pool, and the pool reaches it through those connections. The tailnet address, local network, announce, relay and tunnels are all off.',
    restart: 'Switching to this mode needs a restart of CTM on this box.',
  },
});
// The fixed mode order (the card renders them in this order).
const MODE_ORDER = Object.freeze(['lan', 'away']);

// Reason enum — the closed set of "why this row is not simply on/off".
const REASON = Object.freeze({
  outboundOnlyMachine: 'outbound_only_machine',
  notSetUp: 'not_set_up',
  tailscaleCliUnavailable: 'tailscale_cli_unavailable',
  platformUnsupported: 'platform_unsupported',
  managedOutsideCtm: 'managed_outside_ctm',
  relaySwitchInSettings: 'relay_switch_in_settings',
  linkDown: 'link_down',
  readFailed: 'read_failed',
});

const RELAY_PLUGIN_ID = 'relay';

function lcFirst(text) {
  const value = String(text || '');
  return value ? value.charAt(0).toLowerCase() + value.slice(1) : value;
}

/** Loopback | tailnet (100.64.0.0/10 or fd7a:115c:a1e0::/48) | other — never a literal. */
function classOfHost(host) {
  const value = String(host || '').trim();
  if (!value) return 'loopback';
  if (isLoopbackHost(value)) return 'loopback';
  if (isTailscaleIPv4(value) || isTailscaleIPv6(value)) return 'tailnet';
  return 'other';
}

function safe(fn, fallback) {
  try {
    return fn();
  } catch {
    return fallback; // expected: an unreadable source is its safe default, never a failed descriptor
  }
}

async function safeAsync(fn, fallback) {
  try {
    return await fn();
  } catch {
    return fallback; // expected: an unreadable source is its safe default, never a failed descriptor
  }
}

/** The sentence pair for a row: the ON form, or "When on, " + lowercase-first for anything else. */
function sentenceFor(id, state, substitutes) {
  let on = COPY[id].sentence;
  for (const [token, value] of Object.entries(substitutes || {})) on = on.split(token).join(value);
  return state === 'on' ? on : `When on, ${lcFirst(on)}`;
}

function labelFor(id, substitutes) {
  let label = COPY[id].label;
  for (const [token, value] of Object.entries(substitutes || {})) label = label.split(token).join(value);
  return label;
}

function makeRow(id, overrides) {
  const base = COPY[id];
  return {
    // The copy is keyed by the METHOD (`ssh_forward`); the row id may be the per-forward
    // `ssh_forward:<label>`, so an override wins when present.
    id: overrides.id || id,
    label: overrides.label || base.label,
    kind: overrides.kind || 'switch',
    state: overrides.state,
    reason: overrides.reason || null,
    blockedBy: overrides.blockedBy || null,
    changeable: overrides.changeable !== false,
    exposes: { audience: overrides.audience || base.audience, sentence: overrides.sentence },
    apply: overrides.apply || base.apply,
    pendingRestart: overrides.pendingRestart === true,
    source: overrides.source,
    detail: overrides.detail === undefined ? null : overrides.detail,
    lastChange: overrides.lastChange || null,
  };
}

/** The overrides an outbound-only-blocked row carries (blocked, not erased, and not switchable). */
function blocked() {
  return { state: 'blocked', blockedBy: 'outbound_only', changeable: false };
}

/**
 * @param {object} deps
 * @param {object} [deps.env] a KEY=value map (CTM_HOST, CTM_ALLOWED_ORIGINS) — default {}
 * @param {object} [deps.prefs] the store ({get, listChanges})
 * @param {() => boolean} [deps.outboundOnlyInForce]
 * @param {() => string} [deps.boundPrimaryHost] the host the PRIMARY socket is bound to
 * @param {() => boolean} [deps.outboundOnlyPendingRestart] server-config's restart-pending fact
 * @param {() => {serving:boolean}} [deps.lanSnapshot]
 * @param {() => boolean} [deps.lanEnabled] CTM_LAN_DIRECT
 * @param {() => boolean} [deps.mdnsEnabled] CTM_POOL_MDNS
 * @param {() => boolean} [deps.mdnsAdvertising] is the pref-gated advertiser live?
 * @param {() => Promise<object>} [deps.accessStatus]
 * @param {() => object|null} [deps.devTunnelState]
 * @param {{list:() => Promise<object[]>, loaded:(label:string)=>Promise<boolean>}} [deps.launchAgents]
 * @param {() => Promise<{serve:boolean,funnel:boolean}|null>} [deps.tailscaleServe]
 * @param {() => {inForce:boolean,links:object[],isolated:boolean}} [deps.linkStatus]
 * @param {(p:string)=>Promise<boolean>} [deps.fileExists]
 * @param {() => boolean} [deps.appliedOutboundShape] is the RUNNING process shaped
 *        outbound-only (its boot bound loopback under the policy)? false/absent reads as `lan`
 * @param {{lastPath:(o:string)=>object|null, directRecentlyFailed:(o:string)=>boolean}} [deps.peerPath]
 *        The off-LAN path table — the measured "dialled the coordinator over a tunnel"
 * @param {() => string} [deps.coordinatorOrigin] the coordinator origin the box dials
 * @param {() => Array<object>} [deps.lanAddresses] the private LAN IPv4s this host has
 * @param {string} [deps.platform]
 * @param {string} [deps.instanceId]
 * @param {() => number} [deps.now]
 * @returns {Promise<object>} the descriptor
 */
async function buildAccessMethods(deps = {}) {
  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  const platform = deps.platform || process.platform;
  const env = deps.env && typeof deps.env === 'object' ? deps.env : {};
  const prefs = deps.prefs || null;
  const prefOn = (id) => safe(() => (prefs && typeof prefs.get === 'function' ? prefs.get(id) !== false : true), true);
  const call = (name, fallback) => (typeof deps[name] === 'function' ? safe(deps[name], fallback) : fallback);
  const callAsync = (name, fallback) => (typeof deps[name] === 'function' ? safeAsync(deps[name], fallback) : fallback);

  const inForce = call('outboundOnlyInForce', false) === true;
  const boundHost = call('boundPrimaryHost', '');
  const boundClass = classOfHost(boundHost);
  const servedClass = classOfHost(env.CTM_HOST || boundHost || '127.0.0.1');
  const bindNonLoopback = boundClass !== 'loopback' || servedClass !== 'loopback';

  // --- changes / lastChange -----------------------------------------------------------------
  const changes = await callAsyncFrom(prefs, deps);
  const lastChangeOf = new Map();
  for (const change of changes) {
    if (!lastChangeOf.has(change.method)) lastChangeOf.set(change.method, { changeId: change.id, at: change.at });
  }
  const lastChange = (id) => lastChangeOf.get(id) || null;

  // --- pool links ---------------------------------------------------------------------
  const linkStatus = call('linkStatus', { inForce: false, links: [], isolated: false });
  const links = Array.isArray(linkStatus.links) ? linkStatus.links : [];
  const poolLinksDetail = { links: links.map((row) => ({ peerId: String(row.peerId || ''), state: String(row.state || 'no_url'), since: Number(row.since) || 0 })) };

  // --- relay from the access-status snapshot ------------------------------------------
  const status = await callAsync('accessStatus', null);
  const relayMethod = status && Array.isArray(status.methods) ? status.methods.find((m) => m && m.pluginId === RELAY_PLUGIN_ID) : null;
  const relayReadFailed = !relayMethod;

  // --- dev tunnel ---------------------------------------------------------------------
  const devTunnelRaw = call('devTunnelState', null);
  const hasTunnel = !!(devTunnelRaw && typeof devTunnelRaw === 'object' && String(devTunnelRaw.tunnel_id || '').trim());
  const devTunnelUp = hasTunnel && devTunnelRaw.desired_running === true;

  // --- ssh forwards -------------------------------------------------------------------
  const sshRows = await buildSshRows(deps, platform);

  // --- tailscale serve/funnel ---------------------------------------------------------
  const tailscale = await callAsync('tailscaleServe', null);

  const rows = [];

  // outbound-only (the switch itself — never blocked).
  {
    const state = inForce ? 'on' : 'off';
    rows.push(makeRow('outbound_only', {
      state,
      sentence: sentenceFor('outbound_only', state),
      pendingRestart: call('outboundOnlyPendingRestart', false) === true,
      source: { kind: 'db', where: 'machine_self row' },
      lastChange: lastChange('outbound_only'),
    }));
  }

  // Pool links (info — nothing to switch).
  {
    const state = links.length > 0 ? 'on' : 'off';
    rows.push(makeRow('pool_links', {
      kind: 'info',
      changeable: false,
      state,
      sentence: sentenceFor('pool_links', state, { N: String(links.length) }),
      source: { kind: 'derived', where: 'pool roster' },
      detail: poolLinksDetail,
      lastChange: lastChange('pool_links'),
    }));
  }

  // Tailnet bind (restart-gated; blocked while outbound-only forces loopback).
  {
    const state = boundClass === 'loopback' ? 'off' : 'on';
    const blockedBy = inForce && bindNonLoopback;
    rows.push(makeRow('tailnet_bind', {
      state: blockedBy ? 'blocked' : state,
      ...(blockedBy ? blocked() : {}),
      reason: blockedBy ? REASON.outboundOnlyMachine : null,
      sentence: sentenceFor('tailnet_bind', blockedBy ? 'off' : state),
      pendingRestart: servedClass !== boundClass,
      source: { kind: 'env', where: 'served .env (CTM_HOST)' },
      detail: { servedClass, boundClass },
      lastChange: lastChange('tailnet_bind'),
    }));
  }

  // LAN listener (live).
  {
    const serving = call('lanSnapshot', { serving: false });
    const enabled = call('lanEnabled', true) === true && prefOn('lan_listener');
    const on = enabled && !!(serving && serving.serving);
    rows.push(makeRow('lan_listener', {
      state: inForce ? 'blocked' : (on ? 'on' : 'off'),
      ...(inForce ? blocked() : {}),
      reason: inForce ? REASON.outboundOnlyMachine : null,
      sentence: sentenceFor('lan_listener', inForce ? 'off' : (on ? 'on' : 'off')),
      source: { kind: 'env_flag', where: 'env flag CTM_LAN_DIRECT + per-box preference' },
      detail: { serving: !!(serving && serving.serving) },
      lastChange: lastChange('lan_listener'),
    }));
  }

  // mDNS advertisement (live).
  {
    const advertising = call('mdnsAdvertising', false) === true;
    const enabled = call('mdnsEnabled', true) === true && prefOn('mdns');
    const on = enabled && advertising;
    rows.push(makeRow('mdns', {
      state: inForce ? 'blocked' : (on ? 'on' : 'off'),
      ...(inForce ? blocked() : {}),
      reason: inForce ? REASON.outboundOnlyMachine : null,
      sentence: sentenceFor('mdns', inForce ? 'off' : (on ? 'on' : 'off')),
      source: { kind: 'env_flag', where: 'env flag CTM_POOL_MDNS + per-box preference' },
      detail: { advertising },
      lastChange: lastChange('mdns'),
    }));
  }

  // Relay (from the access-status snapshot).
  {
    const on = !relayReadFailed && relayMethod.enabled === true && relayMethod.availability === 'available';
    rows.push(makeRow('relay', {
      state: inForce ? 'blocked' : (relayReadFailed ? 'unknown' : (on ? 'on' : 'off')),
      ...(inForce ? blocked() : {}),
      reason: inForce ? REASON.outboundOnlyMachine : (relayReadFailed ? REASON.readFailed : null),
      sentence: sentenceFor('relay', on && !inForce ? 'on' : 'off'),
      source: { kind: 'plugin', where: 'relay plugin policy' },
      detail: relayReadFailed ? null : { availability: relayMethod.availability, enabled: relayMethod.enabled === true, origin: relayMethod.origin || null },
      lastChange: lastChange('relay'),
    }));
  }

  // Dev tunnel (managed state file).
  {
    const state = devTunnelUp ? 'on' : 'off';
    rows.push(makeRow('dev_tunnel', {
      state: inForce ? 'blocked' : state,
      ...(inForce ? blocked() : {}),
      changeable: hasTunnel && !inForce,
      reason: inForce ? REASON.outboundOnlyMachine : (!hasTunnel ? REASON.notSetUp : null),
      // A blocked row reads as off — its sentence is the "When on, " form, like every non-on row.
      sentence: sentenceFor('dev_tunnel', inForce ? 'off' : state),
      source: { kind: 'file', where: 'dev-tunnel state file' },
      detail: hasTunnel ? { desiredRunning: devTunnelUp } : null,
      lastChange: lastChange('dev_tunnel'),
    }));
  }

  // Ssh forwards (darwin only; omitted set + no rows elsewhere).
  for (const row of sshRows) {
    rows.push(makeRow('ssh_forward', {
      ...row,
      label: labelFor('ssh_forward', { '<peer>': row.peerLabel || 'peer' }),
      sentence: sentenceFor('ssh_forward', row.state, { '<peer>': row.peerLabel || 'peer' }),
      source: { kind: 'launchagent', where: `LaunchAgent ${row.sshLabel}` },
      lastChange: lastChange(row.id),
    }));
  }

  // Tailscale serve/funnel (info — read only, set in Tailscale).
  {
    const unavailable = tailscale === null;
    const on = !unavailable && (tailscale.serve === true || tailscale.funnel === true);
    rows.push(makeRow('tailscale_serve', {
      kind: 'info',
      changeable: false,
      state: unavailable ? 'unknown' : (on ? 'on' : 'off'),
      reason: unavailable ? REASON.tailscaleCliUnavailable : null,
      audience: tailscale && tailscale.funnel ? 'internet' : 'tailnet',
      sentence: sentenceFor('tailscale_serve', on ? 'on' : 'off'),
      source: { kind: 'external', where: 'Tailscale (outside CTM)' },
      detail: unavailable ? null : { serve: tailscale.serve === true, funnel: tailscale.funnel === true },
      lastChange: lastChange('tailscale_serve'),
    }));
  }

  const conflicts = await buildConflicts({ deps, env, inForce, links, rows });

  // --- mode --------------------------------------------------------------
  // Stored = away iff the fact is in force. Applied = what the RUNNING process is
  // shaped as (the boot bind), so a live fact flip reads pending until the next restart.
  const storedMode = inForce ? 'away' : 'lan';
  const appliedAway = call('appliedOutboundShape', false) === true;
  const appliedMode = appliedAway ? 'away' : 'lan';
  const modePending = storedMode !== appliedMode;
  const mode = {
    stored: storedMode,
    applied: appliedMode,
    pending: modePending,
    // Switching modes always needs a restart; "restartRequired" is true exactly while the
    // stored mode has not yet taken effect (stored ≠ applied), mirroring the pending flag.
    restartRequired: modePending,
  };
  const modeOptions = MODE_ORDER.map((id) => ({
    id,
    label: MODE_COPY[id].label,
    exposes: MODE_COPY[id].exposes,
    restart: MODE_COPY[id].restart,
    current: id === storedMode,
  }));

  // --- offHomeLan -------------------------------------------------------------
  const offHomeLan = computeOffHomeLan(deps, now);

  return {
    schema: 1,
    instanceId: typeof deps.instanceId === 'string' ? deps.instanceId : '',
    checkedAt: now(),
    outboundOnly: inForce,
    mode,
    modeOptions,
    offHomeLan,
    methods: rows,
    conflicts,
    changes,
  };
}

/**
 * The off-home-LAN signal, measured (never applied). Primary: the peer-path table says the dial
 * to the coordinator is won by a TUNNEL (`via:…`) while its direct (LAN) dial failed recently. Fallback:
 * this host has no private LAN IPv4 at all. Otherwise null. Every probe is inside try/catch
 * (via `safe`); a failing probe yields `signal: null`, never a throw.
 *
 * @returns {{signal:'coordinator_via_tunnel'|'no_private_lan_address'|null, checkedAt:number}}
 */
function computeOffHomeLan(deps, now) {
  const checkedAt = now();
  const peerPath = deps && deps.peerPath;
  const origin = String(safe(() => (typeof deps.coordinatorOrigin === 'function' ? deps.coordinatorOrigin() : ''), '') || '');
  if (origin && peerPath && typeof peerPath.lastPath === 'function') {
    const last = safe(() => peerPath.lastPath(origin), null);
    const onTunnel = !!(last && typeof last.path === 'string' && last.path.startsWith('via:'));
    if (onTunnel && typeof peerPath.directRecentlyFailed === 'function') {
      const directFailed = safe(() => peerPath.directRecentlyFailed(origin), false) === true;
      if (directFailed) return { signal: 'coordinator_via_tunnel', checkedAt };
    }
  }
  // Fallback: no private LAN address at all. A probe that THREW (null) is "unknown", not "no address",
  // so it yields signal null rather than a false suggestion.
  const lan = typeof deps.lanAddresses === 'function' ? safe(() => deps.lanAddresses(), null) : null;
  if (Array.isArray(lan) && lan.length === 0) return { signal: 'no_private_lan_address', checkedAt };
  return { signal: null, checkedAt };
}

/** The ledger page, or an empty list when no store/pref reader is wired. */
async function callAsyncFrom(prefs, deps) {
  if (deps && Array.isArray(deps.changes)) return deps.changes;
  if (!prefs || typeof prefs.listChanges !== 'function') return [];
  const rows = await safeAsync(() => prefs.listChanges(MAX_CHANGES), []);
  return Array.isArray(rows) ? rows : [];
}

/** Rows: one per switchable ssh plist, one `managed_outside_ctm` row per refused ssh plist. */
async function buildSshRows(deps, platform) {
  if (platform !== 'darwin') return [];
  if (!deps.launchAgents || typeof deps.launchAgents.list !== 'function') return [];
  const plists = await safeAsync(() => deps.launchAgents.list(), []);
  const rows = [];
  for (const plist of Array.isArray(plists) ? plists : []) {
    const verdict = launchAgents.classifySshPlist({ label: plist.label, args: plist.args });
    if (!verdict.candidate) continue;
    const loaded = typeof deps.launchAgents.loaded === 'function' && !plist.disabled
      ? await safeAsync(() => deps.launchAgents.loaded(plist.label), false)
      : false;
    rows.push({
      id: `ssh_forward:${plist.label}`,
      sshLabel: plist.label,
      state: loaded ? 'on' : 'off',
      changeable: verdict.changeable,
      reason: verdict.reason,
      detail: { forwards: verdict.forwards, peerLabel: verdict.peerLabel },
      peerLabel: verdict.peerLabel,
    });
  }
  return rows;
}

/** The three known disagreements, each produced only from the facts it names. */
async function buildConflicts({ deps, env, inForce, links, rows }) {
  const conflicts = [];

  // allowed_origin_without_tunnel: a *.devtunnels.ms origin is still allowed while the tunnel is off.
  const devTunnelRow = rows.find((row) => row.id === 'dev_tunnel');
  const tunnelOn = devTunnelRow && devTunnelRow.state === 'on';
  const origins = String(env.CTM_ALLOWED_ORIGINS || '').split(',');
  const tunnelOrigins = origins.filter((origin) => {
    try {
      return new URL(origin.trim()).hostname.endsWith('.devtunnels.ms');
    } catch {
      return false; // expected: a non-URL origin is not a dev-tunnel origin
    }
  });
  if (!tunnelOn && tunnelOrigins.length > 0) {
    conflicts.push({
      kind: 'allowed_origin_without_tunnel',
      methods: ['dev_tunnel'],
      text: `A dev-tunnel address is still allowed in CTM_ALLOWED_ORIGINS while the dev tunnel is off (${tunnelOrigins.length}).`,
    });
  }

  // ingress_socket_without_policy: the relay ingress socket exists while the relay policy is off.
  const relayOn = rows.find((row) => row.id === 'relay');
  const dataDir = typeof deps.dataDir === 'string' ? deps.dataDir : '';
  if (dataDir && typeof deps.fileExists === 'function' && !(relayOn && relayOn.state === 'on')) {
    const socketPath = path.join(dataDir, 'relay', 'ingress.sock');
    const exists = await safeAsync(() => deps.fileExists(socketPath), false);
    if (exists) {
      conflicts.push({
        kind: 'ingress_socket_without_policy',
        methods: ['relay'],
        text: 'The relay ingress socket exists on disk but the relay policy is off.',
      });
    }
  }

  // forward_superseded_by_link: an ssh forward is still up while outbound-only rides a live link.
  const sshUp = rows.filter((row) => row.id.startsWith('ssh_forward:') && row.state === 'on');
  const linked = links.some((row) => row && row.state === 'linked');
  if (inForce && linked && sshUp.length > 0) {
    conflicts.push({
      kind: 'forward_superseded_by_link',
      methods: sshUp.map((row) => row.id),
      text: `An ssh forward is still running while outbound-only is in force and ${links.length} pool link(s) are up.`,
    });
  }

  return conflicts;
}

/**
 * The coordinator origin this box dials, for the off-LAN path lookup. Derived the same
 * way lib/peer-path-boot.js derives its dial origins — the applied assignment's coordinator id, then
 * that row's https dial candidates — `''` when there is no coordinator or no row, so the signal
 * degrades to the no-address fallback rather than guessing. Never throws.
 *
 * @param {object} S the boot state
 * @returns {string} an `https:` origin, or ''
 */
function coordinatorOriginFor(S) {
  try {
    const configured = S && S.populationConfiguration && typeof S.populationConfiguration.currentPopulationConfiguration === 'function'
      ? S.populationConfiguration.currentPopulationConfiguration()
      : null;
    const assignment = configured && configured.configured === true ? configured.assignment : null;
    const ids = (assignment && assignment.coordinatorIds) || [];
    const coordinatorId = String((Array.isArray(ids) && ids[0]) || '');
    if (!coordinatorId) return '';
    const list = S && S.dbModule && typeof S.dbModule.listMachineRows === 'function' ? S.dbModule.listMachineRows() : [];
    const row = (Array.isArray(list) ? list : []).find((r) => String((r && r.instanceId) || '') === coordinatorId) || null;
    if (!row) return '';
    const { memberDialCandidates } = require('./member-dial-candidates');
    const candidates = memberDialCandidates(row) || [];
    const relay = candidates.find((c) => c && (c.kind === 'relay' || c.kind === 'alias'));
    return relay ? String(relay.url || '') : '';
  } catch {
    return ''; // expected: no population/registry wiring ⇒ no coordinator origin, never a failed descriptor
  }
}

/**
 * Wire the real readers against a boot state object (`S`). Every reader is lazy, so the
 * descriptor can be built before any of them has a value, and a missing wiring module degrades to the
 * row's safe default rather than throwing.
 */
function createDefaultAccessMethodDeps(S = {}) {
  const { getDataDir } = require('./data-dir');
  const dataDir = typeof S.CONFIG_DIR === 'string' ? S.CONFIG_DIR : safe(() => getDataDir(), '');
  const outboundOnly = require('./outbound-only');
  const serverConfig = require('./server-config');
  const machineSelf = S.machineSelf || require('./machine-self');
  const probe = createTailscaleProbe({ cacheMs: TAILSCALE_CACHE_MS });
  const launchReader = launchAgents.createLaunchAgentReader({});

  return {
    instanceId: safe(() => (S._instanceIdentityAccess && S._instanceIdentityAccess.getCachedInstanceId && S._instanceIdentityAccess.getCachedInstanceId()) || '', ''),
    dataDir,
    platform: process.platform,
    env: {
      CTM_HOST: serverConfig.CTM_HOST || '',
      CTM_ALLOWED_ORIGINS: serverConfig.CTM_ALLOWED_ORIGINS || '',
    },
    prefs: S.accessMethodPrefs || null,
    machineSelf,
    outboundOnlyInForce: () => outboundOnly.outboundOnlyInForce({ machineSelf }),
    boundPrimaryHost: () => serverConfig.HOST,
    outboundOnlyPendingRestart: () => serverConfig.outboundOnlyPendingRestart(outboundOnly.outboundOnlyInForce({ machineSelf })),
    // The RUNNING process is shaped away iff outbound-only was in force at BOOT
    // (server/init/06.js `S._outboundOnlyInForceAtBoot`). A live flip of the fact reads pending until
    // the next restart rebinds, which is exactly what the stored-vs-applied pair describes.
    appliedOutboundShape: () => safe(() => S._outboundOnlyInForceAtBoot === true, false),
    // The off-LAN path signal readers, the same measurements the off-LAN path work uses.
    peerPath: require('./peer-path'),
    coordinatorOrigin: () => safe(() => coordinatorOriginFor(S), ''),
    lanAddresses: () => safe(() => require('./lan-listener').listLanAddresses(require('node:os').networkInterfaces()), []),
    lanSnapshot: () => safe(() => (S._lanPairingWindow && S._lanPairingWindow.state()) || { serving: false }, { serving: false }),
    lanEnabled: () => safe(() => require('./lan-direct-flag').lanDirectEnabled(), true),
    mdnsEnabled: () => safe(() => require('./pool-discovery').mdnsEnabled(), true),
    mdnsAdvertising: () => safe(() => (S._lanJoinAdvertiser && S._lanJoinAdvertiser.isAdvertising()) === true, false),
    accessStatus: () => require('./machine-access-status').collectStatus({
      instanceId: safe(() => (S._instanceIdentityAccess && S._instanceIdentityAccess.getCachedInstanceId && S._instanceIdentityAccess.getCachedInstanceId()) || '', ''),
      dataDir,
    }),
    devTunnelState: () => safe(() => require('./microsoft-dev-tunnel-setup').loadManagedTunnelState({ configDir: dataDir }), null),
    launchAgents: launchReader,
    tailscaleServe: probe,
    linkStatus: () => safe(() => {
      const boot = require('./pool-uplink-boot');
      const inForce = outboundOnly.outboundOnlyInForce({ machineSelf });
      return boot.outboundLinkStatus({ inForce, uplink: boot.currentPoolUplink(), mesh: boot.currentPoolLinkMesh() });
    }, { inForce: false, links: [], isolated: false }),
    fileExists: async (p) => {
      try {
        await require('node:fs').promises.access(p);
        return true;
      } catch {
        return false; // expected: a missing socket/state file is "not there", never a failed read
      }
    },
    now: Date.now,
  };
}

module.exports = {
  buildAccessMethods,
  createDefaultAccessMethodDeps,
  ACCESS_METHOD_ORDER,
  ACCESS_REVERT_MS,
  TAILSCALE_PROBE_TIMEOUT_MS,
  classOfHost,
};
