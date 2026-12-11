'use strict';

const crypto = require('crypto');
const { ALL_SCOPES, PEER_CONTROL_SCOPE } = require('./auth-rules');
const { GRANT_PREFIX: REACH_GRANT_PREFIX, getGrantStore, grantIdOf } = require('./reach-grants');
// The proven peer principal — a pool-bearer
// caller's identity comes from its Ed25519 RFC 9421 signature, never a caller-supplied header.
// The proven-peer verifier comes from the LEAF proof core (lib/peer-sign.js). Its one heavy input —
// the `keyid` -> member-key roster read — is registered into the leaf by lib/peer-identity.js at load;
// importing the leaf here is what keeps this wall (loaded by every route test) off db.js's closure.
const { verifyPeerRequest } = require('./peer-sign');
const { peerProvenIdentityEnabled } = require('./env-flags');

const TEST_REMOTE_HEADER = 'x-ctm-test-remote';
const resolvedEnvCredentialIdentities = new WeakMap();

function parseScopes(value) {
  const out = new Set();
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  for (const s of raw) {
    const scope = String(s || '').trim();
    if (ALL_SCOPES.includes(scope)) out.add(scope);
  }
  if (out.has('admin')) {
    for (const s of ALL_SCOPES) {
      if (s !== 'sync') out.add(s);
    }
  }
  return out;
}

function allScopes() {
  return new Set(ALL_SCOPES);
}

function parseScopedTokenEnv(raw = process.env.CTM_AUTH_TEST_TOKENS || '') {
  if (!raw) return new Map();
  const map = new Map();
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [token, value] of Object.entries(parsed)) {
        if (!token) continue;
        const entry = Array.isArray(value) ? { scopes: value } : (value || {});
        map.set(token, {
          label: entry.label || 'env-scoped-token',
          scopes: parseScopes(entry.scopes || value),
        });
      }
      return map;
    }
  } catch {}

  for (const part of String(raw).split(';')) {
    const [token, scopes] = part.split(':');
    if (!token || !scopes) continue;
    map.set(token.trim(), { label: 'env-scoped-token', scopes: parseScopes(scopes) });
  }
  return map;
}

function shouldForceRemoteForTest(req) {
  return process.env.CTM_AUTH_TRUST_TEST_REMOTE_HEADER === '1'
    && String(req.headers?.[TEST_REMOTE_HEADER] || '') === '1';
}

function hashTokenForLog(token) {
  if (!token) return '';
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

function getResolvedEnvCredentialIdentity(auth) {
  if (!auth || typeof auth !== 'object' || auth.authenticated !== true || auth.source !== 'env-scoped-token') return null;
  const identity = resolvedEnvCredentialIdentities.get(auth);
  return identity && auth.deviceId === identity.deviceId ? identity.digest : null;
}

function privateStatePrincipalId(auth) {
  if (!auth || auth.authenticated !== true || auth.source !== 'env-scoped-token'
    || auth.isLoopback !== false || auth.principal?.kind === 'owner'
    || ['ownerSessionId', 'ownerGeneration', 'ownerExpiresAt', 'ownerIdleExpiresAt']
      .some(key => Object.prototype.hasOwnProperty.call(auth, key))) return null;
  const digest = getResolvedEnvCredentialIdentity(auth);
  if (!/^[a-f0-9]{64}$/.test(digest || '')) return null;
  return crypto.createHash('sha256').update(JSON.stringify([
    'ctm-private-state-principal-v1', 'env', digest,
  ])).digest('hex');
}

function hasOwnerAuthMarker(auth) {
  return auth?.principal?.kind === 'owner'
    || ['ownerSessionId', 'ownerGeneration', 'ownerExpiresAt', 'ownerIdleExpiresAt']
      .some(key => Object.prototype.hasOwnProperty.call(auth, key));
}

function genuineRemoteEnvIdentity(auth) {
  try {
    if (!auth || typeof auth !== 'object' || auth.authenticated !== true
        || auth.isLoopback !== false || auth.transport !== 'remote'
        || auth.source !== 'env-scoped-token' || hasOwnerAuthMarker(auth)
        || !privateStatePrincipalId(auth)) return null;
    const identity = resolvedEnvCredentialIdentities.get(auth);
    if (!identity || identity.deviceId !== auth.deviceId
        || !/^[a-f0-9]{64}$/u.test(identity.digest || '')) return null;
    return identity;
  } catch {
    return null;
  }
}

function cloneAuthContextForWsTicket(auth) {
  const clone = {
    ...auth,
    scopes: new Set(auth?.scopes || []),
  };
  const identity = genuineRemoteEnvIdentity(auth);
  if (identity) resolvedEnvCredentialIdentities.set(clone, identity);
  return clone;
}

function tokenMatchesCredentialDigest(token, digest) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/u.test(digest || '')) return false;
  const expected = Buffer.from(digest, 'hex');
  const actual = crypto.createHash('sha256').update(token, 'utf8').digest();
  return expected.length === 32 && actual.length === 32 && crypto.timingSafeEqual(expected, actual);
}

function revalidateResolvedEnvAuth(auth, options = {}) {
  try {
    const identity = genuineRemoteEnvIdentity(auth);
    if (!identity) return null;
    const scopedTokens = options.scopedTokens === undefined ? parseScopedTokenEnv() : options.scopedTokens;
    if (!(scopedTokens instanceof Map)) return null;

    let matched = null;
    let matchCount = 0;
    for (const [token, configured] of scopedTokens) {
      if (tokenMatchesCredentialDigest(token, identity.digest)) {
        matched = configured;
        matchCount += 1;
      }
    }
    if (matchCount !== 1 || !matched || !(matched.scopes instanceof Set)) return null;

    const refreshed = {
      ...auth,
      authenticated: true,
      isLoopback: false,
      deviceId: identity.deviceId,
      scopes: parseScopes(Array.from(matched.scopes)),
      stepUpFresh: false,
      tokenLabel: matched.label || 'env-scoped-token',
      transport: 'remote',
      source: 'env-scoped-token',
    };
    resolvedEnvCredentialIdentities.set(refreshed, identity);
    return refreshed;
  } catch {
    return null;
  }
}

function constantTimeTokenEqual(a, b) {
  if (!a || !b) return false;
  const left = crypto.createHash('sha256').update(String(a)).digest();
  const right = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(left, right);
}

function peerIdFromRequest(req) {
  return String(
    req?.headers?.['x-ctm-sync-peer']
    || req?.headers?.['x-ctm-peer-id']
    || ''
  ).trim();
}

// The CLAIMED label for the byte ledger (lib/peer-traffic-accounting.js). A machine-to-machine
// caller writes `x-ctm-sync-peer` (or its `x-ctm-peer-id` sibling) about ITSELF — a CLAIM, never an
// identity decision; the proof is `verifyPeerRequest` -> `req.ctmAuth.provenInstanceId`. This wall is
// the ONE module the header-identity ratchet lets READ those headers, so the fallback label is built
// HERE, off the same `peerIdFromRequest` the wall already trusts, and handed to `lib/plugin-ingress.js`
// as `claimed:<value>`. Control characters are stripped and the value is capped exactly as the ledger
// key is (lib/peer-traffic-accounting.js `_ledgerToken`), so a hostile header can neither forge nor
// split a ledger row nor grow the key without bound. Always a string; '' when no claim is present.
const CLAIMED_PEER_ID_MAX_LENGTH = 120;

function claimedPeerIdFromRequest(req) {
  const raw = peerIdFromRequest(req);
  if (!raw) return '';
  const value = raw
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .slice(0, CLAIMED_PEER_ID_MAX_LENGTH)
    .trim();
  return value ? `claimed:${value}` : '';
}

function parseSyncPeerTokens(raw = '') {
  const value = String(raw || '').trim();
  const map = new Map();
  if (!value) return map;
  if (value.startsWith('{')) {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [peerId, token] of Object.entries(parsed)) {
          const cleanPeer = String(peerId || '').trim();
          const cleanToken = String(token || '').trim();
          if (cleanPeer && cleanToken) map.set(cleanPeer, cleanToken);
        }
        return map;
      }
    } catch {}
  }
  for (const part of value.split(',')) {
    const [peerId, ...rest] = part.split('=');
    const cleanPeer = String(peerId || '').trim();
    const cleanToken = rest.join('=').trim();
    if (cleanPeer && cleanToken) map.set(cleanPeer, cleanToken);
  }
  return map;
}

/**
 * "would this bearer
 * be a PEER credential?" — the pool secret (by its `ctmpool1_` prefix, valid or not) or either env
 * peer-token form (`CTM_SYNC_PEER_TOKEN`, `CTM_SYNC_PEER_TOKENS`). Constant-time on the env forms,
 * exactly like the resolution below; the pool prefix is the same shape test that branch already
 * makes first, so this can never disagree with which branch would have claimed the token.
 */
function isPeerCredentialToken(token, env = process.env) {
  const raw = String(token || '');
  if (!raw) return false;
  if (raw.startsWith(require('./machine-pool').TOKEN_PREFIX)) return true;
  if (constantTimeTokenEqual(raw, String(env.CTM_SYNC_PEER_TOKEN || '').trim())) return true;
  for (const value of parseSyncPeerTokens(env.CTM_SYNC_PEER_TOKENS || '').values()) {
    if (constantTimeTokenEqual(raw, value)) return true;
  }
  return false;
}

/**
 * The request path a `req` names, query and fragment stripped (`/api/x?y=1` -> `/api/x`). Reads
 * `req.url` — the raw target — exactly as the plugin-ingress refusal needs it: the exemption is about the ROUTE
 * that was dialled, never about a value any caller supplied in a body.
 */
function _requestPathOnly(req) {
  const raw = String((req && req.url) || '');
  const cut = raw.search(/[?#]/);
  return cut < 0 ? raw : raw.slice(0, cut);
}

/** One header's value by its lowercase wire name, tolerating the canonical spelling in a fake req. */
function _headerValue(req, name) {
  const headers = req && req.headers;
  if (!headers || typeof headers !== 'object') return '';
  const direct = headers[name];
  if (direct !== undefined && direct !== null) return String(direct).trim();
  const canonical = headers[String(name).split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('-')];
  return canonical === undefined || canonical === null ? '' : String(canonical).trim();
}

/**
 * The one non-attach plugin-ingress exemption —
 * a `POST` to EXACTLY `/api/hub-bridge/peer` carrying a `Signature-Input` header. That route never forwards
 * (it refuses every `relay.*` op and has no proxy leg), so the stripped one-hop loop guard
 * cannot be bypassed there, and the caller's identity comes from the SIGNATURE rather than
 * from any `x-ctm-*` header the relay drops. The path is read from `req.url` with the query
 * stripped, and the method must be POST: nothing else about the request can qualify it.
 */
function _isSignedPeerRoute(req) {
  if (String((req && req.method) || '').toUpperCase() !== 'POST') return false;
  // Spelled here rather than required from lib/api/hub-bridge-peer.js: this file already names its
  // own route literals (`/api/sync/` above), and a lazy require of the route module would add an
  // auth-context -> api-module edge to the dependency graph for one constant.
  if (_requestPathOnly(req) !== '/api/hub-bridge/peer') return false;
  return _headerValue(req, 'signature-input') !== '';
}

/**
 * The THIRD and
 * narrowest plugin-ingress exemption — a plain `GET`/`HEAD` read of EXACTLY `/api/instance/manifest`. This is
 * the one request `lib/peer-identity.js` `verifyOriginIdentity` sends to prove a coordinator's alias
 * over the relay (`PROBE_PATH`, :545; the proof itself :653-700), and the gate
 * `lib/pool-uplink-boot.js` `_originVerified` admits the coordinator on. `server/parts/48-api-instance.js:508-511`
 * `apiInstanceManifest` is LOCAL and read-only — it builds `instanceManifestPayload()` and replies,
 * with no proxy leg — so the stripped one-hop loop guard (`x-ctm-forwarded-by`) is moot
 * here. Read exactly (no prefix match), with the query stripped by `_requestPathOnly`; the bearer is
 * still validated by the normal pool branch below, so an invalid token is refused there, never here.
 */
function _isManifestReadRoute(req) {
  const method = String((req && req.method) || '').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return false;
  return _requestPathOnly(req) === '/api/instance/manifest';
}

/**
 * The FOURTH and narrowest
 * exemption — a WebSocket UPGRADE of EXACTLY `GET /api/hub-bridge/tunnel`. This is the via-side byte
 * tunnel that carries a member's LAN dial to a peer's own TLS listener when the LAN address is gone
 * (lib/peer-tunnel.js). The route NEVER forwards: it splices raw bytes to a LAN listener this box
 * dials itself, so the inner requests ride a socket this process opened — the relay cannot read them,
 * and the one-hop `x-ctm-*` loop guard reaches the target intact. The
 * caller is proved by the SIGNATURE over the upgrade, exactly as on the signed peer route.
 *
 * Bounded to method GET, the exact path (query stripped by `_requestPathOnly`), `Upgrade: websocket`
 * AND a present `Signature-Input`: on any other method, path or header shape the peer bearer on the
 * ingress is refused exactly as before. The route literal is spelled here (not required from
 * lib/peer-tunnel.js) for the same reason `_isSignedPeerRoute` spells its own — no auth-context ->
 * feature-module edge — and the two are pinned together by tests.
 */
function _isSignedTunnelRoute(req) {
  if (String((req && req.method) || '').toUpperCase() !== 'GET') return false;
  if (_requestPathOnly(req) !== '/api/hub-bridge/tunnel') return false;
  if (String(_headerValue(req, 'upgrade')).toLowerCase() !== 'websocket') return false;
  return _headerValue(req, 'signature-input') !== '';
}

/**
 * The FIFTH
 * exemption — a `POST` to EXACTLY `/api/reach/links` carrying a `Signature-Input` header. This is the
 * LINK ANNOUNCE every `lib/pool-uplink.js` `createPoolDialer` sends before it dials (`_announce`, the
 * same call the member→coordinator uplink makes and the one the link mesh reuses per peer), and it
 * is the only announce an outbound-only member can make to an off-LAN peer: the peer's address is its
 * relay origin, so the request arrives on that box's relay ingress with every `x-ctm-*` header stripped.
 *
 * The route is LOCAL and write-only (`lib/api/reach.js` `handleLinksCreate`: it requires the
 * `machine-pool` principal, files a reach-link row under `grantorInstanceId === peerInstanceId` and
 * replies) — there is no proxy leg, so the stripped one-hop loop guard (`x-ctm-forwarded-by`)
 * is moot here, exactly as on the signed peer route. The caller is proved by the
 * SIGNATURE over the request instead of by the headers the relay drops.
 *
 * Verified: a signed `POST /api/reach/links` on the plugin ingress is
 * otherwise refused `peer-via-phone-ingress` — the same refusal the uplink path recorded
 * for `/api/reach/attach` — so without this the mesh could never announce a link to an off-LAN peer.
 *
 * Bounded to method POST, the exact path (query stripped by `_requestPathOnly`) and a present
 * `Signature-Input`: unsigned, or on any other method or path, the peer bearer on the ingress is
 * refused exactly as before. The route literal is spelled here (not required from lib/api/reach.js) for
 * the same reason `_isSignedPeerRoute` spells its own — no auth-context → api-module edge — and the two
 * are pinned together by tests.
 */
function _isSignedLinkAnnounceRoute(req) {
  if (String((req && req.method) || '').toUpperCase() !== 'POST') return false;
  if (_requestPathOnly(req) !== '/api/reach/links') return false;
  return _headerValue(req, 'signature-input') !== '';
}

// The SIXTH
// exemption — a `POST` to EXACTLY one of the four `/api/pool/replica/v1/*` routes carrying a
// `Signature-Input` header. This is the box→coordinator replica pass (lib/box-replica-source.js →
// lib/box-replica-transport.js), the same outbound member dial the pool uplink and the link announce
// make, signed over its exact method/path/bytes (lib/peer-sign.js `signOutboundPeerHeaders`). A box
// that reaches its coordinator only through a relay origin sends this on that box's relay ingress with
// every `x-ctm-*` header stripped — refused `peer-via-phone-ingress` without this exemption, exactly as
// the uplink incident recorded for the attach and as `_isSignedLinkAnnounceRoute` records
// for the announce. The four routes are LOCAL (lib/api/box-replica.js writes the coordinator's own
// replica slot and replies; there is no proxy leg), so the stripped one-hop loop guard is
// moot on them, and the caller is proved by the SIGNATURE rather than by any relay-dropped header.
//
// Bounded to method POST, one of the four exact paths (query stripped by `_requestPathOnly`) and a
// present `Signature-Input`. The route literals are spelled here (not required from lib/api/box-replica.js)
// for the same reason `_isSignedPeerRoute` spells its own — no auth-context → api-module edge — and the
// two are pinned together by a test.
const _REPLICA_ROUTE_PATHS = new Set([
  '/api/pool/replica/v1/begin',
  '/api/pool/replica/v1/groups',
  '/api/pool/replica/v1/pages',
  '/api/pool/replica/v1/commit',
]);
function _isSignedReplicaRoute(req) {
  if (String((req && req.method) || '').toUpperCase() !== 'POST') return false;
  if (!_REPLICA_ROUTE_PATHS.has(_requestPathOnly(req))) return false;
  return _headerValue(req, 'signature-input') !== '';
}

/**
 * Prove a peer caller from the Ed25519 signature over THIS request, and judge
 * a peer id the caller PRESENTED (`claimedInstanceId`, the raw `x-ctm-sync-peer` header) against that
 * proof. ONE rule for BOTH peer-credential branches (`ctmpool1_` pool bearer and the env-leg sync
 * token) so a signed caller is identified identically on either. `verifyPeerRequest` never throws and
 * answers `missing` for an unsigned caller, so an unsigned call is `{proven:false, provenInstanceId:'',
 * mismatch:false, refusal:null}` — the proof alone never refuses anyone.
 *
 * A PRESENT header that DIFFERS from a validly proven id is a lie about identity: `refusal` is the
 * caller's own 401 (source `mismatchSource`), so the owner can tell a spoofed identity from a missing
 * credential. `null` when there is no proof, no claim, or the two agree.
 *
 * An inbound hint resolves a re-minted box
 * to the WINNER row's OLD id while the caller SIGNED (and claims) its NEW id — `proof.hintedId`. The
 * principal stays the OLD id (grants and roster lookups key on the pinned row), and a claim equal to
 * the hint is NOT a mismatch. A claim equal to neither the proven id nor the hint is still refused.
 *
 * @param {object} req the raw request (the auth wall holds it before any route reads the stream)
 * @param {string} claimedInstanceId the caller-presented peer id (raw header), for audit
 * @param {string} mismatchSource the refusal `source` for this branch
 * @returns {{proven:boolean, provenInstanceId:string, hintedId:string, mismatch:boolean, refusal:object|null}}
 */
function _provePeerCaller(req, claimedInstanceId, mismatchSource) {
  const proof = verifyPeerRequest(req, {});
  const proven = proof.ok === true;
  const provenInstanceId = proven ? String(proof.provenInstanceId || proof.instanceId || '') : '';
  // The id the caller signed that a receive-side HINT resolved to the proven (OLD) row — '' on
  // every ordinary proof. It is not an identity (the principal is `provenInstanceId`), but it is the id
  // the caller legitimately CLAIMS, so a claim equal to it is not a lie about identity.
  const hintedId = proven ? String(proof.hintedId || '').trim() : '';
  const claimed = String(claimedInstanceId || '').trim();
  const mismatch = proven && !!claimed && claimed !== provenInstanceId && !(hintedId && claimed === hintedId);
  return {
    proven,
    provenInstanceId,
    hintedId,
    mismatch,
    refusal: mismatch
      ? {
        authenticated: false,
        source: mismatchSource,
        provenIdentityMismatch: true,
        proven: true,
        provenInstanceId,
        hintedId,
        peerInstanceId: '',
        peer_instance_id: '',
        claimedInstanceId: claimed,
        keyid: provenInstanceId,
      }
      : null,
  };
}

/**
 * Resolve a sync/peer credential. `opts.attach === true` marks the ONE caller that is not a plain
 * HTTP peer call: the pool-uplink attach (`lib/reach-links.js` `_verifyPoolAttach`, the relay
 * carrier), which is exempt from the plugin-ingress refusal — see the comment on the refusal below.
 */
function resolveSyncPeerToken(token, req, env = process.env, opts = {}) {
  // The relay is a phone INGRESS, never a hub↔box PEER CARRIER. The box's own relay
  // terminator DROPS every `x-ctm-*` header on purpose — anti-spoofing — in
  // `plugins/relay/src/client.js:109` (`PROXY_HEADER_RE`) and `:151-161` (`forwardHeaders`), pinned
  // by `plugins/relay/tests/relay-client.test.js:186-214`. A hub that dialled a box THROUGH the
  // relay therefore arrives with a valid peer bearer but WITHOUT `X-CTM-Sync-Peer`, `X-CTM-Forwarded-By`
  // (the one-hop loop guard, `lib/remote-machine-proxy.js:433-442`) or `x-ctm-owner-assert`. The
  // pool branch below would still authenticate it — silently dropping the loop guard, which is the
  // hazard this refusal removes. So it FORBIDS the path instead of trusting it degraded: a PEER credential
  // on a plugin ingress socket (the process-wide mark `lib/plugin-ingress.js:25` writes) is refused
  // LOUDLY, before any verification. Only a peer credential is refused — a device token, an owner
  // session or a scoped env token on the same ingress resolves exactly as it does today.
  //
  // The ONE exemption is the pool-uplink ATTACH (`opts.attach`, passed by lib/reach-links.js
  // `_verifyPoolAttach`): the uplink dials `wss://<box relay host>/api/reach/attach` with the pool
  // credential and that attach IS the designed carrier for pool traffic over the relay — it never
  // depends on the `x-ctm-*` headers the relay strips (with none, `_verifyPoolAttach` takes the
  // single `pool` row), and once attached the traffic rides the reach ingress `ctm.ingress.reach`,
  // not the plugin ingress. Refusing it broke the hub: it stayed `unreachable`
  // and every hub session on the phone broke. Every other request keeps the plugin-ingress refusal.
  //
  // Adds the SECOND, narrower one:
  // `POST /api/hub-bridge/peer` carrying a `Signature-Input` header (`_isSignedPeerRoute` below).
  // That route NEVER forwards — the handler refuses every `relay.*` op outright and has no proxy
  // leg — so the stripped one-hop loop guard (`x-ctm-forwarded-by`) is moot
  // on it, and the caller machine is proved by the SIGNATURE over the request instead of by the
  // `x-ctm-*` headers the relay drops. The exemption is bounded to that exact method+path AND the
  // presence of a signature: unsigned, or on any other route, the peer bearer is refused exactly as
  // before. This is what lets a box reach a sibling DIRECTLY over its relay origin, which is
  // the whole point of the lane — the relay stops being only a phone ingress for peer traffic.
  //
  // Adds the
  // THIRD, narrowest one: `GET`/`HEAD` on EXACTLY `/api/instance/manifest` (`_isManifestReadRoute`
  // below). That GET is the identity proof `lib/peer-identity.js` `verifyOriginIdentity` sends over
  // the relay (`PROBE_PATH`, :545) and the gate `lib/pool-uplink-boot.js` `_originVerified` opens the
  // coordinator alias on — and the plugin-ingress refusal rejected it, so a member reachable ONLY by relay could
  // never prove the alias and never opened its pool uplink (OBSERVED live as
  // `401 peer_via_phone_ingress`). The route is LOCAL and read-only (`server/parts/48-api-instance.js:508-511`
  // `apiInstanceManifest` builds `instanceManifestPayload()` and replies, no proxy leg), so the
  // stripped one-hop loop guard is moot on it — and, unlike the signed-peer exemption,
  // nothing here is proved by the refusal alone: the bearer is STILL validated by the normal pool
  // branch right below, so a bad `ctmpool1_` token is refused there (`machine-pool-invalid`), never
  // admitted. Read exactly (no prefix/sub-path match) and method-bound; every other route and method
  // keeps the plugin-ingress refusal verbatim.
  //
  // Adds the FOURTH: the signed
  // `GET /api/hub-bridge/tunnel` WebSocket upgrade (`_isSignedTunnelRoute` above). It is the via-side
  // byte tunnel that never forwards — it splices raw bytes to a LAN listener this box dials itself —
  // so the stripped one-hop loop guard is moot on it, and the caller is proved by the
  // signature rather than by any relay-dropped header.
  //
  // Adds the FIFTH: the
  // signed `POST /api/reach/links` link ANNOUNCE (`_isSignedLinkAnnounceRoute` above). This is the
  // member-to-member LINK MESH's announce (`lib/pool-uplink.js` `createPoolDialer` → `_announce`, the
  // one dialer the mesh reuses per peer), sent over the peer's own relay origin: the same request the
  // member→coordinator UPLINK already sends, and the only way an outbound-only peer that exposes no
  // inbound address can be reached off-LAN at all. The route is LOCAL — `lib/api/reach.js`
  // `handleLinksCreate` (`server/parts/48-api-instance.js`'s family) writes a reach-link row and
  // replies; it has no proxy leg — so the stripped one-hop loop guard is moot on it, and
  // the caller is proved by the SIGNATURE over the request bytes rather than by any relay-dropped
  // header. MEASURED: without this exemption a signed announce on the plugin ingress
  // is refused `peer-via-phone-ingress` — exactly the uplink incident this refusal's own exempt list
  // already records — so the mesh could never announce a link to an off-LAN peer.
  if (
    opts?.attach !== true
    && req?.socket?.[Symbol.for('ctm.ingress.plugin')]
    && isPeerCredentialToken(token, env)
    && !_isSignedPeerRoute(req)
    && !_isManifestReadRoute(req)
    && !_isSignedTunnelRoute(req)
    && !_isSignedLinkAnnounceRoute(req)
    && !_isSignedReplicaRoute(req)
  ) {
    return { authenticated: false, source: 'peer-via-phone-ingress' };
  }
  const peerId = peerIdFromRequest(req);
  // The pool
  // secret is the rev-2 replacement for the hand-copied env token. This is the FIRST branch so a
  // `ctmpool1_` bearer never reaches the env path (and CTM_SYNC_PEER_ALLOWLIST — an env-era knob —
  // does not apply to it). verification is SYNCHRONOUS over the loaded in-memory pool state: no I/O
  // on the auth path. The resolved principal carries the SAME scopes as the env peer
  // ({'sync','peer-control'}), so every existing peer-control rule row applies unchanged.
  if (String(token || '').startsWith(require('./machine-pool').TOKEN_PREFIX)) {
    const pool = require('./machine-pool').getMachinePool();
    if (!pool.verify(token)) return { authenticated: false, source: 'machine-pool-invalid' };
    const poolId = pool.poolId();
    // The identity is PROVED by the caller's Ed25519 signature over the request
    // (the same verifier the signed peer route uses), never named by the caller-supplied
    // `x-ctm-sync-peer` header — `_provePeerCaller` runs that proof and, when a header is PRESENT and
    // contradicts a valid proof, hands back the caller's own 401 (`refusal`) so the owner can tell a
    // spoofed identity from a missing credential. An unsigned caller proves nothing.
    const { proven, provenInstanceId, hintedId, refusal } = _provePeerCaller(req, peerId, 'machine-pool-peer-id-mismatch');
    const claimedInstanceId = peerId; // raw header, for audit only
    if (refusal) return refusal;
    // With CTM_PEER_PROVEN_IDENTITY on (default) the principal's identity IS the proven id —
    // '' for an unsigned caller, never the raw header. The flag OFF restores today's identity
    // (header || pool-<id>) while still recording the proof, so the mixed-version rollout (a new box
    // receiving an unsigned call from an old box) behaves exactly as before.
    const enforceProven = peerProvenIdentityEnabled();
    const authenticatedPeerId = enforceProven
      ? provenInstanceId
      : (claimedInstanceId || (poolId ? `pool-${poolId}` : ''));
    // The acknowledgement the rotation window waits for: this caller just proved it
    // holds the CURRENT secret. `isCurrent` is what keeps a grace-period caller out of it: a machine
    // removed from the pool still holds the previous secret, and its authenticated calls are exactly
    // what the window is closing out, never evidence that the pool has converged. The ack id keeps
    // today's value in both flag states so rotation-window convergence is unchanged.
    if (pool.isCurrent(token)) pool.noteAck(claimedInstanceId || (poolId ? `pool-${poolId}` : ''));
    return {
      authenticated: true,
      deviceId: `machine-pool-${authenticatedPeerId || hashTokenForLog(token)}`,
      peerInstanceId: authenticatedPeerId,
      peer_instance_id: authenticatedPeerId,
      grantedPeerIds: authenticatedPeerId ? new Set([authenticatedPeerId]) : new Set(),
      granted_peer_ids: authenticatedPeerId ? [authenticatedPeerId] : [],
      scopes: new Set(['sync', PEER_CONTROL_SCOPE]),
      stepUpFresh: false,
      tokenLabel: 'machine-pool',
      source: 'machine-pool',
      tokenHashPrefix: hashTokenForLog(token),
      // The audit fields, recorded in BOTH flag states (the proof is visible with enforcement off).
      proven, provenInstanceId, hintedId, claimedInstanceId,
      keyid: proven ? provenInstanceId : '',
    };
  }
  const peerTokens = parseSyncPeerTokens(env.CTM_SYNC_PEER_TOKENS || '');
  let tokenLabel = 'sync-peer';
  let authenticatedPeerId = '';
  if (peerTokens.size) {
    if (!peerId) {
      return {
        authenticated: false,
        source: 'sync-peer-id-required',
      };
    }
    const expectedForPeer = peerTokens.get(peerId) || '';
    if (!expectedForPeer || !constantTimeTokenEqual(token, expectedForPeer)) return null;
    authenticatedPeerId = peerId;
    tokenLabel = `sync-peer:${peerId}`;
  } else {
    const expected = String(env.CTM_SYNC_PEER_TOKEN || '').trim();
    if (!expected || !constantTimeTokenEqual(token, expected)) return null;
    authenticatedPeerId = peerId;
  }
  const rawAllowlist = String(env.CTM_SYNC_PEER_ALLOWLIST || '').trim();
  if (rawAllowlist) {
    const allowed = new Set(rawAllowlist.split(',').map((part) => part.trim()).filter(Boolean));
    if (!peerId || (!allowed.has(peerId) && !allowed.has('*'))) {
      return {
        authenticated: false,
        source: 'sync-peer-not-allowed',
      };
    }
  }
  // The SAME proof the pool-bearer branch above runs. The env-leg
  // senders SIGN too (lib/remote-machine-create/parts/02-peer-credential.js `_signedPeerHeaders`,
  // reached from lib/owner-machine-channel.js's `direct` channel with the exact method/path/bytes),
  // so a signed env-leg owner-channel call is PROVEN and may satisfy a `peerOwner` row — before this
  // it was hard-coded proven:false and every env-leg owner-channel call was refused
  // `peer_signature_required`, breaking a legitimate workflow. An UNSIGNED caller still proves nothing
  // (proven:false), so a `peerOwner` row still refuses it, and with CTM_PEER_PROVEN_IDENTITY off the
  // resolved identity stays exactly today's header-derived one (the flag is read below).
  const { proven, provenInstanceId, hintedId, refusal } = _provePeerCaller(req, peerId, 'sync-peer-peer-id-mismatch');
  if (refusal) return refusal; // A present header contradicting a valid proof, in BOTH flag states
  // A proven caller is identified by its signature (the pool branch's rule, applied here) ONLY when
  // CTM_PEER_PROVEN_IDENTITY is on; with the flag off the resolved identity stays exactly today's
  // header-derived one, so the mixed-version rollout is untouched. An unproven caller also keeps
  // today's header-derived id — never blanked — so an unsigned env-leg call is not newly refused on the
  // non-owner peer-control rows it already reached.
  const resolvedPeerId = peerProvenIdentityEnabled() && proven
    ? (provenInstanceId || authenticatedPeerId)
    : authenticatedPeerId;
  return {
    authenticated: true,
    deviceId: resolvedPeerId ? `sync-peer-${resolvedPeerId}` : `sync-peer-${hashTokenForLog(token)}`,
    peerInstanceId: resolvedPeerId,
    peer_instance_id: resolvedPeerId,
    // The audit fields — proven:true iff the caller's Ed25519 signature verified against the
    // roster, with `provenInstanceId` the id it proved; an unsigned caller keeps proven:false/keyid:''
    // (the refusal only ever applies when a proof exists).
    proven,
    provenInstanceId,
    hintedId,
    claimedInstanceId: authenticatedPeerId,
    keyid: proven ? provenInstanceId : '',
    grantedPeerIds: resolvedPeerId ? new Set([resolvedPeerId]) : new Set(),
    granted_peer_ids: resolvedPeerId ? [resolvedPeerId] : [],
    // The SAME
    // bearer (CTM_SYNC_PEER_TOKEN / CTM_SYNC_PEER_TOKENS — no new secret, no new env var) now
    // resolves to {'sync','peer-control'}. `sync` keeps working exactly as before; the new
    // capability is consumed only by the rule rows that declare `peerControl: true`
    // (lib/auth-rules.js), which is the peer allowlist and nothing else.
    scopes: new Set(['sync', PEER_CONTROL_SCOPE]),
    stepUpFresh: false,
    tokenLabel,
    source: 'sync-peer-token',
    tokenHashPrefix: hashTokenForLog(token),
  };
}

// A loopback request that PRESENTS a sync credential must be
// authenticated as the peer it claims — never as the trusted loopback identity. The laptop's
// push reaches this box through an SSH forward, so it arrives on 127.0.0.1; before this, the
// loopback shortcut below granted it `allScopes()` with NO `peerInstanceId`, which
// (a) made every per-peer refusal in the sync routes unreachable, and (b) let a forged
// `X-CTM-Sync-Peer` header ride the loopback blanket instead of failing.
function _syncCredentialPresented(req, url) {
  const peerHeader = String(req?.headers?.['x-ctm-sync-peer'] || req?.headers?.['x-ctm-peer-id'] || '').trim();
  if (peerHeader) return true;
  const bearer = String(req?.headers?.authorization || '').trim();
  if (!/^bearer\s+\S+/i.test(bearer)) return false;
  const pathname = String(url?.pathname || req?.url || '');
  return pathname.startsWith('/api/sync/');
}

/**
 * Which KIND of link did this request arrive on?
 *
 * The ONE local fact is the ingress mark itself: the h2c ingress carries `{linkId, grantId}` from
 * whichever dial loop opened it (lib/reach-ingress.js `serveLink`), and lib/pool-uplink.js — this
 * machine's OWN uplink dial loop — marks its sessions with POOL_LINK_ID. The mark is set by this
 * process and cannot be chosen by the peer, so the answer is trustworthy; anything else is `'grant'`.
 *
 * Deliberately NOT "the credential looks like a pool bearer": that would let any pool member present
 * the shared secret over a GRANT link and collect the full machine plane. Deliberately not a
 * links-store lookup either — that store belongs to the ACCEPTING side (lib/reach-links.js, where the
 * `kind` is read for the row overlay and for the attach), and requiring it here would close a
 * lib/auth-context.js ⇄ lib/reach-links.js cycle the dependency lint refuses.
 *
 * @returns {'pool'|'grant'}
 */
function _reachLinkKindOf(ingress) {
  const linkId = String(ingress && ingress.linkId || '');
  if (!linkId) return 'grant';
  return linkId === require('./reach-ingress').POOL_LINK_ID ? 'pool' : 'grant';
}

/**
 * The principal of a request that arrived over a POOL UPLINK — the away member
 * dialed OUT to the coordinator, and this request is the coordinator reaching back through that link.
 *
 * The credential is the pool bearer, verified by the SAME `resolveSyncPeerToken` the sync wall uses
 * (the `ctmpool1_` branch: synchronous, in-memory, constant-time). The resolved principal carries the
 * peer's ORDINARY scopes (`sync` + `peer-control`) rather than namespaced `reach:*` ones, because the
 * uplink "carries the full machine plane, so an away member behaves on the coordinator like a LAN
 * member" — that is the lift, and it is scoped to `source === 'pool-uplink'` alone.
 *
 * `transport:'reach'` is kept (it IS the reach transport — isPeerSocket and the one-hop rule
 * read it), and `peerId`/`peerInstanceId` are the peer the credential names, never a fabricated one.
 */
function _resolvePoolUplinkPrincipal(req, ingress, token) {
  let principal = null;
  try {
    principal = resolveSyncPeerToken(token, req);
  } catch {
    principal = null; // expected: a pool-store fault is a refusal, never a 500
  }
  if (!principal || principal.authenticated !== true) {
    return {
      authenticated: false,
      isLoopback: false,
      deviceId: null,
      scopes: new Set(),
      stepUpFresh: false,
      tokenLabel: null,
      transport: 'reach',
      source: (principal && principal.source) || 'pool_uplink_invalid',
      tokenHashPrefix: hashTokenForLog(token),
      reachGrantId: null,
    };
  }
  const peerId = principal.peerInstanceId || principal.peer_instance_id || '';
  return {
    authenticated: true,
    isLoopback: false,
    deviceId: principal.deviceId,
    // A `peer-control` principal, so the owner-channel rows (`peerOwner`) and every
    // `peerControl` row are satisfied. A reach-grant principal never holds this scope.
    scopes: new Set(principal.scopes || ['sync', PEER_CONTROL_SCOPE]),
    stepUpFresh: false,
    tokenLabel: principal.tokenLabel || 'machine-pool',
    transport: 'reach',
    source: 'pool-uplink',
    tokenHashPrefix: principal.tokenHashPrefix || hashTokenForLog(token),
    peerId,
    peerInstanceId: peerId,
    peer_instance_id: peerId,
    // The proof fields ride the uplink principal unchanged, so an uplink caller on an
    // owner row is judged by the SAME `proven && isOwnerMachine` predicate the pool branch supplies.
    proven: principal.proven === true,
    provenInstanceId: String(principal.provenInstanceId || ''),
    hintedId: String(principal.hintedId || ''),
    claimedInstanceId: String(principal.claimedInstanceId || peerId || ''),
    keyid: String(principal.keyid || ''),
    grantedPeerIds: principal.grantedPeerIds || new Set(),
    granted_peer_ids: principal.granted_peer_ids || [],
    // Deliberately NOT a reach grant — the audit field stays null so nothing reads an uplink
    // as a grant link (and vice versa).
    reachGrantId: null,
    // The link the request arrived on, for the audit row.
    reachLinkId: String(ingress && ingress.linkId || ''),
    actor: String(req?.headers?.['x-ctm-reach-actor'] || '').slice(0, 80),
  };
}

/**
 * The principal of a request that arrived on a reach link.
 * Success requires ALL of: a `ctmreach1_` token, a grant whose id IS this link's grantId, and a
 * grant that still verifies (not revoked, expired or orphaned). Everything else is
 * `authenticated:false` with the reason the audit row carries — never a partial identity.
 *
 * `transport:'reach'` and `isLoopback:false` are the two fields the rest of the auth wall keys off:
 * a reach request is its own trust class, and lib/auth-rules.js authorizes it ONLY through
 * rows tagged `reach: 'read' | 'drive'`. Scopes are namespaced (`reach:read` /
 * `reach:drive`) so they can never collide with a device/env scope.
 */
function resolveReachPrincipal(req, ingress, token) {
  // DEPTH IS EXACTLY ONE. A request that arrived on a link is answered by
  // THIS machine and never forwarded to a third one — so a reach request that names a machine (the
  // `machine` query param or the `X-CTM-Machine` header the single-box proxy uses) or asks for the
  // fleet fan-out (`scope=fleet`) is refused with `reach_no_forward` before any token is even read.
  // The refusal is deliberately NOT a partial identity: no scopes, no device, no grant id.
  //
  // The pool uplink is the
  // SAME one-hop transport, so this check runs for a `pool` link too, before the kind is even read.
  const rawPath = String(req?.url || '');
  const query = rawPath.includes('?') ? new URLSearchParams(rawPath.slice(rawPath.indexOf('?') + 1)) : null;
  const machineHeader = req?.headers ? req.headers['x-ctm-machine'] : undefined;
  if ((query && query.has('machine')) || machineHeader !== undefined || (query && query.get('scope') === 'fleet')) {
    return {
      authenticated: false,
      isLoopback: false,
      scopes: new Set(),
      source: 'reach_no_forward',
      transport: 'reach',
    };
  }
  // The SECOND link kind. A pool uplink authenticates with the POOL credential
  // (`ctmpool1_…`, the SAME one resolveSyncPeerToken already verifies) instead of a `ctmreach1_`
  // grant, and it is a peer-control principal — so the plane refusals (hub-bridge, sync, fleet,
  // bundle push, roster) are lifted for it by construction: authorize()'s reach branch keys on
  // `source === 'reach-grant'` and never fires for `'pool-uplink'`. A grant link is untouched: it
  // takes the branch below, byte for byte, and keeps every refusal.
  const poolKind = _reachLinkKindOf(ingress);
  if (poolKind === 'pool') return _resolvePoolUplinkPrincipal(req, ingress, token);
  const denied = (source) => ({
    authenticated: false,
    isLoopback: false,
    deviceId: null,
    scopes: new Set(),
    stepUpFresh: false,
    tokenLabel: null,
    transport: 'reach',
    source,
    tokenHashPrefix: hashTokenForLog(token),
    reachGrantId: null,
  });
  if (!String(token || '').startsWith(REACH_GRANT_PREFIX)) return denied('reach_grant_required');
  const grantId = grantIdOf(token);
  if (!grantId || grantId !== String(ingress.grantId || '')) return denied('reach_grant_link_mismatch');
  const store = getGrantStore();
  const grant = store.verify(token);
  if (!grant) return denied('reach_grant_invalid');
  store.touch(grantId);
  // Deliberately NOT `peerInstanceId`. Existing peer-only code reads that field as "my
  // authenticated hub" (e.g. the creator hub a forwarded create records, lib/ws/terminal-attach.js),
  // and a reach peer must never become this machine's hub. Audit reads `reachPeerInstanceId`.
  const reachPeerInstanceId = grant.peerInstanceId || '';
  return {
    authenticated: true,
    isLoopback: false,
    deviceId: `reach-${grant.grantId}`,
    reachPeerInstanceId,
    reachGrantId: grant.grantId,
    scopes: new Set(grant.scopes.map((scope) => `reach:${scope}`)),
    stepUpFresh: false,
    tokenLabel: 'reach-grant',
    transport: 'reach',
    source: 'reach-grant',
    tokenHashPrefix: hashTokenForLog(token),
    // Identity the peer claims for its own prompts (bounded, display only — never authorization).
    actor: String(req?.headers?.['x-ctm-reach-actor'] || '').slice(0, 80),
  };
}

function resolveAuthContext(req, url, options = {}) {
  const isLocalhost = options.isLocalhost || (() => false);
  const getAuthToken = options.getAuthToken || (() => null);
  const config = options.config || {};
  const forcedRemote = shouldForceRemoteForTest(req);
  const isLoopback = !forcedRemote && !!isLocalhost(req);
  const syncCredential = _syncCredentialPresented(req, url);
  const presentedToken = getAuthToken(req, url);

  // A request that arrived on a reach link is authenticated ONLY
  // by a `ctmreach1_` grant this machine minted for THAT link. Nothing else counts — not loopback,
  // not a pool token, not a device token, not an env token, not a cookie — so this branch runs
  // BEFORE the loopback shortcut and never falls through to the paths below.
  const reachIngress = require('./reach-ingress').reachIngressOf(req);
  if (reachIngress) return resolveReachPrincipal(req, reachIngress, presentedToken);

  // The mirror of the rule above: a reach grant is an INGRESS credential, not a bearer to be replayed on
  // any other ingress. Loopback included — that is exactly the "a reach grant can never ride
  // loopback" property — so a `ctmreach1_` token presented anywhere else is refused rather than
  // quietly resolved as a loopback or device identity.
  if (String(presentedToken || '').startsWith(REACH_GRANT_PREFIX)) {
    return {
      authenticated: false,
      isLoopback: false,
      deviceId: null,
      scopes: new Set(),
      stepUpFresh: false,
      tokenLabel: null,
      transport: 'reach',
      source: 'reach_grant_wrong_ingress',
      tokenHashPrefix: hashTokenForLog(presentedToken),
      reachGrantId: null,
    };
  }

  if (isLoopback && !syncCredential) {
    return {
      authenticated: true,
      isLoopback: true,
      deviceId: 'loopback',
      scopes: allScopes(),
      stepUpFresh: true,
      tokenLabel: 'loopback',
      transport: 'loopback',
      source: 'loopback',
    };
  }

  const token = presentedToken;
  const syncPeer = token ? resolveSyncPeerToken(token, req, options.env || process.env) : null;
  if (syncPeer && syncPeer.authenticated) {
    return {
      authenticated: true,
      isLoopback: false,
      deviceId: syncPeer.deviceId,
      scopes: syncPeer.scopes,
      stepUpFresh: false,
      tokenLabel: syncPeer.tokenLabel,
      transport: 'remote',
      source: syncPeer.source,
      tokenHashPrefix: syncPeer.tokenHashPrefix,
      peerInstanceId: syncPeer.peerInstanceId || '',
      peer_instance_id: syncPeer.peer_instance_id || '',
      // Carry the proof the credential branch resolved, so a caller past this
      // wrapper (the rule wall, hub-role, machine-pool) sees the same proven principal. Additive.
      proven: syncPeer.proven === true,
      provenInstanceId: String(syncPeer.provenInstanceId || ''),
      hintedId: String(syncPeer.hintedId || ''),
      claimedInstanceId: String(syncPeer.claimedInstanceId || ''),
      keyid: String(syncPeer.keyid || ''),
      grantedPeerIds: syncPeer.grantedPeerIds || new Set(),
      granted_peer_ids: syncPeer.granted_peer_ids || [],
    };
  }
  if (syncPeer && syncPeer.source) {
    return {
      authenticated: false,
      isLoopback: false,
      deviceId: null,
      scopes: new Set(),
      stepUpFresh: false,
      tokenLabel: null,
      transport: 'remote',
      source: syncPeer.source,
      tokenHashPrefix: hashTokenForLog(token),
      // The identity-mismatch refusal is a machine-pool refusal, so carry its flag —
      // the rule wall (lib/auth-rules authorize()) turns it into the distinct 401 peer_id_mismatch.
      provenIdentityMismatch: syncPeer.provenIdentityMismatch === true,
      proven: syncPeer.proven === true,
      provenInstanceId: String(syncPeer.provenInstanceId || ''),
      hintedId: String(syncPeer.hintedId || ''),
      claimedInstanceId: String(syncPeer.claimedInstanceId || ''),
      keyid: String(syncPeer.keyid || ''),
    };
  }

  if (token && config.token && token === config.token) {
    return {
      authenticated: false,
      isLoopback: false,
      deviceId: null,
      scopes: new Set(),
      stepUpFresh: false,
      tokenLabel: null,
      transport: 'remote',
      source: 'legacy-remote-disabled',
      tokenHashPrefix: hashTokenForLog(token),
    };
  }

  const scoped = token ? parseScopedTokenEnv().get(token) : null;
  if (scoped) {
    const auth = {
      authenticated: true,
      isLoopback: false,
      deviceId: `env-${hashTokenForLog(token)}`,
      scopes: scoped.scopes,
      stepUpFresh: false,
      tokenLabel: scoped.label,
      transport: 'remote',
      source: 'env-scoped-token',
      tokenHashPrefix: hashTokenForLog(token),
    };
    resolvedEnvCredentialIdentities.set(auth, {
      deviceId: auth.deviceId,
      digest: crypto.createHash('sha256').update(String(token)).digest('hex'),
    });
    return auth;
  }

  if (token && typeof options.resolveDeviceToken === 'function') {
    const resolved = options.resolveDeviceToken(token, req, url);
    if (resolved && resolved.authenticated) {
      return {
        authenticated: true,
        isLoopback: false,
        deviceId: resolved.deviceId || null,
        scopes: resolved.scopes instanceof Set ? resolved.scopes : parseScopes(resolved.scopes),
        stepUpFresh: !!resolved.stepUpFresh,
        stepUpSessionHashPrefix: resolved.stepUpSessionHashPrefix || '',
        tokenLabel: resolved.tokenLabel || null,
        transport: resolved.transport || 'remote',
        source: resolved.source || 'device-token',
        tokenHashPrefix: resolved.tokenHashPrefix || hashTokenForLog(token),
        device: resolved.device || null,
        hardExpiresAt: resolved.hardExpiresAt || resolved.hard_expires_at || null,
        repairSoon: !!resolved.repairSoon || !!resolved.repair_soon,
      };
    }
    if (resolved && resolved.code) {
      return {
        authenticated: false,
        isLoopback: false,
        deviceId: resolved.deviceId || null,
        scopes: new Set(),
        stepUpFresh: false,
        tokenLabel: null,
        transport: 'remote',
        source: resolved.code,
        retryable: !!resolved.retryable,
        tokenHashPrefix: hashTokenForLog(token),
      };
    }
  }

  return {
    authenticated: false,
    isLoopback: false,
    deviceId: null,
    scopes: new Set(),
    stepUpFresh: false,
    tokenLabel: null,
    transport: 'remote',
    source: token ? 'invalid-token' : 'missing-token',
    tokenHashPrefix: hashTokenForLog(token),
  };
}

function publicAuthContext(auth) {
  const context = {
    authenticated: !!auth?.authenticated,
    isLoopback: !!auth?.isLoopback,
    deviceId: auth?.deviceId || null,
    scopes: Array.from(auth?.scopes || []).sort(),
    stepUpFresh: !!auth?.stepUpFresh,
    tokenLabel: auth?.tokenLabel || null,
    transport: auth?.transport || null,
    source: auth?.source || null,
    peerInstanceId: auth?.peerInstanceId || auth?.peer_instance_id || null,
    // Device-token absolute-cap hint: the phone shows "re-pair soon" while the
    // token still works instead of hitting a surprise lockout at the deadline.
    hardExpiresAt: auth?.hardExpiresAt || null,
    repairSoon: !!auth?.repairSoon,
  };
  const cachePrincipalId = privateStatePrincipalId(auth);
  if (cachePrincipalId) context.privateStatePrincipalId = cachePrincipalId;
  if (auth?.principal?.kind === 'owner') {
    context.principal = { kind: 'owner' };
    context.ownerSessionId = auth.ownerSessionId || null;
    context.ownerGeneration = Number.isSafeInteger(auth.ownerGeneration) ? auth.ownerGeneration : null;
    context.ownerExpiresAt = auth.ownerExpiresAt || auth.expiresAt || null;
    context.ownerIdleExpiresAt = auth.ownerIdleExpiresAt || auth.idleExpiresAt || null;
    context.displayLabel = auth.displayLabel || null;
  }
  return context;
}

module.exports = {
  TEST_REMOTE_HEADER,
  // The CLAIMED-label reader the ingress byte ledger labels a caller with when it
  // presented no signature keyid. It lives here because this wall is the only module allowed to READ
  // the self-declared `x-ctm-sync-peer` / `x-ctm-peer-id` headers (bin/header-identity-lint.js).
  CLAIMED_PEER_ID_MAX_LENGTH,
  claimedPeerIdFromRequest,
  cloneAuthContextForWsTicket,
  getResolvedEnvCredentialIdentity,
  parseScopedTokenEnv,
  parseScopes,
  publicAuthContext,
  revalidateResolvedEnvAuth,
  resolveAuthContext,
  // The request-path device lookup in
  // server/parts/11-authorize-ws.js skips a token that can never match a device row BEFORE it ever
  // queues on the base writer. `isPeerCredentialToken` is the pool/env peer test lib/auth-context.js
  // already makes on every sync resolution; `REACH_GRANT_PREFIX` is the `ctmreach1_` prefix the
  // resolver already refuses by ingress. Exported here (their only source) so the wall keys on the
  // SAME two spellings rather than a second copy.
  isPeerCredentialToken,
  REACH_GRANT_PREFIX,
  // The ONE verifier of the peer credential — the pool bearer included — exported so
  // lib/reach-links.js `verifyAttach` can resolve a POOL uplink's attach with EXACTLY the check the
  // sync wall runs (rotation window, in-memory, constant time) instead of a second implementation.
  resolveSyncPeerToken,
  shouldForceRemoteForTest,
};
