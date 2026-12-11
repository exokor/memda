'use strict';

// The BOX side of the box -> hub request lane.
//
// The BOX never dials the hub (NAT / corp networks — machine-registry.js:12-13). Instead the hub
// dials the box's /ws and keeps ONE CONTROL link per machine; the box identifies that link when the
// hub sends `hub-bridge-hello` (lib/hub-bridge.js `controlHelloFrame`). This module is the box's
// registry of those links plus the pending-request table:
//
//   noteHello(ws, frame)  record { hubInstanceId, hubDisplayName, ws } (dropped on ws 'close')
//   status({session?})    { role, hubs:[…], poolMembers, self, session? }
//   call({...})           mint a rid, send `hub-bridge-request` on the chosen hub, await the reply
//                         (The session's recorded creator hub is the default target)
//
// The rule this module exists to keep: a failure is a NAMED error — `hub_unreachable`,
// `hub_ambiguous`, `hub_bridge_disabled` — and NEVER a local fallback. Nothing here runs the op.

const crypto = require('node:crypto');
const fs = require('node:fs');
const { boolFlag } = require('./env-flags');
const { namedMachineNoHubLanes } = require('./hub-bridge-box-lanes'); // The named-machine no-hub lanes, split out because this file is at its 1500-line cap.
// The closed set of ops the hub can relay to a peer (`lib/hub-bridge.js`). hub-bridge.js
// requires only `./env-flags`, so this is not a cycle — the dependency lint's `cycleScope` stays
// green, and the two lists can never drift apart.
// `memberRoster` is the ONE filter for "this
// machine's enabled registry rows minus itself" — the hub builds its hello roster with it and
// `_localMemberRows()` below reads its own injected rows through it, so the two can never drift.
const { RELAYABLE_OPS, MACHINE_SCOPED_RELAY_OPS, memberRoster } = require('./hub-bridge');
const { gateBoxExtCaller } = require('./hub-bridge-ext-gate'); // The ext-caller gate for a caller CTM did not start — all of it lives in that module.
// The single admitted ws-send primitive (lib/ws-send-admission.js `sendFrame`): the peer-control
// lane carries protocol frames, not browser streaming traffic, so admission is skipped — but the
// send still goes through the choke point rather than a raw `ws.send(` (see bin/off-protocol-send-lint.js).
const { memberNameView } = require('./machine-labels'); // The pure status name view.
// Refusal text names a
// machine by its LABEL through the ONE policy — never `|| instanceId`. Ids ride in data fields.
const { ownerNameOf } = require('./machine-owner-label');
const { sendFrame } = require('./ws-send-admission');
// The TYPED refusal a
// hub_* call answers with when the target machine has an open planned-restart hold. Pure and
// synchronous; `null` (no hold) leaves every refusal site below byte-for-byte what it was.
const { restartingRefusal } = require('./hub-bridge-restart-refusal');
// File-size split: the direct-peer lane's box-side helpers (plus the two status views built
// from the same deps — `_peerStatusView`, `_reachView`) live in lib/hub-bridge-box-peer.js. The
// factory is handed this module's OWN dep/identity accessors, so the moved bodies keep calling `_d()`
// and `_selfIdentity()` byte-for-byte (behaviour-identical split — see that file's header).
const { createPeerLane, SHARD_PEER_OPS } = require('./hub-bridge-box-peer');
const _peer = createPeerLane({ deps: () => _d(), selfIdentity: () => _selfIdentity() });
const { liveHubMembers, _replacedWantedRefusal } = require('./hub-bridge-live-members').createLiveMembers({ selfIdentity: _selfIdentity, connectedHubs: _connectedHubs, relayMembers: _relayMembers, localMemberRows: _localMemberRows });
// Ops whose args legitimately carry `target` — PROGRAM_OPS (`args.target` = a SESSION).
const { PROGRAM_OPS } = require('./program/program-op-names');

const BRIDGE_VERSION = 1;
const DEFAULT_DEADLINE_MS = 30000;
const MAX_DEADLINE_MS = 122000; // Exec 120 s + the Memda client's 2 s grace (packages/agent/memory/hub-bridge-client.js)
// The on-demand path's PRE-WIRE
// refusals — the ones that prove nothing was put on the wire, so the call may still fall through to
// the relay lane below. Every other answer (a success, or a post-wire code such as `outcome_unknown`)
// is FINAL and is returned as is (the command may have run, so it is never retried).
const PRE_WIRE_DEMAND_CODES = new Set(['bad_request', 'args_too_large', 'hub_busy', 'target_unavailable',
  'target_mismatch', 'target_changed', 'demand_secret_stale', 'hub_unreachable', 'relay_op_not_allowed']);
// The shard-op allowlist (`SHARD_PEER_OPS`) now lives in lib/hub-bridge-box-peer.js and is
// re-exported below; COORDINATOR_PEER_OPS is retired.
// What a hub's hello may put on this box — the roster is stored, so it is bounded
// at the door (a malicious or buggy hub must not grow this process's memory with a hello).
const HELLO_MEMBERS_MAX = 64;
const HELLO_MEMBER_FIELD_MAX_CHARS = 200;

// The hub-link measurement. Each
// box appends one line per CONTROL-link up/down transition and counts its own "no hub control
// link" refusals, so the entry criteria can be read from data instead of guessed.
const LINK_EVENTS_FILE = 'hub-link-events.jsonl';
// `down` rows record
// WHY the link went down — the socket's close code, its reason text and the side that owned the
// socket — because a census found downs on a hub with no cause attached.
//
// The store that appends those rows and folds them into the 24 h census — the events
// file's rotation/read bounds, the 24 h window, the close-cause limits, the bounded `byCode` buckets and
// the pure fold helpers — lives in lib/hub-bridge-link-events.js (this file reached the 1500-line cap).
// The events file NAME stays here because this file is the WRITE SITE
// packages/installer/lib/migrate/live-writes.js names for `data/hub-link-events.jsonl`, and the store reads this
// box's deps at CALL time through `_d()`.
const {
  LINK_EVENTS_ROTATE_BYTES, LINK_EVENTS_READ_BYTES, LINK_EVENTS_WINDOW_MS,
  LINK_EVENT_REASON_MAX_CHARS, LINK_EVENT_CODE_BUCKETS_MAX, LINK_EVENT_BY_CODE_TOP,
  _normalizeCloseReason, _closeCodeOf, _linkSide, _countCloseCode, _topCloseCodes,
  createLinkEventLog,
} = require('./hub-bridge-link-events');
const _linkEvents = createLinkEventLog({ deps: () => _d(), file: LINK_EVENTS_FILE });
// The refusal timestamps are bounded; past this the oldest are dropped (still a lower bound).
const NO_LINK_REFUSALS_MAX = 1000;

let _deps = null;
// ws -> { hubInstanceId, hubDisplayName, ws }. One entry per live hub CONTROL link.
const _hubs = new Map();
// The sockets we have already bound a 'close' listener to (a hub may re-hello on the same socket).
const _bound = new WeakSet();
// rid -> { resolve, timer, ws }.
const _pending = new Map();
// The module-level count of "no hub control link" refusals, with the timestamps kept in a
// bounded array so status() can answer a 24 h count.
let noLinkRefusals = 0;
const _noLinkRefusalAt = [];

const DEFAULT_DEPS = {
  randomUUID: () => crypto.randomUUID(),
  setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn: (id) => clearTimeout(id),
  // How many OTHER machines share this box's pool. Still REPORTED by status(), but no reader
  // may gate on it (a session's `hub_*` visibility comes from `role` or its creator-hub record).
  // Absent dep (or a roster fault) reports 0.
  poolMemberCount: () => 0,
  // This box's own identity (lib/hub-bridge.js `selfIdentity()`) — the same values the hello
  // names. Absent dep (or an unready identity) reports empty strings.
  selfIdentity: () => ({ instanceId: '', displayName: '' }),
  // The LOCAL-ORIGIN lane. A
  // machine that DIALS pool members (a hub) has no hub of its own, so a `machine` naming one of its
  // OWN enabled registry rows runs the existing relay op LOCALLY. All three deps are ABSENT by
  // default, and an absent dep means the new branch never matches — every call is byte-for-byte what
  // it was before this lane existed.
  //   localMembers: () => Array<{ instanceId, displayName, enabled? }> — THIS machine's registry rows.
  localMembers: undefined,
  //   localSession: (callerSessionId) => object|null — the local session row (the only proof the
  //   caller lives on this machine, since there is no inbound link to take identity from).
  localSession: undefined,
  //   runLocalOp: (op, args, ctx) => Promise<verdict> — lib/hub-bridge.js `runLocalOp`. Without it the
  //   local lane cannot run, so `localMembers` is treated as empty (branch (b) is off).
  runLocalOp: undefined,
  extCallerVerify: undefined, // The verifier, re-run at send time for `{ id, callerLead }`; ABSENT or non-ok ⇒ refuse (fail closed), so a uuid caller is unaffected.
  // The authenticated creator-hub record for a CTM session id (`{hubPeerId, ...} | null`,
  // lib/agent-bundle/store.js `sessionHubRecord`), written before the session spawns
  // (lib/ws/terminal-attach.js). Absent/unconfigured reads as "no record".
  sessionHubRecord: async () => null,
  // The ON-DEMAND
  // tool path — `(request) => Promise<null | {ok,result} | {ok:false,error}>` (lib/hub-bridge-demand.js).
  // It is consulted ONLY when the session's recorded CREATOR hub holds no CONTROL link to this box,
  // and it addresses that EXACT id. `null` (no configured population) keeps the WS refusal below
  // untouched, byte for byte. Lazy-required so a box that never needs the path loads nothing.
  demand: (request) => require('./hub-bridge-demand').call(request),
  // The planned-
  // restart hold writers, called with the machine id the SAME way the dialer side
  // (lib/remote-machine-link/parts/01-configure.js `_productionDeps`) calls them — so a box whose
  // only link to a restarting hub is the hub's own dial enters the SAME hold, writes the SAME row and
  // emits the SAME ledger transition. Lazily required through the owner-mutation boundary, like every
  // other registry write in this process. An injected dep (a unit test) replaces both.
  notePlannedRestart: (instanceId, opts) => require('./machine-registry').notePlannedRestart(instanceId, opts, { db: require('../db-owner-client') }),
  notePlannedRestartEnded: (instanceId, opts) => require('./machine-registry').notePlannedRestartEnded(instanceId, opts || {}, { db: require('../db-owner-client') }),
  // The same path's NAME resolution (`machine` naming no CONNECTED hub): one exact target id, or a
  // named refusal, from the cache plus at most ONE exact primary lookup. `null` means "this box is
  // not part of a configured population" — the WS relay selection below then runs byte for byte.
  resolveDemandTarget: (name) => require('./hub-bridge-demand').resolveNamedTarget(name),
  // The DIRECT PEER lane. Every
  // dep here is lazy and ABSENT-by-default-safe, so a machine with the lane off, or a unit test that
  // injects its own deps, never loads the peer/db modules and the routing below stays byte-for-byte
  // what it was.
  //   peerDirectEnabled: () => boolean — the lane's one flag, read at CALL time (lib/peer-direct-flag.js).
  peerDirectEnabled: () => require('./peer-direct-flag').peerDirectEnabled(),
  //   isCoordinator: () => boolean — is THIS machine a coordinator of its current population
  // assignment? Unconfigured or unreadable is `false`: a non-coordinator, so the peer lane runs
  // first and the local-origin lane is not taken: the reader itself now lives in
  // lib/peer-direct-rows.js (`isCoordinator(deps)`), so this module and the pool/fleet HTTP fan-outs
  // share ONE definition; this machine's identity is passed in exactly as before.
  isCoordinator: () => require('./peer-direct-rows').isCoordinator({ selfIdentity: () => _selfIdentity() }),
  // Resolve `machine` to ONE instance id BEFORE any lane, over this module's readers (lib/machine-ref.js); a throwing reader reads empty there, an absent dep keeps today's per-lane matching.
  canonicalTarget: (wanted) => require('./machine-ref').canonicalTarget(wanted, {
    rows: () => [..._peer._peerRowsForMatch(), ..._localMemberRows()], hubs: _connectedHubs, self: () => ({ ..._selfIdentity(), relayOrigins: _d().ownRelayOrigins() }),
    coordinatorId: () => require('./population-configuration').currentPopulationConfiguration().assignment?.coordinatorIds?.[0] || '',
    excludeLabels: () => [require('./phone-origin-follow').activePhoneOriginStatus()?.slug || require('./phone-origin-follow').DEFAULT_SLUG], known: (id) => require('./machine-pool').getMachinePool()?.isMember?.(id) === true,
  }),
  // The coordinator id + phone alias slug the status name view reads (same readers as canonicalTarget above).
  nameViewOpts: () => ({ coordinatorId: require('./population-configuration').currentPopulationConfiguration().assignment?.coordinatorIds?.[0] || '', excludeLabels: [require('./phone-origin-follow').activePhoneOriginStatus()?.slug || require('./phone-origin-follow').DEFAULT_SLUG] }),
  //   peerRows: () => Array<row> — this machine's own registry rows that are POOL MEMBERS, in the db
  // shape (`{instanceId, displayName, url, urls, lanTls, peer}`) lib/api/hub-bridge-peer.js verifies a
  // caller against. That is the row `_peerRow` matches `machine` in.
  peerRows: () => _peer._peerRegistryRows(),
  //   peerCandidates / peerCall / peerStatus: lib/hub-bridge-peer.js, lazy.
  peerCandidates: (row) => require('./hub-bridge-peer').peerCandidates(row),
  //   peerKeyRefreshable: the precondition — a row with a pinned LAN channel but no key yet.
  peerKeyRefreshable: (row) => require('./hub-bridge-peer').peerKeyRefreshable(row),
  peerCall: (...args) => require('./hub-bridge-peer').peerCall(...args),
  peerStatus: () => require('./hub-bridge-peer').peerStatus(),
  // status()'s `reach` block reads
  // this machine's own advertisement — its tenant origin and its self-probe verdict
  // — plus the ONE pure builder, lib/machine-access-status.js `reachReport()`. Both are
  // lazy, so a process that never reads status() never loads them (the read never waits).
  ownRelayOrigins: () => require('./peer-identity').ownRelayOrigins(),
  ownOriginVerified: () => require('./peer-identity').ownOriginVerified(),
  reachReport: (input) => require('./machine-access-status').reachReport(input),
  // The owner-declared policy-forbidden instance ids (CTM_RELAY_FORBIDDEN_INSTANCES). No
  // machine identity is a literal in source; with none declared, every member reports its measured reason.
  reachForbiddenInstances: () => require('./machine-access-status').policyForbiddenRelayInstances(),
  // The clock behind the link-events `at` values and the 24 h windows (injected in tests).
  now: () => Date.now(),
  // Where `hub-link-events.jsonl` lives; '' resolves through lib/data-dir.js (like
  // lib/hub-bridge-access.js's own dataDir dep), a string or a function both work.
  dataDir: '',
  // The rotation threshold, injectable so a test can force a rotation without 1 MiB of writes.
  linkEventsRotateBytes: LINK_EVENTS_ROTATE_BYTES,
  // The fs surface the events file uses — injectable so a test can force a write failure.
  fsp: fs.promises,
  // A write failure is REPORTED once through this logger (a test injects a recorder).
  logger: console,
  sessionTitle: (sessionId) => { try { return ((require('../server-state').getSession(String(sessionId || '')) || {}).title) || ''; } catch { return ''; } /* expected: no session map here (early boot) */ }, // display-only caller-session title; a dep so a test injects it without requiring ../server-state (tier-placement)
};

function configure(deps = {}) {
  _deps = { ...DEFAULT_DEPS, ...(deps || {}) };
  return _deps;
}

function _d() {
  return _deps || DEFAULT_DEPS;
}

/** Flag read at CALL time so a test can flip CTM_HUB_BRIDGE per-process (never at module load). */
function isEnabled() {
  return boolFlag('CTM_HUB_BRIDGE', true);
}

/** A socket counts as connected while it is OPEN (a simple fake with no readyState counts too). */
function _isOpen(ws) {
  if (!ws) return false;
  return ws.readyState === undefined || ws.readyState === null || ws.readyState === 1;
}

// ---------------------------------------------------------------------------------------------
// The hub-link measurement
// ---------------------------------------------------------------------------------------------

/** The injected clock, in ms; a bad/absent dep falls back to the real clock. */
function _nowMs() {
  const injected = _d().now;
  const value = Number(typeof injected === 'function' ? injected() : Date.now());
  return Number.isFinite(value) ? value : Date.now();
}

/** The absolute path of the link-events file — the store in lib/hub-bridge-link-events.js owns it. */
function linkEventsPath() {
  return _linkEvents.eventsPath();
}

/**
 * Queue ONE transition row (fire and forget) — see lib/hub-bridge-link-events.js, which owns the
 * row shape, the single write chain and the once-per-process failure report. This wrapper keeps the two
 * call sites (noteHello's `up`, the socket's `down`) reading exactly as they always did.
 *
 * `extra` carries a `down` row's `{code, reason, side}`.
 */
function _appendLinkEvent(kind, entry, extra = null) {
  return _linkEvents.append(kind, entry, extra);
}

/** One refusal recorded — the module-level count plus its timestamp in the bounded ring. */
function _noteNoLinkRefusal() {
  noLinkRefusals += 1;
  _noLinkRefusalAt.push(_nowMs());
  if (_noLinkRefusalAt.length > NO_LINK_REFUSALS_MAX) _noLinkRefusalAt.shift();
}

/** How many `no hub control link` refusals fall inside the last 24 h. */
function _noLinkRefusals24h() {
  if (noLinkRefusals === 0) return 0;
  const cutoff = _nowMs() - LINK_EVENTS_WINDOW_MS;
  return _noLinkRefusalAt.filter((at) => at >= cutoff).length;
}

/**
 * Record a hub CONTROL link from its `hub-bridge-hello`. Idempotent per socket (a re-hello just
 * refreshes the identity). The entry is dropped when the socket closes, and every pending request
 * on it is settled with `hub_unreachable` (a mid-request close is never retried locally).
 */
function _isReachGrantee(hubInstanceId) {
  const id = String(hubInstanceId || '');
  if (!id) return false;
  try {
    return require('./reach-grants').getGrantStore().list()
      .some((g) => g && g.peerInstanceId === id && !g.revokedAt);
  } catch {
    return false; /* expected: no grant store on this machine (never granted reach) */
  }
}

/**
 * At read time: the recorded hubs minus any machine this box has granted reach to. A plain
 * roster hello can be recorded BEFORE the grant exists (both machines pool members of each other);
 * the hello-time check alone would then leave the grantee listed as this box's hub for the life of
 * that socket. Every reader of the map goes through here.
 */
function _hubEntries() {
  return [..._hubs.values()].filter((entry) => !_isReachGrantee(entry.hubInstanceId));
}

function noteHello(ws, frame) {
  if (!ws) return null;
  // A hello that arrived on a REACH link is ignored. The machine that dialled in
  // over a link is a reached peer, not this box's hub — recording it would make B the "hub" of H
  // (lib/hub-bridge-mesh.js). The principal is the socket's (`ws.auth`), set by the API auth
  // wall; a reach principal always carries `source === 'reach-grant'` (lib/auth-context.js).
  if (ws.auth && ws.auth.source === 'reach-grant') return null;
  // The callee decides: a machine this box has granted reach to is never this box's hub,
  // whichever lane its hello arrived on (a plain roster dial can race the link handover).
  if (_isReachGrantee(frame && frame.hubInstanceId)) return null;
  const entry = {
    hubInstanceId: String((frame && frame.hubInstanceId) || ''),
    hubDisplayName: String((frame && frame.hubDisplayName) || ''),
    // The members this hub announced it can reach. Additive on the wire: a hub
    // that predates the field sends none, and `status().relayMembers` is then simply empty.
    members: _sanitizeHelloMembers(frame && frame.members),
    // The hub's own process incarnation, off this hello. It reads it
    // back as the planned-restart hold's identity, so the announcing process's own draining probe
    // cannot end the hold it just entered. '' on an old hub that publishes no field.
    incarnation: String((frame && frame.incarnation) || ''),
    ws,
  };
  // A link this box did not already know is an `up` transition. A re-hello on a KNOWN socket
  // just refreshes the identity and writes nothing.
  const known = _hubs.has(ws);
  _hubs.set(ws, entry);
  // A hub `hello` is the box's own proof of life on the very path
  // the forward uses, so it ENDS a planned-restart hold for that hub (or walks a persisted `restarting`
  // row back to `reachable`). This is the ONLY hold-ender a box has when its sole link to the hub is
  // the inbound one (the hub dialled us); the dialer side reaches the same writer from `_onHello`.
  // Idempotent: no hold and a non-`restarting` row writes nothing.
  //
  // Classify the hub's process incarnation FIRST, while the hold-ender
  // below has NOT yet cleared a planned-restart hold — the watch reads that open hold so the planned
  // case writes no extra transition row (a call after the hold-ender could not tell the two apart).
  _noteHubIncarnation(entry.hubInstanceId, frame);
  _noteHubRestartEnded(entry.hubInstanceId, entry.incarnation);
  require('./hub-link-latch').mark(Date.now()); // Latch this process as a box
  if (!known) _appendLinkEvent('up', entry);
  // A hub is attached to this box, so hold the box's own power
  // assertion (lib/box-keep-awake.js) — no hub hello, no assertion. Best-effort and never awaited.
  try {
    require('./box-keep-awake').noteHubLinked();
  } catch {
    /* expected: keep-awake is best-effort and must never break the hub link */
  }
  if (!_bound.has(ws) && typeof ws.on === 'function') {
    _bound.add(ws);
    try {
      ws.on('close', (code, reason) => {
        const closing = _hubs.get(ws) || entry;
        _hubs.delete(ws);
        // A 1012 / 'CTM restart' close is the hub's planned restart
        // (server/parts/59-api-diagnostics-2.js `_closeWebSocketClientsForRestart`). Enter the hold
        // BEFORE `_failPendingOn` so the requests still on the wire settle `peer_restarting` rather
        // than a bare `socket_closed`. A 1006 drop or a 'CTM shutdown' close is NOT a restart and
        // enters nothing (the honest path is untouched).
        if (_closeCodeOf(code) === 1012 && _normalizeCloseReason(reason) === 'CTM restart') {
          _noteHubRestartHold(closing.hubInstanceId, 'close-1012', closing.incarnation);
        }
        _failPendingOn(ws);
        // `down` only once this hub has no other live socket (a re-dialled link keeps the
        // interval open). The normal one-socket-per-hub case is a plain down.
        const stillLinked = [..._hubs.values()]
          .some((other) => String(other.hubInstanceId || '') === String(closing.hubInstanceId || ''));
        // The cause rides along — the socket's close code, its reason text and which
        // side owned it — so the next census can name why instead of guessing.
        if (!stillLinked) {
          _appendLinkEvent('down', closing, {
            code: _closeCodeOf(code),
            reason: _normalizeCloseReason(reason),
            side: _linkSide(closing.ws || ws),
          });
        }
      });
    } catch {
      // expected: a socket that cannot be listened to simply keeps its entry until the next status().
    }
  }
  return entry;
}

/**
 * The other pool members this box could ask for a hub session. `rosterMembers()` includes
 * self, so self is subtracted; a fault is reported as 0. Nothing gates on the value any more —
 * it is reported because Memda's status reader still shows it.
 */
function _poolMemberCount() {
  const d = _d();
  if (typeof d.poolMemberCount !== 'function') return 0;
  try {
    const value = Math.trunc(Number(d.poolMemberCount()));
    return Number.isFinite(value) && value > 0 ? value : 0;
  } catch {
    // REPORT via the 0 below: a roster fault reads as "no other members".
    return 0;
  }
}

/** This box's own identity — `{instanceId, displayName}`, never a throw. */
function _selfIdentity() {
  const d = _d();
  try {
    const identity = typeof d.selfIdentity === 'function' ? d.selfIdentity() : null;
    return {
      instanceId: String((identity && identity.instanceId) || ''),
      displayName: String((identity && identity.displayName) || ''),
    };
  } catch {
    // REPORT via the empty identity below: an unready identity is simply unnamed, never a fault.
    return { instanceId: '', displayName: '' };
  }
}

/**
 * This machine's OWN enabled registry rows — the machines it DIALS — minus the row
 * that IS this machine. A missing dep, a throw, or a non-array reads as "no local members": the
 * caller then behaves exactly as it did before this lane existed (the new branch never matches).
 */
function _localMemberRows() {
  const d = _d();
  if (typeof d.localMembers !== 'function') return [];
  let rows = null;
  try {
    rows = d.localMembers();
  } catch {
    // REPORT via the empty list: a registry fault is "no local members", never a fall-through run.
    return [];
  }
  // The filter AND the order come from lib/hub-bridge.js's `memberRoster` — the same
  // function the hub-side hello roster is built with: each kept row's raw registry row is
  // re-attached so status() can read `peer.relayOrigins` for the member's aliases; the roster fields are
  // still memberRoster's, so the two can never drift.
  const byId = new Map((Array.isArray(rows) ? rows : []).map((row) => [String((row && row.instanceId) || ''), row]));
  return memberRoster(rows, _selfIdentity().instanceId).map((row) => byId.get(row.instanceId) || row);
}

/**
 * A hub's hello `members` as THIS box will hold them — an array of
 * `{instanceId, displayName}` with every field a String() clipped to 200 chars, at most 64 entries.
 * Anything else (a non-array, a non-object entry, an entry naming nothing) contributes nothing: an
 * unreadable frame must never leave a half-parsed roster on the hub entry.
 */
function _sanitizeHelloMembers(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const instanceId = String(item.instanceId == null ? '' : item.instanceId).slice(0, HELLO_MEMBER_FIELD_MAX_CHARS);
    const displayName = String(item.displayName == null ? '' : item.displayName).slice(0, HELLO_MEMBER_FIELD_MAX_CHARS);
    if (!instanceId && !displayName) continue;
    out.push({ instanceId, displayName });
    if (out.length >= HELLO_MEMBERS_MAX) break;
  }
  return out;
}

/**
 * Every member this box can reach THROUGH a hub that is connected right
 * now — the union of the hubs' announced rosters, minus this machine, de-duplicated by instanceId
 * (the first hub to name a member wins, so `viaHubInstanceId` is stable while that hub stays linked).
 * A closed hub contributes nothing: its entry left `_hubs` with the socket, and `_connectedHubs()`
 * filters the rest. Never throws — a hub entry with no readable roster is simply no members.
 */
function _relayMembers() {
  const selfId = _selfIdentity().instanceId;
  const seen = new Set();
  const out = [];
  for (const entry of _connectedHubs()) {
    for (const member of (Array.isArray(entry.members) ? entry.members : [])) {
      const instanceId = String((member && member.instanceId) || '');
      // A nameless member is unroutable (`machine=<name>` could never pick it), and this machine must
      // never be offered as a relay target for itself.
      if (!instanceId || instanceId === selfId || seen.has(instanceId)) continue;
      seen.add(instanceId);
      out.push({
        instanceId,
        displayName: String((member && member.displayName) || ''),
        viaHubInstanceId: String(entry.hubInstanceId || ''),
      });
    }
  }
  return out;
}

/**
 * The local member a `machine` target names — by instance id (exact) first, then by
 * display name (case-insensitive). `null` when nothing matches. Export for tests.
 */
function _matchLocalMember(rows, wanted) {
  const list = Array.isArray(rows) ? rows : [];
  const value = String(wanted == null ? '' : wanted).trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  return list.find((row) => String(row.instanceId || '') === value)
    || list.find((row) => String(row.displayName || '').toLowerCase() === lower)
    || null;
}

/**
 * The proof that `id` is a session on
 * this machine. The proof is ALWAYS the core-db startup-task row. A brand-new tab's row is written
 * after `created` is sent (lib/session-create/provider-process.js `_startupPersistence`,
 * lib/api/session-attach.js), so when the row is missing but a LIVE local session carries that
 * in-flight write, await the SAME promise (never a timer or poll) and read the row again. A failed
 * write, or no live session, is "not on this machine". Exported for tests.
 * @param {{getStartupTask: (id: string) => object|null, liveSession: (id: string) => object|null|undefined}} deps
 */
function createLocalSessionProof({ getStartupTask, liveSession }) {
  return async function localSessionProof(id) {
    const key = String(id || '');
    if (!key) return null;
    const row = getStartupTask(key);
    if (row) return row;
    const live = liveSession(key);
    const pending = live && live._startupPersistence;
    if (!pending || typeof pending.then !== 'function') return null;
    try {
      if ((await pending) === false) return null;
    } catch {
      return null; // expected: the write's own retry chain already reported the failure (05-db-owner.js); no row means no proof
    }
    return getStartupTask(key) || null;
  };
}

/**
 * The authenticated creator-hub record for `callerSessionId` (`{hubPeerId}`), or null.
 * An invalid/absent id is null, and a read fault is REPORTED once and read as null — the caller then
 * applies today's role/ambiguity rule, so a record fault can never invent a target hub.
 */
async function _readSessionHubRecord(callerSessionId) {
  const d = _d();
  if (typeof d.sessionHubRecord !== 'function') return null;
  try {
    const record = await d.sessionHubRecord(String(callerSessionId == null ? '' : callerSessionId));
    if (!record || typeof record !== 'object') return null;
    const hubPeerId = String(record.hubPeerId == null ? '' : record.hubPeerId).trim();
    return hubPeerId ? { hubPeerId } : null;
  } catch (error) {
    // A record read fault is "no record" (this keeps the wording rule below); the call still
    // answers with a named refusal, and an explicit `machine` is untouched.
    console.warn(`[hub-bridge] sessionHubRecord('${callerSessionId}') failed: ${error?.message || error}`);
    return null;
  }
}

/**
 * The `session` field of status(). The record's `hubPeerId` resolved against the hubs
 * connected right now: `hubDisplayName` is the live hub's hello name, or the raw peer id when that
 * hub is not connected. `null` when there is no record — never a 4xx (a reader treats null as "no
 * record", an empty string as "no question").
 */
async function _sessionHubView(sessionId) {
  const record = await _readSessionHubRecord(sessionId);
  if (!record) return null;
  const hub = _connectedHubs().find((entry) => String(entry.hubInstanceId || '') === record.hubPeerId) || null;
  return {
    hubInstanceId: record.hubPeerId,
    hubDisplayName: hub ? String(hub.hubDisplayName || '') : record.hubPeerId,
    connected: !!hub,
  };
}

/**
 * Who this box is, and — when `opts.session` names a CTM session — whether that session's
 * creator hub is connected. `role`/`hubs`/`poolMembers` keep their names and meaning; `self` is new.
 * Async because the optional session lookup reads the creator-hub record from disk.
 *
 * @param {{ session?: string }} [opts]  a CTM session id (`?session=`); falsy => no `session` key.
 */
async function status(opts = {}) {
  const live = _hubEntries();
  const hubs = live.map((entry) => ({
    hubInstanceId: entry.hubInstanceId,
    hubDisplayName: entry.hubDisplayName,
    connected: _isOpen(entry.ws),
  }));
  const peersView = _peer._peerStatusView();
  // `reach` is additive, PRESENT ONLY while there is something to report.
  const reach = _peer._reachView();
  // Name-view options (coordinator id + phone alias slug) and this box's own
  // relay origins; an unreadable reader reads empty, never a failed status.
  let viewOpts = { coordinatorId: '', excludeLabels: [] };
  let ownOrigins = [];
  try {
    const read = _d().nameViewOpts;
    if (typeof read === 'function') viewOpts = read() || viewOpts;
    ownOrigins = _d().ownRelayOrigins() || [];
  } catch { /* expected: an unreadable population/advertisement is no coordinator and no alias */ }
  const out = {
    role: live.length ? 'box' : 'none',
    hubs,
    poolMembers: _poolMemberCount(),
    // `self` gains its relay-label aliases and coordinator mark.
    self: memberNameView({ ..._selfIdentity(), relayOrigins: ownOrigins }, viewOpts),
    // The enabled registry rows this machine DIALS (minus self), each with its
    // relay-label aliases and coordinator mark; `role`/`hubs`/`poolMembers` keep their meaning.
    members: _localMemberRows().map((row) => memberNameView(row, viewOpts)),
    // The members this box reaches THROUGH its connected hubs (each
    // hub's hello roster), minus self, de-duplicated by instanceId — same view fields.
    relayMembers: _relayMembers().map((row) => ({ ...memberNameView(row, viewOpts), viaHubInstanceId: row.viaHubInstanceId })),
    // Whether this box holds the keep-awake assertion.
    keepAwake: require('./box-keep-awake').status(),
    // PRESENT ONLY WHEN NON-EMPTY — the direct peer lane's per-target health.
    ...(peersView.length ? { peers: peersView } : {}),
    // `{ self, members }` — every member's off-LAN origin or its named fix.
    ...(reach ? { reach } : {}),
    // The off-LAN path layer and the open-tunnel census, present only when non-empty.
    ...(() => { try { const paths = require('./peer-path').status(); const tunnels = require('./peer-tunnel').tunnelStatus(); return { ...(paths.length ? { paths } : {}), ...(tunnels.open > 0 ? { tunnels } : {}) }; } catch { return {}; /* expected: no path/tunnel module in this process omits the fields, never fails a status */ } })(),
    // The box-to-box-reach measurement; zeros with no file and no refusal.
    linkEvents24h: await _linkEvents.events24h(),
    noLinkRefusals24h: _noLinkRefusals24h(),
  };
  const sessionId = String((opts && opts.session) || '').trim();
  if (sessionId) out.session = await _sessionHubView(sessionId);
  return out;
}

function _settle(rid, payload) {
  const pending = _pending.get(rid);
  if (!pending) return false;
  _pending.delete(rid);
  if (pending.timer) {
    try {
      _d().clearTimeoutFn(pending.timer);
    } catch {
      // expected: the injected timer already fired.
    }
  }
  pending.resolve(payload);
  return true;
}

function _failPendingOn(ws) {
  for (const [rid, pending] of [..._pending.entries()]) {
    if (pending.ws !== ws) continue;
    // The request was already on the wire, so an open hold on the hub settles it
    // `peer_restarting` / `outcome: 'unknown'` (the command may have run); no hold keeps `socket_closed`.
    _settle(rid, restartingRefusal(pending.hub && pending.hub.hubInstanceId, 'unknown', _restartRefusalDeps())
      || { ok: false, error: { code: 'hub_unreachable', message: 'socket_closed' } });
  }
}

/**
 * A hub that predates the relay ops has no `relay.*` registered and answers `op_unknown`.
 * The box rewrites exactly that reply into `relay_unsupported`, naming the hub and the target, so a
 * mixed-version pool fails closed with a message the user can act on. Every other reply (and every
 * non-relay call) passes through unchanged.
 */
function _mapRelayError(entry, error) {
  if (!error || error.code !== 'op_unknown') return error;
  if (!String(entry.op || '').startsWith('relay.')) return error;
  const hub = entry.hub || {};
  return {
    code: 'relay_unsupported',
    message: `hub ${hub.hubDisplayName || hub.hubInstanceId} does not support relaying to '${entry.relayTarget}'; update its CTM`,
  };
}

/**
 * Settle the pending request for `frame.rid` from a hub's `hub-bridge-response`. A late reply — one
 * whose rid was already settled by the deadline or a socket close — is dropped silently:
 * the box-side deadline owns the outcome once it passes.
 */
function noteResponse(frame) {
  if (!frame || typeof frame !== 'object') return false;
  const rid = typeof frame.rid === 'string' ? frame.rid : '';
  if (!rid || !_pending.has(rid)) return false;
  const entry = _pending.get(rid);
  // `servedBy` (the machine that RAN the op) passes through verbatim, when named.
  const payload = frame.ok
    ? {
      ok: true,
      result: frame.result === undefined ? null : frame.result,
      ...(frame.truncated ? { truncated: true } : {}),
      ...(typeof frame.servedBy === 'string' && frame.servedBy ? { servedBy: frame.servedBy } : {}),
    }
    : { ok: false, error: _mapRelayError(entry, frame.error || { code: 'op_failed', message: '' }) };
  return _settle(rid, payload);
}

/** A hub link we may send on: one that is registered and still open. */
function _connectedHubs() {
  return _hubEntries().filter((entry) => _isOpen(entry.ws));
}

/** `id (Display Name)`, or just the id — the retry hint a `machine` refusal carries. */
function _hubLabel(entry) {
  const name = String((entry && entry.hubDisplayName) || '').trim();
  return name ? `${entry.hubInstanceId} (${name})` : String((entry && entry.hubInstanceId) || '');
}

/** Every connected hub, named — what an unreachable/ambiguous refusal must tell the agent. */
function _hubNames(hubs) {
  return hubs.map(_hubLabel).join(', ') || '(none)';
}

/**
 * The connected hub a `machine` target names — by instance id first, then by display name
 * case-insensitively. Null when nothing matches (the caller answers `hub_unreachable` naming the hubs
 * it DID reach): an EXACT instance id wins outright; a display name SEVERAL connected hubs
 * share is AMBIGUOUS — `{error}` naming the tied hubs, never the first by accident.
 *
 * @returns {{hub: object|null, error?: object}}
 */
function _matchHub(hubs, machine) {
  const wanted = String(machine == null ? '' : machine).trim();
  if (!wanted) return { hub: null };
  const byId = hubs.filter((entry) => String(entry.hubInstanceId || '') === wanted);
  if (byId.length) return byId.length === 1 ? { hub: byId[0] } : { hub: null, error: _hubNameTie(wanted, byId) };
  const lower = wanted.toLowerCase();
  const byName = hubs.filter((entry) => String(entry.hubDisplayName || '').toLowerCase() === lower);
  if (byName.length === 1) return { hub: byName[0] };
  return byName.length > 1 ? { hub: null, error: _hubNameTie(wanted, byName) } : { hub: null };
}

/** The refusal for a name several connected hubs match — name each by its instance id. */
function _hubNameTie(wanted, matches) {
  const names = matches.map(_hubLabel).join(', ');
  return { code: 'hub_ambiguous', message: `'${wanted}' matches ${matches.length} connected hubs: ${names}; name one by its instance id` };
}

/** The hub entry whose `hubInstanceId` is `hubInstanceId`, or null. */
function _hubByInstanceId(hubs, hubInstanceId) {
  const wanted = String(hubInstanceId == null ? '' : hubInstanceId);
  return hubs.find((entry) => String(entry.hubInstanceId || '') === wanted) || null;
}

/** The refusal for a recorded creator with no CONTROL link here, naming it and the live hubs. */
function _creatorNotConnected(hubPeerId, hubs) {
  // Typed when the creator is held — with this box's own clock, so a hold past
  // its grace is NOT reported as restarting (the bound is applied at every site, not just some).
  return restartingRefusal(hubPeerId, 'not_sent', _restartRefusalDeps()) || {
    ok: false,
    error: {
      code: 'hub_unreachable',
      message: `creator hub '${hubPeerId}' is not connected (connected hubs: ${_hubNames(hubs)})`,
    },
  };
}

/** The deps the typed restart refusal is computed with — this box's own injected
 *  clock, so the grace bound is judged against the same clock the hold was stamped with (and a test
 *  that moves `deps.now` sees the hold lapse). Every other dep is the module default. */
function _restartRefusalDeps() {
  return { now: () => _nowMs() };
}

/**
 * Report a hub's planned restart to the registry, keyed by the hub's
 * instance id — the SAME id `restartingRefusal` reads the hold back with, and the SAME registry-level
 * writer the dialer side calls (`lib/machine-planned-restart.js` owns the hold, its grace and the row
 * write). `lib/machine-planned-restart.js#notePlannedRestart` sets the in-memory hold BEFORE its first
 * await, so the hold is visible to `_failPendingOn` on the very next line.
 *
 * Fire-and-forget: the caller is a socket event handler, and a rejection is REPORTed, never thrown. A
 * machine this box does not know is a no-op (the registry writer already treats it so).
 */
function _noteHubRestartHold(instanceId, source, incarnation) {
  const id = String(instanceId == null ? '' : instanceId);
  if (!id) return;
  try {
    // The hold carries the hub's OWN hello incarnation, so a probe success from that same
    // (still-draining) process keeps the hold; a NEW process's probe ends it. '' when the hub's hello
    // never carried the field — the hold is then entered identity-less, exactly as before.
    const pending = _d().notePlannedRestart(id, { source, incarnation: String(incarnation || '') });
    if (pending && typeof pending.catch === 'function') {
      pending.catch((error) => _reportHubRestartNote('notePlannedRestart', id, error));
    }
  } catch (error) {
    _reportHubRestartNote('notePlannedRestart', id, error); // REPORT: a sync throw must not escape the socket handler
  }
}

/**
 * The box's own `hello` proved the hub is back — end the hold.
 * `incarnation` is the hello's ANSWERING identity (this entry's `incarnation`, refreshed
 * by every hello); lib/machine-planned-restart.js keeps the hold when it equals the hold's own, so the
 * hub's re-hello while it drains (a reconnect, or hub-bridge-hello-refresh on the open socket) does not
 * read as "back" before it has actually gone down.
 */
function _noteHubRestartEnded(instanceId, incarnation) {
  const id = String(instanceId == null ? '' : instanceId);
  if (!id) return;
  try {
    const pending = _d().notePlannedRestartEnded(id, { incarnation: String(incarnation || '') });
    if (pending && typeof pending.catch === 'function') {
      pending.catch((error) => _reportHubRestartNote('notePlannedRestartEnded', id, error));
    }
  } catch (error) {
    _reportHubRestartNote('notePlannedRestartEnded', id, error); // REPORT: ditto
  }
}

/**
 * Classify the hub's process incarnation from its `hub-bridge-hello`. Called
 * from `noteHello` BEFORE `_noteHubRestartEnded`, so a planned-restart hold it opened is still visible
 * and the planned case writes no extra transition row. Lazy-required (a leaf module) and fully wrapped:
 * a classification fault must never reach the socket handler that just came back.
 */
function _noteHubIncarnation(instanceId, frame) {
  const id = String(instanceId == null ? '' : instanceId);
  if (!id) return;
  try {
    require('./machine-incarnation-watch').noteIncarnation(id, {
      incarnation: frame && frame.incarnation,
      hostBootAt: frame && frame.hostBootAt,
    });
  } catch (error) {
    _reportHubRestartNote('noteIncarnation', id, error); // REPORT: never escape the socket handler
  }
}

/** REPORT (never swallow) a planned-restart note fault through this module's logger. */
function _reportHubRestartNote(depName, id, error) {
  const logger = _d().logger;
  if (logger && typeof logger.warn === 'function') logger.warn(`[hub-bridge-box] ${depName} note failed for ${id}: ${error?.message || error}`);
}

/**
 * The hub announced a planned restart on ITS CONTROL link
 * (`server-restarting`). The machine id comes from the socket's own `hello` entry, NEVER from the
 * frame — so the frame can only ever enter a bounded hold for the sender, and a socket that has not
 * helloed yet has no id to hold.
 */
function noteHubRestarting(ws, frame) {
  void frame; // the id is the socket's, never the frame's — the frame carries no authority
  const entry = _hubs.get(ws);
  if (!entry) return; // No hello yet — nothing to key a hold on
  _noteHubRestartHold(entry.hubInstanceId, 'frame', entry.incarnation);
}

/**
 * The instance id a requested `machine` value names, read from the machine
 * registry — the exact id first, then a case-insensitive display name (the same rule `_matchHub` and
 * `_matchLocalMember` use). `''` when nothing matches or the registry cannot be read: the caller then
 * keeps today's refusal. Read-only and never throwing.
 */
function _registryMachineId(wanted) {
  const value = String(wanted == null ? '' : wanted).trim();
  if (!value) return '';
  try {
    const listed = require('./machine-registry').listMachines({ db: require('../db') }) || {};
    const rows = Array.isArray(listed.machines) ? listed.machines : [];
    const lower = value.toLowerCase();
    const row = rows.find((machine) => String((machine && machine.instanceId) || '') === value)
      || rows.find((machine) => String((machine && machine.displayName) || '').toLowerCase() === lower);
    return row ? String(row.instanceId || '') : '';
  } catch {
    return ''; /* expected: no registry (or no db) on this path — the name resolves to no machine */
  }
}

/** The typed refusal for a requested `machine` value, tried by its raw value and then
 *  by the registry id it names. Null when neither has an open hold (the caller keeps today's refusal). */
function _restartingRefusalFor(wanted, outcome) {
  const value = String(wanted == null ? '' : wanted).trim();
  if (!value) return null;
  const deps = _restartRefusalDeps();
  return restartingRefusal(value, outcome, deps) || restartingRefusal(_registryMachineId(value), outcome, deps);
}

/** The "no hub control link" refusal OBJECT — nothing is resolved here, so a caller can put the
 *  demand lane's cause on it before answering. */
function _noHubLinkError() {
  return { ok: false, error: { code: 'hub_unreachable', message: 'no hub control link' } };
}

/**
 * Put the on-demand lane's PRE-WIRE refusal on the refusal that follows it, so a named-machine
 * failure says which lane was tried and why it failed. The refusal's own `code` is unchanged; the
 * cause travels as `error.demand = { code, message }`. A null cause leaves the result untouched.
 */
function _withDemandCause(result, cause) {
  if (!cause) return result;
  const code = String(cause.code || '');
  const message = String(cause.message || '');
  result.error.message = `${result.error.message} (on-demand lane: ${code}: ${message})`;
  result.error.demand = { code, message };
  return result;
}

/** The "no hub control link" refusal, counted exactly ONCE per refusal (this exact refusal is
 *  the signal), carrying the on-demand cause when one was seen.
 *
 *  When the caller knows the target machine id (`targetInstanceId`), an open
 *  planned-restart hold on it answers the typed `peer_restarting` (`outcome: 'not_sent'`) instead —
 *  the count still happens exactly once either way. */
function _refuseNoHubLink(resolve, demandCause = null, targetInstanceId = '') {
  _noteNoLinkRefusal();
  const typed = _restartingRefusalFor(targetInstanceId, 'not_sent'); // an id, or a `machine` name
  if (typed) return resolve(typed);
  return resolve(_withDemandCause(_noHubLinkError(), demandCause));
}

/**
 * The ON-DEMAND path (lib/hub-bridge-demand.js): ONE bounded HTTP POST to the EXACT target id, used
 * only where the CONTROL WebSocket lane cannot reach the machine a session is bound to. `null` — no
 * configured population, no dep, or a fault inside the helper — leaves the caller's existing refusal
 * exactly as it was: this never becomes a local fallback and never picks another hub.
 */
async function _demandCall(request) {
  const demand = _d().demand;
  if (typeof demand !== 'function') return null;
  try {
    const outcome = await demand(request);
    return outcome && typeof outcome === 'object' ? outcome : null;
  } catch (error) {
    // REPORT: an internal fault is a named refusal at the caller, never a locally run op.
    console.warn(`[hub-bridge] demand path failed: ${error?.message || error}`);
    return null;
  }
}

/**
 * Resolve a `machine` value that matches no CONNECTED hub into ONE exact machine id
 * (lib/hub-bridge-demand.js `resolveNamedTarget`). Answers `null` when this box is not part of a
 * configured population (or the seam is absent) — the caller then keeps today's WS selection exactly
 * — and `{ error }` (a full resolve payload) for a NAMED refusal, which is never followed by a POST.
 */
async function _resolveDemandTarget(wanted) {
  const resolveTarget = _d().resolveDemandTarget;
  if (typeof resolveTarget !== 'function') return null;
  let outcome = null;
  try {
    outcome = await resolveTarget(wanted);
  } catch (error) {
    // REPORT: a resolution fault is "cannot name the target", never a locally run op.
    console.warn(`[hub-bridge] demand target resolution failed: ${error?.message || error}`);
    return null;
  }
  if (!outcome || typeof outcome !== 'object') return null;
  if (outcome.ok === true) {
    const id = String(outcome.targetInstanceId || '');
    return id ? { targetInstanceId: id } : null;
  }
  const code = String(outcome.code || 'hub_unreachable');
  const message = code === 'hub_ambiguous'
    ? `machine '${wanted}' matches several pool members — pass an instance id to choose one`
    : code === 'machine_unknown' ? `no pool member matches '${wanted}' on this machine`
      : `no connected hub matches machine '${wanted}' and no pool member here carries that name`;
  return { error: { ok: false, error: { code, message } } };
}

// ---------------------------------------------------------------------------------------------
// The relay lane's own hub choice: resolve the TARGET over the connected hubs' rosters
// ---------------------------------------------------------------------------------------------

/**
 * The refusals a hub sends BEFORE it runs (or forwards) anything, so a box may safely
 * try the next candidate on them. `machine_unknown` is the hub's registry miss (hub-bridge-ops.js
 * step (b)); `relay_unsupported` is an old hub that has no `relay.*` op at all (`op_unknown`
 * rewritten by `_mapRelayError`) or a target with no relay route (step (g) 404 — nothing ran there).
 * Every OTHER answer — a success, a grant refusal, a deadline, a socket close — is FINAL, because the
 * command may have run.
 */
const PRE_EXECUTION_RELAY_CODES = new Set(['machine_unknown', 'relay_unsupported']);

/** A hub's message name — its hello display name, or the instance id when it named none. */
function _hubName(entry) {
  const name = String((entry && entry.hubDisplayName) || '').trim();
  return name || String((entry && entry.hubInstanceId) || '');
}

/** Does this hub's hello roster list the member by exact instance id? */
function _rosterListsInstanceId(entry, wanted) {
  return (Array.isArray(entry && entry.members) ? entry.members : [])
    .some((member) => String((member && member.instanceId) || '') === wanted);
}

/** Does this hub's hello roster list the member by case-insensitive display name? */
function _rosterListsName(entry, lower) {
  return (Array.isArray(entry && entry.members) ? entry.members : [])
    .some((member) => String((member && member.displayName) || '').toLowerCase() === lower);
}

/**
 * The connected hubs whose hello roster lists `wanted` — exact instance id first, and
 * only when NO hub matches by id, case-insensitive display name. A display-name match that names more
 * than ONE DISTINCT member identity is genuinely ambiguous and refuses `hub_ambiguous` (nothing is
 * sent, exactly like the no-machine refusal); several hubs listing the SAME instanceId are ONE machine
 * and stay candidates.
 *
 * The match only CHOOSES the candidate hubs (and refuses an ambiguous name); the caller's own
 * `wanted` string travels as the frame's `args.target`, because the hub resolves names itself and its
 * audit row must keep naming the machine the way the caller named it.
 *
 * @returns {{hubs: object[]} | {error: object}} `hubs` is [] when no roster lists the target.
 */
function _relayRosterMatches(hubs, wanted) {
  const byId = hubs.filter((entry) => _rosterListsInstanceId(entry, wanted));
  if (byId.length) return { hubs: byId };
  const lower = wanted.toLowerCase();
  const byName = hubs.filter((entry) => _rosterListsName(entry, lower));
  if (!byName.length) return { hubs: [] };
  const identities = new Map();
  for (const entry of byName) {
    for (const member of (Array.isArray(entry.members) ? entry.members : [])) {
      if (String((member && member.displayName) || '').toLowerCase() !== lower) continue;
      const instanceId = String((member && member.instanceId) || '');
      // A nameless member keeps its own identity (the display name) rather than collapsing with
      // another; an id present is the identity, so two hubs naming one machine stay ONE.
      const key = instanceId || `name:${lower}`;
      const seen = identities.get(key) || { instanceId, displayName: String((member && member.displayName) || ''), hubs: [] };
      if (!seen.hubs.includes(entry)) seen.hubs.push(entry);
      identities.set(key, seen);
    }
  }
  if (identities.size > 1) {
    const candidates = [...identities.values()];
    // The sentence names each member by its LABEL (the id is only the helper's
    // lookup key) plus the hub that lists it; the ids ride in `candidates` below.
    const parts = candidates.map((entry) => {
      const label = ownerNameOf({ displayName: entry.displayName, instanceId: entry.instanceId });
      return `${label} (via ${_hubName(entry.hubs[0])})`;
    });
    return {
      error: {
        ok: false,
        error: {
          code: 'hub_ambiguous',
          message: `machine '${wanted}' matches several pool members: ${parts.join(', ')} — pass an instance id to choose one`,
          // The ids a caller needs to retry ride in a data field, never in the sentence above.
          candidates: candidates.map((entry) => ({ instanceId: entry.instanceId, displayName: entry.displayName })),
        },
      },
    };
  }
  // The name matched exactly ONE identity — but its instance id is NOT what travels: the caller's own
  // `wanted` string is sent as `args.target`, and the hub resolves names itself.
  return { hubs: byName };
}

/**
 * The ORDERED hubs to try for a relayed `machine=<member>` call.
 *   1. the roster-matching hubs;
 *   2. then every other connected hub (a stale roster may simply not name the member yet);
 * both groups ordered with the caller's recorded CREATOR hub first (when it is connected), then
 * `hubInstanceId` ascending, so the order is deterministic. The roster match only ORDERS the hubs;
 * the caller's own `wanted` string is what travels as the frame's `args.target` (the hub resolves
 * names itself). `{error}` (hub_ambiguous) is passed through from the roster match, and nothing is
 * sent for it.
 *
 * @returns {object[] | {error: object}} the ordered hubs, or the roster match's `{error}` refusal.
 */
function _relayCandidateHubs(hubs, wanted, creatorHubId) {
  const matched = _relayRosterMatches(hubs, wanted);
  if (matched.error) return matched;
  const creator = String(creatorHubId || '');
  const order = (list) => [...list].sort((a, b) => {
    const rank = (entry) => (creator && String((entry && entry.hubInstanceId) || '') === creator ? 0 : 1);
    const byCreator = rank(a) - rank(b);
    if (byCreator !== 0) return byCreator;
    const ai = String((a && a.hubInstanceId) || '');
    const bi = String((b && b.hubInstanceId) || '');
    return ai < bi ? -1 : ai > bi ? 1 : 0;
  });
  const inRoster = new Set(matched.hubs);
  return [...order(matched.hubs), ...order(hubs.filter((entry) => !inRoster.has(entry)))];
}

/**
 * Put one relay frame on `hub` and resolve with its SETTLED payload — the awaited
 * per-attempt send the failover below needs (attempt N's answer before attempt N+1 exists). `_send`
 * keeps its external contract; this is a thin wrapper, not a change to it.
 */
function _sendAndWait(hub, request) {
  return new Promise((resolve) => _send(hub, resolve, request));
}

/**
 * Send `relay.<op>` to the first candidate and, ONLY on a PRE-EXECUTION refusal
 * (`machine_unknown` / `relay_unsupported`), move to the next one — the failover runs on the SETTLED
 * answer of attempt N before attempt N+1 is sent. Any other answer (success, a grant refusal, a
 * deadline, a hub that went away) is FINAL and is returned as is: the command may have run. The
 * overall budget is the caller's `deadlineMs`; each attempt gets what is left of it.
 *
 * With every candidate refusing pre-execution the answer is `machine_unknown`, its message naming
 * every hub tried. A SINGLE candidate is returned verbatim instead: one connected hub is
 * today's routing byte for byte, and its own `machine_unknown` / `relay_unsupported` message is
 * the more useful one — the rewrite exists for the failover, not to reword a one-hub refusal.
 *
 * The frame's `args.target` is the `wanted` string this box was handed — this box has already canonicalized
 * it to ONE instance id (`_selectAndSend`), and only an UNRESOLVED name (a hub with a roster this box
 * cannot see) travels as the caller typed it, so the hub's audit row still names the machine.
 */
async function _relayAnyCandidate(candidateHubs, { callerSessionId, op, wanted, args, deadlineMs, source = '', callerAttest = '' }) {
  const replaced = _replacedWantedRefusal(wanted); if (replaced) return { ok: false, error: replaced };
  const budget = Math.min(Math.max(1, Number(deadlineMs) || DEFAULT_DEADLINE_MS), MAX_DEADLINE_MS);
  const started = _nowMs();
  let last = null;
  const tried = [];
  for (const hub of candidateHubs) {
    const remaining = budget - (_nowMs() - started);
    // The caller's budget is spent: put NO further frame on the wire (a 1 ms attempt could still run
    // on the target after this box has given up on it).
    if (last && remaining <= 0) break;
    tried.push(hub);
    const answer = await _sendAndWait(hub, {
      callerSessionId,
      op: `relay.${op}`,
      args: { target: wanted, args },
      deadlineMs: Math.max(1, remaining),
      relayTarget: wanted,
      source, callerAttest,
    });
    const code = answer && answer.error ? String(answer.error.code || '') : '';
    if (answer && answer.ok === true) return answer;
    if (!PRE_EXECUTION_RELAY_CODES.has(code)) return answer; // Any other answer is FINAL
    last = answer;
  }
  if (tried.length === 1) return last; // A single hub is today's routing, verbatim
  const riders = last && last.error && typeof last.error === 'object' ? { ...last.error } : {};
  return {
    ok: false,
    error: {
      ...riders,
      code: 'machine_unknown',
      message: `no connected hub has pool member '${wanted}' (tried: ${tried.map(_hubName).join(', ')})`,
    },
  };
}

// The lanes taken when a NAMED machine
// matches no connected hub. The runner lives in ./hub-bridge-box-lanes (this file is at its 1500-line
// cap); it takes this module's collaborators as a dependency object, so its body is the same code that
// ran inline here and every path still settles `resolve`. Caller: `_selectAndSend`.
const _laneDeps = {
  peer: _peer, d: _d, matchLocalMember: _matchLocalMember, localMemberRows: _localMemberRows,
  relayableOps: RELAYABLE_OPS, machineScopedRelayOps: MACHINE_SCOPED_RELAY_OPS, selfIdentity: _selfIdentity,
  resolveDemandTarget: _resolveDemandTarget, demandCall: _demandCall, preWireDemandCodes: PRE_WIRE_DEMAND_CODES,
  refuseNoHubLink: _refuseNoHubLink, restartingRefusalFor: _restartingRefusalFor, withDemandCause: _withDemandCause,
  hubNames: _hubNames, readSessionHubRecord: _readSessionHubRecord, hubByInstanceId: _hubByInstanceId,
  creatorNotConnected: _creatorNotConnected, relayCandidateHubs: _relayCandidateHubs, relayAnyCandidate: _relayAnyCandidate,
};

/**
 * Pick the hub for one call and put the request frame on it. Every refusal is named and
 * NOTHING is sent on it (no local fallback).
 *
 *  - `machine` naming a CONNECTED hub: that hub, frame unchanged (byte-identical to today).
 *  - `machine` naming a pool member with NO connected hub: the ON-DEMAND path —
 *    the name resolved to ONE exact
 *    machine id (cache first, then ONE exact primary lookup), served by ONE bounded POST — consulted
 *    ONLY when the relay lane cannot carry the call (no connected hub, or an op `RELAYABLE_OPS` does
 *    not name). A demand answer that
 *    went out on the wire is final; a pre-wire refusal falls through to the refusal below.
 *  - `machine` naming anything else: any pool member is addressable — a RELAYABLE op is
 *    relayed as `relay.<op>` with `args = { target, args }` through the hub the no-machine branch
 *    below chooses (the hub resolves the name against its machines registry); every other op keeps
 *    today's `hub_unreachable` refusal, unchanged.
 *  - no `machine`: the session's recorded CREATOR hub when it is connected; when its creator records
 *    NO connected hub, ONE on-demand POST to that EXACT id (`_demandCall`, lib/hub-bridge-demand.js)
 *    — never another hub — else today's `hub_unreachable`/`hub_ambiguous` rule as before.
 */
async function _selectAndSend(resolve, { callerSessionId, op, args, machine, deadlineMs = DEFAULT_DEADLINE_MS, source = '', extGate }) {
  if (!isEnabled()) {
    return resolve({ ok: false, error: { code: 'hub_bridge_disabled', message: 'CTM_HUB_BRIDGE=0 on the box' } });
  }
  const hubs = _connectedHubs();
  let wanted = String(machine == null ? '' : machine).trim();
  let hub = null;
  if (wanted) {
    // Canonicalize the name BEFORE the lane choice, so every lane matches an instance id and a miss is an honest `machine_unknown` (never a "pool credential" auth story).
    const route = typeof _d().canonicalTarget === 'function'
      ? require('./machine-ref').namedRoute(_d().canonicalTarget(wanted), hubs.length, wanted) : null;
    if (route && route.resolve) return resolve(route.resolve);
    if (route) wanted = route.instanceId;
    // Step 2: a shard op naming a machine tries the signed peer lane BEFORE the hub match — see
    // shardPeerFirst (lib/hub-bridge-box-peer.js). A post-wire answer is FINAL; pre-wire falls through; other ops never await (sync send).
    const peerAttempt = !SHARD_PEER_OPS.includes(String(op || '')) ? null : await _peer.shardPeerFirst({ callerSessionId, op, args, wanted, deadlineMs, callerAttest: extGate.callerAttest });
    if (peerAttempt?.resolved) return resolve(peerAttempt.resolved);
    // A display name two connected hubs share is AMBIGUOUS — refuse, never the first one.
    const matched = _matchHub(hubs, wanted);
    if (matched.error) return resolve({ ok: false, error: matched.error });
    hub = matched.hub;
    if (!hub) {
      return namedMachineNoHubLanes(_laneDeps, { resolve, callerSessionId, op, args, wanted, deadlineMs, source, extGate, hubs, peerAttempt });
    }
  } else {
    // The recorded creator is resolved BEFORE any "no hub control link" refusal, so a session
    // whose creator merely holds no CONTROL link here can be served on demand (below) instead of
    // being refused outright.
    const record = await _readSessionHubRecord(callerSessionId);
    const recordedHub = record ? _hubByInstanceId(hubs, record.hubPeerId) : null;
    if (recordedHub) {
      hub = recordedHub;
    } else if (record) {
      // The recorded CREATOR has no CONTROL link to this box: ONE on-demand POST to that EXACT id —
      // never another connected hub, and never a local run.
      const demanded = await _demandCall({ callerSessionId, op, args, targetInstanceId: record.hubPeerId, deadlineMs });
      if (demanded) return resolve(demanded);
      return hubs.length ? resolve(_creatorNotConnected(record.hubPeerId, hubs)) : _refuseNoHubLink(resolve, null, record.hubPeerId);
    } else if (!hubs.length) {
      // A machine with NO hub of its own but WITH local members cannot be reached by a
      // bare hub call — name the members so the caller can pass `machine`. No members keeps today's
      // `no hub control link` refusal byte for byte (and still counts it).
      const members = _localMemberRows();
      if (members.length) {
        // The names offered are the ONE policy's labels — a raw row that carries no
        // name reads `another machine`, never `undefined`.
        const names = members.map((row) => ownerNameOf(row));
        return resolve({
          ok: false,
          error: {
            code: 'machine_required',
            message: `this machine has no hub; pass 'machine' (one of: ${names.join(', ')})`,
            members: names,
          },
        });
      }
      return _refuseNoHubLink(resolve);
    } else if (hubs.length > 1) {
      return resolve({
        ok: false,
        error: {
          code: 'hub_ambiguous',
          message: `${hubs.length} hubs are connected: ${_hubNames(hubs)} — pass 'machine' (an instance id or name) to choose one`,
        },
      });
    } else {
      hub = hubs[0];
    }
  }
  // Every relay above returns on its own (its candidate list is awaited), so reaching here is
  // today's non-relayed frame, byte for byte: this hub, this op, these args.
  _send(hub, resolve, { callerSessionId, op, args, deadlineMs, relayTarget: null, source, callerAttest: extGate.callerAttest });
}

/** Mint a rid, arm the deadline, and put the request frame on `hub` (the resolve is settled later). */
function _send(hub, resolve, { callerSessionId, op, args, deadlineMs, relayTarget = null, source = '', callerAttest = '' }) {
  const d = _d();
  const rid = d.randomUUID();
  const wait = Math.min(Math.max(1, Number(deadlineMs) || DEFAULT_DEADLINE_MS), MAX_DEADLINE_MS);
  const entry = { resolve, timer: null, ws: hub.ws, op: String(op || ''), hub, relayTarget };
  _pending.set(rid, entry);
  entry.timer = d.setTimeoutFn(() => {
    // An open hold on this hub answers `peer_restarting` / `unknown` (in flight).
    _settle(rid, restartingRefusal(hub && hub.hubInstanceId, 'unknown', _restartRefusalDeps())
      || { ok: false, error: { code: 'hub_unreachable', message: 'deadline' } });
  }, wait);
  if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
  const frame = {
    type: 'hub-bridge-request',
    v: BRIDGE_VERSION,
    rid,
    callerSessionId: String(callerSessionId || ''),
    op: String(op || ''),
    args: args === undefined ? {} : args,
    deadlineMs: wait,
    // The sender marker the
    // hub records on any pending ask this request raises — this is the `source:'chrome-door'` the
    // door's box lane sets (lib/api/chrome-door.js `runBoxLane`; a Memda `hub_*` tool arrives as
    // `'memda-tool'` through lib/api/hub-bridge.js, which forwards the body field). Present ONLY when
    // a caller named one, so every existing frame stays byte-for-byte what it was; the hub bounds the
    // value into its closed vocabulary and never consults it in a decision.
    ...(String(source || '') ? { source: String(source) } : {}),
    ...(callerAttest ? { callerAttest: String(callerAttest) } : {}), // The per-frame vouch set after a LOCAL verify of an ext caller; present ONLY then, so a uuid caller's frame stays byte-identical. `callerLead` never reaches the wire.
  };
  // REPORT: a send failure (or a socket that is already closed) is a named hub_unreachable, settled
  // through the same table.
  if (!sendFrame(hub.ws, JSON.stringify(frame))) {
    // Nothing left this box, so an open hold answers `peer_restarting` / `not_sent`.
    _settle(rid, restartingRefusal(hub && hub.hubInstanceId, 'not_sent', _restartRefusalDeps())
      || { ok: false, error: { code: 'hub_unreachable', message: 'send_failed' } });
  }
}

/**
 * The routing key a caller left inside `args` (`'machine'`/`'target'`), or ''. `machine` is
 * refused for EVERY op (no op reads it); `target` unless the op owns it — `relay.*` or a PROGRAM_OP.
 */
function _misplacedRoutingKey(op, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return '';
  if (Object.prototype.hasOwnProperty.call(args, 'machine')) return 'machine';
  const name = String(op || '');
  if (name.startsWith('relay.') || PROGRAM_OPS.includes(name)) return '';
  return Object.prototype.hasOwnProperty.call(args, 'target') ? 'target' : '';
}

/**
 * Ask the hub that dialled us to run `op`. Resolves `{ok:true, result}` or `{ok:false, error}` —
 * never rejects, and never runs anything locally. Hub choice is `_selectAndSend` above.
 *
 * `source` is the optional sender marker the request frame carries to the hub
 * (`'chrome-door'` from lib/api/chrome-door.js, `'memda-tool'` from a Memda `hub_*` tool through
 * lib/api/hub-bridge.js). Diagnostic only — it never selects a lane, an op or an answer —
 * and it is omitted from the frame entirely when unset.
 */
function call({ callerSessionId, op, args, machine, deadlineMs = DEFAULT_DEADLINE_MS, source = '', callerLead } = {}) {
  // The routing key rides the call body TOP-LEVEL. A `machine`/
  // `target` left inside `args` was silently ignored while the op ran on whatever hub was named.
  const misplaced = _misplacedRoutingKey(op, args);
  if (misplaced) {
    return Promise.resolve({
      ok: false,
      error: {
        code: 'machine_arg_misplaced',
        message: `'${misplaced}' is a routing key: pass it as the top-level 'machine' argument, not inside args (op ${String(op)})`,
      },
    });
  }
  return new Promise((resolve) => {
    // The executor is NOT async (an async executor would swallow a mid-flight throw into an unhandled
    // rejection); the async steps are the ext-caller gate and the creator-hub lookup, and this tail
    // keeps the "never rejects" contract even if either faults.
    const send = (extGate) => _selectAndSend(resolve, { callerSessionId, op, args, machine, deadlineMs, source, extGate }).catch((error) => {
      // REPORT: an unexpected throw still answers as a named refusal, never as a rejection.
      console.warn(`[hub-bridge] call() failed: ${error?.message || error}`);
      resolve({ ok: false, error: { code: 'hub_unreachable', message: 'internal_error' } });
    });
    const gate = gateBoxExtCaller({ callerSessionId, op, callerLead, verify: _d().extCallerVerify }); // A caller CTM did not start is verified HERE, at send time, on THIS box — the decision is lib/hub-bridge-ext-gate.js; it answers SYNCHRONOUSLY for every other caller (today's path), so no promise is minted and no vouch set for one
    if (gate.ext === false) send(gate); else gate.then((extGate) => (extGate.ok ? send(extGate) : resolve(extGate.refusal)));
  });
}

function listHubs() {
  return _hubEntries().map((entry) => ({ hubInstanceId: entry.hubInstanceId, hubDisplayName: entry.hubDisplayName }));
}

/**
 * The kind of link THIS box holds to one hub, read off the
 * hub map — `listHubs()` deliberately exposes no socket. The uplink mark is LOCAL process state
 * (`lib/reach-dialer.js` hands POOL_LINK_ID to lib/reach-ingress.js, lib/auth-context.js reads it), so
 * nothing a peer sends can claim it. Read-only: open sockets only, filtered (`_hubEntries`).
 *
 * @param {string} hubInstanceId
 * @returns {{direct: boolean, uplink: boolean}} both false for an empty or unknown id.
 */
function hubLinkKinds(hubInstanceId) {
  const id = String(hubInstanceId == null ? '' : hubInstanceId).trim();
  const kinds = { direct: false, uplink: false };
  if (!id) return kinds;
  for (const entry of _connectedHubs()) {
    if (String(entry.hubInstanceId || '') !== id) continue;
    // Narrow: distinguishes the UPLINK kind (this box's own outgoing link) from a direct hub
    // link — not the machine-principal class, so it must not widen to machine-pool/sync-peer-token.
    if (entry.ws && entry.ws.auth && entry.ws.auth.source === 'pool-uplink') kinds.uplink = true;
    else kinds.direct = true;
  }
  return kinds;
}

function pendingCount() {
  return _pending.size;
}

function _resetForTests() {
  _deps = null;
  _hubs.clear();
  _pending.clear();
  // The link-events chain and report latch (lib/hub-bridge-link-events.js) and the refusal ring
  // are process state too.
  noLinkRefusals = 0;
  _noLinkRefusalAt.length = 0;
  return _linkEvents.reset(); // the queued appends' tail: a test awaits it before its next case reads
}

module.exports = {
  BRIDGE_VERSION,
  DEFAULT_DEADLINE_MS,
  MAX_DEADLINE_MS,
  LINK_EVENTS_FILE,
  LINK_EVENTS_ROTATE_BYTES,
  LINK_EVENTS_READ_BYTES,
  LINK_EVENTS_WINDOW_MS,
  NO_LINK_REFUSALS_MAX,
  // The close-cause row cap, the bounded bucket cap and `byCode`'s top-N — exported
  // so the unit test pins the numbers instead of re-spelling them.
  LINK_EVENT_REASON_MAX_CHARS,
  LINK_EVENT_CODE_BUCKETS_MAX,
  LINK_EVENT_BY_CODE_TOP,
  linkEventsPath,
  configure,
  isEnabled,
  noteHello,
  // The hub announced a planned restart on its own control link.
  noteHubRestarting,
  noteResponse,
  status,
  call,
  listHubs,
  hubLinkKinds,
  liveHubMembers,
  pendingCount,
  _resetForTests,
  // Exported for the direction-matrix test.
  _matchLocalMember,
  // The peer lane's own target match and coordinator read, exported for their tests.
  // Split: both now live in lib/hub-bridge-box-peer.js and are re-exported here so every existing
  // test import keeps working. `SHARD_PEER_OPS` (was COORDINATOR_PEER_OPS) is the shard-op allowlist.
  _peerRow: _peer._peerRow,
  _isCoordinator: _peer._isCoordinator,
  SHARD_PEER_OPS,
  // The proof, wired by server/init/13.js and exported for its unit test.
  createLocalSessionProof,
  // The close-cause bucket and its top-N, exported for their unit test (the bounded
  // eviction is otherwise unobservable through status(), which only ever reports the top 5).
  _countCloseCode,
  _topCloseCodes,
};
