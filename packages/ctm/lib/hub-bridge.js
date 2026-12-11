'use strict';

// The HUB side of the box -> hub request lane.
//
// Every hub<->box channel before this was hub-initiated: the hub dials each pooled box's /ws and
// keeps one CONTROL link per machine (lib/remote-machine-link.js `openLink`). This module is the
// far end of a request/response lane that flows the OTHER way over that SAME socket — a process on
// the BOX asks the HUB that dialled it. There is no new connection, no inbound port, and no
// fallback: a request that cannot be answered on the link is a NAMED error, never a local run.
//
//   box  --hub-bridge-request{v:1,rid,callerSessionId,op,args,deadlineMs}-->  hub
//   hub  --hub-bridge-response{v:1,rid,ok,result|error}-->                    box
//
// Identity comes from the LINK, not the body: `link.machineInstanceId` is the id the hub
// pinned at dial time, and a request naming a session the hub does not mirror from that machine is
// refused with `caller_session_not_on_machine`. Nothing in the frame is trusted for identity.
//
// Bounded: args <= 256 KiB, result <= 1 MiB (truncated), at most 4 in flight per machine.
//
// Everything is injectable for tests; the process singleton is configured once at boot
// (server.js) with the same identity the instance manifest publishes and the catalog's
// `getMirrorSessionMachine` ownership resolver.

const { boolFlag, registerFlag } = require('./env-flags');
// The six program ops, read from the
// leaf module lib/program/peer-transport.js itself re-exports. A leaf (it requires nothing) is what
// keeps this module — which the whole bridge lane requires — out of a require cycle with
// lib/program/peer-transport.js -> lib/hub-bridge-ops.js -> lib/hub-bridge.js.
const { PROGRAM_OPS } = require('./program/program-op-names');
// The REPORT sink for the non-fatal faults on the hello path (a registry read that throws). Same
// leaf module and same doctrine as lib/machine-registry.js: REPORT, never throw on a link path.
const { createErrorSink } = require('./error-sink');
// This process's incarnation and
// the host boot instant, additive on the hello, so a box can tell a hub REBOOT from an unannounced
// CTM restart. A leaf (a 3-line module), so this adds no graph to the hub-bridge lane.
const { INCARNATION, hostBootAt } = require('./process-incarnation');
// The ONE name of the
// chrome-door MCP server, taken from the door's own module — the gate's exemption must never spell
// a second literal that can drift from the server the executor intercepts. A leaf-ward edge (the
// executor requires lib/chrome-door/policy.js at load and everything else lazily), so it closes no
// cycle: lib/hub-bridge.js -> lib/chrome-door/executor.js -> lib/hub-bridge-access.js ->
// lib/hub-bridge-browser-access.js, and none of the three requires this module back.
const { SERVER: CHROME_DOOR_SERVER } = require('./chrome-door/executor');
// The one remedy table a terminal transport refusal names its repair from. A
// leaf (it requires nothing), so this edge closes no cycle.
const { remedyFor } = require('./landing/remedies');
// The hub-side ext-caller
// gate — the ONE place this module decides about a caller CTM did not start. The branch and its
// constants live in lib/hub-bridge-ext-gate.js, so the decision is not duplicated inline here.
const { gateHubExtCaller } = require('./hub-bridge-ext-gate');
// The refusal dedupe map. A leaf
// (it requires nothing but the platform-free `node:` builtins), so this edge closes no cycle.
const { createRefusalAudit } = require('./hub-bridge-refusal-audit');
// The refusal RING the serving
// machine exposes at GET /api/hub-bridge/grants — the same leaf, same doctrine (it requires nothing).
const { noteRefusal } = require('./hub-bridge-grant-hygiene');
// A refusal names the ask the way
// the card does — its TITLE and its `#<8-hex ref>`. Both are leaves (no I/O, no require back), so this
// edge closes no cycle: `ownerAskShortRef` is the ONE ref rule the card and the ledger already use, and
// `accessAskTitle` is the byte-for-byte twin of `accessAsks`'s non-browser title (parity-tested).
const { ownerAskShortRef } = require('./owner-ask-ref');
const { accessAskTitle } = require('./owner-ask-titles');
// A refusal names THIS machine through the
// ONE label policy — its published display name when it has one, else the policy's answer — never its id.
const { machineOwnerName, ownerNameOf, THIS, ANOTHER } = require('./machine-owner-label');
const { looksLikeMachineId } = require('@memda/shared/machine-owner-label');
// The ONE machine-id continuity walk, so the member roster a hub announces (and the
// box's own local-member view, built through this same filter) folds a machine's PROVEN earlier id into
// its current id. A leaf (lib/machine-identity-continuity.js requires only lib/env-flags + the
// instance-id grammar), so this closes no cycle.
const { canonicalMachineId } = require('./machine-identity-continuity');

const BRIDGE_VERSION = 1;
const RID_MAX = 80;
const ARGS_MAX_BYTES = 256 * 1024;
const RESULT_MAX_BYTES = 1024 * 1024;
const MAX_IN_FLIGHT = 4;
// The closed relayable set: the ops a peer may ask THIS machine to run on its behalf
// (lib/api/hub-bridge.js `handleRelay`). `exec` / `fs.read` / `fs.list` are exactly the owner-run
// host ops the bridge lane already ships; `fs.put`
// is the one WRITE the set carries — it appends verified chunks into THIS machine's CTM
// inbox and commits atomically, so `machine` works for a file hand-off exactly as it does for
// `hub_exec` and the relay pair policy is unchanged. `mcp.*` stays hub-only (the hub's browser) and
// `session.*` keeps its existing owner forward. Anything else refuses `relay_op_not_allowed`
// before any op code runs.
//
// The six PROGRAM_OPS are appended.
// They are what makes an sa program op reach a machine this box does NOT hold a link to — the op is
// relayed one hop through a connected member as `relay.program.*` (lib/hub-bridge-box.js
// `_selectAndSend`, lib/hub-bridge-ops.js `createRelayOp`). Appending them widens the SET, never the
// policy: a relayable op still has to clear the same tier/trust decision on the hub and the
// target's own trust file (`relay.*` program ops are registered tier 'none', because membership —
// not a host grant — is what authorizes them).
// `machine.state` is appended — the
// typed state read a box may ask ANY pool member for (tier `read`, lib/hub-bridge-ops.js
// `registerRelayOps`' `relay.machine.state`). It widens the SET only: the same tier/trust decision
// still runs on the hub and on the target's own trust file.
// `population.member_read`
// is appended — the member read a LOCAL caller's fan-out asks every other pool member for. It is tier
// `none` (membership authorizes it, like `population.read`), so it widens the SET only.
// `session.read` is
// appended — a box may ask a NAMED sibling for one session and have the sibling resolve the ref with
// its own LOCAL resolver only (the hub's relay form is `relay.session.read`, registered tier `none`
// because the inner op is tier `none` too). Without this append the call falls to the on-demand lane,
// which cannot authenticate a box at all (measured: `no pool credential`).
// `machine.diagnostics` is appended — the typed read-only health snapshot a box
// may ask ANY pool member for instead of `hub_exec curl` (tier `read`, its relay form
// `relay.machine.diagnostics`). Both appends widen the SET only: the same tier/trust decision still
// runs on the hub and on the target's own trust file.
// `landing.forward` is appended — the
// purpose-scoped, tier-`none` op a MIRROR hands its bundle + proofs packet to through
// (lib/landing/forward-op.js, registered beside the fs ops). Its relay form is
// `relay.landing.forward`; being in this SET is what lets the name reach a member that is not this
// machine at all, and it widens the SET only — the relay + target decisions are unchanged.
// `population.interest` is appended — the interest-relay fix for the live defect:
// the CONSTANT three-field renewal a member sends every 30 s. A member that can only reach a root
// THROUGH its hub (the observed shape: the root's row is the hub's ssh forward, served on the hub and
// nowhere on the member) dialled that row, got a connection refusal, and recorded
// `population_transport_failed` forever, so a coordinator switch stalled at `members_reaching_target`.
// It is tier `none` (membership authorizes it, exactly like `population.read` /
// `population.member_read`) and its relay form is `relay.population.interest`
// (lib/hub-bridge-ops.js `registerRelayOps`), which runs the inner op on the target with the ORIGINAL
// caller's machine id. The append widens the SET only: the relay + target and the target's own trust
// file run exactly as they do for every other op.
// `relay.setup`
// and `relay.setup_state` are appended — the two names the hub's Machines-page routes dispatch to a
// MEMBER over the relay lane (`lib/relay-setup-op.js` `dispatchRelaySetupToMember` →
// `POST /api/hub-bridge/relay` on the target, which is what requires this membership). They are the
// update's OWN op names, not a `relay.<inner>` form: the target runs the relay-setup handler, whose
// body drives that box's own `/api/plugins/relay/setup` route in-process. The append widens the SET
// only — the relay + target decisions and the target's own trust file run exactly as they do for
// every other op (the hub dispatches; the MEMBER runs).
// `session_index.transfer` — tier `none`, machine-scoped, appended to
// only widen the SET (lib/session-index-transfer-op.js has the op's contract).
// `presence.read` —
// the same body as `GET /api/owner-presence`, appended to widen the SET only. Tier `read` and NOT
// machine-scoped: the caller is a session (an agent/tool call, or the owner door) exactly as it is
// for `machine.state` / `machine.diagnostics`, and lib/hub-bridge-access.js `decide()` refuses an
// empty caller session for any tier but `none` before it reads trust, so a `read` op can never be
// machine-scoped. The relay + target decisions, the target's own trust file and its op's tier gate
// run exactly as they do for every other op.
const RELAYABLE_OPS = Object.freeze(['exec', 'fs.read', 'fs.list', 'fs.put', ...PROGRAM_OPS, 'machine.state', 'population.member_read', 'population.interest', 'population.directory_announce', 'population.directory_read', 'session.read', 'machine.diagnostics', 'landing.forward', 'relay.setup', 'relay.setup_state', 'session_index.transfer', 'presence.read']);
// A relayable op that carries NO caller session — the link's authenticated machine
// id is its whole identity. lib/hub-bridge-box.js `_selectAndSend`'s local-origin lane normally proves
// the caller with `localSession(callerSessionId)`; for these ops that proof cannot exist (a fan-out leg
// is machine-level traffic, exactly like `population.read` over the inbound link), so the check is
// skipped for THEM ONLY and every other op keeps today's guard byte for byte. Exported beside
// RELAYABLE_OPS so the box lane and the op registry can never drift apart.
// `population.interest` joins it — the same interest-relay fix — an interest round is
// machine-level traffic too (the caller IS the member, proved by the link), and the relay must run it
// with that same machine id or `acceptInterest` would admit the hub instead of the member.
// The session-group replica trio joins
// it — a push, a digest round and a cross-machine close are machine-level replication traffic with no
// caller session of their own (the replicator sends `callerSessionId: ''`), so the caller-session
// proof cannot exist for them. The link's attested machine identity is still REQUIRED (the guard's
// `machineScoped` branch refuses an id-less link), so a non-peer never reaches the handler.
const MACHINE_SCOPED_RELAY_OPS = Object.freeze([
  'population.member_read', 'population.interest',
  // The directory pair is machine-level traffic too — the caller IS the member, proved
  // by the link (or by the relay's own `actor.machineInstanceId`), and there is no session to prove.
  'population.directory_announce', 'population.directory_read',
  'group.push', 'group.digest', 'group.close_members',
  // The session-index transfer joins them (its launchd caller sends no
  // session); the link's attested machine id is still required, so a non-peer never reaches it.
  'session_index.transfer',
]);
// The refresh budget used when the frame names no deadline, and the ceiling a
// frame's deadline can never raise the refresh above (a request is answered well inside its own
// deadline, so the refresh can only ever be a fraction of it).
const REFRESH_DEFAULT_BUDGET_MS = 5000;
// Low-connectivity: with no request
// deadline the refresh follows the machine's measured RTO (4 RTO, ceiling 20 s); the constant above stays
// the floor and REFRESH_MAX_BUDGET_MS still caps it.
const REFRESH_BUDGET = Object.freeze({ rtts: 4, ceilingMs: 20_000 });
const REFRESH_MAX_BUDGET_MS = 15000;
// A caller-session miss used to re-fetch the machine's whole catalog on EVERY bridge call from a session
// the hub's copy had dropped — measured at about one fetch a second for 90 min while a box's list stayed
// short. One refresh per machine per this window is enough to catch a genuinely new session; anything
// faster is the same short list asked for again. The module reads the clock through its injected `now`.
const BRIDGE_MISS_REFRESH_MIN_MS = 5000;
// The refresh map is keyed by machine instance id; an entry older than this is dead weight (the refresh
// it timed finished long ago), so it is swept on every insert. Comfortably above the 5 s window above.
const BRIDGE_MISS_REFRESH_SWEEP_MS = 60000;
// How long an
// access ask stays open after its last ACTIVITY — a raise, a re-ask, or a `memda_owner_ask_status` read
// naming it. Declared HERE — locally, next to the refusal that reports it — for the same reason the
// 24 h cap was: a refusal must name the ask's expiry without a store round trip. The ask store
// (lib/hub-bridge-pending.js) owns the same 1 800 000 ms as `ASK_IDLE_TTL_MS`, and the two values are
// the same number by contract. 30 min = 3 × the longest status long-poll (`waitMs <= 600000`), so a
// caller that keeps checking never loses its row; the store's 24 h cap still applies on top.
const ASK_IDLE_TTL_MS = 1800000;
// The structured fields a RELAYED refusal carries (lib/hub-bridge-ops.js `createRelayOp`
// rides the target's own refusal object on the throw as `targetRefusal`). An explicit list, never a
// blind copy: a locally thrown error may be a host error (fs/exec) whose own keys (`path`, `syscall`,
// `errno`) are not protocol fields. `askExpiresAt` is the one numeric member and is handled apart.
const RELAY_REFUSAL_FIELDS = Object.freeze([
  'tier', 'pendingId', 'servingMachine', 'servingName', 'callerMachine', 'callerName', 'callerSessionId',
]);
const errorSink = createErrorSink({ name: 'hub-bridge' });

// Default ON: `CTM_HUB_BRIDGE=0` turns the lane off on either side and
// every request answers the named `hub_bridge_disabled`.
registerFlag('CTM_HUB_BRIDGE', {
  kind: 'bool',
  default: true,
  desc: 'Box->hub request lane over the hub-dialed CONTROL WebSocket; 0 disables it and answers hub_bridge_disabled',
});

// name -> { tier, run(args, callCtx) }. Registers only `ping`; later ops add ops through
// `registerOp` (the exported seam).
const OPS = new Map();
// machineInstanceId -> in-flight count. A per-process bound, never persisted.
const _inFlight = new Map();
// machineInstanceId -> the ms instant of the last miss refresh this process started. In memory only: the
// bound is a rate limit on a burst, not state anyone needs across a restart.
const _lastRefreshAt = new Map();

let _deps = null;

const DEFAULT_DEPS = {
  selfIdentity: () => ({ instanceId: '', displayName: '' }),
  // This machine's registry rows — the
  // SAME source lib/hub-bridge-box.js's own `localMembers` dep is wired to at boot
  // (lib/remote-machine-catalog.js `machineRows`), so the roster the hub announces and the box's own
  // view of its members can never drift. Lazy inside the default, so this leaf stays light at load —
  // the hello is built on link (re)connects, never on the hot path — and an absent/throwing read is an
  // empty roster (see `_helloMembers`), never a failed hello.
  localMembers: () => require('./remote-machine-catalog').machineRows(),
  getMirrorSessionMachine: () => null,
  now: () => Date.now(),
  // The reach-link store reader, injectable so a test can fake a link kind without a real
  // dialer/grant. The production default is exactly today's inline `require('./reach-links')`.
  getLinkStore: () => require('./reach-links').getLinkStore(),
  // (entry) => void. Wired to lib/hub-bridge-access.js's `audit` at boot; absent in the unit
  // tests that drive the dispatcher directly (a missing sink is a no-op, never a crash).
  audit: null,
  // ({machineId, callerSessionId, tier, op, machineName, args}) => decision. Wired to
  // lib/hub-bridge-access.js's `decide` at boot. Absent -> a gated op is refused, never run ungated.
  decide: null,
  // (machineInstanceId) => Promise. Wired to the catalog's fetchCatalog at
  // boot; the ONE bounded refresh a missed caller-session check is allowed. Absent -> no refresh at
  // all (the earlier behaviour: a miss is refused outright).
  refreshMachineCatalog: null,
  setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn: (timer) => clearTimeout(timer),
};

function configure(deps = {}) {
  _deps = { ...DEFAULT_DEPS, ...(deps || {}) };
  return _deps;
}

function _d() {
  return _deps || DEFAULT_DEPS;
}

// The refusal dedupe map, created lazily over the LIVE deps so a `configure()` after
// the first refusal is honoured (the same laziness `_store()` in lib/hub-bridge-access.js uses). The
// sink is `_audit` — the same best-effort writer every executed op already goes through — and the clock
// is the injected one, so a test drives the 60 s window without waiting on the wall clock.
let _refusalAudit = null;
function _refusals() {
  if (!_refusalAudit) {
    _refusalAudit = createRefusalAudit({
      audit: (row) => _audit(row),
      now: () => Number(_d().now()) || 0,
    });
  }
  return _refusalAudit;
}

/** Flag read at CALL time so a test can flip CTM_HUB_BRIDGE per-process (never at module load). */
function isEnabled() {
  return boolFlag('CTM_HUB_BRIDGE', true);
}

/** This hub's own identity ({instanceId, displayName}); '' when identity is not ready yet. */
function selfIdentity() {
  const d = _d();
  try {
    const identity = typeof d.selfIdentity === 'function' ? d.selfIdentity() : null;
    return {
      instanceId: String((identity && identity.instanceId) || ''),
      displayName: String((identity && identity.displayName) || ''),
    };
  } catch {
    // expected: identity is unready early in boot — the hello is simply not sent (see below).
    return { instanceId: '', displayName: '' };
  }
}

/**
 * The id as the ONE continuity walk resolves it — a machine's PROVEN earlier id maps
 * to its current id; an id with no alias (and every id before the mirror is loaded) is itself. Never
 * throws: a mirror fault leaves the raw id standing rather than hiding or mis-naming a machine.
 */
function _canonicalMachineId(value) {
  const id = String(value == null ? '' : value);
  if (!id) return id;
  try {
    return canonicalMachineId(id) || id;
  } catch {
    // expected: a continuity-mirror fault must not drop a member — the raw id stands
    return id;
  }
}

/**
 * The member roster — this machine's
 * ENABLED registry rows minus itself, each reduced to `{instanceId, displayName}`. Pure, and shared:
 * lib/hub-bridge-box.js `_localMemberRows()` filters its own injected rows through this same function,
 * so a hub's announced roster and that machine's local-member view can never drift apart. A row that is
 * not an object, a row disabled by the user, and this machine's OWN row are dropped; a non-array (an
 * unready or faulting read) is simply "no members".
 *
 * An id with a PROVEN alias is folded into its current id and de-duplicated, so a
 * machine that re-minted its id is announced (and viewed locally) ONCE, under the live id — never as a
 * second, unreachable member. With no alias recorded the walk is the identity, so the roster is exactly
 * today's.
 *
 * @param {Array<object>} rows           registry rows (lib/remote-machine-catalog.js `machineRows`)
 * @param {string} selfInstanceId        this machine's id, always excluded
 * @returns {Array<{instanceId: string, displayName: string}>}
 */
function memberRoster(rows, selfInstanceId) {
  if (!Array.isArray(rows)) return [];
  const selfId = _canonicalMachineId(selfInstanceId);
  const out = [];
  const at = new Map(); // canonical id -> index in `out`
  for (const row of rows) {
    if (!row || typeof row !== 'object' || row.enabled === false) continue;
    const rawId = String(row.instanceId == null ? '' : row.instanceId);
    // Fold a machine's PROVEN earlier id into its current id, so the roster a hub
    // announces (and the box's local-member view) names each machine ONCE, under the live id. An id
    // with no alias is itself, so this is byte-for-byte today's roster when no alias is recorded.
    const instanceId = _canonicalMachineId(rawId);
    if (instanceId === selfId) continue;
    const displayName = String(row.displayName == null ? '' : row.displayName);
    const existing = at.get(instanceId);
    if (existing === undefined) {
      at.set(instanceId, out.length);
      out.push({ instanceId, displayName });
    } else if (rawId === instanceId) {
      // The row that CARRIES the current id wins the display name over a folded earlier-id row.
      out[existing] = { instanceId, displayName };
    }
  }
  return out;
}

/** The roster `controlHelloFrame()` announces: the injected rows through `memberRoster`, `[]` on a fault. */
function _helloMembers(selfInstanceId) {
  const d = _d();
  if (typeof d.localMembers !== 'function') return [];
  try {
    return memberRoster(d.localMembers(), selfInstanceId);
  } catch (error) {
    // REPORT: a registry fault announces no members — a hello that names a stale roster would route a
    // box's `machine=<name>` at a machine that is gone; an empty list only costs the box one sentence.
    errorSink.report('hello-members', error);
    return [];
  }
}

/**
 * The `hub-bridge-hello` frame the CONTROL link sends right after its client-info, or `null`
 * when this process has no identity to name yet. A hello that names no hub would be worse than no
 * hello: the box would key a socket to '' and could never route a request back to it.
 *
 * Additive `members` — the machines this hub can reach, so a box session can name a
 * sibling with `machine=<name>` instead of improvising ssh. Additive on the wire: a box that does not
 * know the field ignores it, and a fault is `[]`, never a missing field.
 */
function controlHelloFrame() {
  const self = selfIdentity();
  if (!self.instanceId) return null;
  return {
    type: 'hub-bridge-hello',
    v: BRIDGE_VERSION,
    hubInstanceId: self.instanceId,
    hubDisplayName: self.displayName,
    members: _helloMembers(self.instanceId),
    // Additive — an old box ignores them, and a re-hello carries the SAME
    // incarnation (minted once per process) but a fresh hostBootAt only if the host was not rebooted.
    incarnation: INCARNATION,
    hostBootAt: hostBootAt(),
  };
}

/**
 * Register an op. `def.run(args, callCtx)` is async and its resolved value is the response
 * `result`; a throw carrying a protocol-shaped `error.code` becomes that named code, and any other
 * throw becomes `{ok:false, error:{code:'op_failed'}}` (never a crash).
 *
 * `def.audit(args, outcome)` is OPTIONAL —
 * `runLocalOp` asks it before writing the audit row, and a `false` skips that row. It is kept
 * on the registered def — a def that carries one must not silently lose it here.
 */
function registerOp(name, def) {
  if (typeof name !== 'string' || !name) throw new TypeError('registerOp: name must be a non-empty string');
  if (!def || typeof def.run !== 'function') throw new TypeError(`registerOp(${name}): def.run must be a function`);
  OPS.set(name, {
    tier: String(def.tier || 'none'),
    run: def.run,
    audit: typeof def.audit === 'function' ? def.audit : null,
    // A MACHINE-SCOPED op has
    // no caller SESSION — the link's authenticated machine id is its whole identity. `handleRequest`
    // then skips its caller-session ownership check for this op and nothing else; an op that does not
    // ask for it keeps today's guard byte for byte.
    machineScoped: def.machineScoped === true,
  });
}

function listOps() {
  return [...OPS.keys()].sort();
}

/**
 * Is this the SIGNED direct peer link?
 * True only for `{kind:'peer', sessionAttested:true}` — the shape lib/api/hub-bridge-peer.js builds
 * after it verified the caller's Ed25519 signature. Exactly this link kind skips the mirror check;
 * every other link kind (and an un-attested peer link) keeps today's behaviour byte for byte.
 *
 * The RELAY link
 * (`{kind:'relay', sessionAttested:true, relayedBy}`) is the second such kind, accepted here for the
 * same reason and nothing more: the caller is the HUB, authenticated by its peer bearer, and it
 * attests the `actor` it relays for exactly as the peer route attests the keyid it verified. The
 * relayed caller machine is not a hub that mirrors this machine's sessions, so the mirror lookup could
 * only ever miss — attribution replaces it, and the session-scoped guards (a session AND a machine
 * identity are required) still run.
 */
function _isAttestedPeerLink(link) {
  return !!link && (link.kind === 'peer' || link.kind === 'relay') && link.sessionAttested === true;
}

/** The reach-link store, through the injectable dep bag, so a test can fake a link kind. */
function _getLinkStore() {
  return _d().getLinkStore();
}

/**
 * The hub bridge never rides a SESSION-PLANE reach leg.
 * A pool uplink ('pool') carries the full machine plane by design, and an attested peer link is
 * already full-plane and cryptographically attributed. Neither is a session-plane reach leg.
 */
function _isSessionPlaneReachPeer(link, machineInstanceId) {
  if (_isAttestedPeerLink(link)) return false;          // Attribution already proved identity
  const id = String(machineInstanceId || '');
  if (!id) return false;
  try {
    const live = _getLinkStore().live(id);
    return !!live && live.kind !== 'pool';
  } catch {
    return false; // expected: no reach-link store ⇒ nothing is reached over a link
  }
}

/**
 * The live row's link KIND for a machine this guard just refused — 'grant'
 * when the row carries none (the back-compat rule, lib/reach-links.js:176). It is read ONLY on the
 * refusal path, so the accept path keeps its single store read, and the boolean predicate above keeps
 * its contract (no tuple) for the callers and tests pinned.
 */
function _reachLinkKind(machineInstanceId) {
  try {
    const live = _getLinkStore().live(String(machineInstanceId || ''));
    return String((live && live.kind) || 'grant');
  } catch {
    return 'grant'; // expected: no reach-link store ⇒ the row that refused carries no kind
  }
}

/**
 * The LANE a request arrived on,
 * read off the link this process received the frame on and mapped into the closed vocabulary the
 * pending row records (`control` | `peer` | `demand` | `relay`). An unrecognised (or absent) link kind
 * is '' — "the lane could not be determined" — never a guess: this value is diagnostic, and a wrong
 * lane is worse than none. Nothing here is trusted for identity (identity is still `link.machineInstanceId`
 * alone) and nothing here is consulted by a decision.
 *
 * Today the CONTROL socket (lib/remote-machine-link.js `_newLink`, kind 'control') and the signed peer
 * route (lib/api/hub-bridge-peer.js, kind 'peer') are the two kinds that reach this dispatcher; the
 * demand route deliberately presents itself as a control link (`{kind:'control'}`,
 * lib/api/hub-bridge-demand.js), so it is recorded as 'control' — `demand` and `relay` are in the
 * vocabulary for the link kinds that name themselves that way.
 */
function _linkLane(link) {
  const kind = String((link && link.kind) || '');
  switch (kind) {
    case 'control':
    case 'peer':
    case 'demand':
    case 'relay':
      return kind;
    default:
      return '';
  }
}

/** The machine that owns `callerSessionId`, or '' — the ownership resolver (read off the link). */
function _ownerMachine(callerSessionId) {
  const d = _d();
  if (!callerSessionId || typeof d.getMirrorSessionMachine !== 'function') return '';
  try {
    const mirror = d.getMirrorSessionMachine(callerSessionId);
    if (!mirror) return '';
    // The resolver returns `machineInstanceId`; accept `instanceId` too so a caller that
    // forwards the raw catalog row is not silently refused.
    return String(mirror.machineInstanceId || mirror.instanceId || '');
  } catch {
    // REPORT via the refusal below: a resolver fault is "cannot prove ownership", which is a refusal.
    return '';
  }
}

/** A result over 1 MiB is truncated, never silently dropped. */
function _capResult(result) {
  const value = result === undefined ? null : result;
  let text;
  try {
    text = JSON.stringify(value);
  } catch {
    // A result that is not JSON-serialisable can never cross the lane: report it as a truncation
    // rather than throwing inside the reply.
    return { ok: true, truncated: true, result: { truncated: true, preview: '' } };
  }
  if (Buffer.byteLength(text, 'utf8') <= RESULT_MAX_BYTES) return { ok: true, result: value };
  const preview = Buffer.from(text, 'utf8').subarray(0, RESULT_MAX_BYTES).toString('utf8');
  return { ok: true, truncated: true, result: { truncated: true, preview } };
}

function _audit(entry) {
  const d = _d();
  if (typeof d.audit !== 'function') return;
  try {
    d.audit(entry);
  } catch {
    // expected: the audit sink is best-effort — a sink fault must never fail a reply.
  }
}

/**
 * The access decision for a gated op. `deps.decide` is lib/hub-bridge-access.js's
 * `decide` in production; a missing dep FAILS CLOSED (`hub_bridge_denied`) rather than running a
 * gated op ungated — an unwired bridge must never be an ambient grant.
 */
function _decide(request) {
  const d = _d();
  if (typeof d.decide !== 'function') return { allow: false, code: 'hub_bridge_denied' };
  try {
    const decision = d.decide(request);
    if (decision && typeof decision === 'object') return decision;
  } catch {
    // REPORT via the refusal below: a fault inside the access decider is "cannot prove a grant".
    return { allow: false, code: 'hub_bridge_denied' };
  }
  return { allow: false, code: 'hub_bridge_denied' };
}

/** The refusal a caller the owner vetoed gets, before a machine-scoped op reads or writes anything. */
const MACHINE_VETO_CODE = 'peer_access_denied';

/**
 * The MACHINE-level half of the
 * access decision, for a `tier: 'none'` op that must still honour the owner's `never`.
 *
 * A machine-scoped, `tier:'none'` op skips the tier gate above by construction — the per-(machine,
 * session) GRANT cannot exist for a machine-originated one-shot — but that must not make the owner's
 * veto unenforceable (`decide()` in lib/hub-bridge-access.js answers `allow` for `none` BEFORE it reads
 * the trust policy). Such an op therefore re-runs the SAME decider the tiered ops use, through this
 * dispatcher's own `_decide` seam, in its IDENTITY-ONLY form: every machine-level refusal runs — a
 * `never` machine, a remembered deny, a caller that names no session at all — and then it STOPS. No
 * grant lookup and no pending row are performed, which is exactly right here: the op's own admission
 * (for the phone-access ops) is what lets the call through, and the veto is all that is left to
 * honour. The plain `read`/`exec` tiers cannot be used instead — an `ask` machine would hang on a
 * pending approval no owner surface can answer.
 *
 * @param {{machineInstanceId?:string, callerSessionId?:string}} [callCtx] the dispatcher's call context
 * @param {string} op the op name (audit/ask attribution only)
 * @param {object} [args] the op args (ask attribution only)
 * @returns {Error|null} the refusal, carrying `.code`, or null when the caller may proceed
 */
function callerVetoError(callCtx, op, args) {
  const ctx = callCtx && typeof callCtx === 'object' ? callCtx : {};
  // Identity comes from the LINK, never the body. A link that names no machine identifies
  // nobody, and the machineScoped guard in `handleRequest` refuses that before any op runs.
  const machineId = String(ctx.machineInstanceId == null ? '' : ctx.machineInstanceId);
  if (!machineId) return null;
  const verdict = _decide({
    machineId,
    callerSessionId: String(ctx.callerSessionId == null ? '' : ctx.callerSessionId),
    tier: 'read',
    op,
    args,
    identityOnly: true,
  });
  if (verdict && verdict.allow === true) return null;
  return Object.assign(
    new Error(`hub-bridge: ${MACHINE_VETO_CODE} (the owner's policy refuses this caller: ${String((verdict && verdict.code) || 'no_decision')})`),
    { code: MACHINE_VETO_CODE },
  );
}

/**
 * Should this run write an audit row?
 * An op without `def.audit` always does (the earlier behavior, unchanged); an op that carries one
 * is asked, and `false` skips the row. A filter that THROWS is "cannot prove the row is noise", so
 * the row is written — a fault here can never quiet the lane.
 */
function _shouldAudit(def, opArgs, outcome) {
  if (typeof def.audit !== 'function') return true;
  try {
    return def.audit(opArgs, outcome) !== false;
  } catch {
    // REPORT via the row itself: an audit filter fault must never DROP an audit row.
    return true;
  }
}

/**
 * The audit row's `{ok, code}` for one executed op. A THROW (or a missing code) is
 * the `outcome.error` refusal exactly as before; an op that RESOLVED an object with `ok === false`
 * and a non-empty string `code` — the protocol's own refusal frame, which `population.member_read`
 * returns verbatim — is audited as a refusal with THAT code. Anything else is a success.
 *
 * The op's return value reaches the caller unchanged; only this row reads it.
 */
function _auditVerdict(outcome) {
  if (!outcome || outcome.ok !== true) {
    const code = outcome && outcome.error && typeof outcome.error.code === 'string' && outcome.error.code
      ? outcome.error.code
      : 'op_failed';
    return { ok: false, code };
  }
  const result = outcome.result;
  if (result && typeof result === 'object' && !Array.isArray(result) && result.ok === false
    && typeof result.code === 'string' && result.code) {
    return { ok: false, code: result.code };
  }
  return { ok: true, code: '' };
}

function _decrement(machineInstanceId) {
  const left = Math.max(0, (Number(_inFlight.get(machineInstanceId)) || 1) - 1);
  if (left) _inFlight.set(machineInstanceId, left);
  else _inFlight.delete(machineInstanceId);
}

/**
 * Run ONE registered op
 * LOCALLY with the SAME in-flight cap, audit row and result cap `handleRequest` applies to its own
 * tail. This is the owner-run primitive the relay route (lib/api/hub-bridge.js `handleRelay`) calls
 * on the TARGET: the op code, the limits and the audit shape are byte-for-byte the local lane's, so
 * a relayed op can never be a wider or quieter run than the hub's own.
 *
 * `ctx.via` is the audit's `via` value (the relay path passes `relay:<hubInstanceId>`; the local
 * lane passes its access decision's `via`). Callers own every decision BEFORE this point: identity,
 * access, veto. This function only looks up the op, bounds it and audits it.
 *
 * @param {string} op
 * @param {object} args
 * @param {{ machineInstanceId: string, callerSessionId: string, via: string, link?: object }} ctx
 * @returns {Promise<{ ok: true, result: any, truncated?: boolean } | { ok: false, error: { code: string, message: string } }>}
 */
async function runLocalOp(op, args, ctx = {}) {
  const callCtx = ctx && typeof ctx === 'object' ? ctx : {};
  const machineInstanceId = String(callCtx.machineInstanceId || '');
  const callerSessionId = String(callCtx.callerSessionId || '');
  const opArgs = args === undefined ? {} : args;

  const def = OPS.get(op);
  if (!def) return { ok: false, error: { code: 'op_unknown', message: `unknown bridge op: ${op}` } };
  if ((Number(_inFlight.get(machineInstanceId)) || 0) >= MAX_IN_FLIGHT) {
    return { ok: false, error: { code: 'hub_busy', message: `${MAX_IN_FLIGHT} requests already in flight for machine ${machineInstanceId}` } };
  }

  const startedAt = _d().now();
  _inFlight.set(machineInstanceId, (Number(_inFlight.get(machineInstanceId)) || 0) + 1);
  let outcome;
  try {
    const result = await def.run(opArgs, {
      link: callCtx.link,
      machineInstanceId,
      callerSessionId,
      op,
      tier: def.tier,
      now: startedAt,
      hubInstanceId: selfIdentity().instanceId,
    });
    outcome = { ok: true, result };
  } catch (error) {
    // An op refuses with a NAMED code by throwing `Object.assign(new Error(msg), {code})`
    // (lib/hub-bridge-ops.js). A throw with no usable code stays `op_failed` — the lane never
    // invents a code, and never leaks a non-protocol string into the frame.
    const raw = error && typeof error.code === 'string' ? error.code : '';
    const code = /^[a-z][a-z0-9_]{0,39}$/.test(raw) ? raw : 'op_failed';
    const refusal = { code, message: (error && error.message) || String(error) };
    // The pair refusal that
    // `createRelayOp` throws carries `tier` and `pendingId` — the approver hint a caller needs. Copy
    // each when it is a non-empty string, so the local-origin lane (whose ONLY gate is the pair
    // decision) and the existing box->box lane both keep the hint. A throw without them is unchanged.
    if (error && typeof error.tier === 'string' && error.tier) refusal.tier = error.tier;
    if (error && typeof error.pendingId === 'string' && error.pendingId) refusal.pendingId = error.pendingId;
    // The RELAY pair refusal
    // (lib/hub-bridge-relay-ops.js `_relayRefusal`) carries the same ask riders the local lane's
    // `_gateRefusal` does — `shortRef` / `askTitle` (the card's own cue and title) and `askExpiresAt`.
    // They are copied here for the same reason `tier`/`pendingId` above are: a rider that never leaves
    // this process is a rider the agent cannot act on — an agent would name an ask the owner's
    // inbox never showed. Each is copied only when it is present, so a throw
    // without them is unchanged, byte for byte.
    if (error && typeof error.shortRef === 'string' && error.shortRef) refusal.shortRef = error.shortRef;
    if (error && typeof error.askTitle === 'string' && error.askTitle) refusal.askTitle = error.askTitle;
    if (error && Number.isFinite(error.askExpiresAt)) refusal.askExpiresAt = error.askExpiresAt;
    // The chrome-door refusals carry the two facts a caller needs to act
    // (lib/hub-bridge-ops.js `_refuseFromOutcome`): `origin` — the page origin the owner must approve,
    // `null` when the call had no grantable origin at all — and `arg`, the single argument the door
    // refused (e.g. `filePath`). Both ride the frame's `error`, so the demand/relay lanes and the
    // /api/hub-bridge/call JSON see them; a throw without them is unchanged.
    if (error && (typeof error.origin === 'string' || error.origin === null)) refusal.origin = error.origin;
    if (error && typeof error.arg === 'string' && error.arg) refusal.arg = error.arg;
    // A RELAYED refusal is the
    // TARGET's own, and the hub's caller sees it VERBATIM — `createRelayOp` (lib/hub-bridge-ops.js)
    // rides the target's structured refusal object on the throw, and every field it names
    // (`servingMachine`/`servingName` WHERE, `callerMachine`/`callerName`/`callerSessionId` WHO,
    // `tier`+`pendingId`+`askExpiresAt` the ask to approve and its expiry) is copied here. Without
    // this the caller could only recover the ask by parsing the message (the flattening incident).
    const target = error && typeof error === 'object' && error.targetRefusal && typeof error.targetRefusal === 'object'
      ? error.targetRefusal
      : null;
    if (target) {
      for (const key of RELAY_REFUSAL_FIELDS) {
        if (typeof target[key] === 'string' && target[key]) refusal[key] = target[key];
      }
      if (Number.isFinite(target.askExpiresAt)) refusal.askExpiresAt = target.askExpiresAt;
    }
    outcome = { ok: false, error: refusal };
  } finally {
    _decrement(machineInstanceId);
  }

  // Every EXECUTED op is audited, tier-'none' ones included — unless the op carries a
  // `def.audit` filter that says this run is noise (fs.put's successful chunks: a 64 MiB put is
  // ~410 of them, and the commit row already names the file). The sink digests `args`; the raw args
  // never leave this process: a relayed run names the hub in `via`
  // (`relay:<hubInstanceId>`) — the target keeps its own record of the run.
  if (_shouldAudit(def, opArgs, outcome)) {
    // An op may RESOLVE a refusal
    // (`{ok:false, code}`) instead of throwing one — `population.member_read` returns the member's
    // own envelope verbatim — and the row used to call that `ok:true` with an empty code, which is
    // exactly the leg the hub outage hid for hours. The audit row now reports what the
    // op RETURNED. The caller's result is untouched (below).
    const verdict = _auditVerdict(outcome);
    _audit({
      at: startedAt,
      machineId: machineInstanceId,
      callerSessionId,
      op,
      tier: def.tier,
      via: typeof callCtx.via === 'string' && callCtx.via ? callCtx.via : 'none',
      // The relay resolver's own provenance (`createRelayOp` passes it on its local run) —
      // present only when a relay op set it, so no other audit row grows a key.
      ...(typeof callCtx.resolveVia === 'string' && callCtx.resolveVia ? { resolveVia: callCtx.resolveVia } : {}),
      // The peer lane's ADDITIVE lane marker
      // (`lane:'peer'`), passed through `ctx` by `handleRequest`. Every other lane writes no key at
      // all, so no existing audit row grows a field.
      ...(typeof callCtx.lane === 'string' && callCtx.lane ? { lane: callCtx.lane } : {}),
      // The RELAY lane's own marker —
      // the hub that relayed the call, read off the link (`handleRequest` passes it) and present only
      // when the link carries one, so no other row grows a key.
      ...(callCtx.link && String(callCtx.link.relayedBy || '') ? { relayedBy: String(callCtx.link.relayedBy) } : {}),
      args: opArgs,
      ok: verdict.ok,
      code: verdict.code,
      ms: Math.max(0, _d().now() - startedAt),
    });
  }

  if (!outcome.ok) return { ok: false, error: outcome.error };
  return _capResult(outcome.result);
}

/**
 * ONE catalog refresh for the machine behind this request, bounded by the
 * request's own deadline. A caller session created moments ago may simply be newer than this hub's
 * copy of that machine's session list, so a miss is worth one refresh — never a loop, and never
 * unbounded: the refresh races a timer, the timer is cleared either way, and a fault reads as "no
 * refresh happened" (the caller is then refused exactly as before).
 *
 * The refresh is also RATE LIMITED per machine (`BRIDGE_MISS_REFRESH_MIN_MS`): a session the hub's
 * copy has dropped stays dropped for as long as the box's list is short, so every bridge call from it
 * used to re-fetch the whole list. A refresh started for this machine inside the window returns
 * `false` WITHOUT fetching — the caller is then refused exactly as a second miss is today.
 *
 * @returns {Promise<boolean>} true when the refresh finished inside its budget (its own result is
 *   irrelevant — the caller re-checks ownership, which is the only authority).
 */
async function _refreshCatalogOnce(machineInstanceId, deadlineMs) {
  const d = _d();
  if (!machineInstanceId || typeof d.refreshMachineCatalog !== 'function') return false;
  const now = Number(d.now()) || 0;
  const last = _lastRefreshAt.get(machineInstanceId);
  if (last !== undefined && now - last < BRIDGE_MISS_REFRESH_MIN_MS) return false;
  // Bound the map on insert: an entry older than the sweep age can no longer hold the rate limit, so it
  // is dropped here rather than in a timer — a machine that never refreshes again leaves nothing behind.
  for (const [id, at] of _lastRefreshAt) {
    if (now - at > BRIDGE_MISS_REFRESH_SWEEP_MS) _lastRefreshAt.delete(id);
  }
  // Record BEFORE the fetch: the window is on the START of a refresh, so a refresh that runs long is
  // still not restarted on top of itself by a frame that arrives while it is in flight.
  _lastRefreshAt.set(machineInstanceId, now);
  const requested = Number(deadlineMs);
  const budget = Math.max(
    1,
    Math.min(Number.isFinite(requested) && requested > 0
      ? requested
      : require('./link-quality-wiring').linkBudgetMs(machineInstanceId, REFRESH_DEFAULT_BUDGET_MS, REFRESH_BUDGET), REFRESH_MAX_BUDGET_MS),
  );
  let timer = null;
  const expired = Symbol('refresh_expired');
  const timeout = new Promise((resolve) => {
    timer = d.setTimeoutFn(() => resolve(expired), budget);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => d.refreshMachineCatalog(machineInstanceId)),
      timeout,
    ]);
    return outcome !== expired;
  } catch {
    // REPORT via the caller's refusal: a refresh fault is "cannot prove ownership", which is a refusal.
    return false;
  } finally {
    if (timer) {
      try {
        d.clearTimeoutFn(timer);
      } catch {
        // expected: the injected timer already fired.
      }
    }
  }
}

/**
 * One REFUSED frame -> the `extra` fields and the sentence
 * the requester reads. A refusal names WHO was refused, WHERE and which layer — this machine
 * (`servingMachine`/`servingName`, its own instance id / display name), the caller's PINNED link id
 * name (never the frame), the caller session and the tier — and, for an ASK, the card's own
 * `"<title>" (#<ref>)`: the shared cue `ownerAskShortRef` mints, never a bare 36-char UUID (the
 * incident). `accessAskTitle` is the requester-side twin of the card title (the merged-card
 * suffix is a render detail of a later frame, so a fresh single-tier refusal passes `mergedRead:
 * false`). `pendingId` stays in `extra` for compatibility; it is no longer spelled in the prose.
 * Pure: `now` supplies the ask's expiry, and nothing is read from or written to any store.
 *
 * @param {{code: string, tier: string, servingMachine: string, servingName: string, callerMachine: string,
 *   callerName: string, callerSessionId: string, pendingId: string, callerSessionTitle: string,
 *   now: () => number}} fields
 * @returns {{extra: object, message: string}}
 */
function _gateRefusal(fields) {
  const { code, tier, servingName, callerName, callerSessionId, pendingId } = fields;
  const ask = code === 'hub_grant_required';
  // `access:<pendingId>` is the same id `accessAsks` stamps, so the ref is the first
  // eight hex characters of the pending UUID — the shared cue on both screens.
  const shortRef = pendingId ? ownerAskShortRef(`access:${pendingId}`) : '';
  const askTitle = ask
    ? accessAskTitle({
      callerSessionTitle: fields.callerSessionTitle,
      callerMachineName: callerName,
      tier,
      machineName: servingName,
    })
    : '';
  const extra = {
    tier,
    servingMachine: fields.servingMachine,
    servingName,
    callerMachine: fields.callerMachine,
    callerName,
    callerSessionId,
  };
  if (ask) {
    extra.pendingId = pendingId; // denied/anonymous refusals carry none
    // The ask's own absolute expiry, in ms — the machine-readable twin of the sentence
    // below, which a Memda tool (or the phone) can render as a countdown without parsing prose. Since
    // that instant is 30 min after the last ACTIVITY (the same `ASK_IDLE_TTL_MS` the store prunes
    // on), not 24 h: a session that stopped checking closes its own card.
    extra.askExpiresAt = fields.now() + ASK_IDLE_TTL_MS;
    // The two fields the refusal body gains — the shared cue and the card title.
    extra.shortRef = shortRef;
    extra.askTitle = askTitle;
  }
  // The denied form says the owner refused on this machine (there is no ask to approve) and
  // adds `(#ref)` when a ref IS known, so the owner can still match the card. The last form is the
  // old no-code fallback. The required form is the template, verbatim: the card's `"<title>" (#<ref>)`,
  // HOW LONG it stays open (while the session keeps checking, not a fixed 24 h), the tool that
  // reads its state, and that one Allow covers every route.
  const message = code === 'hub_grant_denied'
    ? `${tier} on ${servingName} is not granted for session ${callerSessionId} (from ${callerName}); it was denied by the owner on ${servingName}${shortRef ? ` (#${shortRef})` : ''}`
    : ask
      ? `${tier} on ${servingName} is not granted for session ${callerSessionId} (from ${callerName}); the owner must allow "${askTitle}" (#${shortRef}) in the need-you inbox — it stays open while this session keeps checking (memda_owner_ask_status with wait_s) and closes 30 min after the last check; check it with memda_owner_ask_status {"ref":"${shortRef}","machine":"${servingName}"} before asking the owner, and pass wait_s to wait for the decision; one Allow covers this session on every route for 1 h`
      : `${tier} is not granted for session ${callerSessionId} on ${servingName}`;
  return { extra, message };
}

/**
 * Handle one `hub-bridge-request` off `link`, writing EXACTLY ONE `hub-bridge-response` through
 * `send` (wired to the link's upstream send). Never throws and never rejects.
 *
 * @param {object} link   the hub's CONTROL link (its `machineInstanceId` is the pinned identity)
 * @param {object} frame  the box's request frame
 * @param {(frame: object) => any} send  the upstream send for that link
 * @returns {Promise<object|null>} the frame that was sent (null when there is nothing to send to)
 */
async function handleRequest(link, frame, send) {
  if (typeof send !== 'function') return null;
  const rid = frame && typeof frame.rid === 'string' ? frame.rid : '';
  const reply = (payload) => {
    const body = { type: 'hub-bridge-response', v: BRIDGE_VERSION, rid, ...payload };
    try {
      send(body);
    } catch {
      // expected: the CONTROL link died mid-reply; the box's own deadline owns that case.
    }
    return body;
  };
  const fail = (code, message, extra) => reply({
    ok: false,
    error: { code, message: String(message == null ? code : message), ...(extra || {}) },
  });

  if (!isEnabled()) return fail('hub_bridge_disabled', 'CTM_HUB_BRIDGE=0 on the hub');
  if (!frame || typeof frame !== 'object' || frame.v !== BRIDGE_VERSION) {
    return fail('bad_request', `unsupported bridge version: ${frame && frame.v}`);
  }
  if (!rid || rid.length > RID_MAX) {
    return fail('bad_request', `rid must be a non-empty string of at most ${RID_MAX} characters`);
  }
  const op = typeof frame.op === 'string' ? frame.op : '';
  const def = OPS.get(op);
  if (!def) return fail('op_unknown', `unknown bridge op: ${op}`);
  let argsText;
  try {
    argsText = JSON.stringify(frame.args === undefined ? null : frame.args);
  } catch {
    return fail('bad_request', 'args is not JSON-serialisable');
  }
  if (Buffer.byteLength(argsText, 'utf8') > ARGS_MAX_BYTES) {
    return fail('args_too_large', `args exceeds ${ARGS_MAX_BYTES} bytes`);
  }

  const machineInstanceId = String((link && link.machineInstanceId) || '');
  // The hub bridge is NOT part of the session plane, so it never rides a
  // SESSION-PLANE reach link (kind absent or 'grant'). A live 'pool' uplink is full-plane by design
  // and an attested peer link is already attributed, so neither is refused here.
  if (_isSessionPlaneReachPeer(link, machineInstanceId)) {
    // ADDITIVE only — `code` and `message` stay byte-identical (forward.js:95
    // and lib/hub-bridge-population-ops.js:61 match on the code, and the integration tests pin the
    // message). The kind and the repair ride beside them so the refusal an operator cannot otherwise
    // act on names its repair.
    return fail('hub_bridge_not_on_reach', `machine ${machineInstanceId} is reached over a link; the hub bridge never rides a reach link`, {
      linkKind: _reachLinkKind(machineInstanceId),
      nextStep: remedyFor('hub_bridge_not_on_reach'),
    });
  }
  const callerSessionId = typeof frame.callerSessionId === 'string' ? frame.callerSessionId : '';
  // Identity comes from the LINK, never the body. A session this hub does not mirror from
  // THIS machine is refused — the caller can act only for its own sessions.
  //
  // A MACHINE-SCOPED op (lib/hub-bridge-population-ops.js) has no session at
  // all — the population read-through and the interest renewal are machine-level traffic, and the
  // hub's own op re-runs its full guard set on `callCtx.machineInstanceId` (the id this hub pinned
  // at dial time). Only the caller-session check is skipped for such an op; the version, op,
  // argument-size, reach-link, in-flight, access and audit guards above and below are untouched, so a
  // session-scoped op keeps today's behaviour exactly.
  // A PEER link is the one link kind
  // whose caller machine is NOT a hub that mirrors this machine's sessions — siblings never mirror
  // each other (a box's mesh desired set is empty), so the mirror lookup could only ever miss. The
  // caller's machine identity is already PROVED by the route's signature verification (the link's
  // `machineInstanceId` is the verified keyid) and attested by `sessionAttested`, so attribution
  // REPLACES the mirror check for this link kind alone: no `_ownerMachine` call and no catalog
  // refresh. The session id is still required — it is what the per-op grant key and the audit row
  // carry — and machine-scoped ops keep their own branch untouched.
  if (def.machineScoped !== true && _isAttestedPeerLink(link)) {
    if (!callerSessionId || !machineInstanceId) {
      return fail('bad_request', 'a session-scoped op on an attested peer link requires a caller session and the caller machine identity');
    }
    // An ext: caller on the attested peer/relay branch keeps attribution from
    // the link, so only the op allow-list applies here. See lib/hub-bridge-ext-gate.js.
    const attestedGate = gateHubExtCaller({ callerSessionId, op, machineInstanceId, frame, attested: true });
    if (attestedGate && !attestedGate.ok) return fail(attestedGate.code, attestedGate.message);
  } else if (def.machineScoped !== true) {
    // An ext caller is attributed to the machine the LINK named
    // and never looked up or re-verified here. The decision is lib/hub-bridge-ext-gate.js
    // `gateHubExtCaller`; a uuid caller is `null` and keeps today's catalog check + refresh.
    const extGate = gateHubExtCaller({ callerSessionId, op, machineInstanceId, frame, attested: false });
    if (extGate && !extGate.ok) return fail(extGate.code, extGate.message);
    if (!extGate) {
      let owner = callerSessionId && machineInstanceId ? _ownerMachine(callerSessionId) : '';
      if (owner !== machineInstanceId && machineInstanceId && callerSessionId) {
        // The caller session may just be newer than this hub's copy of that
        // machine's session list. ONE bounded refresh of THAT machine, then re-check. No loop: a second
        // miss is the refusal below, and the refresh never widens the deadline the caller set.
        await _refreshCatalogOnce(machineInstanceId, frame.deadlineMs);
        owner = callerSessionId ? _ownerMachine(callerSessionId) : '';
      }
      if (!callerSessionId || !machineInstanceId || owner !== machineInstanceId) {
        return fail('caller_session_not_on_machine', `session ${callerSessionId || '(none)'} is not mirrored from machine ${machineInstanceId || '(unknown)'}`);
      }
    }
  } else if (!machineInstanceId) {
    // A machine-scoped op has no session to check, but it still needs an identity: a link that named
    // no machine identifies nobody, and the op must never run as the empty id.
    return fail('bad_request', 'a machine-scoped op requires an authenticated link identity');
  }

  if ((Number(_inFlight.get(machineInstanceId)) || 0) >= MAX_IN_FLIGHT) {
    return fail('hub_busy', `${MAX_IN_FLIGHT} requests already in flight for machine ${machineInstanceId}`);
  }

  // A gated op (tier !== 'none') needs an access decision BEFORE it runs.
  // A refusal is a NAMED, non-executed outcome — the op is NEVER run — but it IS now audited:
  // one `kind:'refusal'` row per (machineId, callerSessionId, tier, code) per 60 s, deduped through
  // lib/hub-bridge-refusal-audit.js so a retry storm cannot flood the file. `tier`/`pendingId` still
  // ride the error so the box's tool can tell the user exactly what to approve.
  let via = 'none';
  if (def.tier !== 'none') { // Gated ops run the access decision BEFORE the op (see _decideAccess).
    const access = _decideAccess({ def, op, frame, link, machineInstanceId, callerSessionId });
    if (access.refusal) return fail(access.refusal.code, access.refusal.message, access.refusal.extra);
    via = access.via;
  }

  // The run + in-flight bump + audit + result cap live in `runLocalOp` — the SAME
  // primitive the relay route calls on the target. The pre-check above and the access decision stay
  // here, so this lane's reply frames are byte-for-byte what they were before the extraction.
  const outcome = await runLocalOp(op, frame.args === undefined ? {} : frame.args, {
    link,
    // The audit row's additive lane marker — `'peer'` on the signed direct link, `'relay'`
    // on the relay target route (`handleRequest` is handed a `{kind:'relay'}` link there), absent (no
    // key) on every other lane. Read through the SAME accessor the pending row's `lane` uses, so the
    // audit row and the ask can never disagree about the lane a frame arrived on.
    lane: _isAttestedPeerLink(link) ? _linkLane(link) : '',
    machineInstanceId,
    callerSessionId,
    via,
  });
  if (!outcome.ok) return reply({ ok: false, error: outcome.error });
  // NAME THE EXECUTOR. A successful reply carries `servedBy` — this process's own
  // instance id, the machine that actually ran the op — so a caller can prove WHERE it executed. It is
  // strictly ADDITIVE: a refusal reply is unchanged, and the box passes the field through verbatim.
  return reply({ ...outcome, servedBy: selfIdentity().instanceId });
}

// The access decision for a gated op (tier !== 'none'), split out of
// `handleRequest` so that function stays inside its function-size budget. Returns `{ refusal }` when
// the op must NOT run (a NAMED, non-executed outcome that is also audited) or `{ via }` on an allow.
// Caller: `handleRequest`. Its `fail`/`reply` closure stays there; this returns the refusal tuple.
function _decideAccess({ def, op, frame, link, machineInstanceId, callerSessionId }) {
  const args = frame.args === undefined ? {} : frame.args;
  // A call to the CHROME DOOR is gated on identity only. Its aware ask is
  // origin-scoped — "may this session drive https://github.com" — and only the door executor can read
  // that origin off the call, so the dispatcher must not invent a generic row for it (the incident:
  // a box's `new_page` produced `{tier:'browser', kind:undefined, origin:undefined, op:'mcp.call'}`,
  // which no grant card can answer). The exemption names the door's OWN server constant, so every
  // other op AND every other MCP server keeps the path below byte for byte. The door still refuses
  // the call — it just owns the ask.
  //
  // `mcp.list` joins it for the
  // SAME server. A tool LIST is not an action — the door's executor already answers it filtered by
  // the caller's own grant (lib/chrome-door/policy.js `listFor`, so an ungranted caller learns the
  // tool NAMES the door already exposes as `list_pages`-only) — and the 30 s poll behind it raised
  // one unanswerable `read: mcp.list` owner ask per session, forever, on every serving machine with
  // no trust file. Only the identity half of the decision is wanted: the caller-session ownership
  // check above still ran, so a session this hub does not mirror from this machine is still refused
  // `caller_session_not_on_machine`. `mcp.list` for ANY other server keeps tier `read` and the gate.
  const identityOnly = (op === 'mcp.call' || op === 'mcp.list') && !!args && args.server === CHROME_DOOR_SERVER;
  const decision = _decide({
    machineId: machineInstanceId,
    machineName: String((link && link.machineName) || ''),
    callerSessionId,
    tier: def.tier,
    op,
    args,
    identityOnly,
    // The two diagnostic markers the resulting pending row records. The
    // sender's own `source` (the door's box lane / a Memda hub_* tool) and the lane this frame
    // arrived on. Additive and decision-free: `decide` stores them and reads them for nothing.
    source: frame.source,
    lane: _linkLane(link),
    // The frame's own display-only session title, recorded on the resulting
    // ask so the owner can recognise the session. Never read by the decision — `decide` stores it and
    // consults it for nothing.
    callerSessionTitle: frame.callerSessionTitle,
  });
  if (decision.allow !== true) {
    const code = typeof decision.code === 'string' && decision.code ? decision.code : 'hub_grant_required';
    const pendingId = String(decision.pendingId || '');
    // A refusal names WHO was refused, WHERE, and which layer —
    // this machine (servingMachine/servingName, its own instance id/display name), the caller's
    // pinned link id and name, the caller session, the tier, and (an ask only) the pending row id.
    // `callerMachine`/`callerName` come from the LINK, never from the frame.
    const self = selfIdentity();
    // The fields and sentence are built by `_gateRefusal` — this lane keeps the
    // decision tuple, the two refusal notes and the reply.
    const { extra, message } = _gateRefusal({
      code,
      tier: def.tier,
      servingMachine: self.instanceId,
      // THIS machine's display name — its published name when it has one, else the policy's
      // fixed word; never its instance id. The id stays on `servingMachine`.
      servingName: (looksLikeMachineId(self.displayName) ? '' : self.displayName)
        || machineOwnerName(self.instanceId, { fallback: THIS }),
      callerMachine: machineInstanceId,
      // WHO was refused is a display name — the link's pinned name, else the policy's label
      // for the caller id — never the id itself.
      callerName: ownerNameOf({ machineName: link && link.machineName, instanceId: machineInstanceId }, { fallback: ANOTHER }),
      callerSessionId,
      pendingId,
      callerSessionTitle: frame.callerSessionTitle,
      now: () => _d().now(),
    });
    // Record the refusal — at most once per (machineId, callerSessionId,
    // tier, code) per 60 s — and still NEVER run the op. The row carries no args (the sink digests
    // nothing here: none are handed to it), so it holds by construction.
    _refusals().note({
      kind: 'refusal',
      code,
      tier: def.tier,
      op,
      machineId: machineInstanceId,
      callerSessionId,
      pendingId,
    });
    // The SAME refusal in memory, newest first, so the serving machine
    // can be asked "what just bounced off this gate?" without reading the audit file back.
    noteRefusal({ machineId: machineInstanceId, callerSessionId, tier: def.tier, code, pendingId });
    return { refusal: { code, message, extra } };
  }
  return { via: typeof decision.via === 'string' && decision.via ? decision.via : 'none' };
}


// The ONLY op this package ships. Later ops register session.read / fs.* / exec / mcp.*.
registerOp('ping', {
  tier: 'none',
  run: async (args, callCtx) => ({ hubInstanceId: callCtx.hubInstanceId, at: callCtx.now }),
});

// The two
// POPULATION ops (`population.read`, `population.interest`) ride this same registry — registered HERE,
// exactly like `ping`, so every process that holds the lane (hub and box alike) serves them with no
// second composition step and no new flag. Both are tier 'none' + machine-scoped: membership,
// not a host grant, authorizes them, and the read-through / the admission path re-run their own guards
// on the identity the LINK authenticated. The op implementations live in their own module
// (lib/hub-bridge-population-ops.js) because this file is the lane's dispatcher, not its payloads —
// and that module requires NOTHING (its handles are installed by the two population modules at load),
// so this line adds no edge out of the lane and the require graph is unchanged.
require('./hub-bridge-population-ops').registerPopulationOps({ registerOp }, {});

function _resetForTests() {
  _deps = null;
  _inFlight.clear();
  // Drop the per-machine miss-refresh rate limit so one test can miss twice inside the window without
  // leaking a timestamp into the next.
  _lastRefreshAt.clear();
  // Drop the refusal dedupe map so a test starts with no suppressed triple, and so the
  // lazily-built instance rebinds to the deps the NEXT test configures.
  if (_refusalAudit) _refusalAudit.reset();
  _refusalAudit = null;
}

module.exports = {
  BRIDGE_VERSION,
  MAX_IN_FLIGHT,
  ARGS_MAX_BYTES,
  RESULT_MAX_BYTES,
  RELAYABLE_OPS,
  MACHINE_SCOPED_RELAY_OPS,
  configure,
  isEnabled,
  selfIdentity,
  controlHelloFrame,
  // The one member-roster filter, shared with lib/hub-bridge-box.js `_localMemberRows()`.
  memberRoster,
  registerOp,
  listOps,
  runLocalOp,
  handleRequest,
  // The machine-level veto a machine-scoped, tier-`none` op re-runs in its own body.
  callerVetoError,
  _resetForTests,
};
