'use strict';
const S = require('../state');
const refuseNon = require('../parts/01-refuse-non');



// The pool + machine-self routes.
//
//   GET  /api/pool/roster   (peerControl)   -> { ok, poolId, version, members:[{instanceId, urls}] }
// `members` INCLUDES self (the roster a member
//                                              pushes carries itself).
// POST /api/pool/roster (peerControl) receive side: a lower-revision push replaces this
//                                              member's membership (upsert listed, delete unlisted,
//                                              never self) and stores the version; an equal/higher
//                                              revision is ignored and answered `{applied:false}`.
//                                              A `mode` that is PRESENT must be exactly 'delta' or
//                                              'replace' (400 `roster_mode_invalid` otherwise, before
//                                              any roster/version/row/pool mutation); an OMITTED mode
//                                              is the legacy full replace above.
// POST /api/pool/rotate (peerControl) receive side: acceptRotation({token}).
//   POST /api/pool/leave    (admin+stepUp)  leave() + drop the rows of the members read BEFORE it.
// GET /api/pool/status (read, owner): the OWNER-readable pool picture (
//                                              lib/pool-status.js). A peer principal is refused 403
//                                              `owner_only`; the flag 404s the whole route.
// POST /api/pool/create (admin+stepUp, owner): ensurePool(), idempotent.
// POST /api/pool/adopt-legacy (admin+stepUp, owner): promote every healthy legacy
//                                              registry row into this pool over the ENV credential.
// POST /api/pool/adopt-invite (peerControl) TARGET side: the env-token principal
//                                              installs a pool on this machine. Pool/reach
//                                              principals are refused 403 `env_peer_only`.
// POST /api/pool/reset-local (admin+stepUp, owner): the local escape hatch — drop
//                                              the pool file and ONLY pool-member rows.
// GET /api/machine-self (read, peerControl): this machine's own settings.
// POST /api/machine-self (admin+stepUp, peerControl) write.
//
// Like lib/api/machines.js (and unlike the lib/api/*.js extraction slices) this is NEW surface: the
// handler bodies live here, so there is no legacy handleApi branch to delete and
// tests-integration/api-router-parity.test.js's no-dual-dispatch rule is satisfied by construction.
//
// AUTH. lib/auth-rules.js carries the rows. The codebase expresses no "peer-only" rule
// mechanism — `peerControl: true` ADDS the peer bearer to a row's normal reach, it does not remove
// anyone — so the two roster rows and POST /api/pool/rotate are declared `admin` + `peerControl`
// and each handler REFUSES a non-peer principal itself with 403 `peer_only` (read off
// `req.ctmAuth`, the same place lib/api/access.js reads the principal). That is the "handler
// refuses" branch the brief names.


{ const __split_t = require('../../../api-router'); S.registerApiRoutes = __split_t.registerApiRoutes; }
{ const __split_t = require('../../../auth-rules'); S.PEER_CONTROL_SCOPE = __split_t.PEER_CONTROL_SCOPE; }
S.remoteMachineProxy = require('../../../remote-machine-proxy');
// The automatic main
// machine. Two owner pool verbs run it as their LAST step, and `ownerContextFor` is reused verbatim so
// the pool handlers build the SAME owner context lib/api/hub-role.js does (never a body field).
S.hubRoleApi = require('../../hub-role');
S.autoMainMachine = require('../../../auto-main-machine');
// `isStrictId` — the module's own bounded strict-id shape — is the rule the
// roster `version.by` field is validated against, so the wire bound lives in exactly one place.
S.populationDirectory = require('../../../population-directory');
// The demand-only
// directory group and the extracted pairing module, bound LAZILY from this cluster's own
// configure/register entrypoints so no server/init file has to change.
S.populationDirectoryApi = require('../../population-directory');
{ const __split_t = require('../../../pool-easy-flag'); S.poolEasyEnabled = __split_t.poolEasyEnabled; }
// The join effect a pool adoption installs — shared, verbatim, with
// POST /api/machine-pairing/join. A leaf (node built-ins + ./machine-pool only).
{ const __split_t = require('../../../pool-adopt'); S.applyPoolJoin = __split_t.applyPoolJoin; }
{ const __split_t = require('../../../machine-pool'); S.TOKEN_PREFIX = __split_t.TOKEN_PREFIX; }
// The status SHAPE lives in lib/pool-status.js so the route (here), the CLI and the
// contract test all read one builder. It is a leaf of lazy requires, so registering the route
// unconfigured (tools/generate-route-golden.js) still touches no deps.
{ const __split_t = require('../../../pool-status'); S.buildPoolStatus = __split_t.buildPoolStatus; }
// The routes store, so `GET /api/pool/status` can name the dir THIS instance reads the
// forward records from — the answer `ctm-pool route add` needs to write into the right one.
S.poolRoutes = require('../../../pool-routes');
// An adoption/pool push targets a machine ROW URL, which for an SSH/tailnet forward is
// `http://<name>.localhost:<port>` — a name that does not resolve on this host
// even though the forward listens on this host's loopback. `_fetchJson` is the ONE dial of a row URL
// here, so the rewrite lives there. A leaf (no IO, no DNS), so this edge adds no cycle.
{ const __split_t = require('../../../loopback-dial'); S.loopbackDialUrl = __split_t.loopbackDialUrl; }
// The member identity the
// roster advertises — self from its own live key/origins, a peer from its stored row — and the flag
// that turns the whole advertisement off. Both are leaves (node built-ins + lib/data-dir).
{ const __split_t = require('../../../peer-identity'); S.ownPeerAdvertisement = __split_t.ownPeerAdvertisement; }
// The pure half (own member key + the proven-principal body readers) is the LEAF core's (lib/peer-sign.js).
{ const __split_t = require('../../../peer-sign'); S.selfMemberKey = __split_t.selfMemberKey; S.isProvenRequest = __split_t.isProvenRequest; S.readPeerControlBody = __split_t.readPeerControlBody; S.peerBodyReadFailure = __split_t.peerBodyReadFailure; }
{ const __split_t = require('../../../peer-direct-flag'); S.peerDirectEnabled = __split_t.peerDirectEnabled; }
// The proven-peer-identity bridge flag, taken
// by name (a split state may not hold the env-flags module object).
{ const __split_t = require('../../../env-flags'); S.peerProvenIdentityEnabled = __split_t.peerProvenIdentityEnabled; }
// The member ENCRYPTION key the
// roster peer block advertises beside its Ed25519 memberKey — the X25519 `encKey` and its binding
// signature `encKeySig`, from the ONE shared helper the instance manifest also uses, so the two
// channels can never drift.
{ const __split_t = require('../../../pool-enc-self'); S.selfEncFields = __split_t.selfEncFields; }
// The tailnet/loopback predicates `selfUrls()` decides an advertised public origin with are the
// SAME functions the owner-channel dial rule uses (lib/owner-machine-channel.js refuses a `direct` row
// on `http:` unless its host is a tailnet ADDRESS) — never a re-derived range here, which is how an
// advertiser drifts from the rule that dials it.
{ const __split_t = require('../../../transport-security'); S.isLoopbackHostName = __split_t.isLoopbackHostName; S.isTailscaleIPv4 = __split_t.isTailscaleIPv4; S.isTailscaleIPv6 = __split_t.isTailscaleIPv6; }
// The SELF
// record — ONE function owns this machine's own facts (urls, pin, peer, name, rev), so the roster row
// here and the announcement send can never drift. Leaf module: node:crypto only.
{ const __split_t = require('../../../population-self-record'); S.buildSelfRecord = __split_t.selfRecord; }
// Low-connectivity the adopt hand-off and the roster push follow the target
// member's measured RTO (5 RTO, ceiling 30 s); ADOPT_TIMEOUT_MS/ROSTER_PUSH_TIMEOUT_MS stay the floors.
S.lqWiring = require('../../../link-quality-wiring');
// The HUB-side LAN pin, shared with the join receiver. `proveJoinSourceLanPin`
// reads whose row and which declaration off the adopt body and proves/pins that ONE row — see
// lib/machine-pin-upgrade.js. A leaf, so this edge adds no cycle.
S.pinUpgrade = require('../../../machine-pin-upgrade');

S._deps = null;

// `selfUrls()` is read on every offer/roster build, so a misconfigured origin would otherwise print
// its line per request: one line per (reason, value) per process is what "one clear line" means.
S._originNoticeSeen = new Set();

// ---------------------------------------------------------------------------------------------
// Pool + machine-self routes
// ---------------------------------------------------------------------------------------------

// dial budgets: the hand-off is a pool installation (a refusal must arrive, not a hang), and a
// roster push is the same best-effort call lib/api/machines.js already budgets at 10 s.


// Both dials follow the target member's measured RTO (5 RTO, ceiling 30 s); the two
// constants above stay the floors, so a LAN or flag-off adoption/push is byte-identical to today.
S.ADOPT_BUDGET = Object.freeze({ rtts: 5, ceilingMs: 30_000 });

/** one-line re-join command, printed by `ctm-pool reset-local` (and the route's own body). */


S.__module.exports = {
  configure: refuseNon.configure,
  register: refuseNon.register,
  ready: refuseNon.ready,
  handleRosterGet: refuseNon.handleRosterGet,
  handleRosterPost: refuseNon.handleRosterPost,
  handleRotate: refuseNon.handleRotate,
  handleRotationGet: refuseNon.handleRotationGet,
  handleRotateStart: refuseNon.handleRotateStart,
  handleLeave: refuseNon.handleLeave,
  handlePoolStatus: refuseNon.handlePoolStatus,
  handlePoolCreate: refuseNon.handlePoolCreate,
  handleAdoptLegacy: refuseNon.handleAdoptLegacy,
  handleAdoptInvite: refuseNon.handleAdoptInvite,
  handleResetLocal: refuseNon.handleResetLocal,
  REJOIN_COMMAND: refuseNon.REJOIN_COMMAND,
  handleMachineSelfGet: refuseNon.handleMachineSelfGet,
  handleMachineSelfPost: refuseNon.handleMachineSelfPost,
  selfUrls: refuseNon.selfUrls,
  boundListenerUrls: refuseNon.boundListenerUrls,
  reachCandidates: refuseNon.reachCandidates,
  isLoopbackHost: refuseNon.isLoopbackHost,
  isWildcardHost: refuseNon.isWildcardHost,
  isDialableIPv4: refuseNon.isDialableIPv4,
  // follow-up: the wildcard-bind address list, with the interface registry injectable so
  // a test can prove the drop-and-order rule without depending on this host's real interfaces.
  _interfaceIps: refuseNon._interfaceIps,
  rosterMembers: refuseNon.rosterMembers,
  // This machine's OWN record — the ONE function that owns the self facts (urls, pin, peer
  // name, rev). The SELF roster row above is built from it, and announce/read-back speak
  // the same record.
  selfRecordNow: refuseNon.selfRecordNow,
  // The ONE reader of this machine's own display name (machine-self cache), shared with the
  // self-member seams in lib/api/machines/parts/01-self-hub.js so the pair/join flow names the
  // source the same way the roster does. '' means "no name" — never an empty string over a stored name.
  _selfDisplayName: refuseNon._selfDisplayName,
};