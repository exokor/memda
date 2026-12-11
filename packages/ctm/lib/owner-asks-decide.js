'use strict';

// The server half of the decide route.
//
// THE ONE DECIDE ROUTE, ANSWERED BY THE OWNING MACHINE. `POST /api/owner-asks/decide`
// exists on EVERY CTM with the same body —
//
//   { machine: string, id: string, decision: 'allow'|'deny', ttlSec?: number, always?: boolean }
//
// — and the machine named in `machine` is the only one that resolves. On the owner (`machine ===
// self`) the item is looked up in the LOCAL outbox snapshot and handed to that kind's existing
// resolver; on any other machine the request is FORWARDED to the owner over the peer-control HTTP
// leg with the hub-minted `x-ctm-owner-assert` and the owner's status + body are returned
// verbatim. A hub therefore stores no decision and a second answer from another hub gets the
// owner's own `409 already_decided`.
//
// THIS MODULE OWNS NO TRANSPORT, NO STORE AND NO CLOCK. Every reader and writer is an injected
// function (`deps`), exactly like lib/owner-asks.js and lib/owner-asks-hub.js, so a unit test
// drives every acceptance criterion with plain fakes — no server, no port, no db.
//
// DI NOT A GLOBAL: `S`, `S.ownerAskOutbox`, `S._runtimeApprovalExecutor` and the catalog are read
// by the boot wiring in lib/api/owner-asks.js (server/init/14.js) and handed in here — this module
// is in the `lib` layer, which may not require `server/**` (lint/dependency-rules.json).
//
// DISMISS. A third decision rides this route: `{ machine, id, decision: 'dismiss', fingerprint? }`. It
// follows the SAME owner-machine rule as allow/deny (local → this machine, otherwise forwarded with the
// fingerprint), is valid for EVERY kind, and calls NO kind resolver: it hides the item from the
// owner-asks set (lib/owner-asks.js `dismiss`) and answers `200 {ok: true, state: 'dismissed'}`. The ask
// itself is untouched — an approval stays pending in its session, a question stays open for its agent.
//
// AS BUILT, server-side. The desktop chip's two legacy routes (server/parts/15-runtime-dev.js
// `/api/runtime/approvals/:id/resolve` and `/api/approvals/:id/action`) are BRIDGED here for a
// MIRROR session: the hub owns no such session, so its own resolver can only answer a false
// `session_not_live`. `mirrorApproval`/`mirrorApprovalAction` decide such a session over this same
// route's remote branch and map the owner's answer back onto the legacy route's response contract.
// A LOCAL (or unclaimed) session returns null and the route's own path runs byte-identically.
//
// An
// ACCESS allow grants what the ask NAMED. A `ref.tier === 'browser'` ask (`lib/owner-asks.js`
// `accessAsks`) carries its origin/tool/toolTier/lead, so it is answered with a per-origin
// browser grant (`origins:[origin]`, `mode` from the tool's own tier, at the LEAD when it came from a
// worker) rather than the empty observe grant that cleared nothing while answering `{ok:true}`. It
// then VERIFIES the post-condition through the store's own readers (`browserGrantFor` /
// `tierGrantLive`) and answers `500 grant_not_effective` instead of a success it cannot see.
//
// The
// browser branch is keyed on the ask's PROVENANCE (`ref.doorAsk`), never on its `tier`. A door ask
// (`doorAsk === true`) names ONE `origin` and must be granted per-origin; a GENERIC browser-tier ask
// (the hub-bridge gate's own row — `tier:'browser'`, no `kind`, no `origin`) has no origin concept and
// is granted for the session, exactly as the Machines page grants it. The refusals below are unchanged
// — only their subject moved from `tier === 'browser'` to `doorAsk`. So: a door ask with no origin is
// still refused `400 browser_ask_origin_missing`, a door ask on a developer-tier tool is still
// `409 browser_ask_needs_card`, and a generic browser ask is written (`tier:'browser'`, no origins,
// one session, one hour, never durable).

const { ownerAuthOf: ownerAuthOfDefault, OWNER_ASSERT_HEADER, OWNER_DEVICE_HEADER } = require('./program/owner-auth');
// The STRIP+MINT rule lives with the forwarder that owns the `x-ctm-owner-assert` wire contract
// (lib/remote-session-forward.js `mintOwnerAssertValue`), exported so the hub mints its assertion with
// the SAME rule — never a second copy. This module also adds `ownerForwardDeviceValue` from it too.
const { mintOwnerAssertValue, ownerForwardDeviceValue } = require('./remote-session-forward');
// The one forward header the hub
// adds and the box's route-local admission reads. Both ends import the NAME from the store module so
// there is exactly one spelling of it.
const { TOKEN_HEADER: DECIDE_TOKEN_HEADER, createUplinkDecideDoor } = require('./owner-ask-decide-tokens');
// The relay stamping itself — `_stampForwarded` (a member's
// credential refusal becomes 502 `owner_refused_relay`) and `_stampLocalAnswer`. Kept in its own
// module (lib/owner-asks-relay-stamp.js) so this file stays under the 1500-line cap.
const { _stampForwarded, _stampLocalAnswer } = require('./owner-asks-relay-stamp');
// The attested door's body (validate the certified assert, then the shared tail).
const { createAttestedDoor } = require('./owner-asks-decide-attested');
const { createPermissionDecider, isPermissionAskId, remoteDeclineAnswer } = require('./owner-asks-permission'); const { createMachineJoinDecider } = require('./owner-asks-machine-join'); // Permission + machine_join branches — own leaf modules (1500-line cap)
const DECIDE_PATHNAME = '/api/owner-asks/decide';
// The 503 codes that mean "the link is
// down", not "the owner refused". A decision that gets one of these is QUEUED (the outbox delivers it
// on the next frame proving the link is live), never returned as a dead end. Every other status —
// 401/403/404/409/500 — is never queued; the decider then stamps it: a 401 (or a 403 whose `error` is
// a credential refusal) becomes 502 `owner_refused_relay`, everything else is relayed verbatim with
// `answeredBy`/`relayedBy`.
const TRANSPORT_CODES = new Set(['machine_unreachable', 'machine_restarting', 'machine_tls_handshake_timeout']);
// The queued answer's bound, read by the client to say "delivered when … is back (until HH:MM)".
const QUEUED_STATUS = 202;
// The access TTL default: the ask answers an exec/read/browser op for one hour unless the caller
// says otherwise (lib/hub-bridge-access.js clamp: 1..28800 s).
const DEFAULT_ACCESS_TTL_SEC = 3600;
// The `access:` id an access ask is addressed by (lib/owner-asks.js `accessAsks`
// builds `access:<pendingId>`), and the closed tombstone vocabulary it records (lib/hub-bridge-pending.js).
const ACCESS_ID_PREFIX = 'access:';
const TOMBSTONE_OUTCOMES = Object.freeze(['allow', 'deny', 'expired']);
// What a decision on a vanished ask SAYS, per tombstone outcome. The incident this fixes: the owner
// approved an ask ~17 min after it was raised, the serving box had pruned it, the route answered a bare
// `already_decided`, and the surface read as success while nothing was granted — so every sentence below
// names what actually happened and what the agent does next.
const TOMBSTONE_MESSAGE = Object.freeze({
  allow: 'This ask was already allowed',
  deny: 'This ask was already denied',
  expired: "This ask expired before it was answered; the agent's next call will raise a new one",
});
// The `choose` decision's two new fields, bounded exactly like `machine`/`id`/`decision`
// above. A value that is empty (or whitespace) is the one refusal: the executor has nothing to match
// against the live menu, so the honest answer is `value_required`.
const DECIDE_VALUE_MAX = 40;
const DECIDE_FINGERPRINT_MAX = 200;
// A `dismiss` may name the session
// its ask belongs to, so the owner-side row (`lib/owner-asks.js` `dismiss(id, fingerprint, sessionId)`)
// can prune it later on positive evidence. Bounded exactly like the outbox's own `DISMISS_SESSION_MAX`.
const DECIDE_SESSION_MAX = 200;

function _text(value, max = 200) {
  return value === undefined || value === null ? '' : String(value).trim().slice(0, max);
}

function _obj(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/**
 * The AUTHENTICATED peer instance id of an inbound HTTP request, or `''`. It is `req.ctmAuth`'s
 * `peerInstanceId`, the value the server's ONE auth wall resolved from the credential
 * (server/parts/11-authorize-ws.js `_authorizeHttpRequest`) and never a header, a body field or a
 * query parameter — the same read lib/replica-authority.js `authenticatedSource` makes. Only an
 * AUTHENTICATED principal names one, so a local loopback click (browser / device / curl with no peer
 * credential) reads `''` and the owner-assert rule below decides.
 *
 * @returns {string}
 */
function _verifiedPeerInstanceId(req) {
  const auth = _obj(req && req.ctmAuth);
  if (!auth || auth.authenticated !== true) return '';
  return _text(auth.peerInstanceId || auth.peer_instance_id, 160);
}

/**
 * Provenance: the hub instance id the decision is recorded against.
 *
 * A decide that reached the OWNER over
 * the peer-control leg is recorded against the AUTHENTICATED hub that forwarded it — its
 * `req.ctmAuth.peerInstanceId`, the id the transport proved. The owner assertion the hub minted is NOT
 * that id: a hub whose page posted same-origin mints `browser:cors`, so keying provenance off the
 * assertion named the owner's own browser instead of the hub that clicked (the dev-pair finding).
 * With no verified peer id (this machine's own browser, the phone, loopback) the request is deciding on
 * THIS machine, so the owner-assert client (`hub:<instanceId>`) else this machine's id is it.
 *
 * Display/ledger provenance ONLY: it changes neither who may decide nor any auth check.
 *
 * @returns {string} '' only when this machine has no minted id yet
 */
function hubInstanceIdOf(req, selfInstanceId, ownerAuthOf = ownerAuthOfDefault) {
  // The verified peer wins: it is proof from the transport, not a forwarding label the caller chose.
  const peer = _verifiedPeerInstanceId(req);
  if (peer) return peer;
  const auth = typeof ownerAuthOf === 'function' ? ownerAuthOf(req) : null;
  const client = _text(auth && auth.ok === true ? auth.client : '', 200);
  return client.startsWith('hub:') ? client.slice(4) : _text(typeof selfInstanceId === 'function' ? selfInstanceId() : selfInstanceId, 160);
}

/** Validation. `null` = a valid body; otherwise the refusal this route writes. */
function validateDecideBody(body) {
  const b = _obj(body);
  if (!b) return { status: 400, payload: { ok: false, error: 'object_body_required' } };
  const machine = _text(b.machine, 160);
  const id = _text(b.id, 200);
  const decision = _text(b.decision, 16).toLowerCase();
  if (!machine) return { status: 400, payload: { ok: false, error: 'machine_required' } };
  if (!id) return { status: 400, payload: { ok: false, error: 'id_required' } };
  if (decision === 'choose') {
    // `choose` rides this route rather than a new one, so the owner gate, the machine
    // forward and the derived refusal all come for free. The option VALUE is the only required
    // new field; the fingerprint is optional (an older capture may not carry one) and the executor
    // re-reads the live menu anyway.
    if (!_text(b.value, DECIDE_VALUE_MAX)) return { status: 400, payload: { ok: false, error: 'value_required' } };
    return null;
  }
  // `dismiss` is valid for EVERY kind (it answers no kind's ask, it only hides it), so it needs no
  // per-kind field beyond the optional `fingerprint` a `choice` row carries — read where it is used.
  // It also accepts an OPTIONAL `sessionId` (a string, bounded here; read where the dismiss
  // is executed and forwarded), so the owner-side row can name the session its ask belongs to. A body
  // without one is unchanged, and a non-string is not a session id — refuse it rather than coerce it.
  if (decision === 'dismiss') {
    if (b.sessionId !== undefined && b.sessionId !== null && typeof b.sessionId !== 'string') {
      return { status: 400, payload: { ok: false, error: 'session_id_invalid' } };
    }
    return null;
  }
  if (decision === 'decline') return isPermissionAskId(id) ? null : { status: 400, payload: { ok: false, error: 'invalid_decision' } }; // `decline` is a PERMISSION ask's verb alone (predicate beside the id's minter); every other kind keeps 400 invalid_decision
  if (decision !== 'allow' && decision !== 'deny' && decision !== 'open' && decision !== 'check' && decision !== 'request') return { status: 400, payload: { ok: false, error: 'invalid_decision' } }; // `request` is admitted here like open/check — the permission KIND's own branch (_decideLocalAsk) is what refuses it on every other kind
  return null;
}

// ---- the access allow's mode + post-condition readers -----------------------------
//
// These are pure functions over the ask's own facts plus ONE injected store reader, so they live at
// module scope rather than in the factory body: the decider keeps only its seam wiring and stays inside
// its function-size budget. Behaviour is unchanged — the reader is still reached exactly as the factory
// reached it, and a non-function reader is still "not wired" (`null`).

/**
 * The browser MODE a tool's own tier needs. `act` and `developer` tools are refused by an
 * observe-only grant (lib/chrome-door/policy.js `chrome_mode_observe_only`), so an ask raised by
 * `new_page` must be answered with an `act` grant — the exact thing the owner's click named.
 */
function _browserModeFor(toolTier) {
  // Only an observe-tier tool gets observe; anything else, including
  // a row from an older box with no recorded tier, gets act — the mode the ask's own tool needs.
  return toolTier === 'observe' ? 'observe' : 'act';
}

/**
 * The post-condition of a BROWSER allow — the store's own `grantFor(machine, session)` must hold
 * a LIVE grant that covers the ask's origin, with `act` when the tool's tier needs it and `developer`
 * when the tool itself does. `browserGrantFor` is the injected reader (lib/hub-bridge-access.js
 * `browserGrantFor`); a non-function reader means "not wired".
 * @returns {null|{ok:boolean, detail?:string, grant?:object}}
 */
function _verifyBrowserGrant(browserGrantFor, { machineId, sessionId, origin, toolTier }) {
  if (typeof browserGrantFor !== 'function') return null;
  const grant = _obj(browserGrantFor(machineId, sessionId));
  if (!grant) return { ok: false, detail: `no live browser grant for ${sessionId || '(no session)'}` };
  const origins = Array.isArray(grant.origins) ? grant.origins : [];
  if (!origins.includes(origin)) {
    return { ok: false, detail: `the live browser grant does not include ${origin}` };
  }
  if (toolTier === 'act' || toolTier === 'developer') {
    if (grant.mode !== 'act') return { ok: false, detail: `the live browser grant is ${_text(grant.mode, 20) || 'unknown'}-only, but ${toolTier} needs act` };
  }
  if (toolTier === 'developer' && grant.developer !== true) {
    return { ok: false, detail: 'the live browser grant does not carry developer' };
  }
  return { ok: true, grant };
}

/**
 * The post-condition of a read/exec allow — the tier grant itself must be live for the caller session.
 * `tierGrantLive` is the injected reader (non-function = "not wired") AND the gate's own predicate: `decide()`
 * calls the same `tierLive` — two live TTL rows then two durable trust-file rows (session, then `'*'`); no drift.
 * @returns {null|{ok:boolean, detail?:string}}
 */
function _verifyTierGrant(tierGrantLive, { machineId, sessionId, tier }) {
  if (typeof tierGrantLive !== 'function') return null;
  if (tierGrantLive(machineId, sessionId, tier)) return { ok: true };
  return { ok: false, detail: `no live ${tier} grant for ${sessionId || '(no session)'}` };
}

/**
 * What the answer actually granted, for the owner's toast — the ask's own facts (origin, mode,
 * developer, session) and the EFFECTIVE lifetime the store reported. A browser row reports the LIVE
 * grant's mode/developer when the post-condition could read one (verified it), so the toast can
 * never claim more than is in force.
 */
function _grantedPayload({ browser, tier, ttl, sessionId, origin, mode, toolTier, written, live }) {
  const row = _obj(written) || {};
  const effectiveTtl = Number(row.ttlSec) > 0 ? Number(row.ttlSec) : ttl;
  if (!browser) return { tier, ttlSec: effectiveTtl, sessionId };
  return {
    tier: 'browser',
    // The origin THIS Allow answered (the live row may also hold earlier ones; the toast names this one).
    origins: [origin],
    mode: live && (live.mode === 'act' || live.mode === 'observe') ? live.mode : mode,
    developer: live ? live.developer === true : toolTier === 'developer',
    ttlSec: effectiveTtl,
    sessionId,
  };
}

// ---- The audit rows --------------------------------------------------------
//
// The audit writer is the injected dep when a boot supplied one, else lib/hub-bridge-access.js
// `auditOwnerAsk` (lazily required, exactly like `_catalog`/`_proxy` in the factory — this module
// reaches no store directly). That writer is a NO-OP until the store is configured, so a DI unit test
// that drives the decider with plain fakes appends nothing anywhere (the row is best-effort — the
// store's own append chain never rejects and never fails the op it describes). `depWriter` is the
// factory's `auditOwnerAsk` dep, threaded here so the factory body carries only the call sites.

/** The audit writer: the injected dep, else the lazily-required lib/hub-bridge-access.js writer. */
function _auditOwnerAsk(depWriter, entry) {
  const writer = typeof depWriter === 'function' ? depWriter : require('./hub-bridge-access').auditOwnerAsk;
  return writer(entry);
}

/**
 * The ONE decide row — the item, the decision, the HTTP status the owner was
 * answered with and, on a refusal, its code (without the code a refused click and a no-op click look
 * identical from the machine that owns the decision — which is why this incident took a census to
 * diagnose). `machineId`/`callerSessionId` are the ask's own provenance, falling back to the item's
 * own fields, so the row joins the same `(machineId, callerSessionId)` its grant row is keyed by.
 */
function _auditDecide(depWriter, { item, decision, answer, ms }) {
  const ref = _obj(item && item.ref) || {};
  const payload = _obj(answer && answer.payload) || {};
  return _auditOwnerAsk(depWriter, {
    kind: 'decide',
    machineId: _text(ref.callerMachine || (item && item.machine), 160),
    callerSessionId: _text(ref.callerSessionId || (item && item.sessionId), 200),
    itemId: _text(item && item.id, 200),
    tier: _text(ref.tier, 40),
    decision: _text(decision, 16),
    status: Math.max(0, Number(answer && answer.status) || 0),
    code: _text(payload.error, 80),
    ms,
    by: 'inbox',
  });
}

/**
 * The decide row for an outcome this route gave WITHOUT a local item — the ask was
 * gone (409), the request was forwarded (the owner's own status comes back), the gate refused it (403)
 * or the body was invalid (400). The row is built from the REQUEST (its `machine`/`id`/`decision`) and
 * the answer's own status + code, and rides the SAME sink as the item-bound row above (`auditOwnerAsk`,
 * the writer the `{kind:'grant', …, by:'inbox'}` row uses). `itemId`/`machineId` are the request's
 * fields here: a gone ask has no `ref` to name its caller session, so that field stays empty.
 */
function _auditDecideOutcome(depWriter, { body, answer }) {
  const b = _obj(body) || {};
  const payload = _obj(answer && answer.payload) || {};
  const upstream = _obj(payload.upstream) || {};
  return _auditOwnerAsk(depWriter, {
    kind: 'decide',
    machineId: _text(b.machine, 160),
    callerSessionId: '',
    itemId: _text(b.id, 200),
    tier: '',
    decision: _text(b.decision, 16).toLowerCase(),
    status: Math.max(0, Number(answer && answer.status) || 0),
    code: _text(payload.error || payload.code, 80),
    ms: 0,
    by: 'inbox',
    // WHICH machine answered — this hub (`answeredBy: <self>`, a local answer or
    // the owner gate) or the member a refusal was forwarded to — plus, for a stamped relay refusal, the
    // member's ORIGINAL status in `upstream.status`; 0 when the answer carried no upstream.
    answeredBy: _text(payload.answeredBy, 160),
    upstreamStatus: Math.max(0, Number(upstream.status) || 0),
  });
}

// ---- Finish: the decider's option table + its uplink door, at module scope -----------------
//
// Both were lifted out of `createOwnerAskDecider` verbatim (function-size budget: the factory holds
// only its seam wiring). Neither changes behaviour — the option table is built from the same `deps`
// with the same per-seam default, at the same moment; the door returns the same value for the same
// store.

/**
 * The decider's own option table: every reader/writer the factory closes over, with the exact default
 * each seam had inline. `deps` itself is NOT replaced — a callee that reads it directly
 * (`resolveForwardTarget(mirror, deps)`, `getMirrorSessionMachine(id, deps)`) still gets the caller's
 * original object, threaded separately in the factory.
 *
 * @param {object} deps the factory's own argument
 * @returns {object} the resolved options
 */
function _resolveDeciderOptions(deps = {}) {
  const {
    selfInstanceId = () => '',
    localSnapshot = () => null,
    merged = () => null,
    execute = async () => ({ ok: false, state: 'unknown', error: 'approval_unknown' }),
    // `(args) => S._humanApprovalResolver.resolveHumanApproval(args)` — the phone's own
    // resolver, the ONE path that answers a `pending_review` by its `decisionRowId`. `null` = not wired:
    // a pending_review falls through to the executor (its legacy behaviour), which is what a DI test
    // that wires no resolver sees.
    resolveHuman = null,
    approvalRow = () => null,
    attentionFrame = () => ({ seq: 0 }),
    clearAttention = (sessionId) => attentionFrame(sessionId),
    isTerminal = () => false,
    grantGrants = async () => ({}),
    // The POST-CONDITION readers of an access allow — the grant store's own live lookups
    // (`lib/hub-bridge-access.js` `browserGrantFor` / `tierGrantLive`, wired in lib/api/owner-asks.js).
    // `null` = not wired: the route reports what it wrote instead of inventing a verdict it cannot read.
    browserGrantFor = null,
    tierGrantLive = null,
    denyPending = () => false,
    // The tombstone reader (lib/hub-bridge-access.js `pendingTombstoneOf`,
    // wired in lib/api/owner-asks.js beside `denyPending`). `null` = not wired: a vanished access ask is
    // answered `ask_expired` rather than the legacy bare `already_decided`.
    pendingTombstoneOf = null,
    // The DISMISS writer: lib/owner-asks.js `dismiss(id, fingerprint, sessionId)` — hides the item from
    // this machine's own frames (the session it names is what lets a later round prune the row on
    // positive evidence). `null` = no outbox wired, which makes a dismiss answer 503 (there is no set
    // to hide it from) instead of claiming a success nothing acted on.
    dismissAsk = null,
    // `(req, sessionId, body) => S._selectRemoteTerminalChoice(req, sessionId, body, message)`
    // — the owning machine's own choice executor (keystroke plan + closed-loop verify). `null` when this
    // build has no remote-session API, which makes a `choose` answer `400 not_decidable`.
    selectChoice = null,
    catalog = null,
    forwardMachineHttp = null,
    // The owner-ask audit
    // writer, `lib/hub-bridge-access.js` `auditOwnerAsk`. It defaults to that module (lazily required,
    // exactly like `_catalog`/`_proxy` — this module reaches no store directly) and it is a NO-OP until
    // the store is configured, so a DI unit test that drives this decider with plain fakes appends
    // nothing anywhere. `null` disables the rows outright.
    auditOwnerAsk = null,
    // This decider's own clock, read ONLY for a decide row's `ms` (the store stamps `at`, so a
    // decide row and the grant row it wrote share one clock).
    now = () => Date.now(),
    ownerAuthOf = ownerAuthOfDefault,
    mintOwnerAssert = (req) => mintOwnerAssertValue(req, { ownerAuthOf }),
    // `(machine, id) => token` — the token this hub was handed for that ask over
    // its own uplink, kept server-side by lib/owner-asks-hub.js `decideTokenFor`. `null` = this hub has
    // no store wired, so the forward carries no token (byte-identical to before).
    decideTokenFor = null,
    // The decision outbox
    // (lib/owner-ask-decision-outbox.js). `null` = not wired: a stale or transport-failed decide
    // behaves exactly as before (503, dropped) — the whole seam is optional.
    outbox = null,
    // The hub store's two readers — `(machine) => boolean` (is its set stale?) and
    // `(machine) => {bootId, askIds:Set}|null` (its live view). Both `null` = an older hub: the
    // stale check is skipped and nothing is queued.
    isStale = null,
    setOf = null,
    // The single-use token store (`lib/owner-ask-decide-tokens.js`). Consulted
    // ONLY by `decideUplink` — the door the route shell takes for a request that arrived on this
    // machine's own pool uplink — and only for a pending hook-park approval. `null` = off: that
    // door answers exactly today's 403 `owner_required`.
    decideTokens = null,
    statusFor = null,
    publicResolveBody = null,
    // The OWNING machine's ask ledger
    // (`lib/owner-ask-ledger.js`). Optional — absent means a successful local resolve records nothing,
    // so a DI unit test that drives the decider with plain fakes is unchanged. Bookkeeping only: the
    // ledger never changes what is decided or the answer the route writes.
    ledger = null,
    // The roster reader a decided row names its deciding hub with
    // (`lib/hub-bridge-browser-access.js` `machineNameFor`, the same reader the status read uses).
    // `null` = not wired: the row records the hub INSTANCE ID and omits the display name.
    machineNameFor = null,
    log = (message) => console.warn(message), permissionsService = null, markDirty = null, machineJoin = null, // Permission + machine_join seams (all null = a DI test sees 503; markDirty is shared)
  } = deps;
  return {
    selfInstanceId, localSnapshot, merged, execute, approvalRow, attentionFrame, clearAttention,
    isTerminal, grantGrants, browserGrantFor, tierGrantLive, denyPending, pendingTombstoneOf,
    dismissAsk, selectChoice, catalog, forwardMachineHttp, auditOwnerAsk, now, ownerAuthOf,
    mintOwnerAssert, decideTokenFor, decideTokens, statusFor, publicResolveBody, ledger, machineNameFor, log,
    outbox, isStale, setOf, resolveHuman, permissionsService, decidePermission: createPermissionDecider({ permissionsService, markDirty }), decideMachineJoin: createMachineJoinDecider(machineJoin || {}),
  };
}

/**
 * The SECOND door onto the SAME decision path, for a decision that arrived on
 * THIS machine's own authenticated uplink connection (admission owned by `lib/owner-ask-decide-tokens.js`;
 * the route shell dispatches here IFF the request authenticated as `pool-uplink`). With no store wired it
 * is exactly the owner gate's 403. Lifted out of the factory for its function-size budget — the wiring
 * is identical, `_self`/`_findLocalAsk`/`_decideAdmitted` are still read from the factory's own scope.
 *
 * @returns {(args: object) => Promise<{status: number, payload: object}>}
 */
/**
 * Record a SUCCESSFUL local resolve in the owning machine's ask ledger — the
 * outcome the requester and the EM could never read (the incident's defect (2)). A `dismiss` resolves
 * nothing (it only hides the item), and a refusal is not a decision, so neither records. Bookkeeping
 * only: no status code or response body changes. Lifted out of the factory for its function-size
 * budget — the caller passes the same `deps`/locals it closes over.
 *
 * @param {object|null} ledger lib/owner-ask-ledger.js, or null when the lane is off
 * @param {(machineId: string) => string} [opts.machineNameFor] the roster reader that names the
 *   deciding hub (`null` = not wired, and the row omits `hubName`).
 * @returns {void}
 */
function _recordLedgerDecision(ledger, { id, decision, req, selfInstanceId, ownerAuthOf, machineNameFor, now, log, answer }) {
  if (!ledger || typeof ledger.decided !== 'function') return;
  if (Number(answer && answer.status) !== 200 || decision === 'dismiss') return;
  try {
    // The AUTHENTICATED peer when the request arrived over the peer-control leg — the hub id the
    // transport proved, never the `browser:cors` label the hub's own page minted into the assertion.
    const hub = hubInstanceIdOf(req, selfInstanceId, ownerAuthOf);
    let hubName = '';
    if (typeof machineNameFor === 'function' && hub) {
      try {
        hubName = _text(machineNameFor(hub), 200);
      } catch {
        /* expected: a roster read fault omits only the display name; the hub id is still recorded */
        hubName = '';
      }
    }
    ledger.decided(id, {
      decision,
      by: 'inbox',
      hub,
      ...(hubName ? { hubName } : {}),
      at: Number(now()) || 0,
    });
  } catch (error) {
    // REPORT: a ledger fault must never fail the decision it describes
    log(`[owner-asks] ledger decided failed for ${id}: ${(error && error.message) || error}`);
  }
}

/**
 * Resolve the owning machine's forward target from the catalog. Every failure — a catalog
 * fault, a missing row, an `ok:false` target — becomes the honest unreachable 503 carrying the
 * catalog's OWN refusal code (`machine_unreachable` / `machine_restarting` / the peer-credential code),
 * so a restarting box is never reported as gone. Lifted out of `_dial` for the factory's
 * function-size budget; `_dial` remains the ONE caller, so a decide forward and the status read
 * still resolve their target through the same code.
 *
 * @returns {{target: object} | {unreachable: {status: number, payload: object}}}
 */
function _dialTarget({ cat, machine, deps, log }) {
  const mirror = { machineInstanceId: machine, machineName: '' };
  let target = null;
  try {
    target = cat && typeof cat.resolveForwardTarget === 'function' ? cat.resolveForwardTarget(mirror, deps) : null;
  } catch (error) {
    // REPORT: a catalog fault is "this machine cannot be dialled", never a local decision
    log(`[owner-asks] catalog lookup failed for ${machine}: ${(error && error.message) || error}`);
    target = null;
  }
  if (target && target.ok === true) return { target };
  const row = cat && typeof cat.machineRowForMirror === 'function' ? cat.machineRowForMirror(mirror, deps) : null;
  const machineName = _text((row && (row.displayName || require('./machine-owner-label').machineOwnerName(row.instanceId))) || (target && target.body && target.body.machineName), 200); // the unreachable machine's name through the ONE policy, never its id
  const code = _text(target && target.body && target.body.code, 80) || 'machine_unreachable';
  return { unreachable: { status: 503, payload: { ok: false, error: code, machine, ...(machineName ? { machineName } : {}) } } };
}

/**
 * The headers a forward may carry — the owner assertion (a CAPTURED delivery
 * string, else minted from `req` here), the uplink decide token (read server-side, attached
 * AFTER the owner gate), and — on the DECIDE forward only — the desktop credential, from the
 * `ctm_owner_device` cookie alone. A fault in any read leaves an honest empty value.
 */
function _dialHeaders({ req, machine, pathname, body, capturedAssert, mintOwnerAssert, decideTokenFor, log }) {
  let assert = '';
  if (typeof capturedAssert === 'string') {
    assert = _text(capturedAssert, 120);
  } else {
    try {
      assert = _text(mintOwnerAssert(req), 120);
    } catch (error) {
      // REPORT: minting is a pure predicate read; a fault in it must not send an unasserted request
      log(`[owner-asks] owner assertion mint failed: ${(error && error.message) || error}`);
      assert = '';
    }
  }
  let decideToken = '';
  if (typeof decideTokenFor === 'function') {
    try {
      decideToken = _text(decideTokenFor(machine, _text(body && body.id, 200)), 200);
    } catch (error) {
      // REPORT: a store fault means "no token today" — the decision still forwards under the owner
      // assertion, exactly as before (an uplink box then refuses it, as it does today).
      log(`[owner-asks] decide-token read failed for ${machine}: ${(error && error.message) || error}`);
      decideToken = '';
    }
  }
  // The decide forward also speaks for the page's paired desktop browser. The value
  // is the cookie's, with any inbound header stripped — the ONE strip+copy rule lives in the forwarder.
  const ownerDevice = pathname === DECIDE_PATHNAME ? _text(ownerForwardDeviceValue(req), 512) : '';
  return {
    ...(assert ? { [OWNER_ASSERT_HEADER]: assert } : {}),
    ...(decideToken ? { [DECIDE_TOKEN_HEADER]: decideToken } : {}),
    ...(ownerDevice ? { [OWNER_DEVICE_HEADER]: ownerDevice } : {}),
  };
}

// ---- The forward leg ---------------------------------------------------------------------
//
// Lifted out of `createOwnerAskDecider` (with its two thin wrappers and the status read) for the
// factory's function-size budget, exactly like `_resolveDeciderOptions`/`_createUplinkDoor` before it.
// `_dial` stays the ONE place a decide forward and the status read resolve a target and dial the
// peer-control leg; every seam it used to close over is passed in, so the behaviour is identical.

/**
 * The shared dial: the remote branch — dial the OWNING machine and return its answer. The hub never
 * applies the decision locally and never sends an unauthenticated request — the caller has
 * already passed `ownerAuthOf`, and the assertion is minted (inbound copy stripped) for exactly this
 * hop. It resolves the owning machine's target, optionally attaches the uplink decide token,
 * dials over the peer-control leg and returns the owner's status + body VERBATIM. `_forwardToMachine`
 * (decide) and `_forwardGetToMachine` (the status read) are the two callers — the target
 * resolution and the unreachable vocabulary are the same, so the status read can never report an
 * unreachable owner differently from a decide. The module-level `_dialTarget`/`_dialHeaders` helpers
 * hold the target resolution and the header building.
 *
 * @param {string} [input.assert] an owner-assert string CAPTURED at click time, delivered
 *   by the outbox (`deliverQueued`). Omitted = mint one from `req` here, exactly as before.
 * @returns {Promise<{status: number, payload: object}>} the owner's status + body verbatim, or the
 *   honest 503 `machine_unreachable` when the machine could not be dialled at all
 */
function _createForwardLeg({ deps, catalog, proxy, mintOwnerAssert, decideTokenFor, log }) {
  async function _dial({
    req, machine, pathname, search = '', method = 'POST', body = null,
    assert: capturedAssert = null, timeoutMs = 0,
  }) {
    const dial = _dialTarget({ cat: catalog(), machine, deps, log });
    if (dial.unreachable) return dial.unreachable;
    const { target } = dial;
    // The owner assertion + the uplink decide token (built by the module-level helper, so
    // `_dial` stays the ONE place the decide forward and the status read resolve a target).
    const extraHeaders = _dialHeaders({ req, machine, pathname, body, capturedAssert, mintOwnerAssert, decideTokenFor, log });
    let result = null;
    try {
      result = await proxy()({
        machine: target.machine,
        pathname,
        search,
        method,
        body: body === null || body === undefined ? '' : JSON.stringify(body),
        extraHeaders,
        // A caller that needs a TIGHTER deadline than the transport default (the 5 s seen forward)
        // overlays it here; every other caller passes `deps` untouched.
        deps: timeoutMs > 0 ? Object.assign({}, deps, { timeoutMs }) : deps,
      });
    } catch (error) {
      // REPORT: a throwing transport is the machine being gone, never a decision
      log(`[owner-asks] forward to ${machine} failed: ${(error && error.message) || error}`);
      return { status: 503, payload: { ok: false, error: 'machine_unreachable', machine } };
    }
    if (!result || result.ok !== true) {
      return {
        status: 503,
        payload: {
          ok: false,
          error: _text(result && result.code, 80) || 'machine_unreachable',
          machine,
          ...(target.machineName ? { machineName: target.machineName } : {}),
        },
      };
    }
    let payload = null;
    try {
      payload = _obj(JSON.parse(String(result.text == null ? '' : result.text)));
    } catch {
      payload = null; // handled below: a non-JSON answer is a failed forward, not an owner refusal
    }
    if (!payload) return { status: 503, payload: { ok: false, error: 'machine_unreachable', machine } };
    // The owner's status + body come back VERBATIM — an old box's 403/404 is relayed as what it is.
    return { status: Number(result.status) || 502, payload };
  }

  /** The remote branch of a DECIDE — dial the OWNING machine and return its answer verbatim. */
  async function _forwardToMachine({ req, machine, body, assert = null }) {
    return _dial({ req, machine, pathname: DECIDE_PATHNAME, method: 'POST', body, assert });
  }

  /**
   * The remote branch of the STATUS read — a GET to the owning machine's
   * `/api/owner-asks/status`, over the SAME peer-control leg (`_dial`), so an unreachable owner is
   * reported with the catalog's own code and a hub never invents a state it could not read.
   *
   * @returns {Promise<{status: number, payload: object}>}
   */
  async function _forwardGetToMachine({ req, machine, pathname, search = '' }) {
    return _dial({ req, machine, pathname, search, method: 'GET', body: null });
  }

  /**
   * The status route's remote leg — a GET to the owning machine, resolved and dialled exactly
   * like a decide forward (`_dial`). Exposed so `lib/api/owner-asks.js` reuses this module's target
   * resolution instead of growing a second copy of it.
   *
   * @returns {Promise<{status: number, payload: object}>}
   */
  async function forwardGet({ req, machine, pathname, search = '' } = {}) {
    return _forwardGetToMachine({ req, machine, pathname, search });
  }

  /** The remote branch of a POST whose body is the caller's own (the seen receipt). */
  async function _forwardPostToMachine({ req, machine, pathname, body, timeoutMs = 0 }) {
    return _dial({ req, machine, pathname, method: 'POST', body, timeoutMs });
  }

  /**
   * The seen route's remote leg — a POST to the OWNING machine carrying the caller's body
   * (`{surface, ids, hub, hubName}`), resolved and dialled exactly like a decide forward (`_dial`) over
   * the same peer-control leg. The hub passes a 5000 ms `timeoutMs`: a receipt is bookkeeping, so it
   * must never hold the caller open for the transport's full default. Exposed so `lib/api/owner-asks.js`
   * reuses this module's target resolution instead of growing a second copy of it.
   *
   * @returns {Promise<{status: number, payload: object}>}
   */
  async function forwardPost({ req, machine, pathname, body = null, timeoutMs = 0 } = {}) {
    return _forwardPostToMachine({ req, machine, pathname, body, timeoutMs });
  }

  return {
    dial: _dial, forwardToMachine: _forwardToMachine, forwardGetToMachine: _forwardGetToMachine,
    forwardGet, forwardPost,
  };
}

function _createUplinkDoor({ decideTokens, selfInstanceId, findAsk, run, log }) {
  if (decideTokens && typeof decideTokens.admit === 'function') {
    return createUplinkDecideDoor({ store: decideTokens, selfInstanceId, findAsk, run, log });
  }
  return async () => ({ status: 403, payload: { ok: false, error: 'owner_required' } });
}

/**
 * The decision queue's whole seam —
 * built at module scope (like `_resolveDeciderOptions` and `_createUplinkDoor`) so the decider factory
 * keeps its function-size budget. Every reader it needs is injected, so a unit test drives it with
 * plain fakes; with no `outbox` wired `enabled` is false and every call is a no-op.
 *
 * @param {object} deps
 * @param {object|null} deps.outbox lib/owner-ask-decision-outbox.js `createDecisionOutbox(...)`
 * @param {((machine: string) => boolean)|null} deps.isStale lib/owner-asks-hub.js `isStale`
 * @param {((machine: string) => object|null)|null} deps.setOf lib/owner-asks-hub.js `setOf`
 * @param {(req: object) => string} deps.mintOwnerAssert the strip+mint rule
 * @param {(req: object) => {ok: boolean, client?: string}} deps.ownerAuthOf the owner predicate
 * @param {(message: string) => void} deps.log the reporter
 */
function _createDecisionQueueSeam({ outbox, isStale, setOf, mintOwnerAssert, ownerAuthOf, log }) {
  // `enqueue` present is the whole opt-in: an older boot that wires nothing has no queue at all.
  const box = outbox && typeof outbox.enqueue === 'function' ? outbox : null;

  /** Is `machine`'s set stale right now? An unwired/old hub is never stale, so nothing is queued. */
  function isStaleNow(machine) {
    if (typeof isStale !== 'function') return false;
    try {
      return isStale(machine) === true;
    } catch (error) {
      // REPORT: an unreadable store is "not stale" — the forward below still answers honestly
      log(`[owner-asks] stale read failed for ${machine}: ${(error && error.message) || error}`);
      return false;
    }
  }

  /** `machine`'s live view `{bootId, askIds}` — what `takeDeliverable` matches an entry against. */
  function setOfNow(machine) {
    if (typeof setOf !== 'function') return null;
    try {
      const view = setOf(machine);
      return view && typeof view === 'object' ? view : null;
    } catch (error) {
      // REPORT: an unreadable view is "no live set" — nothing is delivered against an unknown set
      log(`[owner-asks] set read failed for ${machine}: ${(error && error.message) || error}`);
      return null;
    }
  }

  /** The owner-assert string, minted ONCE at click time (this call also strips any client copy). */
  function captureAssert(req) {
    try {
      return _text(mintOwnerAssert(req), 120);
    } catch (error) {
      // REPORT: minting is a pure predicate read; a fault in it must not send an unasserted request
      log(`[owner-asks] owner assertion mint failed: ${(error && error.message) || error}`);
      return '';
    }
  }

  /** The owner-auth client string the entry records (`browser:cors`, `hub:<id>`, …), or ''. */
  function authClient(req) {
    try {
      const auth = typeof ownerAuthOf === 'function' ? ownerAuthOf(req) : null;
      return _text(auth && auth.ok === true ? auth.client : '', 120);
    } catch {
      /* expected: an unreadable auth context names no client; the entry still carries its captured assert */
      return '';
    }
  }

  /**
   * Hold the decision and answer the owner `202 {ok, queued, machine, id, expiresAt}`. `null`
   * means "no queue wired", so the caller falls through to today's forward-and-return path.
   */
  function queueAnswer(machine, id, body, ownerAssert, by) {
    if (!box) return null;
    const view = setOfNow(machine);
    const queued = box.enqueue({ machine, id, bootId: view ? view.bootId : '', body, ownerAssert, by });
    return { status: QUEUED_STATUS, payload: { ok: true, queued: true, machine, id, expiresAt: Number(queued && queued.expiresAt) || 0 } };
  }

  /** The owner's Cancel — `200 {cancelled}`, `404 not_queued`, or `503` with no queue wired. */
  function cancelQueued(body) {
    const machine = _text(body && body.machine, 160);
    const id = _text(body && body.id, 200);
    if (!machine) return { status: 400, payload: { ok: false, error: 'machine_required' } };
    if (!id) return { status: 400, payload: { ok: false, error: 'id_required' } };
    if (!box || typeof box.cancel !== 'function') return { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } };
    if (box.cancel(machine, id) !== true) return { status: 404, payload: { ok: false, error: 'not_queued' } };
    return { status: 200, payload: { ok: true, cancelled: true } };
  }

  /**
   * Forward ONE taken entry with its captured assert (the decide token is read fresh by the
   * route's own `forward`, which is `_forwardToMachine`), then settle or requeue by the answer. 2xx
   * `delivered`; a transport 503 `requeue`d for the next trigger; 409 `already_decided`/`ask_expired`
   * `settled_elsewhere`; anything else `refused` with `{status, error}` as its detail.
   */
  async function deliverOne(forward, entry) {
    const machine = _text(entry && entry.machine, 160);
    const id = _text(entry && entry.id, 200);
    const body = _obj(entry && entry.body) || { machine, id };
    let answer = null;
    try {
      answer = await forward({ machine, body, assert: _text(entry && entry.ownerAssert, 120) });
    } catch (error) {
      // REPORT: a throwing delivery is the link gone — the entry stays queued for the next live frame,
      // with the failure recorded so the row can show its last try.
      log(`[owner-asks] queued delivery to ${machine} failed: ${(error && error.message) || error}`);
      box.requeue(entry, _text(error && error.code, 40) || 'delivery_failed');
      return;
    }
    const status = Number(answer && answer.status) || 0;
    const error = _text(answer && answer.payload && answer.payload.error, 80);
    if (status >= 200 && status < 300) return box.settle(entry, 'delivered');
    if (status === 503 && TRANSPORT_CODES.has(error)) return box.requeue(entry, error);
    if (status === 409 && (error === 'already_decided' || error === 'ask_expired')) return box.settle(entry, 'settled_elsewhere', { status, error });
    return box.settle(entry, 'refused', { status, error });
  }

  /**
   * Deliver everything this hub still holds for `machine`, ONCE, using `forward` (the route's own
   * transport). The trigger is any frame from a live (not stale) set — the 30 s keepalive bounds the
   * retry cadence; never a timer, and never a retry inside one call: `takeDeliverable` hands each entry
   * over exactly once, and a transport failure `requeue`s it.
   */
  async function deliver(machine, forward) {
    const machineId = _text(machine, 160);
    if (!box || !machineId) return;
    if (isStaleNow(machineId)) return;
    const view = setOfNow(machineId);
    if (!view) return;
    const entries = box.takeDeliverable(machineId, { bootId: view.bootId, askIds: view.askIds });
    for (const entry of entries) await deliverOne(forward, entry);
  }

  return { enabled: !!box, isStaleNow, captureAssert, authClient, queueAnswer, cancelQueued, deliver };
}

/**
 * The decider: one `decide()` for the route, plus the two bridges the legacy chip routes call.
 *
 * @param {object} deps
 * @param {() => string} [deps.selfInstanceId] this machine's instance id (the `machine === self` test)
 * @param {() => object|null} [deps.localSnapshot] lib/owner-asks.js `snapshot()` — this machine's asks
 * @param {() => object|null} [deps.merged] lib/owner-asks-hub.js `merged()` — the derived view
 * @param {(input: object) => Promise<object>} [deps.execute] lib/runtime-approval-executor.js `execute`
 * @param {(args: object) => Promise<object>} [deps.resolveHuman]
 *   lib/human-approval-resolver.js `resolveHumanApproval` — the ONE path that answers a
 *   `pending_review` attention by its `decisionRowId`. `null` = not wired (executor only).
 * @param {(sessionId: string, approvalId: string) => object|null} [deps.approvalRow] the durable row
 *   behind a finished approval (its `decidedBy` / `resolvedAtMs` are the provenance in a 409)
 * @param {(sessionId: string) => object} [deps.attentionFrame] the approval attention frame (`.seq`)
 * @param {(sessionId: string, approvalId: string, reason: string) => object} [deps.clearAttention]
 * @param {(result: object) => boolean} [deps.isTerminal] `approvalResolveResultIsTerminal`
 * @param {(input: object) => Promise<object>} [deps.grantGrants] lib/hub-bridge-access.js `grantGrants`
 * @param {(machineId: string, sessionId: string) => object|null} [deps.browserGrantFor]
 *   lib/hub-bridge-access.js `browserGrantFor` — the browser allow's post-condition read
 * @param {(machineId: string, sessionId: string, tier: string) => boolean} [deps.tierGrantLive]
 *   lib/hub-bridge-access.js `tierGrantLive` — the read/exec allow's post-condition read
 * @param {(pendingId: string) => boolean} [deps.denyPending] lib/hub-bridge-access.js `denyPending`
 * @param {(pendingId: string) => ({outcome: string, at: number}|null)} [deps.pendingTombstoneOf]
 *   lib/hub-bridge-access.js `pendingTombstoneOf` — what happened to a pruned ask id, so a
 *   late decision says `already_decided` with its outcome instead of the bare code. `null` = not wired:
 *   a vanished access ask is answered `ask_expired` (the honest "it was pruned undeclared").
 * @param {(id: string, fingerprint: string) => boolean} [deps.dismissAsk] lib/owner-asks.js `dismiss` —
 *   the `dismiss` decision's writer; `null` makes it answer 503 (there is no set to hide the item from)
 * @param {(req: object, sessionId: string, body: {value: string, fingerprint: string}) => Promise<object>}
 *   [deps.selectChoice] server/parts/13-remote-terminal.js `_selectRemoteTerminalChoice` (the
 *   `choose`); `req` is threaded from `decide({req, …})` because the decider is built once at boot
 * @param {object} [deps.catalog] lib/remote-machine-catalog.js (`resolveForwardTarget`, `getMirrorSessionMachine`)
 * @param {object} [deps.forwardMachineHttp] lib/remote-machine-proxy.js `forwardMachineHttp`
 * @param {(req: object) => {ok: boolean, client?: string}} [deps.ownerAuthOf] the owner predicate
 * @param {(req: object) => string} [deps.mintOwnerAssert] the strip+mint rule
 * @param {(result: object) => number} [deps.statusFor] `statusForApprovalResolveResult`
 * @param {(result: object, approvalId: string, seq: number) => object} [deps.publicResolveBody] `publicApprovalResolveBody`
 * @param {(machineId: string) => string} [deps.machineNameFor] the roster reader a decided
 *   ledger row names its deciding hub with (`lib/hub-bridge-browser-access.js` `machineNameFor`)
 * @param {(message: string) => void} [deps.log] the reporter
 */
function createOwnerAskDecider(deps = {}) {
  // The option table (with each seam's default) lives in `_resolveDeciderOptions` at module scope; `deps`
  // is still threaded unchanged where a callee reads it directly.
  const {
    selfInstanceId, localSnapshot, merged, execute, approvalRow, attentionFrame, clearAttention,
    isTerminal, grantGrants, browserGrantFor, tierGrantLive, denyPending, pendingTombstoneOf,
    dismissAsk, selectChoice, catalog, forwardMachineHttp, auditOwnerAsk, now, ownerAuthOf,
    mintOwnerAssert, decideTokenFor, decideTokens, statusFor, publicResolveBody, ledger, machineNameFor, log,
    outbox, isStale, setOf, resolveHuman, decidePermission, decideMachineJoin,
  } = _resolveDeciderOptions(deps);

  const _self = () => _text(typeof selfInstanceId === 'function' ? selfInstanceId() : selfInstanceId, 160);

  // A non-dismissible ask's refused dismiss is
  // logged ONCE per id per process — a Set capped at 500 entries (cleared when full). The id alone (no
  // command text, no path). Keyed per decider, so a DI unit test's fresh factory starts empty.
  const refusedDismissIds = new Set();
  const REFUSED_DISMISS_CAP = 500;

  function _catalog() {
    if (catalog) return catalog;
    return require('./remote-machine-catalog'); // dependency SINK — required lazily, as the phone route does
  }

  function _proxy() {
    if (forwardMachineHttp) return forwardMachineHttp;
    return require('./remote-machine-proxy').forwardMachineHttp;
  }

  function _seq(sessionId) {
    try {
      const frame = attentionFrame(_text(sessionId, 200));
      return Math.max(0, Number(frame && frame.seq) || 0);
    } catch {
      /* expected: a missing attention frame is seq 0 — the chip only orders on a monotonic seq */
      return 0;
    }
  }

  // ---- The decision queue's seam ----
  //
  // The whole seam is OPTIONAL: with none of `outbox`/`isStale`/`setOf` wired it is disabled and every
  // call below is a no-op, so the route is byte-identical to the legacy one (a transport failure is
  // the 503 the owner sees, never a queue). It lives at module scope (`_createDecisionQueueSeam`), like
  // `_resolveDeciderOptions`/`_createUplinkDoor`, for this factory's function-size budget.
  const queue = _createDecisionQueueSeam({ outbox, isStale, setOf, mintOwnerAssert, ownerAuthOf, log });

  // ---- The forward leg ------------------------------------------------------------------
  // Built at module scope (`_createForwardLeg`) for this factory's function-size budget; the seams it
  // needs are passed in, so it still closes over nothing here.
  const {
    dial: _dial, forwardToMachine: _forwardToMachine, forwardGetToMachine: _forwardGetToMachine,
    forwardGet, forwardPost,
  } = _createForwardLeg({ deps, catalog: _catalog, proxy: _proxy, mintOwnerAssert, decideTokenFor, log });

  /** This id belongs to a machine that never framed — its items are derived from catalog rows. */
  function _isDerived(machine, id) {
    let view = null;
    try {
      view = merged();
    } catch {
      /* expected: an unreadable merged view is "not derived" — the forward below still answers honestly */
      return false;
    }
    const asks = view && Array.isArray(view.asks) ? view.asks : null;
    if (!asks) return false;
    return asks.some((ask) => ask && ask.derived === true && _text(ask.id, 200) === id && _text(ask.machine, 160) === machine);
  }

  // ---- the local branch ----------------------------------------------------------------

  function _findLocalAsk(id) {
    let frame = null;
    try {
      frame = localSnapshot();
    } catch {
      /* expected: an unreadable snapshot is "no such ask" — the 409 below is the honest answer */
      return null;
    }
    const asks = frame && Array.isArray(frame.asks) ? frame.asks : [];
    return asks.find((ask) => ask && _text(ask.id, 200) === id) || null;
  }

  /**
   * The answer a LOCAL access ask gets when it is no longer in this machine's own
   * snapshot — the incident's exact case (an allow ~17 min after the ask, past the prune). The ask id is
   * `access:<pendingId>`, and the tombstone is keyed by that pending id (lib/hub-bridge-pending.js):
   *
   *   * a tombstone → `409 already_decided` naming its outcome (`allow`/`deny`/`expired`) and the time it
   *     was recorded, with the sentence for that outcome;
   *   * no tombstone → `409 ask_expired`: this machine has no record of it at all, so it is honest about
   *     that instead of claiming a decision that may never have happened.
   */
  function _accessGoneAnswer(id) {
    const pendingId = _text(id, 200).slice(ACCESS_ID_PREFIX.length);
    let tomb = null;
    try {
      tomb = typeof pendingTombstoneOf === 'function' ? pendingTombstoneOf(pendingId) : null;
    } catch (error) {
      // REPORT: an unreadable tombstone store is "no tombstone" — the honest `ask_expired` still answers
      log(`[owner-asks] tombstone read failed for ${pendingId}: ${(error && error.message) || error}`);
      tomb = null;
    }
    const outcome = _text(tomb && tomb.outcome, 20);
    if (TOMBSTONE_OUTCOMES.includes(outcome)) {
      return {
        status: 409,
        payload: {
          ok: false,
          error: 'already_decided',
          outcome,
          decidedAt: Math.max(0, Number(tomb && tomb.at) || 0),
          message: TOMBSTONE_MESSAGE[outcome],
        },
      };
    }
    return {
      status: 409,
      payload: { ok: false, error: 'ask_expired', message: `This ask is no longer open on ${_self()}; the agent's next call will raise a new one` },
    };
  }

  function _alreadyDecided(sessionId, approvalId) {
    let row = null;
    try {
      row = approvalRow(_text(sessionId, 200), _text(approvalId, 200));
    } catch {
      /* expected: an unreadable durable row still refuses the decision; it just names no decider */
      row = null;
    }
    const decidedBy = _text((row && (row.decidedBy || row.decided_by)) || '', 120);
    const decidedAt = Number(row && (row.resolvedAtMs || row.resolved_at_ms)) || 0;
    return { error: 'already_decided', decidedBy: decidedBy || null, decidedAt: decidedAt || null };
  }

  async function _decideApproval({ req, item, decision }) {
    const sessionId = _text(item.sessionId, 200);
    const approvalId = _text(item.ref && item.ref.approvalId, 200);
    const source = `owner-asks:${hubInstanceIdOf(req, selfInstanceId, ownerAuthOf)}`;
    const verb = decision === 'deny' ? 'deny' : 'allow';
    // A classifier-escalated
    // `pending_review` is answered through the SAME resolver the phone uses
    // (lib/human-approval-resolver.js) — it resolves by `decisionRowId`, which the runtime executor's
    // shadow-episode gate deliberately refuses (approval_id_not_actionable). Every other attention kind
    // keeps the executor. The resolver CLEARS the attention itself on a terminal outcome (its `run`
    // calls `clearAttention`), so this branch never clears a second time; the result is mapped to the
    // same status contract the executor branch uses (200 resolved, 409 already resolved / unverified).
    if (_text(item.ref && item.ref.attentionKind) === 'pending_review' && typeof resolveHuman === 'function') {
      let resolved = null;
      try {
        resolved = (await resolveHuman({ sessionId, approvalId, decision: verb, source })) || {};
      } catch (error) {
        // REPORT: a throwing resolver is a failed answer, never a silent success
        log(`[owner-asks] pending_review resolve failed for ${sessionId}: ${(error && error.message) || error}`);
        return { status: 409, payload: { ok: false, state: 'unverified', error: 'approval_unverified' } };
      }
      if (resolved.ok === true) return { status: 200, payload: { ok: true, state: _text(resolved.state, 40) || 'resolved' } };
      if (resolved.state === 'already_resolved') return { status: 409, payload: _alreadyDecided(sessionId, approvalId) };
      const status = typeof statusFor === 'function' ? statusFor(resolved) : 409;
      return {
        status: Number(status) || 409,
        payload: { ok: false, state: _text(resolved.state, 40) || 'unknown', error: _text(resolved.error, 120) || 'approval_unverified' },
      };
    }
    const result = (await execute({ sessionId, approvalId, decision, source })) || {};
    // The attention is cleared exactly as the legacy resolve route does (server/parts/15-runtime-dev.js
    // :335-337): only a TERMINAL outcome leaves the card; a transient `unverified` keeps it.
    if (isTerminal(result)) clearAttention(sessionId, approvalId, `owner-asks:${_text(result.state, 40)}`);
    if (result.ok === true && result.state !== 'already_resolved') {
      return { status: 200, payload: { ok: true, state: _text(result.state, 40) || 'resolved' } };
    }
    if (result.state === 'already_resolved') return { status: 409, payload: _alreadyDecided(sessionId, approvalId) };
    const status = typeof statusFor === 'function' ? statusFor(result) : 409;
    return {
      status: Number(status) || 409,
      payload: { ok: false, state: _text(result.state, 40) || 'unknown', error: _text(result.error, 120) || 'approval_unverified' },
    };
  }

  /**
   * The `choose` decision of a LOCAL `choice` ask — the owning machine's own
   * `_selectRemoteTerminalChoice`, which re-reads the live menu, re-checks the fingerprint and drives
   * the highlight with the closed-loop verify. `req` rides the decide call (exactly like
   * `_decideApproval`'s) because the executor is an HTTP-shaped function; the decider itself is built
   * once at boot, so it cannot be captured here. ONE call, and its answer is mapped, never invented.
   */
  async function _decideChoice({ req, item, body }) {
    const sessionId = _text(item.sessionId, 200);
    if (typeof selectChoice !== 'function') {
      // No executor wired (an older boot, or a build with no remote-session API) — the item is
      // not decidable here, which the client renders as "open the session to answer".
      return { status: 400, payload: { ok: false, error: 'not_decidable' } };
    }
    const value = _text(body.value, DECIDE_VALUE_MAX);
    const fingerprint = _text(body.fingerprint, DECIDE_FINGERPRINT_MAX);
    let result = null;
    try {
      result = await selectChoice(req, sessionId, { value, fingerprint });
    } catch (error) {
      // REPORT: a throwing executor is a failed answer, never a silent success
      log(`[owner-asks] choice execution failed for ${sessionId}: ${(error && error.message) || error}`);
      return { status: 400, payload: { ok: false, error: 'choice_failed' } };
    }
    const answer = _obj(result) || {};
    if (answer.ok === true) return { status: 200, payload: { ok: true, state: 'resolved' } };
    const error = _text(answer.error, 120) || 'choice_failed';
    // The menu moved under the row — the client turns this into "Menu changed — open the
    // session to answer" instead of a false success.
    if (error === 'choice_stale') return { status: 409, payload: { ok: false, error: 'choice_stale' } };
    return { status: 400, payload: { ok: false, error } };
  }

  /**
   * The `dismiss` decision of a LOCAL ask: hide the item from this machine's own frames and answer
   * `{ok: true, state: 'dismissed'}`. NOTHING ELSE RUNS — no approval executor, no access store, no
   * choice executor: the ask stays open behind the scenes, only the owner-asks set forgets it.
   *
   * A NON-DISMISSIBLE ask (a hook park) is
   * refused FIRST — 409 `not_dismissible` — before the writer is even looked at (`dismissAsk` is never
   * called, nothing is written, nothing persisted). This is the box's own authority: a hub page already
   * deployed posts this dismiss on session open, and it must not be able to hide a permission whose only
   * controls live here.
   */
  async function _decideDismiss({ item, body }) {
    if (item && item.dismissible === false) {
      const refusedId = _text(item.id, 200);
      if (!refusedDismissIds.has(refusedId)) {
        if (refusedDismissIds.size >= REFUSED_DISMISS_CAP) refusedDismissIds.clear();
        refusedDismissIds.add(refusedId);
        // The id alone — never the command text or a path.
        log(`[owner-asks] dismiss refused ${refusedId}: not_dismissible`);
      }
      return { status: 409, payload: { ok: false, error: 'not_dismissible' } };
    }
    if (typeof dismissAsk !== 'function') {
      // No outbox wired (a DI unit test, or a boot that predates this decision): there is no set to
      // hide the item from, so say so instead of reporting a success nothing acted on.
      return { status: 503, payload: { ok: false, error: 'owner_asks_unavailable' } };
    }
    const id = _text(item && item.id, 200); await require('./program/owner-question-delivery').dismissQuestionCard({ item, ownerQuestions: deps && deps.ownerQuestions, log }); // A QUESTION card's Dismiss RETIRES its row AND records the dismissal in the hub ledger (delivered at once) — one line on purpose: net-zero lines in this 1,500-line-capped file. The hide below still runs; a store fault is REPORTed there and never fails the dismiss.
    // The fingerprint is the second half of a `choice` item's dismissal key and nothing else: for every
    // other kind the key is the id alone, so it is normalized to '' here whatever a caller sent. A
    // missing fingerprint falls back to the row's OWN captured menu — the menu the owner was looking at.
    const fingerprint = _text(item && item.kind, 20) === 'choice'
      ? (_text(body && body.fingerprint, DECIDE_FINGERPRINT_MAX)
        || _text(item && item.choice && item.choice.fingerprint, DECIDE_FINGERPRINT_MAX))
      : '';
    // The session the row belongs to, so the persisted dismissal names it and a later round can
    // prune it on positive evidence. Optional — a caller that does not know it passes nothing and the
    // outbox's next collect backfills it from the item.
    const sessionId = _text(body && body.sessionId, DECIDE_SESSION_MAX);
    try {
      dismissAsk(id, fingerprint, sessionId);
    } catch (error) {
      // REPORT: a failing writer is a failed dismiss, never a silent one
      log(`[owner-asks] dismiss failed for ${id}: ${(error && error.message) || error}`);
      return { status: 500, payload: { ok: false, error: 'dismiss_failed' } };
    }
    return { status: 200, payload: { ok: true, state: 'dismissed' } };
  }

  async function _decideAccess({ item, decision, ttlSec, always }) {
    const ref = item.ref && typeof item.ref === 'object' ? item.ref : {};
    if (decision === 'deny') {
      const cleared = denyPending(_text(ref.pendingId, 200));
      if (!cleared) return { status: 409, payload: { error: 'already_decided', decidedBy: null } };
      return { status: 200, payload: { ok: true, state: 'resolved', decision: 'deny' } };
    }
    const machineId = _text(ref.callerMachine, 160);
    const tier = _text(ref.tier, 40);
    const ttl = ttlSec === undefined || ttlSec === null ? DEFAULT_ACCESS_TTL_SEC : ttlSec;
    // The ask's PROVENANCE, not its tier, decides what an Allow must carry.
    // `doorAsk` is minted by the producer (`lib/owner-asks.js` `accessAsks`, from `row.kind === 'browser'`)
    // and is true ONLY for a chrome-door row — the one producer that also records an `origin`. Every
    // other browser-tier row (the generic gate's `mcp.call` to e.g. `playwright`) is origin-less by
    // construction, so the two checks below must key on this flag; keying them on `tier === 'browser'`
    // refused every generic ask 100% of the time — the incident this fixes.
    const doorAsk = ref.doorAsk === true;
    const origin = _text(ref.origin, 200);
    // Same refusal code the browser-grant-card origin-less DOOR ask uses; a generic ask never had an origin to name.
    if (doorAsk && !origin) {
      return { status: 400, payload: { ok: false, error: 'browser_ask_origin_missing' } };
    }
    // The inbox never grants developer mode. A developer-tier tool's DOOR ask
    // therefore cannot be answered here without a success that still leaves the call refused — send the
    // owner to the card, where developer mode is an explicit choice.
    if (doorAsk && _text(ref.toolTier, 40) === 'developer') {
      return { status: 409, payload: { ok: false, error: 'browser_ask_needs_card' } };
    }
    const leadSessionId = _text(ref.leadSessionId, 200);
    const sessionId = doorAsk && leadSessionId ? leadSessionId : _text(ref.callerSessionId, 200);
    const toolTier = _text(ref.toolTier, 40);
    const mode = doorAsk ? _browserModeFor(toolTier) : undefined;
    let written = null;
    try {
      written = await grantGrants(doorAsk
        ? {
          machineId,
          // A worker's ask is answered at its lead, and `grantGrants` re-derives the worker's own
          // grant from the lead's new one in the same call — so the worker's retry passes.
          callerSessionId: sessionId,
          tier: 'browser',
          origins: [origin],
          mode,
          developer: false,
          ttlSec: ttl,
          // Never a durable browser grant from this path — the ask named one session, for a while.
          always: false,
          ...(leadSessionId ? { leadSessionId } : {}),
        }
        : {
          machineId,
          callerSessionId: sessionId,
          tier,
          ttlSec: ttl,
          always: always === true,
        });
    } catch (error) {
      // REPORT: the grant store's own refusal (an unknown tier) is a client error, not this hub's
      return { status: 400, payload: { ok: false, error: 'access_grant_invalid', detail: _text(error && error.message, 200) } };
    }
    // ONE grant row per successful write, in the SAME file the op audit uses,
    // naming what was written and WHO wrote it (`by:'inbox'` — this surface). A refused decide never
    // reaches here, so (a refusal writes no grant row) holds by construction.
    _auditOwnerAsk(auditOwnerAsk, {
      kind: 'grant',
      machineId,
      callerSessionId: sessionId,
      tier: _text(written && written.tier, 40) || tier,
      ttlSec: Number((written && written.ttlSec) || 0),
      always: (written && written.always) === true,
      origins: doorAsk ? [origin] : [],
      by: 'inbox',
    });
    // Success means EFFECT. The grant that was just written has to be live for the session it was
    // written to and to cover what the ask named (its origin; `act` when the tool's tier needs it).
    // Read through the store's OWN accessors (`browserGrantFor` / `tierGrantLive`), never re-derived
    // here. The browser post-condition read is DOOR-ONLY: `_verifyBrowserGrant` checks an `origin`, which
    // a generic row does not have — its effect is proven by the tier grant on the pair key, exactly as a
    // read/exec ask's is. `null` = no reader wired (a DI unit test, or a boot that predates this reader): the
    // route reports the write it saw rather than inventing a failure it cannot see. Production always
    // has both — lib/api/owner-asks.js wires them beside `grantGrants`.
    const verified = doorAsk
      ? _verifyBrowserGrant(browserGrantFor, { machineId, sessionId, origin, toolTier })
      : _verifyTierGrant(tierGrantLive, { machineId, sessionId, tier });
    if (verified && verified.ok !== true) {
      return { status: 500, payload: { ok: false, error: 'grant_not_effective', detail: verified.detail } };
    }
    return { status: 200, payload: { ok: true, state: 'resolved', decision: 'allow', granted: _grantedPayload({ browser: doorAsk, tier, ttl, sessionId, origin, mode, toolTier, written, live: verified && verified.grant }) } };
  }

  // ---- the route ------------------------------------------------------------------------------

  /**
   * Gate FIRST (an unauthenticated request is never forwarded), then validate, then decide
   * (local) or forward (remote). The gate is byte-identical to the legacy route: it is still
   * `lib/program/owner-auth.js`, unedited, the one owner authority for every browser, device-token and
   * `hub:` principal. The uplink door is the separate entry point below, onto the same tail.
   *
   * @returns {Promise<{status: number, payload: object}>}
   */
  async function decide({ req, body } = {}) {
    const auth = typeof ownerAuthOf === 'function' ? ownerAuthOf(req) : { ok: false };
    if (!auth || auth.ok !== true) {
      // The gate refused it, and a refused click is exactly what the incident had
      // no record of — so this outcome is audited like every other (status 403, code `owner_required`).
      // Nothing from an unauthenticated request's body is read — the row carries status + code only.
      // A LOCAL refusal names THIS hub as the answering machine (the phone runs
      // its own verify only for an own-origin refusal). The status stays 403 `owner_required`.
      const answer = _stampLocalAnswer({ status: 403, payload: { ok: false, error: 'owner_required', code: _text(auth && auth.code, 80) || 'owner_session_required' } }, _self());
      _auditDecideOutcome(auditOwnerAsk, { body: null, answer });
      return answer;
    }
    return _decideAdmitted({ req, body });
  }

  // The ATTESTED door onto `_decideAdmitted` (body in owner-asks-decide-attested.js).
  const decideAttested = createAttestedDoor(_decideAdmitted);

  // The second door onto the same path — wired at module scope, see `_createUplinkDoor`.
  const decideUplink = _createUplinkDoor({ decideTokens, selfInstanceId: _self, findAsk: _findLocalAsk, run: _decideAdmitted, log });

  /**
   * The shared tail of every door: validate, then decide locally or forward to the owning machine.
   * `assert` is the CERTIFIED owner-assert string (the attested door) — used VERBATIM as the
   * forward's `x-ctm-owner-assert` AND the queue entry's client, instead of minted from `req`.
   */
  async function _decideAdmitted({ req, body, assert = null }) {
    // The certified assert, if this is the attested door; `null` on every other caller.
    const certifiedAssert = typeof assert === 'string' && assert ? assert : null;
    // The owner's Cancel of a decision this hub is still holding. It resolves NOTHING on any
    // machine — it only drops the queued entry — so it rides the same owner gate above and no kind
    // branch. Checked FIRST because `{machine, id, cancelQueued:true}` carries no `decision` field and
    // would otherwise be refused `invalid_decision` by the validation below.
    if (_obj(body) && body.cancelQueued === true) return _cancelQueued(body);
    const invalid = validateDecideBody(body);
    if (invalid) {
      _auditDecideOutcome(auditOwnerAsk, { body, answer: invalid });
      return invalid;
    }
    const machine = _text(body.machine, 160);
    const id = _text(body.id, 200);
    const decision = _text(body.decision, 16).toLowerCase();
    const ttlSec = body.ttlSec === undefined ? undefined : body.ttlSec;
    const always = body.always === true;

    if (decision === 'decline' && machine !== _self()) { const answer = await remoteDeclineAnswer({ machine, id, reason: body.reason, record: deps.recordSyncedDecline }); _auditDecideOutcome(auditOwnerAsk, { body, answer }); return answer; } // A REMOTE permission `decline` is recorded ONCE in the hub-synced register (lib/owner-asks-decide-deps.js#recordSyncedDecline) and NEVER forwarded/dialled — the member may be offline, and the pool sweep carries it; the LOCAL branch below keeps its own ledger decline. One line on purpose: net-zero budget in this capped file.
    // The owner-assert is resolved ONCE here (the certified `assert`; else minted from
    // `req`), and the SAME string and client feed the ledger record below, the forward AND the queued
    // entry. `clickClient` is deliberately the same certified string the legacy code used.
    if (machine !== _self()) { const clickAssert = certifiedAssert !== null ? certifiedAssert : queue.captureAssert(req), clickClient = certifiedAssert !== null ? certifiedAssert : queue.authClient(req); require('./program/owner-question-delivery').recordRemoteQuestionDismissal({ machine, id, decision, evidenceKey: body && body.evidenceKey, now: Number(now()) || 0, ownerAssert: clickAssert, by: clickClient }); // Record a question dismiss in the hub ledger BEFORE any forward/queue, carrying the click's own assert so the dismiss can later be enqueued
      // An item the hub DERIVED from a machine that never framed is not decidable over HTTP —
      // that machine runs a build with no decide route (and no auth row for it), so the honest answer
      // is the 409 the client turns into "open the session", where the relayed approval-resolve frame
      // path already works. Not invented here: see this module's header.
      if (_isDerived(machine, id)) {
        const answer = require('./program/owner-question-delivery').derivedDecideAnswer({ machine, id, decision, body, now: Number(now()) || 0 }); // A derived QUESTION dismiss is 202 queued (recorded above); every other derived kind keeps the 409 — one line, net-zero
        _auditDecideOutcome(auditOwnerAsk, { body, answer });
        return answer;
      }
      // A `choose` body carries the option value + the captured fingerprint, and BOTH go to
      // the owning machine byte-exact — the owner runs the same executor it would run locally, so its
      // fingerprint check and closed-loop verify are the safety net on the far side. A `dismiss` carries
      // its fingerprint too: the owner-side dismissal is keyed by it, so a new menu must show again.
      // It carries its `sessionId` as well — added ONLY when non-empty, so a dismiss without
      // one forwards today's exact body (the owner's own collect backfills the session in that case).
      const forwardSessionId = _text(body.sessionId, DECIDE_SESSION_MAX);
      const forwardBody = {
        machine,
        id,
        decision,
        ...(decision === 'choose' ? { value: _text(body.value, DECIDE_VALUE_MAX), fingerprint: _text(body.fingerprint, DECIDE_FINGERPRINT_MAX) } : {}),
        ...(decision === 'dismiss' ? {
          fingerprint: _text(body.fingerprint, DECIDE_FINGERPRINT_MAX),
          ...(forwardSessionId ? { sessionId: forwardSessionId } : {}),
        } : {}),
        ...(ttlSec === undefined ? {} : { ttlSec }),
        ...(always ? { always: true } : {}),
      };
      // The target's set is already stale, so the forward would only burn the click. Queue it
      // and answer 202; nothing is forwarded (the whole point for a plane-Wi-Fi click).
      if (queue.isStaleNow(machine)) {
        const queuedAnswer = queue.queueAnswer(machine, id, forwardBody, clickAssert, clickClient);
        if (queuedAnswer) {
          _auditDecideOutcome(auditOwnerAsk, { body, answer: queuedAnswer });
          return queuedAnswer;
        }
      }
      const forwarded = await _forwardToMachine({ req, machine, body: forwardBody, assert: clickAssert });
      // A TRANSPORT failure (a 503 whose code says "the link is down") is not the owner's
      // answer — queue the decision for the next live frame. Every other status (401/403/404/409/500)
      // is relayed verbatim below and is NEVER queued.
      if (forwarded.status === 503 && TRANSPORT_CODES.has(_text(forwarded.payload && forwarded.payload.error, 80))) {
        const queuedAnswer = queue.queueAnswer(machine, id, forwardBody, clickAssert, clickClient);
        if (queuedAnswer) {
          _auditDecideOutcome(auditOwnerAsk, { body, answer: queuedAnswer });
          return queuedAnswer;
        }
      }
      // Stamp the forwarded answer BEFORE it is audited and returned — a
      // member's credential refusal (401, or a 403 whose error is a credential code) becomes a 502
      // `owner_refused_relay`; every other status keeps its own and gains `answeredBy`/`relayedBy`.
      const stamped = _stampForwarded(machine, forwarded, _self());
      // The hub that FORWARDED records the forwarded status it returned, so a refusal
      // that happened on the far side is visible from here too (the machine that ANSWERED keeps its own
      // row — this is the second, hub-side half of the same outcome).
      _auditDecideOutcome(auditOwnerAsk, { body, answer: stamped }); require('./program/owner-question-delivery').markQuestionDismissDelivered({ id, status: stamped && stamped.status, evidenceKey: body && body.evidenceKey, at: Number(now()) || 0 }); // A 2xx relay of a question dismiss (its {changed:false} included) sets the ledger's deliveredAt, so the tombstone can later be retired — one line on purpose, net-zero in this capped file
      return stamped;
    }

    const item = _findLocalAsk(id);
    // Gone before the answer arrived. For an ACCESS ask this machine names what
    // happened to it — a tombstone says `already_decided` with its outcome, and no tombstone at all
    // says `ask_expired` — instead of the bare `already_decided` the incident read as success. Every
    // other kind keeps today's answer (a hub stores no decision, so "unknown" IS "already decided").
    // Either way the outcome is ONE decide row: the pair the incident had no record of.
    if (!item) {
      const answer = id.startsWith(ACCESS_ID_PREFIX)
        ? _accessGoneAnswer(id)
        : { status: 409, payload: { error: 'already_decided', decidedBy: null } };
      _auditDecideOutcome(auditOwnerAsk, { body, answer });
      return answer;
    }
    const startedAt = Number(now()) || 0;
    const answer = await _decideLocalAsk({ req, item, body, decision, ttlSec, always });
    // The decide row is written once the outcome is final, so it carries the HTTP
    // status and, on a refusal, the code — the exact pair the incident had no record of.
    _auditDecide(auditOwnerAsk, { item, decision, answer, ms: Math.max(0, (Number(now()) || 0) - startedAt) });
    // A SUCCESSFUL local resolve is recorded in the owning machine's ledger.
    _recordLedgerDecision(ledger, { id, decision, req, selfInstanceId, ownerAuthOf, machineNameFor, now, log, answer });
    return answer;
  }

  /**
   * The LOCAL branch of one decide — every kind's own resolver, byte-for-byte as it was, behind
   * ONE seam so `decide()` can record the answer it actually gave (the decide() row). The order is the
   * route's: `dismiss` first (valid for every kind EXCEPT a non-dismissible ask), then the grant
   * card's refusal, then `choose`, then each kind's own branch.
   *
   * @returns {Promise<{status: number, payload: object}>}
   */
  async function _decideLocalAsk({ req, item, body, decision, ttlSec, always }) {
    // `dismiss` is checked FIRST, before every kind branch: it resolves nothing, so it is valid for
    // EVERY kind — including a grant, whose allow/deny is refused with `use_grant_card` below — EXCEPT
    // a non-dismissible ask, which `_decideDismiss` refuses with 409 `not_dismissible`.
    if (decision === 'dismiss') return _decideDismiss({ item, body }); if (item.kind === 'permission') return decidePermission({ item, decision }); if (item.kind === 'machine_join') return decideMachineJoin({ item, decision }); if (decision === 'open' || decision === 'check' || decision === 'request') return { status: 400, payload: { ok: false, error: 'not_decidable' } }; // open/check/request belong to the permission kind ALONE — on any other kind the verb branch below would read `open` as allow (approval) / grant (access); refuse before it
    // The grant card needs its single-use nonce; the decide route deliberately refuses it (the
    // "grants keep their card" row) rather than growing a second, nonce-less decision path.
    if (item.kind === 'grant') return { status: 400, payload: { ok: false, error: 'use_grant_card' } };
    // ONE kind branch grew. `choose` is accepted by a `choice` item and by nothing else
    // ("choose on any other kind → 400 not_decidable"), and the legacy behaviour — allow/deny
    // on a choice → not_decidable — is unchanged below.
    if (decision === 'choose') {
      if (item.kind === 'choice') return _decideChoice({ req, item, body });
      return { status: 400, payload: { ok: false, error: 'not_decidable' } };
    }
    if (item.kind === 'question' || item.kind === 'choice') return { status: 400, payload: { ok: false, error: 'not_decidable' } };
    if (item.kind === 'approval') return _decideApproval({ req, item, decision });
    if (item.kind === 'access') return _decideAccess({ item, decision, ttlSec, always });
    return { status: 400, payload: { ok: false, error: 'not_decidable' } };
  }

  // ---- The queued decision (queue, deliver, cancel) --------------------------------
  //
  // The three thin wrappers below are the whole in-factory surface of the seam built at module scope
  // (`_createDecisionQueueSeam`): `_cancelQueued` and `deliverQueued` are its `cancelQueued`/`deliver`
  // bound to this factory's `_forwardToMachine`, and every call is a no-op when no outbox is wired.

  /** The owner's Cancel of a held decision — `{machine, id, cancelQueued:true}`. */
  function _cancelQueued(body) {
    return queue.cancelQueued(body);
  }

  /**
   * Deliver every decision this hub still holds for `machine`. The delivery TRIGGER is ANY frame
   * from a live (not stale) set — lib/api/owner-asks.js calls this on every owner-ask frame, accepted
   * or not, so the 30 s equal-seq keepalive bounds the retry cadence (gating on `noteFrame === true`
   * would only fire on the stale→live edge, leaving an entry queued until it expired). Never a
   * timer, and never a retry inside one call: `takeDeliverable` hands over each entry exactly once, and
   * a transport failure `requeue`s it for the NEXT trigger.
   *
   * @returns {Promise<void>}
   */
  async function deliverQueued(machine) {
    return queue.deliver(machine, _forwardToMachine);
  }

  // ---- Server half: the legacy chip routes, bridged for a MIRROR session ------------------

  /** The registry's owner for a MIRROR session id, or null (local id / unclaimed) — the resolver. */
  function _mirrorFor(sessionId) {
    const cat = _catalog();
    if (!cat || typeof cat.getMirrorSessionMachine !== 'function') return null;
    try {
      const mirror = cat.getMirrorSessionMachine(_text(sessionId, 200), deps);
      return mirror && mirror.machineInstanceId ? mirror : null;
    } catch (error) {
      // REPORT (fail-open): a catalog fault is "not mine to route" — the
      // caller's local pipeline still answers, exactly as today.
      log(`[owner-asks] mirror lookup failed for ${sessionId}: ${(error && error.message) || error}`);
      return null;
    }
  }

  /**
   * The owner's decide answer, mapped onto `/api/runtime/approvals/:id/resolve`'s own response
   * contract (S.statusForApprovalResolveResult / S.publicApprovalResolveBody): 200 for decided, 409
   * for already decided, and every other owner outcome as the route's `unverified` 409 carrying the
   * owner's own code in `error` (the chip renders "nothing was sent" for all of them).
   */
  function _mapApprovalAnswer(answer, approvalId, sessionId, fallbackDecision) {
    const seq = _seq(sessionId);
    const body = _obj(answer.payload) || {};
    const statusForResult = typeof statusFor === 'function' ? statusFor : () => 409;
    const publicBody = typeof publicResolveBody === 'function' ? publicResolveBody : (result, id, at) => ({ ok: result.ok === true, state: result.state, approval_id: id, approval_seq: at });
    if (Number(answer.status) === 200 && body.ok === true) {
      return { status: 200, payload: publicBody({ ok: true, state: 'resolved', decision: _text(body.decision, 16) || fallbackDecision }, approvalId, seq) };
    }
    if (Number(answer.status) === 409 && body.error === 'already_decided') {
      return { status: 409, payload: publicBody({ ok: false, state: 'already_resolved' }, approvalId, seq) };
    }
    const result = { ok: false, state: 'unverified' };
    return {
      status: statusForResult(result),
      payload: { ...publicBody(result, approvalId, seq), error: _text(body.error || body.code, 80) || 'approval_unverified' },
    };
  }

  /**
   * Decide ONE approval of ONE session over the owner-ask route — the bridge the
   * legacy `/api/runtime/approvals/:id/resolve` handler calls. `null` means "this is not a mirror
   * session": the caller runs its own local path, byte-identically.
   *
   * @returns {Promise<null | {status: number, payload: object}>}
   */
  async function mirrorApproval({ req, sessionId, approvalId, decision }) {
    const mirror = _mirrorFor(sessionId);
    if (!mirror) return null;
    const answer = await _forwardToMachine({
      req,
      machine: mirror.machineInstanceId,
      body: { machine: mirror.machineInstanceId, id: `approval:${_text(approvalId, 200)}`, decision: _text(decision, 16).toLowerCase() },
    });
    return _mapApprovalAnswer(answer, _text(approvalId, 200), sessionId, _text(decision, 16).toLowerCase());
  }

  /**
   * The same bridge for `/api/approvals/:id/action`. Only `approve_now` has a
   * decision here; every other action is a mirror-session action this hub cannot take, and says so
   * with its own refusal code instead of a false `approval_not_pending`.
   *
   * @returns {Promise<null | {status: number, payload: object}>}
   */
  async function mirrorApprovalAction({ req, sessionId, approvalId, action }) {
    const mirror = _mirrorFor(sessionId);
    if (!mirror) return null;
    const verb = _text(action, 40);
    if (verb !== 'approve_now') {
      return { status: 409, payload: { ok: false, action: verb, error: 'remote_session_action_unsupported' } };
    }
    const mapped = await mirrorApproval({ req, sessionId, approvalId, decision: 'allow' });
    return { status: mapped.status, payload: { ...mapped.payload, action: verb } };
  }

  return Object.freeze({
    decide, decideUplink, decideAttested, mirrorApproval, mirrorApprovalAction, forwardGet, forwardPost, deliverQueued,
  });
}

module.exports = {
  DECIDE_PATHNAME,
  DEFAULT_ACCESS_TTL_SEC,
  TRANSPORT_CODES,
  hubInstanceIdOf,
  validateDecideBody,
  createOwnerAskDecider,
};
