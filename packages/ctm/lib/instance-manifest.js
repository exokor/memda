'use strict';

const { buildRemoteAccessDescriptor } = require('./remote-access-descriptor');
// This machine's member identity and
// the flag that turns the advertisement off. Both are leaves — peer-identity adds node:crypto/fs and
// lib/data-dir, no I/O at require time, and its `ownRelayOrigins()` is sync by contract.
const { selfMemberKey, ownPeerAdvertisement } = require('./peer-identity');
const { peerDirectEnabled } = require('./peer-direct-flag');
// The member ENCRYPTION key the
// manifest publishes beside the Ed25519 memberKey — the ONE shared helper the roster self block also
// uses, so a hub reading either channel pins the same encKey.
const { selfEncFields } = require('./pool-enc-self');
// The two bounded observation normalizers the `hub` block shares with its reader, so
// the published block and a peer's read of it can never drift apart. It adds the third: the
// phone-origin fleet fact's ONE normalizer (lib/machine-manifest-blocks.js#normalizePhoneOriginFact).
// The fourth: this machine's own phone-URL READINESS normalizer
// (lib/machine-manifest-blocks.js#normalizePhoneUrlReadiness).
const { normalizeHubObservation, normalizeHubDataReadiness, normalizePhoneOriginFact, normalizePhoneUrlReadiness } = require('./machine-manifest-blocks');
// The ONE
// reader for "outbound-only is in force on this machine". A leaf (lib/env-flags.js + a lazy
// lib/machine-self.js), so it adds no load-time cycle; it never throws (an unreadable fact reads "not in
// force" — today's bytes).
const { outboundOnlyInForce } = require('./outbound-only');
// The "link-only" reach mark, shared with the dial lists and the roster self block so the three
// can never disagree about which rows name no inbound address.
const { LINK_ONLY_REACH } = require('./member-dial-candidates');

const DEFAULT_SCHEMA_VERSION = 1;

const INSTANCE_ROLES = new Set(['primary', 'mirror', 'edge', 'client']);
const EXECUTION_HOST_KINDS = new Set(['local', 'hosted', 'tunnel', 'edge', 'unknown']);
const DEPLOYMENT_MODES = new Set(['local', 'hosted', 'tunnel', 'container', 'kubernetes', 'fly', 'unknown']);
const SERVICE_MANAGERS = new Set(['self', 'launchd', 'systemd', 'docker', 'compose', 'kubernetes', 'fly', 'supervisor', 'unknown']);

function _string(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function _limitedString(value, fallback, maxLen = 160) {
  const s = _string(value);
  if (!s) return fallback;
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function _token(value, fallback) {
  const s = _string(value).replace(/[^a-zA-Z0-9_.:-]/g, '-').replace(/-+/g, '-');
  const trimmed = s.replace(/^-+|-+$/g, '');
  return trimmed ? trimmed.slice(0, 160) : fallback;
}

function _oneOf(value, allowed, fallback) {
  const s = _string(value).toLowerCase();
  return allowed.has(s) ? s : fallback;
}

function _truthy(value) {
  return ['1', 'true', 'yes', 'on'].includes(_string(value).toLowerCase());
}

function _falsey(value) {
  return ['0', 'false', 'no', 'off'].includes(_string(value).toLowerCase());
}

function _enabledByDefault(value) {
  return !_falsey(value);
}

function _maybeNumber(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// The additive
// `hub` block — the TARGET-OWNED role this machine publishes about itself. It is supplied by the
// caller as the cached role (`options.hubRole`, lib/hub-role.js's `currentHubRole()`), so this
// builder stays pure and never reads the DB. The deployment `role`/`primary` fields above keep their
// existing meaning: a reader of `hub` must never reinterpret them, and a legacy peer that publishes
// no `hub` block stays readable (`lib/machine-manifest-blocks.js#manifestHubBlock` returns null).
const HUB_MANIFEST_STATES = new Set(['unconfigured', 'promoting', 'ready', 'degraded', 'draining', 'box', 'failed']);
const HUB_MANIFEST_HISTORY_MODES = new Set(['existing', 'on-demand', 'offline']);
const HUB_MANIFEST_CAPABILITIES = Object.freeze(['hub-role-v1', 'catalog-interest-v1']);
// The fixed population bound is part of the protocol, never widened to fit the fleet.
const HUB_MANIFEST_MAX_COORDINATORS = 2;

/** Bounded, fail-closed normalization of the cached role into the published manifest block. */
function normalizeHubRoleBlock(cached) {
  const source = cached && typeof cached === 'object' ? cached : {};
  const revision = Number.isInteger(source.revision) && source.revision >= 0 ? source.revision : 0;
  const state = HUB_MANIFEST_STATES.has(String(source.state)) ? String(source.state) : 'unconfigured';
  const historyMode = HUB_MANIFEST_HISTORY_MODES.has(String(source.historyMode)) ? String(source.historyMode) : 'existing';
  // Validated on the ORIGINAL values (no trim/slice into another identity) and never truncated: a
  // list this build cannot accept reads as NO coordinators rather than as the first two of three.
  const coordinatorIds = _manifestCoordinatorIds(source.coordinatorIds);
  const enabled = source.enabled === true;
  const block = {
    configured: source.configured === true || enabled || revision > 0 || state !== 'unconfigured',
    enabled,
    revision,
    state,
    historyMode,
    capabilities: [...HUB_MANIFEST_CAPABILITIES],
    coordinatorIds,
  };
  // The two ADDITIVE, OPTIONAL observation fields. The server manifest seam
  // supplies them from the CACHED lifecycle/data snapshots; a box without them publishes the exact
  // legacy block shape (no key at all), and a supplied-but-unusable value reads as honest
  // not-ready/unknown — never as a guessed `ready`, and never with an actor, operation id, request
  // id, vector, payload or secret in it.
  if (source.observed !== undefined) block.observed = normalizeHubObservation(source.observed);
  if (source.data !== undefined) block.data = normalizeHubDataReadiness(source.data);
  // The phone-origin fleet fact — this box's own follow verdict, published
  // so every hub can render the coordinator's card. Additive and OPTIONAL like the two above: a caller
  // that supplies none publishes the exact previous block shape, and a value this build cannot read is
  // DROPPED rather than guessed. NOTE this block is built for EVERY manifest, including one whose hub
  // role is unconfigured or disabled (`normalizeHubRoleBlock` never returns null — see the test), so a
  // coordinator that has not yet been made a hub still publishes its phone-origin verdict.
  if (source.phoneOrigin !== undefined) {
    const fact = normalizePhoneOriginFact(source.phoneOrigin);
    if (fact) block.phoneOrigin = fact;
  }
  // This machine's phone-URL READINESS — "can this box hold the phone
  // URL?" (`{ready, reason, checkedAt}`: relay client enrolled, tunnel connected). Published so every
  // hub shows the standby's answer on its card AND the switch preflight can read it off the target
  // BEFORE the fence. Additive and OPTIONAL exactly like the three above: a caller that supplies none
  // publishes the previous block shape, and a value this build cannot read is DROPPED rather than
  // guessed.
  if (source.phoneOriginReadiness !== undefined) {
    const readiness = normalizePhoneUrlReadiness(source.phoneOriginReadiness);
    if (readiness) block.phoneOriginReadiness = readiness;
  }
  return block;
}

/** The hub coordinator ids, validated on their ORIGINAL values: no valid list reads as none. */
function _manifestCoordinatorIds(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > HUB_MANIFEST_MAX_COORDINATORS) return [];
  for (const id of raw) {
    if (typeof id !== 'string' || !id || id.length > 160 || /\s/.test(id)) return [];
  }
  if (new Set(raw).size !== raw.length) return [];
  return [...raw];
}

function _splitList(value) {
  return _string(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function _stringList(value) {
  if (Array.isArray(value)) return value.map((item) => _string(item)).filter(Boolean);
  return _splitList(value);
}

function _platform(options, env) {
  return _limitedString(options.platform || env.CTM_HOST_OS || process.platform || 'unknown', 'unknown');
}

function _deploymentMode(env, executionHostKind) {
  const explicit = env.CTM_DEPLOYMENT_MODE || env.CTM_HOSTING_MODE;
  if (explicit) return _oneOf(explicit, DEPLOYMENT_MODES, 'unknown');
  if (_truthy(env.CTM_HOSTED_PRIMARY)) return 'hosted';
  if (executionHostKind === 'hosted' || executionHostKind === 'tunnel') return executionHostKind;
  return 'local';
}

function _serviceManager(env) {
  const explicit = env.CTM_SERVICE_MANAGER || env.CTM_PROCESS_SUPERVISOR;
  if (explicit) return _oneOf(explicit, SERVICE_MANAGERS, 'unknown');
  if (_truthy(env.CTM_MANAGED_BY_LAUNCHD)) return 'launchd';
  return 'self';
}

function resolveInstanceId(options = {}) {
  const env = options.env || process.env;
  const explicit = _token(options.instanceId || env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG, '');
  if (explicit) return explicit;
  const hostname = _token(options.hostname || env.HOSTNAME || 'unknown-host', 'unknown-host');
  const port = _token(String(options.port || env.CTM_PORT || '3456'), '3456');
  const fallback = `ctm-${hostname}-${port}`;
  return _token('', fallback);
}

/**
 * This machine's additive
 * LAN TLS advertisement `{ fingerprint, spki?, urls }`, read from lib/lan-listener.js's live
 * listeners. The fingerprint must be the LAN leaf's lowercase 64-hex DER digest and the urls its https
 * dial addresses; anything else (or no listener at all) yields null, so an older reader sees the exact
 * earlier manifest. `spki` (the key pin that survives a
 * same-key re-issue) is the leaf's lowercase 64-hex SPKI digest, published ONLY when every contributing
 * listener agrees on it — a block that carried two different keys would pin nothing — and OMITTED
 * (never `''`) otherwise, so a legacy reader sees the exact earlier `{ fingerprint, urls }` shape.
 * A lazy require keeps node:https out of a manifest build that never advertises.
 */
function _lanTlsBlock() {
  let rows = [];
  try {
    rows = require('./lan-listener').currentLanListeners();
  } catch {
    return null; // expected: no LAN listener module in a bare harness — publish nothing rather than guess
  }
  const urls = [];
  let fingerprint = '';
  const spkis = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const fp = String((row && row.fingerprint) || '').trim();
    if (!/^[0-9a-f]{64}$/.test(fp)) continue;
    fingerprint = fp;
    const key = String((row && row.spki) || '').trim().toLowerCase();
    if (/^[0-9a-f]{64}$/.test(key)) spkis.add(key);
    const url = String((row && row.url) || '').trim();
    if (/^https:\/\//i.test(url) && !urls.includes(url)) urls.push(url);
  }
  if (!fingerprint || !urls.length) return null;
  // `spki` rides only when EVERY listener that contributes one agrees — a single distinct value.
  const spki = spkis.size === 1 ? [...spkis][0] : '';
  return { fingerprint, ...(spki ? { spki } : {}), urls };
}

/**
 * This machine's additive peer
 * advertisement `{ memberKey, relayOrigins }` — the Ed25519 public key a peer pins and the
 * https relay origins candidates are tried in. Omitted (null) when CTM_PEER_DIRECT=0 and when
 * no key is available, so a machine with no identity publishes exactly the earlier manifest rather
 * than a block with nothing in it. Never throws.
 *
 * The block is built by
 * `ownPeerAdvertisement()`, so it ALSO carries the self-probe stamp `relayVerified` beside the
 * advertised origins — and omits that key entirely until a probe has landed, so an un-enrolled or
 * not-yet-probed box still publishes today's exact bytes.
 *
 * The block ALSO carries this
 * machine's `encKey` + `encKeySig` (the SAME `selfEncFields()` the roster self block uses), so the
 * manifest is the channel the hub learns the member's encryption key from. Both are omitted when the
 * machine has no encryption identity, so a box without one publishes its earlier bytes exactly.
 */
function _peerBlock(env) {
  if (!peerDirectEnabled(env)) return null;
  const memberKey = selfMemberKey();
  if (!memberKey) return null;
  return { memberKey, ...(selfEncFields() || {}), ...ownPeerAdvertisement() };
}

function buildInstanceManifest(options = {}) {
  const env = options.env || process.env;
  const hostname = _limitedString(options.hostname || env.HOSTNAME, 'unknown-host');
  const host = _limitedString(options.host || env.CTM_HOST, '127.0.0.1');
  const port = _maybeNumber(options.port || env.CTM_PORT) || 3456;
  const memdaPort = _maybeNumber(options.memdaPort || env.MEMDA_PORT) || (port + 1);
  const configDir = _limitedString(options.configDir || env.CTM_DATA_DIR, '');
  const memdaDataDir = _limitedString(env.MEMDA_DATA_DIR || options.memdaDataDir || configDir, configDir);
  const role = _oneOf(env.CTM_INSTANCE_ROLE, INSTANCE_ROLES, 'primary');
  const executionHostKind = _oneOf(
    env.CTM_EXECUTION_HOST_KIND || env.CTM_EXECUTION_KIND,
    EXECUTION_HOST_KINDS,
    'local'
  );
  // machine-owned settings, passed IN through `options.machineSelf` (lib/machine-self.js's cache) so
  // the builder stays pure and never reads the DB. A non-empty displayName overrides the env/default
  // name; favorite/hidden ride the manifest as booleans so every primary reads the same values.
  const machineSelf = options.machineSelf && typeof options.machineSelf === 'object' ? options.machineSelf : null;
  const selfDisplayName = _limitedString(machineSelf && machineSelf.displayName, '');
  // A cache that has not been READ yet (`loaded === false`,
  // lib/machine-self.js) is not an unnamed machine — it is a machine whose name this build cannot know
  // yet. Substituting the hostname there publishes a hostname-derived id ("MYHOST01") that is not
  // the machine's name, and the 30 s identity memos (lib/self-identity-memo.js, server/init/03.js)
  // then hold it for the whole TTL after the cache is populated. Name it nothing instead; a cache that
  // HAS loaded with no name still keeps the hostname default below (the multi-box rule).
  const machineSelfUnread = !!machineSelf && machineSelf.loaded === false;
  // The unset default is the box's hostname (mDNS `.local` dropped), never a relative label: a hub
  // shows this name on every remote session's chip, and a literal "Local CTM" from each box made
  // every pooled machine read as this one.
  const hostLabel = hostname === 'unknown-host' ? 'Local CTM' : hostname.replace(/\.local$/i, '');
  const displayName = selfDisplayName || (machineSelfUnread ? '' : _limitedString(
    env.CTM_EXECUTION_HOST_DISPLAY_NAME || env.CTM_INSTANCE_DISPLAY_NAME,
    executionHostKind === 'hosted' ? hostname : hostLabel
  ));
  const deploymentMode = _deploymentMode(env, executionHostKind);
  const serviceManager = _serviceManager(env);
  const memdaStatus = options.memdaStatus || {};
  const identity = options.identity && typeof options.identity === 'object' ? options.identity : null;
  const ctmUptime = _maybeNumber(options.uptimeSeconds);
  const bindPolicy = options.bindPolicy && typeof options.bindPolicy === 'object'
    ? {
      requested: _limitedString(options.bindPolicy.requested, host),
      effective: _limitedString(options.bindPolicy.effective, host),
      accepted: options.bindPolicy.accepted !== false,
      rejectedReason: _limitedString(options.bindPolicy.rejectedReason, ''),
      rejectedMessage: _limitedString(options.bindPolicy.rejectedMessage, ''),
      allowedDirectBinds: _stringList(options.bindPolicy.allowedDirectBinds || []),
      recommendedExposure: _limitedString(options.bindPolicy.recommendedExposure, ''),
    }
    : {
      requested: host,
      effective: host,
      accepted: true,
      rejectedReason: '',
      rejectedMessage: '',
      allowedDirectBinds: ['loopback', 'tailscale'],
      recommendedExposure: 'loopback-plus-tailscale-serve',
    };
  const backupStatus = options.backupStatus && typeof options.backupStatus === 'object'
    ? options.backupStatus
    : null;

  const manifest = {
    ok: true,
    schemaVersion: DEFAULT_SCHEMA_VERSION,
    instanceId: resolveInstanceId({ env, hostname, port, instanceId: options.instanceId }),
    build: {
      version: _limitedString(options.build?.version || env.CTM_VERSION, ''),
      sha: _limitedString(options.build?.sha || env.CTM_BUILD_SHA || env.GIT_SHA, ''),
      builtAt: _limitedString(options.build?.builtAt || env.CTM_BUILD_AT, ''),
      release: _limitedString(options.build?.release || env.CTM_RELEASE_ID || env.CTM_RELEASE, ''),
    },
    role,
    primary: role === 'primary',
    // Additive — the persisted hub role, supplied by the server manifest seam as the
    // cached value. Never derived from `role`, never a DB read on the manifest/ETag path.
    hub: normalizeHubRoleBlock(options.hubRole),
    identity: identity ? {
      instanceId: _limitedString(identity.instanceId || identity.instance_id, ''),
      hostFingerprint: _limitedString(identity.hostFingerprint || identity.host_fingerprint, ''),
      identityFilePath: _limitedString(identity.identityFilePath || identity.identity_file_path, ''),
      cloneDetected: identity.cloneDetected === true || identity.clone_detected === true,
      cloneReason: _limitedString(identity.cloneReason || identity.clone_reason, ''),
      priorInstanceId: _limitedString(identity.priorInstanceId || identity.prior_instance_id, ''),
      lineage: identity.lineage || null,
    } : null,
    executionHost: {
      kind: executionHostKind,
      displayName,
      // Machine-owned booleans. `favorite` is the picker star; `hidden` is "hide from
      // picker". NEVER `pinned` — that word already means the identity pin (lib/machine-registry.js).
      favorite: !!(machineSelf && machineSelf.favorite),
      hidden: !!(machineSelf && machineSelf.hidden),
      // The explicit owner-set fact "this machine accepts
      // no inbound connections from other machines or the internet". Explicit, never derived from
      // topology. It blocks nothing by itself.
      outboundOnly: !!(machineSelf && machineSelf.outboundOnly),
      // While outbound-only is in force this machine is LINK-ONLY — it exposes no
      // inbound address, so a peer that learns of it here must never dial its (stale) pins. The mark is
      // ADDITIVE and CONDITIONAL: with the fact off the key is absent, so the manifest is byte-for-byte
      // today's. (The dial lists read this mark too — lib/member-dial-candidates.js `linkOnlyRow`.)
      ...(outboundOnlyInForce() ? { reach: LINK_ONLY_REACH } : {}),
      hostname,
      os: _platform(options, env),
      // Machine pool: os/arch name the box in the picker search and the Machines card.
      arch: _limitedString(options.arch || process.arch || '', ''),
      hostLabel: _limitedString(env.CTM_SERVER_HOST_LABEL || env.CTM_HOST_LABEL, ''),
      bindHost: host,
      publicOrigin: _limitedString(
        env.CTM_CANONICAL_PUBLIC_ORIGIN
          || env.CTM_STABLE_PUBLIC_ORIGIN
          || env.CTM_PUBLIC_ORIGIN
          || env.CTM_EXTERNAL_ORIGIN,
        ''
      ),
      allowedOrigins: _stringList(options.allowedOrigins),
    },
    network: {
      bindPolicy,
    },
    deployment: {
      mode: deploymentMode,
      hostedPrimary: deploymentMode === 'hosted' || _truthy(env.CTM_HOSTED_PRIMARY),
      serviceManager,
      ctmServiceName: _limitedString(env.CTM_SERVICE_NAME, ''),
      memdaServiceName: _limitedString(env.MEMDA_SERVICE_NAME, ''),
      logsUrl: _limitedString(env.CTM_LOGS_URL, ''),
      serviceManagerStatusUrl: _limitedString(env.CTM_SERVICE_MANAGER_STATUS_URL, ''),
      backup: {
        configured: backupStatus ? !!backupStatus.configured : _truthy(env.CTM_BACKUP_ENABLED),
        enabled: backupStatus ? !!backupStatus.enabled : _truthy(env.CTM_BACKUP_ENABLED),
        status: backupStatus ? _limitedString(backupStatus.status, '') : '',
        target: backupStatus ? _limitedString(backupStatus.target, '') : _limitedString(env.CTM_BACKUP_TARGET, ''),
        backupDir: backupStatus ? _limitedString(backupStatus.backupDir, '') : _limitedString(env.CTM_BACKUP_DIR, ''),
        latest: backupStatus ? (backupStatus.latest || null) : null,
        litestream: backupStatus ? (backupStatus.litestream || null) : null,
        restoreDrill: backupStatus ? (backupStatus.restoreDrill || null) : null,
        lastStatus: backupStatus ? _limitedString(backupStatus.status, '') : null,
      },
    },
    ctm: {
      running: true,
      pid: _maybeNumber(options.pid || process.pid),
      processRole: _limitedString(env.CTM_PROCESS_ROLE, 'ctm-server'),
      port,
      dataDir: configDir,
      dbBackend: _limitedString(env.CTM_DB_BACKEND, 'sqlite'),
      uptime: ctmUptime,
    },
    memda: {
      running: !!memdaStatus.running,
      pid: memdaStatus.pid || null,
      port: memdaPort,
      dataDir: memdaDataDir,
      dbBackend: _limitedString(env.MEMDA_DB_BACKEND, 'sqlite'),
      mcpReady: memdaStatus.mcpReady || null,
      code: memdaStatus.code || null,
      error: memdaStatus.error || null,
    },
    capabilities: {
      terminalPty: _enabledByDefault(env.CTM_TERMINAL_PTY),
      sessionHostProcess: env.CTM_SESSION_HOST_PROCESS !== '0',
      sessionHostPool: _truthy(env.CTM_SESSION_HOST_POOL),
      memdaProxy: _enabledByDefault(env.CTM_MEMDA_PROXY),
      remoteClientAuth: true,
      localEdge: _truthy(env.CTM_LOCAL_EDGE_ENABLED),
      localMacosBridge: _truthy(env.CTM_LOCAL_MACOS_BRIDGE_ENABLED || env.CTM_LOCAL_EDGE_ENABLED),
      stateSync: _truthy(env.CTM_STATE_SYNC_ENABLED),
      remoteSubmissionLedger: _truthy(env.CTM_REMOTE_SUBMISSION_LEDGER),
      workspaceMounts: _stringList(env.CTM_WORKSPACE_MOUNTS),
    },
    sync: {
      mode: _limitedString(env.CTM_SYNC_MODE, 'none'),
      peerInstanceId: _limitedString(env.CTM_SYNC_PEER_INSTANCE_ID, ''),
      lastInboundSeq: null,
      lastOutboundSeq: null,
    },
    configuration: {
      clientProfiles: {
        owner: 'client',
        selectedBeforeInstanceConnect: true,
      },
      instance: {
        owner: 'primary',
        dataDir: configDir,
      },
      workspaceBindings: {
        owner: 'primary',
        enabled: _truthy(env.CTM_WORKSPACE_BINDINGS_ENABLED),
      },
    },
    compatibility: {
      additive: true,
      defaultRole: 'primary',
      defaultExecutionHostKind: 'local',
      legacyLocalhostDefault: host === '127.0.0.1' || host === 'localhost',
    },
  };
  manifest.remoteAccess = buildRemoteAccessDescriptor({
    ...(options.remoteAccessSnapshots || {}),
    manifest,
  });
  return _withOptionalPeerBlocks(manifest, env);
}

/**
 * The manifest's additive, OPTIONAL peer blocks, each present only when it has content:
 *  - `lanTls` — only while this machine runs a LAN listener, so a peer reading
 *    our manifest over an authenticated channel can persist the pin;
 *  - `peer` — while CTM_PEER_DIRECT is on and
 *    this machine has a member key, so a peer reading it over an already-authenticated channel can
 *    pin the key.
 */
function _withOptionalPeerBlocks(manifest, env) {
  // A LINK-ONLY machine advertises NO LAN TLS pin either — it runs no listener to
  // pin, and a peer must not be handed a LAN address to dial. Conditional, so the fact off publishes
  // exactly today's block.
  const lanTls = outboundOnlyInForce() ? null : _lanTlsBlock();
  if (lanTls) manifest.lanTls = lanTls;
  const peer = _peerBlock(env);
  if (peer) manifest.peer = peer;
  return manifest;
}

module.exports = {
  buildInstanceManifest,
  resolveInstanceId,
  normalizeHubRoleBlock,
};
