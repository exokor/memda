'use strict';
const S = require('../state');
// The credential copy names
// the machine by its LABEL (`ownerNameOf`), never a bare id.
const { ownerNameOf } = require('../../machine-owner-label');
// The process-wide
// shutdown latch. A clean exit sets it before closeDb invalidates the instance-identity memo, so a
// dial that starts afterwards has no own id to sign with and is refused rather than sent unsigned.
const { shuttingDown } = require('../../shutdown-latch');
const DEFAULT_TIMEOUT_MS = 15000;
const CREATE_ACCEPTED_CEILING_MS = 120000;
const MACHINE_CREATE_UNCONFIRMED = 'machine_create_unconfirmed';
const PEER_CREDENTIAL_MISSING = 'peer_credential_missing';
const X_CTM_FORWARDED_BY = 'x-ctm-forwarded-by';
const PEER_LINK_HEADER = 'x-ctm-peer-link';
const PEER_LINK_CONTROL = 'control';
const PEER_LINK_VIEWER = 'viewer';
const CAPS_HEADER = 'x-ctm-caps';
const SESSIONS_DELTA_CAP = 'sessions-delta';
const GITHUB_ACCOUNT_FORWARD_FIELD = 'github_account_id';
const DSH_AGENT_KEY = 'dsh';
const BUNDLE_PLATFORM_UNKNOWN = 'agent_bundle_platform_unknown';
const BUNDLE_NO_CREDENTIAL = 'agent_bundle_push_no_credential';
const BUNDLE_PUSH_NETWORK = 'agent_bundle_push_network';



function _string(value, max = 1000) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function _trimUrl(url) {
  return _string(url, 1000).replace(/\/+$/, '');
}

// Lazy: a caller that only needs the pure filter (the unit test, the WS branch test) must never
// load db.js / the owner client.
function _productionDeps() {
  // The object is bound to a local first: `refreshCatalog`'s fresh-row reader closes over it, so the
  // registry/db handles below are the SAME ones the rest of the create path uses (an unbound literal
  // here left `deps` dangling — a ReferenceError the demand's `.catch` would have swallowed).
  const deps = {
    env: process.env,
    // The same handle server.js hands lib/api/machines.js: the DB-owner mutation Proxy, so the
    // registry read below is the one the routes use.
    db: require('../../../db-owner-client'),
    registry: require('../../machine-registry'),
    parseSyncPeers: require('../../hosted-sync-worker').parseSyncPeers,
    // The agent-skill push. Required lazily like everything else here so a
    // caller that only wants the pure filter never loads the bundle builder.
    pushAgentBundle: (machine, options) => require('../../agent-bundle/push').pushBundleToBox(machine, options),
    // The plugins this hub must NOT ship to a box. The list is per MACHINE and lives in
    // one hub-side JSON file (`<data dir>/agent-bundle-exclude-plugins.json`), read through
    // lib/agent-bundle/skill-transfer.js's in-memory cache — the same reader the Machines row and the
    // PUT route use, so the push and the UI can never disagree about what is excluded. `getDataDir()`
    // is required lazily like everything else here: a caller that only wants the pure filter must not
    // load the data-dir module.
    agentBundleExcludePlugins: async (instanceId) => {
      const skillTransfer = require('../../agent-bundle/skill-transfer');
      const dataDir = require('../../data-dir').getDataDir();
      await skillTransfer.loadExcludePlugins(dataDir);
      return skillTransfer.excludePluginsFor(dataDir, instanceId);
    },
    // the post-create catalog refresh, and the bounded OPEN DEMAND that
    // makes its ONE fire-and-forget attempt enough. The refresh runs once; if it resolves
    // `machine_unreachable`/`machine_unknown` (ordering A: the read landed before the box's uplink
    // went live), `lib/remote-machine-open-demand.js` records a single-use demand, re-checks once with
    // a FRESH registry read for that one machine, and is otherwise consumed by the box's NEXT live
    // route change — running `fetchCatalog` again through the unchanged gates. No new dial path: the
    // open still goes through `openLink` and its existing checks.
    refreshCatalog: (machineId) => {
      try {
        const catalog = require('../../remote-machine-catalog');
        require('../../remote-machine-open-demand').refreshAfterCreate(machineId, {
          // Pass-through AS IS: the post-create refresh gets an ID; the two demand legs get a FRESH row
          // object (so the catalog never answers from its stale 2 s snapshot). `fetchCatalog` accepts both.
          fetchCatalog: (target) => catalog.fetchCatalog(target),
          readRegistryRow: (id) => _freshRegistryRow(id, deps),
          log: console,
        });
      } catch { /* expected: a catalog or demand fault must never fail a create */ }
    },
  };
  return deps;
}

/**
 * The ONE registry read the open demand re-checks with — the FRESH row, bypassing the
 * catalog's 2 s snapshot (`lib/remote-machine-catalog/parts/02-last-good.js` `machineRows`), so a
 * route that went live between the refresh's read and the recording of the demand is not missed.
 * Never throws: a registry fault answers "no row", and the demand then waits for its route event.
 */
function _freshRegistryRow(machineId, deps = {}) {
  const id = _string(machineId, 160);
  if (!id) return null;
  try {
    const registry = deps.registry || require('../../machine-registry');
    if (!registry || typeof registry.listMachines !== 'function') return null;
    const listed = registry.listMachines({ db: deps.db }) || {};
    const machines = Array.isArray(listed.machines) ? listed.machines : [];
    return machines.find((machine) => _string(machine && machine.instanceId, 160) === id) || null;
  } catch {
    return null; // expected: a registry fault leaves the demand pending for the route-change leg
  }
}

function _deps(overrides) {
  return Object.assign({}, _productionDeps(), S._injected || {}, overrides || {});
}

/**
 * The forward: copy ONLY allowlisted own properties. Stripped ALWAYS (by construction, and
 * asserted by the allowlist test): `env`, `agentRole`, `workerRow`, every
 * PUBLIC_CREATE_INTERNAL_CONTROLS name, every underscore-prefixed name, and anything nobody
 * classified. `machine` is a routing field of the hub's own protocol and never crosses.
 */
function filterRemoteCreateForward(msg) {
  const out = {};
  if (!msg || typeof msg !== 'object') return out;
  for (const key of S.REMOTE_CREATE_FORWARD_ALLOWLIST) {
    if (key.startsWith('_')) continue; // defensive: no underscore name is on the list today
    if (!Object.prototype.hasOwnProperty.call(msg, key)) continue;
    out[key] = msg[key];
  }
  return out;
}

/**
 * The hub-side SHAPE check for the optional GitHub selector. It never inspects the destination's
 * store (that validation belongs to the box that owns the accounts) and it never rewrites or drops a
 * supplied value: an absent field is no error, and a present field that is not a canonical
 * lower-case UUID is `invalid_argument`.
 *
 * Dropping a malformed value would be the "fall back to unselected" bug this refuses: the owner
 * asked for ONE account, so a request the hub cannot even parse is refused rather than silently
 * spawned against the box's default.
 *
 * @returns {null|'invalid_argument'}
 */
function githubAccountForwardError(payload) {
  if (!payload || typeof payload !== 'object') return null;
  if (!Object.prototype.hasOwnProperty.call(payload, GITHUB_ACCOUNT_FORWARD_FIELD)) return null;
  return S.isCanonicalAccountId(payload[GITHUB_ACCOUNT_FORWARD_FIELD]) ? null : 'invalid_argument';
}

function remoteCreateAgentKey(payload) {
  // The DECLARED agentType goes through the canonical normalizer — the same read the box's own
  // create path makes of it — so an alias resolves to the agent the box will actually launch.
  const declared = S.normalizeAgentType(_string(payload && payload.agentType, 40));
  if (declared === 'claude' || declared === 'codex' || declared === DSH_AGENT_KEY) return declared;
  // The bare `cmd` is matched EXACTLY on its basename: the create path writes that bare token, and a
  // hub must not guess at a path/flag tokenization the box would do differently.
  const cmd = _string(payload && payload.cmd, 300);
  if (!cmd) return null;
  const base = cmd.split(/[\\/]/).pop().toLowerCase();
  return base === 'claude' || base === 'codex' || base === DSH_AGENT_KEY ? base : null;
}

/** The hub's own minted instance id, or '' when identity is not available yet. */
function _localInstanceId(deps) {
  if (typeof deps.localInstanceId === 'string') return _string(deps.localInstanceId, 160);
  try {
    const identity = require('../../instance-identity-access').getInstanceIdentity({ required: false });
    return _string(identity && identity.instanceId, 160);
  } catch {
    // expected: identity is not ready yet (pre-DB-open) — the caller then treats an explicitly
    // named machine as remote rather than silently running a foreign session on this host.
    return '';
  }
}

/**
 * Does this create name a REMOTE machine? `machine` absent, empty, or equal to this
 * process's own minted instance id takes the UNCHANGED local path. When the local id cannot be resolved yet, an explicitly named
 * machine is treated as remote — the honest failure (`machine_unreachable`) beats spawning a
 * session on the wrong host.
 */
function isRemoteMachineTarget(msg, deps = {}) {
  const machine = _string(msg && msg.machine, 160);
  if (!machine) return false;
  const d = _deps(deps);
  return machine !== _localInstanceId(d);
}

function _findMachine(machineId, deps) {
  const registry = deps.registry;
  if (!registry || typeof registry.listMachines !== 'function') return null;
  const listed = registry.listMachines({ db: deps.db }) || {};
  const machines = Array.isArray(listed.machines) ? listed.machines : [];
  return machines.find((row) => _string(row.instanceId, 160) === machineId) || null;
}

/**
 * Does the TARGET BOX say it does not have `agentKey`? This is the box's OWN
 * available-agents answer — the same read the New Session card disables the dsh card from — and it
 * is INJECTED (`deps.registry.agentAvailabilityFor(instanceId)`), exactly like the sign-in read
 * above and for the same reason: the verdict belongs to the box, and a host/test registry that does
 * not carry the read holds NO verdict.
 *
 * The failure direction: only an explicit "the box does not have it" refuses. A
 * missing provider, a non-object answer, a 404/shape the hub does not recognise, or an entry the
 * block does not carry all read `false` ("no verdict") and the create is dialled exactly as before —
 * the box's own create path is then the authority, and its failure is relayed verbatim.
 *
 * Accepted shapes (the hub must not care which one its registry serves):
 *   { agents: { dsh: { available: false, path: null } } }   - `/api/models/available-agents`, verbatim
 *   { dsh: false } | { dsh: true } | { dsh: { available: false } }
 *
 * @returns {boolean} true only for an explicit "this box does not have it".
 */
function _boxAgentMissing(d, row, agentKey) {
  const registry = d && d.registry;
  if (!registry || typeof registry.agentAvailabilityFor !== 'function') return false;
  let answer = null;
  try {
    answer = registry.agentAvailabilityFor(_string(row && row.instanceId, 160));
  } catch {
    return false; // REPORT: an unreadable verdict is "no verdict", never a refusal
  }
  if (!answer || typeof answer !== 'object') return false;
  const block = answer.agents && typeof answer.agents === 'object' ? answer.agents : answer;
  const detail = block[agentKey];
  if (detail === undefined || detail === null) return false;
  if (typeof detail === 'boolean') return detail === false;
  if (typeof detail === 'object') return detail.available === false;
  return false;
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
          if (_string(peerId, 160) && _string(token, 1000)) map.set(_string(peerId, 160), _string(token, 1000));
        }
        return map;
      }
    } catch {
      // expected: a malformed JSON map falls through to the `id=token` list form below
    }
  }
  for (const part of value.split(',')) {
    const [peerId, ...rest] = part.split('=');
    if (_string(peerId, 160) && _string(rest.join('='), 1000)) {
      map.set(_string(peerId, 160), _string(rest.join('='), 1000));
    }
  }
  return map;
}

/** The legacy env bearer: CTM_SYNC_PEER_TOKEN, or this host's entry in CTM_SYNC_PEER_TOKENS. */
function _envPeerToken(env, peerId) {
  const direct = _string(env.CTM_SYNC_PEER_TOKEN, 1000);
  if (direct) return direct;
  if (env.CTM_SYNC_PEER_TOKENS && peerId) return _string(_parsePeerTokenMap(env.CTM_SYNC_PEER_TOKENS).get(peerId), 1000);
  return '';
}

/** This process's MINTED instance id (falling back to the env tag) — the hop header's value. */
function _ownForwardId(env, deps) {
  return _localInstanceId(deps) || _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME || '', 160);
}

/**
 * The hub's OWN peer credential: `Authorization: Bearer <token>` +
 * `X-CTM-Sync-Peer: <peer id>` + `X-CTM-Forwarded-By: <own instanceId>`.
 *
 *   OUTBOUND: the shared pool token when this machine has a pool (lib/machine-pool.js), else
 *        the env CTM_SYNC_PEER_TOKEN(S) legacy fallback. The env shape and precedence are
 *        unchanged.
 *   …but a pool secret is sent ONLY to a machine that is IN the pool. A legacy env-token box
 *        that never joined would 401 a pool bearer, so once this hub has a pool, a non-member
 *        target is dialled with the env bearer instead. The choice is per TARGET: pass
 *        `deps.instanceId`. Precedence is
 *          pool  when hasPool() && isMember(instanceId) — never to a non-member: a box outside the
 *                pool cannot verify the secret, and lib/auth-context.js does not fall through on a
 *                `ctmpool1_` bearer it cannot verify, so sending it is both a refusal and a leak,
 *          env   when an env token is configured,
 *          null  otherwise.
 *   a dial that names NO target is never
 *        a MEMBER, so it takes the env leg — `deps.forceEnv` states that intent at the call site
 *        (POST /api/machines: add-by-URL probes a box whose identity, and therefore whose
 *        membership, is not known yet, and a never-joined box 401s the pool secret). A call site
 *        that really does need the shared secret for a target it cannot name passes
 *        `deps.forcePool: true`, which is the ONLY way back onto the pool leg without a target.
 *   EVERY result (pool or env) carries `X-CTM-Forwarded-By`. It is the one-hop guard's
 *        signal: a receiver that sees it and is asked to dial a THIRD machine refuses
 *        `machine_forward_loop`. The value is the sender's minted instance id (the same id the
 *        `machine` routing field uses), read through lib/instance-identity-access; it falls back to
 *        the env instance tag so a pre-boot dial still names the sender.
 *   the ENV leg's peer id
 *        falls back to the sender's minted instance id when the process env names none — a
 *        launchd/systemd hub has no shell `HOSTNAME`, and the box keys every peer-scoped route by
 *        this header (403 agent_bundle_peer_unidentified otherwise). An env-named id still wins.
 *   The PLANE is an explicit input — `deps.plane`, exactly `'sync'` or `'session'` — and the
 *        reach branch below fires ONLY for the exact string `'session'`. The reach link carries the
 *        session plane and nothing else (lib/machine-registry-reach.js:87-88: `/api/sync/manifest`
 *        over a link "would be a 403"), so a sync-plane request must present the pool/peer
 *        credential EVEN WHILE a live reach link exists for that target — that is the credential the
 *        box's sync-scope routes accept. The plane is never inferred from the target, the URL or the
 *        environment: only the caller knows which plane it dials on, so it must say so.
 *
 *        The DEFAULT — an ABSENT `plane` — keeps the previous behaviour (the reach branch may fire),
 *        and is chosen deliberately: the two failure modes weigh differently. A default that DROPS
 *        the branch silently breaks the reach feature for every session caller that has not been
 *        updated yet — the whole reverse-reach surface (a phone on B driving H through the link),
 *        and its failure is a refusal on a route whose only credential the grant can be. A default
 *        that KEEPS the branch preserves the sync-plane defect for a caller that forgets — which is
 *        the ALREADY-KNOWN state this gate exists to let call sites retire one at a time, and whose
 *        failure is the loud, greppable `reach_not_allowed`/`machine_forward_loop` class. So the
 *        legacy-compatible default is the non-regressing half, and the gate is the opt-out.
 *
 *        A plane that is neither `'session'` nor `'sync'` (a typo, a wrong type) is a caller fault
 *        and falls to the NON-GRANTING side: only the exact string `'session'` ever hands out a
 *        live grant, so a misspelled plane can never leak one.
 *
 * Returns null when NO credential is configured (then the caller reports peer_credential_missing).
 */
function buildPeerControlHeaders(env = process.env, deps = {}) {
  // No peer dial starts once a clean exit has begun — its key id would be empty (the identity
  // memo is invalidated by closeDb), and signing an empty one is exactly the false
  // successor. A caller reads null as `peer_credential_missing`, never a silent unsigned dial.
  if (shuttingDown()) return null;
  const forwardedBy = _ownForwardId(env, deps);
  // With no own instance id there is no key id this request could be signed under. A caller that
  // DESCRIBED the request it will send (method+path) ASKED to sign, so it fails loudly — the SAME
  // `PeerSignError('keyid_empty')` the signer itself raises — rather than sending an unsigned request;
  // its callers already map that to a named `peer_sign_failed` refusal. A caller that described nothing
  // gets `null`: the existing "no credential" branch, never an unsigned dial.
  if (!forwardedBy) {
    if (_string(deps.method, 16) && _string(deps.path, 4096)) {
      _warnPeerSignRefused('keyid_empty');
      throw new PeerSignError('keyid_empty');
    }
    return null;
  }
  // A LIVE reach link for this target wins over every peer credential
  // on the SESSION plane only (see above). B dials the linked machine THROUGH the link, presenting
  // the grant it was handed — and never `X-CTM-Sync-Peer`, because that header makes a receiver read
  // B as a sync peer rather than as a reaching machine (the link carries the session plane
  // only). Only the exact string `'session'` opts in; every other value is the sync plane.
  const plane = deps.plane === undefined || deps.plane === 'session' ? 'session' : 'sync';
  const reachTarget = _string(deps.instanceId, 160);
  const reach = plane === 'session' ? _liveReachLink(reachTarget) : null;
  if (reach) {
    return {
      Authorization: `Bearer ${reach.grantToken}`,
      'X-CTM-Forwarded-By': forwardedBy,
      'X-CTM-Reach-Actor': _string(deps.actor, 80) || 'machine',
    };
  }
  // An env-named id wins; else the minted instance id — a launchd/systemd hub has no shell HOSTNAME,
  // and the box keys every peer-scoped route by this header.
  const peerId = _string(env.CTM_INSTANCE_ID || env.CTM_INSTANCE_TAG || env.HOSTNAME || '', 160) || forwardedBy;
  const envToken = _envPeerToken(env, peerId); // The SAME id for the map lookup
  const poolToken = _poolToken();
  // the per-target decision. A named NON-member is dialled with the env bearer so a
  // legacy box keeps answering; a named member with the pool secret; and a dial that names no target
  // at all is not a member either, so it takes the env leg unless the caller opts back in explicitly
  // (`forcePool`) — never the pool secret by default, which would 401 an unpaired box.
  const target = _string(deps.instanceId, 160);
  const poolApplies = !!poolToken && !deps.forceEnv && (target ? _isPoolMember(target) : deps.forcePool === true);
  if (poolApplies) {
    return _signedPeerHeaders(env, deps, {
      Authorization: `Bearer ${poolToken}`,
      ...(forwardedBy ? { 'X-CTM-Sync-Peer': forwardedBy } : {}),
      'X-CTM-Forwarded-By': forwardedBy,
    }, forwardedBy);
  }
  if (!envToken) return null;
  return _signedPeerHeaders(env, deps, {
    Authorization: `Bearer ${envToken}`,
    ...(peerId ? { 'X-CTM-Sync-Peer': peerId } : {}),
    'X-CTM-Forwarded-By': forwardedBy,
  }, peerId);
}

/**
 * The ONE code a caller that ASKED to sign reports when no signature could be minted. `reason` names
 * WHY (`'keyid_empty'`, or the underlying error's `code`, else `'signer_threw'`) and `cause` is the
 * underlying error. lib/peer-sign.js states the contract this class enforces: "a caller that asked to
 * sign must never get an unsigned request back".
 */
class PeerSignError extends Error {
  constructor(reason, cause) {
    const detail = _string(reason, 120) || 'signer_threw';
    super(`peer_sign_failed: ${detail}`);
    this.name = 'PeerSignError';
    this.code = 'peer_sign_failed';
    this.reason = detail;
    if (cause !== undefined) this.cause = cause;
  }
}

// Reported ONCE per reason per process: a refused sign is one greppable line, not a flood (and never a
// token or a URL — those must not reach a log).
const _peerSignRefusedLogged = new Set();
function _warnPeerSignRefused(reason) {
  const key = _string(reason, 120) || 'signer_threw';
  if (_peerSignRefusedLogged.has(key)) return;
  _peerSignRefusedLogged.add(key);
  console.warn(`[peer-sign] refused to send unsigned: ${key} (a caller that asked to sign must never send an unsigned peer request)`);
}

/**
 * ADD the RFC 9421 Ed25519
 * signature headers (`content-digest`, `signature-input`, `signature`) to a peer-control request when
 * the caller states the request it will send (`deps.method` + `deps.path` + `deps.body`). The headers
 * are purely additive — an OLD receiver that does not know them ignores them and authenticates on the
 * pool bearer exactly as before, which is what lets pool
 * members upgrade one at a time. The `keyid` is the SENDER's instance id (the id the receiver's roster
 * keys on — lib/api/hub-bridge-peer.js already signs its own peer call with `keyid: selfId`), and the
 * callers pass the exact id this request also claims in `X-CTM-Sync-Peer` (`claimedId`) so that the
 * receiver's proven-vs-claimed comparison can never refuse the sender's own honest call.
 *
 * When the caller does not describe the request (no method/path) the headers are returned unchanged:
 * the signature covers `@method`/`@path`/`content-digest`, so a caller that cannot say what it sends
 * cannot be signed here — it must pass them, or sign at its own send site.
 *
 * A caller that carries a desktop-browser
 * owner credential passes `deps.ownerDevice` — the SAME value it puts on the wire as
 * `x-ctm-owner-device` — and the signer adds it as a fourth covered component, so the box can admit it
 * only when the signature proves it. Omitted (the default), the signature is the legacy three.
 */
function _signedPeerHeaders(env, deps, headers, claimedId) {
  const method = _string(deps.method, 16).toUpperCase();
  const path = _string(deps.path, 4096);
  if (!method || !path) return headers;
  // keyid === the id this very request claims in its own `X-CTM-Sync-Peer` header: the receiver's
  // pool-bearer branch refuses a CLAIMED id that differs from the PROVEN one (`peer_id_mismatch`),
  // so a signer whose keyid and claimed header disagree would be refused on its own honest call.
  // (The minted id is preferred for the claim; the env id is preferred for a legacy env dial.)
  const keyid = _string(claimedId, 160) || _ownForwardId(env, deps);
  // An EMPTY keyid is refused BEFORE `signRequest`, which would otherwise silently substitute the
  // base64 SPKI as keyid — a value no receiver roster can resolve (`401 peer_sig_unknown_key`).
  if (!keyid) {
    _warnPeerSignRefused('keyid_empty');
    throw new PeerSignError('keyid_empty');
  }
  let signed;
  try {
    const { signRequest } = require('../../peer-sign');
    signed = signRequest({
      method,
      path,
      body: deps.body === undefined || deps.body === null ? '' : deps.body,
      keyid,
      ownerDevice: _string(deps.ownerDevice, 512),
    });
  } catch (error) {
    // FAIL LOUDLY: the caller described the exact request, so an UNSIGNED send here is the defect this
    // class exists to prevent (the receiver would refuse it `relay_actor_untrusted … (unsigned)` with
    // no signal back to the sender). A caller that never asked to sign returned above, untouched.
    const reason = _string(error && error.code, 120) || 'signer_threw';
    _warnPeerSignRefused(reason);
    throw new PeerSignError(reason, error);
  }
  return { ...headers, ...signed };
}

/**
 * The LIVE reach link for `instanceId`, or null. lib/reach-links.js owns the map
 * (`instanceId -> {egressUrl, grantToken, linkId}`); it is required lazily so a caller that has no
 * link store (every H, and any pre-boot dial) pays nothing and never throws.
 */
function _liveReachLink(instanceId) {
  const id = _string(instanceId, 160);
  if (!id) return null;
  try {
    return require('../../reach-links').getLinkStore().live(id);
  } catch {
    return null; // expected: a machine with no reach-link store simply has no live link
  }
}

/** Is `instanceId` one of this pool's machines? Guarded so a leaf/test never loads the store. */
function _isPoolMember(instanceId) {
  try {
    const pool = require('../../machine-pool').getMachinePool();
    return !!(pool && typeof pool.isMember === 'function' && pool.isMember(instanceId));
  } catch {
    return false; // expected: machine-pool is a pure leaf; an unreadable store means "not a member"
  }
}

/** The loaded pool's outbound bearer, or '' — lazy + guarded so a unit test never loads the store. */
function _poolToken() {
  try {
    const pool = require('../../machine-pool').getMachinePool();
    return pool && pool.hasPool() ? _string(pool.token(), 1000) : '';
  } catch {
    return ''; // expected: machine-pool is a pure leaf; a load failure must never break a dial
  }
}

/**
 * The credential state, for surfaces that must SHOW the operator why
 * a box cannot be reached. It answers per TARGET when given one: 'pool' when THIS target is dialled
 * with the shared pool secret, 'env' when it is dialled with the legacy CTM_SYNC_PEER_TOKEN(S),
 * else 'missing'. The token VALUE is never returned, logged or derived from here — only which
 * credential class is in play. It is the same decision buildPeerControlHeaders makes, so a row's
 * word always matches the bearer that will actually be sent.
 */
function peerCredentialState(env = process.env, { instanceId, forceEnv, forcePool } = {}) {
  const deps = { instanceId, forceEnv, forcePool };
  return buildPeerControlHeaders(env, deps) ? _credentialClassOf(env, deps) : 'missing';
}

/**
 * which credential class buildPeerControlHeaders picks for `instanceId` — never the
 * value. It reads the SAME deps object (so the two can never disagree about the target or an
 * explicit forceEnv/forcePool).
 */
function _credentialClassOf(env, deps = {}) {
  const target = _string(deps.instanceId, 160);
  // A live reach link is its own credential class — the grant token, not pool/env.
  if (_liveReachLink(target)) return 'reach';
  const poolApplies = !!_poolToken() && !deps.forceEnv && (target ? _isPoolMember(target) : deps.forcePool === true);
  return poolApplies ? 'pool' : 'env';
}

/** The forwarded-by hop header on an inbound request, or '' (never throws on a bare ctx). */
function forwardedByOf(source) {
  const headers = (source && (source.headers || (source.ws && source.ws._ctmRequest && source.ws._ctmRequest.headers))) || {};
  return _string(headers[X_CTM_FORWARDED_BY] || '', 200);
}

/**
 * The operator-facing copy for PEER_CREDENTIAL_MISSING. Names the env var and BOTH
 * machines, because the credential must be the same on each side and is only read at process start.
 */
function peerCredentialMissingMessage(machineName) {
  return `Set the same CTM_SYNC_PEER_TOKEN on this machine and on ${machineName || 'the machine'}, then restart both`;
}

function _wsUrlFor(machineUrl) {
  const base = _trimUrl(machineUrl);
  if (!base) return '';
  try {
    const url = new URL(base);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${url.origin}/ws`;
  } catch {
    return '';
  }
}

/**
 * The machine row a dial resolves its TLS pin FROM, when the caller did
 * not hand one over as `deps.row`/`deps.machine`. Without this the persistent hub LINK
 * (lib/remote-machine-link.js) — which passes `{ ...d, instanceId }` and never a row — could never
 * resolve a pin, so every `wss:` dial to a private LAN host was refused by name
 * (`machine_tls_pin_missing`) even on a row that DID hold a valid `lanTls`: the live symptom
 * (`[remote-machine-link] link <L>: machine_tls_pin_missing`, several times a minute, while plain
 * HTTP and the probe sweep stayed healthy).
 *
 * `deps.machineRow(id, deps)` is the link's own resolver seam (the same one it uses at its own call
 * sites). A THROWING resolver is REPORTED and read as "no row" — a resolution fault must never be
 * laundered into a dial REFUSAL (that would blame the wire for a registry bug), and the dial itself
 * still runs exactly as it did before this seam existed.
 *
 * @returns {object|null} the row, or null when the caller has none for this dial
 */
function _dialRow(deps) {
  if (deps.row) return deps.row;
  if (deps.machine) return deps.machine;
  if (typeof deps.machineRow !== 'function' || !deps.instanceId) return null;
  try {
    return deps.machineRow(deps.instanceId, deps) || null;
  } catch (error) {
    // REPORT: the resolver is the caller's own registry read — its fault is not this dial's verdict.
    console.warn(`[remote-create] machineRow(${_string(deps.instanceId, 160)}) failed: ${_string(error && error.message, 200) || 'unknown error'}`); /* machine-id-ok: A-X — a diagnostic log line names the id on purpose; greps need it */
    return null;
  }
}

/**
 * The shared DIAL prologue — everything that must happen before a peer socket
 * exists: the ws/wss URL, the peer bearer, and the WebSocket constructor. Both the one-shot
 * create forward (sendRemoteCreate) and the persistent hub link (lib/remote-machine-link.js) start
 * here so the two lanes can never drift on auth or URL shape.
 *
 * @returns {{ok: true, url: string, headers: object, WebSocketImpl: Function, wsOptions: object}|{ok: false, code: string, error: string}}
 */
function preparePeerDial(machineUrl, deps = {}) {
  const url = _wsUrlFor(machineUrl);
  if (!url) return { ok: false, code: 'machine_unreachable', error: 'machine_url_invalid' };
  // `deps.instanceId` is the machine this dial is FOR, when the caller knows it. The dial
  // prologue is shared with the hub link lane, so the target must ride the deps rather than being
  // re-derived here.
  const headers = typeof deps.authHeaders === 'function'
    ? deps.authHeaders()
    : buildPeerControlHeaders(deps.env || process.env, { instanceId: deps.instanceId });
  // The credential is mandatory on EVERY leg, so a missing one is named as a configuration
  // error (with the machine's name in the copy when the caller knows it) instead of being folded
  // into `machine_unreachable`, which sends the operator hunting for a network fault.
  if (!headers) {
    return {
      ok: false,
      code: PEER_CREDENTIAL_MISSING,
      error: peerCredentialMissingMessage(ownerNameOf({ machineName: deps.machineName, instanceId: deps.instanceId })),
    };
  }
  // Only the DIALER knows this
  // socket crosses a machine boundary and in which role, so the role rides a request header —
  // `x-ctm-peer-link: control|viewer`. The receiver's deflate admission admits the offer for a
  // header-carrying local-looking upgrade, and its viewer links then opt out of the sessions
  // broadcast. Advisory only: it never changes auth, rules or scopes.
  // The CONTROL link also declares the `sessions-delta` capability, which the
  // box's fan-out reads per socket (lib/broadcast-serialize.js `_frameForClient`). It rides the same
  // header set as the role: one dial, one declaration. Viewer links carry the role only, so they stay
  // exactly as they are today apart from the (already-shipped) role header.
  // The header object is COPIED, never mutated: `deps.authHeaders()` is shared (a module constant in
  // several callers) and a baby-sitting mutation there would leak onto every later dial.
  const dialHeaders = deps.linkKind === PEER_LINK_CONTROL
    ? { ...headers, [PEER_LINK_HEADER]: deps.linkKind, [CAPS_HEADER]: SESSIONS_DELTA_CAP }
    : deps.linkKind === PEER_LINK_VIEWER
      ? { ...headers, [PEER_LINK_HEADER]: deps.linkKind }
      : headers;
  // The TLS options this dial must carry. A `wss:` dial to a
  // private LAN host is dialled ONLY against the row's pin (`deps.row` / `deps.machine`, or
  // the caller's own `deps.machineRow(instanceId, deps)` resolver, see `_dialRow`), a `ws:` one
  // is refused outright, and every other url is untouched. Resolved HERE, in the dial prologue,
  // because both socket lanes (this module's one-shot create forward and lib/remote-machine-link.js)
  // start here and a refusal must be a dial verdict, not a connect-time throw.
  let wsOptions = {};
  try {
    // `deps.remainingMs` — a caller's remaining budget, when it has one — bounds
    // the pinned connect phase (lib/peer-transport.js `connectBudgetMs`) instead of the fixed 10 s
    // idle ceiling. Absent ⇒ byte-for-byte the options of before.
    wsOptions = S.boundedPeerWsOptions(url, _dialRow(deps), deps.peerDialHandshakeMs, deps.remainingMs);
  } catch (error) {
    return { ok: false, code: _string(error && error.code, 80) || 'machine_unreachable', error: _string(error && error.message, 300) };
  }
  let WebSocketImpl = deps.WebSocket;
  if (!WebSocketImpl) {
    try {
      WebSocketImpl = require('ws').WebSocket;
    } catch (error) {
      return { ok: false, code: 'machine_unreachable', error: `ws_unavailable:${error?.message || error}` };
    }
  }
  return { ok: true, url, headers: dialHeaders, WebSocketImpl, wsOptions };
}

/**
 * The dial ORDER is load-bearing: the box's WS gate drops
 * a terminal-protocol message — `create` included — that arrives before a compatible `client-info`.
 * This is the one frame both lanes answer the box's `hello` with, so a browser-faithful handshake
 * can never be re-implemented slightly differently on a second lane.
 *
 * The viewer lane passes the
 * box `socketGeneration`s THIS hub already abandoned for that machine, so the box terminates those
 * abandoned sockets on this handshake (client-info precedes every attach). The field is added ONLY
 * when the list is non-empty: with nothing retired the frame is byte-identical to before, and an
 * older box ignores an unknown field either way (no flag, no version negotiation).
 */
function peerClientInfoFrame(hello, { supersedesSocketGenerations = [], relayInputLineage = '' } = {}) {
  const appVersion = (hello && hello.appVersion) || {};
  const lineage = typeof relayInputLineage === 'string' ? relayInputLineage.slice(0, 200) : '';
  const frame = {
    type: 'client-info',
    terminalProtocol: Number((hello && hello.terminalProtocol) || appVersion.terminalProtocol || 0),
    assetEpoch: String(appVersion.assetEpoch || ''),
    surface: 'machine-hub',
    // The hub's
    // peer identity is a hub viewer too, so it negotiates frame protocol v2 on its own behalf and
    // lib/remote-machine-link.js projects each `frame-v2` down per RECEIVING hub socket.
    // `relayInputLineage` is
    // added ONLY when the relay passed one (its input ledger is on) — the box keys its current-socket
    // gate on it, and a hub with the ledger off sends `{ frameContentV2: true }` byte-for-byte as before.
    terminalCapabilities: lineage ? { frameContentV2: true, relayInputLineage: lineage } : { frameContentV2: true },
  };
  if (Array.isArray(supersedesSocketGenerations) && supersedesSocketGenerations.length > 0) {
    frame.supersedesSocketGenerations = supersedesSocketGenerations.slice();
  }
  return frame;
}

/**
 * The four dial timings, all measured from the DIAL START and `-1` for a phase
 * that was never reached. fills `acceptedMs` in — it is the `create-accepted` frame's offset
 * — and it stays `-1` for every dial whose box never accepted, which is exactly the failed
 * phase A the line has to show.
 */
function _noTimings() {
  return { connectMs: -1, helloMs: -1, acceptedMs: -1, replyMs: -1 };
}

/**
 * One short-lived forward: connect, HELLO handshake, send the filtered create, wait for the
 * box's `created` (or `error`) frame, close. Never throws — the caller turns a failure into the
 * `machine_unreachable` (or box-error) frame.
 *
 * The wait is in TWO phases. Phase A (DEFAULT_TIMEOUT_MS, unchanged) runs
 * from the dial to the box's `create-accepted` — or straight through to `created`/`error`, which is
 * what an older box answers. A matching `create-accepted` ends phase A, calls `onAccepted` exactly
 * once and arms phase B (CREATE_ACCEPTED_CEILING_MS). After acceptance, silence, a socket close or a
 * socket error is `machine_create_unconfirmed` — the box owns the create from that moment and the hub
 * never cancels it, so NOTHING is sent to the box on any phase-B exit.
 *
 * @param {object} options
 * @param {string} options.machineUrl the box's registered url
 * @param {object} options.payload the -filtered create
 * @param {object} options.deps the dial deps (env/registry/authHeaders/WebSocket/timers…)
 * @param {number} [options.acceptedCeilingMs] phase B; also readable as `deps.acceptedCeilingMs`
 * @param {null|function} [options.onAccepted] called once with the accepted frame; also `deps.onAccepted`
 * @returns {Promise<{ok: true, frame: object, accepted: boolean, timings: object}
 *                  |{ok: false, code: string, error: string, accepted: boolean, timings: object}>}
 */
function sendRemoteCreate({ machineUrl, payload, deps, acceptedCeilingMs, onAccepted }) {
  return new Promise((resolve) => {
    const dial = preparePeerDial(machineUrl, deps);
    if (!dial.ok) return resolve({ ...dial, accepted: false, timings: _noTimings() });
    const { url, headers, WebSocketImpl } = dial;
    // The pin options of a private LAN dial ({} elsewhere), plus the direct-agent option
    // ({} with no active proxy) — see `wsDirectAgentOption`. the agent rides
    // ONLY a dial that carries no pin. MEASURED (node v25, ws 8.x — the sibling case is
    // lib/reach-dialer.js): node:http prefers an explicit `agent`'s own connection over the pinned
    // `options.createConnection`, and the pinned options set `rejectUnauthorized:false` (a self-signed
    // leaf is never verified by `checkServerIdentity`), so an agent here would silently disable the pin
    // and accept ANY leaf. A pinned dial needs no agent: its factory is a raw `tls.connect`, which the
    // env proxy never sees.
    const agentOption = dial.wsOptions && typeof dial.wsOptions.createConnection === 'function' ? {} : S.wsDirectAgentOption(url);
    const wsOptions = { ...(dial.wsOptions || {}), ...agentOption };
    const timeoutMs = Number(deps.timeoutMs || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS;
    // Phase B's ceiling and the acceptance hook. Both may ride the dial deps instead
    // the seam every other dial option already uses (`deps.timeoutMs`, `deps.setTimeoutFn`) — so a
    // caller that drives this through forwardRemoteCreate passes neither of them here.
    const ceilingMs = Number(acceptedCeilingMs || (deps && deps.acceptedCeilingMs) || CREATE_ACCEPTED_CEILING_MS) || CREATE_ACCEPTED_CEILING_MS;
    const acceptedHook = typeof onAccepted === 'function'
      ? onAccepted
      : (deps && typeof deps.onAccepted === 'function' ? deps.onAccepted : null);
    const setTimeoutFn = typeof deps.setTimeoutFn === 'function' ? deps.setTimeoutFn : setTimeout;
    const clearTimeoutFn = typeof deps.clearTimeoutFn === 'function' ? deps.clearTimeoutFn : clearTimeout;

    // The dial clock. `dialStartedAt` is the dial's own origin and every timing below
    // is an offset from it; a phase that never happened stays -1 (see _noTimings).
    const dialStartedAt = Date.now();
    let openedAt = -1;
    let helloAt = -1;
    let acceptedAt = -1;
    let replyAt = -1;
    const _since = (at) => (at < 0 ? -1 : at - dialStartedAt);
    const timings = () => ({
      connectMs: _since(openedAt),
      helloMs: _since(helloAt),
      acceptedMs: _since(acceptedAt), // The create-accepted offset, -1 when never accepted
      replyMs: _since(replyAt),
    });

    // The create idempotency key this dial is. A `create-accepted` naming any OTHER id
    // is not this create's acceptance (one box WS endpoint serves many clients) and must not end
    // phase A.
    const createId = _string(payload && payload.id, 200);

    let socket = null;
    let timer = null;
    let settled = false;
    let accepted = false;
    let sent = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeoutFn(timer);
      try { if (socket) socket.close(); } catch { /* expected: close on an already-dead socket */ }
      resolve({ ...result, accepted, timings: timings() });
    };
    // Only ever after client-info (see the dial-order note above): a create sent earlier is
    // dropped by the box's protocol gate and the forward would hang until the timeout.
    const sendCreate = () => {
      if (sent || settled) return;
      sent = true;
      try {
        socket.send(JSON.stringify({ type: 'create', ...payload }));
      } catch (error) {
        finish({ ok: false, code: 'machine_unreachable', error: `send_failed:${error?.message || error}` });
      }
    };

    try {
      // On a private LAN host the pin rides the dial (peerWsOptions) — the handshake proves
      // the peer's leaf fingerprint before the upgrade, and no other dial gains an option here.
      socket = new WebSocketImpl(url, { headers, ...wsOptions });
    } catch (error) {
      return resolve({ ok: false, code: 'machine_unreachable', error: `connect_failed:${error?.message || error}`, accepted: false, timings: _noTimings() });
    }

    // The connect phase is the socket's own 'open'. Nothing is SENT here (see the dial-order
    // note below) — the listener exists only to stamp connectMs, and an implementation that never
    // fires it leaves the phase at -1 rather than inventing a number.
    socket.on('open', () => { if (openedAt < 0) openedAt = Date.now(); });

    // Phase B. Its expiry ends the WAIT only — the box already owns the create and
    // runs it to completion, so nothing is sent to the box here.
    const armPhaseB = () => {
      timer = setTimeoutFn(() => {
        try { socket.terminate(); } catch { /* expected: the socket is already gone */ }
        finish({ ok: false, code: MACHINE_CREATE_UNCONFIRMED, error: 'accepted_then_timeout' });
      }, ceilingMs);
      if (timer && typeof timer.unref === 'function') timer.unref();
    };

    // Phase A: unchanged 15 s from the dial to the box's acceptance or its final reply.
    timer = setTimeoutFn(() => {
      try { socket.terminate(); } catch { /* expected: the socket is already gone */ }
      finish({ ok: false, code: 'machine_unreachable', error: 'timeout' });
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    // No create on 'open': the box has not said hello yet, so its protocol gate is not satisfied.
    socket.on('message', (raw) => {
      // Once this dial is settled nothing may cross to the box again — a frame arriving after
      // the phase-B timeout (a late hello, the box's eventual `created`) is dropped, never answered.
      if (settled) return;
      let frame = null;
      try {
        frame = JSON.parse(raw.toString());
      } catch {
        return; // expected: a non-JSON frame (the box's binary/other lanes) is not the reply
      }
      if (!frame || typeof frame !== 'object') return;
      // A REPLY is any frame that settles this dial (created / box error / the box's protocol
      // or auth verdict on the create). Timeout, socket error and close-before-reply are NOT replies,
      // so replyMs stays -1 there.
      const markReply = () => { if (replyAt < 0) replyAt = Date.now(); };
      if (frame.type === 'create-accepted') {
        // The box admitted the create and is starting it. Only THIS create's id counts
        // (any other id belongs to another client on the same box endpoint) and only the first one.
        // Phase A is cleared, the caller is told once, and phase B starts.
        if (!createId || _string(frame.id, 200) !== createId) return;
        if (accepted) return;
        accepted = true;
        acceptedAt = Date.now();
        if (timer) clearTimeoutFn(timer);
        timer = null;
        if (acceptedHook) {
          try {
            acceptedHook(frame);
          } catch (error) {
            // REPORT: the caller's own bookkeeping (mirror registration + browser relay) must never
            // break a live dial — the box is starting the session either way.
            console.warn(`[remote-create] onAccepted failed: ${_string(error && error.message, 200) || 'unknown error'}`);
          }
        }
        armPhaseB();
        return;
      }
      if (frame.type === 'hello') {
        // The box gates every terminal-protocol message (including 'create') behind a compatible
        // client-info, so the hub identifies itself with the epoch the box just advertised — the
        // same handshake a browser does. Both frames go out in this order on this one socket.
        if (helloAt < 0) helloAt = Date.now();
        try {
          socket.send(JSON.stringify(peerClientInfoFrame(frame)));
        } catch { /* expected: the socket died between hello and client-info */ }
        sendCreate();
        return;
      }
      if (frame.type === 'created') {
        markReply();
        return finish({ ok: true, frame });
      }
      if (frame.type === 'terminal-protocol-incompatible') {
        // The box refused the frame on protocol grounds. Fail now with the reason instead of
        // waiting out the timeout for a reply that will never come (this is the frame that made a
        // mis-ordered dial look like an unreachable box).
        markReply();
        return finish({
          ok: false,
          code: 'machine_unreachable',
          error: `terminal_protocol_incompatible:${_string(frame.reason, 80) || _string(frame.blockedMessage, 60) || 'unknown'}`,
        });
      }
      if (frame.type === 'auth-error') {
        // The box's WS authorization verdict on a frame (server.js `_sendWsAuthFailure`), which
        // NAMES the frame it refused in `messageType`. A verdict on the `create` means the session
        // was never prepared — the box's own code (`rate_limited`, `insufficient_scope`, …) is the
        // reply, so surface it rather than waiting out the timeout for a `created` that is not
        // coming. A verdict on `client-info` is routine noise on this lane (the box applies ws
        // build compatibility at server.js:30158, BEFORE `_authorizeWsMessage`, so it refuses the
        // handshake frame for a peer-control identity and honours the create anyway) and must stay
        // non-fatal — treating every auth-error as fatal would break every forward.
        if (_string(frame.messageType, 40) === 'create') {
          const code = _string(frame.code, 80) || 'machine_unreachable';
          markReply();
          return finish({ ok: false, code, error: `box_refused_create:${code}` });
        }
        return;
      }
      if (frame.type === 'resume-blocked') {
        // The box's
        // deterministic refusal to resume — lib/session-create/prepared.js sends THIS frame INSTEAD
        // of `error` (lib/resume-blocked-wire.js), and the local contract test pins "blocked, not
        // error". Before this branch the hub treated it as ambient traffic and waited out
        // CREATE_ACCEPTED_CEILING_MS (120 s) for a reply the box had already sent in ~100 ms.
        // Only THIS create's id settles the dial: a `resume-blocked` for another client's create on
        // the same box endpoint stays ambient, exactly like `create-accepted` above.
        if (!createId || _string(frame.id, 200) !== createId) return;
        markReply();
        return finish({
          ok: false,
          // The frame is relayed verbatim by the caller, so the code is the box's own
          // (`missing_claude_transcript`, …) and `blockedFrame` carries the card's full payload.
          code: _string(frame.code, 80) || 'resume_blocked',
          error: _string(frame.message, 300) || 'box_refused_resume',
          blockedFrame: frame,
        });
      }
      if (frame.type === 'error') {
        markReply();
        return finish({
          ok: false,
          code: _string(frame.code, 80) || 'machine_unreachable',
          error: _string(frame.message || frame.error, 300) || 'box_error',
        });
      }
      // Everything else (hello, lifecycle-pressure, session-activity, sessions, …) is either the
      // handshake or the box's ambient traffic on this lane and is not a reply to the create.
    });
    socket.on('error', (error) => {
      // An error AFTER acceptance is not "unreachable" — the box already claimed the create and
      // is still starting it, so the hub reports it as unconfirmed and keeps the session.
      if (accepted) return finish({ ok: false, code: MACHINE_CREATE_UNCONFIRMED, error: 'accepted_then_socket_error' });
      finish({ ok: false, code: 'machine_unreachable', error: _string(error?.message || error, 300) });
    });
    socket.on('close', () => {
      if (accepted) return finish({ ok: false, code: MACHINE_CREATE_UNCONFIRMED, error: 'accepted_then_closed' });
      finish({ ok: false, code: 'machine_unreachable', error: 'closed_before_reply' });
    });
  });
}

/**
 * The platform to build for = the box's `os` from the registry's cached manifest host block.
 * Unknown, unreadable or unlisted reads null — the caller then SKIPS the push rather than guessing a
 * platform (a wrong guess would ship the box a skill its own CLI cannot load).
 */
function agentBundlePlatformFor(machineId, deps = {}) {
  const d = _deps(deps);
  const registry = d.registry;
  if (!registry || typeof registry.manifestHostFor !== 'function') return null;
  let host = null;
  try {
    host = registry.manifestHostFor(_string(machineId, 160));
  } catch {
    return null; // expected: a registry read fault means "unknown platform", never a failed create
  }
  const platform = _string(host && host.os, 40).toLowerCase();
  return S.AGENT_BUNDLE_PLATFORMS.includes(platform) ? platform : null;
}

/**
 * The headers the push is authenticated with: exactly the choice `preparePeerDial` makes for the
 * dial of the same target (an injected `authHeaders` builder wins; otherwise
 * `buildPeerControlHeaders(env, {instanceId})`), so the push and the dial can never drift onto
 * different credentials. `null` means no credential is configured — a configuration error the caller
 * reports as `agent_bundle_push_no_credential` (the dial reports its own `peer_credential_missing`).
 */
function bundlePeerHeadersFor(deps = {}, instanceId) {
  const d = _deps(deps);
  if (typeof d.authHeaders === 'function') {
    try {
      const headers = d.authHeaders();
      return headers && typeof headers === 'object' ? headers : null;
    } catch {
      return null; // expected: a credential-builder fault is a missing credential, not a throw
    }
  }
  return buildPeerControlHeaders(d.env || process.env, { instanceId: _string(instanceId, 160) });
}

/** The sync bookkeeping every outcome shares: the machine row's `skills` block, then the diagnostic. */
function _recordPushOutcome(d, instanceId, result, payload, platform) {
  const registry = d.registry;
  if (registry && typeof registry.recordAgentBundlePush === 'function') {
    try {
      registry.recordAgentBundlePush(instanceId, result);
    } catch { /* expected: a registry write fault must never fail a create */ }
  }
  if (result.ok !== true && typeof d.recordSessionDiagnostic === 'function') {
    try {
      const details = { code: _string(result.code, 80), machine: instanceId, platform: platform || '' };
      // The push now says WHICH phase cost the wait and, when the push ran on without the
      // caller, that it is still going. Both are present only when the push reported them.
      const phase = _string(result.phase, 40);
      if (phase) details.phase = phase;
      if (result.continuing === true) details.continuing = true;
      if (result.timings && typeof result.timings === 'object') details.timings = result.timings;
      // The session id here is the FORWARDED create's id (the hub has no local session row for it —
      // when the client supplied none, the machine id is the correlation we do have.
      d.recordSessionDiagnostic(_string(payload && payload.id, 200) || instanceId, 'agent-bundle-push-failed', details);
    } catch { /* expected: diagnostic bookkeeping must never fail a create */ }
  }
  return result;
}

/**
 * Push this hub's bundle for `row` before the dial, or `null` when there is nothing to push.
 *
 * SYNCHRONOUS DECISION, async only when a push actually runs: a shell create, an unknown platform and
 * a missing credential all resolve here without yielding to the event loop, so the create's critical
 * path has no avoidable interleaving point (and a caller driving this seam in a test can still rely on
 * "nothing has been dialled yet" being observable synchronously).
 *
 * Always resolves (never throws) on the async path: a failure is recorded on the machine row and
 * emitted as the `agent-bundle-push-failed` session diagnostic, and the caller forwards the create
 * regardless. Only claude/codex creates push (`agentKey`), and `excludePlugins` comes from a
 * dep so can wire the per-machine list without touching this call site.
 *
 * @returns {null|Promise<object>} the push result, or null when nothing was pushed
 */
function pushAgentBundleForCreate(d, row, payload, agentKey) {
  if (!agentKey) return null; // a plain shell create runs no coding CLI, so it ships no skills
  const instanceId = _string(row && row.instanceId, 160);
  // A reach peer carries the session plane only. The bundle-push route is not
  // reach-tagged, so a push over a link would only produce a 403 `reach_not_allowed` on the hub's
  // audit. `row` is a registry VIEW, so `transport` is the overlay lib/machine-registry.js sets.
  if (_string(row && row.transport, 40) === 'reach') return null;
  const platform = agentBundlePlatformFor(instanceId, d);
  const headers = platform ? bundlePeerHeadersFor(d, instanceId) : null;
  if (!platform) {
    // Guessing a platform would ship the box a skill its own CLI cannot load. Report the skip.
    _recordPushOutcome(d, instanceId, {
      ok: false,
      code: BUNDLE_PLATFORM_UNKNOWN,
      detail: 'the machine has never reported a platform this hub can build a bundle for',
    }, payload, '');
    return null;
  }
  if (!headers) {
    _recordPushOutcome(d, instanceId, {
      ok: false,
      code: BUNDLE_NO_CREDENTIAL,
      detail: 'no peer credential is configured for this machine',
    }, payload, platform);
    return null;
  }
  const machine = { instanceId, url: _string(row.url, 1000), displayName: _string(row.displayName, 200) };
  return (async () => {
    // The production exclusion dep loads its store with async fs (never a sync read on the
    // create's main thread) and so answers a promise; a dep that answers a plain list is used as-is,
    // without a yield, so the push still starts in the same synchronous turn as before.
    let excludePlugins = [];
    if (typeof d.agentBundleExcludePlugins === 'function') {
      try {
        const answer = d.agentBundleExcludePlugins(instanceId);
        excludePlugins = (answer && typeof answer.then === 'function' ? await answer : answer) || [];
      } catch {
        excludePlugins = []; // expected: an unreadable exclude list ships every plugin, never nothing
      }
    }
    const options = {
      fetchImpl: d.fetchImpl,
      // The row rides the push so a LAN-paired box's private-LAN https origin is
      // dialled under the pin its own row publishes (push.js -> peerFetch). A row without `lanTls`
      // (a public/tailnet url) still dials through `d.fetchImpl` byte-for-byte as before.
      row,
      peerHeaders: headers,
      targetPlatform: platform,
      excludePlugins,
      // The push outlives this create's wait. When it settles late — after the create has
      // already been forwarded — its result still has to reach the row and the diagnostic, exactly
      // once (push.js calls this only for a call that timed out AND started the push). The create
      // itself is NEVER held for it: `_recordPushOutcome` cannot reject and the frame goes out as
      // soon as the budgeted call resolves.
      onLateResult: (late) => _recordPushOutcome(
        d,
        instanceId,
        (late && typeof late === 'object') ? late : { ok: false, code: BUNDLE_PUSH_NETWORK, detail: 'the push returned no result' },
        payload,
        platform,
      ),
    };
    let result;
    try {
      result = await d.pushAgentBundle(machine, options);
    } catch (error) {
      // REPORT: push.js resolves its own failures, so a THROW here is a bug in the seam — it must
      // still not touch the create.
      result = { ok: false, code: BUNDLE_PUSH_NETWORK, detail: _string(error && error.message, 200) || 'push failed' };
    }
    if (!result || typeof result !== 'object') {
      result = { ok: false, code: BUNDLE_PUSH_NETWORK, detail: 'the push returned no result' };
    }
    return _recordPushOutcome(d, instanceId, result, payload, platform);
  })();
}
exports._string = _string;
exports._trimUrl = _trimUrl;
exports._productionDeps = _productionDeps;
exports._deps = _deps;
exports.filterRemoteCreateForward = filterRemoteCreateForward;
exports.githubAccountForwardError = githubAccountForwardError;
exports.remoteCreateAgentKey = remoteCreateAgentKey;
exports._localInstanceId = _localInstanceId;
exports.isRemoteMachineTarget = isRemoteMachineTarget;
exports._findMachine = _findMachine;
exports._boxAgentMissing = _boxAgentMissing;
exports._parsePeerTokenMap = _parsePeerTokenMap;
exports._envPeerToken = _envPeerToken;
exports._ownForwardId = _ownForwardId;
exports.buildPeerControlHeaders = buildPeerControlHeaders;
exports.PeerSignError = PeerSignError;
exports._liveReachLink = _liveReachLink;
exports._isPoolMember = _isPoolMember;
exports._poolToken = _poolToken;
exports.peerCredentialState = peerCredentialState;
exports._credentialClassOf = _credentialClassOf;
exports.forwardedByOf = forwardedByOf;
exports.peerCredentialMissingMessage = peerCredentialMissingMessage;
exports._wsUrlFor = _wsUrlFor;
exports._dialRow = _dialRow;
exports.preparePeerDial = preparePeerDial;
exports.peerClientInfoFrame = peerClientInfoFrame;
exports._noTimings = _noTimings;
exports.sendRemoteCreate = sendRemoteCreate;
exports.agentBundlePlatformFor = agentBundlePlatformFor;
exports.bundlePeerHeadersFor = bundlePeerHeadersFor;
exports._recordPushOutcome = _recordPushOutcome;
exports.pushAgentBundleForCreate = pushAgentBundleForCreate;
